import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeController, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../../auth/decorators/public.decorator';
import { SkipThrottle } from '@nestjs/throttler';
import { SitemapService } from '../services/sitemap.service';

/**
 * Dynamic sitemap: static marketing routes + published CMS report slugs.
 * Writes XML via Express res so TransformInterceptor cannot JSON-wrap a Buffer.
 */
@ApiTags('Sitemap')
@ApiExcludeController()
@SkipThrottle()
@Controller()
export class SitemapController {
  constructor(private readonly sitemapService: SitemapService) {}

  @Public()
  @Get(['sitemap.xml', 'api/v1/sitemap.xml'])
  @ApiOperation({ summary: 'XML sitemap for search engines' })
  @ApiProduces('application/xml')
  async getSitemap(@Res() res: Response): Promise<void> {
    const xml = await this.sitemapService.buildXml();
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(xml);
  }
}
