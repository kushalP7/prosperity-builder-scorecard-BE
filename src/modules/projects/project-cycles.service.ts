import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Inject, forwardRef } from '@nestjs/common';
import { Op, Transaction, literal } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Project, ProjectStatus } from './entities/project.entity';
import { ProjectCycle } from './entities/project-cycle.entity';
import { ProjectDataRecord } from './entities/project-data-record.entity';
import { QuestionnaireStatus, QuestionnaireSubmission } from '../intake/entities/questionnaire-submission.entity';
import { ScorecardRollup } from '../engine/entities/scorecard-rollup.entity';
import { ExternalDataStaging } from '../ingestion/entities/external-data-staging.entity';
import { ScorecardCalcService } from '../engine/scorecard-calc.service';
import { MAX_UPDATES_PER_INITIAL } from '../../common/order-entitlement';
import { timelineStepFromProjectStatus } from '../../common/order-timeline';
import { getErrorMessage } from '../../common/errors';

const PDF_FIELDS = [
  'initialReportUrl',
  'initialReportPublicId',
  'initialReportFileName',
  'initialReportGeneratedAt',
  'certifiedReportUrl',
  'certifiedReportPublicId',
  'certifiedReportFileName',
  'certifiedReportUploadedAt',
] as const;

export type CycleReportKind = 'initial' | 'detailed';

@Injectable()
export class ProjectCyclesService {
  constructor(
    @InjectModel(ProjectCycle) private cycleModel: typeof ProjectCycle,
    @InjectModel(Project) private projectModel: typeof Project,
    @InjectModel(ProjectDataRecord) private recordModel: typeof ProjectDataRecord,
    @InjectModel(QuestionnaireSubmission) private submissionModel: typeof QuestionnaireSubmission,
    @InjectModel(ScorecardRollup) private rollupModel: typeof ScorecardRollup,
    @InjectModel(ExternalDataStaging) private stagingModel: typeof ExternalDataStaging,
    private sequelize: Sequelize,
    @Inject(forwardRef(() => ScorecardCalcService))
    private scorecardCalcService: ScorecardCalcService,
  ) {}

  cycleLabel(sequence: number): string {
    return sequence <= 0 ? 'Initial' : `Subsequent Report ${sequence}`;
  }

  async ensureInitial(projectId: string, transaction?: Transaction): Promise<ProjectCycle | null> {
    const existing = await this.cycleModel.findOne({
      where: { projectId },
      order: [['sequence', 'ASC']],
      transaction,
    });
    if (existing) return existing;
    const project = await this.projectModel.findByPk(projectId, { transaction });
    if (!project) return null;
    return this.cycleModel.create(
      {
        projectId,
        sequence: 0,
        status: project.status || ProjectStatus.INTAKE_PENDING,
        orderId: project.orderId,
        frozen: false,
        ...this.pdfFrom(project),
      } as any,
      { transaction },
    );
  }

  async findByOrderId(orderId: string): Promise<ProjectCycle | null> {
    return this.cycleModel.findOne({ where: { orderId } });
  }

  /** Latest unfrozen cycle must be Released before a paid update can open the next one. */
  async assertCanOpenUpdate(projectId: string): Promise<void> {
    await this.ensureInitial(projectId);
    const project = await this.projectModel.findByPk(projectId);
    if (!project || project.deleted) throw new NotFoundException(`Project ${projectId} not found`);
    if (project.status !== ProjectStatus.PUBLISHED) {
      throw new BadRequestException('The previous report must be Released before this update can be opened.');
    }
    const latest = await this.latest(projectId);
    if (latest && latest.sequence >= MAX_UPDATES_PER_INITIAL) {
      throw new BadRequestException(`This project already has all ${MAX_UPDATES_PER_INITIAL} updates.`);
    }
  }

