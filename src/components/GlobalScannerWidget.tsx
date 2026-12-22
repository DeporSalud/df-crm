"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { 
  QrCode, 
  CheckCircle2, 
  AlertTriangle, 
  X, 
  Clock, 
  User, 
  Wifi, 
  WifiOff, 
  Search, 
  ShieldCheck, 
  Sparkles,
  ArrowRight,
  Maximize2
} from "lucide-react";
import { useScannerBridge } from "@/hooks/useScannerBridge";
import { supabase } from "@/lib/supabase/client";
import { logActivity } from "@/lib/activityLogger";
import { useSede } from "@/context/SedeContext";
import HistoricoEntradasModal from "@/components/HistoricoEntradasModal";
import AccessDeniedOverlay from "@/components/AccessDeniedOverlay";
import PilatesWelcomeModal from "@/components/PilatesWelcomeModal";
import { HardwareScannerDebouncer } from "@/lib/scannerDebounce";
import { evaluateReceptionAccess, dispatchAccessDenied, getCheckInPlanSummary } from "@/lib/accessControlService";
import { playSawtoothAlarm, playSuccessChime } from "@/lib/soundUtils";
import { publishSyncEvent, subscribeSyncEvent, getClientInstanceId } from "@/lib/syncEventBus";
import {
  PilatesCheckInEvent,
  extractPilatesCodeCandidate,
  findPilatesStudentByCode,
  getPilatesDeviceId,
  getPilatesSecurityConfig,
  initPilatesCrossPcSync,
  isExplicitPilatesCode,
  processPilatesScan,
  triggerPilatesDesktopNotification,
} from "@/lib/pilatesService";
import { 
  marcarAsistenciaPorAlumnoYSesion, 
  findStudentByCodeOrText, 
  resolveClassForCheckIn,
  reconcileBonoConsumptionOnCheckIn,
  formatSedeName 
} from "@/lib/openClassService";

export interface ScanEntranceEvent {
  id: string;
  studentId: string;
  nombreCompleto: string;
  planActivo: string;
  clasesRestantes: number | null;
  estado: string;
  hora: string;
  fecha: string;
  status: "success" | "error" | "denied";
  mensaje?: string;
  nfcToken?: string;
}

