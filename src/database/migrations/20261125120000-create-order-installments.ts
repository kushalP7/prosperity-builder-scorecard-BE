import { QueryInterface, DataTypes, Transaction } from 'sequelize';

async function addColumnIfMissing(
  queryInterface: QueryInterface,
  table: string,
  column: string,
  definition: any,
  transaction: Transaction,
) {
  const desc = await queryInterface.describeTable(table, { transaction } as any);
  if (!(column in desc)) {
    await queryInterface.addColumn(table, column, definition, { transaction });
  }
}

/**
 * Installment payments:
 *  - OrderInstallments table (per-order payment schedule, one invoice each)
 *  - Orders.parentProjectId / Orders.updateNumber (subscription "update" orders link to the initial project)
 *  - Subscription (update) price default moves from $36,000 to $12,000 per update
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

      if (names.includes('Orders')) {
        await addColumnIfMissing(
          queryInterface,
          'Orders',
          'parentProjectId',
          { type: DataTypes.UUID, allowNull: true },
          transaction,
        );
        await addColumnIfMissing(
          queryInterface,
          'Orders',
          'updateNumber',
          { type: DataTypes.INTEGER, allowNull: true },
          transaction,
        );
      }

      if (!names.includes('OrderInstallments')) {
        await queryInterface.createTable(
          'OrderInstallments',
          {
            id: {
              type: DataTypes.UUID,
              defaultValue: DataTypes.UUIDV4,
              primaryKey: true,
              allowNull: false,
            },
            orderId: {
              type: DataTypes.UUID,
              allowNull: false,
              references: { model: 'Orders', key: 'id' },
              onDelete: 'CASCADE',
              onUpdate: 'CASCADE',
            },
            sequence: { type: DataTypes.INTEGER, allowNull: false },
            amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
            dueEvent: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'on_order' },
            status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
            paidAt: { type: DataTypes.DATE, allowNull: true },
            paymentAttemptId: { type: DataTypes.UUID, allowNull: true },
            createdAt: { type: DataTypes.DATE, allowNull: false },
            updatedAt: { type: DataTypes.DATE, allowNull: false },
          },
          { transaction },
        );
        await queryInterface.addIndex('OrderInstallments', ['orderId'], { transaction });
      }

      // Subscription price is now per update ($12,000). Only touch the old default value.
      if (names.includes('AppSettings')) {
        await queryInterface.sequelize.query(
          `UPDATE "AppSettings"
              SET "planPrices" = jsonb_set("planPrices"::jsonb, '{subscriptionPrice}', '12000'::jsonb)
            WHERE "planPrices" IS NOT NULL
              AND ("planPrices"::jsonb ->> 'subscriptionPrice') = '36000'`,
          { transaction },
        );
      }

      await transaction.commit();
    } catch (err) {
      if (transaction) await transaction.rollback();
      throw err;
    }
  },

  down: async (queryInterface: QueryInterface) => {
    const tables = await queryInterface.showAllTables();
    const names = tables.map((t: any) =>
      typeof t === 'string' ? t : t.tableName || t.table_name || String(t),
    );
    if (names.includes('OrderInstallments')) {
      await queryInterface.dropTable('OrderInstallments');
    }
    if (names.includes('Orders')) {
      const desc = await queryInterface.describeTable('Orders');
      if ('parentProjectId' in desc) await queryInterface.removeColumn('Orders', 'parentProjectId');
      if ('updateNumber' in desc) await queryInterface.removeColumn('Orders', 'updateNumber');
    }
  },
};
