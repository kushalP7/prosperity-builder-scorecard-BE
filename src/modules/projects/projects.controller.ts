import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  ForbiddenException,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiQuery, ApiBearerAuth } from '@nestjs/swagger';
import { ProjectsService } from './projects.service';
import { CreateProjectDto, AssignSectionDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { UpdateProjectDataDto } from './dto/update-project-data.dto';
import { LicensedImportDto } from './dto/licensed-import.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@ApiTags('Projects')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/projects')
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) { }

  private isCustomer(role?: string) {
    const r = String(role || '').toLowerCase();
    return r === 'customer' || r === 'subscriber' || r === 'client_viewer' || r === 'viewer';
  }

  @Get()
  @ApiOperation({ summary: 'Get projects (clients: own projects only)' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by project status (e.g. PUBLISHED)' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({
    name: 'customerUserId',
    required: false,
    description: 'Staff only: filter projects owned by this client user id',
  })
  async findAll(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('customerUserId') customerUserId?: string,
  ) {
    const result = await this.projectsService.findAll({
      search,
      status,
      page: page !== undefined && page !== '' ? parseInt(page, 10) : undefined,
      limit: limit !== undefined && limit !== '' ? parseInt(limit, 10) : undefined,
      customerUserId: this.isCustomer(user?.role) ? user.id : customerUserId || undefined,
    });
    return { success: true, data: result };
  }

  @Post()
  @ApiOperation({ summary: 'Create a new project (clients: within package slot allowance)' })
  async create(
    @CurrentUser() user: { id: string; email?: string; role?: string; name?: string },
    @Body() dto: CreateProjectDto,
  ) {
    if (this.isCustomer(user?.role)) {
      const actor = { id: user.id, email: user.email, role: user.role };
      await this.projectsService.assertCustomerCanCreateProject(actor);
      const orderId = await this.projectsService.resolveOrderIdForCustomerCreate(
        actor,
        dto.orderId,
      );
      const project = await this.projectsService.create({
        ...dto,
        customerUserId: user.id,
        clientEmail: dto.clientEmail || user.email,
        orderId,
      });
      return { success: true, data: project };
    }
    const project = await this.projectsService.create(dto);
    return { success: true, data: project };
  }

  @Get(':id/initial-report/download')
  @ApiOperation({ summary: 'Download the initial scorecard PDF as an attachment (owner or staff)' })
  async downloadInitialReport(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Query('cycleId') cycleId: string | undefined,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.projectsService.getInitialReportPdf(id, user, cycleId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  }

  @Get(':id/detailed-report/download')
  @ApiOperation({ summary: 'Download the Prosperity Builder Scorecard® PDF as an attachment (owner or staff)' })
  async downloadDetailedReport(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Query('cycleId') cycleId: string | undefined,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.projectsService.getDetailedReportPdf(id, user, cycleId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  }

  @Get(':id/cycles/:cycleId')
  @ApiOperation({ summary: 'One report cycle, including a frozen snapshot when it is not the active report' })
  async getCycle(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Param('cycleId') cycleId: string,
  ) {
    return this.projectsService.getCycle(id, cycleId, user);
  }

  @Get(':id/cycles')
  @ApiOperation({ summary: 'Initial report and updates on this project' })
  async listCycles(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
  ) {
    return this.projectsService.listCycles(id, user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get project by ID with assigned sections and data matrix' })
  async findOne(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
  ) {
    const project = await this.projectsService.findOne(id, user);
    return { success: true, data: project };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update project settings or layout (clients: own projects, metadata only)' })
  async update(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Body() dto: UpdateProjectDto,
  ) {
    // Ownership enforced inside findOne for customers
    await this.projectsService.findOne(id, user);
    if (this.isCustomer(user?.role)) {
      // Customers may edit display metadata on their own projects only
      const allowed = [
        'name',
        'clientName',
        'year',
        'image',
        'state',
        'county',
        'city',
        'stateFips',
        'countyFips',
        'placeFips',
        'jurisdictionType',
        'locationConfirmed',
        'clientEmail',
      ] as const;
      const safe: Record<string, unknown> = {};
      for (const key of allowed) {
        if ((dto as any)[key] !== undefined) safe[key] = (dto as any)[key];
      }
      const project = await this.projectsService.update(id, safe as UpdateProjectDto);
      return { success: true, data: project };
    }
    const project = await this.projectsService.update(id, dto);
    return { success: true, data: project };
  }

  @Post(':id/sections')
  @ApiOperation({
    summary: 'Assign published template section snapshot(s) to project',
    description: 'Super admin only.',
  })
  async assignSection(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Body() dto: AssignSectionDto,
  ) {
    if (String(user?.role || '').toLowerCase() !== 'super_admin') {
      throw new ForbiddenException('Only a super admin can assign sections to a project.');
    }
    await this.projectsService.findOne(id, user);
    const sectionIds: string[] = dto.sectionIds && dto.sectionIds.length > 0
      ? dto.sectionIds
      : (dto.sectionId ? [dto.sectionId] : []);
    const project = await this.projectsService.assignSections(id, sectionIds);
    return { success: true, data: project };
  }

  @Patch(':id/data')
  @ApiOperation({ summary: 'Batch update data records for a project matrix' })
  async updateData(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Body() dto: UpdateProjectDataDto,
  ) {
    await this.projectsService.findOne(id, user);
    if (this.isCustomer(user?.role)) {
      throw new ForbiddenException('Clients cannot edit scorecard matrix data.');
    }
    await this.projectsService.updateData(id, dto.updates);
    return { success: true, message: 'Project data updated successfully' };
  }

  @Get(':id/licensed-empty')
  @ApiOperation({
    summary: 'List Master Sources admin-empty metrics still blank (ESRI/CoStar/Moody’s/staff)',
  })
  async licensedEmpty(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
  ) {
    if (this.isCustomer(user?.role)) {
      throw new ForbiddenException('Staff only.');
    }
    await this.projectsService.findOne(id, user);
    const data = await this.projectsService.listLicensedEmptyMetrics(id);
    return { success: true, data };
  }

  @Post(':id/licensed-import')
  @ApiOperation({
    summary: 'Import licensed seat data (ESRI / CoStar / Moody’s CRE) into empty matrix cells',
  })
  async licensedImport(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
    @Body() dto: LicensedImportDto,
  ) {
    if (this.isCustomer(user?.role)) {
      throw new ForbiddenException('Staff only — licensed seats are Rose retrieve & enter.');
    }
    await this.projectsService.findOne(id, user);
    const data = await this.projectsService.importLicensedData(id, dto, user?.email);
    return { success: true, data, message: `Imported ${data.matchedCount} row(s) from ${data.sourceLabel}` };
  }

  @Post(':id/recalculate')
  @ApiOperation({ summary: 'Recalculate project scorecard and return fresh project data' })
  async recalculate(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
  ) {
    if (this.isCustomer(user?.role)) {
      throw new ForbiddenException('Clients cannot trigger recalculation / live API sync.');
    }
    await this.projectsService.findOne(id, user);
    const project = await this.projectsService.recalculate(id);
    return { success: true, data: project, message: 'Project scorecard recalculated successfully' };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Soft delete project' })
  async remove(
    @CurrentUser() user: { id: string; email?: string; role?: string },
    @Param('id') id: string,
  ) {
    if (this.isCustomer(user?.role)) {
      throw new ForbiddenException('Clients cannot delete projects.');
    }
    await this.projectsService.findOne(id, user);
    await this.projectsService.remove(id);
    return { success: true, message: 'Project deleted' };
  }
}
