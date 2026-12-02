import { QueryInterface, DataTypes, Transaction } from 'sequelize';

/** Keep the API indicator list on a released report after live staging rows are cleared. */
export default {
  up: async (queryInterface: QueryInterface) => {
    const transaction: Transaction = await queryInterface.sequelize.transaction();
    try {
      const desc = await queryInterface.describeTable('ProjectCycles', { transaction } as any);
      if (!('stagingSnapshot' in desc)) {
        await queryInterface.addColumn(
          'ProjectCycles',
          'stagingSnapshot',
          { type: DataTypes.JSONB, allowNull: true },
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
      if ('stagingSnapshot' in desc) {
        await queryInterface.removeColumn('ProjectCycles', 'stagingSnapshot', { transaction });
      }
      await transaction.commit();
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  },
};
