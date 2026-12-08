// ============================================================================
// EXTENSIÓN DE PLAZO: QUÉ CUOTAS ESTÁN PAGADAS LO DICE EL DINERO
// ============================================================================
// FALLO REPORTADO (2026-12-02): "arregla también lo de extender plazos porque está dando unas
// informaciones erróneas".
//
// El préstamo de la captura: RD$45,000 al 3% quincenal, seis cuotas de RD$8,175 (7,500 de capital
// y 675 de interés) y dos cargos. Cuatro cuotas cobradas, balance RD$16,350 y capital pendiente
// RD$15,000. Con CERO cuotas adicionales —que no debería cambiar nada— la vista previa decía:
//
//     Cuotas Pagadas (no se tocan):  1 cuotas          (son 4)
//     Cuotas Pendientes:             5 cuotas          (son 2)
//     Capital a Repartir:            RD$37,500.00      (son 15,000)
//     Nuevo Balance:                 RD$40,875.00      (es 16,350)
//     Abonos que se eliminan:       −RD$24,525.00      (no se elimina nada)
//
// CAUSA: "pagada" era la marca `is_paid` de la base, y esa marca se queda atrás (un pago avanzado,
// un cobro que salda varias cuotas, un recálculo). Las tablas de amortización hace tiempo que no
// le hacen caso: miran el dinero. Así que la extensión veía un préstamo que no existe y proponía
// volver a cobrar lo ya cobrado —y al guardar BORRA los abonos de las cuotas que cree pendientes—.
import { describe, it, expect } from 'vitest';
import { computeExtendedSchedule, type InstallmentInput } from '../loanRescheduling';
import type { RawPayment } from '../installmentDues';

const CUOTA = 8175;
const CAPITAL_CUOTA = 7500;
const INTERES_CUOTA = 675;
const VENCIMIENTOS = ['2026-12-16', '2026-12-30', '2027-01-13', '2027-01-27', '2027-02-10', '2027-02-24'];

/** Las seis cuotas del préstamo + los dos cargos, como están en la base. */
const cuotasDelPrestamo = (marcadasPagadas: number) => [
  ...VENCIMIENTOS.map((due_date, idx) => ({
    id: `cuota-${idx + 1}`,
    installment_number: idx + 1,
    due_date,
    principal_amount: CAPITAL_CUOTA,
    interest_amount: INTERES_CUOTA,
    total_amount: CUOTA,
    is_paid: idx < marcadasPagadas,
  })),
  { id: 'cargo-1', installment_number: 7, due_date: '2026-12-05', principal_amount: 2500, interest_amount: 0, total_amount: 2500, is_paid: true },
  { id: 'cargo-2', installment_number: 8, due_date: '2026-12-26', principal_amount: 2000, interest_amount: 0, total_amount: 2000, is_paid: true },
];

/**
 * Lo cobrado: los dos cargos y las cuatro primeras cuotas.
 *
 * El desglose guardado de cada pago NO calza con el de la cuota (así es como está en la base del
 * préstamo reportado): lo que cuadra es el dinero.
 */
const PAGOS = [
  { id: 'p-cargo-1', due_date: '2026-12-05', amount: 2500, principal_amount: 2500, interest_amount: 0, payment_date: '2026-12-02' },
  { id: 'p-cuota-1', due_date: '2026-12-16', amount: 8175, principal_amount: 7894.27, interest_amount: 280.73, payment_date: '2026-12-02' },
  { id: 'p-cargo-2', due_date: '2026-12-26', amount: 2000, principal_amount: 2000, interest_amount: 0, payment_date: '2026-12-02' },
  { id: 'p-cuota-2', due_date: '2026-12-30', amount: 8175, principal_amount: 7500, interest_amount: 675, payment_date: '2026-12-15' },
  { id: 'p-cuota-3', due_date: '2027-01-13', amount: 8175, principal_amount: 7832.5, interest_amount: 342.5, payment_date: '2026-12-28' },
  { id: 'p-cuota-4', due_date: '2027-01-27', amount: 8175, principal_amount: 7500, interest_amount: 675, payment_date: '2027-01-10' },
];

const extender = (additionalCount: number, installments: InstallmentInput[], payments: RawPayment[]) =>
  computeExtendedSchedule({
    amount: 45000,
    interestRate: 3,
    frequency: 'biweekly',
    amortizationType: 'simple',
    installments,
    payments,
    ignorePriorPartialPayments: true,
    additionalCount,
  });

