"use client";

import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import Link from "next/link";
import TopHeader from "@/components/layout/TopHeader";
import { useSede } from "@/context/SedeContext";
import { supabase } from "@/lib/supabase/client";
import { subscribeSyncEvent, publishSyncEvent } from "@/lib/syncEventBus";
import AppModal, { ModalState } from "@/components/AppModal";
import { logActivity } from "@/lib/activityLogger";
import { registrarNuevoPago, cobrarPagoPendiente } from "@/lib/pagosService";
import HistoricoEntradasModal from "@/components/HistoricoEntradasModal";
import OpenClassAsistentesModal from "@/components/OpenClassAsistentesModal";
import { isRegularClassStudent, isTeacherProfile, calculateBonoExpirationDate } from "@/lib/matriculaService";
import { getEndOfDayMadrid } from "@/lib/timezones";
import { 
  Calendar, Users, Clock, Sparkles, CheckCircle2, ChevronRight, 
  CalendarDays, Flame, Building2, Edit3, Camera, UserPlus, Gift
} from "lucide-react";
import { isOpenClassCuadrante } from "@/lib/classScheduleUtils";
import {
  getUpcomingCalendarDates,
  createCalendarDayFromISO,
  createCalendarDayFromDate,
  cleanDateISO,
  formatFullCalendarDate,
  CalendarDayItem,
  getSesionReservasCount,
  isSesionCompleta,
  getOpenClassReservas,
  DEFAULT_STUDIO2_OPEN_CLASSES,
  normalizeDay,
  normalizeSede,
  marcarAsistenciaPorAlumnoYSesion,
  marcarAsistenciaPorAlumnoEnFecha,
  syncReservasFromSupabase,
  getReservasCountForDate,
  findStudentByCodeOrText,
  resolveClassForCheckIn,
  reconcileBonoConsumptionOnCheckIn,
  formatSedeName,
  isSesionSuspendida,
  hydrateSuspendedSessionsFromClasses
} from "@/lib/openClassService";
import AccessDeniedOverlay from "@/components/AccessDeniedOverlay";
import WebcamScannerModal from "@/components/WebcamScannerModal";
import { HardwareScannerDebouncer } from "@/lib/scannerDebounce";
import { evaluateReceptionAccess, dispatchAccessDenied, hasActiveRegularEnrollment, getCheckInPlanSummary } from "@/lib/accessControlService";
import { playSawtoothAlarm, playSuccessChime } from "@/lib/soundUtils";
import {
  isPilatesProfile,
  isExplicitPilatesCode,
  findPilatesStudentByCode,
  processPilatesScan,
} from "@/lib/pilatesService";
import { isClassActiveOnDate, getTeacherForClassDate } from "@/lib/classScheduleUtils";

const playSuccessSound = () => {
  playSuccessChime();
};

const playErrorSound = () => {
  playSawtoothAlarm();
};

