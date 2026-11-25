import { Controller, Get, Post, Put, Delete, Body, Param, ParseUUIDPipe, Query, UseInterceptors } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiBearerAuth } from '@nestjs/swagger';
import { LandingMediaService } from '../services/landing-media.service';
import { CreateLandingMediaDto } from '../dto/create-landing-media.dto';
import { UpdateLandingMediaDto } from '../dto/update-landing-media.dto';
import { Public } from '../../auth/decorators/public.decorator';
import { LandingPublicThrottle } from '../../../common/decorators/landing-throttle.decorator';
import { cleanLimit, cleanPage, cleanText, cleanYear } from '../../../common/utils/query-params';
import { LandingCacheInterceptor } from '../cache/landing-cache.interceptor';

@ApiTags('Landing CMS Media')
@UseInterceptors(LandingCacheInterceptor)
@Controller(['api/v1/landing-cms/media', 'landing-cms/media'])
export class LandingMediaController {
  constructor(private readonly mediaService: LandingMediaService) { }

  @Public()
  @LandingPublicThrottle()
  @Get()
  @ApiOperation({ summary: 'Get all media sphere items (public for landing page)' })
  @ApiQuery({ name: 'mediaType', required: false, description: 'Filter by media type (video, audio, document)' })
  @ApiQuery({ name: 'category', required: false, description: 'Filter by category' })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by status' })
  @ApiQuery({ name: 'featured', required: false, type: Boolean })
  @ApiQuery({ name: 'search', required: false, description: 'Search term' })
  @ApiQuery({ name: 'year', required: false, description: 'Filter by year' })
  @ApiQuery({ name: 'sortBy', required: false, description: 'Sort by field' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async findAll(
    @Query('mediaType') mediaType?: string,
    @Query('category') category?: string,
    @Query('status') status?: string,
    @Query('featured') featured?: string,
    @Query('search') search?: string,
    @Query('year') year?: string,
    @Query('sortBy') sortBy?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const featuredOnly = featured === 'true' ? true : featured === 'false' ? false : undefined;
    return this.mediaService.findAll({
      mediaType: cleanText(mediaType, 30),
      category: cleanText(category, 60),
      status: cleanText(status, 30),
      featured: featuredOnly,
      search: cleanText(search),
      year: cleanYear(year),
      sortBy: cleanText(sortBy, 30),
      page: cleanPage(page),
      limit: cleanLimit(limit),
    });
  }

  @Public()
  @LandingPublicThrottle()
  @Get(':id')
  @ApiOperation({ summary: 'Get media item by ID (public for landing page)' })
  async findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.mediaService.findOne(id);
  }

  @ApiBearerAuth()
  @Post()
  @ApiOperation({ summary: 'Create a new media sphere item' })
  async create(@Body() dto: CreateLandingMediaDto) {
    return this.mediaService.create(dto);
  }

  @ApiBearerAuth()
  @Put(':id')
  @ApiOperation({ summary: 'Update an existing media sphere item' })
  async update(@Param('id') id: string, @Body() dto: UpdateLandingMediaDto) {
    return this.mediaService.update(id, dto);
  }

  @ApiBearerAuth()
  @Delete(':id')
  @ApiOperation({ summary: 'Delete a media sphere item' })
  async remove(@Param('id') id: string) {
    return this.mediaService.remove(id);
  }
}
