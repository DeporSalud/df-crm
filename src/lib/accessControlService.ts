/**
 * Access Control Service for Dance Factory CRM.
 * Evaluates student access eligibility and blocks inactive, unpaid ("cuota impagada"),
 * unassigned plan, or exhausted balance students immediately.
 * Prioritizes active regular class enrollments over old/exhausted bonos.
 * Self-contained (zero relative imports) for direct Node ESM test execution.
 * Compliant with Milestone 2 Requirement R1.1.
 */

export const OPEN_CLASS_CANONICAL_IDS_SET = new Set<string>([
  "71b12578-d254-4354-bb1c-e0ebfd0178aa",
  "1ee1eefb-7f1a-4423-ac6a-04030c5c0282",
  "85165dff-e126-4d32-90d4-2212c2fbb244",
  "1d7df61b-a65e-4f35-82b2-3d34242abb87",
  "6a374f52-f6d8-447c-be48-e8fe3eca8faf",
  "39807014-ee30-4112-99cf-6b361c820834",
  "oc_lunes_1",
  "oc_lunes_2",
  "oc_martes_1",
  "oc_miercoles_1",
  "oc_miercoles_2",
  "oc_jueves_1",
]);

export function isCortesiaAcRow(ac: any): boolean {
  return Boolean(ac?.asignado_en && /\.777\d*(?:Z|[+-])/i.test(String(ac.asignado_en)));
}

export function isOpenClassCuadranteLike(clase?: any): boolean {
  if (!clase || typeof clase !== "object") return false;
  const rawProf = String(clase.raw_profesor ?? clase.profesor ?? "");
  const markerIdx = rawProf.indexOf("||DF_FECHAS:");
  if (markerIdx !== -1) {
    try {
      const parsed = JSON.parse(rawProf.slice(markerIdx + "||DF_FECHAS:".length).trim());
      if (typeof parsed?.oc === "boolean") {
        return parsed.oc;
      }
    } catch {}
  }
  const idClean = String(clase.id || "").trim();
  if (idClean && (OPEN_CLASS_CANONICAL_IDS_SET.has(idClean) || OPEN_CLASS_CANONICAL_IDS_SET.has(idClean.toLowerCase()))) {
    return true;
  }
  const tipoUpper = String(clase.tipo_clase || "").toUpperCase().trim();
  if (tipoUpper.includes("OPEN")) return true;
  const nameUpper = String(clase.nombre_clase || "").toUpperCase();
  return nameUpper.includes("OPEN") || nameUpper.includes("FORMACI") || nameUpper.includes("ROTAT");
}

export function isOpenClassEnrollmentRow(ac: any): boolean {
  if (!ac) return false;
  if (isCortesiaAcRow(ac)) return true;
  if (typeof ac === "object" && ac.clases_cuadrante) {
    return isOpenClassCuadranteLike(ac.clases_cuadrante);
  }
  const classId = String(typeof ac === "string" ? ac : (ac.clase_id || ac.id || "")).trim();
  if (classId && (OPEN_CLASS_CANONICAL_IDS_SET.has(classId) || OPEN_CLASS_CANONICAL_IDS_SET.has(classId.toLowerCase()))) {
    return true;
  }
  if (typeof ac === "object" && (ac.nombre_clase || ac.tipo_clase || ac.profesor)) {
    return isOpenClassCuadranteLike(ac);
  }
  return false;
}

/**
 * Determines whether a student has an active regular-class membership/enrollment.
 * Real regular enrollments in `alumnos_clases` ALWAYS take precedence even if
 * `plan_activo` was overwritten by an Open Class / Bono purchase or has 0 remaining bono classes.
 */
