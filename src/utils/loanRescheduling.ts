// ============================================================================
// REPROGRAMACIÓN DE CUOTAS (extensión de plazo) — función pura
// ============================================================================
// Fuente ÚNICA del cálculo: la vista previa de "Extensión de Plazo" y lo que
// realmente se guarda llaman a esta misma función, así que no pueden diferir.
//
// Corrige tres defectos del cálculo anterior:
//
//  1. IGNORABA LA FRECUENCIA. Usaba `(monto × tasa × plazo) / 100`, tratando el plazo como
//     si siempre fueran meses. En un préstamo QUINCENAL de RD$10,000 al 15 % mensual con 8
//     cuotas eso daba RD$12,000 de interés en vez de RD$6,000, y una cuota de RD$2,750 donde
//     correspondía RD$2,000.
//
//  2. NO RECALCULABA LAS CUOTAS EXISTENTES. Solo insertaba las nuevas, con un importe
//     distinto al del resto. El capital terminaba sobre-repartido: 6 × 1,666.67 + 2 × 2,000
//     = RD$14,000 repartidos en un préstamo de RD$10,000.
//
//  3. MEZCLABA DOS BASES DE CONTEO. La cuota se calculaba sobre `term_months + adicionales`
//     (incluye cuotas ya pagadas) mientras la vista previa mostraba "cuotas pendientes +
//     adicionales". Con cuotas pagadas, el número mostrado y el aplicado no coincidían.
//
//  4. CREÍA EN LA MARCA `is_paid` (2026-12-02). Esa marca se queda atrás —un pago avanzado, un
//     cobro que salda varias cuotas, un recálculo— y las tablas de amortización hace tiempo que
//     no le hacen caso: miran el dinero. Aquí una cuota cobrada salía como pendiente, su capital
//     se volvía a repartir y al guardar se BORRABAN sus pagos. Ahora "pagada" es lo que diga
//     `computeInstallmentDues`: la marca de la base O el dinero que ya la cubre.
//
// Ahora se re-amortiza el CAPITAL PENDIENTE sobre las cuotas pendientes + las adicionales,
// respetando el tipo de amortización, y las cuotas pagadas no se tocan (son historia).

import {
  addPeriodsToDate, formatDateLocalIso, getFrequencyRateFactor, parseIsoDateLocal,
} from './frequencyUtils';
import { computeInstallmentDues, type RawPayment } from './installmentDues';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
const dateOnly = (v: unknown) => String(v ?? '').split('T')[0];

export interface InstallmentInput {
  id?: string;
  installment_number: number;
  due_date: string;
  principal_amount?: number | null;
  interest_amount?: number | null;
  total_amount?: number | null;
  amount?: number | null;
  is_paid?: boolean | null;
}

export interface ScheduleRow {
  /** Presente solo en cuotas que ya existen en la BD (hay que ACTUALIZARLAS) */
  id?: string;
  /** El número de la BASE. Los cargos gastan números de esta misma secuencia. */
  installmentNumber: number;
  /**
   * El número que se ENSEÑA: la posición entre las CUOTAS, sin contar los cargos.
   *
   * FALLO REPORTADO (2026-12-08): "los cargos cuentan como número de cuotas, así que en extensión
   * de plazo cuando sale el número de cuotas está contando los cargos". Con dos cargos en un
   * préstamo de 6 cuotas, las cuotas nuevas se numeran 9 y 10 en la base (7 y 8 son los cargos) y
   * la tabla enseñaba "…5, 6, 9, 10". El número de la base no se toca —es la llave de las cuotas
   * y del historial—: lo que se enseña es este.
   */
  cuotaNumber: number;
  dueDate: string;
  principal: number;
  interest: number;
  total: number;
  isNew: boolean;
  /** Lo que el cliente ya abonó a esta cuota (0 en las nuevas) */
  alreadyPaid: number;
  /** Lo que quedará por cobrar tras la extensión: `total - alreadyPaid` */
  pendingAfter: number;
  /**
   * La cuota quedó fijada en lo ya abonado porque el reparto la habría dejado por debajo.
   * Sin esto, extender mucho un préstamo con un abono grande borraba dinero del cliente.
   */
  cappedByPayment: boolean;
}

