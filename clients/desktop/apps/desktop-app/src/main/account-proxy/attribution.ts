import { parseAccountProxyTraceId } from '@canopy/desktop-shared/lib/account-proxy';
import type { AccountProxySessionAccount } from '@canopy/desktop-shared/types/account-proxy';
import type { AgentAuditAccountProxyUsage } from '@canopy/execution-engine/types/observability';

export interface AccountProxyAccountFacts {
  readonly label: string;
  readonly provider: string;
}

export type AccountProxyAccountLookup = (
  authIndex: string,
  connectionId: string,
) => AccountProxyAccountFacts | null;

interface AccountRecord {
  requests: number;
  label: string | null;
  provider: string | null;
}

interface SessionRecord {
  version: number;
  connectionId: string;
  lastAuthIndex: string | null;
  readonly accounts: Map<string, AccountRecord>;
}

export interface AccountProxySessionSnapshot {
  readonly version: number;
  readonly connectionId: string;
  readonly lastAuthIndex: string | null;
  readonly accounts: readonly {
    readonly authIndex: string;
    readonly requests: number;
    readonly label: string | null;
    readonly provider: string | null;
  }[];
}

export interface AccountProxyRecordedSessionResponse {
  readonly sessionId: string;
  readonly sessionVersion: number;
  readonly connectionId: string;
  readonly authIndex: string;
  readonly label: string | null;
  readonly provider: string | null;
  readonly movesChat: boolean;
}

const MAX_SESSIONS = 500;
const UNADDRESSABLE_SESSION_PREFIX = 'ephemeral:';
const sessions = new Map<string, SessionRecord>();

type RecordedSessionResponseSink = (
  event: AccountProxyRecordedSessionResponse,
) => void;
let recordedSessionResponseSink: RecordedSessionResponseSink | null = null;

export function registerAccountProxySessionRecordSink(
  sink: RecordedSessionResponseSink,
): () => void {
  recordedSessionResponseSink = sink;
  return (): void => {
    if (recordedSessionResponseSink === sink) {
      recordedSessionResponseSink = null;
    }
  };
}

function forwardRecordedResponseToDaemon(
  event: AccountProxyRecordedSessionResponse,
): void {
  if (!recordedSessionResponseSink) return;
  try {
    recordedSessionResponseSink(event);
  } catch {}
}

export interface AccountProxyAccountChange {
  readonly sessionId: string;
  readonly authIndex: string;
  readonly previousAuthIndex: string;
}

export interface AccountProxyResponse {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly authIndex: string;
  readonly label: string | null;
  readonly provider: string | null;
  readonly daemonTurn?: true;
}

type ChangeListener = (change: AccountProxyAccountChange) => void;
type ResponseListener = (response: AccountProxyResponse) => void;
const changeListeners = new Set<ChangeListener>();
const responseListeners = new Set<ResponseListener>();

export function onAccountProxyAccountChange(
  listener: ChangeListener,
): () => void {
  changeListeners.add(listener);
  return (): void => {
    changeListeners.delete(listener);
  };
}

export function onAccountProxyResponse(listener: ResponseListener): () => void {
  responseListeners.add(listener);
  return (): void => {
    responseListeners.delete(listener);
  };
}

function notify<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(value);
    } catch {}
  }
}

export function recordAccountProxyResponse(options: {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly traceHeader: string | null;
  readonly lookupAccount: AccountProxyAccountLookup;
  readonly movesChat: boolean;
  readonly daemonTurn?: boolean;
}): void {
  const { sessionId, connectionId, movesChat, daemonTurn } = options;
  if (sessionId.startsWith(UNADDRESSABLE_SESSION_PREFIX)) return;
  const trace = parseAccountProxyTraceId(options.traceHeader);
  if (!trace) return;
  let record = sessions.get(sessionId);
  const nextVersion = (record?.version ?? 0) + 1;
  if (record) {
    sessions.delete(sessionId);
  } else {
    if (sessions.size >= MAX_SESSIONS) {
      const leastRecent = sessions.keys().next().value;
      if (leastRecent !== undefined) sessions.delete(leastRecent);
    }
    record = {
      version: nextVersion,
      connectionId,
      lastAuthIndex: null,
      accounts: new Map(),
    };
  }
  if (record.connectionId !== connectionId) {
    record = {
      version: nextVersion,
      connectionId,
      lastAuthIndex: null,
      accounts: new Map(),
    };
  } else {
    record.version = nextVersion;
  }
  sessions.set(sessionId, record);
  const facts = options.lookupAccount(trace.authIndex, connectionId);
  const account = record.accounts.get(trace.authIndex) ?? {
    requests: 0,
    label: null,
    provider: null,
  };
  account.requests += 1;
  if (facts) {
    account.label = facts.label;
    account.provider = facts.provider;
  }
  record.accounts.set(trace.authIndex, account);
  const previous = record.lastAuthIndex;
  if (movesChat) record.lastAuthIndex = trace.authIndex;
  forwardRecordedResponseToDaemon({
    sessionId,
    sessionVersion: nextVersion,
    connectionId,
    authIndex: trace.authIndex,
    label: account.label,
    provider: account.provider,
    movesChat,
  });
  notify(responseListeners, {
    sessionId,
    connectionId,
    authIndex: trace.authIndex,
    label: account.label,
    provider: account.provider,
    ...(daemonTurn && { daemonTurn: true }),
  });
  if (
    !daemonTurn &&
    movesChat &&
    previous !== null &&
    previous !== trace.authIndex
  ) {
    notify(changeListeners, {
      sessionId,
      authIndex: trace.authIndex,
      previousAuthIndex: previous,
    });
  }
}

export function getAccountProxySessionSnapshot(
  sessionId: string,
): AccountProxySessionSnapshot | null {
  const record = sessions.get(sessionId);
  if (!record || record.accounts.size === 0) return null;
  return {
    version: record.version,
    connectionId: record.connectionId,
    lastAuthIndex: record.lastAuthIndex,
    accounts: Array.from(record.accounts.entries()).map(
      ([authIndex, account]) => ({
        authIndex,
        requests: account.requests,
        label: account.label,
        provider: account.provider,
      }),
    ),
  };
}

export function getAccountProxySessionAccounts(
  sessionId: string,
): AccountProxySessionAccount[] {
  const record = sessions.get(sessionId);
  if (!record) return [];
  return Array.from(record.accounts.entries())
    .map(([authIndex, account]) => ({
      connectionId: record.connectionId,
      authIndex,
      requests: account.requests,
      current: authIndex === record.lastAuthIndex,
      label: account.label,
      provider: account.provider,
    }))
    .sort((a, b) => b.requests - a.requests);
}

export function getAccountProxySessionUsage(
  sessionId: string,
): AgentAuditAccountProxyUsage | null {
  const record = sessions.get(sessionId);
  if (!record || record.accounts.size === 0) return null;
  return {
    connectionId: record.connectionId,
    accounts: getAccountProxySessionAccounts(sessionId).map((account) => ({
      authIndex: account.authIndex,
      ...(account.label !== null ? { label: account.label } : {}),
      ...(account.provider !== null ? { provider: account.provider } : {}),
      requests: account.requests,
    })),
  };
}
