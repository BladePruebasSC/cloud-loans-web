// ============================================================================
// LA EXTENSIÓN DE PLAZO: SIN CUOTAS NO SE GUARDA, Y CONGELA LOS PAGOS ANTERIORES
// ============================================================================
// DOS PEDIDOS (2026-12-02):
//
//   1. "en ese mismo módulo de extensión de plazo cambia que el botón guardar esté activo sin
//      haber hecho ningún cambio, esto está permitiendo que el usuario pueda guardar extensiones
//      con 0 plazos". Guardar una extensión de cero cuotas no alarga el préstamo, pero sí rehace
//      el reparto, reescribe el plazo y la fecha fin y descarta los abonos de las cuotas
//      pendientes: todo el daño, ninguna de las ventajas.
//
//   2. "también que después de una extensión de plazo que los pagos previos a esta modificación
//      no se puedan eliminar". La extensión rehace el tramo pendiente contando lo que esos pagos
//      dejaron cobrado —qué cuotas están saldadas, cuánto capital queda y entre cuántas cuotas se
//      reparte—, así que borrar uno después deja el préstamo repartido sobre un historial que ya
//      no existe. Es la misma regla que ya tenía el abono a capital.
import { describe, it, expect } from 'vitest';

import { isNoOpExtension } from '../loanRescheduling';
import { capitalPaymentLockFor, termExtensionLockFor } from '../capitalPaymentLock';

describe('una extensión de 0 cuotas no se puede guardar', () => {
  it('Cero, vacío o nada: no es un cambio', () => {
    expect(isNoOpExtension(0)).toBe(true);
    expect(isNoOpExtension('')).toBe(true);
    expect(isNoOpExtension('0')).toBe(true);
    expect(isNoOpExtension(null)).toBe(true);
    expect(isNoOpExtension(undefined)).toBe(true);
    expect(isNoOpExtension('tres')).toBe(true); // lo que no es un número tampoco agrega cuotas
  });

  it('Una cuota en adelante sí es un cambio', () => {
    expect(isNoOpExtension(1)).toBe(false);
    expect(isNoOpExtension('2')).toBe(false);  // el formulario guarda lo que se escriba
    expect(isNoOpExtension(12)).toBe(false);
  });

  it('Ni los negativos ni las fracciones cuelan por cuotas', () => {
    expect(isNoOpExtension(-3)).toBe(true);
    expect(isNoOpExtension(0.9)).toBe(true);   // media cuota no es una cuota
    expect(isNoOpExtension(1.9)).toBe(false);  // una y pico sí agrega una
  });
});

// 2 dic de 2026, 2:00 PM en Santo Domingo (UTC−4)
const EXTENSION = { created_at: '2026-12-02T18:00:00.000Z' };