export interface ExtendedSchedule {
  /** Cuotas pendientes tras la extensión: las existentes recalculadas + las nuevas */
  rows: ScheduleRow[];
  updatedRows: ScheduleRow[];
  newRows: ScheduleRow[];
  paidCount: number;
  pendingCountBefore: number;
  pendingCountAfter: number;
  additionalCount: number;
  outstandingCapital: number;
  periodRate: number;
  /** Cuota resultante. Con cuota uniforme (simple/francés) es el importe de todas. */
  representativePayment: number;
  /** true si todas las cuotas pendientes quedan del mismo importe */
  uniformPayment: boolean;
  /** Suma de las cuotas pendientes tras la extensión (importe de contrato, sin descontar abonos) */
  totalPendingAmount: number;
  /** Interés que suman las cuotas pendientes */
  totalPendingInterest: number;
  /** Lo que el cliente ya tiene abonado sobre esas cuotas */
  totalAlreadyPaid: number;
  /** Lo que realmente queda por cobrar: `totalPendingAmount - totalAlreadyPaid` */
  totalToCollect: number;
  /** Cuántas cuotas quedaron fijadas en lo ya abonado (ver `cappedByPayment`) */
  cappedCount: number;
  /**
   * Fechas de vencimiento cuyos pagos hay que ELIMINAR al aplicar la extensión.
   *
   * Solo con `ignorePriorPartialPayments`, y solo de cuotas PENDIENTES: las cuotas ya saldadas
   * y sus pagos no se tocan nunca.
   *
   * No basta con ignorarlos en este cálculo. Los pagos viven en `payments` atados a su fecha de
   * vencimiento, así que la tabla de amortización, el estado de cuenta, el pago avanzado, la
   * ruta de cobro y el balance que recalcula Postgres los seguirían contando: el balance diría
   * una cifra y la cuota aparecería como "Parcial · Falta …". Para que el préstamo quede
   * realmente como uno nuevo, esos pagos tienen que desaparecer.
   */
  discardedPaymentDueDates: string[];
  /** `loans.total_amount` resultante (capital + interés, sin cargos) */
  newTotalAmount: number;
  /**
   * `loans.remaining_balance` resultante.
   *
   * Se calcula con la MISMA fórmula que `calculate_loan_remaining_balance` en la base
   * (`total_amount + cargos − pagos`), para que la vista previa, lo que se guarda y lo que
   * recalcula Postgres digan siempre lo mismo.
   */
  newRemainingBalance: number;
  /** `loans.term_months` resultante (pagadas + pendientes) */
  newTermPeriods: number;
  newEndDate: string;
  /** Explicación legible de cómo se repartieron las cuotas */
  description: string;
}

/**
 * ¿Esta extensión de plazo no cambia nada? Con cero cuotas adicionales, no.
 *
 * PEDIDO (2026-12-02): "cambia que el botón guardar esté activo sin haber hecho ningún cambio,
 * esto está permitiendo que el usuario pueda guardar extensiones con 0 plazos". Guardar una
 * extensión de cero cuotas no alarga el préstamo, pero sí rehace el reparto, reescribe el plazo
 * y la fecha fin y descarta los abonos de las cuotas pendientes.
 *
 * El botón y el guardado preguntan los dos por aquí, así que no pueden discrepar. Acepta el
 * texto del formulario: el campo guarda lo que se escriba.
 */
export const isNoOpExtension = (additionalCount: unknown): boolean =>
  Math.floor(Number(additionalCount) || 0) < 1;

