import { QueryInterface, DataTypes, Transaction } from 'sequelize';

/** Soft-delete users so accounts can be recovered from the database later. */
export default {
  up: async (queryInterface: QueryInterface) => {
    const transaction: Transaction = await queryInterface.sequelize.transaction();
    try {
      const desc = await queryInterface.describeTable('Users', { transaction } as any);
      if (!('deleted' in desc)) {
        await queryInterface.addColumn(
          'Users',
          'deleted',
          { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
          { transaction },
        );
      }
      if (!('deletedAt' in desc)) {
        await queryInterface.addColumn(
          'Users',
          'deletedAt',
          { type: DataTypes.DATE, allowNull: true, defaultValue: null },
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
      const desc = await queryInterface.describeTable('Users', { transaction } as any);
      if ('deletedAt' in desc) {
        await queryInterface.removeColumn('Users', 'deletedAt', { transaction });
      }
      if ('deleted' in desc) {
        await queryInterface.removeColumn('Users', 'deleted', { transaction });
      }
      await transaction.commit();
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  },
};
