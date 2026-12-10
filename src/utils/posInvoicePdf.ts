// ============================================================================
// LA FACTURA DEL PUNTO DE VENTA, EN PDF DE VERDAD
// ============================================================================
// FALLO REPORTADO (2026-11-18): "cuando haces una venta en el POS y le das a descargar PDF se
// descarga un archivo HTML y no PDF".
//
// El botón decía "Descargar PDF" pero guardaba el HTML de la factura con extensión `.html`: se
// abría en el navegador, no servía para adjuntar ni para archivar.
//
// Aquí la factura se arma como PDF con jsPDF —texto de verdad, que se puede buscar y copiar, no
// una foto de la pantalla— en los tres formatos del punto de venta: A4, 80 mm y 58 mm.
//
// CÓMO: la MAQUETACIÓN (`invoiceLayout`) es una función pura que devuelve las filas y la altura
// de la página; el dibujo (`renderInvoicePdf`) solo las pinta. Así se puede probar que una
// factura de 58 mm con diez productos sale completa sin abrir un navegador, y que el papel
// térmico sale con la altura justa: el rollo no tiene páginas, se corta donde termina.

const round2 = (v: number) => Math.round((Number.isFinite(v) ? v : 0) * 100) / 100;

export type InvoiceFormat = 'A4' | 'POS80' | 'POS58';

export interface InvoicePdfLine {
  name: string;
  quantity: number;
  /** Precio por unidad REALMENTE cobrado, con ITBIS. */
  unitPrice: number;
  discountPercent?: number;
  /** Importe de la línea, con ITBIS. */
  total: number;
}

export interface InvoicePdfData {
  companyName: string;
  /** Razón social, cuando no es el nombre comercial. */
  companyLegalName?: string;
  /** RNC de la empresa que factura. */
  companyRnc?: string;
  companyAddress?: string;
  companyPhone?: string;
  companyEmail?: string;
  docType?: string;
  /** El comprobante, tal como se quiere enseñar (p. ej. "NCF: 01-0000000001"). */
  number?: string;
  /** Número de la factura, cuando es distinto del NCF. */
  invoiceNumber?: string;
  dateLabel: string;
  /** Vencimiento, en una venta a crédito. */
  dueDateLabel?: string;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  customerRnc?: string;
  /** Código del cliente en la empresa. */
  customerCode?: string;
  seller?: string;
  condition?: string;
  paymentLabel?: string;
  lines: InvoicePdfLine[];
  /** Precio de lista sin ITBIS (solo se enseña si hubo descuento). */
  listBase?: number;
  discount?: number;
  discountPercent?: number;
  base: number;
  tax: number;
  total: number;
  received?: number;
  change?: number;
  notes?: string;
}

export type InvoiceRow =
  | { kind: 'center'; text: string; size: number; bold?: boolean }
  | { kind: 'pair'; left: string; right: string; size: number; bold?: boolean; band?: boolean }
  | { kind: 'left'; text: string; size: number; bold?: boolean }
  | {
      kind: 'cols';
      cells: Array<{ text: string; x: number; align: 'left' | 'right' }>;
      size: number;
      bold?: boolean;
      /** Fondo gris detrás de la fila (la cabecera de la tabla y el total). */
      band?: boolean;
    }
  | { kind: 'rule'; dashed?: boolean }
  | { kind: 'gap'; height: number };

export interface InvoiceLayout {
  /** Ancho de la página, en mm. */
  pageWidth: number;
  /** Alto de la página, en mm. En papel térmico es el alto JUSTO del contenido. */
  pageHeight: number;
  margin: number;
  font: 'courier' | 'helvetica';
  thermal: boolean;
  rows: InvoiceRow[];
}

interface FormatSpec {
  pageWidth: number;
  margin: number;
  font: 'courier' | 'helvetica';
  thermal: boolean;
  /** Tamaños de letra: normal, pequeño y título. */
  size: number;
  small: number;
  title: number;
  /** Caracteres que caben en el nombre de un producto. */
  maxName: number;
  /** Alto de la hoja cuando es fija (A4). 0 = se mide por el contenido. */
  fixedHeight: number;
}