/** ¿La fila es un CARGO? (sin interés y principal = total) */
export const isChargeInstallment = (inst: InstallmentInput): boolean => {
  const interest = Math.abs(Number(inst.interest_amount || 0));
  const principal = Number(inst.principal_amount || 0);
  // Una fila que no trae su monto vale lo que suma su desglose, igual que en "Ver cuotas"
  // (`loanPaidTotals.installmentTotal`). Con `?? 0` un cargo guardado sin `total_amount` ni
  // `amount` no se reconocía aquí y se repartía como si fuera una cuota más (2026-12-08).
  const guardado = Number(inst.total_amount ?? inst.amount);
  const total = Number.isFinite(guardado) && Math.abs(guardado) > 0.005
    ? guardado
    : principal + Number(inst.interest_amount || 0);
  return interest < 0.01 && principal > 0.01 && Math.abs(principal - total) < 0.01;
};

export interface RescheduleInput {
  /** Capital original del préstamo */
  amount: number;
  /** Tasa MENSUAL en porcentaje (como se guarda en `loans.interest_rate`) */
  interestRate: number;
  frequency: string;
  amortizationType: string;
  /** Todas las cuotas del préstamo (cargos incluidos: se filtran aquí) */
  installments: InstallmentInput[];
  /**
   * Pagos del préstamo. Sin ellos no se puede saber qué cuotas están ABONADAS A MEDIAS, y
   * el reparto las trata como intactas: el abono del cliente no se ve por ningún lado y, si
   * la extensión deja la cuota por debajo de lo abonado, ese dinero desaparece.
   */
  payments?: RawPayment[];
  /**
   * REGLA DE NEGOCIO (decidida por la empresa, 2026-09-01): la extensión de plazo es un
   * RECÁLCULO NUEVO y no arrastra los abonos hechos a cuotas que no estaban terminadas de
   * pagar. Con esto activado:
   *   · las cuotas nuevas deben su importe ÍNTEGRO, sin descontar lo ya abonado;
   *   · el balance resultante NO resta esos pagos.
   *
   * CONSECUENCIA, que la empresa aceptó de forma explícita: el cliente vuelve a deber lo que
   * ya había abonado a esas cuotas. El importe se sigue calculando y devolviendo en
   * `alreadyPaid` para poder AVISARLO en pantalla antes de guardar.
   *
   * Los abonos DIRECTOS a capital (`capitalPayments`) no entran en esta regla: reducen el
   * principal por definición y se siguen restando.
   */
  ignorePriorPartialPayments?: boolean;
  /** Cuántas cuotas se agregan */
  additionalCount: number;
  /**
   * Abonos DIRECTOS a capital (tabla `capital_payments`).
   *
   * Estos sí se restan del capital a repartir, al revés que un abono parcial a una cuota:
   * no están acreditados contra ninguna fecha de vencimiento, así que si no se restaran
   * el cliente volvería a deber un capital que ya pagó.
   */
  capitalPayments?: number;
  /** Respaldo para la primera fecha si no hubiera ninguna cuota */
  fallbackDueDate?: string | null;
}

interface DistributedRow { principal: number; interest: number; total: number }

/**
 * Reparte `capital` entre `count` cuotas según el tipo de amortización.
 * `originalAmount` es la base del interés en la modalidad simple (interés plano).
 */
