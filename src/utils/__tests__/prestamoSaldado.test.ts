// ============================================================================
// UN PRÉSTAMO SALDADO NO DEBE NADA, Y QUEDA COMPLETADO
// ============================================================================
// FALLO REPORTADO (2026-12-10): "este préstamo fue saldado y como ves en detalles sigue diciendo
// que tiene un monto restante, además de que no se marcó como completado o saldado; verifica esa
// lógica y arréglalo".
//
// El préstamo: 11 cuotas (le extendieron el plazo), total a pagar RD$57,464.29, pagado
// RD$57,464.29. La tabla de amortización decía "Total Pendiente RD$0.00 · 100% Pagado" y la
// tarjeta "Balance Pendiente RD$0.00", pero Detalles decía "Balance restante RD$10,496.60" y
// "Interés pend. hoy RD$10,496.60" — el interés del préstamo (14,850) menos el que los pagos
// traían desglosado (4,353.40) —, y el préstamo seguía en "Activo".
//
// DOS CAUSAS:
//   1. el balance medía cada cuota solo con los pagos registrados con SU MISMA fecha de
//      vencimiento. Con pagos adelantados —y con un plazo extendido, que cambia las fechas— el
//      dinero existía pero se quedaba sin cuota a la que aplicarse;
//   2. nadie cerraba el préstamo: solo el cobro avanzado lo marcaba, y encima exigía que ESE
//      cobro cubriera todo lo pendiente. El pago normal no lo marcaba nunca.
import { describe, it, expect, vi } from 'vitest';
import { computeLoanBalanceBreakdown } from '../loanBalanceBreakdown';
import {
  isOpenLoanStatus, settleLoanIfFullyPaid, shouldSettleLoan, shouldSettleLoanFromData,
} from '../loanSettlement';

const r2 = (v: number) => Math.round(v * 100) / 100;

// ── EL PRÉSTAMO DEL REPORTE ────────────────────────────────────────────────────────────────────
// 11 cuotas de 5,224.03 (capital 3,874.03 + interés 1,350) — total 57,464.29.
const CUOTA_CAPITAL = 3874.03;
const CUOTA_INTERES = 1350;
const CUOTA_TOTAL = r2(CUOTA_CAPITAL + CUOTA_INTERES);
const FECHAS = [
  '2026-09-02', '2026-09-16', '2026-09-30', '2026-10-14', '2026-10-28', '2026-11-11',
  '2026-11-25', '2026-12-09', '2026-12-23', '2027-01-06', '2027-01-20',
];
const CUOTAS = FECHAS.map((due_date, i) => ({
  id: `c${i + 1}`, installment_number: i + 1, due_date,
  principal_amount: CUOTA_CAPITAL, interest_amount: CUOTA_INTERES, total_amount: CUOTA_TOTAL,
  // Las últimas cuotas se cobraron ADELANTADAS y su marca nunca se escribió.
  is_paid: i < 6,
}));
const PRESTAMO = {
  id: 'L1', amount: r2(CUOTA_CAPITAL * 11), status: 'active', amortization_type: 'fixed',
  interest_rate: 3, term_months: 11, payment_frequency: 'biweekly',
  start_date: '2026-08-19', monthly_payment: CUOTA_TOTAL, remaining_balance: 10496.6,
  late_fee_enabled: false,
};

/** Las 11 cuotas cobradas, pero el dinero se registró con las fechas de las 6 primeras. */
const PAGOS_TODO_COBRADO = [
  // Las seis primeras, cada una con su fecha y su desglose.
  ...FECHAS.slice(0, 6).map((due_date, i) => ({
    id: `p${i + 1}`, due_date, amount: CUOTA_TOTAL,
    principal_amount: CUOTA_CAPITAL, interest_amount: CUOTA_INTERES, payment_date: due_date,
  })),
  // Las cinco últimas, pagadas de golpe y SIN desglose (es como las guarda el pago normal),
  // todas con la fecha del día del cobro.
  ...[0, 1, 2, 3, 4].map(i => ({
    id: `a${i + 1}`, due_date: '2026-11-11', amount: CUOTA_TOTAL,
    principal_amount: 0, interest_amount: 0, payment_date: '2026-11-11',
  })),
];