export function hasActiveRegularEnrollment(student: any): boolean {
  if (!student) return false;

  if (
    student.es_alumno_regular === true ||
    student.es_regular === true ||
    student.tiene_clases_regulares === true
  ) {
    return true;
  }

  // 1. Concrete regular classes assigned in alumnos_clases (excluding Open Classes and 0€ courtesy slots)
  if (Array.isArray(student.alumnos_clases) && student.alumnos_clases.length > 0) {
    const hasRegularRow = student.alumnos_clases.some((ac: any) => !isOpenClassEnrollmentRow(ac));
    if (hasRegularRow) return true;
  }

  // 2. Fallback: explicit class IDs array attached to student
  if (Array.isArray(student.alumnos_clases_ids) && student.alumnos_clases_ids.length > 0) {
    const hasRegularId = student.alumnos_clases_ids.some((id: any) => {
      const clean = String(id || "").trim();
      return Boolean(clean) && !OPEN_CLASS_CANONICAL_IDS_SET.has(clean) && !OPEN_CLASS_CANONICAL_IDS_SET.has(clean.toLowerCase());
    });
    if (hasRegularId) return true;
  }

  // 3. Explicit regular/monthly/unlimited plan label
  const planLower = (student.plan_activo || "").toLowerCase().trim();
  if (
    planLower.includes("regular") ||
    planLower.includes("mensual") ||
    planLower.includes("ilimitad") ||
    planLower.includes("cuota")
  ) {
    return true;
  }

  // 4. Fallback: non-open-class entries in student.clases
  if (Array.isArray(student.clases) && student.clases.length > 0) {
    if (student.clases.some((c: any) => !isOpenClassEnrollmentRow(c))) {
      return true;
    }
  }

  return false;
}

/**
 * Computes clean, non-polluted display labels for reception check-in notifications.
 * Guarantees an exhausted (0-class) historical bono NEVER pollutes an active regular student's status.
 */
export function getCheckInPlanSummary(
  student: any,
  resolved?: { isOpenClass?: boolean; isRegular?: boolean } | null,
  reconcileResult?: { deducted?: boolean; newBalance?: number | null } | null
): { saldoInfo: string; displayPlan: string; isRegular: boolean } {
  if (isTeacherProfile(student)) {
    return {
      saldoInfo: "Docente Oficial Dance Factory",
      displayPlan: student?.plan_activo || "Docente Dance Factory",
      isRegular: true,
    };
  }

  const planRaw = String(student?.plan_activo || "").trim();
  const planLower = planRaw.toLowerCase();
  const isRegular =
    hasActiveRegularEnrollment(student) ||
    (!planLower.includes("bono") &&
      !planLower.includes("suelta") &&
      !planLower.includes("promo") &&
      student?.clases_restantes === null);

  if (isRegular) {
    const displayPlan =
      planLower.includes("regular") || planLower.includes("mensual") || planLower.includes("ilimitad")
        ? planRaw
        : "Clases Regulares";
    const balanceNum =
      typeof reconcileResult?.newBalance === "number"
        ? reconcileResult.newBalance
        : typeof student?.clases_restantes === "number"
        ? student.clases_restantes
        : null;

    if (resolved?.isOpenClass) {
      if (reconcileResult?.deducted && balanceNum !== null) {
        return {
          saldoInfo: `Cuota Regular • Open Class (-1 bono, quedan ${balanceNum})`,
          displayPlan,
          isRegular: true,
        };
      }
      if (balanceNum !== null && balanceNum > 0) {
        return {
          saldoInfo: `Cuota Regular • Open Class (Bono: ${balanceNum} clases)`,
          displayPlan,
          isRegular: true,
        };
      }
      return {
        saldoInfo: "Cuota Regular • Open Class",
        displayPlan,
        isRegular: true,
      };
    }

    return {
      saldoInfo: "Cuota Regular Mensual",
      displayPlan,
      isRegular: true,
    };
  }

  const remaining =
    typeof reconcileResult?.newBalance === "number"
      ? reconcileResult.newBalance
      : (student?.clases_restantes ?? 0);

  return {
    saldoInfo: `Bono (${remaining} clases de saldo)`,
    displayPlan: planRaw || "Bono Open Class",
    isRegular: false,
  };
}