const distribute = (
  type: string, capital: number, originalAmount: number, periodRate: number, count: number,
): { rows: DistributedRow[]; uniform: boolean } => {
  const rows: DistributedRow[] = [];
  let balance = capital;

  if (count <= 0) return { rows, uniform: true };

  if (type === 'american') {
    // Solo interés; el capital completo va en la última cuota.
    const interest = round2(capital * periodRate);
    for (let i = 0; i < count; i++) {
      const principal = i === count - 1 ? capital : 0;
      rows.push({ principal, interest, total: round2(principal + interest) });
    }
    return { rows, uniform: count === 1 };
  }

  if (type === 'french' && periodRate > 0) {
    // Cuota fija; el interés se calcula sobre el saldo insoluto.
    const fixed = round2(capital * (periodRate * Math.pow(1 + periodRate, count)) / (Math.pow(1 + periodRate, count) - 1));
    for (let i = 0; i < count; i++) {
      const interest = round2(balance * periodRate);
      const principal = i === count - 1 ? round2(balance) : round2(fixed - interest);
      balance = round2(balance - principal);
      rows.push({ principal, interest, total: round2(principal + interest) });
    }
    return { rows, uniform: true };
  }

  if (type === 'german') {
    // Capital fijo, interés sobre saldo decreciente ⇒ cuota decreciente.
    const principalPer = round2(capital / count);
    for (let i = 0; i < count; i++) {
      const interest = round2(balance * periodRate);
      const principal = i === count - 1 ? round2(balance) : principalPer;
      balance = round2(balance - principal);
      rows.push({ principal, interest, total: round2(principal + interest) });
    }
    return { rows, uniform: false };
  }

  // SIMPLE (por defecto): capital en partes iguales e interés fijo por período sobre el
  // monto ORIGINAL, que es la convención con la que se generan las cuotas al crear el
  // préstamo (`generateOriginalInstallments`).
  const interest = round2(originalAmount * periodRate);
  const principalPer = round2(capital / count);
  for (let i = 0; i < count; i++) {
    const principal = i === count - 1 ? round2(balance) : principalPer;
    balance = round2(balance - principal);
    rows.push({ principal, interest, total: round2(principal + interest) });
  }
  return { rows, uniform: true };
};

const TYPE_LABEL: Record<string, string> = {
  simple: 'interés simple', french: 'amortización francesa', german: 'amortización alemana',
  american: 'línea de crédito (solo interés)',
};

/**
 * Re-amortiza el capital pendiente sobre (cuotas pendientes + adicionales).
 * Las cuotas ya pagadas no se modifican.
 */
