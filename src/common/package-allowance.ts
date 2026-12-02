/** Option A: separate project slots unlocked per paid package. */
export const PACKAGE_PROJECT_ALLOWANCE: Record<string, number> = {
  scorecard_only: 1,
  subscription: 3,
  // 'combined' is retired for new orders; kept so legacy paid orders still resolve their slots.
  combined: 4,
};

export function projectSlotsForPackage(packageType: string | null | undefined): number {
  if (!packageType) return 0;
  return PACKAGE_PROJECT_ALLOWANCE[packageType] ?? 0;
}

/**
 * Slots for a concrete order. A subscription "update" order (linked to an initial project via
 * parentProjectId) unlocks exactly one new project; the 3-slot package allowance only applies to
 * legacy subscription orders that have no parent project.
 */
export function projectSlotsForOrder(order: {
  packageType?: string | null;
  parentProjectId?: string | null;
}): number {
  if (order?.parentProjectId) return 1;
  return projectSlotsForPackage(order?.packageType);
}
