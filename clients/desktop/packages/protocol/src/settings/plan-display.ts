interface ApprovedPlanMetaInput {
  reviewStatus: string | null;
  planVersion: number | null;
  implementationStartedAt: string;
}

export function formatPlanDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatApprovedPlanMeta(plan: ApprovedPlanMetaInput): string[] {
  const started = formatPlanDate(plan.implementationStartedAt);
  return [
    plan.reviewStatus,
    plan.planVersion !== null ? `v${plan.planVersion}` : null,
    started ? `Started ${started}` : null,
  ].filter((part): part is string => Boolean(part));
}
