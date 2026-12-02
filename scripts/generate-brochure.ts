/**
 * Generates the Prosperity Builder Scorecard pricing brochure (A4, one page).
 *
 * Usage:
 *   npx ts-node scripts/generate-brochure.ts [output.pdf]
 *
 * Default output: ./Prosperity-Builder-Subscription-Scorecard-Brochure.pdf
 * Upload the result to S3 at BROCHURE_S3_KEY_DEFAULT (src/common/pricing-brochure.ts)
 * so inquiry emails link to the new version.
 *
 * Prices are set below. Keep them in line with System Settings > Plan Details.
 */
import * as fs from 'fs';
import * as path from 'path';
// CommonJS-safe import (tsconfig has no esModuleInterop)
import PDFDocument = require('pdfkit');

const INITIAL_PRICE = 15000;
const UPDATE_PRICE = 12000;
const MAX_UPDATES = 3;

const RED = '#C8102E';
const RED_DARK = '#A50D25';
const BLUE = '#1E4E9A';
const GREEN = '#047857';
const INK = '#111827';
const MUTED = '#4B5563';

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = 36;
const CONTENT_W = PAGE_W - M * 2;

type Doc = InstanceType<typeof PDFDocument>;

type Plan = {
  tag: string[];
  accent: string;
  tint: string;
  border: string;
  icon: (doc: Doc, cx: number, cy: number, color: string) => void;
  title: string;
  subtitle: string;
  description: string;
  features: string[];
  price: string;
  priceSuffix?: string;
  priceNote: string;
  badge: { text: string; color: string; bg: string; border: string };
};