  /**
   * First recorded payment of an update order freezes the current report and
   * opens a blank cycle on the same project. Safe to call again for the same order.
   */
  async openUpdateCycle(projectId: string, orderId: string): Promise<ProjectCycle> {
    const already = await this.findByOrderId(orderId);
    if (already) return already;

    await this.assertCanOpenUpdate(projectId);

    const opened = await this.sequelize.transaction(async (transaction) => {
      const project = await this.projectModel.findByPk(projectId, { transaction });
      if (!project) throw new NotFoundException(`Project ${projectId} not found`);
      const current = await this.latest(projectId, transaction);
      if (!current) throw new BadRequestException('This project has no report cycle to update.');
      if (current.sequence >= MAX_UPDATES_PER_INITIAL) {
        throw new BadRequestException(`This project already has all ${MAX_UPDATES_PER_INITIAL} updates.`);
      }

      await this.freeze(current, project, transaction);
      const next = await this.cycleModel.create(
        {
          projectId,
          sequence: current.sequence + 1,
          status: ProjectStatus.INTAKE_PENDING,
          orderId,
          frozen: false,
        } as any,
        { transaction },
      );
      await this.resetLive(project, transaction);
      return next;
    });

    await this.scorecardCalcService.calculateAllRowsForProject(projectId).catch((err: unknown) => {
      console.error('Error calculating scorecard for new update cycle:', getErrorMessage(err));
    });
    return opened;
  }

  async statusByProject(projectIds: string[]): Promise<Map<string, { status: string; sequence: number }>> {
    const map = new Map<string, { status: string; sequence: number }>();
    if (projectIds.length === 0) return map;
    const rows = await this.cycleModel.findAll({
      where: { projectId: { [Op.in]: projectIds }, frozen: false },
      attributes: ['projectId', 'status', 'sequence'],
    });
    for (const row of rows) {
      map.set(row.projectId, { status: row.status, sequence: row.sequence });
    }
    return map;
  }

  async listForProject(projectId: string) {
    await this.ensureInitial(projectId);
    const cycles = await this.cycleModel.findAll({
      where: { projectId },
      order: [['sequence', 'ASC']],
      attributes: { exclude: ['answersPayload', 'recordsSnapshot', 'rollupSnapshot', 'stagingSnapshot'] },
    });
    const bySeq = new Map(cycles.map((c) => [c.sequence, c]));
    const active = cycles.find((c) => !c.frozen) || cycles[cycles.length - 1] || null;
    const slots = [];
    for (let sequence = 0; sequence <= MAX_UPDATES_PER_INITIAL; sequence += 1) {
      const cycle = bySeq.get(sequence) || null;
      if (cycle) {
        slots.push({
          sequence,
          label: this.cycleLabel(sequence),
          locked: false,
          lockReason: null,
          active: !!active && cycle.id === active.id,
          cycle: this.summarize(cycle),
        });
        continue;
      }
      const prev = bySeq.get(sequence - 1);
      const prevReleased = !!prev && prev.status === ProjectStatus.PUBLISHED;
      slots.push({
        sequence,
        label: this.cycleLabel(sequence),
        locked: true,
        lockReason: prevReleased
          ? 'Purchase this update to open it. The questionnaire opens when payment is recorded.'
          : 'Available after the previous report is Released and this update is purchased.',
        active: false,
        cycle: null,
      });
    }
    return { activeCycleId: active?.id || null, slots };
  }

  async getDetail(projectId: string, cycleId: string) {
    const cycle = await this.cycleModel.findOne({ where: { id: cycleId, projectId } });
    if (!cycle) throw new NotFoundException('Report cycle not found');
    const readOnly = !!cycle.frozen;
    return {
      ...this.summarize(cycle),
      readOnly,
      questionnaireStatus: cycle.questionnaireStatus,
      answersPayload: readOnly ? cycle.answersPayload || {} : null,
      rollup: readOnly ? cycle.rollupSnapshot || null : null,
      data: readOnly ? this.recordsToMap(cycle.recordsSnapshot) : null,
      stagedData: readOnly ? cycle.stagingSnapshot || [] : null,
    };
  }

