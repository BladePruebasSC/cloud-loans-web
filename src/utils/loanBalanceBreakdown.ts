import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrentDateStringForSantoDomingo } from './dateUtils';
import { addPeriodsToIsoDate, getFirstDueDateIso } from './frequencyUtils';
import {
  buildIndefiniteInterestResolver, resolveIndefiniteCapital, sumCapitalPayments,
  type CapitalPaymentLike,
} from './indefiniteInterest';
import { allocatePaymentsToPeriods, splitChargeAndRegularPayments } from './chargeAwarePayments';

export type LoanBalanceBreakdown = {
  baseBalance: number; // capital + interés (SIN cargos)
  pendingCharges: number; // cargos pendientes
  totalBalance: number; // baseBalance + pendingCharges (SIN mora)
  /** Capital que queda por pagar, sin interés ni cargos. */
  capitalPending?: number;
  /** Interés pendiente (en indefinidos: los períodos devengados hasta el que está en curso). */
  interestPending?: number;
  /**
   * `true` cuando NO se pudo calcular y la cifra sale de `loans.remaining_balance` (la columna
   * guardada, que puede estar vieja y no incluir los cargos). Quien decida algo con el balance
   * —cerrar un préstamo, por ejemplo— tiene que mirarlo.
   */
  fromFallback?: boolean;
};

export interface LoanBalanceLoan {
  id: string;
  /** Monto PRESTADO. No cambia con los abonos a capital. */
  amount: number;
  /** 'paid' = saldado: no debe nada, pase lo que pase con sus cuotas. */
  status?: string | null;
  interest_rate?: number;
  term_months?: number;
  amortization_type?: string;
  next_payment_date?: string;
  start_date?: string;
  first_payment_date?: string;
  payment_frequency?: string;
  monthly_payment?: number;
  remaining_balance?: number;
}

/** Filas ya leídas de `payments`, `installments` y `capital_payments` de UN préstamo. */
export interface LoanBalanceData {
  payments: any[] | null | undefined;
  installments: any[] | null | undefined;
  capitalPayments: CapitalPaymentLike[] | null | undefined;
}

const round2 = (v: number) => Math.round((Number(v || 0) * 100)) / 100;

// Cargo: sin interés y monto principal = total (o solo total/amount si principal no viene)
const isChargeInst = (inst: any) => {
  const interest = Number(inst?.interest_amount ?? 0);
  const principal = Number(inst?.principal_amount ?? 0);
  const total = Number(inst?.total_amount ?? inst?.amount ?? 0);
  if (Math.abs(interest) >= 0.01 || total < 0.01) return false;
  return Math.abs(principal - total) < 0.01 || (principal < 0.01 && total > 0.01);
};

// CORRECCIÓN (auditoría 2026-08-28): esta función hacía "rollover" en la frecuencia mensual
// (31-ene + 1 mes => 03-mar, tal como documentaba su propio comentario), mientras que el motor
// de mora y el avance de `next_payment_date` RECORTAN al último día del mes (=> 28-feb). Con dos
// reglas distintas para el mismo préstamo, las fechas de período dejaban de coincidir a partir
// de cualquier mes con 31 días y el "Interés pendiente hoy" contaba períodos que la tabla de
// cuotas situaba en otra fecha. Ahora se delega en `frequencyUtils` (recorte, no rollover), que
// además soporta las frecuencias trimestral y anual.
const addPeriod = (iso: string, frequency: string): string =>
  addPeriodsToIsoDate(iso, 1, frequency);

/**
 * Balance pendiente de un préstamo a partir de sus datos YA LEÍDOS. No consulta la base.
 *
 * Es el cálculo de la tarjeta del listado, Detalles y el formulario de pago. Vive separado de
 * la consulta (2026-09-10) para que el INICIO lo use con los datos que ya carga: antes el
 * inicio sumaba las cuotas pendientes —con su redondeo de cuota a cuota— mientras la ficha
 * partía del monto prestado, y el mismo préstamo decía una cifra en cada pantalla.
 */
