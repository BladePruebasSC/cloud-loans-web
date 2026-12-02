// ============================================================================
// PAGOS ADELANTADOS: A QUÉ CUOTA LE TOCA CADA PESO EN EL ESTADO DE CUENTA
// ============================================================================
// FALLO REPORTADO (2026-12-02): "sigue mal la tabla de amortización, aquí se realizaron varios
// pagos (avanzados) a esta cuota y en ver cuotas sale bien, pero en ver recibos no sale nada en
// esa cuota".
//
// El préstamo de la captura: RD$45,000 a seis cuotas quincenales de RD$8,175 (7,500 de capital y
// 675 de interés), con dos cargos —2,500 al 5-dic y 2,000 al 26-dic—. Todo se cobró el 2-dic:
// los dos cargos, la cuota #1 completa y RD$4,800 abonados a la cuota #2.
//
//   "Ver cuotas"   → Cargo #1 pagado, #1 pagada, Cargo #2 pagado, #2 PARCIAL (abonado 4,800,
//                    falta 3,375).  ✅
//   "Ver recibos"  → Cargo #1 pagado, #1 pagada, Cargo #2 pagado, #2 PENDIENTE, en blanco.  ❌
//
// CAUSA: el estado de cuenta repartía los pagos entre las cuotas acumulando el DESGLOSE guardado
// de cada pago, parte por parte y con el 1% de tolerancia. El pago de 8,175 de la cuota #1 quedó
// anotado como 7,894.27 de capital y 280.73 de interés, así que la cuota #1 —ya cubierta por el
// dinero— seguía "pidiendo" interés y se tragó también el abono de 4,800 de la cuota #2, que se
// quedó sin nada que enseñar.
//
// El reparto sale ahora de las mismas dos piezas que usa "Ver cuotas": los cargos de cada fecha
// cobran primero —hasta lo que valen— y lo demás es dinero de cuotas, que se reparte en cascada
// de la más vieja a la más nueva.
import { describe, it, expect } from 'vitest';
import {
  allocatePaymentsToPeriods, splitChargeAndRegularPayments, type PaymentRowLike,
} from '../chargeAwarePayments';
import { installmentSplitProgress } from '../installmentProgress';

const CUOTA = 8175;
const CAPITAL_CUOTA = 7500;
const INTERES_CUOTA = 675;

const VENCIMIENTOS = ['2026-12-16', '2026-12-30', '2027-01-13', '2027-01-27', '2027-02-10', '2027-02-24'];

/** Las seis cuotas regulares del préstamo, como las arma el estado de cuenta. */
const periodos = VENCIMIENTOS.map((dueDate, idx) => ({
  dueDate,
  expected: CUOTA,
  installmentNumber: idx + 1,
}));

/** Los cargos: 2,500 el 5-dic y 2,000 el 26-dic. */
const CARGOS = new Map([
  ['2026-12-05', 2500],
  ['2026-12-26', 2000],
]);

/** El reparto tal como lo hace el estado de cuenta: cargos primero, cuotas en cascada. */
const repartir = (pagos: PaymentRowLike[]) => {
  const { chargePaidByDue, regular } = splitChargeAndRegularPayments(pagos, CARGOS);
  const { paidByPeriod, leftover, firstPeriodByPayment } = allocatePaymentsToPeriods(periodos, regular);
  const dineroPorCuota = new Map<number, number>();
  for (const periodo of periodos) {
    dineroPorCuota.set(periodo.installmentNumber, paidByPeriod.get(periodo.dueDate)?.paid || 0);
  }
  return { chargePaidByDue, paidByPeriod, dineroPorCuota, leftover, firstPeriodByPayment };
};

/** Lo que la fila enseña de una cuota: estado, "Abonado:" y "Falta:". */
const fila = (cobrado: number) =>
  installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, cobrado, CUOTA);