describe('una extensión de plazo congela los pagos anteriores', () => {
  it('EL PEDIDO: un pago de un día anterior ya no se puede eliminar', () => {
    const pago = { created_at: '2026-11-28T14:00:00.000Z', payment_date: '2026-11-28' };
    const bloqueo = termExtensionLockFor(pago, [EXTENSION]);

    expect(bloqueo.locked).toBe(true);
    expect(bloqueo.termExtensionDay).toBe('2026-12-02'); // se dice de qué extensión se trata
  });

  it('Un pago REGISTRADO DESPUÉS se elimina como cualquier otro', () => {
    // No entró en el reparto de la extensión, así que quitarlo no descuadra nada.
    expect(termExtensionLockFor({ created_at: '2026-12-02T19:30:00.000Z' }, [EXTENSION]).locked).toBe(false);
    expect(termExtensionLockFor({ created_at: '2026-12-05T13:00:00.000Z' }, [EXTENSION]).locked).toBe(false);
  });

  it('Mismo día: manda la hora, pero solo si las dos salen del reloj de la base', () => {
    // Las 12:00 PM del mismo día, antes de la extensión de las 2:00 PM.
    expect(termExtensionLockFor({ created_at: '2026-12-02T16:00:00.000Z' }, [EXTENSION]).locked).toBe(true);

    // El navegador escribió la hora en la zona del equipo: no se puede demostrar que sea
    // anterior, así que NO se bloquea (un bloqueo de más deja al usuario sin salida, y el
    // histórico sigue protegido por "solo se puede eliminar el último pago").
    const soloDelNavegador = { payment_time_local: '2026-12-02T12:00:00.000Z', payment_date: '2026-12-02' };
    expect(termExtensionLockFor(soloDelNavegador, [EXTENSION]).locked).toBe(false);
  });

  it('Sin extensiones, o con una sin fecha, no se bloquea nada', () => {
    const pago = { created_at: '2026-11-28T14:00:00.000Z' };
    expect(termExtensionLockFor(pago, []).locked).toBe(false);
    expect(termExtensionLockFor(pago, null).locked).toBe(false);
    expect(termExtensionLockFor(pago, [{ created_at: null }]).locked).toBe(false);
  });

  it('Un pago sin ningún sello de tiempo no se bloquea', () => {
    expect(termExtensionLockFor({}, [EXTENSION]).locked).toBe(false);
    expect(termExtensionLockFor(null, [EXTENSION]).locked).toBe(false);
  });

  it('Con varias extensiones basta con que una sea posterior al pago', () => {
    const extensiones = [
      { created_at: '2026-11-20T18:00:00.000Z' }, // anterior al pago
      EXTENSION,                                  // posterior: esta es la que bloquea
    ];
    const pago = { created_at: '2026-11-28T14:00:00.000Z' };
    expect(termExtensionLockFor(pago, extensiones).termExtensionDay).toBe('2026-12-02');
  });

  it('Un pago REGISTRADO después pero con fecha de cobro anterior se elimina', () => {
    // FALLO REPORTADO (2026-12-08): "los pagos que se realizan después de actualización de
    // capital o extensión entonces no permite eliminarlos... el problema puede ser que los pagos
    // no tienen horas". El cobro es del 28 de noviembre pero se anotó el 3 de diciembre, DESPUÉS
    // de la extensión: `payment_date` decía 28-nov y el pago quedaba bloqueado sin estarlo.
    const pago = { created_at: '2026-12-03T14:00:00.000Z', payment_date: '2026-11-28' };
    expect(termExtensionLockFor(pago, [EXTENSION]).locked).toBe(false);
    expect(capitalPaymentLockFor(pago, [EXTENSION]).locked).toBe(false);
  });

  it('Un pago SIN hora no se bloquea: no hay forma de saber qué fue antes', () => {
    // Solo el día del cobro, que lo escribe el usuario: no dice cuándo entró el pago.
    const soloElDiaDelCobro = { payment_date: '2026-11-28' };
    expect(termExtensionLockFor(soloElDiaDelCobro, [EXTENSION]).locked).toBe(false);
    expect(capitalPaymentLockFor(soloElDiaDelCobro, [EXTENSION]).locked).toBe(false);

    // Ni siquiera con la fecha del mismo día de la extensión.
    expect(termExtensionLockFor({ payment_date: '2026-12-02' }, [EXTENSION]).locked).toBe(false);
  });

  it('Con la hora de la base manda el instante, aunque sea el mismo día', () => {
    // Media hora DESPUÉS de la extensión: se elimina.
    expect(termExtensionLockFor({ created_at: '2026-12-02T18:30:00.000Z' }, [EXTENSION]).locked).toBe(false);
    // Media hora ANTES: no se elimina.
    expect(termExtensionLockFor({ created_at: '2026-12-02T17:30:00.000Z' }, [EXTENSION]).locked).toBe(true);
  });

  it('Con la hora del navegador se compara por día, y solo bloquea un día anterior', () => {
    const diaAnterior = { payment_time_local: '2026-12-01T16:00:00.000Z' };
    expect(termExtensionLockFor(diaAnterior, [EXTENSION]).locked).toBe(true);

    const mismoDia = { payment_time_local: '2026-12-02T16:00:00.000Z' };
    expect(termExtensionLockFor(mismoDia, [EXTENSION]).locked).toBe(false);

    const diaSiguiente = { payment_time_local: '2026-12-03T16:00:00.000Z' };
    expect(termExtensionLockFor(diaSiguiente, [EXTENSION]).locked).toBe(false);
  });

  it('El abono a capital sigue bloqueando igual que antes (misma comparación)', () => {
    // Las dos reglas comparten el cálculo: lo que bloquea una, bloquea la otra.
    const pago = { created_at: '2026-11-28T14:00:00.000Z' };
    expect(capitalPaymentLockFor(pago, [EXTENSION]).locked).toBe(true);
    expect(capitalPaymentLockFor(pago, [EXTENSION]).capitalPaymentDay).toBe('2026-12-02');
    expect(capitalPaymentLockFor({ created_at: '2026-12-03T14:00:00.000Z' }, [EXTENSION]).locked).toBe(false);
  });
});
