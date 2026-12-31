import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { basename } from 'node:path';
import {
  app,
  session,
  type CallbackResponse,
  type OnBeforeRequestListenerDetails,
  type Session,
  type WebRequestFilter,
} from 'electron';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  installLocalOnlyNodeEgressGuard,
  markLocalOnlyNodeEgressReady,
} from './egress-guard-node';
import { recordBlockedEgress, setEgressLogWarn } from './egress-log';
import { evaluateEgressUrl } from './egress-policy';
import { isEgressGuardedBuild } from './profile';

const EXEMPT_PERSISTENT_PARTITION_PREFIXES = ['canopy-browser-'] as const;
const EXEMPT_IN_MEMORY_PARTITIONS = ['mcp-oauth'] as const;

type RequestCallback = (response: CallbackResponse) => void;
type RequestListener = (
  details: OnBeforeRequestListenerDetails,
  callback: RequestCallback,
) => void;

interface Delegate {
  readonly listener: RequestListener;
  readonly include: readonly RegExp[] | null;
  readonly exclude: readonly RegExp[];
  readonly types: ReadonlySet<string> | null;
}

function matchPattern(pattern: string): RegExp {
  if (pattern === '<all_urls>') return /^/;
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

function isWebRequestFilter(value: unknown): value is WebRequestFilter {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray(Reflect.get(value, 'urls'))
  );
}

function isRequestListener(value: unknown): value is RequestListener {
  return typeof value === 'function';
}

function delegateFrom(args: readonly unknown[]): Delegate | null {
  const [first, second] = args;
  if (isRequestListener(first)) {
    return { listener: first, include: null, exclude: [], types: null };
  }
  if (isWebRequestFilter(first) && isRequestListener(second)) {
    return {
      listener: second,
      include: first.urls.map(matchPattern),
      exclude: (first.excludeUrls ?? []).map(matchPattern),
      types: first.types ? new Set(first.types) : null,
    };
  }
  return null;
}

function delegateMatches(
  delegate: Delegate,
  details: OnBeforeRequestListenerDetails,
): boolean {
  if (delegate.types && !delegate.types.has(details.resourceType)) return false;
  if (delegate.exclude.some((re) => re.test(details.url))) return false;
  return delegate.include === null
    ? true
    : delegate.include.some((re) => re.test(details.url));
}

const sessionLabels = new WeakMap<Session, string>();
const inMemoryPartitions = new WeakMap<Session, string>();

function recordInMemoryPartitions(): void {
  const fromPartition = session.fromPartition.bind(session);
  Object.defineProperty(session, 'fromPartition', {
    configurable: true,
    writable: true,
    value: (...args: Parameters<typeof session.fromPartition>): Session => {
      const created = fromPartition(...args);
      if (!created.storagePath) inMemoryPartitions.set(created, args[0]);
      return created;
    },
  });
}

function sessionLabel(target: Session): string {
  const cached = sessionLabels.get(target);
  if (cached !== undefined) return cached;
  let label: string;
  if (target === session.defaultSession) {
    label = 'default';
  } else {
    const storagePath = target.storagePath;
    label = storagePath
      ? `session:${basename(storagePath)}`
      : `session:${inMemoryPartitions.get(target) ?? 'in-memory'}`;
  }
  sessionLabels.set(target, label);
  return label;
}

function isExemptSession(label: string): boolean {
  if (!label.startsWith('session:')) return false;
  const partition = label.slice('session:'.length);
  return (
    EXEMPT_PERSISTENT_PARTITION_PREFIXES.some((prefix) =>
      partition.startsWith(prefix),
    ) || EXEMPT_IN_MEMORY_PARTITIONS.some((name) => name === partition)
  );
}

function sourceFor(
  label: string,
  details: OnBeforeRequestListenerDetails,
): string {
  if (label !== 'default') return label;
  return details.webContentsId === undefined ? 'main-net' : 'renderer';
}

const guardedSessions = new WeakSet<Session>();
const SPELLCHECK_DICTIONARY_BLACKHOLE_URL = 'http://127.0.0.1:9/';

function guardSession(target: Session): void {
  if (guardedSessions.has(target)) return;
  guardedSessions.add(target);
  if (hostOperatingSystem() !== 'darwin') {
    target.setSpellCheckerDictionaryDownloadURL(
      SPELLCHECK_DICTIONARY_BLACKHOLE_URL,
    );
    target.spellCheckerEnabled = false;
  }
  const webRequest = target.webRequest;
  const register = webRequest.onBeforeRequest.bind(webRequest);
  let delegate: Delegate | null = null;

  register((details, callback: RequestCallback) => {
    const label = sessionLabel(target);
    if (!isExemptSession(label)) {
      const decision = evaluateEgressUrl(details.url);
      if (!decision.allowed) {
        recordBlockedEgress(decision.host, sourceFor(label, details));
        callback({ cancel: true });
        return;
      }
    }
    if (delegate && delegateMatches(delegate, details)) {
      delegate.listener(details, callback);
      return;
    }
    callback({});
  });

  Object.defineProperty(webRequest, 'onBeforeRequest', {
    configurable: true,
    writable: true,
    value: (...args: unknown[]): void => {
      delegate = delegateFrom(args);
    },
  });
}

let installed = false;

export function installLocalOnlyEgressGuard(): void {
  if (installed || !isEgressGuardedBuild()) return;
  setEgressLogWarn(logMainProcessWarn);
  installLocalOnlyNodeEgressGuard();
  recordInMemoryPartitions();
  app.on('session-created', (created) => {
    guardSession(created);
  });
  void app.whenReady().then((): void => {
    guardSession(session.defaultSession);
    markLocalOnlyNodeEgressReady();
  });
  installed = true;
}
