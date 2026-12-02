import { ConfigService } from '@nestjs/config';
import type { InvoiceCompany } from './invoice-pdf';

/**
 * Invoice issuer details, read from env so finance can change them without a deploy.
 *
 *   INVOICE_COMPANY_NAME       default "Rose Associates Southeast, Inc."
 *   INVOICE_COMPANY_ADDRESS    lines separated by "|". default "P.O. Box 910|Davidson, NC 28036"
 *   INVOICE_COMPANY_EMAIL      default info@roseassociates.com
 *   INVOICE_COMPANY_PHONE      default (704) 896-0094
 *   INVOICE_COMPANY_TAX_ID     optional (EIN / VAT registration number)
 *   INVOICE_VAT_RATE_PERCENT   default 0. Prices are treated as VAT-inclusive.
 */
export function getInvoiceCompany(config: ConfigService): InvoiceCompany {
  const addressLines = String(config.get<string>('INVOICE_COMPANY_ADDRESS') || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    name: config.get<string>('INVOICE_COMPANY_NAME') || 'Rose Associates Southeast, Inc.',
    addressLines: addressLines.length ? addressLines : ['P.O. Box 910', 'Davidson, NC 28036'],
    email: config.get<string>('INVOICE_COMPANY_EMAIL') || 'info@roseassociates.com',
    phone: config.get<string>('INVOICE_COMPANY_PHONE') || '(704) 896-0094',
    taxId: config.get<string>('INVOICE_COMPANY_TAX_ID') || null,
  };
}

export function getInvoiceVatRatePercent(config: ConfigService): number {
  const raw = Number(config.get<string>('INVOICE_VAT_RATE_PERCENT') ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}
