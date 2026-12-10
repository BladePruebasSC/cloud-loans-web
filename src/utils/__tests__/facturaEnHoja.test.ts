// ============================================================================
// LA FACTURA EN HOJA: UNA SOLA MAQUETACIÓN
// ============================================================================
// PEDIDO (2026-12-10): "además las facturas quiero que te inspires en este estilo, el del pdf"
// —una factura de PSeller: la empresa a la izquierda y el documento a la derecha, dos bloques de
// datos, la tabla con su cabecera en banda y el cierre con las firmas a un lado y los totales al
// otro, con el TOTAL A PAGAR destacado—.
//
// Y de paso: cada pantalla escribía su propia factura a mano (el punto de venta una, el
// inventario otra), así que la misma venta salía distinta según el botón. Aquí se arma una vez.
import { describe, it, expect } from 'vitest';
import { buildInvoiceHtml, escapeHtml, type InvoiceDocData } from '../invoiceHtml';
import { invoiceLayout, type InvoicePdfData } from '../posInvoicePdf';

const VENTA: InvoiceDocData = {
  companyName: 'Omar Sales',
  companyLegalName: 'Omar Sales SRL',
  companyRnc: '026-0120769-5',
  companyAddress: 'Av Juan XXIII 57, San Martin, Higüey',
  companyPhone: '809-753-8953',
  companyEmail: 'ventas@omarsales.do',
  docType: 'FACTURA',
  invoiceNumber: '00000014',
  number: 'NCF: E310000000030',
  dateLabel: '10/12/2026 15:42',
  dueDateLabel: '09/01/2027',
  customerName: 'SH COMPUTERS',
  customerRnc: '1-30-80194-2',
  customerCode: '0001',
  customerPhone: '809-554-3052',
  customerAddress: 'Higüey, La Altagracia',
  seller: 'omar@empresa.do',
  condition: 'Crédito',
  paymentLabel: 'Efectivo RD$1,000.00 + Tarjeta RD$5,300.00',
  lines: [{
    name: 'Cerveza Leffe Rubia',
    quantity: 1,
    unitPrice: 6300,
    discountPercent: 0,
    total: 6300,
  }],
  listBase: 5338.98,
  discount: 0,
  discountPercent: 0,
  base: 5338.98,
  tax: 961.02,
  total: 6300,
};

/** Todo el texto de la maquetación del PDF, para buscar dentro sin importar la fila. */
const textoPdf = (data: InvoicePdfData) =>
  invoiceLayout(data, 'A4').rows.map(r => {
    if (r.kind === 'center' || r.kind === 'left') return r.text;
    if (r.kind === 'pair') return `${r.left} ${r.right}`;
    if (r.kind === 'cols') return r.cells.map(c => c.text).join(' ');
    return '';
  }).join('\n');

