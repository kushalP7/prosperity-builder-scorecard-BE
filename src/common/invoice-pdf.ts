import * as fs from 'fs';
import * as path from 'path';
// CommonJS-safe import (tsconfig has no esModuleInterop)
import PDFDocument = require('pdfkit');

export type InvoiceCompany = {
  name: string;
  addressLines: string[];
  email: string;
  phone?: string | null;
  taxId?: string | null;
};

export type InvoicePdfData = {
  orderNumber: string;
  /** Date the order was placed (shown as the invoice date). */
  issueDate: string;
  /** Set when the payment has been recorded. Renders the invoice as PAID. */
  paidOn?: string | null;
  paymentMethod?: string | null;
  paymentReference?: string | null;
  customerName: string;
  customerEmail: string;
  organization?: string | null;
  packageName: string;
  /** Total charged. VAT-inclusive, so the customer pays exactly this amount. */
  totalAmount: number;
  /** VAT rate in percent. 0 means no VAT is charged. */
  vatRatePercent: number;
  company: InvoiceCompany;
  /** Shown as the invoice number. Defaults to the order number (installments use e.g. ORD-2026-001-1). */
  invoiceNumber?: string;
  /** Set for an installment invoice: this invoice covers one scheduled payment of the order. */
  installment?: {
    label: string; // e.g. 'Installment 1 of 2'
    orderTotal: number;
    paidToDate: number;
    remaining: number;
  };
};

const BRAND_RED = '#B5111B';
const INK = '#111827';
const MUTED = '#64748B';
const RULE = '#E2E8F0';
const CARD_BG = '#F8FAFC';
const PAID_GREEN = '#047857';
const DUE_AMBER = '#B45309';
const DUE_BG = '#FFF7ED';
const DUE_BORDER = '#FED7AA';

