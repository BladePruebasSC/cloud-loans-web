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
