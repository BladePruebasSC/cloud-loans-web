// ============================================================================
// LA FACTURA EN HOJA (A4/carta): UNA SOLA MAQUETACIÓN PARA TODA LA APLICACIÓN
// ============================================================================
// PEDIDO (2026-12-10): "además las facturas quiero que te inspires en este estilo, el del pdf"
// —una factura de PSeller—.
//
// De ese modelo se toma la forma, que es lo que hace que una factura se lea de un golpe:
//   · la empresa a la IZQUIERDA (nombre, RNC, dirección, teléfono, correo) y el DOCUMENTO a la
//     derecha, en su propio bloque: tipo de comprobante, número, fecha, NCF y vencimiento;
//   · debajo, dos paneles: a quién se le factura y en qué condiciones se vendió (forma de pago,
//     condición, vendedor);
//   · la tabla de renglones con su cabecera en banda y las cifras alineadas a la derecha;
//   · el cierre en dos mitades: a la izquierda las firmas ("Autorizado por", "Recibido por") y
//     el conteo de ítems; a la derecha los totales, con el TOTAL A PAGAR destacado.
//
// Y de paso se arregla lo que había: CADA pantalla escribía su propia factura a mano (el punto de
// venta una, el inventario otra), con su CSS y su orden de campos. La misma venta salía distinta
// según el botón, y un arreglo en una no llegaba a la otra. Aquí se arma una sola vez.
//
// El papel TÉRMICO (58/80 mm) no entra aquí: un ticket de 58 mm no puede llevar dos columnas ni
// paneles. Sigue con su plantilla, que para eso está pensada.

import type { InvoicePdfData } from './posInvoicePdf';

const round2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/** Texto que entra en el HTML. SIEMPRE por aquí: el nombre de un producto puede traer `<`. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (v: unknown): string =>
  `RD$${round2(v).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const cantidad = (v: unknown): string =>
  round2(v).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface InvoiceDocData extends InvoicePdfData {
  /** Línea al pie: quién generó la factura. */
  footerNote?: string;
}

/** Una fila "etiqueta · valor" de los bloques de datos. Vacía no se dibuja. */
const dato = (label: string, value: unknown): string => {
  const texto = String(value ?? '').trim();
  if (!texto) return '';
  return `<div class="dato"><span class="dato-et">${escapeHtml(label)}</span>`
    + `<span class="dato-val">${escapeHtml(texto)}</span></div>`;
};

/** Una fila de totales. */
const totalRow = (label: string, value: string, clase = ''): string =>
  `<div class="total-fila ${clase}"><span>${escapeHtml(label)}</span><span>${value}</span></div>`;