describe('el préstamo saldado del reporte', () => {
  it('Está todo cobrado: 57,464.29 de 57,464.29', () => {
    expect(r2(CUOTAS.reduce((s, c) => s + c.total_amount, 0))).toBe(57464.33); // 11 × 5,224.03
    expect(r2(PAGOS_TODO_COBRADO.reduce((s, p) => s + p.amount, 0)))
      .toBe(r2(CUOTAS.reduce((s, c) => s + c.total_amount, 0)));
  });

  it('EL CASO REPORTADO: el balance queda en 0, no en 10,496.60', () => {
    const b = computeLoanBalanceBreakdown(
      PRESTAMO, { payments: PAGOS_TODO_COBRADO, installments: CUOTAS, capitalPayments: [] },
      '2026-12-10',
    );

    // ANTES: el interés de las cinco cuotas sin desglose se contaba pendiente (5 × 1,350 =
    // 6,750 por la fecha, más el de las que ya tenían marca) y el balance no bajaba de ahí.
    expect(b.interestPending).toBe(0);
    expect(b.capitalPending).toBe(0);
    expect(b.pendingCharges).toBe(0);
    expect(b.totalBalance).toBe(0);
  });

  it('Y queda marcado como completado', () => {
    expect(shouldSettleLoanFromData(
      PRESTAMO, { payments: PAGOS_TODO_COBRADO, installments: CUOTAS, capitalPayments: [] },
    )).toBe(true);
  });

  it('Con una cuota sin cobrar NO se salda ni se cierra', () => {
    const faltaUna = PAGOS_TODO_COBRADO.slice(0, -1);
    const datos = { payments: faltaUna, installments: CUOTAS, capitalPayments: [] };
    const b = computeLoanBalanceBreakdown(PRESTAMO, datos, '2026-12-10');

    expect(b.totalBalance).toBe(CUOTA_TOTAL);
    expect(b.interestPending).toBe(CUOTA_INTERES);
    expect(b.capitalPending).toBe(CUOTA_CAPITAL);
    expect(shouldSettleLoanFromData(PRESTAMO, datos)).toBe(false);
  });

  it('Un pago de más no deja el capital en negativo ni salda lo que no existe', () => {
    const b = computeLoanBalanceBreakdown(
      PRESTAMO,
      {
        payments: [...PAGOS_TODO_COBRADO, {
          id: 'extra', due_date: '2026-11-11', amount: 10000,
          principal_amount: 0, interest_amount: 0, payment_date: '2026-11-11',
        }],
        installments: CUOTAS, capitalPayments: [],
      },
      '2026-12-10',
    );
    expect(b.totalBalance).toBe(0);
    expect(b.capitalPending).toBe(0);
  });

  it('Un pago anulado por la extensión de plazo no cuenta como cobrado', () => {
    const b = computeLoanBalanceBreakdown(
      PRESTAMO,
      {
        payments: PAGOS_TODO_COBRADO.map((p, i) =>
          i === 0 ? { ...p, superseded_at: '2026-11-01' } : p),
        installments: CUOTAS, capitalPayments: [],
      },
      '2026-12-10',
    );
    expect(b.totalBalance).toBe(CUOTA_TOTAL);
  });
});