export default function AdminDashboardRecepcion() {
  const { activeSede } = useSede();

  // State for modal
  const [appModal, setAppModal] = useState<ModalState>({ isOpen: false, message: "" });
  const [isHistoricoModalOpen, setIsHistoricoModalOpen] = useState(false);

  // State for pending bono requests in reception
  const [pendingBonoRequests, setPendingBonoRequests] = useState<any[]>([]);
  // State for locked teachers requiring Reception unlock
  const [lockedTeachers, setLockedTeachers] = useState<any[]>([]);
  const [tareaFiltro, setTareaFiltro] = useState<"todas" | "seguridad" | "pagos">("todas");

  // 1. Pending Bono Requests Loader
  const loadPendingBonoRequests = useCallback(async () => {
    try {
      // Fetch pending requests from Supabase database
      const { data: dbPending } = await supabase
        .from("alumnos")
        .select("*")
        .ilike("plan_activo", "Pendiente:%");

      const dbMapped = (dbPending || []).map(student => {
        const raw = student.plan_activo || "";
        const match = raw.match(/Pendiente:\s*([^(]+)(?:\(([^)]+)\))?/);
        const bonoNombre = match ? match[1].trim() : raw.replace(/^Pendiente:\s*/i, "").trim();
        const extraInfo = match && match[2] ? match[2].trim() : "";
        const isTransfer = raw.toLowerCase().includes("transferencia");

        return {
          id: student.id,
          student_id: student.id,
          student_name: student.nombre_completo,
          student_email: student.email,
          bono_nombre: bonoNombre,
          bono_precio: extraInfo || "En recepción",
          metodo_pago: isTransfer ? "Transferencia Bancaria" : "Recepción",
          fecha: "Hoy",
          estado: isTransfer ? "Pendiente de verificación bancaria" : "Pendiente de cobro en Recepción"
        };
      });

      // Pure Supabase Cloud State: ZERO localStorage reliance
      setPendingBonoRequests(dbMapped);
    } catch (e) {
      setPendingBonoRequests([]);
    }
  }, []);

  // 2. Teacher Security Lockouts Loader
  const loadTeacherLockouts = useCallback(async () => {
    try {
      const { data } = await supabase
        .from("alumnos")
        .select("id, nombre_completo, email, estado, sede, plan_activo")
        .ilike("estado", "%Bloqueado%");

      const dbLocked = [...(data || [])];

      // Also check localStorage for local teacher locks
      if (typeof window !== "undefined") {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith("df_sec_lockout_teacher_")) {
            const teacherId = key.replace("df_sec_lockout_teacher_", "");
            try {
              const parsed = JSON.parse(localStorage.getItem(key) || "{}");
              if (parsed.failedCount >= 3 || parsed.isPermanentLock) {
                if (!dbLocked.some(d => d.id === `docente_${teacherId}` || d.id === teacherId)) {
                  dbLocked.push({
                    id: `docente_${teacherId}`,
                    nombre_completo: `Profesor (${teacherId})`,
                    email: `${teacherId}@dancefactory.es`,
                    estado: "Bloqueado por 3 fallos de PIN",
                    sede: "castilla",
                    plan_activo: "Docente Dance Factory"
                  });
                }
              }
            } catch (e) {}
          }
        }
      }

      setLockedTeachers(dbLocked);
    } catch (e) {
      setLockedTeachers([]);
    }
  }, []);

  const totalTareasPendientes = lockedTeachers.length + pendingBonoRequests.length;

  // State for today's classes & check-ins
  const [clasesHoy, setClasesHoy] = useState<any[]>([]);
  const [selectedClaseId, setSelectedClaseId] = useState<string | null>(null);
  const [todayCheckins, setTodayCheckins] = useState<any[]>([]);

  // View mode for left column: regular classes of today vs Open Classes by calendar date
  const [clasesTab, setClasesTab] = useState<"regulares" | "openclass">("regulares");

  // Open Classes & Calendar State
  const calendarDays = useMemo(() => getUpcomingCalendarDates(60), []);
  const [selectedCalendarDay, setSelectedCalendarDay] = useState<CalendarDayItem>(() => calendarDays[0]);
  const [allOpenClasses, setAllOpenClasses] = useState<any[]>(DEFAULT_STUDIO2_OPEN_CLASSES);

  // Modal state for viewing attendees of an Open Class session
  const [asistentesModalState, setAsistentesModalState] = useState<{
    isOpen: boolean;
    clase: any | null;
    calendarDay: CalendarDayItem | null;
    initialAddMode?: "cortesia" | "bono" | null;
    allowClassSwitch?: boolean;
  }>({
    isOpen: false,
    clase: null,
    calendarDay: null,
    initialAddMode: null,
    allowClassSwitch: false
  });

  // Revision / tick counter to re-render counts on df_reservas_updated
  const [reservasTick, setReservasTick] = useState(0);

  // Filtered Open Classes for the selected calendar date
  const openClassesForSelectedDay = useMemo(() => {
    if (!selectedCalendarDay) return [];
    const normDay = normalizeDay(selectedCalendarDay.dayName);
    return allOpenClasses
      .filter(c => normalizeDay(c.dia_semana) === normDay && isClassActiveOnDate(c, selectedCalendarDay.dateISO))
      .map(c => ({
        ...c,
        raw_profesor: c.raw_profesor ?? c.profesor,
        profesor: getTeacherForClassDate(c, selectedCalendarDay.dateISO)
      }));
  }, [allOpenClasses, selectedCalendarDay, reservasTick]);

  const handleSelectCalendarDay = (day: CalendarDayItem) => {
    setSelectedCalendarDay(day);
    if (clasesTab === "openclass") {
      const normDay = normalizeDay(day.dayName);
      const dayClasses = allOpenClasses.filter(c => normalizeDay(c.dia_semana) === normDay);
      if (dayClasses.length > 0) {
        setSelectedClaseId(dayClasses[0].id);
      }
    }
    syncReservasFromSupabase().then(() => setReservasTick(prev => prev + 1));
  };

  // State for metrics
  const [metrics, setMetrics] = useState({
    checkinsCount: 0,
    ocupacionPorcentaje: 0,
    alumnosActivos: 0
  });

  // State for check-in scanner
  const [qrCode, setQrCode] = useState("");
  const [manualSearch, setManualSearch] = useState("");
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [flashState, setFlashState] = useState<'success' | 'error' | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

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
  const [isWebcamOpen, setIsWebcamOpen] = useState(false);

  const qrInputRef = useRef<HTMLInputElement>(null);
  const debouncerRef = useRef<HardwareScannerDebouncer>(new HardwareScannerDebouncer(2500));

  // Today's day name in Spanish
  const days = ["DOMINGO", "LUNES", "MARTES", "MIÉRCOLES", "JUEVES", "VIERNES", "SÁBADO"];
  const todayStr = days[new Date().getDay()];

  // Fetch today's classes and metrics
  const fetchData = useCallback(async () => {
    setIsLoading(true);

    // 1. Fetch Today's Classes
    let queryClases = supabase.from("clases_cuadrante").select("*").eq("dia_semana", todayStr);
    if (activeSede !== "consolidado") {
      if (activeSede === "tejar") {
        queryClases = queryClases.in("sede", ["tejar", "studio", "mostoles"]);
      } else {
        queryClases = queryClases.in("sede", ["castilla", "alcorcon"]);
      }
    }
    queryClases = queryClases.order("hora_inicio", { ascending: true });
    const { data: clasesData } = await queryClases;
    
    const todayDateISO = cleanDateISO(new Date().toISOString());
    const activeClasesHoy = (clasesData || [])
      .filter((c: any) => isClassActiveOnDate(c, todayDateISO))
      .map((c: any) => ({
        ...c,
        raw_profesor: c.profesor,
        profesor: getTeacherForClassDate(c, todayDateISO)
      }));
    setClasesHoy(activeClasesHoy);
    if (activeClasesHoy.length > 0 && !selectedClaseId) {
      setSelectedClaseId(activeClasesHoy[0].id);
    }

    // 2. Fetch Today's Check-ins (Asistencias) strictly filtered by activeSede
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const { data: allAsistenciasToday, error: asistError } = await supabase
      .from("asistencias")
      .select(`
        id,
        fecha_hora,
        clase_id,
        alumno_id,
        alumnos (
          id,
          nombre_completo,
          plan_activo,
          dni,
          sede
        ),
        clases_cuadrante (
          id,
          nombre_clase,
          profesor,
          sede
        )
      `)
      .gte("fecha_hora", startOfDay.toISOString())
      .order("fecha_hora", { ascending: false });

    if (asistError) {
      console.warn("[AdminPage] Error querying asistencias:", asistError);
    }

    // Filter check-ins strictly according to activeSede (excluding Solo Pilates)
    const filteredCheckins = (allAsistenciasToday || []).filter((item: any) => {
      const itemAlumno = Array.isArray(item.alumnos) ? item.alumnos[0] : item.alumnos;
      if (isPilatesProfile(itemAlumno)) return false;

      if (activeSede === "consolidado") return true;

      const itemClase = Array.isArray(item.clases_cuadrante) ? item.clases_cuadrante[0] : item.clases_cuadrante;

      // Primary check: if check-in is linked to a class, evaluate the class sede
      const sedeClase = (itemClase?.sede || "").toLowerCase();
      if (sedeClase) {
        if (activeSede === "tejar") {
          return sedeClase.includes("tejar") || sedeClase.includes("studio 1") || sedeClase.includes("mostoles");
        } else {
          return sedeClase.includes("castilla") || sedeClase.includes("studio 2") || sedeClase.includes("alcorcon");
        }
      }

      // Fallback for general facility check-ins (clase_id is null): evaluate student's home branch
      const sedeAlumno = (itemAlumno?.sede || "").toLowerCase();
      if (activeSede === "tejar") {
        return sedeAlumno.includes("tejar") || sedeAlumno.includes("studio 1") || sedeAlumno.includes("mostoles");
      } else {
        return sedeAlumno.includes("castilla") || sedeAlumno.includes("studio 2") || sedeAlumno.includes("alcorcon");
      }
    });

    setTodayCheckins(
      filteredCheckins.slice(0, 10).map((item: any) => {
        const rawClase = Array.isArray(item.clases_cuadrante) ? item.clases_cuadrante[0] : item.clases_cuadrante;
        if (!rawClase) return item;
        return {
          ...item,
          clases_cuadrante: {
            ...rawClase,
            raw_profesor: rawClase.profesor,
            profesor: getTeacherForClassDate(rawClase, item.fecha_hora)
          }
        };
      })
    );

    // 3. Fetch Active Students Count (excluding Solo Pilates)
    let queryAlumnos = supabase
      .from("alumnos")
      .select("id", { count: "exact" })
      .eq("estado", "Activo")
      .neq("sede", "pilates");
    if (activeSede !== "consolidado") {
      if (activeSede === "tejar") {
        queryAlumnos = queryAlumnos.in("sede", ["tejar", "studio", "mostoles"]);
      } else {
        queryAlumnos = queryAlumnos.in("sede", ["castilla", "alcorcon"]);
      }
    }
    const { count: alumnosCount } = await queryAlumnos;

    const checkinsCount = filteredCheckins.length;
    const totalCapacidad = (clasesData || []).reduce((acc: number, c: any) => acc + (c.aforo_maximo || 15), 0);
    const ocupacionPorcentaje = totalCapacidad > 0 ? Math.min(100, Math.round((checkinsCount / totalCapacidad) * 100)) : 0;

    setMetrics({
      checkinsCount,
      ocupacionPorcentaje,
      alumnosActivos: alumnosCount || 0
    });

    // 4. Fetch Open Classes (Studio 2 Paseo Castilla exclusively) & Sync Reservations
    try {
      await syncReservasFromSupabase();
      setReservasTick(prev => prev + 1);

      const { data: dbOpenClasses } = await supabase
        .from("clases_cuadrante")
        .select("*");

      let openList: any[] = [];
      if (dbOpenClasses && dbOpenClasses.length > 0) {
        hydrateSuspendedSessionsFromClasses(dbOpenClasses, { replaceAll: true });
        openList = dbOpenClasses.filter((c: any) => {
          return (
            isOpenClassCuadrante(c) ||
            DEFAULT_STUDIO2_OPEN_CLASSES.some(d => d.id === c.id)
          );
        });
      }

      // Fallback only if database returned 0 open classes
      if (openList.length === 0) {
        openList = [...DEFAULT_STUDIO2_OPEN_CLASSES];
      }

      setAllOpenClasses(openList);
    } catch (err) {
      setAllOpenClasses(DEFAULT_STUDIO2_OPEN_CLASSES);
    }

    setIsLoading(false);
  }, [activeSede, selectedClaseId, todayStr]);

  // 350ms debounced live reactivity refresh (R7.1 & R7.2)
  const refreshTimerRef = useRef<NodeJS.Timeout | null>(null);
  const debouncedRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      fetchData();
      loadPendingBonoRequests();
      setReservasTick(prev => prev + 1);
    }, 350);
  }, [fetchData, loadPendingBonoRequests]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  // Multi-channel real-time reactivity via syncEventBus (R7.1 & R7.2)
  useEffect(() => {
    const unsubCheckin = subscribeSyncEvent("df_checkin_success", (detail) => {
      if (detail?.nombre_completo) {
        setFlashState('success');
        setTimeout(() => setFlashState(null), 1500);

        const resolvedClass = detail.resolvedClass || detail.resolved;
        const planSummary = getCheckInPlanSummary(detail, resolvedClass, detail.reconcileResult);
        const remainingTextStr = planSummary.saldoInfo;
        const classDetailStr = resolvedClass?.claseNombre ? ` • ${resolvedClass.claseNombre}` : '';
        const timingNotice = resolvedClass?.timingMessage ? ` • ${resolvedClass.timingMessage}` : '';

        setStatusMessage({ 
          type: 'success', 
          text: isTeacherProfile(detail)
            ? `✅ Entrada validada para docente: ${detail.nombre_completo} (Acceso Profesor/a a Salas & Torno)`
            : `✅ Entrada validada para ${detail.nombre_completo}. (${remainingTextStr}${classDetailStr}${timingNotice})` 
        });
        if (detail.autoRepaired) {
          setAccessDeniedState((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
          setFlashState('success');
          setTimeout(() => setFlashState(null), 1800);
        }
      }
      debouncedRefresh();
    });

    const unsubReservas = subscribeSyncEvent("df_reservas_updated", () => {
      debouncedRefresh();
    });

    const unsubPagos = subscribeSyncEvent("df_pagos_updated", () => {
      debouncedRefresh();
    });

    const unsubBonos = subscribeSyncEvent("df_pending_bonos_updated", () => {
      debouncedRefresh();
    });

    const unsubDenied = subscribeSyncEvent("df_checkin_denied", (detail) => {
      setAccessDeniedState({
        isOpen: true,
        studentName: detail?.student?.nombre_completo || detail?.studentName,
        student: detail?.student,
        reason: detail?.reason,
        motivo: detail?.motivo || detail?.message,
        rawCode: detail?.rawCode
      });
    });

    const unsubDeniedClose = subscribeSyncEvent("df_checkin_denied_close", () => {
      setAccessDeniedState((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
    });

    return () => {
      unsubCheckin();
      unsubReservas();
      unsubPagos();
      unsubBonos();
      unsubDenied();
      unsubDeniedClose();
    };
  }, [debouncedRefresh]);

  useEffect(() => {
    fetchData();
    if (qrInputRef.current) {
      qrInputRef.current.focus();
    }
  }, [fetchData]);

  // Handle manual student search
  useEffect(() => {
    const searchStudents = async () => {
      if (manualSearch.length < 2) {
        setSearchResults([]);
        return;
      }
      
      let query = supabase
        .from("alumnos")
        .select("*, alumnos_clases(clase_id, asignado_en, clases_cuadrante(id, nombre_clase, profesor, dia_semana, hora_inicio, hora_fin, sede))")
        .neq("sede", "pilates")
        .or(`nombre_completo.ilike.%${manualSearch}%,dni.ilike.%${manualSearch}%`)
        .limit(5);
        
      if (activeSede !== "consolidado") {
        if (activeSede === "tejar") {
          query = query.in("sede", ["tejar", "studio", "mostoles"]);
        } else {
          query = query.in("sede", ["castilla", "alcorcon"]);
        }
      }
        
      const { data } = await query;
      setSearchResults((data || []).filter((s: any) => !isPilatesProfile(s)));
    };
    
    const timeoutId = setTimeout(() => {
      searchStudents();
    }, 300);
    
    return () => clearTimeout(timeoutId);
  }, [manualSearch, activeSede]);

  const triggerError = (msg: string) => {
    playErrorSound();
    setFlashState('error');
    setStatusMessage({ type: 'error', text: msg });
    setTimeout(() => setFlashState(null), 3500);
  };

  const processCheckIn = async (student: any) => {
    // Canonical Access Evaluation via evaluateReceptionAccess (R1.1)
    const evalResult = evaluateReceptionAccess(student);

    if (!evalResult.granted) {
      playErrorSound();
      setFlashState('error');
      setStatusMessage({ type: 'error', text: evalResult.message });
      setTimeout(() => setFlashState(null), 3500);

      setAccessDeniedState({
        isOpen: true,
        studentName: student.nombre_completo,
        student,
        reason: evalResult.reason,
        motivo: evalResult.motivoDetallado || evalResult.message,
        rawCode: student.dni || student.id
      });

      dispatchAccessDenied({
        student,
        reason: evalResult.reason,
        message: evalResult.message,
        rawCode: student.dni || student.id
      });

      logActivity({
        origen: "recepcion",
        tipo_evento: "checkin_denegado",
        descripcion: `Acceso QR denegado en recepción: ${student.nombre_completo} está ${evalResult.motivoDetallado || evalResult.reason}`,
        usuario_afectado: student.nombre_completo,
        sede: activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla"
      });
      return;
    }

    const resolved = await resolveClassForCheckIn(student, activeSede, selectedClaseId);

    // 1. Register asistencia
    const { error: assistError } = await supabase
      .from("asistencias")
      .insert([{
        alumno_id: student.id,
        ...(resolved.claseId ? { clase_id: resolved.claseId } : {})
      }]);

    if (assistError) {
      triggerError('Error al registrar la asistencia.');
      return;
    }

    // 2. Conciliar consumo de bono (nunca descuenta en clase regular; solo Open Class sin reserva previa)
    const reconcileRes = await reconcileBonoConsumptionOnCheckIn(student, resolved.claseId, resolved.horaInicio, {
      isOpenClass: resolved.isOpenClass,
      isRegularClass: resolved.isRegular,
    });

    // 3. Si la clase resuelta es una Open Class de hoy, sincronizar asistencia en la reserva
    if (resolved.isOpenClass && resolved.claseId) {
      const todayNow = new Date();
      const todayISO = `${todayNow.getFullYear()}-${String(todayNow.getMonth() + 1).padStart(2, "0")}-${String(todayNow.getDate()).padStart(2, "0")}`;
      marcarAsistenciaPorAlumnoYSesion(student.id, resolved.claseId, todayISO);
      publishSyncEvent("df_reservas_updated", { alumnoId: student.id, claseId: resolved.claseId, sessionDate: todayISO });
    }

    playSuccessSound();
    setFlashState('success');
    setTimeout(() => setFlashState(null), 1500);

    const isTeacher = isTeacherProfile(student);
    const planSummary = getCheckInPlanSummary(student, resolved, reconcileRes);
    const remainingTextStr = planSummary.saldoInfo;
    const classDetailStr = resolved.claseNombre ? ` • ${resolved.claseNombre}` : '';

    const sedeDisplay = resolved.sede 
      ? formatSedeName(resolved.sede) 
      : (activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla");

    // Audit log
    logActivity({
      origen: "recepcion",
      tipo_evento: isTeacher ? "asistencia_profesor" : "checkin",
      descripcion: isTeacher
        ? `Validación de acceso QR/NFC de Profesor/a: ${student.nombre_completo}`
        : `Validación de acceso QR/NFC (${remainingTextStr}${classDetailStr})`,
      usuario_afectado: student.nombre_completo,
      sede: sedeDisplay
    });

    const sedeNotice = (resolved.sede && activeSede !== "consolidado" && normalizeSede(resolved.sede) !== normalizeSede(activeSede))
      ? ` • [${formatSedeName(resolved.sede)}]`
      : '';

    const timingNotice = resolved.timingMessage ? ` • ${resolved.timingMessage}` : '';

    setStatusMessage({ 
      type: 'success', 
      text: isTeacher
        ? `✅ Entrada validada para docente: ${student.nombre_completo} (Acceso Profesor/a a Salas & Torno)`
        : `✅ Entrada validada para ${student.nombre_completo}. (${remainingTextStr}${classDetailStr}${sedeNotice}${timingNotice})` 
    });

    publishSyncEvent("df_checkin_success", { ...student, resolvedClass: resolved, reconcileResult: reconcileRes });

    // Reset fields & refetch
    setManualSearch("");
    setSearchResults([]);
    setQrCode("");
    fetchData();
    
    if (qrInputRef.current) {
      qrInputRef.current.focus();
    }
  };

  const findStudentByScannedCode = async (rawCode: string) => {
    return await findStudentByCodeOrText(rawCode);
  };

  const handleQRSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const rawCode = qrCode.trim();
    if (!rawCode) return;

    // 0. Intercepción Prioritaria Solo Pilates (Horario Libre 24h • Cero sirenas rojas)
    if (isExplicitPilatesCode(rawCode) || findPilatesStudentByCode(rawCode)) {
      const pilRes = await processPilatesScan(rawCode);
      setQrCode("");
      if (pilRes.event) {
        playSuccessSound();
        setFlashState("success");
        setTimeout(() => setFlashState(null), 1500);
        setStatusMessage({
          type: "success",
          text: `✅ Acceso Libre 24h registrado · ${pilRes.event.nombreCompleto} (${pilRes.event.mensajeEstado})`,
        });
      } else if (pilRes.notFoundPilatesCode) {
        setStatusMessage({
          type: "error",
          text: `Código Pilates (${rawCode}) no asignado todavía en Solo Pilates.`,
        });
      }
      return;
    }

    // R1.3 Debounce check (>= 2.5s)
    const debounceRes = debouncerRef.current.processScan(rawCode);
    if (!debounceRes.accepted) {
      return;
    }

    const student = await findStudentByScannedCode(rawCode);

    if (!student) {
      playErrorSound();
      setAccessDeniedState({
        isOpen: true,
        studentName: undefined,
        student: undefined,
        reason: "ALUMNO_NO_ENCONTRADO",
        motivo: "Código escaneado no reconocido o alumno inexistente",
        rawCode: rawCode
      });
      dispatchAccessDenied({
        reason: "ALUMNO_NO_ENCONTRADO",
        message: `⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${rawCode}"). Pasar por mostrador de recepción`,
        rawCode: rawCode
      });
      triggerError(`⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${rawCode}"). Pasar por mostrador de recepción`);
      setQrCode("");
      return;
    }

    processCheckIn(student);
  };

  // Estado del puente sincronizado con el escáner global
  const [isBridgeConnected, setIsBridgeConnected] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      return sessionStorage.getItem("df_bridge_connected") === "true";
    }
    return false;
  });

  // Escuchar estado del lector de hardware
  useEffect(() => {
    const handleBridgeStatus = (e: any) => {
      if (e.detail && typeof e.detail.isConnected === "boolean") {
        setIsBridgeConnected(e.detail.isConnected);
      }
    };

    window.addEventListener("df_bridge_status" as any, handleBridgeStatus);
    return () => {
      window.removeEventListener("df_bridge_status" as any, handleBridgeStatus);
    };
  }, []);

  // Sincronizar clase seleccionada en recepción con el escáner global
  useEffect(() => {
    if (typeof window !== "undefined") {
      if (selectedClaseId) {
        sessionStorage.setItem("df_active_reception_clase_id", selectedClaseId);
      } else {
        sessionStorage.removeItem("df_active_reception_clase_id");
      }
    }
  }, [selectedClaseId]);

  const handleCobrarBonoEnRecepcion = async (req: any) => {
    let clasesToAdd = 4;
    if (req.bono_nombre.includes("8")) clasesToAdd = 8;
    else if (req.bono_nombre.includes("10")) clasesToAdd = 10;
    else if (req.bono_nombre.toLowerCase().includes("ilimitad")) clasesToAdd = 999;
    else if (req.bono_nombre.toLowerCase().includes("suelta")) clasesToAdd = 1;
    else if (req.bono_nombre.toLowerCase().includes("formaci") || req.bono_nombre.toLowerCase().includes("especial")) clasesToAdd = 1;

    // 1. Fetch student DB record (including enrolled classes to preserve regular plan if hybrid)
    let studentDB = null;
    if (req.student_id) {
      const { data } = await supabase
        .from("alumnos")
        .select("*, alumnos_clases(clase_id, asignado_en, clases_cuadrante(id, nombre_clase, profesor))")
        .eq("id", req.student_id)
        .single();
      studentDB = data;
    }
    if (!studentDB && req.student_email) {
      const { data } = await supabase
        .from("alumnos")
        .select("*, alumnos_clases(clase_id, asignado_en, clases_cuadrante(id, nombre_clase, profesor))")
        .eq("email", req.student_email)
        .single();
      studentDB = data;
    }

    // 2. Clear pending status & add remaining classes in Supabase
    if (studentDB) {
      const dbPlanStr = String(studentDB.plan_activo || "").toLowerCase();
      const dbEstadoStr = String(studentDB.estado || "").toLowerCase();
      if (!dbPlanStr.includes("pendiente") && !dbEstadoStr.includes("pendiente")) {
        setPendingBonoRequests(prev => prev.filter(r => r.id !== req.id && r.student_id !== req.student_id));
        return;
      }

      const rawCurrentClasses = typeof studentDB.clases_restantes === "number" ? studentDB.clases_restantes : 0;
      const rawExp = calculateBonoExpirationDate(studentDB);
      const isExpired = Boolean(rawExp && Date.now() > getEndOfDayMadrid(rawExp).getTime());
      const currentClasses = isExpired ? 0 : Math.max(0, rawCurrentClasses);

      const cleanPlan = (req.bono_nombre || "").replace(/\s*\(\+[0-9,.]+\s*€?\s*Matr[ií]cula\)/gi, "").trim();
      const isRegularHybrid = hasActiveRegularEnrollment(studentDB);

      const updateData: Record<string, any> = {
        plan_activo: isRegularHybrid ? "Clases Regulares" : (cleanPlan || req.bono_nombre),
        clases_restantes: clasesToAdd >= 999 ? 999 : currentClasses + clasesToAdd,
        creado_en: new Date().toISOString()
      };

      const { error: updateErr } = await supabase.from("alumnos").update(updateData).eq("id", studentDB.id);
      if (updateErr) {
        console.warn("[Recepcion] Error actualizando plan de alumno en Supabase:", updateErr.message);
      }
    }

    // 3. Remove from pending list & broadcast (Zero localStorage)
    setPendingBonoRequests(prev => prev.filter(r => r.id !== req.id && r.student_id !== req.student_id));
    publishSyncEvent("df_pending_bonos_updated", { studentId: req.student_id, bonoNombre: req.bono_nombre });

    // 4. Register payment in central financial book (reconcile existing pending transaction or create new)
    let importeNum = 45;
    if (typeof req.bono_precio === "number" && Number.isFinite(req.bono_precio)) {
      importeNum = Math.max(0, req.bono_precio);
    } else if (req.bono_precio !== undefined && req.bono_precio !== null && typeof req.bono_precio === "string") {
      const lowerPrecio = req.bono_precio.toLowerCase();
      const cleaned = req.bono_precio.replace(/[^\d.,-]/g, "").replace(",", ".");
      const parsedPrecio = cleaned !== "" ? parseFloat(cleaned) : NaN;
      if (Number.isFinite(parsedPrecio)) {
        importeNum = Math.max(0, parsedPrecio);
      } else if (
        lowerPrecio.includes("gratis") ||
        lowerPrecio.includes("cortes") ||
        lowerPrecio.includes("recupera")
      ) {
        importeNum = 0;
      } else {
        const nameLower = (req.bono_nombre || "").toLowerCase();
        if (
          nameLower.includes("cortes") ||
          nameLower.includes("recupera") ||
          nameLower.includes("gratis") ||
          nameLower.includes("0€") ||
          nameLower.includes("0 €") ||
          nameLower.includes("0,00")
        ) {
          importeNum = 0;
        } else {
          const isTeacher = isTeacherProfile(studentDB) || nameLower.includes("docente") || (req.student_name || "").toLowerCase().includes("docente");
          if (nameLower.includes("suelta") || nameLower.includes("1 clase")) importeNum = isTeacher ? 13.50 : 15.00;
          else if (nameLower.includes("formaci") || nameLower.includes("especial")) importeNum = isTeacher ? 31.50 : 35.00;
          else if (nameLower.includes("4")) importeNum = isTeacher ? 40.50 : 45.00;
          else if (nameLower.includes("8")) importeNum = isTeacher ? 51.30 : 57.00;
          else if (nameLower.includes("10")) importeNum = isTeacher ? 71.10 : 79.00;
          else if (nameLower.includes("ilimitad")) importeNum = isTeacher ? 90.00 : 100.00;
          else importeNum = isTeacher ? 40.50 : 45.00;
        }
      }
    }

    const studentId = studentDB?.id || req.student_id;
    const reconciled = studentId && importeNum > 0 ? cobrarPagoPendiente(studentId, {
      metodo_pago: "Efectivo",
      sede: activeSede === "castilla" ? "castilla" : "tejar",
      atendido_por: activeSede === "castilla" ? "Recepción Studio 2" : "Recepción Studio 1",
      importe: importeNum,
      notas: "Activación inmediata en recepción"
    }) : null;

    if (!reconciled && importeNum > 0) {
      registrarNuevoPago({
        alumno_id: studentId,
        alumno_nombre: req.student_name || "Alumno",
        alumno_dni: studentDB?.dni,
        alumno_telefono: studentDB?.telefono,
        concepto: `Bono: ${req.bono_nombre} (Adquisición Mostrador)`,
        categoria: "bono",
        importe: importeNum,
        metodo_pago: "Efectivo",
        sede: activeSede === "castilla" ? "castilla" : "tejar",
        atendido_por: activeSede === "castilla" ? "Recepción Studio 2" : "Recepción Studio 1",
        notas: "Activación inmediata en recepción"
      });
    }

    // 5. Audit log
    logActivity({
      origen: "recepcion",
      tipo_evento: "cobro_bono",
      descripcion: `Cobro en recepción y activación de ${req.bono_nombre} (${req.bono_precio})`,
      usuario_afectado: req.student_name,
      sede: activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla"
    });

    setAppModal({
      isOpen: true,
      title: "Cobro Registrado y Bono Activado",
      message: `✓ Pago en Recepción Confirmado:\n\nSe ha cobrado el ${req.bono_nombre} (${req.bono_precio}) a ${req.student_name}.\n\nSe han cargado ${clasesToAdd} clases de forma inmediata en su Carnet Digital.`,
      type: "success",
      confirmText: "¡Excelente!"
    });

    publishSyncEvent("df_pagos_updated", { studentId, importe: importeNum });
    fetchData();
  };

  // Handler to unlock locked teachers
  const handleUnlockTeacher = async (teacher?: any) => {
    try {
      // 1. Reset in Supabase
      if (teacher?.id && teacher.id !== "local_teacher") {
        await supabase
          .from("alumnos")
          .update({ estado: "Activo" })
          .eq("id", teacher.id);
      } else {
        await supabase
          .from("alumnos")
          .update({ estado: "Activo" })
          .ilike("estado", "%Bloqueado%");
      }

      // 2. Reset in localStorage for student-app sync
      if (typeof window !== "undefined") {
        localStorage.removeItem("df_sec_lockout_profesor");
        const teacherIdRaw = (teacher?.id || "").replace("docente_", "");
        if (teacherIdRaw) {
          localStorage.removeItem(`df_sec_lockout_teacher_${teacherIdRaw}`);
        }
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith("df_sec_lockout_teacher_")) {
            localStorage.removeItem(key);
          }
        }
        window.dispatchEvent(new Event("df_security_lock_updated"));
      }

      logActivity({
        origen: "recepcion",
        tipo_evento: "seguridad_desbloqueo",
        descripcion: `🔓 DESBLOQUEO DOCENTE: Recepción ha restablecido con éxito el acceso docente (${teacher?.nombre_completo || "Claustro"}).`,
        usuario_afectado: teacher?.nombre_completo || "Claustro Docente",
        sede: activeSede === "tejar" ? "Studio 1 Plaza El Tejar" : "Studio 2 Paseo Castilla"
      });

      setAppModal({
        isOpen: true,
        title: "Acceso Docente Desbloqueado",
        message: `✓ Acceso Reestablecido con Éxito:\n\nSe ha desbloqueado el terminal para ${teacher?.nombre_completo || "el profesor"}.\n\nYa puede introducir de nuevo su PIN de 4 dígitos en el teclado circular con 3 nuevos intentos.`,
        type: "success",
        confirmText: "Entendido"
      });

      setLockedTeachers([]);
    } catch (err) {
      console.error("Error unlocking teacher:", err);
    }
  };

  return (
    <div className="space-y-6">
      {/* TopHeader */}
      <TopHeader 
        title="Dashboard & Recepción" 
        subtitle="Control de accesos en tiempo real, validación QR/NFC y estado de ocupación" 
      />

      {/* Accesos Rápidos de Mostrador: Inscribir Gratis en Open Class (0 €) + Alta de Nuevo Alumno */}
      <div className="flex flex-wrap items-center justify-end gap-2.5 -mt-2">
        <button
          type="button"
          onClick={() => {
            const defaultClass =
              allOpenClasses.find((c: any) => String(c.nombre_clase || "").toUpperCase().includes("ROTAT")) ||
              allOpenClasses[0] ||
              DEFAULT_STUDIO2_OPEN_CLASSES[0];
            setAsistentesModalState({
              isOpen: true,
              clase: defaultClass,
              calendarDay: null,
              initialAddMode: "cortesia",
              allowClassSwitch: true
            });
          }}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold shadow-lg shadow-emerald-500/20 transition-all active:scale-95 cursor-pointer"
        >
          <Gift size={15} />
          <span>Inscribir Gratis en Open Class (0 €)</span>
        </button>

        <Link
          href="/admin/alumnos?nuevo=1"
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white text-xs font-bold shadow-lg shadow-[var(--color-primary)]/20 transition-all active:scale-95"
        >
          <UserPlus size={15} />
          <span>Nuevo Alumno (Alta en Recepción)</span>
        </Link>
      </div>

      {/* ========================================================================= */}
      {/* CENTRO DE TAREAS PENDIENTES DE RECEPCIÓN & ADMINISTRACIÓN (PROMINENTE)   */}
      {/* ========================================================================= */}
      <div className={`p-5 sm:p-6 rounded-2xl border-2 transition-all shadow-2xl ${
        totalTareasPendientes > 0
          ? "bg-gradient-to-br from-amber-950/40 via-[var(--color-bg-card)] to-[var(--color-bg-card)] border-amber-500/50 shadow-amber-950/20"
          : "bg-[var(--color-bg-card)] border-[var(--color-border)]"
      }`}>
        
        {/* Cabecera del Centro de Tareas */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--color-border)]">
          <div className="flex items-center gap-3.5">
            <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 border ${
              totalTareasPendientes > 0
                ? "bg-amber-500/20 text-amber-400 border-amber-500/40 shadow-lg shadow-amber-500/20 animate-pulse"
                : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
            }`}>
              {totalTareasPendientes > 0 ? (
                <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              ) : (
                <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              )}
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-lg font-extrabold font-[family-name:var(--font-heading)] text-[var(--color-text-title)] tracking-tight">
                  Centro de Tareas Pendientes
                </h2>
                <span className={`text-xs font-mono font-bold px-2.5 py-0.5 rounded-full border ${
                  totalTareasPendientes > 0
                    ? "bg-amber-500/20 text-amber-300 border-amber-500/40 animate-bounce"
                    : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                }`}>
                  {totalTareasPendientes > 0 ? `${totalTareasPendientes} ${totalTareasPendientes === 1 ? 'tarea urgente' : 'tareas urgentes'}` : "0 pendientes"}
                </span>
              </div>
              <p className="text-xs text-[var(--color-text-secondary)] mt-0.5">
                Acciones prioritarias: Validación de transferencias bancarias, cobros presenciales y desbloqueos de seguridad.
              </p>
            </div>
          </div>

          {/* Filtros de Tareas */}
          {totalTareasPendientes > 0 && (
            <div className="flex items-center gap-1.5 p-1 rounded-xl bg-[var(--color-bg)] border border-[var(--color-border)] self-start sm:self-auto text-xs">
              <button
                type="button"
                onClick={() => setTareaFiltro("todas")}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                  tareaFiltro === "todas"
                    ? "bg-[var(--color-primary)] text-white shadow-sm"
                    : "text-[var(--color-text-secondary)] hover:text-white"
                }`}
              >
                Todas ({totalTareasPendientes})
              </button>
              {lockedTeachers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTareaFiltro("seguridad")}
                  className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                    tareaFiltro === "seguridad"
                      ? "bg-red-600 text-white shadow-sm"
                      : "text-red-400 hover:text-red-300"
                  }`}
                >
                  Seguridad ({lockedTeachers.length})
                </button>
              )}
              {pendingBonoRequests.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTareaFiltro("pagos")}
                  className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                    tareaFiltro === "pagos"
                      ? "bg-amber-500 text-slate-950 shadow-sm"
                      : "text-amber-400 hover:text-amber-300"
                  }`}
                >
                  Cobros & Transferencias ({pendingBonoRequests.length})
                </button>
              )}
            </div>
          )}
        </div>

        {/* Lista de Tareas o Estado Vacío */}
        <div className="pt-4">
          {totalTareasPendientes === 0 ? (
            <div className="py-6 flex flex-col items-center justify-center text-center space-y-2">
              <div className="w-12 h-12 rounded-full bg-emerald-500/10 text-emerald-400 flex items-center justify-center border border-emerald-500/20">
                <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <h4 className="text-sm font-bold text-white">¡Todo al día en Recepción y Administración!</h4>
              <p className="text-xs text-[var(--color-text-secondary)] max-w-md">
                No hay transferencias pendientes de conciliar, ni cobros en espera ni terminales docentes bloqueados. El sistema está 100% sincronizado.
              </p>
            </div>
          ) : (
            <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
              
              {/* Tareas de Seguridad: Desbloqueo Docente */}
              {(tareaFiltro === "todas" || tareaFiltro === "seguridad") && lockedTeachers.map((t) => (
                <div 
                  key={t.id}
                  className="p-3 rounded-xl bg-red-950/40 border border-red-500/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 hover:border-red-400 transition-all animate-in fade-in group"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-red-500/20 text-red-400 border border-red-500/40 flex items-center justify-center shrink-0">
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z" />
                      </svg>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <strong className="text-xs font-bold text-white group-hover:text-red-300 transition-colors truncate">
                          {t.nombre_completo}
                        </strong>
                        <span className="text-[9.5px] font-mono font-bold text-red-300 bg-red-500/20 px-2 py-0.5 rounded border border-red-500/30">
                          Bloqueo PIN (3 Fallos)
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {t.sede === "tejar" ? "Studio 1 El Tejar" : "Studio 2 Paseo Castilla"}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 truncate">
                        Email: {t.email} • Requiere desbloqueo presencial
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-end shrink-0 pt-1 sm:pt-0">
                    <button
                      type="button"
                      onClick={() => handleUnlockTeacher(t)}
                      className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs shadow-md active:scale-95 transition-all cursor-pointer flex items-center gap-1.5"
                    >
                      <span>🔓 Desbloquear</span>
                    </button>
                  </div>
                </div>
              ))}

              {/* Tareas de Pagos: Transferencias y Cobros en Recepción */}
              {(tareaFiltro === "todas" || tareaFiltro === "pagos") && pendingBonoRequests.map((req) => {
                const isTransfer = req.metodo_pago === "Transferencia Bancaria" || (req.bono_precio && req.bono_precio.includes("Transferencia"));

                return (
                  <div
                    key={req.id}
                    className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 transition-all animate-in fade-in group ${
                      isTransfer 
                        ? "bg-blue-950/30 border-blue-500/40 hover:border-blue-400" 
                        : "bg-amber-950/30 border-amber-500/40 hover:border-amber-400"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-xs font-bold border ${
                        isTransfer
                          ? "bg-blue-500/20 text-blue-300 border-blue-500/40"
                          : "bg-amber-500/20 text-amber-300 border-amber-500/40"
                      }`}>
                        {isTransfer ? "🏦" : "🏢"}
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <strong className="text-xs font-bold text-white group-hover:text-amber-200 transition-colors truncate">
                            {req.student_name}
                          </strong>
                          <span className={`text-[9.5px] font-mono font-bold px-2 py-0.5 rounded border ${
                            isTransfer
                              ? "text-blue-300 bg-blue-500/20 border-blue-500/30"
                              : "text-amber-300 bg-amber-500/20 border-amber-500/30"
                          }`}>
                            {req.bono_nombre} ({req.bono_precio})
                          </span>
                          <span className="text-[10px] text-slate-400">
                            {isTransfer ? "Santander / Caixa" : "Caja / TPV"}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 truncate">
                          Email: {req.student_email} • Solicitado: {req.fecha}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-end shrink-0 pt-1 sm:pt-0">
                      <button
                        type="button"
                        onClick={() => handleCobrarBonoEnRecepcion(req)}
                        className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all shadow-md active:scale-95 cursor-pointer flex items-center gap-1.5 ${
                          isTransfer
                            ? "bg-blue-400 hover:bg-blue-300 text-slate-950 shadow-blue-400/20"
                            : "bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-amber-400/20"
                        }`}
                      >
                        {isTransfer ? "✓ Validar y Activar" : "💳 Cobrar y Activar"}
                      </button>
                    </div>
                  </div>
                );
              })}

            </div>
          )}
        </div>

      </div>

      {/* Tarjetas KPI Superiores (Resumen Dashboard) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5 mb-6">
        
        <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-2xl p-4 shadow-lg flex items-center justify-between">
          <div>
            <span className="text-xs text-[var(--color-text-secondary)] font-semibold uppercase tracking-wider">Check-ins de Hoy</span>
            <h3 className="text-2xl font-bold font-mono text-[var(--color-text-title)] mt-1">{metrics.checkinsCount}</h3>
            <span className="text-[10px] text-[var(--color-success)] font-semibold mt-0.5 inline-block">Validaciones en tiempo real</span>
          </div>
          <div className="p-2.5 bg-[var(--color-primary)]/10 text-[var(--color-primary)] rounded-xl border border-[var(--color-primary)]/20">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
        </div>

        <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-2xl p-4 shadow-lg flex items-center justify-between">
          <div>
            <span className="text-xs text-[var(--color-text-secondary)] font-semibold uppercase tracking-wider">Ocupación Media</span>
            <h3 className="text-2xl font-bold font-mono text-cyan-400 mt-1">{metrics.ocupacionPorcentaje}%</h3>
            <span className="text-[10px] text-[var(--color-secondary)] font-semibold mt-0.5 inline-block">Ratios del cuadrante de hoy</span>
          </div>
          <div className="p-2.5 bg-[var(--color-secondary)]/10 text-[var(--color-secondary)] rounded-xl border border-[var(--color-secondary)]/20">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
            </svg>
          </div>
        </div>

        <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-2xl p-4 shadow-lg flex items-center justify-between">
          <div>
            <span className="text-xs text-[var(--color-text-secondary)] font-semibold uppercase tracking-wider">Alumnos Activos</span>
            <h3 className="text-2xl font-bold font-mono text-amber-400 mt-1">{metrics.alumnosActivos}</h3>
            <span className="text-[10px] text-[var(--color-text-secondary)] mt-0.5 inline-block">Matriculados en la sede activa</span>
          </div>
          <div className="p-2.5 bg-[var(--color-accent)]/10 text-[var(--color-accent)] rounded-xl border border-[var(--color-accent)]/20">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
            </svg>
          </div>
        </div>

      </div>

      {/* Grid Principal: Clases de Hoy (Izq) vs. Escáner + Check-ins (Der) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        
        {/* Columna Izquierda: Clases de Hoy vs Open Classes por Fecha */}
        <div className="lg:col-span-1 space-y-6">
          <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl p-5 sm:p-6 shadow-lg">
            
            {/* Pestañas de Navegación: Cuadrante Hoy vs Open Classes Calendario */}
            <div className="flex items-center gap-1.5 p-1 rounded-xl bg-[var(--color-bg)] border border-[var(--color-border)] mb-4 text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setClasesTab("regulares");
                  if (clasesHoy.length > 0) setSelectedClaseId(clasesHoy[0].id);
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg transition-all cursor-pointer text-center ${
                  clasesTab === "regulares"
                    ? "bg-[var(--color-primary)] text-white shadow-sm font-bold"
                    : "text-[var(--color-text-secondary)] hover:text-white"
                }`}
              >
                Cuadrante Hoy ({todayStr})
              </button>
              <button
                type="button"
                onClick={() => {
                  setClasesTab("openclass");
                  // Auto-select first day with open classes if selected day has none
                  const currentNorm = normalizeDay(selectedCalendarDay.dayName);
                  const hasClassesOnSelected = allOpenClasses.some(c => normalizeDay(c.dia_semana) === currentNorm);
                  let targetDay = selectedCalendarDay;
                  if (!hasClassesOnSelected) {
                    const firstDayWithClasses = calendarDays.find(d => 
                      allOpenClasses.some(c => normalizeDay(c.dia_semana) === normalizeDay(d.dayName))
                    );
                    if (firstDayWithClasses) {
                      targetDay = firstDayWithClasses;
                      setSelectedCalendarDay(firstDayWithClasses);
                    }
                  }
                  const dayClasses = allOpenClasses.filter(c => normalizeDay(c.dia_semana) === normalizeDay(targetDay.dayName));
                  if (dayClasses.length > 0) {
                    setSelectedClaseId(dayClasses[0].id);
                  }
                  syncReservasFromSupabase().then(() => setReservasTick(prev => prev + 1));
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg transition-all cursor-pointer text-center flex items-center justify-center gap-1.5 ${
                  clasesTab === "openclass"
                    ? "bg-gradient-to-r from-cyan-500 to-blue-600 text-white shadow-sm font-bold"
                    : "text-cyan-400 hover:text-cyan-300"
                }`}
              >
                <span>🌟 Open Classes</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-cyan-950/80 border border-cyan-500/40 text-cyan-300">
                  Calendario
                </span>
              </button>
            </div>

            {/* ============================================================= */}
            {/* VISTA 1: CLASES REGULARES DE HOY                             */}
            {/* ============================================================= */}
            {clasesTab === "regulares" && (
              <>
                <div className="flex justify-between items-center mb-4">
                  <h3 className="text-base font-bold font-[family-name:var(--font-heading)] text-[var(--color-text-title)] flex items-center gap-2">
                    <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-[var(--color-primary)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Clases de Hoy ({todayStr})
                  </h3>
                  <span className="text-xs font-semibold text-[var(--color-primary)] bg-[var(--color-primary)]/10 px-2.5 py-0.5 rounded-full border border-[var(--color-primary)]/20">
                    {clasesHoy.length} clases
                  </span>
                </div>
                
                {clasesHoy.length === 0 ? (
                  <p className="text-sm text-[var(--color-text-secondary)] py-4 text-center">No hay clases programadas para hoy en esta sede.</p>
                ) : (
                  <div className="space-y-2.5 max-h-[65vh] overflow-y-auto pr-1">
                    {clasesHoy.map((clase) => {
                      const isOC = 
                        (clase.nombre_clase || "").toUpperCase().includes("OPEN") ||
                        (clase.nombre_clase || "").toUpperCase().includes("FORMACI") ||
                        clase.tipo_clase === "Open Class" ||
                        DEFAULT_STUDIO2_OPEN_CLASSES.some(d => d.id === clase.id);
                      const isSelected = selectedClaseId === clase.id;
                      const todayISO = cleanDateISO(new Date().toISOString());
                      const reservasCount = isOC ? getSesionReservasCount(clase.id, todayISO) : 0;
                      const isSuspendedToday = isSesionSuspendida(clase.id, todayISO, clase);

                      return (
                        <div 
                          key={clase.id}
                          onClick={() => setSelectedClaseId(clase.id)}
                          className={`p-3.5 rounded-xl border-2 cursor-pointer transition-all ${
                            isSuspendedToday
                              ? 'border-rose-500/50 bg-rose-950/20'
                              : isSelected 
                              ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/10 shadow-md' 
                              : 'border-[var(--color-border)] bg-[var(--color-bg)] hover:border-[var(--color-primary)]/50'
                          }`}
                        >
                          <div className="flex justify-between items-start mb-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-semibold text-sm text-[var(--color-text-title)]">{clase.nombre_clase}</span>
                              {isOC && (
                                <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                                  🌟 Open Class
                                </span>
                              )}
                              {isSuspendedToday && (
                                <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                                  Suspendida
                                </span>
                              )}
                            </div>
                            <span className="text-xs font-mono font-bold text-[var(--color-secondary)]">
                              {clase.hora_inicio}
                            </span>
                          </div>
                          <div className="text-xs text-[var(--color-text-secondary)] flex justify-between items-center mt-1">
                            <span>Prof: <strong className="text-slate-200">{clase.profesor}</strong></span>
                            <div className="flex items-center gap-3">
                              <span>Aforo: {clase.aforo_maximo}</span>
                              <a
                                href={`/admin/clases?edit=${clase.id}`}
                                onClick={(e) => e.stopPropagation()}
                                className="text-[11px] text-[var(--color-primary)] hover:underline inline-flex items-center gap-1 font-semibold"
                                title="Editar profesor u horario de esta clase"
                              >
                                <Edit3 size={11} />
                                <span>Editar</span>
                              </a>
                            </div>
                          </div>

                          {isOC && (
                            <div className="mt-2.5 pt-2 border-t border-[var(--color-border)]/60 flex items-center justify-between">
                              <span className="text-[11px] text-cyan-400 font-bold">
                                {reservasCount} reserva{reservasCount === 1 ? "" : "s"} para hoy
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setAsistentesModalState({
                                    isOpen: true,
                                    clase,
                                    calendarDay: createCalendarDayFromDate(new Date())
                                  });
                                }}
                                className="px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-500/30 text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                              >
                                <Users size={12} />
                                <span>Ver y Pasar Lista</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {/* ============================================================= */}
            {/* VISTA 2: OPEN CLASSES POR FECHA DE CALENDARIO (REQUERIMIENTO R1) */}
            {/* ============================================================= */}
            {clasesTab === "openclass" && (
              <div className="space-y-4">
                {/* Cabecera de Open Classes */}
                <div className="flex justify-between items-start">
                  <div>
                    <h3 className="text-base font-extrabold font-[family-name:var(--font-heading)] text-white flex items-center gap-1.5">
                      <Sparkles size={16} className="text-cyan-400" />
                      Open Classes por Fecha
                    </h3>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      Studio 2 Paseo Castilla • Aforo y reservas nominales
                    </p>
                  </div>
                  <span className="text-[10px] font-mono font-bold text-cyan-300 bg-cyan-500/10 px-2 py-0.5 rounded-full border border-cyan-500/20">
                    {openClassesForSelectedDay.length} sesiones
                  </span>
                </div>

                {/* Selector Dinámico de Fechas de Calendario (R1) */}
                <div className="space-y-2 p-3 rounded-xl bg-[var(--color-bg)] border border-[var(--color-border)]">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-300 font-semibold flex items-center gap-1">
                      <Calendar size={13} className="text-cyan-400" />
                      Fecha de Calendario:
                    </span>
                    <input
                      type="date"
                      value={selectedCalendarDay.dateISO}
                      onChange={(e) => {
                        if (e.target.value) {
                          handleSelectCalendarDay(createCalendarDayFromISO(e.target.value));
                        }
                      }}
                      className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-lg px-2 py-1 text-[11px] text-cyan-300 font-mono outline-none focus:border-cyan-400 cursor-pointer"
                    />
                  </div>

                  {/* Carrusel de fechas de calendario próximas */}
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1.5 pt-1 scrollbar-thin">
                    {calendarDays.map((day) => {
                      const isSelected = selectedCalendarDay.dateISO === day.dateISO;
                      const dayBookingsCount = getReservasCountForDate(day.dateISO);
                      return (
                        <button
                          key={day.dateISO}
                          type="button"
                          onClick={() => handleSelectCalendarDay(day)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold shrink-0 transition-all cursor-pointer flex flex-col items-center min-w-[62px] border relative ${
                            isSelected
                              ? "bg-gradient-to-b from-cyan-500 to-blue-600 text-white border-cyan-300 shadow-md shadow-cyan-500/25 scale-105"
                              : "bg-[var(--color-bg-card)] text-slate-300 border-[var(--color-border)] hover:border-cyan-500/50 hover:text-white"
                          }`}
                        >
                          <span className="text-[9px] uppercase font-mono opacity-80">
                            {day.isToday ? "Hoy" : day.isTomorrow ? "Mañana" : day.dayShort}
                          </span>
                          <span className="text-sm font-black">{day.dayNumber}</span>
                          <span className="text-[9px] uppercase font-mono opacity-80">{day.monthShort}</span>
                          {dayBookingsCount > 0 && (
                            <span className={`mt-0.5 text-[8.5px] font-mono font-black px-1.5 py-0.2 rounded-full whitespace-nowrap ${
                              isSelected
                                ? "bg-slate-950 text-cyan-300 border border-cyan-300"
                                : "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                            }`}>
                              {dayBookingsCount} {dayBookingsCount === 1 ? "reserva" : "reservas"}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Resumen de la fecha seleccionada */}
                  <div className="text-center pt-1 border-t border-[var(--color-border)]/60">
                    <span className="text-xs font-extrabold text-cyan-300">
                      📅 {formatFullCalendarDate(selectedCalendarDay)}
                    </span>
                  </div>
                </div>

                {/* Lista de Open Classes de la fecha seleccionada */}
                <div className="space-y-3 max-h-[62vh] overflow-y-auto pr-1">
                  {openClassesForSelectedDay.length === 0 ? (
                    <div className="py-8 px-4 text-center bg-[var(--color-bg)]/60 rounded-xl border border-dashed border-[var(--color-border)] space-y-2">
                      <p className="text-xs font-semibold text-slate-300">
                        {(() => {
                          const dayLower = selectedCalendarDay.dayName.toLowerCase();
                          const plural = dayLower.endsWith("s") ? dayLower : dayLower + "s";
                          return `No hay Open Classes programadas para los ${plural} en Studio 2.`;
                        })()}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Selecciona un Lunes, Martes, Miércoles, Jueves, Viernes o Sábado para ver las sesiones disponibles.
                      </p>
                    </div>
                  ) : (
                    openClassesForSelectedDay.map((clase) => {
                      const reservasCount = getSesionReservasCount(clase.id, selectedCalendarDay.dateISO);
                      const maxCapacity = clase.aforo_maximo || 20;
                      const formattedDate = formatFullCalendarDate(selectedCalendarDay);
                      const isFull = reservasCount >= maxCapacity;
                      const isSelected = selectedClaseId === clase.id;
                      const isSuspended = isSesionSuspendida(clase.id, selectedCalendarDay.dateISO, clase);
                      const pct = Math.min(100, Math.round((reservasCount / maxCapacity) * 100));

                      return (
                        <div
                          key={clase.id}
                          onClick={() => {
                            setAsistentesModalState({
                              isOpen: true,
                              clase,
                              calendarDay: selectedCalendarDay
                            });
                          }}
                          className={`p-3.5 rounded-xl border-2 transition-all cursor-pointer ${
                            isSuspended
                              ? "border-rose-500/50 bg-rose-950/25 shadow-lg shadow-rose-950/20"
                              : isSelected
                              ? "border-cyan-400 bg-cyan-950/25 shadow-lg shadow-cyan-950/30"
                              : "border-[var(--color-border)] bg-[var(--color-bg)] hover:border-cyan-500/50"
                          }`}
                        >
                          {/* Cabecera de la Clase */}
                          <div className="flex justify-between items-start gap-2 mb-1">
                            <div className="min-w-0">
                              <span className="text-[9.5px] font-mono font-bold text-cyan-400 uppercase tracking-wider block truncate">
                                Studio 2 Paseo Castilla • {clase.sala || "Sala 1"}
                              </span>
                              <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                                <h4 className="font-bold text-xs sm:text-sm text-white truncate">
                                  {clase.nombre_clase}
                                </h4>
                                {isSuspended && (
                                  <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 whitespace-nowrap">
                                    Suspendida
                                  </span>
                                )}
                              </div>
                            </div>
                            <span className="text-xs font-mono font-bold text-cyan-300 px-2 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/20 shrink-0">
                              {clase.hora_inicio} - {clase.hora_fin}
                            </span>
                          </div>

                          {/* Docente */}
                          <div className="text-xs text-slate-400 flex items-center justify-between mb-2">
                            <span>Prof: <strong className="text-slate-200">{clase.profesor}</strong></span>
                            <span className="text-[10.5px] text-slate-400">{clase.tipo_clase || "Open Class"}</span>
                          </div>

                          {/* Tarjeta de Fecha Específica Consultada (Acceptance Criteria R1) */}
                          <div className="p-2 rounded-lg bg-[var(--color-bg-card)] border border-[var(--color-border)] mb-2.5 flex items-center justify-between">
                            <span className="text-[11px] text-slate-400">Fecha consultada:</span>
                            <span className="text-xs font-bold text-cyan-300 flex items-center gap-1">
                              <Calendar size={12} className="text-cyan-400" />
                              {formattedDate}
                            </span>
                          </div>

                          {/* Contador Exacto de Plazas y Aforo (Acceptance Criteria R1) */}
                          <div className="space-y-1 mb-3">
                            <div className="flex justify-between items-center text-xs">
                              <span className="font-bold text-slate-200 text-[11px]">
                                {reservasCount} / {maxCapacity} Reservas para el {formattedDate}
                              </span>
                              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                                isFull 
                                  ? "bg-red-500/20 text-red-300 border border-red-500/30" 
                                  : reservasCount === 0
                                  ? "bg-cyan-950/60 text-cyan-300 border border-cyan-500/30"
                                  : "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                              }`}>
                                {isFull ? "Aforo Completo" : reservasCount === 0 ? "0 reservas para este día" : `${maxCapacity - reservasCount} libres`}
                              </span>
                            </div>
                            {/* Barra de Ocupación */}
                            <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
                              <div 
                                className={`h-full rounded-full transition-all duration-300 ${
                                  isFull ? "bg-red-500" : pct >= 75 ? "bg-amber-400" : "bg-cyan-400"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>

                          {/* Botones de Acción (Acceptance Criteria R2) */}
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-[var(--color-border)]/60">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setAsistentesModalState({
                                  isOpen: true,
                                  clase,
                                  calendarDay: selectedCalendarDay,
                                  initialAddMode: null,
                                  allowClassSwitch: false
                                });
                              }}
                              className="py-1.5 px-2 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 font-bold text-xs transition-all flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                            >
                              <Users size={13} className="shrink-0" />
                              <span>{reservasCount === 0 ? "0 reservas" : `Alumnos (${reservasCount})`}</span>
                            </button>

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setAsistentesModalState({
                                  isOpen: true,
                                  clase,
                                  calendarDay: selectedCalendarDay,
                                  initialAddMode: "cortesia",
                                  allowClassSwitch: false
                                });
                              }}
                              className="py-1.5 px-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/35 font-bold text-xs transition-all flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                            >
                              <Gift size={13} className="shrink-0" />
                              <span>+ Gratis (0 €)</span>
                            </button>

                            <a
                              href={`/admin/clases?edit=${clase.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                              }}
                              className="py-1.5 px-2 rounded-lg bg-[var(--color-bg-card)] hover:bg-[var(--color-primary)]/15 text-[var(--color-primary)] hover:text-white border border-[var(--color-primary)]/30 font-bold text-xs transition-all flex items-center justify-center gap-1 cursor-pointer text-center whitespace-nowrap"
                              title="Modificar profesor, horario o aforo de esta Open Class"
                            >
                              <Edit3 size={13} className="shrink-0" />
                              <span>Editar Profe</span>
                            </a>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

          </div>
        </div>

        {/* Columna Derecha: Escáner QR/NFC, Búsqueda Manual & Fichajes Recientes */}
        <div className="lg:col-span-2 space-y-6">
          
          {/* Mensajes de Estado */}
          {statusMessage && (
            <div className={`p-4 rounded-xl border transition-all ${
              statusMessage.type === 'success' 
                ? 'bg-[var(--color-success)]/15 border-[var(--color-success)] text-[var(--color-success)] shadow-lg shadow-[var(--color-success)]/10' 
                : 'bg-red-500/25 border-red-500 text-red-200 shadow-2xl shadow-red-500/30 ring-2 ring-red-500/50 animate-pulse'
            }`}>
              <div className="flex items-center justify-center gap-3">
                <span className="text-2xl shrink-0">{statusMessage.type === 'success' ? '✅' : '🚨'}</span>
                <p className="font-bold text-center text-base sm:text-lg">{statusMessage.text}</p>
              </div>
            </div>
          )}

          {/* Lector QR/NFC con Animación de Destello y Sonido */}
          <div className={`bg-gradient-to-br from-[var(--color-bg-card)] to-[var(--color-bg)] border-2 rounded-xl p-6 shadow-xl text-center relative overflow-hidden transition-all duration-300 ${
            flashState === 'success' ? 'border-[var(--color-success)] ring-4 ring-[var(--color-success)]/30' :
            flashState === 'error' ? 'border-[var(--color-danger)] ring-4 ring-[var(--color-danger)]/30' :
            'border-[var(--color-border)]'
          }`}>
            <div className="absolute -top-10 -right-10 w-32 h-32 bg-[var(--color-primary)]/10 rounded-full blur-2xl"></div>
            
            <h2 className="text-xl font-[family-name:var(--font-heading)] text-[var(--color-text-title)] mb-1">Escáner de Recepción</h2>
            <p className="text-[var(--color-text-secondary)] text-xs mb-4">Pasa el código QR o llavero NFC del alumno por el lector</p>
            
            <form onSubmit={handleQRSubmit} className="max-w-sm mx-auto">
              <input 
                ref={qrInputRef}
                type="text"
                data-ignore-scanner="true"
                value={qrCode}
                onChange={(e) => {
                  const val = e.target.value;
                  setQrCode(val);
                  if (val.includes('\n') || val.includes('\r')) {
                    const cleanVal = val.replace(/[\r\n]/g, '').trim();
                    setQrCode(cleanVal);
                    if (cleanVal) {
                      if (isExplicitPilatesCode(cleanVal) || findPilatesStudentByCode(cleanVal)) {
                        processPilatesScan(cleanVal).then((pilRes) => {
                          setQrCode("");
                          if (pilRes.event) {
                            playSuccessSound();
                            setFlashState("success");
                            setTimeout(() => setFlashState(null), 1500);
                            setStatusMessage({
                              type: "success",
                              text: `✅ Acceso Libre 24h registrado · ${pilRes.event.nombreCompleto} (${pilRes.event.mensajeEstado})`,
                            });
                          } else if (pilRes.notFoundPilatesCode) {
                            setStatusMessage({
                              type: "error",
                              text: `Código Pilates (${cleanVal}) no asignado todavía en Solo Pilates.`,
                            });
                          }
                        });
                        return;
                      }
                      const debounceRes = debouncerRef.current.processScan(cleanVal);
                      if (!debounceRes.accepted) {
                        setQrCode("");
                        return;
                      }
                      findStudentByScannedCode(cleanVal).then(student => {
                        if (student) {
                          processCheckIn(student);
                        } else {
                          playErrorSound();
                          setAccessDeniedState({
                            isOpen: true,
                            studentName: undefined,
                            student: undefined,
                            reason: "ALUMNO_NO_ENCONTRADO",
                            motivo: "Código escaneado no reconocido o alumno inexistente",
                            rawCode: cleanVal
                          });
                          dispatchAccessDenied({
                            reason: "ALUMNO_NO_ENCONTRADO",
                            message: `⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${cleanVal}"). Pasar por mostrador de recepción`,
                            rawCode: cleanVal
                          });
                          triggerError(`⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${cleanVal}"). Pasar por mostrador de recepción`);
                          setQrCode("");
                        }
                      });
                    }
                  }
                }}
                placeholder="Esperando lectura QR/NFC..."
                className="w-full text-center text-lg font-mono tracking-widest bg-[var(--color-bg)] border-2 border-[var(--color-primary)]/50 text-[var(--color-text-title)] rounded-xl px-4 py-3 outline-none focus:border-[var(--color-primary)] focus:shadow-[0_0_20px_rgba(29,78,216,0.3)] transition-all"
                autoFocus
              />
              <button type="submit" className="hidden">Procesar</button>
            </form>
            
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setIsWebcamOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-600/20 hover:bg-purple-600/40 text-purple-200 border border-purple-500/30 text-xs font-semibold transition-all shadow-sm hover:scale-105 active:scale-95 cursor-pointer"
                title="Activar escáner por cámara web (respaldo en navegador)"
              >
                <Camera size={14} />
                <span>Cámara Web</span>
              </button>
              <div className="flex items-center gap-1.5">
                <span className={`w-2.5 h-2.5 rounded-full ${isBridgeConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`}></span>
                <span className={isBridgeConnected ? 'text-emerald-400 font-bold' : 'text-slate-400'}>
                  {isBridgeConnected ? 'Lector OBZ RF-70 Conectado (ws://localhost:8080)' : 'Modo Teclado USB / Buscando Lector'}
                </span>
              </div>
              <span className="text-slate-600 hidden sm:inline">•</span>
              <div className="flex items-center gap-1.5 text-[var(--color-success)]">
                <span className="w-2 h-2 rounded-full bg-[var(--color-success)] animate-ping"></span>
                Audio & Pantalla Activos
              </div>
            </div>
          </div>

          {/* Búsqueda Manual */}
          <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl p-5 shadow-lg">
            <h3 className="text-xs font-semibold text-[var(--color-text-secondary)] uppercase tracking-wider mb-3">Búsqueda rápida por nombre o DNI</h3>
            
            <div className="relative">
              <input 
                type="text"
                value={manualSearch}
                onChange={(e) => setManualSearch(e.target.value)}
                placeholder="Escribe el nombre o DNI del alumno..."
                className="w-full bg-[var(--color-bg)] border border-[var(--color-border)] text-[var(--color-text-body)] rounded-lg pl-10 pr-4 py-2.5 text-sm outline-none focus:border-[var(--color-primary)] transition-colors"
              />
              <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5 absolute left-3 top-2.5 text-[var(--color-text-secondary)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </div>

            {searchResults.length > 0 && (
              <div className="mt-3 border border-[var(--color-border)] rounded-lg overflow-hidden divide-y divide-[var(--color-border)] bg-[var(--color-bg)]">
                {searchResults.map((student) => {
                  const planLower = (student.plan_activo || "").toLowerCase();
                  const isRegular = planLower.includes("regular") || planLower.includes("mensual") || planLower.includes("ilimitad") || student.clases_restantes === null;

                  return (
                    <div key={student.id} className="flex items-center justify-between p-3 hover:bg-[var(--color-bg-hover)] transition-colors">
                      <div>
                        <p className="font-semibold text-sm text-[var(--color-text-title)]">{student.nombre_completo}</p>
                        <p className="text-xs text-[var(--color-text-secondary)]">
                          {student.plan_activo} • DNI: {student.dni || 'S/N'} • {isRegular ? 'Mensualidad Activa' : `Saldo: ${student.clases_restantes} clases`}
                        </p>
                      </div>
                      <button 
                        onClick={() => processCheckIn(student)}
                        className="px-3 py-1.5 bg-[var(--color-primary)] text-white text-xs font-semibold rounded-lg hover:opacity-90 transition-opacity"
                      >
                        Check-in
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Fichajes Recientes de Hoy (Consolidado Dashboard) */}
          <div className="bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl p-5 shadow-lg">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--color-text-title)] flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                  <span>Últimas Entradas Registradas Hoy</span>
                </h3>
                <span className="text-[11px] font-normal text-[var(--color-text-secondary)]">
                  Registro en tiempo real ({metrics.checkinsCount} accesos hoy)
                </span>
              </div>
              <button
                onClick={() => setIsHistoricoModalOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-secondary)] border border-[var(--color-secondary)]/30 text-xs font-bold transition-all self-start sm:self-auto cursor-pointer shadow-sm active:scale-95"
                title="Abrir histórico detallado y control de accesos diarios"
              >
                <span>📅</span>
                <span>Ver Histórico de Entradas</span>
                <span>→</span>
              </button>
            </div>

            {todayCheckins.length === 0 ? (
              <div className="py-6 text-center space-y-2">
                <p className="text-xs text-[var(--color-text-secondary)]">Aún no se han registrado entradas hoy.</p>
                <button
                  onClick={() => setIsHistoricoModalOpen(true)}
                  className="text-xs font-bold text-emerald-400 hover:text-emerald-300 hover:underline transition-colors cursor-pointer"
                >
                  Consultar histórico de días anteriores →
                </button>
              </div>
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {todayCheckins.map((item, idx) => (
                  <div key={idx} className="flex justify-between items-center p-2.5 rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] text-xs">
                    <div>
                      <span className="font-semibold text-[var(--color-text-title)] block">
                        {item.alumnos?.nombre_completo || "Alumno"}
                      </span>
                      <span className="text-[11px] text-[var(--color-text-secondary)]">
                        {item.clases_cuadrante?.nombre_clase || "Clase"} • {item.alumnos?.plan_activo || "Bono"}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] bg-[var(--color-success)]/10 text-[var(--color-success)] px-2 py-1 rounded-md border border-[var(--color-success)]/20 font-semibold">
                      {new Date(item.fecha_hora).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>
      </div>

      {/* Pop-up Modal In-App Component */}
      <AppModal modal={appModal} onClose={() => setAppModal({ ...appModal, isOpen: false })} />

      {/* Modal Histórico Completo de Entradas y Control Diario */}
      <HistoricoEntradasModal
        isOpen={isHistoricoModalOpen}
        onClose={() => setIsHistoricoModalOpen(false)}
      />

      {/* Modal Desglose Nominal de Alumnos y Asistencia por Sesión Open Class (R2) */}
      <OpenClassAsistentesModal
        isOpen={asistentesModalState.isOpen}
        onClose={() =>
          setAsistentesModalState({
            isOpen: false,
            clase: null,
            calendarDay: null,
            initialAddMode: null,
            allowClassSwitch: false
          })
        }
        clase={asistentesModalState.clase}
        calendarDay={asistentesModalState.calendarDay}
        initialAddMode={asistentesModalState.initialAddMode}
        allowClassSwitch={asistentesModalState.allowClassSwitch}
        openClassesCatalog={allOpenClasses}
        onReservationChanged={() => {
          setReservasTick(prev => prev + 1);
          fetchData();
        }}
      />

      {/* Modal de Escáner por Cámara Web (R4) */}
      <WebcamScannerModal
        isOpen={isWebcamOpen}
        onClose={() => setIsWebcamOpen(false)}
        onScan={async (scannedCode) => {
          setIsWebcamOpen(false);
          if (isExplicitPilatesCode(scannedCode) || findPilatesStudentByCode(scannedCode)) {
            const pilRes = await processPilatesScan(scannedCode);
            if (pilRes.event) {
              playSuccessSound();
              setFlashState("success");
              setTimeout(() => setFlashState(null), 1500);
              setStatusMessage({
                type: "success",
                text: `✅ Acceso Libre 24h registrado · ${pilRes.event.nombreCompleto} (${pilRes.event.mensajeEstado})`,
              });
            }
            return;
          }
          const debounceRes = debouncerRef.current.processScan(scannedCode);
          if (!debounceRes.accepted) return;
          const student = await findStudentByScannedCode(scannedCode);
          if (student) {
            processCheckIn(student);
          } else {
            playErrorSound();
            setAccessDeniedState({
              isOpen: true,
              studentName: undefined,
              student: undefined,
              reason: "ALUMNO_NO_ENCONTRADO",
              motivo: "Código escaneado no reconocido o alumno inexistente",
              rawCode: scannedCode
            });
            dispatchAccessDenied({
              reason: "ALUMNO_NO_ENCONTRADO",
              message: `⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${scannedCode}"). Pasar por mostrador de recepción`,
              rawCode: scannedCode
            });
            triggerError(`⛔ ACCESO DENEGADO: Código QR/NFC no reconocido ("${scannedCode}"). Pasar por mostrador de recepción`);
          }
        }}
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
    </div>
  );
}
