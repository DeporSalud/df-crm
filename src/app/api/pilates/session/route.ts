import { NextRequest, NextResponse } from "next/server";
import {
  PILATES_STAFF_COOKIE_NAME,
  signPilatesStaffCookie,
  verifyMasterPinServer,
} from "@/lib/pilatesPassSigner";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
};

// Rate limit simple en memoria contra intentos de PIN
const pinAttemptsByIp = new Map<string, number[]>();
const PIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_PIN_ATTEMPTS = 12;

function checkPinRateLimit(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - PIN_WINDOW_MS;
  const list = (pinAttemptsByIp.get(ip) || []).filter((ts) => ts > cutoff);
  if (list.length >= MAX_PIN_ATTEMPTS) {
    pinAttemptsByIp.set(ip, list);
    return false;
  }
  list.push(now);
  pinAttemptsByIp.set(ip, list);
  return true;
}

export async function POST(req: NextRequest) {
  try {
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip")?.trim() ||
      "local";

    if (!checkPinRateLimit(ip)) {
      return NextResponse.json(
        { ok: false, error: "Demasiados intentos de PIN. Espera unos minutos." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    const pin = typeof body?.pin === "string" ? body.pin.trim() : "";

    if (!verifyMasterPinServer(pin)) {
      return NextResponse.json(
        { ok: false, error: "PIN de Solo Pilates incorrecto." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const isHttps =
      req.nextUrl.protocol === "https:" ||
      req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";

    const { token, maxAge } = signPilatesStaffCookie();
    const res = NextResponse.json({ ok: true }, { status: 200, headers: NO_STORE_HEADERS });
    res.cookies.set(PILATES_STAFF_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: isHttps,
      path: "/",
      maxAge,
    });
    return res;
  } catch (err) {
    console.error("[POST /api/pilates/session] Error:", err);
    return NextResponse.json(
      { ok: false, error: "Error verificando sesión de Solo Pilates." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const isHttps =
    req.nextUrl.protocol === "https:" ||
    req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  const res = NextResponse.json({ ok: true }, { status: 200, headers: NO_STORE_HEADERS });
  res.cookies.set(PILATES_STAFF_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 0,
  });
  return res;
}
