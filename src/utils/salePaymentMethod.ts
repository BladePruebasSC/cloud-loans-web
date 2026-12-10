// ============================================================================
// LA FORMA DE PAGO DE UNA VENTA: la que se guarda y la que se enseña
// ============================================================================
// FALLO REPORTADO (2026-12-10): "las ventas hechas en el POS está marcando todas como efectivo;
// parece que al colocar 2 o más métodos de pago solo está poniendo efectivo".
//
// POR QUÉ. El punto de venta ya calculaba bien la forma de pago real ('mixed' cuando hay varias,
// 'financing' cuando se financia) y guardaba el reparto en `sales.payment_details`. Pero si la
// base rechazaba el insert —le falta alguna columna de la migración `20261118000000`, o su CHECK
// viejo no admite 'mixed'—, el reintento no solo quitaba las columnas nuevas: volvía a poner
// `payment_method` en
//
//     saleData.paymentMethod?.id || 'cash'
//
// y `saleData.paymentMethod` es el método único de antes de los pagos partidos, que hoy SIEMPRE
// vale `null` (lo dice su propio comentario: "mantener para compatibilidad"). O sea que el
// reintento marcaba EFECTIVO cualquier venta, cobrada como fuera.
//
// AQUÍ se decide con el dinero:
//   · lo que se guarda cuando la base acepta los valores nuevos: 'financing', 'mixed' o la forma
//     única del cobro;
//   · lo que se guarda cuando NO los acepta: la forma que más dinero puso —no 'cash' a ciegas—,
//     y el reparto completo escrito en las notas de la venta, que es una columna que toda base
//     tiene. Así la información no se pierde aunque falte la migración;
//   · lo que se enseña: con reparto, cada forma con su monto ("Efectivo RD$1,000.00 + Tarjeta
//     RD$4,000.00"), que es lo que hace falta para cuadrar la caja.

/** Las formas de pago en castellano, con las que llegaron en la migración 20261118000000. */
export const SALE_PAYMENT_METHOD_LABEL: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  transfer: 'Transferencia',
  check: 'Cheque',
  financing: 'Financiamiento',
  credit: 'Crédito',
  mixed: 'Pago mixto',
  other: 'Otro',
};

/** Las formas que admite una base SIN la migración `20261118000000`. */
const FORMAS_DE_SIEMPRE = new Set(['cash', 'card', 'transfer', 'check']);

const round2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

