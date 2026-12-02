// ============================================================================
// LA CUOTA A MEDIAS: QUÉ SE ENSEÑA Y CUÁNDO QUEDA SALDADA
// ============================================================================
// DOS FALLOS REPORTADOS (2026-11-30), los dos sobre la misma cuota a medias:
//
//   1. "la de ver cuotas, por ejemplo, en pendientes, si había recibido un pago te decía cuánto
//      estaba pendiente con un color, como la de ver recibos; en ver recibos te decía no solo
//      cuánto faltaba sino cuánto se había abonado". La tabla decidía UNA sola cosa —pagada o
//      no— así que una cuota con un abono encima salía "Pendiente", sin color y sin decir ni lo
//      que entró ni lo que falta. Y cada sitio tenía su tolerancia: 5 centavos en las cuotas y el
//      1% del monto en los cargos.
//
//   2. "algunas veces se realiza un pago y sigue diciendo que falta un monto aun cuando el pago
//      fue para completar". Un pago se daba por de CARGO solo de mirar su desglose: capital y
//      nada de interés. Pero el pago que COMPLETA una cuota parcial casi nunca lleva interés —el
//      parcial anterior ya lo cubrió—, así que caía en el montón de los cargos; y si ese día no
//      hay ningún cargo, ese montón no lo lee nadie: el dinero no se aplicaba y la cuota seguía
//      diciendo que faltaba justo lo que se acababa de pagar.
import { describe, it, expect } from 'vitest';
import { installmentProgress, installmentSplitProgress, TOLERANCIA_CENTAVOS } from '../installmentProgress';
import { computeInstallmentDues, type RawInstallment, type RawPayment } from '../installmentDues';

// La cuota quincenal del préstamo del reporte: 8,400 = 7,734.07 de capital + 665.93 de interés.
const CUOTA = 8400;
const CAPITAL = 7734.07;
const INTERES = 665.93;

const cuota = (n: number, due: string, over: Partial<RawInstallment> = {}): RawInstallment => ({
  id: `c${n}`,
  installment_number: n,
  due_date: due,
  principal_amount: CAPITAL,
  interest_amount: INTERES,
  total_amount: CUOTA,
  paid_amount: 0,
  is_paid: false,
  ...over,
});

const cargo = (n: number, due: string, monto: number): RawInstallment => ({
  id: `cargo${n}`,
  installment_number: n,
  due_date: due,
  principal_amount: monto,
  interest_amount: 0,
  total_amount: monto,
  paid_amount: 0,
  is_paid: false,
});

const fila = (rows: ReturnType<typeof computeInstallmentDues>, id: string) => {
  const r = rows.find(x => x.id === id);
  if (!r) throw new Error(`No salió la fila ${id}`);
  return r;
};

// ============================================================================
describe('Lo abonado y lo que falta de una cuota', () => {
  it('EL CASO DE LA PANTALLA: 8,400 con 5,000 encima es PARCIAL, y faltan 3,400', () => {
    const estado = installmentProgress(CUOTA, 5000);
    expect(estado.paid).toBe(5000);
    expect(estado.remaining).toBe(3400);
    expect(estado.isPartial).toBe(true);
    expect(estado.isPaid).toBe(false);
  });

  it('Cobrada entera: no falta nada y no es parcial', () => {
    const estado = installmentProgress(CUOTA, CUOTA);
    expect(estado.remaining).toBe(0);
    expect(estado.isPaid).toBe(true);
    expect(estado.isPartial).toBe(false);
  });

  it('Sin nada cobrado no es parcial: está pendiente y falta todo', () => {
    const estado = installmentProgress(CUOTA, 0);
    expect(estado.paid).toBe(0);
    expect(estado.remaining).toBe(CUOTA);
    expect(estado.isPartial).toBe(false);
    expect(estado.isPaid).toBe(false);
  });

  it('Unos centavos de menos son redondeo, no una deuda', () => {
    expect(installmentProgress(CUOTA, CUOTA - 0.03).isPaid).toBe(true);
    expect(installmentProgress(CUOTA, CUOTA - TOLERANCIA_CENTAVOS).isPaid).toBe(true);
    expect(installmentProgress(CUOTA, CUOTA - 0.06).isPaid).toBe(false);
  });

  it('400 pesos de menos NO son redondeo: el 1% de los cargos perdonaba eso', () => {
    // Un cargo de 50,000 con 49,600 cobrados se daba por "Pagado" y los 400 desaparecían.
    const estado = installmentProgress(50000, 49600);
    expect(estado.isPaid).toBe(false);
    expect(estado.isPartial).toBe(true);
    expect(estado.remaining).toBe(400);
  });

  it('De más también queda saldada, y no sobra "falta"', () => {
    const estado = installmentProgress(CUOTA, 10000);
    expect(estado.isPaid).toBe(true);
    expect(estado.remaining).toBe(0);
  });

  it('Una fila de monto 0 nunca se da por cobrada', () => {
    expect(installmentProgress(0, 0).isPaid).toBe(false);
    expect(installmentProgress(null, undefined).remaining).toBe(0);
    expect(installmentProgress(NaN, NaN).paid).toBe(0);
  });
});