const CSS = `
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0; background: #fff; color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif;
    font-size: 11px; line-height: 1.35;
  }
  .factura { max-width: 820px; margin: 0 auto; }

  /* --- Cabecera: empresa a la izquierda, documento a la derecha --- */
  .cabecera { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; }
  .empresa-nombre { font-size: 19px; font-weight: 800; letter-spacing: -0.2px; }
  .empresa-legal { font-size: 11px; font-weight: 600; color: #374151; }
  .empresa-meta { font-size: 10.5px; color: #4b5563; }
  .documento { min-width: 250px; border: 1px solid #d1d5db; border-radius: 6px; overflow: hidden; }
  .doc-tipo {
    background: #111827; color: #fff; padding: 7px 10px;
    font-size: 13px; font-weight: 800; letter-spacing: 0.6px; text-align: center;
  }
  .doc-datos { padding: 6px 10px; }
  .doc-datos .dato { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; }
  .doc-datos .dato-et { font-size: 9px; text-transform: uppercase; letter-spacing: 0.4px; color: #6b7280; }
  .doc-datos .dato-val { font-size: 11px; font-weight: 700; text-align: right; }

  /* --- Paneles: cliente y condiciones --- */
  .partes { display: flex; gap: 12px; margin-top: 14px; }
  .panel { flex: 1; border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; }
  .panel-titulo {
    background: #f3f4f6; border-bottom: 1px solid #e5e7eb; padding: 4px 10px;
    font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #374151;
  }
  .panel-cuerpo { padding: 6px 10px; }
  .dato { display: flex; gap: 10px; padding: 1.5px 0; }
  .dato-et {
    min-width: 84px; font-size: 9px; text-transform: uppercase; letter-spacing: 0.4px;
    color: #6b7280; padding-top: 1px;
  }
  .dato-val { font-size: 11px; font-weight: 600; }

  /* --- Renglones --- */
  table.renglones { width: 100%; border-collapse: collapse; margin-top: 14px; }
  table.renglones thead th {
    background: #f3f4f6; border-top: 1px solid #111827; border-bottom: 1px solid #111827;
    padding: 5px 8px; font-size: 9px; font-weight: 800; text-transform: uppercase;
    letter-spacing: 0.5px; text-align: left; color: #111827;
  }
  table.renglones tbody td { padding: 6px 8px; border-bottom: 1px solid #e5e7eb; font-size: 11px; }
  table.renglones .num { text-align: right; white-space: nowrap; }
  table.renglones tbody tr:nth-child(even) td { background: #fafafa; }
  .renglon-nombre { font-weight: 600; }

  /* --- Cierre: firmas y totales --- */
  .cierre { display: flex; gap: 16px; margin-top: 14px; align-items: flex-start; }
  .cierre-izq { flex: 1; }
  .conteo { font-size: 10px; color: #4b5563; }
  .notas { margin-top: 8px; font-size: 10px; color: #374151; }
  .notas-et { font-weight: 800; text-transform: uppercase; font-size: 9px; letter-spacing: 0.4px; }
  .firmas { display: flex; gap: 18px; margin-top: 26px; }
  .firma { flex: 1; border-top: 1px solid #9ca3af; padding-top: 4px; font-size: 9.5px; color: #4b5563; text-align: center; }
  .totales { width: 290px; border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 10px; }
  .total-fila { display: flex; justify-content: space-between; gap: 12px; padding: 2.5px 0; font-size: 11px; }
  .total-fila.descuento span:last-child { color: #b91c1c; }
  .total-fila.gran-total {
    margin-top: 6px; padding: 7px 0 2px; border-top: 2px solid #111827;
    font-size: 13.5px; font-weight: 800;
  }
  .total-fila.suelta { color: #4b5563; font-size: 10.5px; }

  .pie { margin-top: 16px; padding-top: 8px; border-top: 1px solid #e5e7eb; text-align: center; font-size: 9.5px; color: #6b7280; }

  @media print {
    body { font-size: 10.5px; }
    table.renglones tbody tr { page-break-inside: avoid; }
  }
`;

/**
 * La factura en una hoja, lista para imprimir o guardar. Devuelve el documento HTML completo.
 */
