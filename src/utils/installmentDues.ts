// ============================================================================
// PENDIENTE POR CUOTA y REPARTO DE UN PAGO ENTRE VARIAS CUOTAS — funciones puras
// ============================================================================
// Las usa el "Pago avanzado" del formulario de pagos, donde el empleado elige a qué cuotas
// abonar y escribe un monto mayor al de una sola cuota.
//
// El sistema vincula un pago con su cuota por `payments.due_date`. Aquí se respeta esa
// convención: los pagos se agrupan por fecha de vencimiento y se reparten en cascada entre
// las cuotas de esa fecha, en orden de número de cuota.
//
// Los pagos de CARGO (con interés 0) solo alimentan cargos y los pagos de cuota solo cuotas
// regulares: es la misma separación que ya hace `PaymentForm` al recalcular `paid_amount`.

import { addPeriodsToDate, formatDateLocalIso, getFirstDueDateIso, parseIsoDateLocal } from './frequencyUtils';
import { splitChargeAndRegularPayments } from './chargeAwarePayments';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const dateOnly = (v: unknown) => String(v ?? '').split('T')[0];

export interface RawInstallment {
  id: string;
  installment_number: number;
  due_date: string;
  total_amount?: number | null;
  principal_amount?: number | null;
  interest_amount?: number | null;
  paid_amount?: number | null;
  is_paid?: boolean | null;
  /**
   * Día en que se condonó TODA la mora de esta cuota ("Actualizar → Eliminar Mora").
   * Los días de atraso se cuentan desde aquí: al quitar la mora se quitan también los días.
   */
  late_fee_waived_at?: string | null;
}

export interface RawPayment {
  amount?: number | null;
  principal_amount?: number | null;
  interest_amount?: number | null;
  due_date?: string | null;
  /** Día en que se cobró. Ordena el reparto cuando hay varios pagos en una misma fecha. */
  payment_date?: string | null;
  /** Un pago 'failed' no cobró nada. */
  status?: string | null;
  /**
   * Pago anulado por una extensión de plazo: ya no se aplica a ninguna cuota.
   *
   * Al anularlo se le pone `due_date` en NULL, así que este campo es redundante para el
   * reparto; se comprueba igualmente para que la intención quede explícita y por si alguna
   * consulta trae la fecha original.
   */
  superseded_at?: string | null;
}

export interface DueRow {
  id: string;
  installmentNumber: number;
  dueDate: string;
  isCharge: boolean;
  total: number;
  paid: number;
  pending: number;
  isPaid: boolean;
  /** Parte de capital de la cuota completa (para repartir un abono parcial) */
  principal: number;
  interest: number;
  /**
   * Período de un préstamo INDEFINIDO que no existe como fila en `installments`.
   *
   * Un indefinido guarda UNA SOLA cuota (`installment_number = 1`); los demás períodos se
   * generan al vuelo porque un préstamo sin vencimiento no tiene un número de cuotas que
   * escribir. Quien cobre contra una de estas filas debe registrar el pago normalmente —el
   * sistema empareja pago y período por `due_date`— pero NO intentar actualizar `installments`:
   * no hay fila que actualizar.
   */
  isVirtual?: boolean;
  /**
   * Desde cuándo cuentan los días de atraso: la fecha de vencimiento, o el día en que se
   * condonó la mora si es posterior. `dueDate` sigue siendo el vencimiento real: la cuota no
   * deja de estar vencida, lo que se perdona son los días.
   */
  overdueSince?: string;
}

/**
 * Datos para generar los períodos de un préstamo INDEFINIDO que no tienen fila en la base.
 * Es la misma rejilla que usan el cálculo de mora y el desglose de balance.
 */
export interface IndefiniteSchedule {
  /** `loans.start_date` ('YYYY-MM-DD'). */
  startDate: string;
  /** `loans.payment_frequency`. */
  frequency: string;
  /** Hoy en Santo Domingo ('YYYY-MM-DD'). */
  todayIso: string;
  /**
   * Interés de un período. Si no se pasa, se toma de la última cuota regular guardada, que es
   * lo que hace el cálculo de mora.
   */
  periodInterest?: number;
  /**
   * Interés de CADA período según su fecha (`buildIndefiniteInterestResolver`). Tras un abono a
   * capital la cuota cambia, y la fila guardada conserva el interés de antes: sin esto todos los
   * períodos salían con la cuota vieja.
   */
  interestForDue?: (dueIso: string) => number;
}