function money(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function drawCheck(doc: Doc, x: number, y: number, color: string) {
  doc
    .save()
    .lineWidth(1.6)
    .lineCap('round')
    .lineJoin('round')
    .strokeColor(color)
    .moveTo(x, y + 4)
    .lineTo(x + 3, y + 7)
    .lineTo(x + 8.5, y)
    .stroke()
    .restore();
}

function barChartIcon(doc: Doc, cx: number, cy: number, color: string) {
  doc.save().lineWidth(1.6).strokeColor(color);
  doc.rect(cx - 9, cy - 1, 5, 9).stroke();
  doc.rect(cx - 2.5, cy - 5, 5, 13).stroke();
  doc.rect(cx + 4, cy - 9, 5, 17).stroke();
  doc.restore();
}

function calendarIcon(doc: Doc, cx: number, cy: number, color: string) {
  doc.save().lineWidth(1.6).strokeColor(color).fillColor(color);
  doc.roundedRect(cx - 10, cy - 8, 20, 18, 3).stroke();
  doc.moveTo(cx - 10, cy - 2).lineTo(cx + 10, cy - 2).stroke();
  doc.moveTo(cx - 5, cy - 11).lineTo(cx - 5, cy - 6).stroke();
  doc.moveTo(cx + 5, cy - 11).lineTo(cx + 5, cy - 6).stroke();
  for (const dx of [-5, 0, 5]) {
    for (const dy of [2, 6]) doc.circle(cx + dx, cy + dy, 1).fill();
  }
  doc.restore();
}

function drawSkyline(doc: Doc, x: number, baseY: number) {
  doc.save().strokeColor(RED).strokeOpacity(0.35).lineWidth(0.8);
  // Soft waves
  for (let i = 0; i < 4; i++) {
    const y = baseY - 40 - i * 6;
    doc
      .moveTo(x + 20, y + 20)
      .bezierCurveTo(x + 80, y - 6, x + 150, y + 26, x + 240, y - 12)
      .stroke();
  }
  doc.strokeOpacity(0.6);
  // Buildings: [dx, width, height]
  const buildings: [number, number, number][] = [
    [40, 22, 30],
    [66, 18, 44],
    [88, 26, 58],
    [118, 20, 40],
    [142, 30, 26],
    [176, 16, 34],
  ];
  for (const [dx, w, h] of buildings) {
    doc.rect(x + dx, baseY - h, w, h).stroke();
    for (let wy = baseY - h + 6; wy < baseY - 8; wy += 9) {
      for (let wx = x + dx + 4; wx < x + dx + w - 4; wx += 6) doc.rect(wx, wy, 2.5, 4).stroke();
    }
  }
  // Trees
  for (const tx of [20, 200, 222]) {
    doc.circle(x + tx, baseY - 12, 6).stroke();
    doc.moveTo(x + tx, baseY - 6).lineTo(x + tx, baseY).stroke();
  }
  doc.moveTo(x - 10, baseY).lineTo(x + 240, baseY).stroke();
  doc.restore();
}

function drawHeader(doc: Doc): number {
  const logo = path.resolve(process.cwd(), 'assets', 'logo.png');
  if (fs.existsSync(logo)) doc.image(logo, M, 26, { height: 42 });

  doc
    .font('Helvetica')
    .fontSize(10)
    .fillColor(INK)
    .text('PEOPLE   |   PLACES   |   PROGRESS', M, 42, { width: CONTENT_W, align: 'right', characterSpacing: 0.5 });

  doc.save().rect(M, 78, CONTENT_W, 2).fill(RED).restore();

  drawSkyline(doc, PAGE_W - M - 240, 196);

  doc.font('Helvetica-Bold').fontSize(26).fillColor(INK).text('Prosperity Builder Scorecard®', M, 104);
  doc.font('Helvetica-Bold').fontSize(16).fillColor(RED).text('Subscription Pricing Brochure', M, 138);
  doc.save().rect(M, 168, 40, 3).fill(RED).restore();

  doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text('Subscription Plans', M, 190);
  doc
    .font('Helvetica-Oblique')
    .fontSize(10.5)
    .fillColor(MUTED)
    .text("Choose the right plan to assess, track, and advance your community's prosperity over time.", M, 214, {
      width: CONTENT_W,
    });
  return 244;
}

/**
 * Draws the plan cards side by side between `y` and `bottom`. Sections are aligned across
 * cards, and the feature list is spaced out so every card is filled to its bottom edge.
 */
function drawPlanCards(doc: Doc, plans: Plan[], y: number, bottom: number) {
  const gap = 16;
  const pad = 20;
  const cardW = (CONTENT_W - gap * (plans.length - 1)) / plans.length;
  const inner = cardW - pad * 2;
  const h = bottom - y;

  const TITLE = 18.5;
  const SUB = 11;
  const DESC = 10.5;
  const PRICE = 28;
  const NOTE = 10.5;
  const BADGE = 8.5;
  const FEAT = 11;
  const ICON_R = 20;
  const bPadX = 10;
  const bPadY = 5;

  const maxOf = (fn: (p: Plan) => number) => Math.max(...plans.map(fn));
  const measure = (font: string, size: number, text: string, width: number, lineGap = 0) =>
    doc.font(font).fontSize(size).heightOfString(text, { width, lineGap });

  // Shared section heights so both cards line up.
  const headerH = ICON_R * 2;
  const titleH = maxOf((p) => measure('Helvetica-Bold', TITLE, p.title, inner));
  const subH = maxOf((p) => measure('Helvetica', SUB, p.subtitle, inner));
  const descH = maxOf((p) => measure('Helvetica', DESC, p.description, inner, 2));
  const noteH = maxOf((p) => measure('Helvetica', NOTE, p.priceNote, inner));
  // Pill chips: sized to their text. Both use one font size, shrunk (to 7pt min) so each fits on one line.
  const chipSize = Math.max(
    7,
    Math.min(
      BADGE,
      ...plans.map((p) => {
        doc.font('Helvetica-Bold').fontSize(BADGE);
        return (BADGE * (inner - bPadX * 2)) / (doc.widthOfString(p.badge.text) + 1);
      }),
    ),
  );
  const chip = (p: Plan) => {
    doc.font('Helvetica-Bold').fontSize(chipSize);
    const textW = Math.min(doc.widthOfString(p.badge.text) + 1, inner - bPadX * 2);
    const textH = doc.heightOfString(p.badge.text, { width: textW, lineGap: 1 });
    return { w: textW + bPadX * 2, h: textH + bPadY * 2, textW, textH };
  };
  const badgeH = maxOf((p) => chip(p).h);

  // Features use a fixed gap; leftover card height is shared across the section gaps instead.
  const FEAT_GAP = 10;
  const fw = inner - 20;
  const featTotal = maxOf(
    (p) => p.features.reduce((sum, f) => sum + measure('Helvetica', FEAT, f, fw), 0) + FEAT_GAP * (p.features.length - 1),
  );
  const BASE_GAPS = [pad + 4, 14, 16, 16, 16, 18];
  const fixedH =
    BASE_GAPS.reduce((a, b) => a + b, 0) +
    headerH +
    titleH + 4 + subH + 8 + descH +
    PRICE + 6 + noteH + 10 + badgeH +
    featTotal +
    pad;
  const extra = Math.max(0, (h - fixedH) / BASE_GAPS.length);
  const [gTop, gHeader, gDesc, gRule1, gBadge, gRule2] = BASE_GAPS.map((g) => g + extra);

  const rule = (x: number, ry: number, color: string) =>
    doc.save().strokeColor(color).lineWidth(0.8).moveTo(x + pad, ry).lineTo(x + cardW - pad, ry).stroke().restore();

  plans.forEach((plan, i) => {
    const x = M + i * (cardW + gap);
    const ix = x + pad;
    doc.save().roundedRect(x, y, cardW, h, 10).fillAndStroke(plan.tint, plan.border).restore();
    doc.save().roundedRect(x, y, cardW, 4, 2).fill(plan.accent).restore();

    // Icon + tag label
    let cy = y + gTop;
    doc.save().circle(ix + ICON_R, cy + ICON_R, ICON_R).fill('#FFFFFF').restore();
    plan.icon(doc, ix + ICON_R, cy + ICON_R, plan.accent);
    const tag = plan.tag.join(' ');
    const tagH = measure('Helvetica-Bold', 11, tag, inner - ICON_R * 2 - 12);
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor(plan.accent)
      .text(tag, ix + ICON_R * 2 + 12, cy + (headerH - tagH) / 2, { width: inner - ICON_R * 2 - 12, characterSpacing: 0.5 });
    cy += headerH + gHeader;

    // Title, subtitle, description
    doc.font('Helvetica-Bold').fontSize(TITLE).fillColor(INK).text(plan.title, ix, cy, { width: inner });
    cy += titleH + 4;
    doc.font('Helvetica').fontSize(SUB).fillColor(MUTED).text(plan.subtitle, ix, cy, { width: inner });
    cy += subH + 8;
    doc.font('Helvetica').fontSize(DESC).fillColor(MUTED).text(plan.description, ix, cy, { width: inner, lineGap: 2 });
    cy += descH + gDesc;
    rule(x, cy, plan.border);
    cy += gRule1;

    // Price (+ suffix on the same line), note, payment badge
    doc.font('Helvetica-Bold').fontSize(PRICE).fillColor(INK).text(plan.price, ix, cy, { lineBreak: false });
    if (plan.priceSuffix) {
      const pw = doc.widthOfString(plan.price);
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor(MUTED)
        .text(plan.priceSuffix, ix + pw + 6, cy + PRICE - 14, { lineBreak: false });
    }
    cy += PRICE + 6;
    doc.font('Helvetica').fontSize(NOTE).fillColor(MUTED).text(plan.priceNote, ix, cy, { width: inner });
    cy += noteH + 10;
    const c = chip(plan);
    const chipY = cy + (badgeH - c.h) / 2;
    doc
      .save()
      .lineWidth(0.8)
      .roundedRect(ix, chipY, c.w, c.h, Math.min(c.h / 2, 11))
      .fillAndStroke(plan.badge.bg, plan.badge.border)
      .restore();
    doc
      .font('Helvetica-Bold')
      .fontSize(chipSize)
      .fillColor(plan.badge.color)
      .text(plan.badge.text, ix + bPadX, chipY + bPadY + 1.5, { width: c.textW, lineGap: 1 });
    cy += badgeH + gBadge;
    rule(x, cy, plan.border);
    cy += gRule2;

    // Features
    const textH = plan.features.map((f) => measure('Helvetica', FEAT, f, fw));
    const fGap = FEAT_GAP;
    plan.features.forEach((f, k) => {
      drawCheck(doc, ix, cy + 2, plan.accent);
      doc.font('Helvetica').fontSize(FEAT).fillColor(INK).text(f, ix + 20, cy, { width: fw });
      cy += textH[k] + fGap;
    });
  });
}

function drawFooter(doc: Doc) {
  const top = PAGE_H - 70;
  doc.save();
  doc
    .moveTo(0, top + 10)
    .bezierCurveTo(PAGE_W * 0.3, top - 14, PAGE_W * 0.65, top + 26, PAGE_W, top - 4)
    .lineTo(PAGE_W, PAGE_H)
    .lineTo(0, PAGE_H)
    .closePath()
    .fill(RED);
  doc
    .moveTo(0, top + 22)
    .bezierCurveTo(PAGE_W * 0.35, top + 4, PAGE_W * 0.6, top + 36, PAGE_W, top + 12)
    .lineTo(PAGE_W, PAGE_H)
    .lineTo(0, PAGE_H)
    .closePath()
    .fill(RED_DARK);
  doc.restore();

  const ty = PAGE_H - 32;
  // Envelope icon
  doc.save().lineWidth(1).strokeColor('#FFFFFF');
  doc.rect(M, ty - 1, 14, 10).stroke();
  doc.moveTo(M, ty - 1).lineTo(M + 7, ty + 5).lineTo(M + 14, ty - 1).stroke();
  doc.restore();

  doc.font('Helvetica').fontSize(10).fillColor('#FFFFFF').text('For questions: info@roseassociates.com', M + 22, ty, {
    lineBreak: false,
  });
  doc.save().strokeColor('#FFFFFF').strokeOpacity(0.6).lineWidth(0.6);
  doc.moveTo(M + 240, ty + 5).lineTo(PAGE_W - M - 130, ty + 5).stroke();
  doc.restore();
  doc
    .font('Helvetica-Bold')
    .fontSize(10)
    .fillColor('#FFFFFF')
    .text('roseassociates.com', M, ty, { width: CONTENT_W, align: 'right', lineBreak: false });
}

export function buildBrochurePdf(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 0,
      info: {
        Title: 'Prosperity Builder Scorecard - Subscription Pricing Brochure',
        Author: 'Rose Associates',
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.rect(0, 0, PAGE_W, PAGE_H).fill('#FFFFFF');

    let y = drawHeader(doc);

    const plans: Plan[] = [
      {
        tag: ['BASELINE', 'ASSESSMENT'],
        accent: RED,
        tint: '#FDF3F4',
        border: '#F2C4CB',
        icon: barChartIcon,
        title: 'Scorecard Only',
        subtitle: '(1× Report)',
        description: 'Single project assessment, diagnostic data synthesis & verified PDF delivery.',
        features: [
          'Initial Virtual Scoping Call',
          'Intake Questionnaire (90+ Data Points)',
          'Certified Scorecard Report PDF',
          'Presentation / Consultation Visit',
          'Kathleen Rose, CCIM/CRE Seal',
        ],
        price: money(INITIAL_PRICE),
        priceNote: 'Single report',
        badge: {
          text: 'Two installments • half on order, half on report delivery',
          color: INK,
          bg: '#FFFFFF',
          border: '#E5E7EB',
        },
      },
      {
        tag: ['SUBSEQUENT', 'REPORTS'],
        accent: BLUE,
        tint: '#F1F6FD',
        border: '#C9DBF2',
        icon: calendarIcon,
        title: 'Scorecard Subscription',
        subtitle: `(Up to ${MAX_UPDATES} updates per initial report)`,
        description: 'Only after the initial report is ordered. The client chooses when to order each update.',
        features: [
          `Up to ${MAX_UPDATES} Update Reports`,
          'Virtual Alignment Call Per Cycle',
          'Recalibrated Intake Questionnaires',
          'Presentation / Consultation Visit Per Update',
          'Longitudinal Trend Benchmarks',
        ],
        price: money(UPDATE_PRICE),
        priceSuffix: 'per update',
        priceNote: `Up to ${MAX_UPDATES} updates per initial report`,
        badge: {
          text: 'Available after the initial report is published',
          color: GREEN,
          bg: '#ECFDF5',
          border: '#A7F3D0',
        },
      },
    ];

    // Cards fill the space between the intro and the footer wave, so the page has no empty band.
    drawPlanCards(doc, plans, y, PAGE_H - 100);

    drawFooter(doc);

    doc.end();
  });
}

if (require.main === module) {
  const out = path.resolve(process.cwd(), process.argv[2] || 'Prosperity-Builder-Subscription-Scorecard-Brochure.pdf');
  buildBrochurePdf()
    .then((buf) => {
      fs.writeFileSync(out, buf);
      console.log(`Brochure written to ${out}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
