import {
  setAuditDayPruneGuard,
  type AuditDayFileIdentity,
} from '../observability/audit-stream-hooks';

/*
 * CAN-9905: the cost index runs on core-daemon. Audit retention asks it to
 * consume a day file before deleting it; a daemon that can't answer keeps the
 * file (the guard's refusal), as a cost reader that never caught up did.
 */

/** Registration only: no files, timers' callbacks, or services run on startup. */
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

/** Start the index after startup if no panel has already opened the stream. */
export function scheduleCostIndexStartup(): void {
  const timer = setTimeout((): void => {
    void import('./events')
      .then(({ startCostUpdates }): void => {
        startCostUpdates();
      })
      .catch((): void => {
        /* Retention remains guarded; a later read starts the index. */
      });
  }, 60_000);
  timer.unref();
}