export const computeExtendedSchedule = (input: RescheduleInput): ExtendedSchedule => {
  const type = String(input.amortizationType || 'simple').toLowerCase();
  const additionalCount = Math.max(0, Math.floor(Number(input.additionalCount) || 0));
  const periodRate = (Number(input.interestRate) || 0) / 100 * getFrequencyRateFactor(input.frequency);

  // Un CARGO se reconoce por "sin interés y principal = total": es la única señal que existe
  // (la tabla `installments` no tiene una columna que los distinga). En un préstamo al 0 % esa
  // señal es ciega — TODAS las cuotas la cumplen — así que ahí se desactiva: confundir un cargo
  // con una cuota reparte de más, pero confundir todas las cuotas con cargos dejaría el préstamo
  // sin cuotas que reprogramar, que es un error mucho peor.
  const ignorePriorPayments = input.ignorePriorPartialPayments === true;
  const canDetectCharges = periodRate > 0;
  const regular = (input.installments || []).filter(i => !(canDetectCharges && isChargeInstallment(i)));

  // ----- QUÉ CUOTAS ESTÁN PAGADAS: LO DICE EL DINERO -----
  //
  // FALLO REPORTADO (2026-12-02): "arregla también lo de extender plazos porque está dando unas
  // informaciones erróneas". En un préstamo de RD$45,000 con 4 cuotas cobradas y balance de
  // RD$16,350, la vista previa decía: "Cuotas Pagadas (no se tocan): 1", "Cuotas Pendientes: 5",
  // "Capital a Repartir: RD$37,500", "Nuevo Balance: RD$40,875" y "Abonos que se eliminan:
  // −RD$24,525" —¡con CERO cuotas adicionales!—, cuando no agregar ninguna cuota no debería
  // cambiar absolutamente nada.
  //
  // CAUSA: aquí "pagada" era la marca `is_paid` de la base, y esa marca se queda atrás (un pago
  // avanzado, un cobro que salda varias cuotas, un recálculo). Las tablas de amortización hace
  // tiempo que no le hacen caso: miran el DINERO. Así que el formulario de extensión veía un
  // préstamo que no existe —casi todo pendiente— y proponía volver a cobrar lo ya cobrado.
  //
  // `computeInstallmentDues` es la misma función que usan "Ver cuotas", el pago avanzado y la
  // ruta de cobro: una cuota está pagada si la base la marcó O si el dinero ya la cubrió.
  const keyOf = (i: InstallmentInput) => i.id ?? `${i.installment_number}`;
  const dues = computeInstallmentDues(
    (input.installments || []).map(i => ({
      id: keyOf(i),
      installment_number: i.installment_number,
      due_date: i.due_date,
      total_amount: i.total_amount ?? i.amount ?? 0,
      principal_amount: i.principal_amount ?? 0,
      interest_amount: i.interest_amount ?? 0,
      is_paid: i.is_paid ?? false,
    })),
    input.payments || [],
  );
  const dueByKey = new Map(dues.map(d => [d.id, d]));
  const estaPagada = (i: InstallmentInput): boolean => !!i.is_paid || !!dueByKey.get(keyOf(i))?.isPaid;

  const paid = regular.filter(estaPagada);
  const pending = regular
    .filter(i => !estaPagada(i))
    .sort((a, b) => dateOnly(a.due_date).localeCompare(dateOnly(b.due_date)) || a.installment_number - b.installment_number);

  // Capital ya asignado a cuotas pagadas + abonos directos a capital
  const capitalPaid = round2(
    paid.reduce((s, i) => s + (Number(i.principal_amount) || 0), 0) + (Number(input.capitalPayments) || 0)
  );
  const outstandingCapital = round2(Math.max(0, (Number(input.amount) || 0) - capitalPaid));

  const pendingCountAfter = pending.length + additionalCount;

  /** Lo abonado a la cuota que ocupa la posición `slot`. Las nuevas siempre 0. */
  const alreadyPaidAt = (slot: number): number => {
    if (slot >= pending.length) return 0;
    return round2(dueByKey.get(keyOf(pending[slot]))?.paid ?? 0);
  };

  // ----- Fechas -----
  // Las cuotas pendientes conservan su fecha; las nuevas se encadenan tras la última.
  const lastKnownDue = dateOnly(
    pending.length ? pending[pending.length - 1].due_date
      : regular.length ? regular[regular.length - 1].due_date
      : input.fallbackDueDate || ''
  );
  const anchor = parseIsoDateLocal(lastKnownDue);
  const dates: string[] = pending.map(p => dateOnly(p.due_date));
  for (let k = 1; k <= additionalCount; k++) {
    dates.push(anchor ? formatDateLocalIso(addPeriodsToDate(anchor, k, input.frequency)) : lastKnownDue);
  }

  // ----- Reparto, respetando lo ya abonado en cada cuota -----
  //
  // Una cuota ABONADA A MEDIAS no puede terminar valiendo menos de lo que el cliente ya le
  // pagó: eso le borraría dinero. Cuando el reparto la dejaría por debajo, se FIJA en lo
  // abonado (queda saldada) y el capital que absorbe de más se descuenta del que queda por
  // repartir entre las demás. Se repite hasta que ninguna incumpla el suelo — cada vuelta
  // fija al menos una, así que termina.
  const rows: ScheduleRow[] = [];
  let uniform = true;

  if (pendingCountAfter > 0) {
    const pinned = new Array<DistributedRow | null>(pendingCountAfter).fill(null);
    let hasPinned = false;

    for (let round = 0; round <= pendingCountAfter; round++) {
      const freeIdx: number[] = [];
      let pinnedPrincipal = 0;
      for (let i = 0; i < pendingCountAfter; i++) {
        if (pinned[i]) pinnedPrincipal += pinned[i]!.principal;
        else freeIdx.push(i);
      }

      const capitalForFree = round2(Math.max(0, outstandingCapital - round2(pinnedPrincipal)));
      const dist = distribute(type, capitalForFree, Number(input.amount) || 0, periodRate, freeIdx.length);
      uniform = dist.uniform;

      // ¿Alguna libre queda por debajo de lo ya abonado?
      // Con `ignorePriorPartialPayments` no se comprueba: los abonos no cuentan, así que no
      // hay suelo que respetar.
      let newlyPinned = false;
      for (let k = 0; k < freeIdx.length && !ignorePriorPayments; k++) {
        const slot = freeIdx[k];
        const already = alreadyPaidAt(slot);
        const candidate = dist.rows[k];
        if (already > candidate.total + 0.005) {
          // El interés no puede pasar de lo abonado; el resto es capital.
          const interest = Math.min(candidate.interest, already);
          pinned[slot] = {
            interest: round2(interest),
            principal: round2(already - interest),
            total: round2(already),
          };
          newlyPinned = true;
          hasPinned = true;
        }
      }

      if (!newlyPinned) {
        // Reparto estable: se vuelca al resultado.
        // Con alguna cuota fijada las demás no valen lo mismo que ella, así que el resultado
        // ya no es uniforme por mucho que el último reparto sí lo fuera entre las libres.
        if (hasPinned) uniform = false;
        rows.length = 0;
        let k = 0;
        for (let i = 0; i < pendingCountAfter; i++) {
          const source = pinned[i] ?? dist.rows[k++];
          const already = alreadyPaidAt(i);
          rows.push({
            installmentNumber: 0,
            cuotaNumber: 0,
            dueDate: dates[i],
            principal: source.principal,
            interest: source.interest,
            total: source.total,
            isNew: i >= pending.length,
            // `alreadyPaid` se informa SIEMPRE (para avisar en pantalla), pero solo se
            // descuenta cuando la regla de la empresa lo permite.
            alreadyPaid: already,
            pendingAfter: ignorePriorPayments
              ? source.total
              : round2(Math.max(0, source.total - already)),
            cappedByPayment: !!pinned[i],
          });
        }
        break;
      }
      // Con alguna cuota fijada, la cuota deja de ser uniforme.
      uniform = false;
    }
  }

  // Numeración y vínculo con las filas existentes.
  // Las cuotas que ya existen CONSERVAN su número: renumerarlas rompería `loans.paid_installments`
  // (que guarda números de cuota) y el historial. Las nuevas continúan desde el número más alto
  // usado en el préstamo — incluidos los CARGOS, que consumen números de la misma secuencia; si
  // se numeraran solo a partir de las cuotas regulares chocarían con un cargo existente.
  const maxUsedNumber = (input.installments || []).reduce(
    (max, i) => Math.max(max, Number(i.installment_number) || 0), 0
  );
  let nextNumber = maxUsedNumber;

  // El número que se ENSEÑA es otro: la posición entre las CUOTAS, saltándose los cargos. Así la
  // cuota nueva de un préstamo de 6 cuotas con 2 cargos sale como la 7, no como la 9 (2026-12-08).
  const ordenDeCuota = new Map<string, number>();
  [...regular]
    .sort((a, b) => dateOnly(a.due_date).localeCompare(dateOnly(b.due_date))
      || (Number(a.installment_number) || 0) - (Number(b.installment_number) || 0))
    .forEach((inst, idx) => ordenDeCuota.set(keyOf(inst), idx + 1));

  rows.forEach((r, i) => {
    if (i < pending.length) {
      r.installmentNumber = pending[i].installment_number;
      r.id = pending[i].id;
      r.cuotaNumber = ordenDeCuota.get(keyOf(pending[i])) || r.installmentNumber;
    } else {
      r.installmentNumber = ++nextNumber;
      r.cuotaNumber = regular.length + (i - pending.length) + 1;
    }
  });

  const updatedRows = rows.filter(r => !r.isNew);
  const newRows = rows.filter(r => r.isNew);

  const totalPendingAmount = round2(rows.reduce((s, r) => s + r.total, 0));
  const totalPendingInterest = round2(rows.reduce((s, r) => s + r.interest, 0));
  const paidTotal = round2(paid.reduce((s, i) => s + Number(i.total_amount ?? i.amount ?? 0), 0));

  const newTotalAmount = round2(paidTotal + totalPendingAmount);
  const totalAlreadyPaidOnPending = round2(rows.reduce((s, r) => s + r.alreadyPaid, 0));

  // ----- Balance resultante -----
  // Se replica la fórmula de `calculate_loan_remaining_balance` (plazo fijo):
  //     remaining = total_amount + TODOS los cargos − TODOS los pagos
  //
  // Hacía falta porque la extensión escribe primero las CUOTAS —y sus triggers recalculan el
  // balance con el `total_amount` todavía viejo— y solo después actualiza `loans`. Como no hay
  // ningún trigger sobre `loans`, el balance se quedaba congelado en el valor anterior: la
  // vista previa decía 9,000 y el préstamo se quedaba en 8,000.
  const allCharges = round2(
    (input.installments || [])
      .filter(i => isChargeInstallment(i))
      .reduce((s, i) => s + Number(i.total_amount ?? i.amount ?? 0), 0)
  );
  // Los pagos ya ANULADOS por una extensión anterior no cuentan, igual que en
  // `calculate_loan_remaining_balance` (que filtra `superseded_at IS NULL`).
  const totalPaymentsMade = round2(
    (input.payments || []).reduce((s, p) => {
      if (p.superseded_at) return s;
      const gross = Number(p.amount ?? 0);
      if (Number.isFinite(gross) && gross > 0) return s + gross;
      return s + (Number(p.principal_amount) || 0) + (Number(p.interest_amount) || 0);
    }, 0)
  );

  // Con la regla de "recálculo nuevo" se descartan SOLO los abonos hechos a cuotas que siguen
  // pendientes (los que la extensión anula). Los pagos de cuotas ya saldadas se siguen
  // restando: esas cuotas son historia cerrada y su importe ya está dentro de `newTotalAmount`.
  const supersededPayments = ignorePriorPayments ? totalAlreadyPaidOnPending : 0;
  const allPayments = round2(Math.max(0, totalPaymentsMade - supersededPayments));
  const newRemainingBalance = round2(Math.max(0, newTotalAmount + allCharges - allPayments));

  const representativePayment = rows.length ? rows[0].total : 0;
  const newEndDate = dates.length ? dates[dates.length - 1] : lastKnownDue;

  const money = (v: number) => `RD$${v.toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const typeName = TYPE_LABEL[type] || 'interés simple';
  const composicion = additionalCount > 0
    ? `las ${pendingCountAfter} cuotas pendientes (${pending.length} existentes + ${additionalCount} nuevas)`
    : `las ${pendingCountAfter} cuotas pendientes`;
  const description = pendingCountAfter === 0
    ? 'No quedan cuotas pendientes que reprogramar.'
    : uniform
      ? `El capital pendiente de ${money(outstandingCapital)} se reparte entre ${composicion} con ${typeName}. Todas quedan en ${money(representativePayment)}.`
      : `El capital pendiente de ${money(outstandingCapital)} se reparte entre ${composicion} con ${typeName}: la cuota es decreciente, desde ${money(rows[0].total)} hasta ${money(rows[rows.length - 1].total)}.`;

  return {
    rows, updatedRows, newRows,
    paidCount: paid.length,
    pendingCountBefore: pending.length,
    pendingCountAfter,
    additionalCount,
    outstandingCapital,
    periodRate,
    representativePayment,
    uniformPayment: uniform,
    totalPendingAmount,
    totalPendingInterest,
    totalAlreadyPaid: round2(rows.reduce((s, r) => s + r.alreadyPaid, 0)),
    totalToCollect: round2(rows.reduce((s, r) => s + r.pendingAfter, 0)),
    cappedCount: rows.filter(r => r.cappedByPayment).length,
    discardedPaymentDueDates: ignorePriorPayments
      ? [...new Set(rows.filter(r => !r.isNew && r.alreadyPaid > 0.005).map(r => r.dueDate))]
      : [],
    newTotalAmount,
    newRemainingBalance,
    newTermPeriods: paid.length + pendingCountAfter,
    newEndDate,
    description,
  };
};