function normalizeHardwarePrefixCode(rawInput: string): string {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) return "";
  if (isExplicitPilatesCode(trimmed)) {
    return extractPilatesCodeCandidate(trimmed);
  }
  if (/^(DF|POLE)[\s\-\u2013\u2014'’´`\/_?¡]/i.test(trimmed)) {
    return trimmed.replace(/[\u2013\u2014'’´`\/?¡_]/g, "-").replace(/-{2,}/g, "-");
  }
  return trimmed;
}

export default function GlobalScannerWidget() {
  const { activeSede } = useSede();
  const [isOpenModal, setIsOpenModal] = useState(false);
  const [isHistoricoModalOpen, setIsHistoricoModalOpen] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  
  // Access Denied Overlay State (R1.2, R4)
  const [accessDeniedState, setAccessDeniedState] = useState<{
    isOpen: boolean;
    studentName?: string;
    student?: any;
    reason?: string;
    motivo?: string;
    rawCode?: string;
  }>({
    isOpen: false
  });

  // Floating Entrance Toast Notification state
  const [currentNotification, setCurrentNotification] = useState<ScanEntranceEvent | null>(null);
  const notificationTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Recent entrances list (persisted in session)
  const [recentEntrances, setRecentEntrances] = useState<ScanEntranceEvent[]>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = sessionStorage.getItem("df_recent_entrances_today");
        if (saved) return JSON.parse(saved);
      } catch {}
    }
    return [];
  });

  // Hardware Scanner Debouncer (>= 2.5s) (R1.3)
  const debouncerRef = useRef(new HardwareScannerDebouncer(2500));

  // Notificaciones discretas en esquina Solo Pilates (no bloqueantes, filtradas por PC/centro)
  const [pilatesToasts, setPilatesToasts] = useState<PilatesCheckInEvent[]>([]);

  useEffect(() => {
    initPilatesCrossPcSync();

    const unsubPilatesCheckin = subscribeSyncEvent("df_pilates_checkin", (detail: PilatesCheckInEvent) => {
      if (!detail || !detail.studentId) return;
      const cfg = getPilatesSecurityConfig();
      const myDeviceId = getPilatesDeviceId();
      const myInstanceId = getClientInstanceId();
      const onPilatesRoute =
        typeof window !== "undefined" && window.location.pathname.startsWith("/admin/pilates");

      // Regla acordada con Enrique (04/12/2026):
      // El historial y Control de Sala en Vivo se actualizan en todos los ordenadores,
      // pero la notificación discreta en esquina SOLO salta en el PC donde se escaneó
      // (o en los 2 PCs del mismo centro si está activado "same_center"), jamás desde el otro centro.
      const isFromThisPc =
        !detail.senderDeviceId ||
        detail.senderDeviceId === myDeviceId ||
        detail.senderInstanceId === myInstanceId;
      const isFromSameCenter = Boolean(detail.centro && detail.centro === cfg.centro);
      const matchesPopupScope =
        isFromThisPc || (cfg.popupScope === "same_center" && isFromSameCenter);

      if ((cfg.allowReceptionWelcomeCard || onPilatesRoute) && matchesPopupScope) {
        setPilatesToasts((prev) => {
          const filtered = prev.filter((item) => item.eventUid !== detail.eventUid);
          return [detail, ...filtered].slice(0, 3);
        });
        // Aviso nativo en segundo plano solo en el puesto que corresponde
        triggerPilatesDesktopNotification(detail);
      }

      const pilEvt: ScanEntranceEvent = {
        id: detail.eventUid || "pil_scan_" + Date.now(),
        studentId: detail.studentId,
        nombreCompleto: detail.nombreCompleto,
        planActivo: `Solo Pilates · ${detail.tipoPlan}`,
        clasesRestantes: detail.sesionesRestantes,
        estado: detail.estadoCuota,
        hora: detail.horaEntrada,
        fecha: detail.fechaCorta,
        status: "success",
        mensaje: `✓ ${detail.centro || detail.origenPc} · ${detail.mensajeEstado}`,
        nfcToken: detail.codigoQr,
      };
      setRecentEntrances((prev) => {
        if (prev.some((x) => x.id === pilEvt.id)) return prev;
        return [pilEvt, ...prev.slice(0, 29)];
      });
    });

    const unsubPilatesClose = subscribeSyncEvent("df_pilates_checkin_close", (detail: any) => {
      setPilatesToasts((current) => {
        if (!detail?.eventUid) return [];
        return current.filter((item) => item.eventUid !== detail.eventUid);
      });
    });

    return () => {
      unsubPilatesCheckin();
      unsubPilatesClose();
    };
  }, []);

  const handleDismissPilatesToast = useCallback((eventUid: string) => {
    setPilatesToasts((current) => current.filter((item) => item.eventUid !== eventUid));
  }, []);

  // Sync df_checkin_denied, df_checkin_denied_close, and auto-repaired df_checkin_success across windows
  useEffect(() => {
    const handleDenied = (e: any) => {
      const detail = e.detail || e;
      setAccessDeniedState({
        isOpen: true,
        studentName: detail.student?.nombre_completo || detail.studentName,
        student: detail.student,
        reason: detail.reason,
        motivo: detail.motivo || detail.message,
        rawCode: detail.rawCode
      });
    };

    const handleDeniedClose = () => {
      setAccessDeniedState((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
    };

    const handleAutoRepairSuccess = (e: any) => {
      const detail = e?.detail || e;
      if (!detail?.autoRepaired) return;
      setAccessDeniedState((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));

      const st = detail.alumno || detail;
      const resolved = detail.resolvedClass || detail.resolved;
      const horaActual = new Date().toLocaleTimeString("es-ES", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
      const fechaActual = new Date().toLocaleDateString("es-ES", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric"
      });

      const successEvt: ScanEntranceEvent = {
        id: "scan_" + Date.now(),
        studentId: st?.id || "",
        nombreCompleto: st?.nombre_completo || "Alumna autorizada",
        planActivo: st?.plan_activo || "Clases Regulares",
        clasesRestantes: st?.clases_restantes ?? null,
        estado: "Activo",
        hora: horaActual,
        fecha: fechaActual,
        status: "success",
        mensaje: `✓ Autorizado en 1 clic • ${resolved?.claseNombre || "Acceso a instalaciones"}`
      };
      showNotification(successEvt);
      setRecentEntrances((prev) => [successEvt, ...prev.slice(0, 29)]);
    };

    window.addEventListener("df_checkin_denied" as any, handleDenied);
    window.addEventListener("df_checkin_denied_close" as any, handleDeniedClose);
    window.addEventListener("df_checkin_success" as any, handleAutoRepairSuccess);

    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel("dance_factory_sync");
      bc.onmessage = (evt) => {
        if (evt.data?.type === "df_checkin_denied") {
          handleDenied(evt.data.detail || evt.data);
        } else if (evt.data?.type === "df_checkin_denied_close") {
          handleDeniedClose();
        }
      };
    } catch {}

    return () => {
      window.removeEventListener("df_checkin_denied" as any, handleDenied);
      window.removeEventListener("df_checkin_denied_close" as any, handleDeniedClose);
      window.removeEventListener("df_checkin_success" as any, handleAutoRepairSuccess);
      if (bc) bc.close();
    };
  }, []);

  // Guardar en sessionStorage
  useEffect(() => {
    if (typeof window !== "undefined") {
      try {
        sessionStorage.setItem("df_recent_entrances_today", JSON.stringify(recentEntrances.slice(0, 30)));
      } catch {}
    }
  }, [recentEntrances]);

  // Función para buscar alumno con limpieza exhaustiva de tokens y soporte omnicanal
  const findStudent = async (rawCode: string) => {
    return await findStudentByCodeOrText(rawCode);
  };

  // Procesamiento central del escaneo con Debounce >= 2.5s y Evaluación Canónica de Accesos
  const handleGlobalScan = useCallback(async (rawScannedCode: string) => {
    const raw = rawScannedCode.trim();
    if (!raw) return;

    // Concurrency lock: impedir escaneos simultáneos en curso
    if (isProcessing) return;

    // 0. Intercepción Prioritaria Solo Pilates (Horario Libre 24h • Cero sirenas rojas)
    if (isExplicitPilatesCode(raw) || findPilatesStudentByCode(raw)) {
      const normalizedPilCode = extractPilatesCodeCandidate(raw);
      setIsProcessing(true);
      try {
        const pilRes = await processPilatesScan(raw);
        if (pilRes.debounced) return;
        if (pilRes.notFoundPilatesCode) {
          const warnEvt: ScanEntranceEvent = {
            id: "pil_warn_" + Date.now(),
            studentId: "",
            nombreCompleto: "Código Pilates no asignado",
            planActivo: "Solo Pilates",
            clasesRestantes: null,
            estado: "Sin asignar",
            hora: new Date().toLocaleTimeString("es-ES", {
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            }),
            fecha: new Date().toLocaleDateString("es-ES", {
              day: "2-digit",
              month: "2-digit",
              year: "numeric",
            }),
            status: "error",
            mensaje: `El código ${normalizedPilCode} aún no está vinculado a ninguna ficha en Solo Pilates.`,
            nfcToken: normalizedPilCode,
          };
          showNotification(warnEvt);
          return;
        }
        if (pilRes.event) {
          playSuccessChime();
          return;
        }
      } finally {
        setIsProcessing(false);
      }
    }

    const normalizedCode = normalizeHardwarePrefixCode(raw);

    // R1.3: Debounce robusto >= 2.5s vía HardwareScannerDebouncer
    const debounceRes = debouncerRef.current.processScan(normalizedCode);
    if (!debounceRes.accepted) {
      return;
    }

    setIsProcessing(true);

    const horaActual = new Date().toLocaleTimeString("es-ES", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
    const fechaActual = new Date().toLocaleDateString("es-ES", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    });

    try {
      const student = await findStudent(normalizedCode);

      if (!student) {
        playFeedbackSound("error");
        setAccessDeniedState({
          isOpen: true,
          studentName: undefined,
          student: undefined,
          reason: "ALUMNO_NO_ENCONTRADO",
          motivo: "Código escaneado no reconocido o alumno inexistente",
          rawCode: raw
        });
        dispatchAccessDenied({
          reason: "ALUMNO_NO_ENCONTRADO",
          message: "⛔ ACCESO DENEGADO: Código no reconocido o alumno inexistente. Pasar por mostrador de recepción",
          rawCode: raw
        });

        const errorEvt: ScanEntranceEvent = {
          id: "scan_" + Date.now(),
          studentId: "",
          nombreCompleto: "Código No Reconocido",
          planActivo: "Sin registrar",
          clasesRestantes: null,
          estado: "Desconocido",
          hora: horaActual,
          fecha: fechaActual,
          status: "error",
          mensaje: `Código escaneado: ${raw}`,
          nfcToken: raw
        };
        showNotification(errorEvt);
        setRecentEntrances(prev => [errorEvt, ...prev.slice(0, 29)]);
        return;
      }

      // R1.1: Evaluación canónica unificada de acceso
      const evalResult = evaluateReceptionAccess(student);

      if (!evalResult.granted) {
        playFeedbackSound("error");
        setAccessDeniedState({
          isOpen: true,
          studentName: student.nombre_completo,
          student,
          reason: evalResult.reason,
          motivo: evalResult.motivoDetallado || evalResult.message,
          rawCode: raw
        });
        dispatchAccessDenied({
          student,
          reason: evalResult.reason,
          message: evalResult.message,
          rawCode: raw
        });

        const deniedEvt: ScanEntranceEvent = {
          id: "scan_" + Date.now(),
          studentId: student.id,
          nombreCompleto: student.nombre_completo,
          planActivo: student.plan_activo || "Sin plan activo",
          clasesRestantes: student.clases_restantes ?? 0,
          estado: student.estado || "Inactivo",
          hora: horaActual,
          fecha: fechaActual,
          status: "denied",
          mensaje: evalResult.message
        };
        showNotification(deniedEvt);
        setRecentEntrances(prev => [deniedEvt, ...prev.slice(0, 29)]);

        logActivity({
          origen: "recepcion",
          tipo_evento: "checkin_denegado",
          descripcion: `Acceso denegado: ${student.nombre_completo} está ${evalResult.motivoDetallado || evalResult.reason}`,
          usuario_afectado: student.nombre_completo,
          sede: activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla"
        });
        return;
      }

      // 3. Check-in Válido: Resolución inteligente de clase (prioriza clase regular matriculada hoy o reserva Open Class)
      let preferredClaseId: string | null = null;
      if (typeof window !== "undefined") {
        preferredClaseId = sessionStorage.getItem("df_active_reception_clase_id");
      }

      const resolved = await resolveClassForCheckIn(student, activeSede, preferredClaseId);

      const asistenciaPayload: any = {
        alumno_id: student.id,
        fecha_hora: new Date().toISOString(),
        ...(resolved.claseId ? { clase_id: resolved.claseId } : {})
      };

      const { error: assistError } = await supabase.from("asistencias").insert([asistenciaPayload]);

      if (assistError) {
        console.warn("[GlobalScanner] Nota de inserción asistencia:", assistError.message);
      }

      // Conciliar consumo de bono (nunca descuenta en clase regular; solo si entra a Open Class sin reserva previa)
      const reconcileRes = await reconcileBonoConsumptionOnCheckIn(student, resolved.claseId, resolved.horaInicio, {
        isOpenClass: resolved.isOpenClass,
        isRegularClass: resolved.isRegular,
      });

      // Sincronizar asistencia en Open Class ÚNICAMENTE si la clase resuelta es una Open Class
      if (resolved.isOpenClass && resolved.claseId) {
        try {
          const todayNow = new Date();
          const y = todayNow.getFullYear();
          const m = String(todayNow.getMonth() + 1).padStart(2, "0");
          const d = String(todayNow.getDate()).padStart(2, "0");
          const todayISO = `${y}-${m}-${d}`;
          marcarAsistenciaPorAlumnoYSesion(student.id, resolved.claseId, todayISO);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event("df_reservas_updated"));
          }
        } catch (e) {}
      }

      // 4. Feedback Sonoro y Notificación Visual
      playFeedbackSound("success");

      const planSummary = getCheckInPlanSummary(student, resolved, reconcileRes);
      const timingNotice = resolved.timingMessage ? ` • ${resolved.timingMessage}` : "";
      const notificationDetail = `${planSummary.saldoInfo} • ${resolved.claseNombre}${timingNotice}`;

      // Log en auditoría
      await logActivity({
        origen: "recepcion",
        tipo_evento: "checkin",
        descripcion: `Validación automática escáner QR/NFC (${notificationDetail})`,
        usuario_afectado: student.nombre_completo,
        sede: resolved.sede ? formatSedeName(resolved.sede) : (activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla")
      });

      // Disparar evento para que páginas abiertas se enteren
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("df_checkin_success", { detail: { ...student, resolvedClass: resolved, reconcileResult: reconcileRes } }));
      }

      const successEvt: ScanEntranceEvent = {
        id: "scan_" + Date.now(),
        studentId: student.id,
        nombreCompleto: student.nombre_completo,
        planActivo: planSummary.displayPlan,
        clasesRestantes: planSummary.isRegular ? null : student.clases_restantes,
        estado: "Activo",
        hora: horaActual,
        fecha: fechaActual,
        status: "success",
        mensaje: notificationDetail
      };

      showNotification(successEvt);
      setRecentEntrances(prev => [successEvt, ...prev.slice(0, 29)]);

    } catch (err) {
      console.error("[GlobalScanner] Error durante el proceso de escaneo:", err);
    } finally {
      setIsProcessing(false);
    }
  }, [activeSede]);

  const showNotification = (evt: ScanEntranceEvent) => {
    if (notificationTimeoutRef.current) {
      clearTimeout(notificationTimeoutRef.current);
    }
    setCurrentNotification(evt);
    // Mostrar por 8 segundos y desvanecer
    notificationTimeoutRef.current = setTimeout(() => {
      setCurrentNotification(null);
    }, 8000);
  };

  // Conexión oficial al puente WebSocket de hardware (OBZ RF-70 o puente Windows en ws://localhost:8080)
  const { isConnected: isBridgeConnected, playFeedbackSound } = useScannerBridge({
    onScan: handleGlobalScan,
    wsUrl: "ws://localhost:8080"
  });

  // Notificar estado del puente a otras pantallas
  useEffect(() => {
    if (typeof window !== "undefined") {
      sessionStorage.setItem("df_bridge_connected", String(isBridgeConnected));
      window.dispatchEvent(new CustomEvent("df_bridge_status", { detail: { isConnected: isBridgeConnected } }));
    }
  }, [isBridgeConnected]);

  // Canal B: Teclado Hardware Wedge (interceptar si el escáner escribe caracteres directamente)
  useEffect(() => {
    let keyBuffer = "";
    let lastKeyTime = 0;
    let fastKeyCount = 0;

    const handleKeyDown = (e: KeyboardEvent) => {
      const now = Date.now();
      const target = e.target as HTMLElement | null;
      if (target && typeof target.closest === "function" && target.closest('[data-ignore-scanner="true"]')) {
        keyBuffer = "";
        fastKeyCount = 0;
        return;
      }
      const isInput = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"));

      const gap = lastKeyTime > 0 ? now - lastKeyTime : Number.POSITIVE_INFINITY;
      // Si el tiempo entre teclas es muy rápido (< 60ms), es característico de un lector hardware
      const isFastScan = gap < 60;
      lastKeyTime = now;

      if (e.key === "Enter") {
        if (keyBuffer.trim().length >= 4) {
          const codeToProcess = keyBuffer.trim();
          const wasRapidBurst = fastKeyCount >= 3;
          keyBuffer = "";
          fastKeyCount = 0;
          const upper = codeToProcess.toUpperCase();
          // Reconocer prefijos de lector HID US/ES: PIL', PIL-, PIL/, PIL1282, DF', DF-, POLE', POLE-
          const isKnownScannerPrefix =
            /^(PIL|DF|POLE)([\s\-\u2013\u2014'’´`\/_?¡]|\d)/i.test(upper) ||
            upper.startsWith("DF'") ||
            upper.startsWith("PIL'") ||
            upper.startsWith("POLE'") ||
            upper.startsWith("DF-") ||
            upper.startsWith("PIL-") ||
            upper.startsWith("POLE-");
          // En modo Kiosco/TPV sin foco en un input (!isInput), o cuando es ráfaga rápida / prefijo QR conocido
          if (
            !isInput ||
            isFastScan ||
            wasRapidBurst ||
            isKnownScannerPrefix
          ) {
            e.preventDefault();
            e.stopPropagation();
            handleGlobalScan(normalizeHardwarePrefixCode(codeToProcess));
          }
        } else {
          keyBuffer = "";
          fastKeyCount = 0;
        }
        return;
      }

      // Solo acumular teclas de caracteres imprimibles (incluyendo ' ’ ´ ` / ? ¡ en layout ES)
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (!isInput) {
          if (gap > 450) {
            keyBuffer = e.key;
            fastKeyCount = 0;
          } else {
            keyBuffer += e.key;
            if (isFastScan) fastKeyCount += 1;
          }
        } else {
          // Conservar el 1er carácter al inicio de una ráfaga en input para no perder la "P" de "PIL'1282"
          if (isFastScan) {
            keyBuffer += e.key;
            fastKeyCount += 1;
          } else {
            keyBuffer = e.key;
            fastKeyCount = 0;
          }
        }
      }

      // Resetear buffer si pasa más de 450ms sin teclas
      setTimeout(() => {
        if (Date.now() - lastKeyTime > 450 && keyBuffer.length > 0) {
          keyBuffer = "";
          fastKeyCount = 0;
        }
      }, 500);
    };

    // Canal C: Custom Events y postMessage desde el puente
    const handleCustomScanEvent = (e: any) => {
      if (e.detail) {
        const code = typeof e.detail === "string" ? e.detail : e.detail.code || e.detail.qr;
        if (code) handleGlobalScan(code);
      }
    };

    const handleMessageEvent = (e: MessageEvent) => {
      try {
        if (e.data && (e.data.type === "SCANNER_READ" || e.data.type === "DF_SCAN")) {
          const code = e.data.code || e.data.data || e.data.qr;
          if (code) handleGlobalScan(code);
        }
      } catch {}
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("df_scanner_read" as any, handleCustomScanEvent);
    window.addEventListener("message", handleMessageEvent);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("df_scanner_read" as any, handleCustomScanEvent);
      window.removeEventListener("message", handleMessageEvent);
    };
  }, [handleGlobalScan]);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (manualInput.trim()) {
      handleGlobalScan(manualInput.trim());
      setManualInput("");
    }
  };

  return (
    <>
      {/* ========================================================================= */}
      {/* 1. TARJETA FLOTANTE DE NOTIFICACIÓN DE ENTRADA (POPUP AUTOMÁTICO AL ESCANEAR) */}
      {/* ========================================================================= */}
      {currentNotification && (
        <div className="fixed bottom-24 right-6 sm:right-24 z-50 max-w-sm w-[90vw] sm:w-80 animate-in slide-in-from-bottom-5 fade-in duration-300">
          <div className={`p-4 rounded-2xl shadow-2xl border backdrop-blur-xl ${
            currentNotification.status === "success" 
              ? "bg-slate-950/95 border-emerald-500/50 shadow-emerald-500/20" 
              : currentNotification.status === "denied"
              ? "bg-slate-950/95 border-rose-500 shadow-rose-500/40 ring-2 ring-rose-500/30 animate-pulse"
              : "bg-slate-950/95 border-rose-500/50 shadow-rose-500/20"
          }`}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className={`w-11 h-11 rounded-xl flex items-center justify-center font-bold text-base shrink-0 shadow-md ${
                  currentNotification.status === "success"
                    ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                    : currentNotification.status === "denied"
                    ? "bg-rose-500/25 text-rose-300 border border-rose-500/50"
                    : "bg-rose-500/20 text-rose-400 border border-rose-500/30"
                }`}>
                  {currentNotification.status === "success" ? (
                    <CheckCircle2 size={22} className="text-emerald-400" />
                  ) : currentNotification.status === "denied" ? (
                    <AlertTriangle size={22} className="text-rose-400" />
                  ) : (
                    <X size={22} className="text-rose-400" />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full inline-block mb-1 ${
                    currentNotification.status === "success"
                      ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/25"
                      : currentNotification.status === "denied"
                      ? "bg-rose-500/25 text-rose-300 border border-rose-500/40"
                      : "bg-rose-500/15 text-rose-400 border border-rose-500/25"
                  }`}>
                    {currentNotification.status === "success" ? "✓ ACCESO CONCEDIDO" : currentNotification.status === "denied" ? "⚠️ ACCESO DENEGADO" : "✕ ERROR DE LECTURA"}
                  </span>
                  <h4 className="text-sm font-bold text-white truncate">
                    {currentNotification.nombreCompleto}
                  </h4>
                  <p className="text-[11px] text-slate-300 mt-0.5 truncate">
                    {currentNotification.mensaje || currentNotification.planActivo}
                  </p>
                </div>
              </div>

              <button
                onClick={() => setCurrentNotification(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors shrink-0"
              >
                <X size={16} />
              </button>
            </div>

            <div className="mt-3 pt-2.5 border-t border-white/10 flex items-center justify-between text-[10px] text-slate-400 font-mono">
              <span className="flex items-center gap-1">
                <Clock size={12} className="text-slate-500" />
                {currentNotification.hora}
              </span>
              <button
                onClick={() => {
                  setCurrentNotification(null);
                  setIsOpenModal(true);
                }}
                className="text-amber-400 hover:underline font-sans font-bold"
              >
                Ver registro completo →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 2. BOTÓN FLOTANTE DEL ESCÁNER DE RECEPCIÓN (ACCESIBLE EN TODO EL CRM) */}
      {/* ========================================================================= */}
      <div className="fixed bottom-6 right-24 z-40 flex items-center">
        <button
          onClick={() => setIsOpenModal(true)}
          className={`w-14 h-14 rounded-2xl bg-gradient-to-br from-slate-900 via-slate-800 to-[#10192e] text-white flex items-center justify-center shadow-2xl border transition-all duration-200 hover:scale-110 active:scale-95 cursor-pointer group relative ${
            isBridgeConnected 
              ? "border-emerald-500/50 shadow-emerald-500/20 hover:border-emerald-400" 
              : "border-amber-500/50 shadow-amber-500/20 hover:border-amber-400"
          }`}
          title={isBridgeConnected ? "Lector QR Conectado (ws://localhost:8080) • Activo en todas las pantallas" : "Lector QR en Espera (Modo USB) • Clic para ver registro"}
        >
          {/* Indicador LED de conexión con el puente Windows */}
          <span className="absolute -top-1 -right-1 flex h-3.5 w-3.5">
            {isBridgeConnected && (
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
            )}
            <span
              className={`relative inline-flex rounded-full h-3.5 w-3.5 border-2 border-slate-900 ${
                isBridgeConnected ? "bg-emerald-400" : "bg-amber-400"
              }`}
            ></span>
          </span>

          <QrCode 
            size={24} 
            className={`transition-transform group-hover:scale-110 ${
              isBridgeConnected ? "text-emerald-300" : "text-amber-300"
            }`} 
          />
        </button>
      </div>

      {/* ========================================================================= */}
      {/* 3. MODAL COMPLETO DE CONTROL DE ACCESOS Y REGISTRO EN VIVO */}
      {/* ========================================================================= */}
      {isOpenModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-3xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 space-y-5 shadow-2xl relative animate-in zoom-in-95 duration-200">
            
            {/* Header */}
            <div className="flex items-start justify-between">
              <div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-[var(--color-secondary)]">
                  RECEPCIÓN GLOBAL • DANCE FACTORY
                </span>
                <h2 className="text-xl font-bold text-white mt-0.5 flex items-center gap-2">
                  <QrCode size={20} className="text-emerald-400" />
                  <span>Control de Accesos & Escáner</span>
                </h2>
              </div>
              <button
                onClick={() => setIsOpenModal(false)}
                className="p-2 rounded-full bg-[var(--color-bg)] text-slate-400 hover:text-white border border-[var(--color-border)] transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Estado del Puente de Windows */}
            <div className={`p-3.5 rounded-2xl border flex items-center justify-between text-xs ${
              isBridgeConnected 
                ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                : "bg-amber-500/10 border-amber-500/30 text-amber-300"
            }`}>
              <div className="flex items-center gap-2.5">
                {isBridgeConnected ? <Wifi size={16} /> : <WifiOff size={16} />}
                <div>
                  <strong className="block">
                    {isBridgeConnected ? "Puente Lector QR Conectado" : "Puente Lector en Espera"}
                  </strong>
                  <span className="text-[10px] text-slate-400">
                    {isBridgeConnected 
                      ? "Escucha activa en ws://localhost:8080 y emulación USB"
                      : "Reintentando conexión automática con el puente local (ws://localhost:8080)"}
                  </span>
                </div>
              </div>
              <span className="font-mono text-[10px] uppercase px-2 py-0.5 rounded bg-black/30 font-bold">
                {isBridgeConnected ? "ONLINE" : "STANDBY"}
              </span>
            </div>

            {/* Test Manual / Entrada por Teclado */}
            <form onSubmit={handleManualSubmit} className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-300 uppercase tracking-wider block">
                Comprobación Manual o Lector de Mano
              </label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <input
                    type="text"
                    data-ignore-scanner="true"
                    placeholder="Escanear o teclear código QR, DNI o Token..."
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    className="w-full pl-3.5 pr-3 py-2.5 bg-[var(--color-bg)] border border-[var(--color-border)] rounded-xl text-white text-xs focus:outline-none focus:border-emerald-500 placeholder:text-slate-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!manualInput.trim() || isProcessing}
                  className="px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-bold text-xs transition-all shadow-md active:scale-95 cursor-pointer"
                >
                  Validar
                </button>
              </div>
            </form>

            {/* Registro de Entradas en Vivo */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                  Entradas Recientes de Hoy
                </span>
                <span className="text-[10px] font-mono text-slate-400 bg-white/5 px-2 py-0.5 rounded">
                  {recentEntrances.length} registros
                </span>
              </div>

              <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1 divide-y divide-white/5">
                {recentEntrances.length === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-500">
                    No se han registrado lecturas en esta sesión todavía.
                  </div>
                ) : (
                  recentEntrances.map((item) => (
                    <div key={item.id} className="pt-2 flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className={`w-7 h-7 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${
                          item.status === "success" 
                            ? "bg-emerald-500/20 text-emerald-400" 
                            : item.status === "denied" 
                            ? "bg-amber-500/20 text-amber-400" 
                            : "bg-rose-500/20 text-rose-400"
                        }`}>
                          {item.status === "success" ? "✓" : "✕"}
                        </div>
                        <div className="min-w-0">
                          <strong className="text-white block truncate text-xs">
                            {item.nombreCompleto}
                          </strong>
                          <span className="text-[10px] text-slate-400 truncate block">
                            {item.planActivo}
                          </span>
                        </div>
                      </div>
                      <span className="text-[10px] font-mono text-slate-400 shrink-0 ml-2">
                        {item.hora}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="pt-3 border-t border-white/10 flex items-center justify-between gap-2">
              <button
                onClick={() => {
                  setIsOpenModal(false);
                  setIsHistoricoModalOpen(true);
                }}
                className="flex items-center gap-1.5 text-emerald-400 hover:text-emerald-300 text-xs font-bold transition-colors cursor-pointer"
                title="Abrir histórico diario y control de accesos"
              >
                <span>📅 Ver Histórico Completo →</span>
              </button>

              <button
                onClick={() => setIsOpenModal(false)}
                className="px-4 py-2 rounded-xl bg-[var(--color-bg)] hover:bg-white/10 text-slate-300 text-xs font-bold border border-white/10 transition-colors cursor-pointer"
              >
                Cerrar Panel
              </button>
            </div>

          </div>
        </div>
      )}

      {/* Modal de Histórico Diario y Control de Accesos */}
      <HistoricoEntradasModal
        isOpen={isHistoricoModalOpen}
        onClose={() => setIsHistoricoModalOpen(false)}
      />

      {/* Notificación discreta en esquina inferior derecha • Solo Pilates (No bloqueante) */}
      <PilatesWelcomeModal
        events={pilatesToasts}
        onDismiss={handleDismissPilatesToast}
      />

      {/* Pantalla Completa de Alerta Roja Parpadeante de Acceso Denegado (R1.2, R4) */}
      <AccessDeniedOverlay
        isOpen={accessDeniedState.isOpen}
        studentName={accessDeniedState.studentName}
        student={accessDeniedState.student}
        reason={accessDeniedState.reason}
        motivo={accessDeniedState.motivo}
        rawCode={accessDeniedState.rawCode}
        onClose={() => setAccessDeniedState(prev => ({ ...prev, isOpen: false }))}
      />
    </>
  );
}
