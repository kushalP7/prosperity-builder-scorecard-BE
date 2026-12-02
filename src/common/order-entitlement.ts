import { Op } from 'sequelize';

/** Max number of subscription "update" reports per initial report. */
export const MAX_UPDATES_PER_INITIAL = 3;

/**
 * Sequelize where-fragment: an order that grants portal access.
 * Paid in full, OR still "pending" but the first installment has been recorded.
 */
export const ENTITLED_ORDER_WHERE: any = {
  [Op.or]: [{ status: 'paid' }, { status: 'pending', amountPaid: { [Op.gt]: 0 } }],
};

export function orderIsEntitled(order?: { status?: string | null; amountPaid?: number | string | null } | null): boolean {
  if (!order) return false;
  if (order.status === 'paid') return true;
  return order.status === 'pending' && Number(order.amountPaid || 0) > 0;
}

/**
 * Final reports are withheld from the customer while an installment is still unpaid
 * (first installment recorded, order not yet paid in full). Legacy fully-paid orders are unaffected.
 */
export function orderHoldsReports(order?: { status?: string | null; amountPaid?: number | string | null } | null): boolean {
  return !!order && order.status === 'pending' && Number(order.amountPaid || 0) > 0;
}