const FORMATS: Record<InvoiceFormat, FormatSpec> = {
  A4: { pageWidth: 210, margin: 15, font: 'helvetica', thermal: false, size: 10, small: 8, title: 16, maxName: 42, fixedHeight: 297 },
  POS80: { pageWidth: 80, margin: 3, font: 'courier', thermal: true, size: 8, small: 7, title: 11, maxName: 30, fixedHeight: 0 },
  POS58: { pageWidth: 58, margin: 2, font: 'courier', thermal: true, size: 7, small: 6, title: 9, maxName: 22, fixedHeight: 0 },
};

/** Alto de una fila de texto, en mm, a partir del tamaño de letra. */
const rowHeight = (row: InvoiceRow): number => {
  if (row.kind === 'gap') return row.height;
  if (row.kind === 'rule') return 1.6;
  // 1 pt = 0.3528 mm; se deja un 45% de aire entre renglones.
  return row.size * 0.3528 * 1.45;
};

/** El alto total que ocupan unas filas, en mm. */
export const rowsHeight = (rows: InvoiceRow[]): number =>
  Math.round(rows.reduce((h, r) => h + rowHeight(r), 0) * 100) / 100;

const money = (n: number): string =>
  (Number(n) || 0).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const cut = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;

/** Las filas de un ticket térmico: una sola columna, todo centrado o en pares. */
const thermalRows = (data: InvoicePdfData, f: FormatSpec): InvoiceRow[] => {
  const rows: InvoiceRow[] = [];

  // --- Encabezado ---
  rows.push({ kind: 'center', text: data.companyName || 'Factura', size: f.title, bold: true });
  if (data.companyRnc) rows.push({ kind: 'center', text: `RNC: ${data.companyRnc}`, size: f.small });
  if (data.companyAddress) rows.push({ kind: 'center', text: data.companyAddress, size: f.small });
  if (data.companyPhone) rows.push({ kind: 'center', text: `Tel: ${data.companyPhone}`, size: f.small });
  if (data.companyEmail) rows.push({ kind: 'center', text: data.companyEmail, size: f.small });
  rows.push({ kind: 'gap', height: 1.5 });
  rows.push({ kind: 'center', text: data.docType || 'FACTURA', size: f.size + 2, bold: true });
  if (data.invoiceNumber) rows.push({ kind: 'center', text: `Factura No. ${data.invoiceNumber}`, size: f.small });
  if (data.number) rows.push({ kind: 'center', text: data.number, size: f.small });
  rows.push({ kind: 'rule' });

  // --- Datos de la venta ---
  const dato = (left: string, value?: string | null) => {
    if (value === undefined || value === null || value === '') return;
    rows.push({ kind: 'pair', left, right: cut(String(value), f.maxName + 6), size: f.small });
  };
  dato('Fecha', data.dateLabel);
  dato('Cliente', data.customerName || 'Cliente General');
  dato('RNC/Cédula', data.customerRnc);
  dato('Teléfono', data.customerPhone);
  dato('Vendedor', data.seller);
  dato('Condición', data.condition);
  dato('Método de pago', data.paymentLabel);
  dato('Vence', data.dueDateLabel);
  rows.push({ kind: 'rule' });

  // --- Productos: el nombre y, debajo, "2 x 1,180.00 = 2,360.00". En 58 mm no caben cuatro
  // columnas sin que los números se pisen.
  rows.push({ kind: 'left', text: 'PRODUCTOS', size: f.small, bold: true });
  for (const l of data.lines) {
    const pct = Number(l.discountPercent) || 0;
    const nombre = pct > 0.005 ? `${cut(l.name, f.maxName - 6)} (-${pct.toFixed(0)}%)` : cut(l.name, f.maxName);
    rows.push({ kind: 'left', text: nombre, size: f.small });
    rows.push({
      kind: 'pair',
      left: `  ${l.quantity} x ${money(l.unitPrice)}`,
      right: money(l.total),
      size: f.small,
    });
  }
  rows.push({ kind: 'rule' });

  // --- Resumen. Con descuento se dice de qué precio se partió (2026-11-18). ---
  const descuento = round2(data.discount || 0);
  if (descuento > 0.005) {
    rows.push({ kind: 'pair', left: 'Precio de lista', right: money(data.listBase || 0), size: f.size });
    rows.push({
      kind: 'pair',
      left: `Descuento (${(Number(data.discountPercent) || 0).toFixed(2)}%)`,
      right: `- ${money(descuento)}`,
      size: f.size,
    });
  }
  rows.push({ kind: 'pair', left: 'Subtotal', right: money(data.base), size: f.size });
  rows.push({ kind: 'pair', left: 'ITBIS', right: money(data.tax), size: f.size });
  rows.push({ kind: 'rule' });
  rows.push({ kind: 'pair', left: 'TOTAL', right: money(data.total), size: f.size + 2, bold: true });

  if ((Number(data.received) || 0) > 0.005) {
    rows.push({ kind: 'pair', left: 'Recibido', right: money(data.received || 0), size: f.small });
    rows.push({ kind: 'pair', left: 'Cambio', right: money(data.change || 0), size: f.small });
  }

  if (data.notes) {
    rows.push({ kind: 'rule' });
    rows.push({ kind: 'left', text: 'Notas', size: f.small, bold: true });
    rows.push({ kind: 'left', text: cut(data.notes, f.maxName + 10), size: f.small });
  }

  rows.push({ kind: 'gap', height: 2 });
  rows.push({ kind: 'center', text: 'Gracias por su preferencia', size: f.small });
  return rows;
};