describe('extensión de plazo con cuotas cobradas', () => {
  it('EL CASO REPORTADO: cuatro cuotas cobradas, aunque la base solo marque una', () => {
    // La base solo tiene marcada la primera: las otras tres se cobraron y nadie volteó la marca.
    const s = extender(0, cuotasDelPrestamo(1), PAGOS);

    expect(s.paidCount).toBe(4);            // decía 1
    expect(s.pendingCountBefore).toBe(2);   // decía 5
    expect(s.pendingCountAfter).toBe(2);
    expect(s.outstandingCapital).toBe(15000); // decía 37,500
  });

  it('Con CERO cuotas adicionales no cambia nada del préstamo', () => {
    const s = extender(0, cuotasDelPrestamo(1), PAGOS);

    expect(s.representativePayment).toBe(CUOTA);
    expect(s.totalPendingAmount).toBe(16350);
    expect(s.newRemainingBalance).toBe(16350); // decía 40,875
    expect(s.newEndDate).toBe('2027-02-24');
    expect(s.newRows.length).toBe(0);
    expect(s.updatedRows.length).toBe(2);
    // Y lo más importante: no se borra ningún pago
    expect(s.totalAlreadyPaid).toBe(0);       // decía 24,525
    expect(s.discardedPaymentDueDates).toEqual([]);
  });

  it('Agregar dos cuotas reparte el capital PENDIENTE, no el del préstamo entero', () => {
    const s = extender(2, cuotasDelPrestamo(1), PAGOS);

    expect(s.pendingCountAfter).toBe(4);
    expect(s.outstandingCapital).toBe(15000);
    // 15,000 entre 4 = 3,750 de capital + 675 de interés
    expect(s.representativePayment).toBe(4425);
    expect(s.rows.every(r => r.total === 4425)).toBe(true);
    expect(s.newRows.length).toBe(2);
    expect(s.newRows.map(r => r.dueDate)).toEqual(['2027-03-10', '2027-03-24']);
    expect(s.newEndDate).toBe('2027-03-24');
    // Las cuotas cobradas siguen intactas: 4 pagadas + 4 pendientes
    expect(s.newTermPeriods).toBe(8);
    expect(s.updatedRows.map(r => r.installmentNumber)).toEqual([5, 6]);
  });

  it('Los cargos no cuentan como número de cuota (2026-12-08)', () => {
    // FALLO REPORTADO: "los cargos cuentan como número de cuotas, así que en extensión de plazo
    // cuando sale el número de cuotas está contando los cargos". Los dos cargos de este préstamo
    // ocupan los números 7 y 8 en la base, así que las cuotas nuevas se guardan como la 9 y la
    // 10 —no pueden repetir número— y la tabla las enseñaba así. Son la 7 y la 8.
    const s = extender(2, cuotasDelPrestamo(1), PAGOS);

    expect(s.newRows.map(r => r.installmentNumber)).toEqual([9, 10]);  // en la base
    expect(s.newRows.map(r => r.cuotaNumber)).toEqual([7, 8]);         // lo que se enseña

    // Y las que ya existían siguen siendo la 5 y la 6 en las dos numeraciones.
    expect(s.updatedRows.map(r => r.cuotaNumber)).toEqual([5, 6]);
    expect(s.rows.map(r => r.cuotaNumber)).toEqual([5, 6, 7, 8]);      // sin saltos
  });

  it('Un abono a una cuota que sigue pendiente SÍ se avisa (y es el único que se elimina)', () => {
    const conAbono = [
      ...PAGOS,
      { id: 'p-abono', due_date: '2027-02-10', amount: 4800, principal_amount: 4125, interest_amount: 675, payment_date: '2027-01-20' },
    ];
    const s = extender(0, cuotasDelPrestamo(1), conAbono);

    expect(s.paidCount).toBe(4);
    expect(s.pendingCountBefore).toBe(2);
    expect(s.totalAlreadyPaid).toBe(4800);
    expect(s.discardedPaymentDueDates).toEqual(['2027-02-10']);
    // Regla de la empresa: la cuota vuelve a deberse entera y el balance no descuenta ese abono
    expect(s.rows[0].pendingAfter).toBe(CUOTA);
    expect(s.newRemainingBalance).toBe(16350);
  });

  it('El cobro de un CARGO no cuenta como cuota pagada ni como abono que se elimina', () => {
    const s = extender(0, cuotasDelPrestamo(1), PAGOS);

    // Seis cuotas regulares en total: 4 pagadas + 2 pendientes. Los dos cargos no entran.
    expect(s.paidCount + s.pendingCountBefore).toBe(6);
    expect(s.discardedPaymentDueDates).not.toContain('2026-12-05');
    expect(s.discardedPaymentDueDates).not.toContain('2026-12-26');
  });

  it('Una cuota marcada en la base se respeta aunque el dinero no la cubra', () => {
    // Una cuota saldada o condonada a mano: la marca manda, no se resucita.
    const s = extender(0, cuotasDelPrestamo(5), PAGOS);

    expect(s.paidCount).toBe(5);
    expect(s.pendingCountBefore).toBe(1);
    // Capital pendiente: 45,000 − 5 × 7,500
    expect(s.outstandingCapital).toBe(7500);
  });

  it('Sin pagos solo queda la marca: por eso la vista previa los necesita', () => {
    // Es el cálculo que daba la pantalla antes del arreglo, con el mismo préstamo.
    const s = extender(0, cuotasDelPrestamo(1), []);

    expect(s.paidCount).toBe(1);
    expect(s.pendingCountBefore).toBe(5);
    expect(s.outstandingCapital).toBe(37500);
    // Y con los pagos delante, el mismo préstamo se lee bien
    expect(extender(0, cuotasDelPrestamo(1), PAGOS).outstandingCapital).toBe(15000);
  });

  it('Todas cobradas: no queda nada que reprogramar', () => {
    const todasPagas = [
      ...PAGOS,
      { id: 'p-cuota-5', due_date: '2027-02-10', amount: 8175, principal_amount: 7500, interest_amount: 675, payment_date: '2027-02-01' },
      { id: 'p-cuota-6', due_date: '2027-02-24', amount: 8175, principal_amount: 7500, interest_amount: 675, payment_date: '2027-02-15' },
    ];
    const s = extender(0, cuotasDelPrestamo(1), todasPagas);

    expect(s.paidCount).toBe(6);
    expect(s.pendingCountBefore).toBe(0);
    expect(s.outstandingCapital).toBe(0);
    expect(s.rows.length).toBe(0);
    expect(s.description).toBe('No quedan cuotas pendientes que reprogramar.');
  });
});
