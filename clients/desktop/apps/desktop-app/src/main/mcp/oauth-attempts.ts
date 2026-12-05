import type {
  McpOAuthAttemptStatus,
  StartMcpOAuthLoginResponse,
  StartDeviceMcpOAuthResult,
} from '@canopy/execution-engine/types/mcp-servers';

/** The start deadline gates presentation, never the user's time at the provider. */
export const MCP_OAUTH_CALLBACK_TTL_MS = 10 * 60_000;
const MAX_START_MS = 2 * 60_000;
const MAX_RECEIPTS = 512;

type TerminalStatus = Exclude<McpOAuthAttemptStatus, 'pending' | 'unknown'>;

export interface McpOAuthAttempt {
  assertStarting(): void;
  isLive(): boolean;
  presenting(flowId: string): void;
  settle(status: TerminalStatus): void;
}

interface Receipt {
  status: Exclude<McpOAuthAttemptStatus, 'unknown'>;
  requestKey?: string;
  handoff?: Promise<StartDeviceMcpOAuthResult>;
  deliver?: (result: StartDeviceMcpOAuthResult) => void;
  completion?: StartMcpOAuthLoginResponse['completion'];
  target?: string;
  flowId?: string;
  expiresAt: number;
  scopeIsCurrent?: () => boolean;
  configurationIsCurrent?: () => Promise<boolean>;
}

/** Process-local receipts, addressed by the initiating renderer document and a fresh UUID. */
export class McpOAuthAttempts {
  private readonly receipts = new Map<string, Receipt>();
  constructor(private readonly cancelFlow: (flowId: string) => Promise<void>) {}

  private key(ownerId: number, attemptId: string): string {
    return `${ownerId}:${attemptId}`;
  }

  private prune(): void {
    for (const [key, record] of this.receipts) {
      if (Date.now() >= record.expiresAt) {
        record.deliver?.({ status: 'failed' });
        this.receipts.delete(key);
      }
    }
  }

  private async refreshReceipt(key: string, record: Receipt): Promise<void> {
    if (record.status !== 'pending' && record.status !== 'completed') return;
    const current = await record.configurationIsCurrent?.().catch(() => false);
    if (this.receipts.get(key) !== record || Date.now() >= record.expiresAt)
      return;
    if (current !== false && record.scopeIsCurrent?.() !== false) return;
    if (record.status === 'completed') {
      record.status = 'cancelled';
      delete record.completion;
    } else {
      const flowId = this.cancelReceipt(record);
      if (flowId) void this.cancelFlow(flowId).catch(() => undefined);
    }
  }

