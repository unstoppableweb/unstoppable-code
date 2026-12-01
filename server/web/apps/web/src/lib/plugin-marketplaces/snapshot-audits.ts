import { auditMarketplaceSkills } from './skill-audit';

const MAX_CONCURRENT_AUDITS = 8;
const AUDIT_PHASE_TIMEOUT_MS = 3000;

export interface MarketplaceAuditRequest {
  source: string;
  skillNames: readonly string[];
}

export interface StagedMarketplaceAudit extends MarketplaceAuditRequest {
  row: { skillAudit: unknown | null };
}

type Audit = (
  source: string,
  skillNames: readonly string[],
  signal: AbortSignal,
) => Promise<unknown>;

/** Advisory enrichment cannot spend a per-plugin timeout across a large catalog. */
export async function auditStagedMarketplacePlugins(
  requests: readonly StagedMarketplaceAudit[],
  snapshotSignal: AbortSignal,
  audit: Audit = (source, skillNames, signal) =>
    auditMarketplaceSkills(source, skillNames, fetch, signal),
): Promise<void> {
  const groups = new Map<string, StagedMarketplaceAudit[]>();
  for (const request of requests) {
    if (request.skillNames.length === 0) continue;
    const key = JSON.stringify([request.source, request.skillNames]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [request]);
    else group.push(request);
  }
  if (groups.size === 0 || snapshotSignal.aborted) return;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AUDIT_PHASE_TIMEOUT_MS);
  const signal = AbortSignal.any([snapshotSignal, controller.signal]);
  let onAbort: () => void = () => {};
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const pending = [...groups.values()];
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (!signal.aborted) {
      const group = pending[nextIndex++];
      const request = group?.[0];
      if (request === undefined) return;
      // Race even injected audit implementations that ignore cancellation. The
      // handler consumes late failures, and only this worker can publish results.
      const response = await Promise.race([
        Promise.resolve()
          .then(() => audit(request.source, request.skillNames, signal))
          .then(
            (value) => ({ value }),
            () => ({ value: {} }),
          ),
        aborted,
      ]);
      if (signal.aborted || response === undefined) return;
      for (const member of group ?? []) member.row.skillAudit = response.value;
    }
  }
  try {
    await Promise.all(
      Array.from(
        { length: Math.min(MAX_CONCURRENT_AUDITS, pending.length) },
        () => worker(),
      ),
    );
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}
