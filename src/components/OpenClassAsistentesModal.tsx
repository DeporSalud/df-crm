"use client";

import React, { useState, useEffect, useMemo } from "react";
import { 
  X, Users, UserCheck, Calendar, Clock, 
  Search, CheckCircle2, UserPlus, 
  Sparkles, RefreshCw, AlertTriangle, Gift
} from "lucide-react";
import { supabase } from "@/lib/supabase/client";
import { 
  OpenClassReserva, 
  CalendarDayItem, 
  formatFullCalendarDate, 
  cancelarReservaOpenClass, 
  confirmarAsistenciaReservaOpenClass,
  getReservasPorClaseYSesion,
  crearReservaOpenClass,
  isAlumnoReservadoEnSesion,
  normalizeClaseId,
  getUpcomingSessionsForClass,
  getNextUpcomingSessionDate,
  createCalendarDayFromISO,
  getSesionReservasCount,
  syncReservasFromSupabase,
  isReservaCancelable,
  getTodayISO,
  deleteAlumnosClasesBySessionDate,
  normalizeSede,
  isSesionSuspendida,
  getSesionSuspensionReason,
  hydrateSuspendedSessionsFromClasses,
  suspenderSesionManualmente,
  reactivarSesionSuspendida,
  DEFAULT_STUDIO2_OPEN_CLASSES,
  isCortesiaOpenClassTimestamp,
  buildOpenClassSessionTimestamp
} from "@/lib/openClassService";
import { publishSyncEvent } from "@/lib/syncEventBus";
import { logActivity } from "@/lib/activityLogger";
import { getTeacherForClassDate, isOpenClassCuadrante } from "@/lib/classScheduleUtils";
import { studentMatchesSearchQuery } from "@/lib/identityUtils";
import { isPilatesProfile } from "@/lib/pilatesService";

interface OpenClassAsistentesModalProps {
  isOpen: boolean;
  onClose: () => void;
  clase: any | null;
  calendarDay?: CalendarDayItem | null;
  onReservationChanged?: () => void;
  initialAddMode?: "cortesia" | "bono" | null;
  allowClassSwitch?: boolean;
  openClassesCatalog?: any[];
}

