/**
 * The Electron egress guard (docs/local-only-build.md). Installed only in a
 * local-only or self-host build (`isEgressGuardedBuild()`); it blocks and logs
 * every outbound request from Electron main and its sessions to a host
 * `egress-policy.ts` does not allow. In a self-host build the policy also
 * allows the configured server's origin and the relay origin it handed out;
 * the Node layer matches those by host and port (a socket carries no
 * scheme), the Chromium layer by scheme family, host and port.
 *
 * Two layers:
 *
 * - **Node (`./egress-guard-node`).** `net.Socket.prototype.connect`, kept free
 *   of Electron imports so both Electron main and any plain Node entry point
 *   can install it.
 * - **Chromium (this module).** `session.webRequest.onBeforeRequest` on every
 *   session, covering `http(s):` and `ws(s):` from renderers and from
 *   Electron's `net` module. Electron keeps one listener per session, and other
 *   main modules own that listener on some sessions (the visual preview
 *   session, browser profiles), so the guard installs its listener first and
 *   turns the session's `onBeforeRequest` into a composer: a later registration
 *   becomes the delegate the guard calls for requests it allows, and can no
 *   longer replace the guard. In-app browser partitions (browsing is user
 *   driven) and the MCP OAuth partition are exempt by partition.
 *
 * Not covered, listed under "Known limits": utility processes, worker
 * threads and child processes (children get environment opt-outs), UDP
 * (`dgram`) and DNS lookups, native addons that open sockets themselves,
 * and Chromium traffic that never reaches `webRequest`. Windows and Linux
 * spellchecking is disabled here to prevent its automatic CDN dictionary
 * downloads; macOS uses the local system spellchecker.
 */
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

/** Partition-name prefixes of the in-app browser's persistent sessions. */
const EXEMPT_PERSISTENT_PARTITION_PREFIXES = ['canopy-browser-'] as const;
/**
 * In-memory partitions exempt from the guard. Each must be created through
 * `session.fromPartition`, which is how the guard learns its name:
 * `browser-service.ts` creates `mcp-oauth` that way. A partition set through
 * `webPreferences.partition` stays unnamed and is guarded.
 */
const EXEMPT_IN_MEMORY_PARTITIONS = ['mcp-oauth'] as const;

// ---------------------------------------------------------------------------
// Chromium layer
// ---------------------------------------------------------------------------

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

/**
 * A delegate's `urls` / `excludeUrls` patterns, as a regex where `*` matches
 * any run of characters. This covers what main registers today (no filter,
 * `<all_urls>`, and the browser service's `file:` pattern); it is not
 * Chromium's full match-pattern
 * grammar (no `*.` host or port rules), so a new filtered registration on a
 * guarded session must keep to that subset.
 */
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
/**
 * Partition names of in-memory sessions, recorded as `session.fromPartition`
 * returns them. An in-memory session has no `storagePath` to name it, and
 * asking `fromPartition` afterwards would create the partition if it did not
 * exist yet.
 */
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

/** `renderer`, `main-net`, or `session:<partition>`. */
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
/** Loopback discard port: a dictionary download pointed here goes nowhere. */
const SPELLCHECK_DICTIONARY_BLACKHOLE_URL = 'http://127.0.0.1:9/';

function guardSession(target: Session): void {
  if (guardedSessions.has(target)) return;
  guardedSessions.add(target);
  // Hunspell downloads bypass webRequest, so the request guard cannot stop
  // them. macOS uses its system dictionaries without a network download.
  // Exempt browser partitions too: the download is automatic, not browsing.
  // The loopback URL catches a download Chromium began before this ran.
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

  // Later registrations compose behind the guard instead of replacing it.
  Object.defineProperty(webRequest, 'onBeforeRequest', {
    configurable: true,
    writable: true,
    value: (...args: unknown[]): void => {
      delegate = delegateFrom(args);
    },
  });
}

let installed = false;

/**
 * Installs both the Node socket guard and the Chromium session guard when an
 * egress-guarded profile is on. Call at the top of Electron main's entry,
 * before any module that can open a connection initializes. The session hook
 * is registered before `ready`; the default session is guarded once the app
 * is ready, which also ends the policy's fail-closed window once
 * `local-only.json` has been read.
 */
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