/**
 * Las filas de la factura en HOJA (A4).
 *
 * PEDIDO (2026-12-10): "las facturas quiero que te inspires en este estilo, el del pdf". De ese
 * modelo se toma la forma —la empresa a la izquierda y el documento a la derecha, dos bloques de
 * datos, la tabla con su cabecera en banda, y el cierre con las firmas a un lado y los totales
 * al otro, con el TOTAL A PAGAR destacado—. Es la misma maquetación que `buildInvoiceHtml`, para
 * que la factura que se imprime y la que se descarga sean la misma factura.
 */
const sheetRows = (data: InvoicePdfData, f: FormatSpec, right: number): InvoiceRow[] => {
  const content = f.pageWidth - f.margin * 2;
  const rows: InvoiceRow[] = [];
  const mitad = f.margin + content * 0.54;        // donde empieza la columna derecha
  const xValorIzq = f.margin + content * 0.17;    // valor del bloque izquierdo
  const xValorDer = mitad + content * 0.17;       // valor del bloque derecho

  // --- Cabecera: la empresa a la izquierda, el documento a la derecha ---
  rows.push({
    kind: 'cols', size: f.title, bold: true,
    cells: [
      { text: cut(data.companyName || 'Factura', 40), x: f.margin, align: 'left' },
      { text: data.docType || 'FACTURA', x: right, align: 'right' },
    ],
  });

  const empresa = [
    data.companyLegalName || '',
    data.companyRnc ? `RNC: ${data.companyRnc}` : '',
    data.companyAddress || '',
    data.companyPhone ? `Tel.: ${data.companyPhone}` : '',
    data.companyEmail || '',
  ].filter(Boolean);
  const documento: Array<[string, string]> = [
    ['Factura No.', String(data.invoiceNumber || '')],
    ['Fecha', String(data.dateLabel || '')],
    ['Comprobante', String(data.number || '')],
    ['Vence', String(data.dueDateLabel || '')],
  ].filter(([, v]) => !!v) as Array<[string, string]>;

  for (let i = 0; i < Math.max(empresa.length, documento.length); i++) {
    const cells: Array<{ text: string; x: number; align: 'left' | 'right' }> = [];
    if (empresa[i]) cells.push({ text: cut(empresa[i], 52), x: f.margin, align: 'left' });
    if (documento[i]) {
      cells.push({ text: documento[i][0], x: mitad + content * 0.18, align: 'left' });
      cells.push({ text: cut(documento[i][1], 26), x: right, align: 'right' });
    }
    if (cells.length > 0) rows.push({ kind: 'cols', size: f.small, cells });
  }
  rows.push({ kind: 'rule' });

  // --- Dos bloques: a quién se le factura y en qué condiciones ---
  const cliente: Array<[string, string]> = ([
    ['Cliente', data.customerName || 'Cliente General'],
    ['RNC/Cédula', data.customerRnc || ''],
    ['Código', data.customerCode || ''],
    ['Teléfono', data.customerPhone || ''],
    ['Dirección', data.customerAddress || ''],
  ] as Array<[string, string]>).filter(([, v]) => !!v);
  const venta: Array<[string, string]> = ([
    ['Forma de pago', data.paymentLabel || ''],
    ['Condición', data.condition || ''],
    ['Vendedor', data.seller || ''],
    ['Vencimiento', data.dueDateLabel || ''],
  ] as Array<[string, string]>).filter(([, v]) => !!v);

  rows.push({
    kind: 'cols', size: f.small, bold: true,
    cells: [
      { text: 'FACTURADO A', x: f.margin, align: 'left' },
      { text: 'DATOS DE LA VENTA', x: mitad, align: 'left' },
    ],
  });
  for (let i = 0; i < Math.max(cliente.length, venta.length); i++) {
    const cells: Array<{ text: string; x: number; align: 'left' | 'right' }> = [];
    if (cliente[i]) {
      cells.push({ text: cliente[i][0], x: f.margin, align: 'left' });
      cells.push({ text: cut(cliente[i][1], 30), x: xValorIzq, align: 'left' });
    }
    if (venta[i]) {
      cells.push({ text: venta[i][0], x: mitad, align: 'left' });
      cells.push({ text: cut(venta[i][1], 28), x: xValorDer, align: 'left' });
    }
    if (cells.length > 0) rows.push({ kind: 'cols', size: f.small, cells });
  }
  rows.push({ kind: 'gap', height: 2 });

  // --- Renglones: cabecera en banda ---
  const xCant = f.margin + content * 0.52;
  const xPrecio = f.margin + content * 0.68;
  const xDesc = f.margin + content * 0.82;
  rows.push({
    kind: 'cols', size: f.small, bold: true, band: true,
    cells: [
      { text: 'DESCRIPCIÓN', x: f.margin, align: 'left' },
      { text: 'CANT.', x: xCant, align: 'right' },
      { text: 'PRECIO', x: xPrecio, align: 'right' },
      { text: 'D%', x: xDesc, align: 'right' },
      { text: 'IMPORTE', x: right, align: 'right' },
    ],
  });
  for (const l of data.lines) {
    const pct = Number(l.discountPercent) || 0;
    rows.push({
      kind: 'cols', size: f.size,
      cells: [
        { text: cut(l.name, f.maxName), x: f.margin, align: 'left' },
        { text: String(l.quantity), x: xCant, align: 'right' },
        { text: money(l.unitPrice), x: xPrecio, align: 'right' },
        { text: pct > 0.005 ? `${pct.toFixed(2)}%` : '—', x: xDesc, align: 'right' },
        { text: money(l.total), x: right, align: 'right' },
      ],
    });
  }
  rows.push({ kind: 'rule' });

  // --- Cierre: el conteo y las firmas a la izquierda, los totales a la derecha ---
  const unidades = data.lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const total = (label: string, valor: string, bold = false, size = f.size) => {
    rows.push({
      kind: 'cols', size, bold,
      cells: [
        { text: label, x: mitad, align: 'left' },
        { text: valor, x: right, align: 'right' },
      ],
    });
  };

  rows.push({
    kind: 'cols', size: f.small,
    cells: [{
      text: `Ítems: ${round2(unidades).toLocaleString('es-DO')} · Renglones: ${data.lines.length}`,
      x: f.margin, align: 'left',
    }],
  });

  const descuento = round2(data.discount || 0);
  if (descuento > 0.005) {
    total('Precio de lista', money(data.listBase || 0));
    total(`Descuento (${(Number(data.discountPercent) || 0).toFixed(2)}%)`, `- ${money(descuento)}`);
  }
  total('Sub-Total', money(data.base));
  total('ITBIS', money(data.tax));
  total('TOTAL A PAGAR', money(data.total), true, f.size + 2);
  if ((Number(data.received) || 0) > 0.005) {
    total('Recibido', money(data.received || 0), false, f.small);
    total('Cambio', money(data.change || 0), false, f.small);
  }

  if (data.notes) {
    rows.push({ kind: 'gap', height: 2 });
    rows.push({ kind: 'left', text: `Notas: ${cut(data.notes, 90)}`, size: f.small });
  }

  rows.push({ kind: 'gap', height: 8 });
  rows.push({
    kind: 'cols', size: f.small,
    cells: [
      { text: 'Autorizado por ________________________', x: f.margin, align: 'left' },
      { text: 'Recibido por ________________________', x: mitad, align: 'left' },
    ],
  });
  rows.push({ kind: 'gap', height: 3 });
  rows.push({ kind: 'center', text: 'Gracias por su preferencia', size: f.small });

  return rows;
};