export const buildInvoiceHtml = (data: InvoiceDocData): string => {
  const lineas = data.lines || [];
  const unidades = lineas.reduce((s, l) => s + (Number(l?.quantity) || 0), 0);
  const descuento = round2(data.discount || 0);
  const hayCambio = (Number(data.received) || 0) > 0.005;

  const renglones = lineas.map(l => {
    const pct = Number(l?.discountPercent) || 0;
    const cant = Number(l?.quantity) || 0;
    const importe = round2(l?.total);
    return `
            <tr>
              <td class="renglon-nombre">${escapeHtml(l?.name)}</td>
              <td class="num">${cantidad(cant)}</td>
              <td class="num">${money(l?.unitPrice)}</td>
              <td class="num">${pct > 0.005 ? `${pct.toFixed(2)}%` : '—'}</td>
              <td class="num">${money(importe)}</td>
            </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(data.docType || 'Factura')}${data.invoiceNumber ? ` ${escapeHtml(data.invoiceNumber)}` : ''}</title>
  <style>${CSS}</style>
</head>
<body>
  <div class="factura">
    <div class="cabecera">
      <div class="empresa">
        <div class="empresa-nombre">${escapeHtml(data.companyName || 'Factura')}</div>
        ${data.companyLegalName ? `<div class="empresa-legal">${escapeHtml(data.companyLegalName)}</div>` : ''}
        ${data.companyRnc ? `<div class="empresa-meta">RNC: ${escapeHtml(data.companyRnc)}</div>` : ''}
        ${data.companyAddress ? `<div class="empresa-meta">${escapeHtml(data.companyAddress)}</div>` : ''}
        ${data.companyPhone ? `<div class="empresa-meta">Tel.: ${escapeHtml(data.companyPhone)}</div>` : ''}
        ${data.companyEmail ? `<div class="empresa-meta">${escapeHtml(data.companyEmail)}</div>` : ''}
      </div>
      <div class="documento">
        <div class="doc-tipo">${escapeHtml(data.docType || 'FACTURA')}</div>
        <div class="doc-datos">
          ${dato('Factura No.', data.invoiceNumber)}
          ${dato('Fecha', data.dateLabel)}
          ${dato('Comprobante', data.number)}
          ${dato('Vence', data.dueDateLabel)}
        </div>
      </div>
    </div>

    <div class="partes">
      <div class="panel">
        <div class="panel-titulo">Facturado a</div>
        <div class="panel-cuerpo">
          ${dato('Cliente', data.customerName || 'Cliente General')}
          ${dato('RNC/Cédula', data.customerRnc)}
          ${dato('Código', data.customerCode)}
          ${dato('Teléfono', data.customerPhone)}
          ${dato('Dirección', data.customerAddress)}
        </div>
      </div>
      <div class="panel">
        <div class="panel-titulo">Datos de la venta</div>
        <div class="panel-cuerpo">
          ${dato('Forma de pago', data.paymentLabel)}
          ${dato('Condición', data.condition)}
          ${dato('Vendedor', data.seller)}
          ${dato('Vencimiento', data.dueDateLabel)}
        </div>
      </div>
    </div>

    <table class="renglones">
      <thead>
        <tr>
          <th>Descripción</th>
          <th class="num">Cant.</th>
          <th class="num">Precio</th>
          <th class="num">D%</th>
          <th class="num">Importe</th>
        </tr>
      </thead>
      <tbody>${renglones}
      </tbody>
    </table>

    <div class="cierre">
      <div class="cierre-izq">
        <div class="conteo">Ítems: ${cantidad(unidades)} · Renglones: ${lineas.length}</div>
        ${data.notes ? `<div class="notas"><span class="notas-et">Notas:</span> ${escapeHtml(data.notes)}</div>` : ''}
        <div class="firmas">
          <div class="firma">Autorizado por</div>
          <div class="firma">Recibido por</div>
        </div>
      </div>
      <div class="totales">
        ${descuento > 0.005 ? totalRow('Precio de lista', money(data.listBase || 0)) : ''}
        ${descuento > 0.005
          ? totalRow(`Descuento (${(Number(data.discountPercent) || 0).toFixed(2)}%)`, `- ${money(descuento)}`, 'descuento')
          : ''}
        ${totalRow('Sub-Total', money(data.base))}
        ${totalRow('ITBIS', money(data.tax))}
        ${totalRow('TOTAL A PAGAR', money(data.total), 'gran-total')}
        ${hayCambio ? totalRow('Recibido', money(data.received || 0), 'suelta') : ''}
        ${hayCambio ? totalRow('Cambio', money(data.change || 0), 'suelta') : ''}
      </div>
    </div>

    <div class="pie">
      Gracias por su preferencia${data.footerNote ? ` · ${escapeHtml(data.footerNote)}` : ''}
    </div>
  </div>
</body>
</html>`;
};