describe('el dinero reparte en cascada, como en las tablas', () => {
  it('Un cargo del mismo día cobra primero y el resto salda cuotas', () => {
    const cargo = {
      id: 'ch1', installment_number: 12, due_date: '2026-09-02',
      principal_amount: 1500, interest_amount: 0, total_amount: 1500, is_paid: false,
    };
    const b = computeLoanBalanceBreakdown(
      PRESTAMO,
      {
        payments: [
          // El cargo, con su desglose de cargo (capital y sin interés).
          { id: 'pc', due_date: '2026-09-02', amount: 1500, principal_amount: 1500, interest_amount: 0, payment_date: '2026-09-02' },
          // Y una cuota el mismo día.
          { id: 'p1', due_date: '2026-09-02', amount: CUOTA_TOTAL, principal_amount: CUOTA_CAPITAL, interest_amount: CUOTA_INTERES, payment_date: '2026-09-02' },
        ],
        installments: [...CUOTAS, cargo], capitalPayments: [],
      },
      '2026-12-10',
    );

    expect(b.pendingCharges).toBe(0);                            // el cargo quedó cobrado
    expect(b.interestPending).toBe(r2(CUOTA_INTERES * 10));      // quedan 10 cuotas
    expect(b.capitalPending).toBe(r2(CUOTA_CAPITAL * 10));
  });

  it('Un cargo marcado pagado está pagado, lo diga o no el desglose del pago', () => {
    const cargo = {
      id: 'ch1', installment_number: 12, due_date: '2026-09-02',
      principal_amount: 1500, interest_amount: 0, total_amount: 1500, is_paid: true,
    };
    const b = computeLoanBalanceBreakdown(
      PRESTAMO, { payments: [], installments: [...CUOTAS, cargo], capitalPayments: [] }, '2026-12-10',
    );
    expect(b.pendingCharges).toBe(0);
  });

  it('Un cargo cobrado a medias deja pendiente solo lo que falta', () => {
    const cargo = {
      id: 'ch1', installment_number: 12, due_date: '2026-09-02',
      principal_amount: 1500, interest_amount: 0, total_amount: 1500, is_paid: false,
    };
    const b = computeLoanBalanceBreakdown(
      PRESTAMO,
      {
        payments: [{ id: 'pc', due_date: '2026-09-02', amount: 600, principal_amount: 600, interest_amount: 0, payment_date: '2026-09-02' }],
        installments: [...CUOTAS, cargo], capitalPayments: [],
      },
      '2026-12-10',
    );
    expect(b.pendingCharges).toBe(900);
  });
});

describe('los límites de la regla de saldado', () => {
  const saldado = { baseBalance: 0, pendingCharges: 0, totalBalance: 0 };

  it('No cierra un préstamo ya cerrado, pendiente o cancelado', () => {
    expect(isOpenLoanStatus('active')).toBe(true);
    expect(isOpenLoanStatus('overdue')).toBe(true);
    expect(isOpenLoanStatus('defaulted')).toBe(true);
    expect(isOpenLoanStatus('paid')).toBe(false);
    expect(isOpenLoanStatus('pending')).toBe(false);
    expect(isOpenLoanStatus('cancelled')).toBe(false);
    expect(isOpenLoanStatus('in_agreement')).toBe(false);

    for (const status of ['paid', 'pending', 'cancelled', 'in_agreement']) {
      expect(shouldSettleLoan({ loan: { ...PRESTAMO, status }, breakdown: saldado })).toBe(false);
    }
  });

  it('No cierra un INDEFINIDO: siempre hay un período devengándose', () => {
    expect(shouldSettleLoan({
      loan: { ...PRESTAMO, amortization_type: 'indefinite' }, breakdown: saldado,
    })).toBe(false);
  });

  it('No cierra con MORA pendiente: marcarlo saldado la pondría en 0', () => {
    const conMora = { ...PRESTAMO, late_fee_enabled: true };
    expect(shouldSettleLoan({ loan: conMora, breakdown: saldado, pendingLateFee: 250 })).toBe(false);
    expect(shouldSettleLoan({ loan: conMora, breakdown: saldado, pendingLateFee: 0 })).toBe(true);
    // Con la mora deshabilitada, lo que diga la columna no importa.
    expect(shouldSettleLoan({ loan: PRESTAMO, breakdown: saldado, pendingLateFee: 250 })).toBe(true);
  });

  it('No cierra si queda un peso por cobrar', () => {
    expect(shouldSettleLoan({
      loan: PRESTAMO, breakdown: { baseBalance: 1, pendingCharges: 0, totalBalance: 1 },
    })).toBe(false);
    // Un cargo pendiente también cuenta.
    expect(shouldSettleLoan({
      loan: PRESTAMO, breakdown: { baseBalance: 0, pendingCharges: 600, totalBalance: 600 },
    })).toBe(false);
  });

  it('Los céntimos del redondeo no impiden cerrarlo', () => {
    expect(shouldSettleLoan({
      loan: PRESTAMO, breakdown: { baseBalance: 0.01, pendingCharges: 0, totalBalance: 0.01 },
    })).toBe(true);
  });
});