/** La fecha ISO más tardía de las dos (ignora las vacías). */
const laterIso = (a: string, b?: string | null): string => {
  const other = dateOnly(b);
  return other && other > a ? other : a;
};

/** ¿La fila es un CARGO? (sin interés y principal = total) — misma regla que el resto del sistema. */
const rowIsCharge = (i: RawInstallment) =>
  Math.abs(Number(i.interest_amount || 0)) < 0.01 &&
  Number(i.principal_amount || 0) > 0.01 &&
  Math.abs(Number(i.principal_amount || 0) - Number(i.total_amount || 0)) < 0.01;

/**
 * Calcula cuánto queda pendiente en cada cuota/cargo.
 *
 * Prioridad de la señal de "pagado", de más fiable a menos:
 *   1. `is_paid = true`  → pendiente 0.
 *   2. `paid_amount` > 0 → lo que diga la columna (la mantiene el flujo de cargos).
 *   3. Los pagos con esa `due_date`, repartidos en cascada.
 */
export const computeInstallmentDues = (
  installments: RawInstallment[],
  payments: RawPayment[],
  indefinite?: IndefiniteSchedule | null,
): DueRow[] => {
  const rows: DueRow[] = (installments || []).map(i => {
    const total = round2(Number(i.total_amount || 0));
    const isCharge = rowIsCharge(i);
    const dueDate = dateOnly(i.due_date);
    return {
      id: i.id,
      installmentNumber: Number(i.installment_number) || 0,
      dueDate,
      isCharge,
      total,
      paid: 0,
      pending: total,
      isPaid: !!i.is_paid,
      principal: round2(Number(i.principal_amount || 0)),
      interest: round2(Number(i.interest_amount || 0)),
      overdueSince: laterIso(dueDate, i.late_fee_waived_at),
    };
  });

  // --------------------------------------------------------------------------
  // QUÉ DINERO ES DE CARGO Y QUÉ DINERO ES DE CUOTA (2026-11-30)
  // --------------------------------------------------------------------------
  // FALLO REPORTADO: "algunas veces se realiza un pago y sigue diciendo que falta un monto aun
  // cuando el pago fue para completar".
  //
  // Un pago se daba por de CARGO solo de mirar su desglose: capital y nada de interés. Pero el
  // pago que COMPLETA una cuota parcial casi nunca lleva interés —el parcial anterior ya lo
  // cubrió—, así que caía en el montón de los cargos. Y si ese día no hay ningún cargo, ese
  // montón no lo lee nadie: el dinero no se aplicaba a ninguna fila y la cuota seguía diciendo
  // que faltaba justo lo que se acababa de pagar.
  //
  // El reparto lo hace ahora el util compartido: de cada fecha, los CARGOS cobran primero —hasta
  // lo que valen, nunca más— y todo lo demás es dinero de cuotas. Es la misma regla que ya usaba
  // el estado de cuenta, y de paso deja fuera los pagos fallidos.
  const chargeTotalByDue = new Map<string, number>();
  for (const r of rows) {
    if (!r.isCharge || !r.dueDate) continue;
    chargeTotalByDue.set(r.dueDate, round2((chargeTotalByDue.get(r.dueDate) || 0) + r.total));
  }
  const reparto = splitChargeAndRegularPayments(payments || [], chargeTotalByDue);

  /** Dinero de CUOTAS cobrado con cada fecha de vencimiento (sin lo que se llevaron los cargos). */
  const regularPaidByDue = new Map<string, number>();
  for (const entry of reparto.regular) {
    regularPaidByDue.set(entry.dueDate, round2((regularPaidByDue.get(entry.dueDate) || 0) + entry.amount));
  }

  // --------------------------------------------------------------------------
  // INDEFINIDOS: los períodos que no tienen fila (2026-09-08)
  // --------------------------------------------------------------------------
  // FALLO REPORTADO: "los préstamos indefinidos que tienen varias cuotas pendientes, en pago
  // avanzado solo sale la primera, no las demás; igual pasa aun cuando está pagada".
  //
  // CAUSA: un indefinido guarda UNA SOLA fila en `installments` —los demás períodos se generan
  // al vuelo, porque un préstamo sin vencimiento no tiene un número de cuotas que escribir—, y
  // este cálculo solo miraba las filas de la base. Con la única fila pagada, el panel llegaba a
  // decir que no queda nada pendiente en un préstamo que lleva meses devengando interés.
  //
  // Se completa la rejilla con los mismos períodos que usan el cálculo de mora y el desglose de
  // balance: desde la primera cuota hasta HOY. Y si TODO lo vencido está pagado, se sigue hasta
  // dar con el primer período sin pagar, porque un préstamo indefinido nunca se queda sin
  // próxima cuota que cobrar (2026-09-08: "ahora no generan la siguiente cuota"). Nunca se
  // adelanta un período futuro mientras quede algo pendiente: lo que viene no compite con lo
  // vencido, que es lo que hay que cobrar primero.
  if (indefinite?.startDate && indefinite?.todayIso) {
    const first = parseIsoDateLocal(getFirstDueDateIso(dateOnly(indefinite.startDate), indefinite.frequency));
    const nonCharges = rows.filter(r => !r.isCharge);
    const lastNonCharge = nonCharges[nonCharges.length - 1];
    // Mismo orden de preferencia que el cálculo de mora: la última cuota regular guardada manda,
    // y `periodInterest` (la cuota del préstamo) solo entra si no hay ninguna.
    const base = round2(
      Number(lastNonCharge?.interest || lastNonCharge?.total || 0) > 0.005
        ? Number(lastNonCharge?.interest || lastNonCharge?.total || 0)
        : Number(indefinite.periodInterest ?? 0)
    );
    /** Interés del período que vence en `iso`: la cuota vigente EN ESA FECHA, no la de la fila guardada. */
    const baseFor = (iso: string): number =>
      indefinite.interestForDue ? round2(indefinite.interestForDue(iso)) : base;

    // La cuota de una fila GUARDADA también sale de la agenda cuando hay abonos a capital.
    //
    // FALLO REPORTADO (2026-09-15): tras un abono, el pago avanzado seguía pidiendo la cuota vieja
    // en un período que ya tenía fila en `installments` (el abono solo reescribe las filas
    // pendientes posteriores al período en curso, y cualquier fallo al hacerlo dejaba el monto
    // viejo). La cuota de un período la decide su FECHA, no lo que quedó grabado en la fila.
    // Las cuotas ya PAGADAS conservan su importe: se cobraron con el capital de entonces.
    if (indefinite.interestForDue) {
      for (const r of nonCharges) {
        if (r.isPaid) continue;
        const cuota = baseFor(r.dueDate);
        if (cuota > 0.005 && Math.abs(cuota - r.total) > 0.005) {
          r.total = cuota;
          r.interest = cuota;
          r.principal = 0;
          r.pending = cuota;
        }
      }
    }

    // En un indefinido la condonación es del PRÉSTAMO: se anota en la única fila guardada, pero
    // perdona los días de todos los períodos que ya estaban vencidos ese día.
    const waivedAt = (installments || [])
      .filter(i => !rowIsCharge(i))
      .reduce((acc, i) => laterIso(acc, i.late_fee_waived_at), '');
    if (waivedAt) {
      for (const r of nonCharges) r.overdueSince = laterIso(r.dueDate, waivedAt);
    }

    if (first && (base > 0.005 || indefinite.interestForDue)) {
      // Cuánto se ha abonado a cada período. Los pagos de CARGO (sin interés) no cuentan: un
      // cargo es otra obligación y vence el día que se creó, no en una fecha de la rejilla.
      const periodoCubierto = (iso: string) => (regularPaidByDue.get(iso) || 0) + 0.005 >= baseFor(iso);

      const covered = new Set(nonCharges.map(r => r.dueDate));
      let quedaAlgoPendiente = false;

      for (let n = 0; n < 100000; n++) { // tope de seguridad
        const iso = formatDateLocalIso(addPeriodsToDate(first, n, indefinite.frequency));
        const cubierto = periodoCubierto(iso);

        // Más allá de HOY solo se generan los períodos que ya se pagaron por adelantado y, si no
        // quedaba nada pendiente, uno más: el próximo a cobrar.
        if (iso > indefinite.todayIso && !cubierto && quedaAlgoPendiente) break;

        if (!covered.has(iso)) {
          const cuota = baseFor(iso);
          rows.push({
            id: `virtual:${iso}`,
            installmentNumber: n + 1,
            dueDate: iso,
            isCharge: false,
            total: cuota,
            paid: 0,
            pending: cuota,
            isPaid: false,
            principal: 0, // en un indefinido la cuota es interés puro
            interest: cuota,
            isVirtual: true,
            overdueSince: laterIso(iso, waivedAt),
          });
        }
        if (!cubierto) quedaAlgoPendiente = true;
        if (iso > indefinite.todayIso && !cubierto) break; // el próximo a cobrar, y se para
      }
    }
  }

  // Pagos disponibles por (fecha, tipo), ya repartidos arriba.
  const pool = new Map<string, number>();
  for (const [due, amount] of reparto.chargePaidByDue) {
    if (amount > 0.005) pool.set(`${due}|charge`, round2(amount));
  }
  for (const [due, amount] of regularPaidByDue) {
    if (amount > 0.005) pool.set(`${due}|regular`, round2(amount));
  }

  // Reparto en cascada dentro de cada (fecha, tipo), por número de cuota.
  const groups = new Map<string, DueRow[]>();
  for (const r of rows) {
    const key = `${r.dueDate}|${r.isCharge ? 'charge' : 'regular'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }

  const byId = new Map((installments || []).map(i => [i.id, i]));

  /**
   * INDEFINIDOS: dinero de interés que no encontró su período por fecha exacta.
   *
   * Un pago mayor que el interés de su período, o con una fecha que no cae en la rejilla (un
   * cobro adelantado, una fecha ajustada), se quedaba sin aplicar y el período ya cobrado
   * volvía a salir pendiente. Se recoge aquí y se reparte en cascada más abajo, que es lo
   * mismo que hacen el cálculo de mora y el desglose de balance.
   */
  let indefiniteCarry = 0;

  for (const [key, group] of groups) {
    group.sort((a, b) => a.installmentNumber - b.installmentNumber);
    let available = pool.get(key) || 0;

    for (const r of group) {
      if (r.isPaid) { r.paid = r.total; r.pending = 0; available = round2(Math.max(0, available - r.total)); continue; }

      // `paid_amount` solo se consulta en CARGOS: es el único caso en que el sistema lo mantiene
      // al día (`PaymentActions` lo recalcula solo para cargos al borrar un pago). En una cuota
      // regular puede quedar obsoleto, así que ahí el pagado se deriva siempre de `payments`.
      const explicit = r.isCharge ? round2(Number(byId.get(r.id)?.paid_amount || 0)) : 0;
      if (explicit > 0.005) {
        r.paid = Math.min(explicit, r.total);
        r.pending = round2(Math.max(0, r.total - r.paid));
        available = round2(Math.max(0, available - r.paid));
        continue;
      }

      const assign = Math.min(Math.max(available, 0), r.total);
      r.paid = round2(assign);
      r.pending = round2(Math.max(0, r.total - assign));
      r.isPaid = r.pending < 0.01 && r.total > 0;
      available = round2(Math.max(0, available - assign));
    }

    if (indefinite && key.endsWith('|regular') && available > 0.005) {
      indefiniteCarry = round2(indefiniteCarry + available);
    }
  }

  if (indefinite) {
    // Pagos de interés cuya fecha no tiene ninguna fila ni período en la rejilla.
    for (const [key, amount] of pool) {
      if (!key.endsWith('|regular') || groups.has(key)) continue;
      indefiniteCarry = round2(indefiniteCarry + amount);
    }

    if (indefiniteCarry > 0.005) {
      const pendientes = rows
        .filter(r => !r.isCharge && r.pending > 0.005)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.installmentNumber - b.installmentNumber);
      for (const r of pendientes) {
        if (indefiniteCarry <= 0.005) break;
        const assign = round2(Math.min(indefiniteCarry, r.pending));
        r.paid = round2(r.paid + assign);
        r.pending = round2(Math.max(0, r.pending - assign));
        r.isPaid = r.pending < 0.01 && r.total > 0;
        indefiniteCarry = round2(indefiniteCarry - assign);
      }
    }
  }

  return rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.installmentNumber - b.installmentNumber);
};

// ----------------------------------------------------------------------------
// Selección: siempre un tramo CONSECUTIVO desde la cuota más antigua
// ----------------------------------------------------------------------------
// No se puede pagar la 1, la 4 y la 8 saltándose el resto. Una deuda se salda por orden de
// antigüedad: las cuotas viejas son las que generan mora, y dejar huecos deja al préstamo en
// un estado que ni el estado de cuenta ni los informes de morosidad saben describir.
//
// La regla no se comprueba DESPUÉS de elegir, se hace imposible de romper: la selección es un
// solo número —cuántas de las más antiguas entran— en vez de una lista de casillas sueltas.
// Así no hay estado desde el que se pueda expresar un hueco.

/**
 * Cuántas de las cuotas más antiguas hacen falta para cubrir `amount`.
 *
 * Es el caso de "la cuota es 10,000 y el cliente trae 12,000": devuelve 2, y la segunda
 * recibirá los 2,000 como abono parcial. Si el monto supera todo lo pendiente, devuelve
 * todas: no se inventan cuotas que no existen.
 *
 * `rows` debe venir en orden cronológico (`computeInstallmentDues` ya lo hace).
 */
export const countToCoverAmount = (rows: DueRow[], amount: number): number => {
  let need = round2(Number(amount) || 0);
  if (need <= 0.005) return 0;

  let count = 0;
  for (const row of rows) {
    if (need <= 0.005) break;
    count++;
    need = round2(need - row.pending);
  }
  return count;
};

/** Lo que queda pendiente en las `count` cuotas más antiguas. */
export const pendingForCount = (rows: DueRow[], count: number): number =>
  round2(
    rows.slice(0, Math.max(0, count)).reduce((s, r) => s + r.pending, 0)
  );

export interface Allocation {
  row: DueRow;
  /** Cuánto de este pago va a esta cuota */
  applied: number;
  principal: number;
  interest: number;
  /** Queda saldada por completo tras aplicar este pago */
  settles: boolean;
}

export interface AllocationResult {
  allocations: Allocation[];
  /** Total efectivamente repartido */
  applied: number;
  /** Lo que sobra porque el monto supera lo pendiente de las cuotas elegidas */
  leftover: number;
  /** Lo que falta para saldar por completo todas las cuotas elegidas */
  shortfall: number;
}

/**
 * Reparte `amount` entre `rows` en orden cronológico: satura cada cuota antes de pasar a la
 * siguiente. El último abono puede quedar parcial.
 */
export const allocateAmountToInstallments = (rows: DueRow[], amount: number): AllocationResult => {
  const ordered = [...rows].sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.installmentNumber - b.installmentNumber);
  let remaining = round2(Math.max(0, Number(amount) || 0));
  const totalPending = round2(ordered.reduce((s, r) => s + r.pending, 0));
  const allocations: Allocation[] = [];

  for (const row of ordered) {
    if (row.pending <= 0.005) continue;
    const applied = round2(Math.min(remaining, row.pending));
    if (applied <= 0.005) continue;
    remaining = round2(remaining - applied);

    // Se reparte capital/interés en la misma proporción que tiene la cuota, para que el
    // desglose por antigüedad y los informes sigan cuadrando.
    let principal: number;
    let interest: number;
    if (row.isCharge || row.total <= 0) {
      principal = applied;
      interest = 0;
    } else {
      principal = round2(applied * (row.principal / row.total));
      interest = round2(applied - principal);
    }

    allocations.push({ row, applied, principal, interest, settles: applied >= row.pending - 0.005 });
    if (remaining <= 0.005) break;
  }

  const applied = round2(allocations.reduce((s, a) => s + a.applied, 0));
  return {
    allocations,
    applied,
    leftover: round2(Math.max(0, remaining)),
    shortfall: round2(Math.max(0, totalPending - applied)),
  };
};