/**
 * Las filas de la factura y el tamaño de la página.
 *
 * En térmico cada producto ocupa DOS renglones porque en 58 mm no caben cuatro columnas sin que
 * los números se pisen. En hoja hay sitio para la tabla entera y para los bloques de datos.
 */
export const invoiceLayout = (data: InvoicePdfData, format: InvoiceFormat): InvoiceLayout => {
  const f = FORMATS[format] || FORMATS.A4;
  const content = f.pageWidth - f.margin * 2;
  const right = f.margin + content;
  const rows = f.thermal ? thermalRows(data, f) : sheetRows(data, f, right);

  // En papel térmico la página mide lo que mida la factura: el rollo se corta donde termina.
  const alto = f.fixedHeight > 0
    ? f.fixedHeight
    : Math.max(60, Math.ceil(rowsHeight(rows) + f.margin * 2));

  return {
    pageWidth: f.pageWidth,
    pageHeight: alto,
    margin: f.margin,
    font: f.font,
    thermal: f.thermal,
    rows,
  };
};

/** Nombre del archivo: `factura-<numero>-<fecha>.pdf`. */
export const invoiceFileName = (data: InvoicePdfData, todayIso: string): string => {
  const numero = String(data.number || '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');
  return `factura${numero ? `-${numero}` : ''}-${todayIso}.pdf`;
};