  async start(
    ownerId: number,
    request: {
      attemptId: string;
      serverId: string;
      configId: string;
      expectedAccountId: string | null;
      configurationRevision: string;
      rejectedOAuthTokenRevision?: string;
      startDeadlineMs: number;
    },
    scopeIsCurrent: () => boolean,
    run: (attempt: McpOAuthAttempt) => Promise<StartMcpOAuthLoginResponse>,
    configurationIsCurrent?: () => Promise<boolean>,
  ): Promise<StartDeviceMcpOAuthResult> {
    this.prune();
    const key = this.key(ownerId, request.attemptId);
    const target = JSON.stringify([request.serverId, request.configId]);
    const requestKey = JSON.stringify([
      target,
      request.expectedAccountId,
      request.configurationRevision,
      request.rejectedOAuthTokenRevision,
    ]);
    const initial = this.receipts.get(key);
    if (initial?.requestKey && initial.requestKey !== requestKey)
      return { status: 'failed' };
    if (initial) {
      await this.refreshReceipt(key, initial);
    } else {
      if (!scopeIsCurrent()) return { status: 'cancelled' };
      if (configurationIsCurrent && !(await configurationIsCurrent()))
        return { status: 'failed' };
      const refreshes: Promise<void>[] = [];
      for (const [otherKey, other] of this.receipts) {
        if (other.target === target && other.status === 'pending') {
          refreshes.push(this.refreshReceipt(otherKey, other));
        }
      }
      await Promise.all(refreshes);
    }
    this.prune();
    const existing = this.receipts.get(key);
    if (!scopeIsCurrent()) return { status: 'cancelled' };
    if (initial && existing !== initial) return { status: 'failed' };
    if (existing) {
      if (existing.requestKey && existing.requestKey !== requestKey)
        return { status: 'failed' };
      if (existing.scopeIsCurrent && !existing.scopeIsCurrent())
        return { status: 'cancelled' };
      if (existing.status === 'completed')
        return { status: 'completed', completion: existing.completion };
      if (existing.status !== 'pending') return { status: existing.status };
      // Discovery/presentation may still be running. Share its actual outcome,
      // never synthesize a pending URL or extend the admitted start deadline.
      return existing.handoff ?? { status: 'failed' };
    }
    const deadline = request.startDeadlineMs;
    if (
      !Number.isSafeInteger(deadline) ||
      deadline <= Date.now() ||
      deadline > Date.now() + MAX_START_MS ||
      this.receipts.size >= MAX_RECEIPTS
    )
      return { status: 'failed' };
    for (const other of this.receipts.values()) {
      if (
        other.target === target &&
        other.status === 'pending' &&
        other.scopeIsCurrent?.()
      )
        return { status: 'failed' };
    }
    const record: Receipt = {
      status: 'pending',
      target,
      requestKey,
      expiresAt: deadline,
      scopeIsCurrent,
      configurationIsCurrent,
    };
    const handoff = new Promise<StartDeviceMcpOAuthResult>((resolve) => {
      record.deliver = resolve;
    });
    record.handoff = handoff;
    this.receipts.set(key, record);
    // Comparing record identity also fences late work after an expired queue
    // entry has been pruned and a retry admitted under the same UUID.
    const isLive = (): boolean =>
      record.status === 'pending' &&
      Date.now() < record.expiresAt &&
      this.receipts.get(key) === record &&
      scopeIsCurrent();
    const assertStarting = (): void => {
      if (!isLive() || Date.now() >= deadline)
        throw new Error('Sign-in was cancelled or expired.');
    };
    const settle = (status: TerminalStatus): void => {
      if (record.status !== 'pending') return;
      record.status = scopeIsCurrent() ? status : 'cancelled';
      record.expiresAt = Date.now() + MAX_START_MS;
      record.deliver?.(
        record.status === 'completed'
          ? { status: 'completed', completion: record.completion }
          : { status: record.status },
      );
      // Release the authorization URL when a pending flow finishes.
      delete record.handoff;
      delete record.deliver;
    };
    void run({
      assertStarting,
      isLive,
      settle,
      presenting: (flowId) => {
        assertStarting();
        record.flowId = flowId;
        record.expiresAt = Date.now() + MCP_OAUTH_CALLBACK_TTL_MS;
      },
    })
      .then(async (result) => {
        await this.refreshReceipt(key, record);
        if (!isLive()) {
          settle('failed');
          return;
        }
        if (result.status === 'completed') {
          record.completion = result.completion;
          settle('completed');
        } else record.deliver?.(result);
      })
      .catch(() => settle('failed'));
    return handoff;
  }

  async poll(
    ownerId: number,
    attemptId: string,
  ): Promise<McpOAuthAttemptStatus> {
    this.prune();
    const key = this.key(ownerId, attemptId);
    const record = this.receipts.get(key);
    if (!record) return 'unknown';
    await this.refreshReceipt(key, record);
    this.prune();
    if (this.receipts.get(key) !== record) return 'unknown';
    return record.scopeIsCurrent && !record.scopeIsCurrent()
      ? 'cancelled'
      : record.status;
  }

  async cancelByFlow(
    ownerId: number | undefined,
    flowId: string,
  ): Promise<void> {
    for (const [key, receipt] of this.receipts) {
      if (receipt.flowId === flowId && !key.startsWith(`${ownerId}:`))
        throw new Error('This sign-in belongs to another window.');
    }
    await this.cancelFlow(flowId);
  }

  async cancel(ownerId: number, attemptId: string): Promise<void> {
    this.prune();
    const key = this.key(ownerId, attemptId);
    const record = this.receipts.get(key);
    if (!record) {
      // Cancellation can arrive before admission. Retain it for every valid start deadline.
      if (this.receipts.size >= MAX_RECEIPTS)
        throw new Error('Too many sign-in requests.');
      this.receipts.set(key, {
        status: 'cancelled',
        expiresAt: Date.now() + MAX_START_MS,
      });
    } else {
      const flowId = this.cancelReceipt(record);
      if (flowId) await this.cancelFlow(flowId);
    }
  }

  cancelOwner(ownerId: number): void {
    const flows: string[] = [];
    for (const [key, record] of this.receipts) {
      if (!key.startsWith(`${ownerId}:`)) continue;
      const flowId = this.cancelReceipt(record);
      if (flowId) flows.push(flowId);
    }
    void Promise.allSettled(flows.map((flowId) => this.cancelFlow(flowId)));
  }

  private cancelReceipt(record: Receipt): string | undefined {
    if (record.status !== 'pending') return undefined;
    record.status = 'cancelled';
    record.deliver?.({ status: 'cancelled' });
    delete record.handoff;
    delete record.deliver;
    record.expiresAt = Date.now() + MAX_START_MS;
    return record.flowId;
  }
}
