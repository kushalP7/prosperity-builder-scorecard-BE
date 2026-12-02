import { Table, Column, Model, DataType, ForeignKey } from 'sequelize-typescript';
import { Project } from './project.entity';

/**
 * One report inside a parent project.
 * Sequence 0 is the initial scorecard. Updates are 1..3.
 * The unfrozen row is the active cycle: live questionnaire, records, and rollup
 * belong to it. Frozen rows keep a snapshot so earlier reports stay readable.
 */
@Table({ tableName: 'ProjectCycles', timestamps: true })
export class ProjectCycle extends Model {
  @Column({ type: DataType.UUID, defaultValue: DataType.UUIDV4, primaryKey: true })
  id: string;

  @ForeignKey(() => Project)
  @Column({ type: DataType.UUID, allowNull: false })
  projectId: string;

  @Column({ type: DataType.INTEGER, allowNull: false })
  sequence: number;

  @Column({ type: DataType.STRING, allowNull: false, defaultValue: 'INTAKE_PENDING' })
  status: string;

  @Column({ type: DataType.UUID, allowNull: true })
  orderId: string | null;

  /** False while live project tables are this cycle. */
  @Column({ type: DataType.BOOLEAN, allowNull: false, defaultValue: false })
  frozen: boolean;

  @Column({ type: DataType.STRING, allowNull: true })
  questionnaireStatus: string | null;

  @Column({ type: DataType.JSONB, allowNull: true })
  answersPayload: any;

  @Column({ type: DataType.JSONB, allowNull: true })
  recordsSnapshot: any;

  @Column({ type: DataType.JSONB, allowNull: true })
  rollupSnapshot: any;

  /** API indicator rows saved when this report is released into the next update. */
  @Column({ type: DataType.JSONB, allowNull: true })
  stagingSnapshot: any;

  @Column({ type: DataType.TEXT, allowNull: true })
  initialReportUrl: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  initialReportPublicId: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  initialReportFileName: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  initialReportGeneratedAt: Date | null;

  @Column({ type: DataType.TEXT, allowNull: true })
  certifiedReportUrl: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  certifiedReportPublicId: string | null;

  @Column({ type: DataType.STRING, allowNull: true })
  certifiedReportFileName: string | null;

  @Column({ type: DataType.DATE, allowNull: true })
  certifiedReportUploadedAt: Date | null;

  /** Latest API sync time, saved when this report is released into the next update. */
  @Column({ type: DataType.DATE, allowNull: true })
  ingestionCompletedAt: Date | null;
}
