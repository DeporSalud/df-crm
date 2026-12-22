import { NextRequest, NextResponse } from "next/server";
import {
  PILATES_STAFF_COOKIE_NAME,
  buildPilatesWhatsAppPayload,
  getStudentAppBaseUrl,
  lookupCanonicalPilatesStudentReadOnly,
  signPilatesMagicToken,
  verifyPilatesStaffCookie,
} from "@/lib/pilatesPassSigner";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
};

export async function POST(req: NextRequest) {
  try {
    // 1. Verificar autenticación de sesión staff Solo Pilates (cookie HttpOnly firmada)
    const staffCookie = req.cookies.get(PILATES_STAFF_COOKIE_NAME)?.value;
    if (!verifyPilatesStaffCookie(staffCookie)) {
      return NextResponse.json(
        {
          ok: false,
          code: "UNAUTHORIZED",
          error:
            "Sesión de Solo Pilates no autorizada o caducada. Introduce el PIN de Solo Pilates de nuevo.",
        },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    const rawStudentId = typeof body?.studentId === "string" ? body.studentId.trim() : "";
    const rawCodigoQr = typeof body?.codigoQr === "string" ? body.codigoQr.trim().toUpperCase() : "";
    const rawNombre = typeof body?.nombre === "string" ? body.nombre.trim() : "";
    const rawTelefono = typeof body?.telefono === "string" ? body.telefono.trim() : "";

    if (!rawCodigoQr && !rawStudentId) {
      return NextResponse.json(
        {
          ok: false,
          code: "INVALID_INPUT",
          error: "Falta el identificador o código QR del alumno.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Comprobar datos canónicos en Supabase (solo lectura) si existe en nube
    const canonical = await lookupCanonicalPilatesStudentReadOnly({
      studentId: rawStudentId,
      codigoQr: rawCodigoQr,
    });

    const studentId = canonical?.id || rawStudentId;
    const codigoQr = canonical?.codigo_qr || rawCodigoQr;
    const nombre = canonical?.nombre_completo || rawNombre;
    const telefono = canonical?.telefono || rawTelefono;

    if (!studentId || !codigoQr) {
      return NextResponse.json(
        {
          ok: false,
          code: "NOT_FOUND",
          error: "No se pudo resolver el código QR del alumno.",
        },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Firmar token HMAC stateless y construir enlace mágico + deep-link WhatsApp
    const token = signPilatesMagicToken({ studentId, codigoQr });
    const baseUrl = getStudentAppBaseUrl();
    const magicUrl = `${baseUrl}/pilates?k=${encodeURIComponent(token)}`;
    const wa = buildPilatesWhatsAppPayload({
      nombre,
      telefono,
      magicUrl,
    });

    return NextResponse.json(
      {
        ok: true,
        codigoQr,
        magicUrl,
        whatsappUrl: wa.whatsappUrl,
        phoneDigits: wa.phoneDigits,
        message: wa.message,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("[POST /api/pilates/magic-link] Error:", err);
    return NextResponse.json(
      {
        ok: false,
        code: "SERVER_ERROR",
        error: "No se pudo generar el enlace directo de WhatsApp en este momento.",
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
