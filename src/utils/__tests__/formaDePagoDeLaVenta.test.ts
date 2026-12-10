// ============================================================================
// LA FORMA DE PAGO DE UNA VENTA
// ============================================================================
// FALLO REPORTADO (2026-12-10): "las ventas hechas en el POS está marcando todas como efectivo;
// parece que al colocar 2 o más métodos de pago solo está poniendo efectivo".
//
// El punto de venta calculaba bien la forma real ('mixed', 'financing') y guardaba el reparto en
// `payment_details`. Pero cuando la base rechazaba el insert —le falta la migración
// `20261118000000`, o su CHECK viejo no admite 'mixed'—, el reintento volvía a poner
// `saleData.paymentMethod?.id || 'cash'`, y ese campo es el método único de antes de los pagos
// partidos: hoy SIEMPRE vale `null`. Así que el reintento marcaba EFECTIVO cualquier venta.
import { describe, it, expect } from 'vitest';
import {
  describeLiveSplits, describeSalePaymentMethod, hasFinancingSplit, legacySaleMethodForSplits,
  mixedPaymentNote, notesWithPaymentNote, saleMethodForSplits, saleMethodLabel,
} from '../salePaymentMethod';

const EFECTIVO = { id: 'cash', name: 'Efectivo', type: 'cash' };
const TARJETA = { id: 'card', name: 'Tarjeta', type: 'card' };
const TRANSFERENCIA = { id: 'transfer', name: 'Transferencia', type: 'transfer' };
const FINANCIAMIENTO = { id: 'financing', name: 'Financiamiento', type: 'financing' };

describe('lo que se guarda en la venta', () => {
  it('Una sola forma se guarda con su nombre, no como efectivo', () => {
    expect(saleMethodForSplits([{ method: TARJETA, amount: 5000 }])).toBe('card');
    expect(saleMethodForSplits([{ method: TRANSFERENCIA, amount: 5000 }])).toBe('transfer');
    // EL CASO REPORTADO: la base sin la migración tampoco la marca efectivo.
    expect(legacySaleMethodForSplits([{ method: TARJETA, amount: 5000 }])).toBe('card');
  });

  it('EL CASO REPORTADO: dos formas se guardan como pago mixto', () => {
    const cobros = [{ method: EFECTIVO, amount: 1000 }, { method: TARJETA, amount: 4000 }];
    expect(saleMethodForSplits(cobros)).toBe('mixed');
    // Y si la base no admite 'mixed', la forma que MÁS dinero puso (antes: 'cash' a ciegas).
    expect(legacySaleMethodForSplits(cobros)).toBe('card');
    // El reparto completo queda escrito en las notas, que toda base tiene.
    expect(mixedPaymentNote(cobros)).toBe('Pago mixto: Efectivo RD$1,000.00 + Tarjeta RD$4,000.00');
  });

  it('Una venta financiada se guarda como financiamiento (y como efectivo donde no cabe)', () => {
    const cobros = [{ method: FINANCIAMIENTO, amount: 20000 }];
    expect(hasFinancingSplit(cobros)).toBe(true);
    expect(saleMethodForSplits(cobros)).toBe('financing');
    // El CHECK viejo solo admite efectivo/tarjeta/transferencia/cheque: 'financing' no cabe y el
    // `sale_type` ya dice 'credit'.
    expect(legacySaleMethodForSplits([])).toBe('cash');
  });

  it('Un renglón en 0 es un pago que el cajero agregó y no usó', () => {
    const cobros = [{ method: EFECTIVO, amount: 0 }, { method: TARJETA, amount: 5000 }];
    expect(saleMethodForSplits(cobros)).toBe('card');     // no es mixto: solo entró la tarjeta
    expect(mixedPaymentNote(cobros)).toBeNull();
    expect(legacySaleMethodForSplits(cobros)).toBe('card');
  });

  it('Sin cobros se respeta lo que traiga el módulo, y nunca un valor inventado', () => {
    expect(saleMethodForSplits([], 'transfer')).toBe('transfer');
    expect(legacySaleMethodForSplits([], 'transfer')).toBe('transfer');
    // 'mixed' no cabe en una base vieja: se guarda la forma de siempre.
    expect(legacySaleMethodForSplits([], 'mixed')).toBe('cash');
    expect(legacySaleMethodForSplits(null, undefined)).toBe('cash');
  });

  it('Las notas del cajero no se pierden al añadir el reparto', () => {
    expect(notesWithPaymentNote('Cliente pidió factura', 'Pago mixto: Efectivo RD$500.00 + Tarjeta RD$500.00'))
      .toBe('Cliente pidió factura · Pago mixto: Efectivo RD$500.00 + Tarjeta RD$500.00');
    expect(notesWithPaymentNote('', 'Pago mixto: X')).toBe('Pago mixto: X');
    expect(notesWithPaymentNote('Solo notas', null)).toBe('Solo notas');
    expect(notesWithPaymentNote(null, null)).toBeNull();
  });
});

describe('lo que se enseña en la factura y en la lista', () => {
  it('Una venta mixta enseña cada forma con su monto', () => {
    const venta = {
      payment_method: 'mixed',
      payment_details: [
        { method: 'cash', label: 'Efectivo', amount: 1000 },
        { method: 'card', label: 'Tarjeta', amount: 4000 },
      ],
    };
    expect(describeSalePaymentMethod(venta)).toBe('Efectivo RD$1,000.00 + Tarjeta RD$4,000.00');
    // En los sitios estrechos, solo los nombres.
    expect(describeSalePaymentMethod(venta, false)).toBe('Efectivo + Tarjeta');
  });

  it('Una venta de siempre enseña su forma, y "Pago mixto" ya no sale en inglés', () => {
    expect(describeSalePaymentMethod({ payment_method: 'card', payment_details: null })).toBe('Tarjeta');
    expect(describeSalePaymentMethod({ payment_method: 'mixed', payment_details: null })).toBe('Pago mixto');
    expect(saleMethodLabel('mixed')).toBe('Pago mixto');
    expect(saleMethodLabel('credit')).toBe('Crédito');
    expect(saleMethodLabel('financing')).toBe('Financiamiento');
    // Un valor desconocido se enseña tal cual: no se disfraza de efectivo.
    expect(saleMethodLabel('bitcoin')).toBe('bitcoin');
    expect(saleMethodLabel(null)).toBe('—');
  });

  it('El recibo del cobro en curso dice la forma de verdad, no un guion', () => {
    // ANTES: el recibo leía `saleData.paymentMethod?.name`, que hoy siempre es `null`, así que
    // la factura decía "Método de pago: —" aunque el cobro hubiera entrado en tarjeta.
    expect(describeLiveSplits([{ method: TARJETA, amount: 5000 }])).toBe('Tarjeta');
    expect(describeLiveSplits([{ method: EFECTIVO, amount: 1000 }, { method: TARJETA, amount: 4000 }]))
      .toBe('Efectivo RD$1,000.00 + Tarjeta RD$4,000.00');
    expect(describeLiveSplits([{ method: EFECTIVO, amount: 0 }])).toBe('—');
    expect(describeLiveSplits([])).toBe('—');
  });
});
