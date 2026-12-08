// ============================================================================
// QUÉ PAGOS NO SE PUEDEN ELIMINAR (abono a capital · extensión de plazo)
// ============================================================================
// LA REGLA (2026-10-19): "después de realizar el abono a capital no debe permitir eliminar pagos
// previos a este, pero lo demás debe trabajar como siempre".
//
// LA MISMA REGLA, PARA LA EXTENSIÓN DE PLAZO (2026-12-02): "después de una extensión de plazo que
// los pagos previos a esta modificación no se puedan eliminar". Una extensión rehace el tramo
// pendiente a partir de lo que esos pagos dejaron cobrado: cuántas cuotas están saldadas, cuánto
// capital queda y en cuántas cuotas se reparte. Borrar uno de ellos después deja el préstamo
// repartido sobre un historial que ya no existe.
//
// Un abono a capital se calcula sobre el capital que quedaba TRAS los pagos que había en ese
// momento: borrar uno de esos pagos dejaría el abono apoyado en un historial que ya no existe.
// Los pagos REGISTRADOS DESPUÉS del abono no entraron en esa cuenta, así que se eliminan como
// cualquier otro.
//
// FALLO REPORTADO (2026-10-19): "cuando haces un abono a capital ahora no te deja eliminar
// pagos, ni después del abono ni antes".
//
// POR QUÉ PASABA: se le preguntaba a la base por abonos con `created_at > instante del pago`, y
// ese "instante del pago" salía de la primera de tres columnas que trajera la fila:
//   · `created_at`          — lo pone la BASE, en UTC;
//   · `payment_time_local`  — lo escribe el NAVEGADOR (`new Date('2026-10-19T14:30:00')`, que se
//                             interpreta en la zona horaria del EQUIPO);
//   · `payment_date`        — una fecha suelta, sin hora, a la que se le ponía el final del día.
// Tres relojes distintos para la misma comparación. En un equipo que no esté en la hora de Santo
// Domingo, `payment_time_local` cae hasta cuatro horas por detrás del instante real, así que un
// abono ANTERIOR parecía posterior y el pago recién hecho no había forma de borrarlo.
//
// FALLO REPORTADO (2026-12-08): "los pagos que se realizan después de actualización de capital o
// extensión entonces no permite eliminarlos, recuerda que es solo los que están antes de este, el
// problema puede ser que los pagos no tienen horas, al no tener hora no sabe cuál fue antes o
// después".
//
// Esa era la causa, y estaba en qué sello de tiempo se usaba. Cuando el pago no traía ni
// `created_at` ni `payment_time_local`, se caía en `payment_date` —el DÍA DEL COBRO, que escribe
// el usuario en el formulario—. Y ese día no dice cuándo se registró el pago: un cobro de ayer
// anotado hoy lleva la fecha de ayer, así que parecía anterior al abono o a la extensión de hoy y
// quedaba bloqueado sin haberlo estado.
//
// CÓMO SE COMPARA AHORA. Solo cuentan los sellos de CUÁNDO SE REGISTRÓ el pago:
//   · `created_at` —el de la base, el mismo reloj que el del abono y el de la extensión—: se
//     comparan los dos instantes y punto. Es exacto incluso dentro del mismo día.
//   · si no hay, `payment_time_local` —el que escribe el navegador, otro reloj—: solo se puede
//     comparar por DÍA en Santo Domingo, y hace falta que el pago sea de un día ANTERIOR.
//   · si no hay ninguno de los dos, NO SE BLOQUEA: sin hora no hay forma de saber qué fue antes,
//     y `payment_date` no sirve para esto.
//
// Si no se puede demostrar que el pago es anterior, no se bloquea: un bloqueo de más deja al
// usuario sin salida, y el histórico sigue protegido por la otra regla, la de "solo se puede
// eliminar el último pago".

export interface PaymentForCapitalLock {
  /** Instante que pone la base al insertar. Es el que manda. */
  created_at?: string | null;
  /** Instante que escribe el navegador. Respaldo. */
  payment_time_local?: string | null;
  /**
   * Día del COBRO, sin hora, escrito por el usuario.
   *
   * NO se usa para decidir si un pago es anterior a un abono o a una extensión: un cobro de
   * ayer anotado hoy lleva la fecha de ayer y no tiene nada que ver con cuándo se registró.
   */
  payment_date?: string | null;
}

export interface CapitalPaymentForLock {
  created_at?: string | null;
}

export interface CapitalPaymentLock {
  /** El pago es anterior a un abono a capital: no se puede eliminar. */
  locked: boolean;
  /** Día del abono que lo bloquea (YYYY-MM-DD), para poder decirlo en pantalla. */
  capitalPaymentDay: string | null;
}

const SANTO_DOMINGO = 'America/Santo_Domingo';

