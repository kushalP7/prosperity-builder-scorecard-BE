import { QueryInterface, DataTypes, Transaction } from 'sequelize';

/** Keep the API sync time on a released report after live staging rows are cleared. */
export default {
  up: async (queryInterface: QueryInterface) => {
    const transaction: Transaction = await queryInterface.sequelize.transaction();
    try {
      const desc = await queryInterface.describeTable('ProjectCycles', { transaction } as any);
      if (!('ingestionCompletedAt' in desc)) {
        await queryInterface.addColumn(
          'ProjectCycles',
          'ingestionCompletedAt',
          { type: DataTypes.DATE, allowNull: true },
          { transaction },
        );
      }
      await transaction.commit();
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  },

  down: async (queryInterface: QueryInterface) => {
    const transaction: Transaction = await queryInterface.sequelize.transaction();
    try {
      const desc = await queryInterface.describeTable('ProjectCycles', { transaction } as any);
      if ('ingestionCompletedAt' in desc) {
        await queryInterface.removeColumn('ProjectCycles', 'ingestionCompletedAt', { transaction });
      }
      await transaction.commit();
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  },
};