export function isTeacherProfile(student?: any, emailOrId?: string, userRole?: string): boolean {
  if (!student && !emailOrId && !userRole) return false;
  const plan = (student?.plan_activo || "").toLowerCase();
  const name = (student?.nombre_completo || student?.name || "").toLowerCase();
  const email = (student?.email || emailOrId || "").toLowerCase();
  const role = (student?.rol || userRole || "").toLowerCase();
  const dni = (student?.dni || "").toUpperCase();
  const nfc = String(student?.nfc_token || "").toUpperCase();
  const dir = String(student?.direccion || "");

  if (dir.includes("DF_TEACHER_META:")) return true;
  if (role === "profesor" || role === "docente" || role === "admin" || role === "administrador") return true;
  if (plan.includes("docente") || plan.includes("profesor") || plan.includes("profesora")) return true;
  if (email.endsWith("@dancefactory.es") && !email.startsWith("alumno")) return true;
  if (dni.startsWith("PROF-") || dni.startsWith("DOC-")) return true;
  if (nfc.startsWith("PROF-")) return true;
  return false;
}

export type AccessDenialReason = 
  | "ALUMNO_NO_ENCONTRADO"
  | "ESTADO_INACTIVO"
  | "CUOTA_IMPAGADA"
  | "SIN_PLAN_ACTIVO"
  | "BONO_AGOTADO";

export interface AccessEvaluationResult {
  granted: boolean;
  reason: "ACCESO_AUTORIZADO" | AccessDenialReason;
  overlayColor: "red" | "green";
  sound: "sawtooth" | "sine";
  message: string;
  motivoDetallado?: string;
}

export interface StudentAccessCandidate {
  id: string;
  nombre_completo: string;
  estado?: string | null;
  plan_activo?: string | null;
  clases_restantes?: number | null;
  cuota_impagada?: boolean | string | number | null;
  estado_pago?: string | null;
  [key: string]: any;
}

/**
 * Detects whether a student has an unpaid monthly fee ("cuota impagada")
 * across DB properties, payment ledger, and reception overrides.
 */
export function isCuotaImpagada(student: any): boolean {
  if (!student) return false;

  // 1. Explicit boolean or truthy property on student object
  if (
    student.cuota_impagada === true || 
    student.cuota_impagada === "true" || 
    student.cuota_impagada === 1 ||
    student.cuota_impagada === "1"
  ) {
    return true;
  }

  // 2. Status flag
  const estadoStr = String(student.estado || "").trim().toLowerCase();
  const estadoPagoStr = String(student.estado_pago || "").trim().toLowerCase();

  if (
    estadoStr === "impagado" || 
    estadoStr === "cuota impagada" ||
    estadoPagoStr === "impagado" ||
    estadoPagoStr === "pendiente"
  ) {
    return true;
  }

  // 3. Persistent localStorage check for reception flags and pending ledger
  if (typeof window !== "undefined") {
    try {
      // Check reception override set
      const rawImpagados = localStorage.getItem("df_cuotas_impagadas");
      if (rawImpagados) {
        const impagados: string[] = JSON.parse(rawImpagados);
        const normName = (student.nombre_completo || "").toLowerCase().trim();
        if (
          impagados.includes(student.id) || 
          (normName && impagados.includes(normName))
        ) {
          return true;
        }
      }

      // Check pending mensualidad in payments ledger (only strictly defaulted 'Impagado', never initial 'Pendiente')
      const rawPagos = localStorage.getItem("df_pagos_transacciones_v1");
      if (rawPagos) {
        const pagos: any[] = JSON.parse(rawPagos);
        const normName = (student.nombre_completo || "").toLowerCase().trim();
        const hasPendingMonthly = pagos.some(p => 
          (p.alumno_id === student.id || (p.alumno_nombre && p.alumno_nombre.toLowerCase().trim() === normName)) &&
          p.estado === "Impagado" &&
          (p.categoria === "mensualidad" || p.categoria === "cuota")
        );
        if (hasPendingMonthly) return true;
      }
    } catch (e) {
      console.warn("[AccessControl] Error evaluando cuota impagada:", e);
    }
  }

  return false;
}

