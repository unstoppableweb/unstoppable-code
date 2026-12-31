import {
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  mcpServerStatusAuthStatusV1,
  type CoreIntegrationMcpOAuthEvent,
  type CoreIntegrationMcpOAuthStatusFacts,
} from '@canopy/protocol/canopy-core';
import {
  mcpOAuthAuthStatusForDefinition,
  mcpOAuthAuthStatusForPreflight,
  type McpOAuthAuthStatusResult,
} from '@canopy/core-runtime/node/mcp-oauth/status';
import {
  mcpOAuthAttachReadsStore,
  mcpOAuthStatusBindingForDefinition,
} from '@canopy/core-runtime/node/mcp-oauth/subject';
import { mcpServerConfigHasAuthToken } from '@canopy/core-runtime/node/catalog/mcp-server-security';
import {
  openMcpOAuthEventsInDaemon,
  readMcpOAuthStatusInDaemon,
  type McpOAuthStatusReadSubject,
} from '../lib/daemon-mcp-server-route';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonOwnerQuitting } from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  revokeAllMcpOAuthCredentialScopes,
  revokeMcpOAuthCredentialScope,
} from './oauth-credentials';

export type { McpOAuthAuthStatusResult };

export type McpOAuthFactsDefinition = {
  readonly id: string;
  readonly url?: string;
  readonly oauth?: {
    readonly clientId?: string;
    readonly tokenUrl?: string;
  };
};

export const MCP_OAUTH_STATUS_UNKNOWN: McpOAuthAuthStatusResult = {
  status: mcpServerStatusAuthStatusV1('unknown'),
};

export class McpOAuthFactsUnavailableError extends Error {
  constructor() {
    super('MCP sign-in status is temporarily unavailable.');
    this.name = 'McpOAuthFactsUnavailableError';
  }
}

export interface McpOAuthFactsChange {
  readonly serverIds: readonly string[];
  readonly resync: boolean;
}

const REVOCATION_REASONS: ReadonlySet<string> = new Set([
  'cleared',
  'invalidated',
  'errored',
  'migrated',
  'regranted',
]);

const STATUS_READ_BATCH_MAX = 512;
const EVENTS_RETRY_MIN_MS = 1_000;
const EVENTS_RETRY_MAX_MS = 60_000;
const LASTING_REFUSALS: ReadonlySet<string> = new Set([
  'not_advertised',
  'data_root',
  'declined_capability',
  'declined_permission',
]);

type Facts = CoreIntegrationMcpOAuthStatusFacts;

interface PendingRead {
  readonly subject: McpOAuthStatusReadSubject;
  readonly bindingKey: string;
  readonly resolve: (facts: Facts | null) => void;
}

const cache = new Map<string, Map<string, Facts>>();
let generation = 0;
let queued: PendingRead[] = [];
let flushScheduled = false;

let stream: { readonly handle: object; close(): void } | null = null;
let phase: 'idle' | 'opening' | 'refused' = 'idle';
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = EVENTS_RETRY_MIN_MS;
let reportedFailure: string | null = null;

let changeListener: ((change: McpOAuthFactsChange) => void) | null = null;
let pendingChange: { serverIds: Set<string>; resync: boolean } | null = null;

function scopeKey(serverId: string, configId: string): string {
  return `${serverId}\0${configId}`;
}

function subjectFor(
  definition: McpOAuthFactsDefinition,
  configId: string,
): McpOAuthStatusReadSubject {
  return {
    serverId: definition.id,
    configId,
    binding: mcpOAuthStatusBindingForDefinition(definition),
  };
}

function cached(
  subject: McpOAuthStatusReadSubject,
  bindingKey: string,
): Facts | undefined {
  return cache
    .get(scopeKey(subject.serverId, subject.configId))
    ?.get(bindingKey);
}

