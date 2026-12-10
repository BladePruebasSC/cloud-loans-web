// ============================================================================
// CUÁNDO UN PRÉSTAMO QUEDA SALDADO
// ============================================================================
// FALLO REPORTADO (2026-12-10): "este préstamo fue saldado y como ves en detalles sigue diciendo
// que tiene un monto restante, además de que no se marcó como completado o saldado".
//
// El préstamo tenía las 11 cuotas cobradas (57,464.29 pagados de 57,464.29, la tabla de
// amortización al 100%) y seguía en "Activo", con balance restante. Y no era solo la pantalla:
// NADIE lo marcaba. Solo el cobro avanzado (`AdvancedPaymentPanel`) cerraba un préstamo, y lo
// hacía mirando `loans.remaining_balance` —la columna que calcula la base— además de exigir que
// ESE cobro cubriera todo lo pendiente; el pago normal (`PaymentForm`), que es por donde entra
// la mayoría de los cobros, no lo marcaba nunca. Un préstamo que se terminaba de pagar en dos
// cobros se quedaba abierto para siempre.
//
// AQUÍ se decide con la misma cuenta que enseñan las pantallas (`computeLoanBalanceBreakdown`:
// el dinero reparte en cascada entre las cuotas) y con una sola regla, para que no vuelva a
// haber un préstamo "pagado" en una pantalla y "activo" en otra.
//
// LO QUE ESTA REGLA NO HACE:
//   · no reabre un préstamo (no devuelve 'active'): "saldado" puede venir de una NEGOCIACIÓN
//     —"Saldar Préstamo" marca las cuotas con `is_settled` y cierra el préstamo cobre lo que
//     cobre—, y un recálculo no debe deshacer una decisión del prestamista;
//   · no cierra un INDEFINIDO: siempre hay un período nuevo devengándose;
//   · no cierra un préstamo con MORA pendiente: marcarlo saldado pone la mora en 0 (ver
//     `displayedLateFee`), o sea que perdonaría dinero que el cliente debe.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  computeLoanBalanceBreakdown, getLoanBalanceBreakdown,
  type LoanBalanceBreakdown, type LoanBalanceData, type LoanBalanceLoan,
} from './loanBalanceBreakdown';

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

/** Céntimos de tolerancia: una cuota se salda con su importe, no con sus decimales. */
const TOLERANCIA = 0.01;

/** Estados desde los que el dinero puede cerrar un préstamo. */
const ESTADOS_ABIERTOS = new Set(['active', 'overdue', 'defaulted', 'late']);

/** ¿El estado actual admite que el préstamo se cierre solo? */
export const isOpenLoanStatus = (status: unknown): boolean =>
  ESTADOS_ABIERTOS.has(String(status || '').toLowerCase());

export interface SettlementInput {
  loan: LoanBalanceLoan & { amortization_type?: string | null; late_fee_enabled?: boolean | null };
  /** Balance ya calculado (`computeLoanBalanceBreakdown`). */
  breakdown: LoanBalanceBreakdown;
  /** Mora pendiente que ve la pantalla que llama. Con mora, el préstamo no se cierra. */
  pendingLateFee?: number | null;
}

/**
 * ¿Hay que marcar el préstamo como saldado?
 *
 * Es una función pura: recibe el balance ya calculado y no toca la base.
 */
export const shouldSettleLoan = ({ loan, breakdown, pendingLateFee }: SettlementInput): boolean => {
  if (!loan) return false;
  if (!isOpenLoanStatus(loan.status)) return false;                       // ya cerrado, o pendiente/cancelado
  if (String(loan.amortization_type || '').toLowerCase() === 'indefinite') return false;
  if (round2(Number(loan.amount || 0)) <= TOLERANCIA) return false;       // sin monto no hay nada que saldar
  const mora = round2(Math.max(0, Number(pendingLateFee || 0)));
  if (loan.late_fee_enabled && mora > TOLERANCIA) return false;
  return round2(Number(breakdown?.totalBalance ?? NaN)) <= TOLERANCIA;
};

/** Igual que `shouldSettleLoan`, calculando el balance con los datos ya leídos. */
export const shouldSettleLoanFromData = (
  loan: SettlementInput['loan'],
  data: LoanBalanceData,
  pendingLateFee?: number | null,
): boolean => shouldSettleLoan({
  loan,
  breakdown: computeLoanBalanceBreakdown(loan, data),
  pendingLateFee,
});

/**
 * Marca el préstamo como saldado si el dinero cubre todo. Devuelve `true` si lo marcó.
 *
 * Se llama después de registrar un cobro y al abrir los detalles del préstamo (para los que ya
 * estaban saldados antes de esta regla: si no, se quedarían abiertos para siempre, porque no va
 * a entrar ningún cobro nuevo que los cierre).
 */
export async function settleLoanIfFullyPaid(
  supabase: SupabaseClient,
  loan: SettlementInput['loan'],
  pendingLateFee?: number | null,
): Promise<boolean> {
  try {
    if (!loan?.id) return false;
    // Se comprueba ANTES de leer nada: así un préstamo ya cerrado no gasta tres consultas.
    if (!isOpenLoanStatus(loan.status)) return false;
    if (String(loan.amortization_type || '').toLowerCase() === 'indefinite') return false;

    const breakdown = await getLoanBalanceBreakdown(supabase, loan);
    // Si el balance viene del respaldo (`loans.remaining_balance`), no se decide nada: esa
    // columna puede estar vieja y cerrar un préstamo con cuotas por cobrar.
    if ((breakdown as { fromFallback?: boolean }).fromFallback) return false;
    if (!shouldSettleLoan({ loan, breakdown, pendingLateFee })) return false;

    const { error } = await supabase.from('loans').update({ status: 'paid' }).eq('id', loan.id);
    if (error) {
      console.error('[saldado] no se pudo marcar el préstamo como completado:', loan.id, error);
      return false;
    }
    return true;
  } catch (e) {
    console.error('[saldado] error comprobando si el préstamo quedó saldado:', loan?.id, e);
    return false;
  }
}