const money = (v: unknown) =>
  `RD$${round2(v).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** La forma de pago escrita en castellano. Sin valor, no se inventa ninguna. */
export const saleMethodLabel = (method: unknown): string => {
  const clave = String(method ?? '').trim().toLowerCase();
  if (!clave) return '—';
  return SALE_PAYMENT_METHOD_LABEL[clave] || String(method);
};

export interface SaleSplitLike {
  method?: { id?: string | null; name?: string | null; type?: string | null } | null;
  amount?: number | null;
}

/** Los cobros que de verdad llevan dinero (una fila en 0 es un renglón que nadie usó). */
export const realSplits = <T extends SaleSplitLike>(splits: T[] | null | undefined): T[] =>
  (splits || []).filter(s => (Number(s?.amount) || 0) > 0.005);

const methodOf = (split: SaleSplitLike | undefined): string =>
  String(split?.method?.id || split?.method?.type || '').trim().toLowerCase();

/** ¿La venta se financió? (El financiamiento manda sobre el resto: crea un préstamo.) */
export const hasFinancingSplit = (splits: SaleSplitLike[] | null | undefined): boolean =>
  realSplits(splits).some(s => String(s?.method?.type || s?.method?.id || '').toLowerCase() === 'financing');

/**
 * `sales.payment_method` cuando la base acepta los valores nuevos.
 *
 * `fallback` es para una venta sin reparto (ninguna fila con monto): se respeta lo que traiga el
 * módulo.
 */
export const saleMethodForSplits = (
  splits: SaleSplitLike[] | null | undefined,
  fallback = 'cash',
): string => {
  const cobros = realSplits(splits);
  if (hasFinancingSplit(cobros)) return 'financing';
  if (cobros.length > 1) return 'mixed';
  return methodOf(cobros[0]) || fallback;
};

/**
 * `sales.payment_method` cuando la base NO acepta 'mixed' ni 'financing': la forma que más
 * dinero puso, de las de siempre. Lo demás queda escrito en las notas (`mixedPaymentNote`).
 *
 * Una venta financiada se guarda como 'cash' + `sale_type = 'credit'`, como se hacía antes: es
 * lo único que el CHECK viejo admite.
 */
export const legacySaleMethodForSplits = (
  splits: SaleSplitLike[] | null | undefined,
  fallback = 'cash',
): string => {
  const cobros = realSplits(splits);
  if (cobros.length === 0) {
    const limpio = String(fallback || '').trim().toLowerCase();
    return FORMAS_DE_SIEMPRE.has(limpio) ? limpio : 'cash';
  }

  const candidatos = [...cobros]
    .filter(s => FORMAS_DE_SIEMPRE.has(methodOf(s)))
    .sort((a, b) => (Number(b?.amount) || 0) - (Number(a?.amount) || 0));

  return methodOf(candidatos[0]) || 'cash';
};

/**
 * El reparto escrito en una línea, para dejarlo en las notas de la venta cuando la base no puede
 * guardar `payment_details`. `null` cuando la venta se cobró con una sola forma.
 */
export const mixedPaymentNote = (splits: SaleSplitLike[] | null | undefined): string | null => {
  const cobros = realSplits(splits);
  if (cobros.length < 2) return null;
  const partes = cobros.map(s => `${saleMethodLabel(methodOf(s) || 'cash')} ${money(s.amount)}`);
  return `Pago mixto: ${partes.join(' + ')}`;
};

/** Junta las notas del cajero con la nota del reparto, sin dejar separadores sueltos. */
export const notesWithPaymentNote = (
  notes: string | null | undefined,
  nota: string | null,
): string | null => {
  const partes = [String(notes || '').trim(), String(nota || '').trim()].filter(Boolean);
  return partes.length > 0 ? partes.join(' · ') : null;
};

/**
 * La forma de pago de una venta EN CURSO (los pagos del cajón), para el recibo y la factura.
 *
 * El recibo enseñaba `saleData.paymentMethod?.name`, que hoy siempre es `null`: la factura decía
 * "Método de pago: —" aunque el cobro hubiera entrado en tarjeta. Con varias formas se enseña
 * cada una con su monto, que es lo que el cliente necesita ver.
 */
export const describeLiveSplits = (
  splits: Array<SaleSplitLike & { method?: { name?: string | null } | null }> | null | undefined,
  conMontos = true,
): string => {
  const cobros = realSplits(splits);
  if (cobros.length === 0) return '—';
  return cobros
    .map(s => {
      const nombre = String(s.method?.name || '').trim() || saleMethodLabel(methodOf(s) || 'cash');
      return conMontos && cobros.length > 1 ? `${nombre} ${money(s.amount)}` : nombre;
    })
    .join(' + ');
};

export interface StoredSplitLike {
  method?: string | null;
  label?: string | null;
  amount?: number | null;
}

export interface SaleForMethodLabel {
  payment_method?: string | null;
  payment_details?: StoredSplitLike[] | null;
  sale_type?: string | null;
}

/**
 * La forma de pago de una venta tal como debe leerse en pantalla, en la factura y en los
 * reportes: con su reparto cuando se cobró con varias.
 *
 * `conMontos = false` da solo los nombres ("Efectivo + Tarjeta"), para los sitios estrechos.
 */
export const describeSalePaymentMethod = (
  sale: SaleForMethodLabel | null | undefined,
  conMontos = true,
): string => {
  const partes = (sale?.payment_details || []).filter(p => (Number(p?.amount) || 0) > 0.005);
  if (partes.length > 1) {
    return partes
      .map(p => {
        const nombre = String(p?.label || '').trim() || saleMethodLabel(p?.method || 'cash');
        return conMontos ? `${nombre} ${money(p?.amount)}` : nombre;
      })
      .join(' + ');
  }
  if (partes.length === 1 && !String(sale?.payment_method || '').trim()) {
    return String(partes[0]?.label || '').trim() || saleMethodLabel(partes[0]?.method || 'cash');
  }
  return saleMethodLabel(sale?.payment_method || 'cash');
};