  /**
   * Earlier reports for the orders child table.
   * Frozen cycles are already closed. A published cycle that is still live is included
   * so it can be shown once the next update has been ordered but not yet paid.
   */
  async previousByProject(projectIds: string[]) {
    const map = new Map<string, Array<{
      id: string;
      sequence: number;
      label: string;
      status: string;
      frozen: boolean;
      timelineStep: number;
      orderId: string | null;
      hasCertifiedReport: boolean;
      certifiedReportFileName: string | null;
      certifiedReportUploadedAt: Date | null;
      ingestionCompletedAt: Date | null;
      scoreCalculatedAt: string | null;
    }>>();
    if (projectIds.length === 0) return map;
    const rows = await this.cycleModel.findAll({
      where: {
        projectId: { [Op.in]: projectIds },
        [Op.or]: [
          { frozen: true },
          { frozen: false, status: ProjectStatus.PUBLISHED },
        ],
      },
      attributes: [
        'id', 'projectId', 'sequence', 'status', 'frozen', 'orderId',
        'certifiedReportUrl', 'certifiedReportFileName', 'certifiedReportUploadedAt',
        'ingestionCompletedAt',
        [literal(`"rollupSnapshot"->>'updatedAt'`), 'scoreCalculatedAt'],
      ],
      order: [['sequence', 'ASC']],
    });
    for (const row of rows) {
      const list = map.get(row.projectId) || [];
      list.push({
        id: row.id,
        sequence: row.sequence,
        label: this.cycleLabel(row.sequence),
        status: row.status,
        frozen: !!row.frozen,
        timelineStep: timelineStepFromProjectStatus(row.status, true),
        orderId: row.orderId,
        hasCertifiedReport: Boolean(String(row.certifiedReportUrl || '').trim()),
        certifiedReportFileName: row.certifiedReportFileName,
        certifiedReportUploadedAt: row.certifiedReportUploadedAt,
        ingestionCompletedAt: row.ingestionCompletedAt,
        scoreCalculatedAt: (row.get('scoreCalculatedAt') as string | null) || null,
      });
      map.set(row.projectId, list);
    }
    return map;
  }

  private recordsToMap(rows: any) {
    const data: Record<string, Record<string, any>> = {};
    if (!Array.isArray(rows)) return data;
    for (const row of rows) {
      if (!row?.nodeId || !row?.columnId) continue;
      if (!data[row.nodeId]) data[row.nodeId] = {};
      data[row.nodeId][row.columnId] = {
        value: row.value,
        source: row.source,
        notes: row.notes,
        scoreValue: row.scoreValue,
      };
    }
    return data;
  }

  /** Frozen cycles keep their own PDF. The active cycle uses the live project columns. */
  async reportPointer(
    projectId: string,
    cycleId: string,
    kind: CycleReportKind,
  ): Promise<{ publicId: string | null; fileName: string | null; orderId: string | null; frozen: boolean; sequence: number }> {
    const cycle = await this.cycleModel.findOne({ where: { id: cycleId, projectId } });
    if (!cycle) throw new NotFoundException('Report cycle not found');
    const initial = kind === 'initial';
    return {
      publicId: initial ? cycle.initialReportPublicId : cycle.certifiedReportPublicId,
      fileName: initial ? cycle.initialReportFileName : cycle.certifiedReportFileName,
      orderId: cycle.orderId,
      frozen: !!cycle.frozen,
      sequence: Number(cycle.sequence || 0),
    };
  }

  private async latest(projectId: string, transaction?: Transaction): Promise<ProjectCycle | null> {
    const open = await this.cycleModel.findOne({
      where: { projectId, frozen: false },
      order: [['sequence', 'DESC']],
      transaction,
    });
    if (open) return open;
    return this.cycleModel.findOne({
      where: { projectId },
      order: [['sequence', 'DESC']],
      transaction,
    });
  }

