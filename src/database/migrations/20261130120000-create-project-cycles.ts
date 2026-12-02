import { QueryInterface, DataTypes, Transaction } from 'sequelize';

/**
 * Subsequent reports live on the parent project as cycles.
 * Existing projects are backfilled as sequence 0 (Initial) so current work stays intact.
 */
export default {
  up: async (queryInterface: QueryInterface) => {
    let transaction: Transaction | undefined;
    try {
      transaction = await queryInterface.sequelize.transaction();

      const tables = await queryInterface.showAllTables();
      const names = tables.map((t: any) =>
        typeof t === 'string' ? t : t.tableName || t.table_name || String(t),
      );

      if (!names.includes('ProjectCycles')) {
        await queryInterface.createTable(
          'ProjectCycles',
          {
            id: {
              type: DataTypes.UUID,
              defaultValue: DataTypes.UUIDV4,
              primaryKey: true,
              allowNull: false,
            },
            projectId: {
              type: DataTypes.UUID,
              allowNull: false,
              references: { model: 'Projects', key: 'id' },
              onDelete: 'CASCADE',
              onUpdate: 'CASCADE',
            },
            sequence: { type: DataTypes.INTEGER, allowNull: false },
            status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'INTAKE_PENDING' },
            orderId: { type: DataTypes.UUID, allowNull: true },
            frozen: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
            questionnaireStatus: { type: DataTypes.STRING, allowNull: true },
            answersPayload: { type: DataTypes.JSONB, allowNull: true },
            recordsSnapshot: { type: DataTypes.JSONB, allowNull: true },
            rollupSnapshot: { type: DataTypes.JSONB, allowNull: true },
            initialReportUrl: { type: DataTypes.TEXT, allowNull: true },
            initialReportPublicId: { type: DataTypes.STRING, allowNull: true },
            initialReportFileName: { type: DataTypes.STRING, allowNull: true },
            initialReportGeneratedAt: { type: DataTypes.DATE, allowNull: true },
            certifiedReportUrl: { type: DataTypes.TEXT, allowNull: true },
            certifiedReportPublicId: { type: DataTypes.STRING, allowNull: true },
            certifiedReportFileName: { type: DataTypes.STRING, allowNull: true },
            certifiedReportUploadedAt: { type: DataTypes.DATE, allowNull: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
            updatedAt: { type: DataTypes.DATE, allowNull: false },
          },
          { transaction },
        );
        await queryInterface.addIndex('ProjectCycles', ['projectId', 'sequence'], {
          unique: true,
          name: 'uq_project_cycles_project_sequence',
          transaction,
        });
        await queryInterface.addIndex('ProjectCycles', ['orderId'], {
          name: 'idx_project_cycles_order',
          transaction,
        });
      }

      await queryInterface.sequelize.query(
        `
        INSERT INTO "ProjectCycles" (
          id, "projectId", sequence, status, "orderId", frozen,
          "initialReportUrl", "initialReportPublicId", "initialReportFileName", "initialReportGeneratedAt",
          "certifiedReportUrl", "certifiedReportPublicId", "certifiedReportFileName", "certifiedReportUploadedAt",
          "createdAt", "updatedAt"
        )
        SELECT
          gen_random_uuid(), p.id, 0, p.status::text, p."orderId", false,
          p."initialReportUrl", p."initialReportPublicId", p."initialReportFileName", p."initialReportGeneratedAt",
          p."certifiedReportUrl", p."certifiedReportPublicId", p."certifiedReportFileName", p."certifiedReportUploadedAt",
          NOW(), NOW()
        FROM "Projects" p
        WHERE NOT EXISTS (
          SELECT 1 FROM "ProjectCycles" c WHERE c."projectId" = p.id
        )
        `,
        { transaction },
      );

      await transaction.commit();
    } catch (err) {
      if (transaction) await transaction.rollback();
      throw err;
    }
  },

  down: async (queryInterface: QueryInterface) => {
    await queryInterface.dropTable('ProjectCycles');
  },
};