describe('marcar el préstamo como completado en la base', () => {
  /** El cliente que espera `settleLoanIfFullyPaid` (sin arrastrar todo el tipo de Supabase). */
  type Cliente = Parameters<typeof settleLoanIfFullyPaid>[0];
  type Fila = Record<string, unknown>;
  interface Escritura { table: string; values: Fila; id: string }

  /** Supabase de mentira: devuelve las filas pedidas y anota el update. */
  const fakeSupabase = (
    { payments, installments, updates }:
    { payments: Fila[]; installments: Fila[]; updates: Escritura[] },
  ): Cliente => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => Promise.resolve({
          data: table === 'payments' ? payments : table === 'installments' ? installments : [],
          error: null,
        }),
      }),
      update: (values: Fila) => ({
        eq: (_col: string, id: string) => {
          updates.push({ table, values, id });
          return Promise.resolve({ error: null });
        },
      }),
    }),
  }) as unknown as Cliente;

  it('EL CASO REPORTADO: lo marca `paid`', async () => {
    const updates: Escritura[] = [];
    const ok = await settleLoanIfFullyPaid(
      fakeSupabase({ payments: PAGOS_TODO_COBRADO, installments: CUOTAS, updates }),
      PRESTAMO,
    );
    expect(ok).toBe(true);
    expect(updates).toEqual([{ table: 'loans', values: { status: 'paid' }, id: 'L1' }]);
  });

  it('Con cuotas por cobrar no escribe nada', async () => {
    const updates: Escritura[] = [];
    const ok = await settleLoanIfFullyPaid(
      fakeSupabase({ payments: PAGOS_TODO_COBRADO.slice(0, 3), installments: CUOTAS, updates }),
      PRESTAMO,
    );
    expect(ok).toBe(false);
    expect(updates).toEqual([]);
  });

  it('Un préstamo ya pagado no se vuelve a escribir (ni se consulta)', async () => {
    const supabase = {
      from: () => { throw new Error('no debería consultar nada'); },
    } as unknown as Cliente;
    const ok = await settleLoanIfFullyPaid(supabase, { ...PRESTAMO, status: 'paid' });
    expect(ok).toBe(false);
  });

  it('Si el balance no se pudo calcular, NO cierra el préstamo', async () => {
    // La consulta falla: el balance cae al respaldo (`loans.remaining_balance`), que puede estar
    // viejo. Cerrar un préstamo con esa cifra dejaría cuotas cobradas a medias como saldadas.
    const error = new Error('sin conexión');
    const consola = vi.spyOn(console, 'error').mockImplementation(() => {});
    const supabase = {
      from: () => ({
        select: () => ({ eq: () => Promise.resolve({ data: null, error }) }),
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
      }),
    } as unknown as Cliente;
    const ok = await settleLoanIfFullyPaid(supabase, { ...PRESTAMO, remaining_balance: 0 });
    expect(ok).toBe(false);
    consola.mockRestore();
  });
});
