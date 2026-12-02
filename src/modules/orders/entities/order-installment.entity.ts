import { Table, Column, Model, DataType, ForeignKey, BelongsTo } from 'sequelize-typescript';
import { Order } from './order.entity';

export type InstallmentStatus = 'pending' | 'paid' | 'refunded';

/** When an installment becomes due. */
export type InstallmentDueEvent = 'on_order' | 'on_delivery';

/**
 * One scheduled payment of an order.
 * Scorecard Only: 2 x half (on order, on report delivery). Update order: 1 x full amount.
 * Each installment is settled manually by a super admin and has its own invoice.
 */
@Table({ tableName: 'OrderInstallments', timestamps: true })
export class OrderInstallment extends Model {
  @Column({ type: DataType.UUID, defaultValue: DataType.UUIDV4, primaryKey: true })
  id: string;

  @ForeignKey(() => Order)
  @Column({ type: DataType.UUID, allowNull: false })
  orderId: string;

  @BelongsTo(() => Order)
  order: Order;

  /** 1-based position in the order's schedule. */
  @Column({ type: DataType.INTEGER, allowNull: false })
  sequence: number;

  @Column({ type: DataType.DECIMAL(12, 2), allowNull: false })
  amount: number;

  @Column({ type: DataType.STRING(20), allowNull: false, defaultValue: 'on_order' })
  dueEvent: InstallmentDueEvent;

  @Column({ type: DataType.STRING(20), allowNull: false, defaultValue: 'pending' })
  status: InstallmentStatus;

  @Column({ type: DataType.DATE, allowNull: true })
  paidAt: Date | null;

  /** Payment attempt that settled this installment (drives the per-installment invoice). */
  @Column({ type: DataType.UUID, allowNull: true })
  paymentAttemptId: string | null;
}
