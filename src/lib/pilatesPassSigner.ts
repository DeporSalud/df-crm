import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

/**
 * Secreto HMAC compartido con `student-app` (`app.dancefactoryalcorcon.es/pilates`)
 * para firmar enlaces mágicos `/pilates?k=<token_hmac>`.
 *
 * En producción configurar `PILATES_PASS_HMAC_SECRET` con el mismo valor en `crm-app` y `student-app`.
 * Fallback seguro documentado alineado con el patrón cross-app de `OTP_HMAC_SECRET`.
 */
const PILATES_PASS_HMAC_SECRET =
  process.env.PILATES_PASS_HMAC_SECRET ||
  process.env.OTP_HMAC_SECRET ||
  "df-ezg-pilates-pass-hmac-v1-2026-4a8e9c1b7f2d";

/**
 * PIN maestro de recepción/dirección Solo Pilates (por defecto 2892, configurable vía PILATES_MASTER_PIN).
 */
const PILATES_MASTER_PIN = (process.env.PILATES_MASTER_PIN || "2892").trim();

export const PILATES_STAFF_COOKIE_NAME = "df_pilates_staff_session";
const STAFF_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 horas
const MAGIC_LINK_TTL_SECONDS = 365 * 24 * 60 * 60; // 1 año

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  return Buffer.from(padded, "base64");
}

function computeHmac(signingInput: string, domainSep = ""): string {
  return toBase64Url(
    crypto
      .createHmac("sha256", PILATES_PASS_HMAC_SECRET)
      .update(domainSep ? `${domainSep}|${signingInput}` : signingInput)
      .digest()
  );
}

// ============================================================================
// 1. AUTENTICACIÓN DE SESIÓN STAFF SOLO PILATES (Cookie HttpOnly firmada)
// ============================================================================

export function verifyMasterPinServer(inputPin: string): boolean {
  const clean = String(inputPin || "").trim();
  if (!clean) return false;
  const a = Buffer.from(clean, "utf8");
  const b = Buffer.from(PILATES_MASTER_PIN, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function signPilatesStaffCookie(): { token: string; maxAge: number } {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    role: "pilates_staff",
    iat: nowSec,
    exp: nowSec + STAFF_SESSION_TTL_SECONDS,
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const sig = computeHmac(`staff.${payloadB64}`, "crm-staff-cookie");
  return {
    token: `staff.${payloadB64}.${sig}`,
    maxAge: STAFF_SESSION_TTL_SECONDS,
  };
}

export function verifyPilatesStaffCookie(cookieValue: string | undefined): boolean {
  if (!cookieValue || typeof cookieValue !== "string") return false;
  const parts = cookieValue.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "staff") return false;
  const [, payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return false;

  const expectedSig = computeHmac(`staff.${payloadB64}`, "crm-staff-cookie");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const parsed = JSON.parse(fromBase64Url(payloadB64).toString("utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    return parsed?.v === 1 && parsed?.role === "pilates_staff" && typeof parsed?.exp === "number" && nowSec <= parsed.exp;
  } catch {
    return false;
  }
}

// ============================================================================
// 2. FIRMA DE ENLACE MÁGICO `/pilates?k=<token_hmac>`
// ============================================================================

export function signPilatesMagicToken(params: {
  studentId: string;
  codigoQr: string;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    sid: String(params.studentId).trim(),
    qr: String(params.codigoQr).trim().toUpperCase(),
    iat: nowSec,
    exp: nowSec + (params.ttlSeconds ?? MAGIC_LINK_TTL_SECONDS),
    purpose: "magic" as const,
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = `v1.${payloadB64}`;
  const sigB64 = computeHmac(signingInput);
  return `${signingInput}.${sigB64}`;
}

export function normalizeSpanishPhone9(rawPhone: string | null | undefined): string {
  if (!rawPhone) return "";
  const cleaned = String(rawPhone)
    .replace(/\u00A0/g, " ")
    .trim()
    .replace(/[\s\(\)\.\-]/g, "");
  let withoutPrefix = cleaned;
  if (withoutPrefix.startsWith("0034")) withoutPrefix = withoutPrefix.slice(4);
  else if (withoutPrefix.startsWith("+34")) withoutPrefix = withoutPrefix.slice(3);
  const digits = withoutPrefix.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("34")) return digits.slice(2);
  if (digits.length >= 9) {
    // Tomar el primer bloque móvil/fijo español de 9 dígitos
    const match = digits.match(/([6789]\d{8})/);
    if (match) return match[1];
    return digits.slice(-9);
  }
  return "";
}

export function getStudentAppBaseUrl(): string {
  const raw =
    process.env.PILATES_STUDENT_APP_URL ||
    process.env.NEXT_PUBLIC_STUDENT_APP_URL ||
    "https://app.dancefactoryalcorcon.es";
  return raw.trim().replace(/\/+$/, "");
}

export function buildPilatesWhatsAppPayload(params: {
  nombre: string;
  telefono: string | null | undefined;
  magicUrl: string;
}): {
  phoneDigits: string;
  message: string;
  whatsappUrl: string | null;
} {
  const firstName = String(params.nombre || "").trim().split(/\s+/)[0] || "";
  const greeting = firstName ? `Hola ${firstName}!` : "Hola!";
  const message =
    `${greeting} Aquí tienes tu enlace directo para abrir y guardar tu Pase QR de ezg pilates en el móvil (no necesitas correo ni contraseña):\n\n` +
    `${params.magicUrl}\n\n` +
    `Al abrirlo podrás guardarlo en tus fotos o dejar el icono en tu pantalla de inicio. Un saludo del equipo de ezg pilates (Deporsalud).`;

  const phoneDigits = normalizeSpanishPhone9(params.telefono);
  const whatsappUrl =
    phoneDigits.length === 9
      ? `https://wa.me/34${phoneDigits}?text=${encodeURIComponent(message)}`
      : null;

  return { phoneDigits, message, whatsappUrl };
}

export async function lookupCanonicalPilatesStudentReadOnly(params: {
  studentId?: string;
  codigoQr?: string;
}): Promise<{
  id: string;
  nombre_completo: string;
  codigo_qr: string;
  telefono: string;
} | null> {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL || "https://wjnoawmefdurqqjwqdmi.supabase.co";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "";
  if (!key) return null;

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const cleanQr = String(params.codigoQr || "").trim().toUpperCase();
  const cleanId = String(params.studentId || "").trim();

  if (cleanId && /^[0-9a-f\-]{36}$/i.test(cleanId)) {
    const { data } = await supabase
      .from("alumnos")
      .select("id, nombre_completo, telefono, nfc_token, sede")
      .eq("sede", "pilates")
      .eq("id", cleanId)
      .limit(1)
      .maybeSingle();

    if (data && data.nfc_token) {
      return {
        id: data.id,
        nombre_completo: String(data.nombre_completo || "").trim(),
        codigo_qr: String(data.nfc_token || cleanQr).trim().toUpperCase(),
        telefono: String(data.telefono || "").trim(),
      };
    }
  }

  if (cleanQr) {
    const { data } = await supabase
      .from("alumnos")
      .select("id, nombre_completo, telefono, nfc_token, sede")
      .eq("sede", "pilates")
      .eq("nfc_token", cleanQr)
      .limit(1)
      .maybeSingle();

    if (data && data.nfc_token) {
      return {
        id: data.id,
        nombre_completo: String(data.nombre_completo || "").trim(),
        codigo_qr: String(data.nfc_token || cleanQr).trim().toUpperCase(),
        telefono: String(data.telefono || "").trim(),
      };
    }
  }

  return null;
}
