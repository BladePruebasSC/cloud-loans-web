// ============================================================================
// CUÁNTO LLEVA COBRADO UNA CUOTA (o un cargo) Y CUÁNTO LE FALTA
// ============================================================================
// PEDIDO (2026-11-30): "la de ver cuotas, por ejemplo, en pendientes, si había recibido un pago
// te decía cuánto estaba pendiente con un color, como la de ver recibos; en ver recibos te decía
// no solo cuánto faltaba sino cuánto se había abonado".
//
// La tabla de "Ver Cuotas" decidía UNA sola cosa —si la cuota estaba pagada o no— y nada más: una
// cuota con un abono encima salía "Pendiente", sin color y sin decir ni lo que entró ni lo que
// falta. Y cada sitio ponía su propia tolerancia: 5 centavos para las cuotas, el 1% del monto
// para los cargos (en un cargo de 50,000 eso perdona 500 pesos).
//
// Aquí vive esa cuenta, una sola vez: lo cobrado, lo que falta, y si eso es "Pagada", "Parcial" o
// "Pendiente". La tolerancia es de CINCO CENTAVOS, que es redondeo, no una rebaja.

const round2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/** Redondeo de centavos. Más que esto no es redondeo: es dinero que falta. */
export const TOLERANCIA_CENTAVOS = 0.05;

export interface InstallmentProgress {
  /** Lo que vale la cuota o el cargo */
  expected: number;
  /** Lo que se le ha abonado */
  paid: number;
  /** Lo que falta para saldarla (0 si ya está) */
  remaining: number;
  isPaid: boolean;
  /** Tiene algo abonado, pero no alcanza */
  isPartial: boolean;
}

/**
 * El estado de una cuota según lo que vale y lo que se le ha cobrado.
 *
 * Una fila de monto 0 nunca se da por pagada: no hay nada que cobrar, pero tampoco se cobró.
 */
export const installmentProgress = (expected: unknown, paid: unknown): InstallmentProgress => {
  const vale = round2(expected);
  const cobrado = round2(paid);
  const isPaid = vale > 0 && cobrado + TOLERANCIA_CENTAVOS >= vale;
  const remaining = isPaid ? 0 : round2(Math.max(0, vale - cobrado));

  return {
    expected: vale,
    paid: cobrado,
    remaining,
    isPaid,
    isPartial: !isPaid && cobrado > 0.01,
  };
};

export interface InstallmentSplitProgress extends InstallmentProgress {
  /** De lo cobrado, lo que le tocó al capital */
  principalPaid: number;
  /** De lo cobrado, lo que le tocó al interés */
  interestPaid: number;
  remainingPrincipal: number;
  remainingInterest: number;
}

/**
 * Lo mismo, pero repartido entre el capital y el interés de la cuota.
 *
 * FALLO REPORTADO (2026-12-02): "cuando se completa un pago está marcando que faltan aun ya
 * saldada la cuota... la de ver cuota ya dice pagada (correcto) y la de ver recibos dice que aún
 * faltan". La fila del estado de cuenta llegaba a contradecirse: "Abonado: RD$8,175.00" y
 * "Falta: RD$394.27" sobre una cuota de RD$8,175.00.
 *
 * CAUSA: lo pendiente se medía PARTE POR PARTE contra el desglose GUARDADO en el pago. Un pago de
 * 8,175 anotado como 7,894.27 de capital y 280.73 de interés deja el capital cubierto de sobra y
 * el interés corto en 394.27, y lo que sobraba del capital no tapaba el hueco del interés. Ese
 * desglose se desvía con cualquier cosa —un abono a capital, un interés contado por días, una
 * cuota recalculada—, de ahí el "algunas veces".
 *
 * El desglose de un pago es contabilidad; lo que SALDA una cuota es el dinero. Así que aquí el
 * estado lo decide el dinero y el reparto se hace como en todo el sistema: primero el interés de
 * la cuota y el resto a su capital. Y si la cuota quedó saldada, no falta nada de ninguna de las
 * dos partes: una fila nunca puede decirse que no a sí misma.
 */
export const installmentSplitProgress = (
  expectedPrincipal: unknown,
  expectedInterest: unknown,
  paid: unknown,
  /** Lo que vale la cuota, si no es exactamente capital + interés (lo que diga la fila). */
  expectedTotal?: unknown,
): InstallmentSplitProgress => {
  const capital = round2(expectedPrincipal);
  const interes = round2(expectedInterest);
  const vale = (Number(expectedTotal) || 0) > 0.005 ? round2(expectedTotal) : round2(capital + interes);
  const base = installmentProgress(vale, paid);

  const interestPaid = Math.min(interes, base.paid);
  const principalPaid = Math.min(capital, round2(base.paid - interestPaid));

  return {
    ...base,
    principalPaid,
    interestPaid,
    remainingPrincipal: base.isPaid ? 0 : round2(Math.max(0, capital - principalPaid)),
    remainingInterest: base.isPaid ? 0 : round2(Math.max(0, interes - interestPaid)),
  };
};