export default function OpenClassAsistentesModal({
  isOpen,
  onClose,
  clase,
  calendarDay,
  onReservationChanged,
  initialAddMode = null,
  allowClassSwitch = false,
  openClassesCatalog
}: OpenClassAsistentesModalProps) {
  const [catalogClasses, setCatalogClasses] = useState<any[]>(openClassesCatalog || []);
  const [selectedClaseOverride, setSelectedClaseOverride] = useState<any | null>(null);
  const [liveProfesorByClassId, setLiveProfesorByClassId] = useState<Record<string, string>>({});
  const baseActiveClase = selectedClaseOverride || clase || (catalogClasses.length > 0 ? catalogClasses[0] : null);
  const activeClase = useMemo(() => {
    if (!baseActiveClase) return null;
    const liveProf = liveProfesorByClassId[baseActiveClase.id];
    if (liveProf) {
      return { ...baseActiveClase, raw_profesor: liveProf, profesor: liveProf };
    }
    return baseActiveClase;
  }, [baseActiveClase, liveProfesorByClassId]);

  const [reservas, setReservas] = useState<OpenClassReserva[]>([]);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusMessage, setStatusMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  // Manual Add Student to session state (supports both "cortesia" 0€ multi-select and "bono" -1 class)
  const [isAddingStudent, setIsAddingStudent] = useState(false);
  const [addMode, setAddMode] = useState<"cortesia" | "bono">("cortesia");
  const [cortesiaMotivo, setCortesiaMotivo] = useState("Recuperación clase pospuesta (0 €)");
  const [addSearch, setAddSearch] = useState("");
  const [allDirectoryStudents, setAllDirectoryStudents] = useState<any[]>([]);
  const [selectedStudentToAdd, setSelectedStudentToAdd] = useState<any | null>(null);
  const [selectedCortesiaStudents, setSelectedCortesiaStudents] = useState<any[]>([]);
  const [isSubmittingAdd, setIsSubmittingAdd] = useState(false);

  // Sync catalog of Open Classes when class switching is enabled or clase is initially null
  useEffect(() => {
    if (!isOpen) return;
    setSelectedClaseOverride(null);
    if (openClassesCatalog && openClassesCatalog.length > 0) {
      setCatalogClasses(openClassesCatalog);
      return;
    }
    if (allowClassSwitch || !clase) {
      supabase
        .from("clases_cuadrante")
        .select("*")
        .then(({ data }) => {
          const ocList = (data || []).filter(
            (c: any) =>
              isOpenClassCuadrante(c) ||
              DEFAULT_STUDIO2_OPEN_CLASSES.some((d) => d.id === c.id)
          );
          if (ocList.length > 0) {
            hydrateSuspendedSessionsFromClasses(ocList);
          }
          setCatalogClasses(ocList.length > 0 ? ocList : DEFAULT_STUDIO2_OPEN_CLASSES);
        });
    }
  }, [isOpen, clase?.id, allowClassSwitch, openClassesCatalog]);

  // Preload full Escuela de Baile student directory once when modal opens for instant accent-tolerant search (including students who never bought a bono!)
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    (async () => {
      try {
        const [chunk1, chunk2] = await Promise.all([
          supabase
            .from("alumnos")
            .select("id, nombre_completo, dni, telefono, email, plan_activo, clases_restantes, sede, estado, direccion")
            .neq("sede", "pilates")
            .range(0, 999),
          supabase
            .from("alumnos")
            .select("id, nombre_completo, dni, telefono, email, plan_activo, clases_restantes, sede, estado, direccion")
            .neq("sede", "pilates")
            .range(1000, 2499)
        ]);
        if (cancelled) return;
        const combined = [...(chunk1.data || []), ...(chunk2.data || [])].filter(
          (s: any) => !isPilatesProfile(s)
        );
        setAllDirectoryStudents(combined);
      } catch {
        // Fallback handled dynamically
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Generate upcoming 12 weekly sessions for this Open Class (covers ~3 months ahead including Dec 17 2026 & Jan/Feb 2027)
  const baseAvailableSessions = useMemo(() => {
    if (!activeClase) return [];
    return getUpcomingSessionsForClass(activeClase, 12);
  }, [activeClase?.id, activeClase?.dia_semana, activeClase?.profesor]);

  const [activeCalendarDay, setActiveCalendarDay] = useState<CalendarDayItem | null>(calendarDay || null);

  // Merge activeCalendarDay into pills if a custom date was chosen via <input type="date">
  const availableSessions = useMemo(() => {
    if (!activeCalendarDay) return baseAvailableSessions;
    const exists = baseAvailableSessions.some((s) => s.dateISO === activeCalendarDay.dateISO);
    if (exists) return baseAvailableSessions;
    return [...baseAvailableSessions, activeCalendarDay].sort((a, b) =>
      a.dateISO.localeCompare(b.dateISO)
    );
  }, [baseAvailableSessions, activeCalendarDay]);

  // Keep activeCalendarDay in sync with props or select today/upcoming session
  useEffect(() => {
    if (!isOpen || !activeClase) return;
    if (calendarDay && !selectedClaseOverride) {
      setActiveCalendarDay(calendarDay);
    } else if (baseAvailableSessions.length > 0) {
      const todayISO = getTodayISO();
      const todayOrUpcoming = baseAvailableSessions.find((s) => s.dateISO >= todayISO);
      setActiveCalendarDay(todayOrUpcoming || baseAvailableSessions[0]);
    } else {
      const nextISO = getNextUpcomingSessionDate(activeClase);
      setActiveCalendarDay(createCalendarDayFromISO(nextISO));
    }
  }, [isOpen, activeClase?.id, calendarDay?.dateISO, selectedClaseOverride, baseAvailableSessions]);

  // Auto-open add drawer when triggered via "Inscribir Gratis (0 €)" shortcut
  useEffect(() => {
    if (!isOpen) return;
    if (initialAddMode === "cortesia" || initialAddMode === "bono") {
      setAddMode(initialAddMode);
      setIsAddingStudent(true);
    } else {
      setIsAddingStudent(false);
    }
    setSelectedStudentToAdd(null);
    setSelectedCortesiaStudents([]);
    setAddSearch("");
  }, [isOpen, initialAddMode]);

  const currentCalendarDay =
    activeCalendarDay ||
    calendarDay ||
    (availableSessions.length > 0 ? availableSessions[0] : null);

  // Confirmation dialog for cancellation
  const [confirmCancelModal, setConfirmCancelModal] = useState<{
    isOpen: boolean;
    reserva: OpenClassReserva | null;
  }>({
    isOpen: false,
    reserva: null
  });

  // Manual session suspension state
  const [confirmSuspendModal, setConfirmSuspendModal] = useState<{
    isOpen: boolean;
    mode: "suspend" | "reactivate";
  }>({
    isOpen: false,
    mode: "suspend"
  });
  const [suspendReason, setSuspendReason] = useState("Festivo / Vacaciones de Navidad");
  const [isSuspending, setIsSuspending] = useState(false);

  const isCurrentSessionSuspended = Boolean(
    activeClase && currentCalendarDay && isSesionSuspendida(activeClase.id, currentCalendarDay.dateISO, activeClase)
  );
  const currentSuspensionReason =
    activeClase && currentCalendarDay
      ? getSesionSuspensionReason(activeClase.id, currentCalendarDay.dateISO, activeClase)
      : undefined;

  const loadReservas = async () => {
    if (!activeClase || !currentCalendarDay) return;
    setIsLoading(true);
    
    await syncReservasFromSupabase();

    const classUUID = normalizeClaseId(activeClase.id);
    const dateISO = currentCalendarDay.dateISO;

    try {
      const { data: freshClaseRow } = await supabase
        .from("clases_cuadrante")
        .select("id, profesor")
        .eq("id", classUUID)
        .maybeSingle();
      if (freshClaseRow?.profesor) {
        hydrateSuspendedSessionsFromClasses([freshClaseRow]);
        setLiveProfesorByClassId(prev =>
          prev[activeClase.id] === freshClaseRow.profesor
            ? prev
            : { ...prev, [activeClase.id]: freshClaseRow.profesor }
        );
      }

      const { data: directAc, error: directAcErr } = await supabase
        .from("alumnos_clases")
        .select(`
          id,
          alumno_id,
          clase_id,
          asignado_en,
          alumnos (
            id,
            nombre_completo,
            email,
            telefono,
            dni,
            plan_activo
          )
        `)
        .eq("clase_id", classUUID)
        .gte("asignado_en", `${dateISO}T00:00:00`)
        .lte("asignado_en", `${dateISO}T23:59:59.999Z`);

      const { data: asData } = await supabase
        .from("asistencias")
        .select("alumno_id, fecha_hora")
        .eq("clase_id", classUUID)
        .gte("fecha_hora", `${dateISO}T00:00:00`)
        .lte("fecha_hora", `${dateISO}T23:59:59.999Z`);

      const attendedSet = new Set((asData || []).map((a: any) => a.alumno_id));

      if (!directAcErr && directAc) {
        const dayCap = currentCalendarDay.dayName.charAt(0) + currentCalendarDay.dayName.slice(1).toLowerCase();
        const directList: OpenClassReserva[] = directAc.map((row: any) => {
          const a = row.alumnos || {};
          const isAttended = attendedSet.has(row.alumno_id);
          const isCortesia = isCortesiaOpenClassTimestamp(row.asignado_en);
          return {
            id: row.id && String(row.id).startsWith("res_") ? row.id : `res_sb_${row.alumno_id}_${classUUID}_${dateISO}`,
            alumno_id: row.alumno_id,
            alumno_nombre: a.nombre_completo || "Alumno",
            alumno_email: a.email || "",
            alumno_telefono: a.telefono || "",
            alumno_dni: a.dni || "",
            alumno_plan: isCortesia
              ? "Cortesía / Recuperación (0 €)"
              : (a.plan_activo || "Bono Open Class"),
            clase_id: classUUID,
            nombre_clase: activeClase.nombre_clase,
            profesor: getTeacherForClassDate(activeClase, dateISO),
            sede: normalizeSede(activeClase.sede || "castilla"),
            sala: activeClase.sala || "Sala 1",
            fecha_iso: dateISO,
            fecha_formateada: `${dayCap} ${currentCalendarDay.dayNumber} de ${currentCalendarDay.monthName}`,
            dia_semana: currentCalendarDay.dayName,
            hora_inicio: activeClase.hora_inicio || "19:00",
            hora_fin: activeClase.hora_fin || "20:00",
            creado_en: row.asignado_en || new Date().toISOString(),
            estado: isAttended ? "Asistida" : "Confirmada",
            asistido: isAttended,
            es_cortesia: isCortesia
          };
        });

        setReservas(directList);
        setIsLoading(false);
        return;
      }
    } catch (e) {
      console.warn("Direct query failed, fallback to local:", e);
    }

    const list = getReservasPorClaseYSesion(activeClase.id, currentCalendarDay.dateISO);
    setReservas(list);
    setIsLoading(false);
  };

  useEffect(() => {
    if (isOpen && activeClase && currentCalendarDay) {
      loadReservas();
      setStatusMessage(null);
      setSearchTerm("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, activeClase?.id, currentCalendarDay?.dateISO]);

  // Listen to cross-component reservation changes
  useEffect(() => {
    let timer: NodeJS.Timeout | null = null;
    const handleUpdated = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!activeClase || !currentCalendarDay) return;
        loadReservas();
      }, 500);
    };
    window.addEventListener("df_reservas_updated", handleUpdated);
    window.addEventListener("storage", handleUpdated);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("df_reservas_updated", handleUpdated);
      window.removeEventListener("storage", handleUpdated);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeClase?.id, currentCalendarDay?.dateISO]);

  const bookedStudentIdsSet = useMemo(
    () => new Set(reservas.map((r) => r.alumno_id)),
    [reservas]
  );

  // Instant accent-tolerant search across ALL students (including students who have NEVER had a bono)
  const addSearchResults = useMemo(() => {
    const q = addSearch.trim();
    if (q.length < 2) return [];
    const matched = allDirectoryStudents.filter((s) => studentMatchesSearchQuery(s, q));
    return matched.slice(0, 12);
  }, [addSearch, allDirectoryStudents]);

  const filteredReservas = useMemo(() => {
    if (!searchTerm.trim()) return reservas;
    const normalizeStr = (s: string | undefined | null) =>
      (s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();

    const q = normalizeStr(searchTerm);
    return reservas.filter(r => 
      normalizeStr(r.alumno_nombre).includes(q) ||
      normalizeStr(r.alumno_email).includes(q) ||
      normalizeStr(r.alumno_telefono).includes(q) ||
      normalizeStr(r.alumno_dni).includes(q) ||
      normalizeStr(r.alumno_plan).includes(q)
    );
  }, [reservas, searchTerm]);

  if (!isOpen || !activeClase || !currentCalendarDay) return null;

  const totalCapacidad = activeClase.aforo_maximo || 20;
  const totalReservados = reservas.length;
  const plazasLibres = Math.max(0, totalCapacidad - totalReservados);
  const porcentajeOcupacion = Math.min(100, Math.round((totalReservados / totalCapacidad) * 100));
  const formattedDate = formatFullCalendarDate(currentCalendarDay);

  const playSound = (success: boolean) => {
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      if (success) {
        osc.type = "sine";
        osc.frequency.setValueAtTime(587.33, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);
      } else {
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(220, ctx.currentTime);
        osc.frequency.setValueAtTime(140, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.4, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4);
      }
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    } catch {}
  };

  // Confirm attendance directly from list
  const handleConfirmAsistencia = async (reserva: OpenClassReserva) => {
    setIsLoading(true);
    try {
      const activeDay = currentCalendarDay;
      const formattedD = formatFullCalendarDate(activeDay);
      if (reserva.alumno_id) {
        const hora = (activeClase?.hora_inicio || reserva.hora_inicio || "19:00").trim();
        const sessionDate = (activeDay?.dateISO || reserva.fecha_iso).trim();
        const classUUID = normalizeClaseId(reserva.clase_id);

        const now = new Date();
        const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        let attendanceISO = now.toISOString();

        if (sessionDate && sessionDate !== todayStr) {
          const [y, m, d] = sessionDate.split("-").map(Number);
          const [h, min] = hora.split(":").map(Number);
          attendanceISO = new Date(y, (m || 1) - 1, d || 1, h || 0, min || 0, 0).toISOString();
        }

        await supabase
          .from("asistencias")
          .insert([{
            alumno_id: reserva.alumno_id,
            clase_id: classUUID,
            fecha_hora: attendanceISO
          }]);
      }

      confirmarAsistenciaReservaOpenClass(reserva.id);

      playSound(true);
      setStatusMessage({
        type: "success",
        text: `✅ Asistencia confirmada para ${reserva.alumno_nombre} en la sesión del ${formattedD}.`
      });

      logActivity({
        origen: "recepcion",
        tipo_evento: "checkin",
        descripcion: `Confirmación de asistencia presencial en Open Class: "${reserva.nombre_clase}" (${formattedD})`,
        usuario_afectado: reserva.alumno_nombre,
        sede: "Studio 2 Paseo Castilla"
      });

      loadReservas();
      if (onReservationChanged) onReservationChanged();
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `Error al confirmar asistencia: ${err.message || "Error desconocido"}`
      });
    } finally {
      setIsLoading(false);
    }
  };

  const promptCancelReserva = (reserva: OpenClassReserva) => {
    setConfirmCancelModal({
      isOpen: true,
      reserva
    });
  };

  // Execute cancellation (refunds +1 ONLY if paid bono, NEVER inflates balance on 0€ courtesy slots)
  const handleExecuteCancelarReserva = async () => {
    const reserva = confirmCancelModal.reserva;
    if (!reserva) return;

    setCancellingId(reserva.id);
    setConfirmCancelModal({ isOpen: false, reserva: null });

    try {
      let deletedInDb = false;
      let wasCortesiaSlot = Boolean(reserva.es_cortesia);

      if (reserva.alumno_id && reserva.clase_id && reserva.fecha_iso) {
        const delResult = await deleteAlumnosClasesBySessionDate(
          reserva.alumno_id,
          reserva.clase_id,
          reserva.fecha_iso
        );
        deletedInDb = Boolean(delResult.success && delResult.count > 0);
        if (delResult.wasCortesia) wasCortesiaSlot = true;
      }

      const didCancelLocal = cancelarReservaOpenClass(reserva.id, { allowUnder24h: true });
      if (!deletedInDb && !didCancelLocal) {
        setStatusMessage({
          type: "error",
          text: `La reserva de ${reserva.alumno_nombre} ya figuraba como cancelada.`
        });
        loadReservas();
        return;
      }

      if (reserva.alumno_id && deletedInDb && !wasCortesiaSlot) {
        const { data: studentDB } = await supabase
          .from("alumnos")
          .select("*")
          .eq("id", reserva.alumno_id)
          .maybeSingle();

        if (studentDB) {
          const planLower = (studentDB.plan_activo || "").toLowerCase();
          const isUnlimited = planLower.includes("ilimitad");
          
          if (!isUnlimited && typeof studentDB.clases_restantes === "number") {
            const updatedSaldo = studentDB.clases_restantes + 1;
            await supabase
              .from("alumnos")
              .update({ clases_restantes: updatedSaldo })
              .eq("id", studentDB.id);
          }
        }
      }

      publishSyncEvent("df_reservas_updated");

      logActivity({
        origen: "recepcion",
        tipo_evento: "cancelacion_reserva",
        descripcion: wasCortesiaSlot
          ? `Cancelación de reserva gratuita/recuperación en Recepción: "${reserva.nombre_clase}" (${formattedDate}). Plaza liberada.`
          : `Cancelación presencial en Recepción: "${reserva.nombre_clase}" (${formattedDate}). Se ha reintegrado 1 clase al saldo del alumno.`,
        usuario_afectado: reserva.alumno_nombre,
        sede: "Studio 2 Paseo Castilla"
      });

      playSound(true);
      setStatusMessage({
        type: "success",
        text: wasCortesiaSlot
          ? `✓ Reserva gratuita cancelada para ${reserva.alumno_nombre}. Plaza liberada en el aforo.`
          : `✓ Reserva cancelada para ${reserva.alumno_nombre}. Se ha devuelto 1 clase a su saldo de bono.`
      });

      loadReservas();
      if (onReservationChanged) onReservationChanged();
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `Error al cancelar la reserva: ${err.message || "Error desconocido"}`
      });
    } finally {
      setCancellingId(null);
    }
  };

  const handleExecuteSuspenderSesion = async () => {
    if (!activeClase || !currentCalendarDay) return;
    setIsSuspending(true);
    try {
      const res = await suspenderSesionManualmente(
        activeClase.id,
        currentCalendarDay.dateISO,
        suspendReason,
        activeClase.nombre_clase
      );
      if (res.success) {
        if (res.updatedProfesor) {
          setLiveProfesorByClassId(prev => ({ ...prev, [activeClase.id]: res.updatedProfesor! }));
        }
        playSound(true);
        setStatusMessage({
          type: "success",
          text: `⚠️ Sesión suspendida y guardada en la nube. Se cancelaron ${res.count} reserva(s) y ya está bloqueada en la app.`
        });
        setConfirmSuspendModal({ isOpen: false, mode: "suspend" });
        loadReservas();
        if (onReservationChanged) onReservationChanged();
      } else {
        throw new Error(res.message || "No se pudo suspender la sesión.");
      }
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `Error al suspender la sesión: ${err.message || "Error desconocido"}`
      });
    } finally {
      setIsSuspending(false);
    }
  };

  const handleExecuteReactivarSesion = async () => {
    if (!activeClase || !currentCalendarDay) return;
    setIsSuspending(true);
    try {
      const res = await reactivarSesionSuspendida(
        activeClase.id,
        currentCalendarDay.dateISO,
        activeClase.nombre_clase
      );
      if (res.success) {
        if (res.updatedProfesor) {
          setLiveProfesorByClassId(prev => ({ ...prev, [activeClase.id]: res.updatedProfesor! }));
        }
        playSound(true);
        setStatusMessage({
          type: "success",
          text: `✅ Sesión reactivada en la nube con éxito. Ya vuelve a estar disponible para reservas en la aplicación.`
        });
        setConfirmSuspendModal({ isOpen: false, mode: "reactivate" });
        loadReservas();
        if (onReservationChanged) onReservationChanged();
      } else {
        throw new Error(res.message || "No se pudo reactivar la sesión.");
      }
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `Error al reactivar la sesión: ${err.message || "Error desconocido"}`
      });
    } finally {
      setIsSuspending(false);
    }
  };

  const toggleCortesiaStudentSelection = (student: any) => {
    if (bookedStudentIdsSet.has(student.id)) return;
    setSelectedCortesiaStudents((prev) => {
      const exists = prev.some((x) => x.id === student.id);
      if (exists) return prev.filter((x) => x.id !== student.id);
      return [...prev, student];
    });
  };

  // Batch or Single Free / Recovery (0 €) Enrollment — works for ANY student even without prior bono, ZERO fake payments
  const handleAddCortesiaStudentsToSession = async () => {
    if (selectedCortesiaStudents.length === 0 || isCurrentSessionSuspended) return;
    setIsSubmittingAdd(true);

    try {
      const classUUID = normalizeClaseId(activeClase.id);
      const sessionDate = (currentCalendarDay?.dateISO || getTodayISO()).trim();
      const sessionHour = (activeClase.hora_inicio || "19:00").trim();
      const cortesiaSessionISO = buildOpenClassSessionTimestamp(sessionDate, sessionHour, true);

      // Fresh DB check of existing bookings on this session
      const { data: existingRows } = await supabase
        .from("alumnos_clases")
        .select("id, alumno_id")
        .eq("clase_id", classUUID)
        .gte("asignado_en", `${sessionDate}T00:00:00`)
        .lte("asignado_en", `${sessionDate}T23:59:59.999Z`);

      const existingIds = new Set((existingRows || []).map((r: any) => r.alumno_id));
      const toEnroll = selectedCortesiaStudents.filter((s) => !existingIds.has(s.id));

      if (toEnroll.length === 0) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: "Los alumnos seleccionados ya figuraban inscritos en esta sesión."
        });
        setIsSubmittingAdd(false);
        return;
      }

      const currentCount = (existingRows || []).length;
      if (currentCount + toEnroll.length > totalCapacidad) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: `Aforo insuficiente: quedan ${Math.max(0, totalCapacidad - currentCount)} plaza(s) libre(s) y has seleccionado ${toEnroll.length} alumno(s).`
        });
        setIsSubmittingAdd(false);
        return;
      }

      const insertPayload = toEnroll.map((s) => ({
        alumno_id: s.id,
        clase_id: classUUID,
        asignado_en: cortesiaSessionISO
      }));

      const { error: insertErr } = await supabase
        .from("alumnos_clases")
        .insert(insertPayload);

      if (insertErr) {
        throw new Error(insertErr.message || "Error al guardar la inscripción gratuita en Supabase.");
      }

      for (const s of toEnroll) {
        crearReservaOpenClass({
          alumno_id: s.id,
          alumno_nombre: s.nombre_completo,
          alumno_email: s.email,
          alumno_telefono: s.telefono,
          alumno_dni: s.dni,
          alumno_plan: cortesiaMotivo,
          clase: activeClase,
          calendarDay: currentCalendarDay,
          es_cortesia: true,
          motivo_cortesia: cortesiaMotivo,
          allowAdminBypass: true
        });
      }

      await syncReservasFromSupabase();
      publishSyncEvent("df_reservas_updated");

      const enrolledNames = toEnroll.map((s) => s.nombre_completo).join(", ");
      logActivity({
        origen: "recepcion",
        tipo_evento: "reserva_presencial",
        descripcion: `Inscripción gratuita (${cortesiaMotivo}) en "${activeClase.nombre_clase}" (${formattedDate}): ${enrolledNames}`,
        usuario_afectado: toEnroll.length === 1 ? toEnroll[0].nombre_completo : `${toEnroll.length} alumnos (${toEnroll[0].nombre_completo}...)`,
        sede: "Studio 2 Paseo Castilla"
      });

      const cleanMotivo = cortesiaMotivo.replace(/\s*\(0[,.]?0*\s*€\)\s*$/i, "").trim();
      playSound(true);
      setStatusMessage({
        type: "success",
        text:
          toEnroll.length === 1
            ? `✓ ${toEnroll[0].nombre_completo} inscrito/a gratis (0,00 € · ${cleanMotivo}) en ${formattedDate}.`
            : `✓ ${toEnroll.length} alumnos inscritos gratis (0,00 € · ${cleanMotivo}) en ${formattedDate}. Aforo actualizado.`
      });

      setSelectedCortesiaStudents([]);
      setAddSearch("");
      setIsAddingStudent(false);
      await loadReservas();
      if (onReservationChanged) onReservationChanged();
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `No se pudo completar la inscripción gratuita: ${err.message || "Error desconocido"}`
      });
    } finally {
      setIsSubmittingAdd(false);
    }
  };

  // Standard Bono enrollment from reception (-1 class from student's bono)
  const handleAddStudentToSession = async () => {
    if (!selectedStudentToAdd) return;
    setIsSubmittingAdd(true);

    try {
      const planLower = (selectedStudentToAdd.plan_activo || "").toLowerCase();
      const isUnlimited = planLower.includes("ilimitad");
      const currentBalance = typeof selectedStudentToAdd.clases_restantes === "number" ? selectedStudentToAdd.clases_restantes : 0;

      if (isAlumnoReservadoEnSesion(selectedStudentToAdd.id, activeClase.id, currentCalendarDay.dateISO)) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: `El alumno ${selectedStudentToAdd.nombre_completo} ya tiene una reserva confirmada para esta sesión del ${formattedDate}.`
        });
        setIsSubmittingAdd(false);
        return;
      }

      if (reservas.length >= totalCapacidad) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: `Aforo completo (${totalCapacidad}/${totalCapacidad}). No quedan plazas libres para la sesión del ${formattedDate}.`
        });
        setIsSubmittingAdd(false);
        return;
      }

      if (!isUnlimited && currentBalance <= 0) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: `${selectedStudentToAdd.nombre_completo} no tiene saldo de bono (${currentBalance} clases). Si es recuperación o cortesía sin coste, selecciona arriba "Gratis / Recuperación (0 €)".`
        });
        setIsSubmittingAdd(false);
        return;
      }

      const classUUID = normalizeClaseId(activeClase.id);
      const sessionDate = (currentCalendarDay?.dateISO || getTodayISO()).trim();
      const sessionHour = (activeClase.hora_inicio || "19:00").trim();
      const sessionISO = buildOpenClassSessionTimestamp(sessionDate, sessionHour, false);

      const { data: existingLink } = await supabase
        .from("alumnos_clases")
        .select("id")
        .eq("alumno_id", selectedStudentToAdd.id)
        .eq("clase_id", classUUID)
        .gte("asignado_en", `${sessionDate}T00:00:00`)
        .lte("asignado_en", `${sessionDate}T23:59:59.999Z`)
        .maybeSingle();

      if (existingLink) {
        playSound(false);
        setStatusMessage({
          type: "error",
          text: `El alumno ${selectedStudentToAdd.nombre_completo} ya figura inscrito en esta sesión en la base de datos.`
        });
        setIsSubmittingAdd(false);
        return;
      }

      const { error: insertLinkErr } = await supabase.from("alumnos_clases").insert([{
        alumno_id: selectedStudentToAdd.id,
        clase_id: classUUID,
        asignado_en: sessionISO
      }]);

      if (insertLinkErr) {
        throw new Error(insertLinkErr.message || "Error al insertar la inscripción en Supabase.");
      }

      if (!isUnlimited) {
        const { data: freshDbS } = await supabase
          .from("alumnos")
          .select("clases_restantes")
          .eq("id", selectedStudentToAdd.id)
          .single();

        const actualDbBalance = typeof freshDbS?.clases_restantes === "number"
          ? freshDbS.clases_restantes
          : currentBalance;

        await supabase
          .from("alumnos")
          .update({ clases_restantes: Math.max(0, actualDbBalance - 1) })
          .eq("id", selectedStudentToAdd.id);
      }

      crearReservaOpenClass({
        alumno_id: selectedStudentToAdd.id,
        alumno_nombre: selectedStudentToAdd.nombre_completo,
        alumno_email: selectedStudentToAdd.email,
        alumno_telefono: selectedStudentToAdd.telefono,
        alumno_dni: selectedStudentToAdd.dni,
        alumno_plan: selectedStudentToAdd.plan_activo,
        clase: activeClase,
        calendarDay: currentCalendarDay,
        allowAdminBypass: true
      });

      await syncReservasFromSupabase();
      publishSyncEvent("df_reservas_updated");

      playSound(true);
      setStatusMessage({
        type: "success",
        text: `✅ ${selectedStudentToAdd.nombre_completo} ha sido inscrito con éxito en la sesión del ${formattedDate}.`
      });

      logActivity({
        origen: "recepcion",
        tipo_evento: "reserva_presencial",
        descripcion: `Inscripción presencial con bono en Recepción: "${activeClase.nombre_clase}" (${formattedDate})`,
        usuario_afectado: selectedStudentToAdd.nombre_completo,
        sede: "Studio 2 Paseo Castilla"
      });

      setIsAddingStudent(false);
      setSelectedStudentToAdd(null);
      setAddSearch("");
      await loadReservas();
      if (onReservationChanged) onReservationChanged();
    } catch (err: any) {
      playSound(false);
      setStatusMessage({
        type: "error",
        text: `No se pudo inscribir al alumno: ${err.message || "Error desconocido"}`
      });
    } finally {
      setIsSubmittingAdd(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-200">
      <div 
        className="w-full max-w-3xl max-h-[92vh] flex flex-col bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-2xl shadow-2xl overflow-hidden"
        role="dialog"
        aria-modal="true"
      >
        {/* Modal Header */}
        <div className="p-5 border-b border-[var(--color-border)] bg-gradient-to-r from-[var(--color-bg)] via-[var(--color-bg-card)] to-[var(--color-bg)]">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap mb-1.5">
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider bg-[var(--color-secondary)]/15 text-[var(--color-secondary)] border border-[var(--color-secondary)]/30">
                  Open Class • Studio 2 Paseo Castilla
                </span>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-[var(--color-primary)]/15 text-[var(--color-primary)] border border-[var(--color-primary)]/30">
                  {activeClase.hora_inicio} - {activeClase.hora_fin}
                </span>
              </div>

              {(allowClassSwitch || !clase) && catalogClasses.length > 1 ? (
                <div className="mb-1.5">
                  <select
                    aria-label="Seleccionar clase Open Class"
                    value={activeClase.id}
                    onChange={(e) => {
                      const next = catalogClasses.find((c) => c.id === e.target.value);
                      if (next) {
                        setSelectedClaseOverride(next);
                        const nextISO = getNextUpcomingSessionDate(next);
                        setActiveCalendarDay(createCalendarDayFromISO(nextISO));
                      }
                    }}
                    className="w-full sm:w-auto max-w-full bg-[var(--color-bg)] border border-[var(--color-border)] rounded-xl px-3 py-1.5 text-sm sm:text-base font-extrabold text-[var(--color-text-title)] outline-none focus:border-cyan-400 cursor-pointer"
                  >
                    {catalogClasses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.nombre_clase} • {c.dia_semana} ({c.hora_inicio} - {c.hora_fin})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <h2 className="text-xl sm:text-2xl font-black font-[family-name:var(--font-heading)] text-[var(--color-text-title)]">
                  {activeClase.nombre_clase}
                </h2>
              )}

              <div className="flex items-center gap-3 text-xs text-[var(--color-text-secondary)] mt-1 flex-wrap">
                <span>Docente: <strong className="text-[var(--color-text-title)]">{getTeacherForClassDate(activeClase, currentCalendarDay?.dateISO)}</strong></span>
                <span>•</span>
                <span className="flex items-center gap-1 font-semibold text-cyan-400">
                  <Calendar size={13} />
                  {formattedDate}
                </span>
                <span>•</span>
                <span>{activeClase.sala || "Sala 1"}</span>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition-all cursor-pointer border border-slate-700/60 shrink-0"
              aria-label="Cerrar modal"
            >
              <X size={20} />
            </button>
          </div>

          {/* Selector de Sesiones / Días de Calendario + Selector directo de Fecha */}
          <div className="mt-3 pt-3 border-t border-[var(--color-border)]/60">
            <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
              <span className="text-[11px] font-bold text-[var(--color-text-body)] flex items-center gap-1.5">
                <Calendar size={13} className="text-cyan-400" />
                Fecha de Sesión ({activeClase.dia_semana}):
              </span>
              <div className="flex items-center gap-2">
                <label className="text-[10.5px] text-slate-400 font-semibold" htmlFor="oc-session-date-picker">
                  Ir a fecha:
                </label>
                <input
                  id="oc-session-date-picker"
                  type="date"
                  value={currentCalendarDay.dateISO}
                  onChange={(e) => {
                    if (e.target.value) {
                      setActiveCalendarDay(createCalendarDayFromISO(e.target.value));
                    }
                  }}
                  className="bg-[var(--color-bg)] border border-[var(--color-border)] rounded-lg px-2.5 py-1 text-[11px] text-cyan-400 font-mono font-bold outline-none focus:border-cyan-400 cursor-pointer"
                />
              </div>
            </div>

            {availableSessions.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1.5 scrollbar-thin">
                {availableSessions.map((session) => {
                  const count = getSesionReservasCount(activeClase.id, session.dateISO);
                  const isSelected = currentCalendarDay?.dateISO === session.dateISO;
                  const isSusp = isSesionSuspendida(activeClase.id, session.dateISO, activeClase);
                  return (
                    <button
                      key={session.dateISO}
                      type="button"
                      onClick={() => setActiveCalendarDay(session)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shrink-0 cursor-pointer whitespace-nowrap ${
                        isSelected
                          ? isSusp
                            ? "bg-rose-500 text-white font-black shadow-lg shadow-rose-500/25 ring-2 ring-rose-400"
                            : "bg-cyan-500 text-slate-950 font-black shadow-lg shadow-cyan-500/25 ring-2 ring-cyan-400"
                          : isSusp
                          ? "bg-rose-950/40 text-rose-300 hover:bg-rose-900/50 border border-rose-500/40"
                          : "bg-slate-800/80 text-slate-300 hover:bg-slate-700 hover:text-white border border-slate-700/60"
                      }`}
                    >
                      <Calendar size={12} className={isSelected ? (isSusp ? "text-white" : "text-slate-950") : (isSusp ? "text-rose-400" : "text-cyan-400")} />
                      <span>{session.dayShort} {session.dayNumber} {session.monthShort}{session.isToday ? " (Hoy)" : ""}</span>
                      {isSusp ? (
                        <span className="px-1.5 py-0.2 rounded-full text-[9px] font-mono font-bold bg-rose-500/30 text-rose-200 border border-rose-500/50">
                          SUSP
                        </span>
                      ) : (
                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold ${
                          isSelected 
                            ? "bg-slate-950/20 text-slate-950" 
                            : count > 0 
                            ? "bg-cyan-400/20 text-cyan-300 border border-cyan-400/30" 
                            : "text-slate-500"
                        }`}>
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* KPI Bar: Plazas Ocupadas / Aforo */}
          <div className="mt-3 pt-3 border-t border-[var(--color-border)]/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 flex-wrap">
              <div className="flex items-baseline gap-1.5 tabular-nums whitespace-nowrap">
                <span className="text-2xl font-black font-mono text-cyan-400">{totalReservados}</span>
                <span className="text-sm font-bold text-slate-400 font-mono">/ {totalCapacidad}</span>
                <span className="text-xs text-slate-400 ml-1">plazas ocupadas</span>
              </div>
              <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold whitespace-nowrap ${
                plazasLibres === 0 
                  ? "bg-red-500/20 text-red-300 border border-red-500/30" 
                  : "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
              }`}>
                {plazasLibres === 0 ? "Aforo Completo" : `${plazasLibres} plazas disponibles`}
              </span>
            </div>

            {/* Occupancy Progress Bar */}
            <div className="w-full sm:w-48 bg-slate-800 rounded-full h-2.5 overflow-hidden border border-slate-700/60">
              <div 
                className={`h-full transition-all duration-500 rounded-full ${
                  porcentajeOcupacion >= 100 
                    ? "bg-red-500" 
                    : porcentajeOcupacion >= 80 
                    ? "bg-amber-400" 
                    : "bg-gradient-to-r from-cyan-500 to-[var(--color-primary)]"
                }`}
                style={{ width: `${porcentajeOcupacion}%` }}
              />
            </div>
          </div>
        </div>

        {/* Scrollable Body (Notifications + Toolbar + Enrollment Drawer + Attendees List) */}
        <div className="flex-1 overflow-y-auto">
          {/* Status Notification Message */}
          {statusMessage && (
            <div className={`mx-5 mt-4 p-3 rounded-xl text-xs font-semibold flex items-center justify-between gap-2 border animate-in fade-in ${
              statusMessage.type === "success"
                ? "bg-emerald-950/40 border-emerald-500/50 text-emerald-300"
                : "bg-red-950/40 border-red-500/50 text-red-300"
            }`}>
              <span>{statusMessage.text}</span>
              <button 
                type="button" 
                onClick={() => setStatusMessage(null)}
                className="text-slate-400 hover:text-white shrink-0"
              >
                <X size={14} />
              </button>
            </div>
          )}

          {/* Action / Search Bar */}
          <div className="p-5 pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[180px]">
              <Search className="absolute left-3 top-2.5 text-slate-400" size={16} />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filtrar inscritos en esta fecha..."
                className="w-full bg-[var(--color-bg)] border border-[var(--color-border)] rounded-xl pl-9 pr-4 py-2 text-xs text-[var(--color-text-title)] placeholder-slate-400 outline-none focus:border-[var(--color-primary)] transition-all"
              />
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {isCurrentSessionSuspended ? (
                <button
                  type="button"
                  onClick={() => setConfirmSuspendModal({ isOpen: true, mode: "reactivate" })}
                  className="px-3 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shrink-0 bg-emerald-600 hover:bg-emerald-500 text-white shadow-md shadow-emerald-600/20 whitespace-nowrap"
                >
                  <CheckCircle2 size={15} />
                  <span>Reactivar Sesión</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmSuspendModal({ isOpen: true, mode: "suspend" })}
                  className="px-3 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shrink-0 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 hover:text-white border border-rose-500/35 shadow-sm whitespace-nowrap"
                >
                  <AlertTriangle size={14} className="text-rose-400" />
                  <span>Suspender</span>
                </button>
              )}

              <button
                type="button"
                disabled={isCurrentSessionSuspended}
                onClick={() => {
                  if (isAddingStudent && addMode === "cortesia") {
                    setIsAddingStudent(false);
                  } else {
                    setAddMode("cortesia");
                    setIsAddingStudent(true);
                  }
                }}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap ${
                  isCurrentSessionSuspended
                    ? "bg-slate-800 text-slate-500 border border-slate-700 cursor-not-allowed opacity-50"
                    : isAddingStudent && addMode === "cortesia"
                    ? "bg-emerald-600 text-white ring-2 ring-emerald-400"
                    : "bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-md shadow-emerald-500/20"
                }`}
              >
                <Gift size={14} />
                <span>Inscribir Gratis (0 €)</span>
              </button>

              <button
                type="button"
                disabled={isCurrentSessionSuspended}
                onClick={() => {
                  if (isAddingStudent && addMode === "bono") {
                    setIsAddingStudent(false);
                  } else {
                    setAddMode("bono");
                    setIsAddingStudent(true);
                  }
                }}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap ${
                  isCurrentSessionSuspended
                    ? "bg-slate-800 text-slate-500 border border-slate-700 cursor-not-allowed opacity-50"
                    : isAddingStudent && addMode === "bono"
                    ? "bg-slate-700 text-white ring-2 ring-[var(--color-primary)]"
                    : "bg-[var(--color-primary)] hover:bg-[var(--color-primary)]/90 text-white shadow-md shadow-[var(--color-primary)]/20"
                }`}
              >
                <UserPlus size={14} />
                <span>Con Bono</span>
              </button>
            </div>
          </div>

          {/* Banner si la sesión está suspendida por Administración */}
          {isCurrentSessionSuspended && (
            <div className="mx-5 mb-3 p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/50 text-rose-200 flex items-start justify-between gap-3 animate-in fade-in">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="text-rose-400 shrink-0 mt-0.5" size={18} />
                <div>
                  <strong className="text-xs sm:text-sm font-bold text-rose-200 block">
                    Sesión Suspendida por Administración ({formattedDate})
                  </strong>
                  <p className="text-[11px] sm:text-xs text-rose-300/90 mt-0.5">
                    Esta sesión está suspendida en la nube{currentSuspensionReason ? ` (${currentSuspensionReason})` : ""} y no admite nuevas reservas hasta reactivarla.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConfirmSuspendModal({ isOpen: true, mode: "reactivate" })}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shrink-0 cursor-pointer transition-all shadow-md"
              >
                Reactivar
              </button>
            </div>
          )}

          {/* Enrollment Drawer: Supports "Gratis / Recuperación (0 €)" (any student, multi-select, 0€) & "Con Bono (-1 clase)" */}
          {isAddingStudent && (
            <div className="mx-5 mb-4 p-4 rounded-2xl bg-[var(--color-bg)] border border-emerald-500/35 space-y-3.5 animate-in slide-in-from-top-2 duration-200 shadow-lg">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--color-border)]">
                <div className="flex flex-col sm:flex-row gap-1.5 p-1 rounded-xl bg-[var(--color-bg-card)] border border-[var(--color-border)] w-full sm:w-auto">
                  <button
                    type="button"
                    onClick={() => setAddMode("cortesia")}
                    className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
                      addMode === "cortesia"
                        ? "bg-emerald-500 text-slate-950 shadow-sm"
                        : "text-[var(--color-text-secondary)] hover:text-[var(--color-text-title)]"
                    }`}
                  >
                    <Gift size={13} className="shrink-0" />
                    <span>Gratis / Recuperación (0 €)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddMode("bono")}
                    className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
                      addMode === "bono"
                        ? "bg-[var(--color-primary)] text-white shadow-sm"
                        : "text-[var(--color-text-secondary)] hover:text-[var(--color-text-title)]"
                    }`}
                  >
                    <UserPlus size={13} className="shrink-0" />
                    <span>Con Bono (-1 clase)</span>
                  </button>
                </div>

                <div className="flex items-center justify-between lg:justify-end gap-2 min-w-0">
                  <span className={`text-[11px] font-bold px-2.5 py-1 rounded-lg border leading-snug ${
                    addMode === "cortesia"
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                      : "bg-cyan-500/15 text-cyan-300 border-cyan-500/30"
                  }`}>
                    {addMode === "cortesia"
                      ? "0,00 € · Sin cobro en Pagos · Válido sin bono previo"
                      : "Descuenta 1 clase del bono activo"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsAddingStudent(false)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/70 cursor-pointer shrink-0"
                    aria-label="Cerrar panel de inscripción"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>

              {addMode === "cortesia" && (
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <label className="text-[11px] font-bold text-[var(--color-text-secondary)] uppercase tracking-wider shrink-0" htmlFor="cortesia-motivo-select">
                    Motivo:
                  </label>
                  <select
                    id="cortesia-motivo-select"
                    value={cortesiaMotivo}
                    onChange={(e) => setCortesiaMotivo(e.target.value)}
                    className="flex-1 bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl px-3 py-1.5 text-xs font-semibold text-[var(--color-text-title)] outline-none focus:border-emerald-400 cursor-pointer"
                  >
                    <option value="Recuperación clase pospuesta (0 €)">Recuperación clase pospuesta (0 €)</option>
                    <option value="Cortesía / Invitación Recepción (0 €)">Cortesía / Invitación Recepción (0 €)</option>
                    <option value="Clase de prueba gratuita (0 €)">Clase de prueba gratuita (0 €)</option>
                  </select>
                </div>
              )}

              <div className="relative">
                <Search className="absolute left-3 top-2.5 text-slate-400" size={15} />
                <input
                  type="text"
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                  placeholder={
                    addMode === "cortesia"
                      ? "Buscar cualquier alumno (nombre, DNI, teléfono o email — aunque nunca haya tenido bono)..."
                      : "Buscar alumno con bono activo por nombre, DNI o teléfono..."
                  }
                  className="w-full bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl pl-9 pr-3 py-2 text-xs text-[var(--color-text-title)] placeholder-slate-400 outline-none focus:border-emerald-400"
                />
              </div>

              {addSearchResults.length > 0 && (
                <div className="border border-[var(--color-border)] rounded-xl divide-y divide-[var(--color-border)] max-h-44 overflow-y-auto bg-[var(--color-bg-card)]">
                  {addSearchResults.map((s) => {
                    const alreadyInSession = bookedStudentIdsSet.has(s.id);
                    const isPickedCortesia = selectedCortesiaStudents.some((x) => x.id === s.id);
                    const isPickedBono = selectedStudentToAdd?.id === s.id;
                    const isPicked = addMode === "cortesia" ? isPickedCortesia : isPickedBono;

                    return (
                      <div
                        key={s.id}
                        onClick={() => {
                          if (alreadyInSession) return;
                          if (addMode === "cortesia") {
                            toggleCortesiaStudentSelection(s);
                          } else {
                            setSelectedStudentToAdd(s);
                          }
                        }}
                        className={`p-2.5 text-xs flex items-center justify-between gap-2 transition-colors ${
                          alreadyInSession
                            ? "opacity-55 cursor-not-allowed bg-slate-900/40"
                            : isPicked
                            ? "bg-emerald-500/15 text-[var(--color-text-title)] border-l-4 border-emerald-400 cursor-pointer"
                            : "hover:bg-slate-800/50 text-[var(--color-text-body)] cursor-pointer"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <strong className="text-[var(--color-text-title)] font-bold">{s.nombre_completo}</strong>
                            <span className="text-slate-400 text-[11px] font-mono">
                              {s.dni ? `DNI: ${s.dni}` : s.telefono || "Sin DNI"}
                            </span>
                          </div>
                          <span className="text-[10.5px] text-slate-400 block">
                            {s.plan_activo || "Sin Plan Activo"}
                          </span>
                        </div>

                        <div className="shrink-0 flex items-center gap-2">
                          {alreadyInSession ? (
                            <span className="px-2 py-0.5 rounded-md bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-[10px] font-bold">
                              Ya inscrito
                            </span>
                          ) : addMode === "cortesia" ? (
                            <span className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                              isPickedCortesia
                                ? "bg-emerald-500 text-slate-950 border-emerald-400"
                                : "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                            }`}>
                              {isPickedCortesia ? "✓ Seleccionado" : "+ Añadir (0 €)"}
                            </span>
                          ) : (
                            <span className="text-[11px] font-mono text-cyan-400 whitespace-nowrap">
                              Saldo: {s.clases_restantes ?? 0} clases
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {addMode === "cortesia" && selectedCortesiaStudents.length > 0 && (
                <div className="pt-2.5 border-t border-[var(--color-border)] space-y-2.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {selectedCortesiaStudents.map((st) => (
                      <span
                        key={st.id}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-bold"
                      >
                        <span>{st.nombre_completo}</span>
                        <button
                          type="button"
                          onClick={() => toggleCortesiaStudentSelection(st)}
                          className="hover:text-white cursor-pointer"
                          aria-label={`Quitar ${st.nombre_completo}`}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <span className="text-xs text-emerald-300 font-semibold">
                      {selectedCortesiaStudents.length} {selectedCortesiaStudents.length === 1 ? "alumno seleccionado" : "alumnos seleccionados"} • Coste: 0,00 € • Quedarán {Math.max(0, plazasLibres - selectedCortesiaStudents.length)} / {totalCapacidad} plazas libres
                    </span>
                    <button
                      type="button"
                      disabled={isSubmittingAdd}
                      onClick={handleAddCortesiaStudentsToSession}
                      className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs shadow-md shadow-emerald-500/20 transition-all cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      {isSubmittingAdd
                        ? "Inscribiendo..."
                        : `Confirmar Inscripción Gratuita (${selectedCortesiaStudents.length}) · 0 €`}
                    </button>
                  </div>
                </div>
              )}

              {addMode === "bono" && selectedStudentToAdd && (
                <div className="pt-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-t border-[var(--color-border)]">
                  <span className="text-xs text-cyan-300 font-semibold">
                    Seleccionado: {selectedStudentToAdd.nombre_completo} ({selectedStudentToAdd.plan_activo || "Bono"} • {selectedStudentToAdd.clases_restantes ?? 0} clases)
                  </span>
                  <button
                    type="button"
                    disabled={isSubmittingAdd}
                    onClick={handleAddStudentToSession}
                    className="px-4 py-2 rounded-xl bg-[var(--color-primary)] hover:brightness-110 text-white font-bold text-xs shadow transition-all cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    {isSubmittingAdd ? "Inscribiendo..." : "Confirmar con Bono (-1 clase)"}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Attendees List */}
          <div className="p-5 pt-1 space-y-2.5">
            {reservas.length === 0 ? (
              <div className="py-10 px-4 flex flex-col items-center justify-center text-center space-y-3 bg-[var(--color-bg)]/40 rounded-xl border border-dashed border-[var(--color-border)]">
                <div className="w-12 h-12 rounded-2xl bg-cyan-500/10 text-cyan-400 flex items-center justify-center border border-cyan-500/20">
                  <Users size={24} />
                </div>
                <div>
                  <h4 className="text-sm sm:text-base font-bold text-[var(--color-text-title)]">0 reservas para este día</h4>
                  <p className="text-xs text-[var(--color-text-secondary)] mt-1 max-w-sm">
                    Todavía no hay alumnos apuntados para la sesión del <strong className="text-[var(--color-text-title)]">{formattedDate}</strong>. Las {totalCapacidad} plazas están disponibles.
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setAddMode("cortesia");
                      setIsAddingStudent(true);
                    }}
                    className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-md"
                  >
                    <Gift size={14} />
                    <span>Inscribir Alumno Gratis (0 €)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddMode("bono");
                      setIsAddingStudent(true);
                    }}
                    className="px-4 py-2 rounded-xl bg-[var(--color-primary)] text-white text-xs font-bold hover:bg-[var(--color-primary)]/90 transition-all flex items-center gap-1.5 cursor-pointer shadow-md"
                  >
                    <UserPlus size={14} />
                    <span>Inscribir con Bono</span>
                  </button>
                </div>
              </div>
            ) : filteredReservas.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                No se encontraron alumnos con el criterio de búsqueda "{searchTerm}".
              </div>
            ) : (
              filteredReservas.map((reserva, idx) => {
                const isAssisted = reserva.asistido || reserva.estado === "Asistida";

                return (
                  <div
                    key={reserva.id}
                    className={`p-3.5 rounded-xl border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      isAssisted 
                        ? "bg-emerald-950/25 border-emerald-500/40 hover:border-emerald-500/60" 
                        : "bg-[var(--color-bg)] border-[var(--color-border)] hover:border-cyan-500/40"
                    }`}
                  >
                    {/* Student Info */}
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 border ${
                        isAssisted 
                          ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" 
                          : "bg-cyan-500/10 text-cyan-300 border-cyan-500/30"
                      }`}>
                        {idx + 1}
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-bold text-[var(--color-text-title)]">
                            {reserva.alumno_nombre}
                          </span>

                          <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border flex items-center gap-1 whitespace-nowrap ${
                            isAssisted 
                              ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" 
                              : "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                          }`}>
                            {isAssisted ? (
                              <>
                                <CheckCircle2 size={11} />
                                Asistencia Validada
                              </>
                            ) : (
                              <>
                                <Clock size={11} />
                                Reserva Confirmada
                              </>
                            )}
                          </span>

                          {reserva.es_cortesia && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 whitespace-nowrap">
                              Recuperación / Cortesía (0 €)
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2 text-[11px] text-slate-400 mt-0.5 flex-wrap">
                          <span className="text-cyan-400 font-semibold flex items-center gap-1">
                            <Calendar size={11} className="text-cyan-400" />
                            Sesión: {reserva.fecha_formateada || formattedDate}
                          </span>
                          {reserva.alumno_plan && (
                            <span>• Plan: <strong className={reserva.es_cortesia ? "text-emerald-300" : "text-amber-300"}>{reserva.alumno_plan}</strong></span>
                          )}
                          {reserva.alumno_telefono && (
                            <span>• Tel: {reserva.alumno_telefono}</span>
                          )}
                          {reserva.alumno_dni && (
                            <span>• DNI: {reserva.alumno_dni}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex items-center gap-2 self-end sm:self-auto shrink-0 pt-1 sm:pt-0">
                      {!isAssisted ? (
                        <button
                          type="button"
                          disabled={isLoading}
                          onClick={() => handleConfirmAsistencia(reserva)}
                          className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs shadow transition-all cursor-pointer flex items-center gap-1.5 active:scale-95 disabled:opacity-50 whitespace-nowrap"
                        >
                          <UserCheck size={14} />
                          <span>✓ Presente</span>
                        </button>
                      ) : (
                        <span className="px-3 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap">
                          <CheckCircle2 size={14} />
                          <span>✓ Presente</span>
                        </span>
                      )}

                      <button
                        type="button"
                        disabled={cancellingId === reserva.id}
                        onClick={() => promptCancelReserva(reserva)}
                        className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 hover:text-red-300 border border-red-500/30 text-xs font-semibold transition-all cursor-pointer flex items-center gap-1 active:scale-95 disabled:opacity-50 whitespace-nowrap"
                      >
                        <X size={13} />
                        <span>Cancelar</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-4 border-t border-[var(--color-border)] bg-[var(--color-bg)]/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>Aforo sincronizado en tiempo real con la app de alumnos</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-semibold transition-colors cursor-pointer self-end sm:self-auto"
          >
            Cerrar Ventana
          </button>
        </div>
      </div>

      {/* Nested Confirm Cancellation Dialog */}
      {confirmCancelModal.isOpen && confirmCancelModal.reserva && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in">
          <div className="w-full max-w-md p-6 rounded-2xl bg-[var(--color-bg-card)] border border-amber-500/40 shadow-2xl space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-400 flex items-center justify-center border border-amber-500/30 shrink-0">
                <AlertTriangle size={20} />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">¿Cancelar Reserva?</h3>
                <p className="text-xs text-slate-400">
                  {confirmCancelModal.reserva.alumno_nombre}
                </p>
              </div>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Estás a punto de cancelar la reserva para la sesión de <strong>"{confirmCancelModal.reserva.nombre_clase}"</strong> del <strong>{formattedDate}</strong>.
              <br /><br />
              {confirmCancelModal.reserva.es_cortesia ? (
                <span>Se liberará 1 plaza en el aforo de esta sesión (reserva gratuita de 0,00 € sin impacto en bonos ni caja).</span>
              ) : (
                <span>Se <strong className="text-emerald-400">reintegrará automáticamente 1 clase</strong> al saldo de bono del alumno y se liberará 1 plaza en el aforo.</span>
              )}
            </p>

            {!isReservaCancelable(confirmCancelModal.reserva).cancelable && (
              <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/30 text-xs text-amber-200 flex items-start gap-2">
                <AlertTriangle size={15} className="text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <strong className="text-amber-300 block">Cancelación administrativa en Recepción</strong>
                  <p className="text-[11px] text-amber-200/90 leading-tight">
                    Faltan menos de 5h para esta sesión; Recepción autoriza la liberación excepcional de la plaza.
                  </p>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setConfirmCancelModal({ isOpen: false, reserva: null })}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer"
              >
                Volver
              </button>
              <button
                type="button"
                onClick={handleExecuteCancelarReserva}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-bold shadow-lg shadow-red-600/30 cursor-pointer"
              >
                {confirmCancelModal.reserva.es_cortesia ? "Sí, Cancelar Plaza Gratuita" : "Sí, Cancelar y Reembolsar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Confirmación Suspensión Manual / Reactivación de Sesión */}
      {confirmSuspendModal.isOpen && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in">
          <div className="w-full max-w-md p-6 rounded-2xl bg-[var(--color-bg-card)] border border-[var(--color-border)] shadow-2xl space-y-4">
            {confirmSuspendModal.mode === "suspend" ? (
              <>
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-500/15 text-rose-400 flex items-center justify-center border border-rose-500/30 shrink-0">
                    <AlertTriangle size={20} />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-white">¿Suspender Sesión Manualmente?</h3>
                    <p className="text-xs text-slate-400">
                      {activeClase.nombre_clase} • {formattedDate}
                    </p>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200 space-y-2">
                  <p className="leading-relaxed">
                    Vas a suspender la sesión de <strong className="text-white">{activeClase.nombre_clase}</strong> prevista para el <strong className="text-white">{formattedDate}</strong> ({activeClase.hora_inicio} - {activeClase.hora_fin}h).
                  </p>
                  <ul className="list-disc list-inside space-y-1 text-rose-200/90 text-[11px]">
                    <li>Se cancelarán <strong className="text-white font-mono">{reservas.length}</strong> reserva(s) confirmada(s).</li>
                    <li>Se reembolsará automáticamente +1 clase a los alumnos con bono de pago.</li>
                    <li>La clase aparecerá como <strong className="text-white">Suspendida por Administración</strong> en la app móvil.</li>
                  </ul>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-300 uppercase tracking-wider mb-1.5">
                    Motivo de la Suspensión (Opcional):
                  </label>
                  <select
                    value={suspendReason}
                    onChange={(e) => setSuspendReason(e.target.value)}
                    className="w-full bg-[var(--color-bg)] border border-[var(--color-border)] rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-rose-400 mb-2"
                  >
                    <option value="Festivo / Vacaciones de Navidad">Festivo / Vacaciones de Navidad</option>
                    <option value="Decisión de Dirección / Imprevisto">Decisión de Dirección / Imprevisto</option>
                    <option value="Baja / Indisposición del Docente">Baja / Indisposición del Docente</option>
                    <option value="Mantenimiento / Obras en Sala">Mantenimiento / Obras en Sala</option>
                    <option value="Fuerza Mayor / Causa Meteorológica">Fuerza Mayor / Causa Meteorológica</option>
                    <option value="Otro motivo administrativo">Otro motivo administrativo</option>
                  </select>
                </div>

                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={isSuspending}
                    onClick={() => setConfirmSuspendModal({ isOpen: false, mode: "suspend" })}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer disabled:opacity-50"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={isSuspending}
                    onClick={handleExecuteSuspenderSesion}
                    className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold shadow-lg shadow-rose-600/30 cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {isSuspending ? (
                      <>
                        <RefreshCw size={13} className="animate-spin" />
                        <span>Suspendiendo...</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle size={13} />
                        <span>Confirmar y Devolver Bonos</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/15 text-emerald-400 flex items-center justify-center border border-emerald-500/30 shrink-0">
                    <CheckCircle2 size={20} />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-white">¿Reactivar Sesión?</h3>
                    <p className="text-xs text-slate-400">
                      {activeClase.nombre_clase} • {formattedDate}
                    </p>
                  </div>
                </div>

                <p className="text-xs text-slate-300 leading-relaxed">
                  Esta acción levantará la suspensión de la sesión del <strong>{formattedDate}</strong>.
                  <br /><br />
                  Los alumnos podrán volver a reservar plazas con normalidad desde su app móvil y en recepción.
                </p>

                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={isSuspending}
                    onClick={() => setConfirmSuspendModal({ isOpen: false, mode: "reactivate" })}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer disabled:opacity-50"
                  >
                    Volver
                  </button>
                  <button
                    type="button"
                    disabled={isSuspending}
                    onClick={handleExecuteReactivarSesion}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg shadow-emerald-600/30 cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {isSuspending ? (
                      <>
                        <RefreshCw size={13} className="animate-spin" />
                        <span>Reactivando...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 size={13} />
                        <span>Sí, Reactivar Sesión</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