/**
 * Dibuja la factura. jsPDF se carga solo cuando hace falta (pesa, y la mayoría de las ventas no
 * se descargan).
 */
export const buildInvoicePdf = async (data: InvoicePdfData, format: InvoiceFormat) => {
  const layout = invoiceLayout(data, format);
  const { default: jsPDF } = await import('jspdf');

  const doc = new jsPDF({
    unit: 'mm',
    orientation: 'portrait',
    format: [layout.pageWidth, layout.pageHeight],
  });

  const content = layout.pageWidth - layout.margin * 2;
  const centro = layout.pageWidth / 2;
  const derecha = layout.margin + content;
  let y = layout.margin;

  for (const row of layout.rows) {
    const alto = rowHeight(row);
    // Una hoja fija (A4) se pasa de página cuando se llena; el rollo térmico nunca.
    if (!layout.thermal && y + alto > layout.pageHeight - layout.margin) {
      doc.addPage([layout.pageWidth, layout.pageHeight], 'portrait');
      y = layout.margin;
    }
    y += alto;

    if (row.kind === 'gap') continue;

    if (row.kind === 'rule') {
      doc.setDrawColor(120);
      doc.setLineWidth(0.2);
      doc.line(layout.margin, y - alto / 2, derecha, y - alto / 2);
      continue;
    }

    // La banda de la cabecera de la tabla: un fondo gris claro detrás de la fila.
    if ((row.kind === 'cols' || row.kind === 'pair') && row.band) {
      doc.setFillColor(238, 240, 243);
      doc.rect(layout.margin - 1, y - alto, content + 2, alto, 'F');
    }

    doc.setFont(layout.font, row.bold ? 'bold' : 'normal');
    doc.setFontSize(row.size);
    const base = y - row.size * 0.3528 * 0.35;

    if (row.kind === 'center') {
      doc.text(row.text, centro, base, { align: 'center' });
    } else if (row.kind === 'left') {
      doc.text(row.text, layout.margin, base);
    } else if (row.kind === 'pair') {
      doc.text(row.left, layout.margin, base);
      doc.text(row.right, derecha, base, { align: 'right' });
    } else {
      for (const cell of row.cells) {
        doc.text(cell.text, cell.x, base, { align: cell.align });
      }
    }
  }

  return doc;
};

/** Arma la factura y la descarga. */
export const downloadInvoicePdf = async (
  data: InvoicePdfData,
  format: InvoiceFormat,
  fileName?: string,
): Promise<void> => {
  const doc = await buildInvoicePdf(data, format);
  doc.save(fileName || invoiceFileName(data, new Date().toISOString().split('T')[0]));
};
