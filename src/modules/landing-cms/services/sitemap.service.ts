import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LandingReportsService } from './landing-reports.service';

type SitemapPage = {
  path: string;
  changefreq: string;
  priority: string;
};

/** Public marketing routes (keep in sync with FE PUBLIC_ROUTE_SEO / robots Allow). */
const STATIC_PAGES: SitemapPage[] = [
  { path: '/', changefreq: 'weekly', priority: '1.0' },
  { path: '/about', changefreq: 'monthly', priority: '0.9' },
  { path: '/prosperity-builder-scorecard', changefreq: 'monthly', priority: '0.9' },
  { path: '/project-portfolio', changefreq: 'weekly', priority: '0.8' },
  { path: '/executive-analytics', changefreq: 'monthly', priority: '0.8' },
  { path: '/report', changefreq: 'weekly', priority: '0.8' },
  { path: '/luminaries-podcasts', changefreq: 'weekly', priority: '0.8' },
  { path: '/pdf-market-reports', changefreq: 'weekly', priority: '0.8' },
  { path: '/audio-podcasts', changefreq: 'weekly', priority: '0.8' },
  { path: '/additional-videos', changefreq: 'weekly', priority: '0.7' },
  { path: '/videos/all', changefreq: 'weekly', priority: '0.7' },
  { path: '/reports/all', changefreq: 'weekly', priority: '0.8' },
  { path: '/contact', changefreq: 'monthly', priority: '0.8' },
];

/** Fallback when SITEMAP_STATIC_LASTMOD is unset. Bump only when marketing pages actually change. */
const DEFAULT_STATIC_LASTMOD = '2026-03-04';

@Injectable()
export class SitemapService {
  constructor(
    private readonly reportsService: LandingReportsService,
    private readonly config: ConfigService,
  ) {}

  private siteUrl(): string {
    const raw =
      this.config.get<string>('SITEMAP_SITE_URL') ||
      this.config.get<string>('FRONTEND_URL') ||
      'https://roseassociates.com';
    return String(raw).replace(/\/+$/, '');
  }

  /**
   * Stable <lastmod> for STATIC_PAGES — never "today".
   * Prefer SITEMAP_STATIC_LASTMOD (YYYY-MM-DD); invalid/missing → DEFAULT_STATIC_LASTMOD.
   */
  private staticPagesLastmod(): string {
    const raw = String(this.config.get<string>('SITEMAP_STATIC_LASTMOD') || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const parsed = new Date(`${raw}T00:00:00.000Z`);
      if (!Number.isNaN(parsed.getTime())) return raw;
    }
    return DEFAULT_STATIC_LASTMOD;
  }

  private escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private formatDay(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private urlEntry(loc: string, lastmod: string, changefreq: string, priority: string): string {
    return [
      '  <url>',
      `    <loc>${this.escapeXml(loc)}</loc>`,
      `    <lastmod>${lastmod}</lastmod>`,
      `    <changefreq>${changefreq}</changefreq>`,
      `    <priority>${priority}</priority>`,
      '  </url>',
    ].join('\n');
  }

  async buildXml(): Promise<string> {
    const base = this.siteUrl();
    const staticLastmod = this.staticPagesLastmod();
    const parts: string[] = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ];

    for (const page of STATIC_PAGES) {
      const loc = page.path === '/' ? `${base}/` : `${base}${page.path}`;
      parts.push(this.urlEntry(loc, staticLastmod, page.changefreq, page.priority));
    }

    const reports = await this.reportsService.listPublishedForSitemap();
    for (const report of reports) {
      const loc = `${base}/report/${encodeURIComponent(report.slug)}`;
      parts.push(
        this.urlEntry(loc, this.formatDay(new Date(report.lastmod)), 'monthly', '0.7'),
      );
    }

    parts.push('</urlset>');
    return parts.join('\n') + '\n';
  }
}