  private async freeze(cycle: ProjectCycle, project: Project, transaction: Transaction) {
    const submission = await this.submissionModel.findOne({ where: { projectId: project.id }, transaction });
    const records = await this.recordModel.findAll({ where: { projectId: project.id }, transaction });
    const rollup = await this.rollupModel.findOne({ where: { projectId: project.id }, transaction });
    const staged = await this.stagingModel.findAll({
      where: { projectId: project.id },
      attributes: ['id', 'source', 'categoryKey', 'metricKey', 'metricLabel', 'extractedValue', 'unit', 'ingestionStatus', 'updatedAt'],
      order: [['categoryKey', 'ASC'], ['metricKey', 'ASC']],
      transaction,
    });
    const latestSync = staged.reduce<Date | null>((latest, row) => {
      const at = row.updatedAt ? new Date(row.updatedAt) : null;
      if (!at || Number.isNaN(at.getTime())) return latest;
      return !latest || at > latest ? at : latest;
    }, null);
    await cycle.update(
      {
        frozen: true,
        status: project.status,
        questionnaireStatus: submission?.status || null,
        ingestionCompletedAt: latestSync,
        stagingSnapshot: staged.map((row) => ({
          id: row.id,
          source: row.source,
          categoryKey: row.categoryKey,
          metricKey: row.metricKey,
          metricLabel: row.metricLabel,
          extractedValue: row.extractedValue,
          unit: row.unit,
          ingestionStatus: row.ingestionStatus,
        })),
        answersPayload: submission?.answersPayload || {},
        recordsSnapshot: records.map((r) => ({
          nodeId: r.nodeId,
          columnId: r.columnId,
          value: r.value,
          source: r.source,
          notes: r.notes,
          scoreValue: r.scoreValue,
        })),
        rollupSnapshot: rollup ? rollup.toJSON() : null,
        ...this.pdfFrom(project),
      } as any,
      { transaction },
    );
  }

  private async resetLive(project: Project, transaction: Transaction) {
    const submission = await this.submissionModel.findOne({ where: { projectId: project.id }, transaction });
    if (submission) {
      await submission.update(
        {
          status: QuestionnaireStatus.DRAFT,
          answersPayload: {},
          completedPointsCount: 0,
          submittedAt: null,
        } as any,
        { transaction },
      );
    }
    await this.recordModel.destroy({ where: { projectId: project.id }, transaction });
    await this.rollupModel.destroy({ where: { projectId: project.id }, transaction });
    await this.stagingModel.destroy({ where: { projectId: project.id }, transaction });
    const cleared: Record<string, null> = {};
    for (const field of PDF_FIELDS) cleared[field] = null;
    await project.update(
      { status: ProjectStatus.INTAKE_PENDING, ...cleared } as any,
      { transaction },
    );
  }

  private pdfFrom(project: Project) {
    const out: Record<string, unknown> = {};
    for (const field of PDF_FIELDS) out[field] = (project as any)[field] ?? null;
    return out;
  }

  private summarize(cycle: ProjectCycle) {
    return {
      id: cycle.id,
      projectId: cycle.projectId,
      sequence: cycle.sequence,
      label: this.cycleLabel(cycle.sequence),
      status: cycle.status,
      orderId: cycle.orderId,
      frozen: !!cycle.frozen,
      timelineStep: timelineStepFromProjectStatus(cycle.status, true),
      initialReportUrl: cycle.initialReportUrl,
      initialReportPublicId: cycle.initialReportPublicId,
      initialReportFileName: cycle.initialReportFileName,
      initialReportGeneratedAt: cycle.initialReportGeneratedAt,
      certifiedReportUrl: cycle.certifiedReportUrl,
      certifiedReportPublicId: cycle.certifiedReportPublicId,
      certifiedReportFileName: cycle.certifiedReportFileName,
      certifiedReportUploadedAt: cycle.certifiedReportUploadedAt,
    };
  }
}