function store(
  subject: McpOAuthStatusReadSubject,
  bindingKey: string,
  facts: Facts,
): void {
  const scope = scopeKey(subject.serverId, subject.configId);
  let byBinding = cache.get(scope);
  if (!byBinding) {
    byBinding = new Map();
    cache.set(scope, byBinding);
  }
  byBinding.set(bindingKey, facts);
}

async function sendBatch(batch: readonly PendingRead[]): Promise<void> {
  const unique = new Map<string, PendingRead[]>();
  for (const read of batch) {
    const key = `${scopeKey(read.subject.serverId, read.subject.configId)}\0${read.bindingKey}`;
    const reads = unique.get(key);
    if (reads) reads.push(read);
    else unique.set(key, [read]);
  }
  const groups = [...unique.values()];
  for (let start = 0; start < groups.length; start += STATUS_READ_BATCH_MAX) {
    const chunk = groups.slice(start, start + STATUS_READ_BATCH_MAX);
    const observed = generation;
    const subscribed = stream !== null;
    let facts: readonly Facts[] | null;
    try {
      facts = await readMcpOAuthStatusInDaemon(
        chunk.map(([first]) => first.subject),
      );
    } catch {
      facts = null;
    }
    chunk.forEach((reads, index) => {
      const value = facts?.[index] ?? null;
      const [first] = reads;
      if (value && subscribed && stream !== null && generation === observed)
        store(first.subject, first.bindingKey, value);
      for (const read of reads) read.resolve(value);
    });
  }
}

function flush(): void {
  flushScheduled = false;
  const batch = queued;
  queued = [];
  if (batch.length > 0) void sendBatch(batch);
}

function readFacts(subject: McpOAuthStatusReadSubject): Promise<Facts | null> {
  watchMcpOAuthEvents();
  const bindingKey = JSON.stringify(subject.binding);
  const hit = cached(subject, bindingKey);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    queued.push({ subject, bindingKey, resolve });
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(flush);
  });
}

export async function readMcpOAuthAuthStatusForDefinition(
  definition: McpOAuthFactsDefinition,
  config: { readonly id: string },
): Promise<McpOAuthAuthStatusResult> {
  const facts = await readFacts(subjectFor(definition, config.id));
  return facts
    ? mcpOAuthAuthStatusForDefinition(facts)
    : MCP_OAUTH_STATUS_UNKNOWN;
}

export async function readMcpOAuthAuthStatusForPreflight(
  definition: McpOAuthFactsDefinition,
  config: { readonly id: string },
): Promise<McpOAuthAuthStatusResult | null> {
  const facts = await readFacts(subjectFor(definition, config.id));
  return facts ? mcpOAuthAuthStatusForPreflight(facts) : null;
}

export async function readMcpOAuthTokenRevision(
  definition: McpOAuthFactsDefinition,
  configId: string,
): Promise<string> {
  const facts = await readFacts(subjectFor(definition, configId));
  if (!facts) throw new McpOAuthFactsUnavailableError();
  return facts.revision;
}

export function mcpOAuthToolsCacheReachesSignIn(
  definition: McpOAuthFactsDefinition,
  config: { readonly id: string; readonly authToken?: unknown },
  handler: string | undefined,
  vaultSlots: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): boolean {
  const { authToken } = config;
  const hasToken =
    typeof authToken === 'string'
      ? mcpServerConfigHasAuthToken({ id: config.id, authToken }, vaultSlots)
      : Boolean(authToken);
  return (
    handler === 'canopy' &&
    mcpOAuthAttachReadsStore(definition, {
      authToken: hasToken ? 'set' : undefined,
    })
  );
}

export function readMcpOAuthToolsCacheRevision(
  definition: McpOAuthFactsDefinition,
  config: { readonly id: string; readonly authToken?: unknown },
  handler: string | undefined,
  vaultSlots: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): Promise<string> {
  return mcpOAuthToolsCacheReachesSignIn(
    definition,
    config,
    handler,
    vaultSlots,
  )
    ? readMcpOAuthTokenRevision(definition, config.id)
    : Promise.resolve('missing');
}