// ============================================================================
describe('El pago que completa una cuota la cierra', () => {
  const PRIMER_ABONO: RawPayment = {
    amount: 5000, principal_amount: 4334.07, interest_amount: INTERES,
    due_date: '2027-01-11', payment_date: '2026-11-30',
  };
  /** El que completa: 3,400 de puro capital, porque el interés ya se cobró en el abono anterior. */
  const EL_QUE_COMPLETA: RawPayment = {
    amount: 3400, principal_amount: 3400, interest_amount: 0,
    due_date: '2027-01-11', payment_date: '2026-12-05',
  };

  it('EL CASO REPORTADO: tras completarla no falta nada', () => {
    const rows = computeInstallmentDues([cuota(2, '2027-01-11')], [PRIMER_ABONO, EL_QUE_COMPLETA]);
    const c2 = fila(rows, 'c2');
    expect(c2.paid).toBe(CUOTA);
    expect(c2.pending).toBe(0);      // antes: 3,400, justo lo que se acababa de pagar
    expect(c2.isPaid).toBe(true);
  });

  it('Un pago sin interés en un día sin cargos es dinero de CUOTA, no de cargo', () => {
    const rows = computeInstallmentDues([cuota(2, '2027-01-11')], [EL_QUE_COMPLETA]);
    const c2 = fila(rows, 'c2');
    expect(c2.paid).toBe(3400);      // antes: 0, el dinero no se aplicaba a nada
    expect(c2.pending).toBe(5000);
    expect(c2.isPaid).toBe(false);
  });

  it('Con el primer abono solo, la cuota queda a medias', () => {
    const rows = computeInstallmentDues([cuota(2, '2027-01-11')], [PRIMER_ABONO]);
    const c2 = fila(rows, 'c2');
    expect(c2.paid).toBe(5000);
    expect(c2.pending).toBe(3400);
  });

  it('Un pago fallido o anulado no cobra nada', () => {
    const fallido: RawPayment = { ...EL_QUE_COMPLETA, status: 'failed' };
    const anulado: RawPayment = { ...EL_QUE_COMPLETA, superseded_at: '2026-12-06T10:00:00Z' };
    expect(fila(computeInstallmentDues([cuota(2, '2027-01-11')], [PRIMER_ABONO, fallido]), 'c2').pending).toBe(3400);
    expect(fila(computeInstallmentDues([cuota(2, '2027-01-11')], [PRIMER_ABONO, anulado]), 'c2').pending).toBe(3400);
  });
});

// ============================================================================
describe('Cuando un cargo cae el mismo día que una cuota', () => {
  const CUOTA_Y_CARGO = [cargo(9, '2027-01-11', 2500), cuota(2, '2027-01-11')];

  it('El cargo cobra primero, hasta lo que vale, y el resto es de la cuota', () => {
    // Un solo cobro de 10,900 = 2,500 del cargo + 8,400 de la cuota, sin interés en el desglose.
    const pago: RawPayment = {
      amount: 10900, principal_amount: 10900, interest_amount: 0,
      due_date: '2027-01-11', payment_date: '2027-01-11',
    };
    const rows = computeInstallmentDues(CUOTA_Y_CARGO, [pago]);
    expect(fila(rows, 'cargo9').paid).toBe(2500);
    expect(fila(rows, 'cargo9').pending).toBe(0);
    expect(fila(rows, 'c2').paid).toBe(CUOTA);
    expect(fila(rows, 'c2').pending).toBe(0);
  });

  it('Un cargo a medias dice lo que le falta, y no le quita nada a la cuota', () => {
    const pago: RawPayment = {
      amount: 1000, principal_amount: 1000, interest_amount: 0,
      due_date: '2027-01-11', payment_date: '2027-01-11',
    };
    const rows = computeInstallmentDues(CUOTA_Y_CARGO, [pago]);
    expect(fila(rows, 'cargo9').paid).toBe(1000);
    expect(fila(rows, 'cargo9').pending).toBe(1500);
    expect(fila(rows, 'c2').paid).toBe(0);
    expect(fila(rows, 'c2').pending).toBe(CUOTA);
  });

  it('Dos cargos del mismo día cobran en orden, no a medias los dos', () => {
    const rows = computeInstallmentDues(
      [cargo(9, '2026-12-30', 2500), cargo(10, '2026-12-30', 2500)],
      [{ amount: 2500, principal_amount: 2500, interest_amount: 0, due_date: '2026-12-30', payment_date: '2026-12-30' }],
    );
    expect(fila(rows, 'cargo9').pending).toBe(0);
    expect(fila(rows, 'cargo10').pending).toBe(2500);
  });

  it('Y el pago de la CUOTA de ese día no se lo come el cargo', () => {
    // Con interés en el desglose se sabe que es de cuota: el cargo ni lo toca.
    const pagoDeCuota: RawPayment = {
      amount: CUOTA, principal_amount: CAPITAL, interest_amount: INTERES,
      due_date: '2027-01-11', payment_date: '2027-01-11',
    };
    const rows = computeInstallmentDues(CUOTA_Y_CARGO, [pagoDeCuota]);
    expect(fila(rows, 'c2').pending).toBe(0);
    expect(fila(rows, 'cargo9').pending).toBe(2500);
  });
});