// 'en-CA' da el día en formato YYYY-MM-DD, que es el que usa toda la aplicación.
const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SANTO_DOMINGO,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Día (YYYY-MM-DD) en Santo Domingo de un sello de tiempo o de una fecha suelta. */
export const santoDomingoDay = (value?: string | null): string | null => {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  // Una fecha suelta YA es un día: convertirla de zona horaria la correría 24 horas.
  const soloFecha = /^(\d{4}-\d{2}-\d{2})$/.exec(raw);
  if (soloFecha) return soloFecha[1];

  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    const recorte = raw.split('T')[0];
    return /^\d{4}-\d{2}-\d{2}$/.test(recorte) ? recorte : null;
  }
  return dayFormatter.format(new Date(ms));
};

/**
 * El sello de tiempo del pago que dice CUÁNDO SE REGISTRÓ, o `null` si no hay ninguno.
 *
 * `payment_date` queda fuera a propósito: es el día del cobro que escribe el usuario, no el
 * momento en que el pago entró al sistema (2026-12-08).
 */
export const paymentInstantValue = (p: PaymentForCapitalLock | null | undefined): string | null =>
  p?.created_at || p?.payment_time_local || null;

const msOf = (value?: string | null): number | null => {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : null;
};

/**
 * El día del primer hecho que deja a este pago "debajo", o `null` si no hay ninguno.
 *
 * Es la misma comparación para el abono a capital y para la extensión de plazo: los dos se
 * apoyan en el historial de pagos que había en su momento.
 */
const diaDelHechoQueBloquea = (
  payment: PaymentForCapitalLock | null | undefined,
  events: CapitalPaymentForLock[] | null | undefined,
): string | null => {
  // Cuándo se REGISTRÓ el pago. Sin este sello no hay nada que comparar: el día del cobro
  // (`payment_date`) lo escribe el usuario y no dice cuándo entró el pago al sistema.
  const registro = paymentInstantValue(payment);
  if (!registro) return null;

  const registroMs = msOf(payment?.created_at);  // solo el reloj de la BASE es comparable al del hecho
  const registroDay = santoDomingoDay(registro);

  for (const hecho of events || []) {
    const hechoDay = santoDomingoDay(hecho?.created_at);
    if (!hechoDay) continue;                     // Un hecho sin fecha no bloquea nada.

    const hechoMs = msOf(hecho?.created_at);
    if (registroMs !== null && hechoMs !== null) {
      // Los dos sellos salen del mismo reloj: se comparan al instante, exacto hasta el segundo.
      if (registroMs < hechoMs) return hechoDay;
      continue;
    }

    // Solo tenemos el sello del navegador: otro reloj, así que únicamente se puede comparar por
    // día, y hace falta que el pago sea de un día ANTERIOR. Dentro del mismo día no se bloquea:
    // no se puede demostrar cuál fue primero.
    if (registroDay && registroDay < hechoDay) return hechoDay;
  }

  return null;
};

/**
 * ¿Este pago quedó "debajo" de un abono a capital? Solo entonces no se puede eliminar.
 *
 * No consulta la base: recibe los abonos del préstamo ya leídos.
 */
export function capitalPaymentLockFor(
  payment: PaymentForCapitalLock | null | undefined,
  capitalPayments: CapitalPaymentForLock[] | null | undefined,
): CapitalPaymentLock {
  const capitalPaymentDay = diaDelHechoQueBloquea(payment, capitalPayments);
  return { locked: capitalPaymentDay !== null, capitalPaymentDay };
}

export interface TermExtensionLock {
  /** El pago es anterior a una extensión de plazo: no se puede eliminar. */
  locked: boolean;
  /** Día de la extensión que lo bloquea (YYYY-MM-DD), para poder decirlo en pantalla. */
  termExtensionDay: string | null;
}

/**
 * ¿Este pago es anterior a una EXTENSIÓN DE PLAZO? Entonces tampoco se puede eliminar.
 *
 * PEDIDO (2026-12-02): "después de una extensión de plazo que los pagos previos a esta
 * modificación no se puedan eliminar". La extensión rehace el tramo pendiente contando lo que
 * esos pagos dejaron cobrado —qué cuotas están saldadas, cuánto capital queda y entre cuántas
 * cuotas se reparte—, así que quitarles uno después descuadra todo el reparto. Los pagos
 * REGISTRADOS DESPUÉS de la extensión se eliminan como cualquier otro.
 *
 * No consulta la base: recibe las extensiones del préstamo ya leídas (las entradas de
 * `loan_history` con `change_type = 'term_extension'`).
 */
export function termExtensionLockFor(
  payment: PaymentForCapitalLock | null | undefined,
  termExtensions: CapitalPaymentForLock[] | null | undefined,
): TermExtensionLock {
  const termExtensionDay = diaDelHechoQueBloquea(payment, termExtensions);
  return { locked: termExtensionDay !== null, termExtensionDay };
}