export function setMcpOAuthFactsChangedListener(
  listener: ((change: McpOAuthFactsChange) => void) | null,
): void {
  changeListener = listener;
}

function deliverChange(): void {
  const change = pendingChange;
  pendingChange = null;
  if (!change || !changeListener) return;
  try {
    changeListener({ serverIds: [...change.serverIds], resync: change.resync });
  } catch (error) {
    logMainProcessWarn('MCP sign-in change listener failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function noteChange(serverId: string | null): void {
  if (!pendingChange) {
    pendingChange = { serverIds: new Set(), resync: false };
    queueMicrotask(deliverChange);
  }
  if (serverId === null) pendingChange.resync = true;
  else pendingChange.serverIds.add(serverId);
}

function applyEvent(event: CoreIntegrationMcpOAuthEvent): void {
  generation += 1;
  if (event.kind === 'resync') {
    cache.clear();
    revokeAllMcpOAuthCredentialScopes();
    noteChange(null);
    return;
  }
  cache.delete(scopeKey(event.serverId, event.configId));
  if (REVOCATION_REASONS.has(event.reason))
    revokeMcpOAuthCredentialScope(event.serverId, event.configId);
  noteChange(event.serverId);
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (
      isDaemonOwnerQuitting() ||
      getElectronDaemonHealth().getHold() !== 'none'
    )
      return;
    openStream();
  }, retryDelayMs);
  retryTimer.unref();
  retryDelayMs = Math.min(retryDelayMs * 2, EVENTS_RETRY_MAX_MS);
}

function reportFailure(message: string): void {
  if (message === reportedFailure) return;
  reportedFailure = message;
  logMainProcessWarn('MCP sign-in live updates failed', { error: message });
}

function detach(handle: object, openedAt: number, failure?: string): void {
  const current = stream;
  if (current?.handle !== handle) return;
  stream = null;
  current.close();
  generation += 1;
  cache.clear();
  if (Date.now() - openedAt >= EVENTS_RETRY_MAX_MS) {
    retryDelayMs = EVENTS_RETRY_MIN_MS;
    reportedFailure = null;
  } else if (failure !== undefined) reportFailure(failure);
  scheduleRetry();
}

function openFailed(): void {
  phase = 'idle';
  scheduleRetry();
}

function openStream(): void {
  const wasRefused = phase === 'refused';
  phase = 'opening';
  void openMcpOAuthEventsInDaemon().then(
    (opened) => {
      if (typeof opened === 'string') {
        if (LASTING_REFUSALS.has(opened)) phase = 'refused';
        else openFailed();
        return;
      }
      const { handle, signal } = opened;
      if (signal.aborted) {
        handle.close();
        openFailed();
        return;
      }
      phase = 'idle';
      if (wasRefused) retryDelayMs = EVENTS_RETRY_MIN_MS;
      const openedAt = Date.now();
      let unsubscribe = (): void => undefined;
      const lost = (): void => detach(handle, openedAt);
      stream = {
        handle,
        close: (): void => {
          signal.removeEventListener('abort', lost);
          unsubscribe();
          handle.close();
        },
      };
      signal.addEventListener('abort', lost, { once: true });
      unsubscribe = handle.onFrame((frame) => {
        if (stream?.handle !== handle) return;
        if (frame.kind === 'item') applyEvent(frame.item);
        else
          detach(
            handle,
            openedAt,
            frame.outcome === 'error' ? frame.error?.message : undefined,
          );
      });
    },
    (error: unknown) => {
      reportFailure(error instanceof Error ? error.message : String(error));
      openFailed();
    },
  );
}

export function watchMcpOAuthEvents(reconnected = false): void {
  if (stream) return;
  if (phase === 'refused') {
    scheduleRetry();
    return;
  }
  if (reconnected) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryDelayMs = EVENTS_RETRY_MIN_MS;
  }
  if (phase === 'idle' && !retryTimer) openStream();
}