// ============================================================================
// EL DESGLOSE DEL PAGO NO DECIDE SI LA CUOTA ESTÁ SALDADA
// ============================================================================
// FALLO REPORTADO (2026-12-02): "la tabla de amortización de recibos o estado de cuenta está
// dando problemas, cuando se completa un pago está marcando que faltan aun ya saldada la cuota.
// Como ves, la de ver cuota ya dice pagada (correcto) y la de ver recibos dice que aún faltan".
//
// La fila del estado de cuenta llegaba a contradecirse sola: "Abonado: RD$8,175.00" junto a
// "Falta: RD$394.27" en una cuota de RD$8,175.00. Lo pendiente se medía PARTE POR PARTE contra el
// desglose guardado en el pago, y lo que sobraba del capital no tapaba el hueco del interés.
describe('El estado de cuenta: el dinero manda, no el desglose', () => {
  // La cuota de la captura: 8,175 = 7,500 de capital + 675 de interés.
  const CAPITAL_CUOTA = 7500;
  const INTERES_CUOTA = 675;
  const MONTO_CUOTA = 8175;

  it('EL CASO DE LA CAPTURA: cobrada entera, no falta nada de ninguna parte', () => {
    // El pago quedó anotado como 7,894.27 de capital y 280.73 de interés —no calza con el
    // desglose de la cuota—, pero el dinero es 8,175: la cuota está saldada.
    const estado = installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, MONTO_CUOTA);
    expect(estado.isPaid).toBe(true);
    expect(estado.isPartial).toBe(false);
    expect(estado.remaining).toBe(0);
    expect(estado.remainingPrincipal).toBe(0);
    expect(estado.remainingInterest).toBe(0);   // antes: 394.27
    // Y lo abonado se enseña como lo reparte el sistema: primero el interés.
    expect(estado.interestPaid).toBe(INTERES_CUOTA);
    expect(estado.principalPaid).toBe(CAPITAL_CUOTA);
  });

  it('Una fila nunca puede decirse que no a sí misma', () => {
    // Pase lo que pase con el desglose, si está saldada no falta nada; y si falta, las partes
    // suman exactamente lo que falta.
    for (const cobrado of [0, 100, 675, 5000, 8174.97, 8175, 9000]) {
      const e = installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, cobrado);
      if (e.isPaid) {
        expect(e.remaining, `cobrado ${cobrado}`).toBe(0);
        expect(e.remainingPrincipal + e.remainingInterest, `cobrado ${cobrado}`).toBe(0);
      } else {
        expect(e.remainingPrincipal + e.remainingInterest, `cobrado ${cobrado}`).toBe(e.remaining);
      }
    }
  });

  it('A medias: el interés primero y el resto al capital', () => {
    const estado = installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, 5000);
    expect(estado.isPartial).toBe(true);
    expect(estado.interestPaid).toBe(675);
    expect(estado.principalPaid).toBe(4325);
    expect(estado.remainingInterest).toBe(0);
    expect(estado.remainingPrincipal).toBe(3175);
    expect(estado.remaining).toBe(3175);        // 8,175 − 5,000
  });

  it('Un abono que ni llega al interés deja el capital entero', () => {
    const estado = installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, 400);
    expect(estado.interestPaid).toBe(400);
    expect(estado.principalPaid).toBe(0);
    expect(estado.remainingInterest).toBe(275);
    expect(estado.remainingPrincipal).toBe(7500);
    expect(estado.remaining).toBe(7775);
  });

  it('Un cargo no tiene interés: todo lo cobrado es capital', () => {
    const estado = installmentSplitProgress(2500, 0, 1000);
    expect(estado.principalPaid).toBe(1000);
    expect(estado.interestPaid).toBe(0);
    expect(estado.remainingPrincipal).toBe(1500);
    expect(estado.isPartial).toBe(true);
  });

  it('Si la fila dice que la cuota vale otra cosa, manda la fila', () => {
    // La última cuota suele llevar el ajuste de centavos: el monto guardado es el que vale.
    const estado = installmentSplitProgress(CAPITAL_CUOTA, INTERES_CUOTA, 8100, 8100);
    expect(estado.expected).toBe(8100);
    expect(estado.isPaid).toBe(true);
    expect(estado.remaining).toBe(0);
  });
});
