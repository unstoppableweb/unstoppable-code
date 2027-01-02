import {
  setAuditDayPruneGuard,
  type AuditDayFileIdentity,
} from '../observability/audit-stream-hooks';

export function registerCostRetentionGuard(): void {
  setAuditDayPruneGuard(
    async (dayFilename): Promise<AuditDayFileIdentity | null> => {
      try {
        const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
        const { consumed } = await onCostDaemon(
          'core.cost.auditDay.seal',
          (session) =>
            session.instruction('core.cost.auditDay.seal', { dayFilename }),
        );
        return consumed;
      } catch {
        return null;
      }
    },
  );
}

export function scheduleCostIndexStartup(): void {
  const timer = setTimeout((): void => {
    void import('./events')
      .then(({ startCostUpdates }): void => {
        startCostUpdates();
      })
      .catch((): void => {});
  }, 60_000);
  timer.unref();
}