/**
 * Evaluates student access eligibility.
 * Adheres strictly to Requirement R1.1, PROJECT.md contracts, and e2e-tests.
 */
export function evaluateReceptionAccess(
  student: any,
  options?: { resolvedClassId?: string }
): AccessEvaluationResult {
  // 1. Check if student exists
  if (!student) {
    return {
      granted: false,
      reason: "ALUMNO_NO_ENCONTRADO",
      overlayColor: "red",
      sound: "sawtooth",
      message: "⛔ ACCESO DENEGADO: Código no reconocido o alumno inexistente. Pasar por mostrador de recepción",
      motivoDetallado: "Alumno no encontrado"
    };
  }

  // 1.1 Si es profesor/docente, autorizar acceso inmediatamente (Pase Digital de Profesor para torno)
  if (isTeacherProfile(student)) {
    return {
      granted: true,
      reason: "ACCESO_AUTORIZADO",
      overlayColor: "green",
      sound: "sine",
      message: `✓ ACCESO AUTORIZADO (Docente): Bienvenido/a profesor/a ${student.nombre_completo || "Docente"}`,
      motivoDetallado: "Acceso Docente Autorizado (Pase Digital de Profesor)"
    };
  }

  // 2. Check student status (must be strictly 'Activo')
  const estadoTrim = (student.estado || "").trim();
  if (estadoTrim !== "Activo" && estadoTrim.toLowerCase() !== "activo") {
    return {
      granted: false,
      reason: "ESTADO_INACTIVO",
      overlayColor: "red",
      sound: "sawtooth",
      message: `⛔ ACCESO DENEGADO: El alumno ${student.nombre_completo} está ${student.estado || "Inactivo"}. Pasar por mostrador de recepción`,
      motivoDetallado: `Alumno ${student.estado || "Inactivo"}`
    };
  }

  // 3. Check for unpaid fees ("cuota impagada")
  if (isCuotaImpagada(student)) {
    return {
      granted: false,
      reason: "CUOTA_IMPAGADA",
      overlayColor: "red",
      sound: "sawtooth",
      message: `⛔ ACCESO DENEGADO: ${student.nombre_completo} tiene cuota impagada. Pasar por mostrador de recepción`,
      motivoDetallado: "CUOTA MENSUAL IMPAGADA"
    };
  }

  // 4. Normalize and check plan status (active regular enrollment ALWAYS takes precedence over old/exhausted bonos)
  const planLower = (student.plan_activo || "").toLowerCase().trim();
  const isExplicitRegularPlan = Boolean(
    student.es_alumno_regular === true ||
    student.es_regular === true ||
    student.tiene_clases_regulares === true ||
    planLower.includes("regular") ||
    planLower.includes("mensual") ||
    planLower.includes("ilimitad") ||
    planLower.includes("cuota")
  );
  const isExplicitBonoPlan =
    !isExplicitRegularPlan &&
    (planLower.includes("bono") ||
      planLower.includes("suelta") ||
      planLower.includes("pack") ||
      planLower.includes("promo") ||
      planLower.includes("cortes") ||
      planLower.includes("recupera") ||
      planLower.includes("open class"));

  const todayMadridISO = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());

  // Concrete regular classes in alumnos_clases ALWAYS win over an overwritten bono plan_activo or 0-balance bono
  const hasEnrolledClasses = hasActiveRegularEnrollment(student);

  const hasPreBookedToday = Boolean(
    Array.isArray(student.alumnos_clases) &&
    student.alumnos_clases.some(
      (ac: any) =>
        String(ac?.asignado_en || "").slice(0, 10) === todayMadridISO &&
        (!options?.resolvedClassId || ac?.clase_id === options.resolvedClassId)
    )
  );

  const hasCortesiaBookedToday = Boolean(
    Array.isArray(student.alumnos_clases) &&
    student.alumnos_clases.some(
      (ac: any) =>
        isCortesiaAcRow(ac) &&
        String(ac?.asignado_en || "").slice(0, 10) === todayMadridISO &&
        (!options?.resolvedClassId || ac?.clase_id === options.resolvedClassId)
    )
  );

  const sinPlan =
    !hasPreBookedToday &&
    !hasEnrolledClasses && (
      !student.plan_activo ||
      planLower === "" ||
      planLower.includes("sin plan") ||
      planLower.includes("ningun") ||
      planLower.includes("pendiente")
    );

  // 5. Determine if student is on a regular membership (priority #1) or pure bono
  const isRegularOrUnlimited =
    hasEnrolledClasses ||
    isExplicitRegularPlan ||
    (!isExplicitBonoPlan && student.clases_restantes === null);

  const isBono =
    !isRegularOrUnlimited && (
      isExplicitBonoPlan ||
      (student.clases_restantes !== null && student.clases_restantes !== undefined)
    );

  // 6. Check for expired or exhausted bono (ONLY for pure bono students without regular enrollment)
  const expStr = String(student.bono_caducidad || student.fecha_caducidad_bono || "").trim().slice(0, 10);
  const isPromoSeptiembre = planLower.includes("septiembre") || planLower.includes("promo sep");
  const isBonoCaducado = isBono && !hasCortesiaBookedToday && (
    (isPromoSeptiembre && todayMadridISO > "2026-09-30") ||
    (/^\d{4}-\d{2}-\d{2}$/.test(expStr) && expStr < todayMadridISO)
  );

  const parsedRemaining =
    student.clases_restantes === null ||
    student.clases_restantes === undefined ||
    student.clases_restantes === ""
      ? NaN
      : Number(student.clases_restantes);
  const hasExhaustedBalance = !Number.isFinite(parsedRemaining) || parsedRemaining <= 0;

  const bonoAgotado = isBono && (
    isBonoCaducado ||
    (hasExhaustedBalance && !hasPreBookedToday)
  );

  if (sinPlan) {
    return {
      granted: false,
      reason: "SIN_PLAN_ACTIVO",
      overlayColor: "red",
      sound: "sawtooth",
      message: `⛔ ACCESO DENEGADO: ${student.nombre_completo} está SIN PLAN ACTIVO. Pasar por mostrador de recepción`,
      motivoDetallado: "SIN PLAN ACTIVO (No matriculado ni con bono)"
    };
  }

  if (bonoAgotado) {
    return {
      granted: false,
      reason: "BONO_AGOTADO",
      overlayColor: "red",
      sound: "sawtooth",
      message: isBonoCaducado
        ? `⛔ ACCESO DENEGADO: ${student.nombre_completo} tiene el BONO CADUCADO (${expStr || "vencido"}). Pasar por mostrador de recepción`
        : `⛔ ACCESO DENEGADO: ${student.nombre_completo} está con BONO AGOTADO (0 clases restantes). Pasar por mostrador de recepción`,
      motivoDetallado: isBonoCaducado
        ? `BONO CADUCADO (${student.plan_activo || "Bono"})`
        : `BONO AGOTADO (0 clases restantes en ${student.plan_activo || "Bono"})`
    };
  }

  // 7. Access authorized
  return {
    granted: true,
    reason: "ACCESO_AUTORIZADO",
    overlayColor: "green",
    sound: "sine",
    message: `✓ ACCESO AUTORIZADO: Bienvenido/a ${student.nombre_completo}`
  };
}

/**
 * Dispatches access denial events across local CustomEvent and BroadcastChannel.
 */
export function dispatchAccessDenied(detail: {
  student?: any;
  reason: string;
  message: string;
  rawCode?: string;
}): void {
  if (typeof window === "undefined") return;

  try {
    window.dispatchEvent(new CustomEvent("df_checkin_denied", { detail }));
  } catch (e) {
    console.warn("[AccessControl] Error disparando df_checkin_denied:", e);
  }

  try {
    const channel = new BroadcastChannel("dance_factory_sync");
    channel.postMessage({
      type: "df_checkin_denied",
      ...detail,
      timestamp: Date.now()
    });
    channel.close();
  } catch (e) {
    // BroadcastChannel might not be supported in older test environments
  }
}
