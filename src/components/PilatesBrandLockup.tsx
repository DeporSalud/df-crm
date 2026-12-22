"use client";

import React from "react";

export type PilatesBrandVariant =
  | "sidebar"
  | "sidebar-collapsed"
  | "lock"
  | "header"
  | "mobile-bar"
  | "toast";

interface PilatesBrandLockupProps {
  variant?: PilatesBrandVariant;
  className?: string;
}

/**
 * Identidad visual oficial de Solo Pilates (acordada con Enrique Zamorano 04/12/2026):
 * - Logotipo principal "ezg pilates" en GRANDE
 * - Marca "Deporsalud" en PEQUEÑITO debajo (como en todos sus carteles)
 * - Superficie blanca nítida (#FFFFFF) para garantizar contraste 100% tanto en Modo Claro como en Modo Oscuro.
 */
export default function PilatesBrandLockup({
  variant = "header",
  className = "",
}: PilatesBrandLockupProps) {
  if (variant === "sidebar-collapsed") {
    return (
      <div
        className={`w-11 h-11 rounded-xl bg-white border border-slate-200/90 shadow-md flex items-center justify-center p-1 overflow-hidden shrink-0 ${className}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/ezg-pilates-icon-192.png"
          alt="EZG Pilates · Deporsalud"
          className="w-full h-full object-contain"
        />
      </div>
    );
  }

  if (variant === "sidebar") {
    return (
      <div
        className={`w-full rounded-2xl bg-white border border-slate-200/90 shadow-sm px-3.5 py-2.5 flex flex-col items-center justify-center gap-1.5 ${className}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/ezg-pilates.png"
          alt="EZG Pilates"
          className="h-12 w-auto max-w-[170px] object-contain"
        />
        <div className="w-24 h-px bg-slate-200/90" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/deporsalud.png"
          alt="Deporsalud"
          className="h-3 w-auto max-w-[96px] object-contain opacity-95"
        />
      </div>
    );
  }

  if (variant === "lock") {
    return (
      <div
        className={`mx-auto inline-flex flex-col items-center justify-center gap-2 rounded-2xl bg-white border border-slate-200/90 shadow-md px-6 py-4 ${className}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/ezg-pilates.png"
          alt="EZG Pilates"
          className="h-20 w-auto max-w-[220px] object-contain"
        />
        <div className="w-28 h-px bg-slate-200" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/deporsalud.png"
          alt="Deporsalud"
          className="h-3.5 w-auto max-w-[118px] object-contain opacity-95"
        />
      </div>
    );
  }

  if (variant === "mobile-bar") {
    return (
      <div
        className={`inline-flex items-center gap-2 rounded-xl bg-white border border-slate-200/90 shadow-sm px-2.5 py-1 ${className}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/ezg-pilates.png"
          alt="EZG Pilates"
          className="h-7 w-auto max-w-[76px] object-contain"
        />
        <span className="h-4 w-px bg-slate-200" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/deporsalud.png"
          alt="Deporsalud"
          className="h-2.5 w-auto max-w-[66px] object-contain"
        />
      </div>
    );
  }

  if (variant === "toast") {
    return (
      <span
        className={`inline-flex items-center rounded-md bg-white border border-slate-200/90 px-1.5 py-0.5 shadow-xs ${className}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/logos/ezg-pilates.png"
          alt="EZG Pilates"
          className="h-3.5 w-auto object-contain"
        />
      </span>
    );
  }

  // Default: "header"
  return (
    <div
      className={`inline-flex flex-col items-center justify-center gap-1.5 rounded-2xl bg-white border border-slate-200/90 shadow-sm px-4 py-2.5 shrink-0 ${className}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/logos/ezg-pilates.png"
        alt="EZG Pilates"
        className="h-14 w-auto max-w-[165px] object-contain"
      />
      <div className="w-24 h-px bg-slate-200/90" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/logos/deporsalud.png"
        alt="Deporsalud"
        className="h-3 w-auto max-w-[96px] object-contain opacity-95"
      />
    </div>
  );
}