describe('pagos adelantados en el estado de cuenta', () => {
  // El caso exacto de la captura
  const PAGOS_REPORTADOS = [
    { id: 'cargo-1', due_date: '2026-12-05', amount: 2500, principal_amount: 2500, interest_amount: 0, payment_date: '2026-12-02' },
    // El desglose guardado NO cuadra con el de la cuota (7,500 + 675), pero el dinero sí la cubre.
    { id: 'cuota-1', due_date: '2026-12-16', amount: 8175, principal_amount: 7894.27, interest_amount: 280.73, payment_date: '2026-12-02' },
    { id: 'cargo-2', due_date: '2026-12-26', amount: 2000, principal_amount: 2000, interest_amount: 0, payment_date: '2026-12-02' },
    { id: 'abono-cuota-2', due_date: '2026-12-30', amount: 4800, principal_amount: 4125, interest_amount: 675, payment_date: '2026-12-02' },
  ];

  it('EL CASO REPORTADO: la cuota #2 cobra sus 4,800 y no se los queda la #1', () => {
    const { chargePaidByDue, dineroPorCuota } = repartir(PAGOS_REPORTADOS);

    // Los dos cargos, saldados
    expect(chargePaidByDue.get('2026-12-05')).toBe(2500);
    expect(chargePaidByDue.get('2026-12-26')).toBe(2000);

    // La cuota #1 cobra lo que vale y NI UN PESO MÁS, aunque su desglose diga que le falta interés
    expect(dineroPorCuota.get(1)).toBe(8175);
    // Y la #2 se queda con su abono, que es lo que el estado de cuenta no enseñaba
    expect(dineroPorCuota.get(2)).toBe(4800);
    // Las que no se han tocado, en cero
    expect(dineroPorCuota.get(3)).toBe(0);
    expect(dineroPorCuota.get(6)).toBe(0);
  });

  it('La fila de la cuota #2 dice lo mismo que "Ver cuotas": Parcial, abonado 4,800, falta 3,375', () => {
    const { dineroPorCuota } = repartir(PAGOS_REPORTADOS);

    const cuota1 = fila(dineroPorCuota.get(1) || 0);
    expect(cuota1.isPaid).toBe(true);
    expect(cuota1.remaining).toBe(0);

    const cuota2 = fila(dineroPorCuota.get(2) || 0);
    expect(cuota2.isPaid).toBe(false);
    expect(cuota2.isPartial).toBe(true);
    expect(cuota2.paid).toBe(4800);
    expect(cuota2.remaining).toBe(3375);
    // Repartido como en todo el sistema: primero el interés, el resto al capital
    expect(cuota2.interestPaid).toBe(675);
    expect(cuota2.principalPaid).toBe(4125);

    const cuota3 = fila(dineroPorCuota.get(3) || 0);
    expect(cuota3.isPaid).toBe(false);
    expect(cuota3.isPartial).toBe(false); // Pendiente, sin abono
  });

  it('Dos cobros con la fecha de la MISMA cuota: uno la salda y el otro abona la siguiente', () => {
    // Así se guardan muchos pagos adelantados: con el vencimiento que estaba al cobro.
    const { dineroPorCuota, paidByPeriod } = repartir([
      { id: 'cuota-1', due_date: '2026-12-16', amount: 8175, principal_amount: 7894.27, interest_amount: 280.73, payment_date: '2026-12-02' },
      { id: 'abono', due_date: '2026-12-16', amount: 4800, principal_amount: 4800, interest_amount: 0, payment_date: '2026-12-02' },
    ]);

    expect(dineroPorCuota.get(1)).toBe(8175);
    expect(dineroPorCuota.get(2)).toBe(4800);
    // La fila de la #2 también sabe qué día entró ese dinero (no hay un pago apuntado a ella)
    expect(paidByPeriod.get('2026-12-30')?.lastPaidDate).toBe('2026-12-02');
    expect(fila(dineroPorCuota.get(2) || 0).isPartial).toBe(true);
  });

  it('Un solo cobro que salda una cuota y abona la siguiente se ve en las DOS filas', () => {
    const { dineroPorCuota, firstPeriodByPayment } = repartir([
      { id: 'cobro-grande', due_date: '2026-12-16', amount: 12975, principal_amount: 12975, interest_amount: 0, payment_date: '2026-12-02' },
    ]);

    expect(dineroPorCuota.get(1)).toBe(8175);
    expect(dineroPorCuota.get(2)).toBe(4800);
    // La fila #2 enseña su abono aunque NO haya un pago apuntado a ella
    expect(firstPeriodByPayment.get('cobro-grande')).toBe('2026-12-16');
    expect(fila(dineroPorCuota.get(2) || 0).remaining).toBe(3375);
  });

  it('Lo cobrado de más en la fecha de un cargo es dinero de cuotas, no se pierde', () => {
    // Un solo cobro el día del cargo: 2,500 del cargo y 8,175 de la cuota #1.
    const { chargePaidByDue, dineroPorCuota } = repartir([
      { id: 'todo-junto', due_date: '2026-12-05', amount: 10675, principal_amount: 10675, interest_amount: 0, payment_date: '2026-12-02' },
    ]);

    expect(chargePaidByDue.get('2026-12-05')).toBe(2500);
    expect(dineroPorCuota.get(1)).toBe(8175);
    expect(dineroPorCuota.get(2)).toBe(0);
  });

  it('Ninguna cuota cobra más de lo que vale y el dinero de cuotas cuadra al peso', () => {
    const pagos = [
      ...PAGOS_REPORTADOS,
      { id: 'otro', due_date: '2026-12-30', amount: 20000, principal_amount: 17000, interest_amount: 3000, payment_date: '2026-12-10' },
    ];
    const { dineroPorCuota, leftover } = repartir(pagos);

    let repartido = 0;
    for (const periodo of periodos) {
      const cobrado = dineroPorCuota.get(periodo.installmentNumber) || 0;
      expect(cobrado).toBeLessThanOrEqual(CUOTA + 0.005); // nunca más de lo que vale
      expect(cobrado).toBeGreaterThanOrEqual(0);
      repartido += cobrado;
    }

    // 8,175 + 4,800 + 20,000 de dinero de cuotas (los cargos cobran aparte)
    const dineroDeCuotas = 8175 + 4800 + 20000;
    expect(Math.round((repartido + leftover) * 100) / 100).toBe(dineroDeCuotas);
  });

  it('Un pago fallido o anulado no salda nada', () => {
    const { dineroPorCuota } = repartir([
      { id: 'fallido', due_date: '2026-12-16', amount: 8175, principal_amount: 8175, interest_amount: 0, payment_date: '2026-12-02', status: 'failed' },
      { id: 'anulado', due_date: '2026-12-16', amount: 8175, principal_amount: 8175, interest_amount: 0, payment_date: '2026-12-02', superseded_at: '2026-12-03' },
      { id: 'bueno', due_date: '2026-12-16', amount: 4800, principal_amount: 4800, interest_amount: 0, payment_date: '2026-12-02' },
    ]);

    expect(dineroPorCuota.get(1)).toBe(4800);
    expect(dineroPorCuota.get(2)).toBe(0);
  });

  it('Sin pagos, todas las cuotas salen pendientes y en blanco', () => {
    const { dineroPorCuota } = repartir([]);
    for (const periodo of periodos) {
      expect(dineroPorCuota.get(periodo.installmentNumber)).toBe(0);
      expect(fila(0).isPartial).toBe(false);
    }
  });
});