export function computeLoanBalanceBreakdown(
  loan: LoanBalanceLoan,
  data: LoanBalanceData,
  todayIso: string = getCurrentDateStringForSantoDomingo(),
): LoanBalanceBreakdown {
  // PRÉSTAMO SALDADO: no debe nada.
  //
  // FALLO REPORTADO (2026-09-22): un indefinido ya pagado ("Pagado" en la tarjeta, balance 0)
  // salía en el estado de cuenta con RD$20,166.32 de "Balance Restante". La rama de indefinidos
  // de abajo nunca devuelve 0 —siempre hay un período devengándose— y aquí no se miraba el
  // estado; la tarjeta sí lo miraba, así que cada pantalla decía una cosa.
  if (String(loan?.status || '').toLowerCase() === 'paid') {
    return { baseBalance: 0, pendingCharges: 0, totalBalance: 0, capitalPending: 0, interestPending: 0 };
  }

  const amort = String(loan?.amortization_type || '').toLowerCase();
  // Un pago anulado por una extensión de plazo (`superseded_at`) ya no cobró nada: la base lo
  // excluye en `calculate_loan_remaining_balance` y aquí también, para que no haya dos balances.
  const payments = (data.payments || []).filter((p: any) => !p?.superseded_at);
  const installments = data.installments || [];
  const capitalPayments = data.capitalPayments || [];
  const totalCapitalPayments = sumCapitalPayments(capitalPayments);

  // ──────────────────────────────────────────────────────────────────────────────────────────
  // UN SOLO REPARTO DEL DINERO, el mismo de las tablas de amortización (`chargeAwarePayments`):
  // los CARGOS de cada fecha cobran primero —hasta lo que valen— y el resto es dinero de cuotas.
  //
  // Antes cada concepto medía lo cobrado a su manera: los cargos con "el pago no trae interés" y
  // las cuotas con "lo registrado con MI fecha de vencimiento". Dos reglas distintas sobre el
  // mismo dinero, y ninguna de las dos era la de las tablas.
  // ──────────────────────────────────────────────────────────────────────────────────────────
  const chargeTotalByDue = new Map<string, number>();
  for (const inst of installments) {
    if (!isChargeInst(inst)) continue;
    const d = (inst as any)?.due_date ? String((inst as any).due_date).split('T')[0] : null;
    if (!d) continue;
    const total = Number((inst as any).total_amount ?? (inst as any).amount ?? 0) || 0;
    chargeTotalByDue.set(d, round2((chargeTotalByDue.get(d) || 0) + total));
  }
  const { chargePaidByDue, regular: regularPaidEntries } =
    splitChargeAndRegularPayments(payments as any[], chargeTotalByDue);
  const totalRegularPaid = round2(regularPaidEntries.reduce((s, e) => s + e.amount, 0));

  // CARGOS PENDIENTES: lo que vale cada cargo menos lo que su fecha le cobró. Cuando hay varios
  // el mismo día, se reparten en orden (igual que `chargePaidForInstallment`).
  const chargeInstallments = installments
    .filter((inst: any) => isChargeInst(inst))
    .map((inst: any) => ({
      due: inst?.due_date ? String(inst.due_date).split('T')[0] : null,
      total: round2(Number(inst?.total_amount ?? inst?.amount ?? 0)),
      installment_number: Number(inst?.installment_number ?? 0),
      // Un cargo marcado pagado está pagado, lo diga o no el desglose del pago: es la misma
      // regla que usan las tablas (`computeInstallmentDues`).
      isPaid: !!inst?.is_paid,
    }))
    .sort((a, b) => (a.due || '').localeCompare(b.due || '') || a.installment_number - b.installment_number);
  const restoPorFecha = new Map<string, number>(chargePaidByDue);
  let pendingCharges = 0;
  for (const ch of chargeInstallments) {
    const disponible = ch.due ? (restoPorFecha.get(ch.due) || 0) : 0;
    const aplicado = round2(Math.min(Math.max(0, disponible), ch.total));
    if (ch.due) restoPorFecha.set(ch.due, round2(disponible - aplicado));
    if (ch.isPaid) continue;
    pendingCharges = round2(pendingCharges + Math.max(0, round2(ch.total - aplicado)));
  }
  pendingCharges = round2(pendingCharges);

  // Indefinite: base = capital actual + interés pendiente (por due_date)
  if (amort === 'indefinite') {
    const freq = String(loan.payment_frequency || 'monthly');
    const startIso = loan.start_date ? String(loan.start_date).split('T')[0] : '';
    const firstDueFromStart = startIso ? getFirstDueDateIso(startIso, freq) : null;
    const tol = 0.05;

    // ABONOS A CAPITAL (2026-09-10). El capital es lo prestado MENOS los abonos —`loans.amount`
    // ya no se rebaja—, y la cuota de cada período depende de su fecha: la del período en que se
    // hizo el abono se devengó con el capital de antes; las siguientes, con el nuevo. Antes se
    // usaba `monthly_payment` (la cuota NUEVA) para todos, así que los períodos ya cobrados con
    // la cuota vieja parecían pagados de más.
    const { currentCapital } = resolveIndefiniteCapital(loan.amount, capitalPayments);

    // CARGO Y CUOTA EL MISMO DÍA (2026-10-01). Antes, todo lo cobrado en la fecha de un cargo
    // se descartaba aquí ("no contar pagos a cargos como interés"), así que el dinero cobrado de
    // más en ese día no bajaba el balance: el préstamo seguía debiendo cuotas ya pagadas. Ahora
    // los cargos cobran primero —hasta lo que valen— y el resto es dinero de cuotas
    // (`regularPaidEntries`, repartido arriba para las dos ramas).

    // El reparto se calcula ANTES del resolutor porque este lo necesita: una cuota que ya estaba
    // pagada cuando se hizo el abono conserva su importe y no se recalcula (2026-10-20).
    const interestFor = buildIndefiniteInterestResolver({
      amount: loan.amount,
      interestRate: loan.interest_rate,
      frequency: freq,
      currentInterest: loan.monthly_payment,
      capitalPayments,
      firstDueIso: firstDueFromStart,
      regularPaid: regularPaidEntries,
    });

    // Períodos devengados: desde la primera cuota hasta HOY, incluido el que está EN CURSO (el
    // primero que aún no vence), y además los que el cliente ya pagó por adelantado —si no, lo
    // ya cobrado por adelantado no tendría dónde aplicarse.
    const periods: Array<{ dueDate: string; expected: number }> = [];
    if (firstDueFromStart) {
      let currentDue = firstDueFromStart;
      let acumulado = 0;
      for (let guard = 0; guard < 100000; guard++) { // tope de seguridad
        const expected = round2(interestFor(currentDue));
        periods.push({ dueDate: currentDue, expected });
        acumulado = round2(acumulado + expected);
        if (currentDue > todayIso && acumulado >= totalRegularPaid - tol) break;
        currentDue = addPeriod(currentDue, freq);
      }
    }

    const { paidByPeriod } = allocatePaymentsToPeriods(periods, regularPaidEntries);
    let totalPendingInterest = round2(periods.reduce(
      (s, p) => s + Math.max(0, round2(p.expected - (paidByPeriod.get(p.dueDate)?.paid || 0))), 0,
    ));

    // Respaldo: en un préstamo indefinido siempre hay al menos un período devengándose, así que
    // nunca debe mostrarse RD$0 de interés pendiente: el siguiente ya está corriendo.
    if (totalPendingInterest <= 0.01 && periods.length > 0) {
      totalPendingInterest = round2(interestFor(addPeriod(periods[periods.length - 1].dueDate, freq)));
    }

    const baseBalance = round2(currentCapital + totalPendingInterest);
    const totalBalance = round2(baseBalance + pendingCharges);
    return {
      baseBalance, pendingCharges, totalBalance,
      capitalPending: round2(currentCapital), interestPending: round2(totalPendingInterest),
    };
  }

  // ──────────────────────────────────────────────────────────────────────────────────────────
  // PLAZO FIJO: base = capital pendiente + interés pendiente (sin cargos)
  //
  // FALLO REPORTADO (2026-12-10): un préstamo SALDADO —la tabla de amortización al 100%, "Total
  // Pendiente RD$0.00", 57,464.29 pagados de 57,464.29— seguía diciendo en Detalles "Balance
  // restante RD$10,496.60", todo de interés, y nunca se marcó como completado.
  //
  // POR QUÉ: aquí cada cuota solo se daba por pagada con el dinero registrado con SU MISMA fecha
  // de vencimiento. El cliente pagó adelantado y al préstamo se le extendió el plazo, así que las
  // fechas de los pagos ya no coinciden con las de las cuotas: el dinero estaba, pero se quedaba
  // sin cuota a la que aplicarse y su interés seguía contándose como pendiente.
  //
  // Ahora el dinero de cuotas se reparte EN CASCADA entre los períodos —del más antiguo al más
  // nuevo, sin dar a ninguno más de lo que vale—, que es la regla de "Ver cuotas" y "Ver recibos".
  // Es el dinero el que salda una cuota, no la fecha con que se escribió el pago.
  // ──────────────────────────────────────────────────────────────────────────────────────────

  // Un período por FECHA de vencimiento: en una misma fecha puede haber más de una cuota regular
  // (y el reparto en cascada va por fecha).
  const regularByDue = new Map<string, { interest: number; principal: number; expected: number }>();
  for (const inst of installments) {
    if (isChargeInst(inst)) continue;
    const due = (inst as any)?.due_date ? String((inst as any).due_date).split('T')[0] : null;
    if (!due) continue;
    const interest = round2(Number((inst as any).interest_amount || 0));
    const principal = round2(Number((inst as any).principal_amount || 0));
    const totalRow = round2(Number((inst as any).total_amount ?? (inst as any).amount ?? 0));
    const prev = regularByDue.get(due) || { interest: 0, principal: 0, expected: 0 };
    regularByDue.set(due, {
      interest: round2(prev.interest + interest),
      principal: round2(prev.principal + principal),
      // Lo que vale el período: nunca menos que su propio desglose, o el interés no llegaría a 0.
      expected: round2(prev.expected + Math.max(totalRow, round2(interest + principal))),
    });
  }

  const periodos = [...regularByDue.entries()]
    .map(([dueDate, v]) => ({ dueDate, expected: v.expected }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const { paidByPeriod } = allocatePaymentsToPeriods(periodos, regularPaidEntries);

  let capitalPaidRegular = 0;
  let interestPending = 0;
  for (const [due, v] of regularByDue) {
    const totalPaid = round2(paidByPeriod.get(due)?.paid || 0);
    const interestPaid = Math.min(v.interest, totalPaid);
    interestPending = round2(interestPending + Math.max(0, round2(v.interest - interestPaid)));
    const principalPaid = Math.min(v.principal, Math.max(0, round2(totalPaid - v.interest)));
    capitalPaidRegular = round2(capitalPaidRegular + principalPaid);
  }

  const capitalPending = round2(Math.max(0, round2(Number(loan.amount || 0) - capitalPaidRegular - totalCapitalPayments)));

  const baseBalance = round2(capitalPending + interestPending);
  const totalBalance = round2(baseBalance + pendingCharges);
  return { baseBalance, pendingCharges, totalBalance, capitalPending, interestPending };
}

export async function getLoanBalanceBreakdown(
  supabase: SupabaseClient,
  loan: LoanBalanceLoan
): Promise<LoanBalanceBreakdown> {
  const fallback = (motivo: unknown) => {
    // Este respaldo devuelve la columna guardada, que puede estar vieja y NO incluir los cargos.
    // Si se usa, el préstamo enseñará cifras distintas en cada pantalla, así que se avisa en vez
    // de tragárselo en silencio (2026-10-14).
    console.error('[balance] no se pudo calcular el balance; se usa remaining_balance:', loan?.id, motivo);
    const value = round2(Number((loan as any)?.remaining_balance || 0));
    return { baseBalance: value, pendingCharges: 0, totalBalance: value, fromFallback: true };
  };

  const [paymentsFirstTry, installmentsRes, capitalRes] = await Promise.all([
    supabase
      .from('payments')
      // `superseded_at`: los pagos anulados por una extensión de plazo no cuentan (es lo que hace
      // también `calculate_loan_remaining_balance` en la base, y así ambos dan el mismo balance).
      .select('amount, due_date, interest_amount, principal_amount, superseded_at')
      .eq('loan_id', loan.id),
    supabase
      .from('installments')
      .select('due_date, installment_number, principal_amount, interest_amount, total_amount, amount, is_paid, id')
      .eq('loan_id', loan.id),
    supabase
      .from('capital_payments')
      .select('amount, capital_before, capital_after, created_at')
      .eq('loan_id', loan.id),
  ]);

  // `payments.superseded_at` llegó en una migración posterior (20260903000000). Si la base
  // todavía no la tiene, la consulta ENTERA falla con un 400 y el balance se quedaba en
  // `loans.remaining_balance` —la columna vieja, sin los cargos—, que es justo lo que este
  // cálculo viene a sustituir: la tarjeta decía una cifra y el formulario otra. Se reintenta sin
  // esa columna; sin ella, simplemente no hay pagos anulados que excluir.
  const paymentsRes = paymentsFirstTry.error
    ? await supabase
        .from('payments')
        .select('amount, due_date, interest_amount, principal_amount')
        .eq('loan_id', loan.id)
    : paymentsFirstTry;

  if (paymentsRes.error || installmentsRes.error) {
    return fallback(paymentsRes.error || installmentsRes.error);
  }

  return computeLoanBalanceBreakdown(loan, {
    payments: paymentsRes.data,
    installments: installmentsRes.data,
    capitalPayments: (capitalRes.data || []) as CapitalPaymentLike[],
  });
}
