"use client";

import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  Clock,
  AlertCircle,
  X,
  MapPin,
  QrCode,
  Sparkles,
} from "lucide-react";
import {
  PilatesCheckInEvent,
  formatPilatesMonthShort,
  getPilatesInitials,
} from "@/lib/pilatesService";

interface PilatesToastCardProps {
  event: PilatesCheckInEvent;
  onDismiss: (eventUid: string) => void;
  autoCloseMs: number;
}

function PilatesToastCard({ event, onDismiss, autoCloseMs }: PilatesToastCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const [progressPct, setProgressPct] = useState(100);

  useEffect(() => {
    setImgFailed(false);
    setProgressPct(100);
    const startedAt = Date.now();
    const interval = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const remainingPct = Math.max(0, 100 - (elapsed / autoCloseMs) * 100);
      setProgressPct(remainingPct);
      if (elapsed >= autoCloseMs) {
        clearInterval(interval);
        onDismiss(event.eventUid);
      }
    }, 100);

    return () => clearInterval(interval);
  }, [event.eventUid, autoCloseMs, onDismiss]);

  const hasValidPhoto = Boolean(event.fotoUrl && !imgFailed);
  const isImpago = Boolean(event.esImpagoMes);
  const isBaja = event.estadoCuota === "Baja";
  const mesCorto = formatPilatesMonthShort();

  const accentBorder = isImpago
    ? "border-rose-500/70 shadow-rose-500/20"
    : isBaja
    ? "border-amber-500/70 shadow-amber-500/20"
    : "border-emerald-500/65 shadow-emerald-500/15";

  const barBg = isImpago
    ? "bg-rose-500"
    : isBaja
    ? "bg-amber-500"
    : "bg-emerald-500";

  const countLabel =
    typeof event.clasesPlanMes === "number" && event.clasesPlanMes > 0
      ? `${event.asistenciasMes}/${event.clasesPlanMes} clases (${mesCorto})`
      : `${event.asistenciasMes} ${event.asistenciasMes === 1 ? "clase" : "clases"} (${mesCorto})`;

  return (
    <div
      role="status"
      aria-live="polite"
      data-pilates-toast-uid={event.eventUid}
      className={`pointer-events-auto relative overflow-hidden rounded-2xl border-2 bg-[var(--color-bg-card)]/95 backdrop-blur-md text-[var(--color-text-body)] shadow-2xl transition-all animate-in slide-in-from-right-4 fade-in duration-200 ${accentBorder}`}
    >
      {/* Barra discreta de autocierre */}
      <div className="h-1 w-full bg-[var(--color-bg)]">
        <div
          className={`h-full transition-all duration-100 ${barBg}`}
          style={{ width: `${progressPct}%` }}
        />
      </div>

      <div className="p-3.5 space-y-2.5">
        <div className="flex items-start gap-3">
          {/* Fotografía nítida compacta */}
          <div
            className={`w-14 h-14 shrink-0 rounded-2xl overflow-hidden border-2 bg-[var(--color-bg)] flex items-center justify-center ${
              isImpago
                ? "border-rose-500/70"
                : isBaja
                ? "border-amber-500/70"
                : "border-emerald-500/70"
            }`}
          >
            {hasValidPhoto ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={event.fotoUrl}
                alt={`Foto de ${event.nombreCompleto}`}
                onError={() => setImgFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-teal-600 to-emerald-700 text-white flex items-center justify-center font-black text-lg select-none">
                {getPilatesInitials(event.nombreCompleto)}
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wider ${
                      isImpago
                        ? "bg-rose-500/15 text-rose-600 dark:text-rose-400"
                        : isBaja
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    {isImpago || isBaja ? (
                      <AlertCircle size={11} className="shrink-0" />
                    ) : (
                      <CheckCircle2 size={11} className="shrink-0" />
                    )}
                    <span>
                      {isImpago
                        ? "Cuota pendiente"
                        : isBaja
                        ? "Ficha en Baja"
                        : "Entrada registrada"}
                    </span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-teal-600 dark:text-teal-400">
                    <Sparkles size={10} />
                    <span>Pilates</span>
                  </span>
                </div>
                <h3 className="mt-1 text-sm font-extrabold text-[var(--color-text-title)] leading-snug break-words">
                  {event.nombreCompleto}
                </h3>
              </div>

              <button
                type="button"
                onClick={() => onDismiss(event.eventUid)}
                aria-label="Cerrar notificación de entrada Pilates"
                className="rounded-lg p-1 text-[var(--color-text-secondary)] hover:text-[var(--color-text-title)] hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer shrink-0"
              >
                <X size={15} />
              </button>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] px-2 py-0.5 font-mono font-bold text-[var(--color-text-title)]">
                <Clock size={11} className="text-emerald-500 shrink-0" />
                <span>{event.horaEntrada}</span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] px-2 py-0.5 font-mono font-bold text-teal-600 dark:text-teal-400">
                <QrCode size={11} className="shrink-0" />
                <span>{event.codigoQr}</span>
              </span>
              <span className="inline-flex items-center rounded-lg bg-teal-500/12 border border-teal-500/30 px-2 py-0.5 font-bold text-teal-700 dark:text-teal-300">
                {countLabel}
              </span>
            </div>
          </div>
        </div>

        {/* Estado discreto + Centro */}
        <div
          className={`rounded-xl border px-2.5 py-1.5 text-[11px] leading-snug break-words flex items-center justify-between gap-2 ${
            isImpago
              ? "bg-rose-500/12 border-rose-500/35 text-rose-700 dark:text-rose-300 font-bold"
              : isBaja
              ? "bg-amber-500/12 border-amber-500/35 text-amber-700 dark:text-amber-300 font-semibold"
              : "bg-[var(--color-bg)] border-[var(--color-border)] text-[var(--color-text-secondary)]"
          }`}
        >
          <span className="min-w-0">{event.mensajeEstado}</span>
          <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[var(--color-text-secondary)] shrink-0 whitespace-nowrap">
            <MapPin size={10} className="text-teal-500 shrink-0" />
            <span>{event.centro || event.origenPc}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

interface PilatesWelcomeModalProps {
  event?: PilatesCheckInEvent | null;
  events?: PilatesCheckInEvent[];
  onClose?: () => void;
  onDismiss?: (eventUid: string) => void;
  autoCloseMs?: number;
}

/**
 * Notificación discreta y no-bloqueante en esquina inferior derecha (acordada con Enrique 04/12/2026).
 * Permite seguir trabajando en la aplicación aunque pasen 20-30 alumnos seguidos en hora punta.
 */
export default function PilatesWelcomeModal({
  event,
  events,
  onClose,
  onDismiss,
  autoCloseMs = 6000,
}: PilatesWelcomeModalProps) {
  const list: PilatesCheckInEvent[] =
    events && events.length > 0 ? events : event ? [event] : [];

  if (list.length === 0) return null;

  const handleDismiss = (uid: string) => {
    if (onDismiss) {
      onDismiss(uid);
    } else if (onClose) {
      onClose();
    }
  };

  return (
    <div
      aria-label="Notificaciones discretas de acceso Solo Pilates"
      className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2.5 w-[min(92vw,375px)] pointer-events-none"
    >
      {list.slice(0, 3).map((evt) => (
        <PilatesToastCard
          key={evt.eventUid}
          event={evt}
          onDismiss={handleDismiss}
          autoCloseMs={autoCloseMs}
        />
      ))}
    </div>
  );
}