function money(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function resolveLogoPath(): string | null {
  const local = path.resolve(process.cwd(), 'assets', 'logo.png');
  return fs.existsSync(local) ? local : null;
}

/**
 * Splits a VAT-inclusive total into net and VAT, rounding in cents so the
 * parts always add back up to the charged total.
 */
export function splitVat(total: number, ratePercent: number): { net: number; vat: number; total: number } {
  const totalCents = Math.round(Number(total || 0) * 100);
  const rate = Math.max(0, Number(ratePercent) || 0) / 100;
  const netCents = Math.round(totalCents / (1 + rate));
  return { net: netCents / 100, vat: (totalCents - netCents) / 100, total: totalCents / 100 };
}

function formatRate(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : rate.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/** Invoice PDF (Letter, one page). Generated on demand and attached to the order-confirmed email. */
export function buildInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margin: 54,
      info: {
        Title: `Invoice ${data.invoiceNumber || data.orderNumber}`,
        Author: data.company.name,
        Subject: `Invoice for ${data.packageName}`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = doc.page.margins.left;
    const R = doc.page.width - doc.page.margins.right;
    const W = R - L;
    const isPaid = Boolean(data.paidOn);
    const { net, vat, total } = splitVat(data.totalAmount, data.vatRatePercent);
    const rateLabel = formatRate(Math.max(0, Number(data.vatRatePercent) || 0));

    const smallLabel = (text: string, x: number, y: number, width: number, align: 'left' | 'right' = 'left') =>
      doc
        .fillColor(MUTED)
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .text(text, x, y, { width, align, characterSpacing: 0.6, lineBreak: false });

    // —— Header: logo (left), tagline (right, vertically centered on the logo, same as the emails) ——
    doc
      .fillColor(MUTED)
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text('PEOPLE  |  PLACES  |  PROGRESS', L, 68, { width: W, align: 'right', characterSpacing: 1.3, lineBreak: false });

    const logoPath = resolveLogoPath();
    if (logoPath) {
      try {
        doc.image(logoPath, L, 52, { height: 40 });
      } catch {
        doc.fillColor(BRAND_RED).font('Helvetica-Bold').fontSize(16).text('ROSE ASSOCIATES', L, 60);
      }
    } else {
      doc.fillColor(BRAND_RED).font('Helvetica-Bold').fontSize(16).text('ROSE ASSOCIATES', L, 60);
    }

    doc.moveTo(L, 112).lineTo(R, 112).lineWidth(2.5).strokeColor(BRAND_RED).stroke();
    doc.lineWidth(0.75); // thin borders for chip, cards and boxes below

    // —— Title row: INVOICE (left), invoice number and date (right) ——
    const titleY = 128;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(26).text('INVOICE', L, titleY, { lineBreak: false });

    const dateW = 110;
    const numW = 150;
    const dateX = R - dateW;
    const numX = dateX - 16 - numW;
    smallLabel('INVOICE NO.', numX, titleY + 2, numW, 'right');
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(data.invoiceNumber || data.orderNumber, numX, titleY + 14, {
      width: numW,
      align: 'right',
      lineBreak: false,
    });
    smallLabel('INVOICE DATE', dateX, titleY + 2, dateW, 'right');
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(data.issueDate, dateX, titleY + 14, {
      width: dateW,
      align: 'right',
      lineBreak: false,
    });

    // —— From / Bill to cards ——
    const cardY = 178;
    const cardGap = 16;
    const cardW = (W - cardGap) / 2;
    const pad = 14;
    const lineH = 13;

    const fromLines: string[] = [...data.company.addressLines];
    if (data.company.email) fromLines.push(data.company.email);
    if (data.company.phone) fromLines.push(data.company.phone);
    if (data.company.taxId) fromLines.push(`Tax ID: ${data.company.taxId}`);

    const billLines: string[] = [];
    if (data.organization?.trim()) billLines.push(data.organization.trim());
    if (data.customerEmail) billLines.push(data.customerEmail);

    const cardH = Math.max(78, 44 + Math.max(fromLines.length, billLines.length) * lineH + 10);

    const drawCard = (x: number, label: string, name: string, lines: string[]) => {
      doc.rect(x, cardY, cardW, cardH).fillAndStroke(CARD_BG, RULE);
      doc.rect(x, cardY, 3, cardH).fill(BRAND_RED);
      smallLabel(label, x + pad, cardY + 12, cardW - pad * 2);
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text(name, x + pad, cardY + 26, {
        width: cardW - pad * 2,
        height: 14,
        ellipsis: true,
      });
      let ly = cardY + 44;
      doc.font('Helvetica').fontSize(9.5);
      for (const line of lines) {
        doc.fillColor(INK).text(line, x + pad, ly, { width: cardW - pad * 2, height: 12, ellipsis: true });
        ly += lineH;
      }
    };
    drawCard(L, 'FROM', data.company.name, fromLines);
    drawCard(L + cardW + cardGap, 'BILL TO', data.customerName || 'Client', billLines);

    // —— Line items ——
    let y = cardY + cardH + 26;
    const headerH = 26;
    const rowH = 46;
    const amtColW = 120;
    doc.rect(L, y, W, headerH).fill(BRAND_RED);
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text('Description', L + 12, y + 9, { width: W - amtColW - 24, lineBreak: false })
      .text('Amount', R - amtColW - 12, y + 9, { width: amtColW, align: 'right', lineBreak: false });
    y += headerH;

    doc
      .fillColor(INK)
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .text(data.packageName || 'Package', L + 12, y + 10, { width: W - amtColW - 24, height: 14, ellipsis: true });
    doc
      .fillColor(MUTED)
      .font('Helvetica')
      .fontSize(8.5)
      .text(data.installment ? `Order ${data.orderNumber}  -  ${data.installment.label}`: `Order ${data.orderNumber}`, L + 12, y + 27, { width: W - amtColW - 24, lineBreak: false });
    doc
      .fillColor(INK)
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .text(money(net), R - amtColW - 12, y + 12, { width: amtColW, align: 'right', lineBreak: false });
    y += rowH;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(0.75).strokeColor(RULE).stroke();

    // —— Totals ——
    const totalsLabelX = R - 240;
    const totalsLabelW = 140;
    const totalsValueX = R - 112;
    const totalsValueW = 100;
    y += 14;

    const totalsRow = (label: string, value: string, opts: { bold?: boolean; color?: string; size?: number } = {}) => {
      doc
        .fillColor(opts.color || MUTED)
        .font(opts.bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(opts.size || 10)
        .text(label, totalsLabelX, y, { width: totalsLabelW, align: 'right', lineBreak: false });
      doc
        .fillColor(opts.color || INK)
        .font('Helvetica-Bold')
        .fontSize(opts.size || 10)
        .text(value, totalsValueX, y, { width: totalsValueW, align: 'right', lineBreak: false });
      y += opts.size && opts.size > 11 ? 24 : 17;
    };

    totalsRow('Subtotal (excl. VAT)', money(net));
    totalsRow(`VAT (${rateLabel}%)`, money(vat));
    y += 2;
    doc.rect(totalsLabelX - 12, y - 6, R - totalsLabelX + 12, 26).fill(CARD_BG);
    doc.rect(totalsLabelX - 12, y - 6, 3, 26).fill(BRAND_RED);
    y += 1;
    totalsRow('Total', money(total), { bold: true, color: INK, size: 13 });
    if (isPaid) {
      totalsRow('Amount paid', money(total), { bold: true, color: PAID_GREEN });
    } else {
      totalsRow('Amount due', money(total), { bold: true, color: BRAND_RED, size: 12 });
    }

    // —— Payment summary (paid) / payment instructions (unpaid) ——
    y += 16;
    if (isPaid) {
      // Label / value list inside a card. Values wrap instead of being cut off.
      const inst = data.installment;
      const rows: Array<[string, string]> = [['Paid on', data.paidOn as string]];
      if (!inst) rows.push(['Amount paid', money(total)]);
      if (data.paymentMethod) rows.push(['Payment method', data.paymentMethod]);
      if (data.paymentReference) rows.push(['Reference', data.paymentReference]);
      if (inst) {
        rows.push(['Order total', money(inst.orderTotal)]);
        rows.push(['Paid to date', money(inst.paidToDate)]);
      }
      const fullyPaid = !inst || inst.remaining <= 0;

      const labelW = 130;
      const valueW = W - pad * 2 - labelW;
      doc.font('Helvetica-Bold').fontSize(10);
      const rowHeights = rows.map(([, value]) => Math.max(15, doc.heightOfString(value, { width: valueW }) + 4));
      const headH = 30;
      const boxH = headH + rowHeights.reduce((a, b) => a + b, 0) + 6;

      doc.rect(L, y, W, boxH).fillAndStroke(CARD_BG, RULE);
      doc.rect(L, y, 3, boxH).fill(PAID_GREEN);
      smallLabel('PAYMENT SUMMARY', L + pad, y + 12, W / 2);
      doc
        .fillColor(PAID_GREEN)
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .text(fullyPaid ? 'PAID IN FULL' : 'INSTALLMENT PAID', L + W / 2, y + 11, { width: W / 2 - pad, align: 'right', lineBreak: false });
      doc.moveTo(L + pad, y + headH).lineTo(R - pad, y + headH).lineWidth(0.75).strokeColor(RULE).stroke();

      let ry = y + headH + 4;
      rows.forEach(([label, value], i) => {
        doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text(label, L + pad, ry + 3, { width: labelW, lineBreak: false });
        doc
          .fillColor(INK)
          .font('Helvetica-Bold')
          .fontSize(10)
          .text(value, L + pad + labelW, ry + 3, { width: valueW, align: 'right' });
        ry += rowHeights[i];
      });
      y += boxH + 20;
    } else {
      const boxH = 96;
      const mailTo = data.company.addressLines.length
        ? data.company.addressLines.join(', ')
        : `${data.company.name} - Attn: Accounts Receivable`;
      doc.roundedRect(L, y, W, boxH, 6).fillAndStroke(DUE_BG, DUE_BORDER);
      doc.fillColor(DUE_AMBER).font('Helvetica-Bold').fontSize(9.5).text('PAYMENT INSTRUCTIONS', L + pad, y + 12);
      doc
        .fillColor(INK)
        .font('Helvetica')
        .fontSize(9.5)
        .text(`Make checks payable to: ${data.company.name}`, L + pad, y + 30)
        .text(`Mail to: ${mailTo}`, L + pad, y + 45, { width: W - pad * 2 })
        .text(`Reference: ${data.orderNumber}`, L + pad, y + 66);
      y += boxH + 20;
    }

    // —— Note + footer (fixed positions at the bottom of the page) ——
    // The footer sits in the bottom margin, so drop it to avoid PDFKit adding a second page.
    doc.page.margins.bottom = 0;
    doc
      .fillColor(MUTED)
      .font('Helvetica')
      .fontSize(8.5)
      .text(
        isPaid
          ? data.installment && data.installment.remaining > 0
            ? `Thank you for your payment. The remaining balance of ${money(data.installment.remaining)} is due upon delivery of your report.`
            : 'Thank you for your business. Please keep this invoice for your records.'
          : 'Terms: Payment is due on receipt. Please quote the invoice number with your payment.',
        L,
        694,
        { width: W, align: 'center', lineBreak: false },
      );
    doc.moveTo(L, 716).lineTo(R, 716).lineWidth(0.75).strokeColor(RULE).stroke();

    const footerAddress = [data.company.name, ...data.company.addressLines].join('  ·  ');
    const footerContact = [data.company.email, data.company.phone, data.company.taxId ? `Tax ID ${data.company.taxId}` : null]
      .filter(Boolean)
      .join('  ·  ');
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text(footerAddress, L, 726, { width: W, height: 10, align: 'center', ellipsis: true });
    if (footerContact) doc.text(footerContact, L, 738, { width: W, height: 10, align: 'center', ellipsis: true });
    doc
      .fillColor(BRAND_RED)
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text('Rose Associates', L, 756, { width: W, align: 'center', lineBreak: false });

    doc.end();
  });
}
