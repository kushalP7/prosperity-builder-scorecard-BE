import { Controller, Get, Post, Put, Delete, Body, Param, ParseUUIDPipe, Query, UseInterceptors } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiBearerAuth } from '@nestjs/swagger';
import { LandingProjectsService } from '../services/landing-projects.service';
import { CreateLandingProjectDto } from '../dto/create-landing-project.dto';
import { UpdateLandingProjectDto } from '../dto/update-landing-project.dto';
import { Public } from '../../auth/decorators/public.decorator';
import { LandingPublicThrottle } from '../../../common/decorators/landing-throttle.decorator';
import { cleanLimit, cleanPage, cleanText, cleanYear } from '../../../common/utils/query-params';
import { LandingCacheInterceptor } from '../cache/landing-cache.interceptor';

@ApiTags('Landing CMS Projects')
@UseInterceptors(LandingCacheInterceptor)
@Controller(['api/v1/landing-cms/projects', 'landing-cms/projects'])
export class LandingProjectsController {
  constructor(private readonly projectsService: LandingProjectsService) {}

  @Public()
  @LandingPublicThrottle()
  @Get()
  @ApiOperation({ summary: 'Get all landing portfolio projects (public)' })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'featured', required: false, type: Boolean })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'sortBy', required: false })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async findAll(
    @Query('category') category?: string,
    @Query('status') status?: string,
    @Query('featured') featured?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const featuredOnly = featured === 'true' ? true : featured === 'false' ? false : undefined;
    return this.projectsService.findAll({
      category: cleanText(category, 60),
      status: cleanText(status, 30),
      featured: featuredOnly,
      search: cleanText(search),
      sortBy: cleanText(sortBy, 30),
      page: cleanPage(page),
      limit: cleanLimit(limit),
    });
  }

  @Public()
  @LandingPublicThrottle()
  @Get(':id')
  @ApiOperation({ summary: 'Get landing project by ID (public)' })
  async findById(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.projectsService.findById(id);
  }

  @ApiBearerAuth()
  @Post()
  @ApiOperation({ summary: 'Create a new landing portfolio project' })
  async create(@Body() dto: CreateLandingProjectDto) {
    return this.projectsService.create(dto);
  }

  @ApiBearerAuth()
  @Put(':id')
  @ApiOperation({ summary: 'Update an existing landing portfolio project' })
  async update(@Param('id') id: string, @Body() dto: UpdateLandingProjectDto) {
    return this.projectsService.update(id, dto);
  }

  @ApiBearerAuth()
  @Delete(':id')
  @ApiOperation({ summary: 'Delete a landing portfolio project' })
  async delete(@Param('id') id: string) {
    return this.projectsService.delete(id);
  }
}