describe('la factura en hoja', () => {
  it('Lleva la empresa a la izquierda y el documento a la derecha', () => {
    const html = buildInvoiceHtml(VENTA);
    expect(html).toContain('Omar Sales');
    expect(html).toContain('Omar Sales SRL');
    expect(html).toContain('RNC: 026-0120769-5');
    expect(html).toContain('Tel.: 809-753-8953');
    expect(html).toContain('Factura No.');
    expect(html).toContain('00000014');
    expect(html).toContain('Comprobante');
    expect(html).toContain('NCF: E310000000030');
    expect(html).toContain('10/12/2026 15:42');
  });

  it('Lleva los dos bloques: a quién se factura y en qué condiciones', () => {
    const html = buildInvoiceHtml(VENTA);
    expect(html).toContain('Facturado a');
    expect(html).toContain('SH COMPUTERS');
    expect(html).toContain('1-30-80194-2');
    expect(html).toContain('809-554-3052');
    expect(html).toContain('Datos de la venta');
    expect(html).toContain('Efectivo RD$1,000.00 + Tarjeta RD$5,300.00');
    expect(html).toContain('Crédito');
    expect(html).toContain('omar@empresa.do');
    expect(html).toContain('09/01/2027');
  });

  it('Lleva el renglón, el conteo y el TOTAL A PAGAR', () => {
    const html = buildInvoiceHtml(VENTA);
    expect(html).toContain('Cerveza Leffe Rubia');
    expect(html).toContain('RD$6,300.00');
    expect(html).toContain('Sub-Total');
    expect(html).toContain('RD$5,338.98');
    expect(html).toContain('ITBIS');
    expect(html).toContain('RD$961.02');
    expect(html).toContain('TOTAL A PAGAR');
    expect(html).toContain('Renglones: 1');
    expect(html).toContain('Autorizado por');
    expect(html).toContain('Recibido por');
  });

  it('Con descuento dice de qué precio se partió; sin descuento no sale esa fila', () => {
    const rebajada = buildInvoiceHtml({
      ...VENTA, listBase: 105000, discount: 10500, discountPercent: 10, base: 94500, tax: 17010, total: 111510,
    });
    expect(rebajada).toContain('Precio de lista');
    expect(rebajada).toContain('RD$105,000.00');
    expect(rebajada).toContain('Descuento (10.00%)');
    expect(rebajada).toContain('- RD$10,500.00');

    expect(buildInvoiceHtml(VENTA)).not.toContain('Precio de lista');
    expect(buildInvoiceHtml(VENTA)).not.toContain('Descuento (');
  });

  it('El cambio solo sale cuando se recibió efectivo', () => {
    expect(buildInvoiceHtml(VENTA)).not.toContain('Cambio');
    const conCambio = buildInvoiceHtml({ ...VENTA, received: 7000, change: 700 });
    expect(conCambio).toContain('Recibido');
    expect(conCambio).toContain('RD$700.00');
  });

  it('Un dato vacío no deja una fila con la etiqueta sola', () => {
    const html = buildInvoiceHtml({
      ...VENTA,
      customerRnc: undefined, customerCode: undefined, customerPhone: undefined,
      customerAddress: undefined, dueDateLabel: undefined, number: undefined,
      companyLegalName: undefined, companyRnc: undefined,
    });
    expect(html).not.toContain('RNC/Cédula');
    expect(html).not.toContain('Comprobante');
    expect(html).not.toContain('Vencimiento');
    expect(html).not.toContain('RNC:');
    // Lo que sí hay, sigue estando.
    expect(html).toContain('SH COMPUTERS');
    expect(html).toContain('TOTAL A PAGAR');
  });

  it('El nombre de un producto con `<` no rompe la factura', () => {
    const html = buildInvoiceHtml({
      ...VENTA,
      lines: [{ ...VENTA.lines[0], name: 'Cable <USB> & "corto"' }],
      notes: "Nota con <script>alert('x')</script>",
    });
    expect(html).toContain('Cable &lt;USB&gt; &amp; &quot;corto&quot;');
    expect(html).not.toContain('<script>');
    expect(escapeHtml(`<a href="x">'y'</a>`))
      .toBe('&lt;a href=&quot;x&quot;&gt;&#39;y&#39;&lt;/a&gt;');
  });

  it('Es un documento HTML completo, listo para imprimir en A4', () => {
    const html = buildInvoiceHtml(VENTA);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('@page { size: A4;');
    expect(html.trim().endsWith('</html>')).toBe(true);
  });
});

describe('la misma factura, maquetada en PDF', () => {
  it('El PDF en hoja dice lo mismo que el HTML', () => {
    const texto = textoPdf(VENTA);
    expect(texto).toContain('Omar Sales');
    expect(texto).toContain('RNC: 026-0120769-5');
    expect(texto).toContain('FACTURA');
    expect(texto).toContain('Factura No.');
    expect(texto).toContain('SH COMPUTERS');
    expect(texto).toContain('Cerveza Leffe Rubia');
    expect(texto).toContain('TOTAL A PAGAR');
    expect(texto).toContain('Renglones: 1');
    expect(texto).toContain('Autorizado por');
  });

  it('La cabecera de la tabla va en banda y el total destacado', () => {
    const filas = invoiceLayout(VENTA, 'A4').rows;
    const banda = filas.find(r => r.kind === 'cols' && r.band);
    expect(banda && banda.kind === 'cols' && banda.cells.map(c => c.text)).toEqual(
      ['DESCRIPCIÓN', 'CANT.', 'PRECIO', 'D%', 'IMPORTE'],
    );
    const total = filas.find(r => r.kind === 'cols' && r.cells[0]?.text === 'TOTAL A PAGAR');
    expect(total && total.kind === 'cols' && total.bold).toBe(true);
  });

  it('El ticket térmico sigue en una sola columna', () => {
    const filas = invoiceLayout(VENTA, 'POS58').rows;
    // En 58 mm no hay tabla de cinco columnas: cada producto son dos renglones.
    expect(filas.some(r => r.kind === 'cols')).toBe(false);
    const texto = filas.map(r => (r.kind === 'center' || r.kind === 'left')
      ? r.text
      : r.kind === 'pair' ? `${r.left} ${r.right}` : '').join('\n');
    expect(texto).toContain('Omar Sales');
    expect(texto).toContain('PRODUCTOS');
    expect(texto).toContain('TOTAL');
  });
});
