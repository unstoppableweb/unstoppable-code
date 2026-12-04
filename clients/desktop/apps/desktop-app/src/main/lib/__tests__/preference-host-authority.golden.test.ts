// Golden for main's host consumers under a daemon-owned preferences row
// (CAN-8593, part of the CAN-7993 outbox suite): the store's own daemon port
// (the outbox around the client) over the daemon module's real handlers, with
// main's live usage-data policy, suggestions gate, one-window switch and
// startup seed. Each case loads fresh app modules, so the store builds its one
// port over the case's data root; a session stands in for the connection only.
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  CanopyClientError,
  CanopyClientInstructionOptions,
  CanopyClientStreamOptions,
  CanopyEventFrame,
  CanopyEventHandle,
} from '@canopy/core-client';
import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type { PreferencesCodec } from '@canopy/core-runtime/node/preferences';
import { createConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import {
  createDaemonPreferences,
  type DaemonPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  createCoreConfigDocumentHandlers,
  type CoreConfigDocumentHandlers,
} from '@canopy/core-runtime/node/preferences/document-handlers';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage/storage-ownership.generated';
import type { CanopyHandlerContext } from '@canopy/core-runtime/runtime/types';
import { resolveOneWindowEnabled } from '@canopy/desktop-shared/lib/one-window';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  CoreEventsAckParamsSchema,
  CoreEventsSubscribeParamsSchema,
  type CanopySchemaInput,
} from '@canopy/protocol/canopy-core';
import {
  CONFIG_DOCUMENT_WRITES_HELD_REASON,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  ConfigDocumentOwnerUpdateParamsSchema,
  ConfigDocumentUpdateParamsSchema,
  ConfigLoadErrorAcknowledgeParamsSchema,
  type ConfigDocumentGetResult,
  type ConfigDocumentOwnerUpdateParams,
  type ConfigDocumentUpdateParams,
  type ConfigDocumentUpdateResult,
  type ConfigLegacyClientLocalGetResult,
} from '@canopy/protocol/canopy-core/core';
import type * as AtomicFileModule from '@canopy/execution-engine/node/lib/atomic-file';
import type * as RuleRevisionsModule from '../../approvals/rule-revisions';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from '../../canopy-runtime/daemon-owner-identity';
import type {
  PreferencesDocumentOwnerClient,
  PreferencesDocumentSessionClient,
} from '../../canopy-runtime/daemon-preferences-route';
import type * as DaemonHealthModule from '../../canopy-runtime/electron-daemon-health';
import type * as AppIdentityModule from '../app-identity';
import type * as OneWindowModule from '../one-window-switch';
import type * as EffectsModule from '../preference-commit-effects';
import type * as HostAuthorityModule from '../preference-host-authority';
import type * as PreferencesStoreModule from '../preferences-store';
import type * as SuggestionsGateModule from '../suggestions-gate';
import type * as SuggestionsPreferencesModule from '../suggestions-preferences';
import type * as PolicyModule from '../usage-data-policy';
import type * as PolicyHostModule from '../usage-data-policy-host';

let mockPreferencesFilePath = '';
jest.mock('../paths', () => ({
  ...jest.requireActual<Record<string, unknown>>('../paths'),
  getPreferencesFilePath: (): string => mockPreferencesFilePath,
  getClientPreferencesFilePath: (): string =>
    `${mockPreferencesFilePath}.client.json`,
}));
jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: (): string => '/tmp', on: jest.fn() },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
  nativeTheme: { themeSource: 'system' },
  shell: { openPath: jest.fn() },
}));
// The rows flipped through the seam: main asks with no rows and gets the
// daemon port; the compiled rows stay legacy.
jest.mock('@canopy/core-runtime/node/preferences/daemon-writer-row', () => {
  const actual = jest.requireActual<{
    isDaemonPreferencesWriter: (rows?: readonly unknown[]) => boolean;
  }>('@canopy/core-runtime/node/preferences/daemon-writer-row');
  return {
    ...actual,
    isDaemonPreferencesWriter: (rows?: readonly unknown[]): boolean =>
      rows === undefined ? true : actual.isDaemonPreferencesWriter(rows),
  };
});
// The store's own port reaches the case's sessions.
const mockApp: { host: PreferencesStoreModule.DaemonPreferencesHost | null } = {
  host: null,
};
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonPreferenceSessions: (id: string): Promise<unknown> =>
    mockApp.host === null
      ? Promise.reject(new Error('no host'))
      : mockApp.host.sessions(id),
}));
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../../canopy-runtime/electron-daemon-health',
  ),
  getElectronDaemonHealth: (): Promise<unknown> | undefined =>
    mockApp.host?.health(),
}));
// A case may hold the startup organization-policy read open.
const mockProhibitions: { held: Promise<void> | null } = { held: null };
jest.mock('../telemetry-enforcement-state', () => ({
  loadStoredUsageDataProhibitionByOrganization: async (): Promise<
    Map<string, never>
  > => {
    await mockProhibitions.held;
    return new Map<string, never>();
  },
  recordTelemetryEnforcementReadFailure: jest.fn(),
}));
// A case may hold the next write of the outbox file open.
const mockOutboxWrite: {
  hold: { entered: () => void; held: Promise<void> } | null;
} = { hold: null };
jest.mock('@canopy/execution-engine/node/lib/atomic-file', () => {
  const actual = jest.requireActual<typeof AtomicFileModule>(
    '@canopy/execution-engine/node/lib/atomic-file',
  );
  return {
    ...actual,
    writeFileAtomically: async (
      ...args: Parameters<typeof actual.writeFileAtomically>
    ): ReturnType<typeof actual.writeFileAtomically> => {
      const hold = mockOutboxWrite.hold;
      if (hold !== null && String(args[0]).endsWith('preference-outbox.json')) {
        mockOutboxWrite.hold = null;
        hold.entered();
        await hold.held;
      }
      return actual.writeFileAtomically(...args);
    },
  };
});
// The store as the app's modules import it, unchanged, but each preferences
// read they start is recorded: a case can wait for startup's own read.
const mockStoreReads: Array<Promise<unknown>> = [];
jest.mock('../preferences-store', () => {
  const actual = jest.requireActual<typeof PreferencesStoreModule>(
    '../preferences-store',
  );
  return {
    ...actual,
    readPreferencesFile: (): ReturnType<typeof actual.readPreferencesFile> => {
      const read = actual.readPreferencesFile();
      mockStoreReads.push(read);
      return read;
    },
  };
});

interface App {
  readonly store: typeof PreferencesStoreModule;
  readonly policy: typeof PolicyModule;
  readonly policyHost: typeof PolicyHostModule;
  readonly effects: typeof EffectsModule;
  readonly authority: typeof HostAuthorityModule;
  readonly oneWindow: typeof OneWindowModule;
  readonly health: typeof DaemonHealthModule;
  readonly rules: typeof RuleRevisionsModule;
  readonly gate: typeof SuggestionsGateModule;
  readonly suggestions: typeof SuggestionsPreferencesModule;
  readonly flavor: string;
  /** This load's client error: the route tells refusals apart by class. */
  readonly ClientError: typeof CanopyClientError;
  /** The daemon write latch's refusal, as the dispatcher sends it. */
  writesHeld(): CanopyClientError;
}

/** Fresh app modules: the store builds its one port as it loads. */
function loadApp(): App {
  const loaded: { app?: App } = {};
  jest.isolateModules(() => {
    const client = jest.requireActual<typeof CoreClientModule>(
      '@canopy/core-client',
    );
    const runtime = jest.requireActual<typeof CoreRuntimeModule>(
      '@canopy/core-runtime',
    );
    loaded.app = {
      store: jest.requireActual<typeof PreferencesStoreModule>(
        '../preferences-store',
      ),
      policy: jest.requireActual<typeof PolicyModule>('../usage-data-policy'),
      policyHost: jest.requireActual<typeof PolicyHostModule>(
        '../usage-data-policy-host',
      ),
      effects: jest.requireActual<typeof EffectsModule>(
        '../preference-commit-effects',
      ),
      authority: jest.requireActual<typeof HostAuthorityModule>(
        '../preference-host-authority',
      ),
      oneWindow: jest.requireActual<typeof OneWindowModule>(
        '../one-window-switch',
      ),
      health: jest.requireActual<typeof DaemonHealthModule>(
        '../../canopy-runtime/electron-daemon-health',
      ),
      rules: jest.requireActual<typeof RuleRevisionsModule>(
        '../../approvals/rule-revisions',
      ),
      gate: jest.requireActual<typeof SuggestionsGateModule>(
        '../suggestions-gate',
      ),
      suggestions: jest.requireActual<typeof SuggestionsPreferencesModule>(
        '../suggestions-preferences',
      ),
      flavor: jest
        .requireActual<typeof AppIdentityModule>('../app-identity')
        .getCanopyReleaseFlavor(),
      ClientError: client.CanopyClientError,
      writesHeld: (): CanopyClientError =>
        new client.CanopyClientError(
          runtime.translateCanopyHandlerError(
            CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
              'core.config.document.update'
            ],
            new runtime.CanopyOperationError({
              kind: 'unavailable',
              message: "Preferences can't be saved yet.",
              details: { reason: CONFIG_DOCUMENT_WRITES_HELD_REASON },
              retry: { kind: 'same_request' },
            }),
          ).payload,
        ),
    };
  });
  if (loaded.app === undefined) throw new Error('The app did not load.');
  return loaded.app;
}

const USAGE = ['productAnalytics', 'errorReports'] as const;
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function normalize(payload: Record<string, unknown>): Record<string, unknown> {
  const usage = isObject(payload.usageData) ? payload.usageData : {};
  return {
    ...payload,
    language: typeof payload.language === 'string' ? payload.language : 'en',
    usageData: Object.fromEntries(
      USAGE.map((key) => [key, usage[key] !== false]),
    ),
  };
}
const codec: PreferencesCodec<Record<string, unknown>> = {
  defaults: normalize({}),
  normalize,
  project: (value) => normalize(value),
  inspect: () => null,
  merge: (existing, patch) => normalize({ ...existing, ...patch }),
};
const FLIPPED = STORAGE_OWNERSHIP.map((row) =>
  row.id === 'preferences'
    ? { ...row, transitionOwner: 'daemon' as const }
    : row,
);
const ACCEPTED_AT = '2026-01-01T00:00:00.000Z';
const REACCEPTED_AT = '2026-02-01T00:00:00.000Z';

let roots: string[] = [];
const repositories: DaemonPreferences['repository'][] = [];
const freshRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'preference-host-authority-'));
  roots.push(root);
  return root;
};
const disposers: Array<() => void> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  await Promise.all(repositories.splice(0).map((repo) => repo.flush()));
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
  mockApp.host = null;
  mockProhibitions.held = null;
  mockStoreReads.length = 0;
  mockOutboxWrite.hold = null;
});

const context = (
  clientInstanceId: string,
  key: string = randomUUID(),
): CanopyHandlerContext => ({
  requestId: `request-${key}`,
  caller: {
    principalId: `principal-${clientInstanceId}`,
    clientInstanceId,
    authorityId: 'authority-1',
    interfaceKind: 'test',
    grants: ['core.config.document.write', 'core.config.document.own'],
  },
  metadata: { idempotencyKey: key },
  signal: new AbortController().signal,
});

/** The daemon's write latch and connection faults, as the case sets them. */
interface DaemonState {
  /** Saves admitted; a held restore recovers only once true. */
  open: boolean;
  /** Every update's reply is lost before the daemon applies it. */
  loseUpdates: boolean;
  /** Runs once the next update is applied, before its reply. */
  afterUpdate: (() => void) | null;
}
/** `restartDaemon` replaces all but its root. */
interface Daemon {
  handlers: CoreConfigDocumentHandlers;
  events: ReturnType<typeof createConfigCommitEvents>;
  preferences: DaemonPreferences;
  readonly root: string;
  state: DaemonState;
}
/**
 * A new daemon process on the same root, in place: sessions opened after it
 * reach it, and its keyed outcomes and cached document are gone.
 */
function restartDaemon(daemon: Daemon, open: boolean): void {
  const next = startDaemon(daemon.root, open);
  daemon.handlers = next.handlers;
  daemon.events = next.events;
  daemon.preferences = next.preferences;
  daemon.state = next.state;
}
function startDaemon(root = freshRoot(), open = true): Daemon {
  const events = createConfigCommitEvents({ epoch: randomUUID() });
  const state: DaemonState = { open, loseUpdates: false, afterUpdate: null };
  const preferences = createDaemonPreferences({
    dataRoot: root,
    codec,
    usageDataKeys: USAGE,
    syncDirectory: () => Promise.resolve('flushed'),
    ownership: FLIPPED,
    readMayRecover: () => state.open,
    hooks: events.hooks,
    log: { error: jest.fn() },
  });
  repositories.push(preferences.repository);
  return {
    handlers: createCoreConfigDocumentHandlers({ preferences, events }),
    events,
    preferences,
    root,
    state,
  };
}
async function seed(
  daemon: Daemon,
  patch: Record<string, unknown>,
): Promise<void> {
  await daemon.preferences.repository.update(() => patch);
  await daemon.preferences.repository.flush();
}
/** Another client (the CLI, an agent) writing through the daemon. */
async function foreignWrite(
  daemon: Daemon,
  patch: Record<string, unknown>,
): Promise<void> {
  const key = randomUUID();
  await daemon.handlers.instructions['core.config.document.update'](
    ConfigDocumentUpdateParamsSchema.parse({
      patch,
      _meta: { idempotencyKey: key },
    }),
    context('client-of-cli', key),
  );
}

type AckParams = CanopySchemaInput<typeof CoreEventsAckParamsSchema>;
type SubscribeParams = CanopySchemaInput<
  typeof CoreEventsSubscribeParamsSchema
>;
interface Session {
  readonly client: PreferencesDocumentSessionClient;
  end(): void;
}

/** Daemon calls the app's sessions sent that the daemon has not answered. */
type Unanswered = Set<Promise<void>>;
/** Document reads the app's sessions sent. */
interface Reads {
  count: number;
}
function track<R>(unanswered: Unanswered, call: Promise<R>): Promise<R> {
  const answered: Promise<void> = call.then(
    () => void unanswered.delete(answered),
    () => void unanswered.delete(answered),
  );
  unanswered.add(answered);
  return call;
}

/** An interface session as the route sees `ElectronDaemonClient`. */
function session(
  daemon: Daemon,
  clientInstanceId: string,
  app: App,
  unanswered: Unanswered,
  reads: Reads,
): Session {
  const stops = new Set<() => void>();
  function query(
    name: 'core.config.document.get',
    params: object,
  ): Promise<ConfigDocumentGetResult>;
  function query(
    name: 'core.config.legacyClientLocal.get',
    params: object,
  ): Promise<ConfigLegacyClientLocalGetResult>;
  function query(
    name: string,
    params: object,
  ): Promise<ConfigDocumentGetResult | ConfigLegacyClientLocalGetResult> {
    const { queries } = daemon.handlers;
    if (name === 'core.config.document.get') reads.count += 1;
    return name === 'core.config.document.get'
      ? track(
          unanswered,
          queries['core.config.document.get'](
            params,
            context(clientInstanceId),
          ),
        )
      : track(
          unanswered,
          queries['core.config.legacyClientLocal.get'](
            params,
            context(clientInstanceId),
          ),
        );
  }
  function instruction(
    name: 'core.config.document.update',
    params: ConfigDocumentUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentUpdateResult>;
  function instruction(
    name: 'core.events.ack',
    params: AckParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<{ acknowledgedCursor: AckParams['cursor'] }>;
  function instruction(
    name: string,
    params: ConfigDocumentUpdateParams | AckParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<
    ConfigDocumentUpdateResult | { acknowledgedCursor: AckParams['cursor'] }
  > {
    return track(unanswered, deliver(name, params, options));
  }
  async function deliver(
    name: string,
    params: ConfigDocumentUpdateParams | AckParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<
    ConfigDocumentUpdateResult | { acknowledgedCursor: AckParams['cursor'] }
  > {
    if (name === 'core.events.ack') {
      const { cursor } = CoreEventsAckParamsSchema.parse(params);
      return { acknowledgedCursor: cursor };
    }
    if (daemon.state.loseUpdates)
      throw new app.ClientError({
        kind: 'unavailable',
        message: 'The connection closed before the reply.',
        retry: { kind: 'never' },
      });
    if (!daemon.state.open) throw app.writesHeld();
    const result = await daemon.handlers.instructions[
      'core.config.document.update'
    ](
      ConfigDocumentUpdateParamsSchema.parse(params),
      context(clientInstanceId, options?.metadata?.idempotencyKey),
    );
    const after = daemon.state.afterUpdate;
    daemon.state.afterUpdate = null;
    after?.();
    return result;
  }
  const openStream = (
    _name: 'core.events.subscribe',
    params: SubscribeParams,
    options?: CanopyClientStreamOptions<CanopyEventFrame>,
  ): Promise<CanopyEventHandle> => {
    const { journal } = daemon.events;
    const cursor = CoreEventsSubscribeParamsSchema.parse(params).cursor ?? null;
    const subscribed = journal.subscribe(cursor, (entry) =>
      options?.onFrame?.({
        kind: 'item',
        cursor: entry.cursor,
        item: {
          ...entry.event,
          scope: { ...entry.event.scope },
          payload: { ...entry.event.payload },
          cursor: entry.cursor,
          eventId: `${entry.cursor.daemonEpoch}#${entry.cursor.sequence}`,
        },
      }),
    );
    if (subscribed.kind !== 'subscribed')
      return Promise.reject(new Error(subscribed.reason));
    stops.add(() => subscribed.unsubscribe());
    return Promise.resolve({
      requestId: randomUUID(),
      openResult: { subscriptionId: randomUUID(), acceptedCursor: cursor },
      frames: (async function* () {})(),
      onFrame: () => () => undefined,
      close: () => subscribed.unsubscribe(),
    });
  };
  const client: PreferencesDocumentSessionClient = {
    identity: {
      connectionId: randomUUID(),
      authorityId: 'authority-1',
      runtimeId: 'runtime-1',
      hostId: 'host-1',
      daemonEpoch: daemon.events.journal.epoch,
      profile: 'core',
      buildVersion: 'test',
      protocolVersion: 1,
    },
    manifest: {
      operations: new Set(['core.events.ack']),
      events: new Set(),
      streams: new Set(['core.events.subscribe']),
      has: (kind, operation) =>
        kind === 'operations'
          ? operation === 'core.events.ack'
          : kind === 'streams' && operation === 'core.events.subscribe',
    },
    signal: new AbortController().signal,
    query,
    instruction,
    openStream,
  };
  return {
    client,
    end: () => {
      for (const stop of stops) stop();
      stops.clear();
    },
  };
}

type OwnerInstruction = PreferencesDocumentOwnerClient['instruction'];
type AcknowledgeParams = Parameters<OwnerInstruction>[1];
type AcknowledgeResult = Awaited<ReturnType<OwnerInstruction>>;

/** The owner session, as `ElectronDaemonOwnerClient`: approval writes go here. */
function ownerSession(
  daemon: Daemon,
  app: App,
  unanswered: Unanswered,
): PreferencesDocumentOwnerClient {
  function instruction(
    name: 'core.config.document.ownerUpdate',
    params: ConfigDocumentOwnerUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentGetResult>;
  function instruction(
    name: 'core.config.loadError.acknowledge',
    params: AcknowledgeParams,
  ): Promise<AcknowledgeResult>;
  function instruction(
    name: string,
    params: ConfigDocumentOwnerUpdateParams | AcknowledgeParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentGetResult | AcknowledgeResult> {
    return track(unanswered, deliver(name, params, options));
  }
  async function deliver(
    name: string,
    params: ConfigDocumentOwnerUpdateParams | AcknowledgeParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentGetResult | AcknowledgeResult> {
    const { instructions } = daemon.handlers;
    const owner = context(
      DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
      options?.metadata?.idempotencyKey,
    );
    if (name === 'core.config.loadError.acknowledge')
      return instructions['core.config.loadError.acknowledge'](
        ConfigLoadErrorAcknowledgeParamsSchema.parse(params),
        owner,
      );
    if (!daemon.state.open) throw app.writesHeld();
    const result = await instructions['core.config.document.ownerUpdate'](
      ConfigDocumentOwnerUpdateParamsSchema.parse(params),
      owner,
    );
    const after = daemon.state.afterUpdate;
    daemon.state.afterUpdate = null;
    after?.();
    return result;
  }
  return { instruction };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
}
/**
 * Resolves once `ready` holds, after file reads too; fails after a bound,
 * naming `step` when given.
 */
async function until(ready: () => boolean, step?: string): Promise<void> {
  for (let turn = 0; turn < 200 && !ready(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  if (!ready())
    throw new Error(step === undefined ? 'timed out' : `timed out at ${step}`);
}

/**
 * `work`, or a failure naming `step` once `ms` passes, so an await that
 * stalls names itself rather than running into Jest's timeout. A stalled
 * `work` keeps running after the case fails; only its diagnosis is wanted.
 */
async function within<R>(
  step: string,
  work: Promise<R>,
  ms = 4_000,
): Promise<R> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`stalled at ${step}`)), ms);
  });
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The app over `daemon`'s data root. `live` is the preferences session,
 * `attempt` settles the first attach attempt and `reach` is a session
 * reaching the daemon, as `electron-daemon-access` serves them.
 */
interface Harness {
  readonly app: App;
  live: Session | null;
  open(): Session;
  /** The owner session; approval saves are held while it is null. */
  owner: PreferencesDocumentOwnerClient | null;
  openOwner(): PreferencesDocumentOwnerClient;
  attempt(): void;
  reach(): void;
  effective(): PreferencesData['usageData'];
  unreadable(): boolean;
  /** A renderer save through the store's own port. */
  save(
    patch: (latest: PreferencesData) => Partial<PreferencesData>,
  ): Promise<PreferencesData>;
  /** A save is kept in the outbox for the daemon. */
  queued(): boolean;
  /** Document reads the sessions sent so far. */
  reads(): number;
  /**
   * Every daemon call the sessions sent is answered and the work it started
   * has run: a background read (a resync) would otherwise reach the files a
   * case damages next, and the daemon would recover them.
   */
  quiet(): Promise<void>;
  /**
   * Ends the live session, then waits for every call the sessions sent and
   * the daemon's own writes. Nothing reaches the daemon after it, so no
   * daemon read can recover the files a case damages next.
   */
  disconnect(): Promise<void>;
}

function openApp(daemon: Daemon): Harness {
  mockPreferencesFilePath = join(daemon.root, 'preferences.json');
  const app = loadApp();
  const health = app.health.createElectronDaemonHealth({
    warn: jest.fn(),
    info: jest.fn(),
  });
  const reached = new Set<() => void>();
  let attempt: () => void = () => undefined;
  const attempted = new Promise<void>((resolve) => {
    attempt = resolve;
  });
  const ids: string[] = [];
  const sessions: Session[] = [];
  const unanswered: Unanswered = new Set();
  const reads: Reads = { count: 0 };
  disposers.push(() => {
    for (const each of sessions) each.end();
  });
  const harness: Harness = {
    app,
    live: null,
    open: () => {
      const next = session(daemon, ids[0], app, unanswered, reads);
      sessions.push(next);
      return next;
    },
    owner: null,
    openOwner: () => ownerSession(daemon, app, unanswered),
    attempt: () => attempt(),
    reach: () => {
      for (const listener of reached) listener();
    },
    effective: () =>
      app.policy.getUsageDataPolicy().getUsageDataPolicySnapshot().effective,
    unreadable: () =>
      app.policy.getUsageDataPolicy().getUsageDataPolicySnapshot().prohibitedBy
        .productAnalytics?.preferencesUnreadable === true,
    save: (patch) =>
      app.store.updatePreferencesFile(patch, undefined, { route: 'caller' }),
    queued: () => existsSync(join(daemon.root, 'preference-outbox.json')),
    reads: () => reads.count,
    quiet: async () => {
      do {
        await Promise.all(unanswered);
        await app.store.flushPreferencesWrites();
        await settle();
      } while (unanswered.size > 0);
    },
    disconnect: async () => {
      harness.live?.end();
      harness.live = null;
      do {
        await Promise.all(unanswered);
        await daemon.preferences.repository.flush();
      } while (unanswered.size > 0);
    },
  };
  mockApp.host = {
    sessions: (
      clientInstanceId,
    ): Promise<PreferencesStoreModule.DaemonPreferenceSessions> => {
      ids.push(clientInstanceId);
      return Promise.resolve({
        client: () => harness.live?.client ?? null,
        ownerClient: () =>
          harness.owner === null
            ? Promise.reject(new Error('no owner session'))
            : Promise.resolve(harness.owner),
        isAnotherBuild: () => false,
        attempted,
        onReached: (listener: () => void): (() => void) => {
          reached.add(listener);
          return (): void => {
            reached.delete(listener);
          };
        },
      });
    },
    health: (): Promise<typeof health> => Promise.resolve(health),
  };
  return harness;
}

const optIn = (latest: PreferencesData): Partial<PreferencesData> => ({
  usageData: { ...latest.usageData, productAnalytics: true },
});
const optOut = (latest: PreferencesData): Partial<PreferencesData> => ({
  usageData: { ...latest.usageData, productAnalytics: false },
});

describe("main's host consumers follow what the daemon acknowledges (CAN-8593)", () => {
  it('a port read before startup leaves the policy consent-pending', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.store.readPreferencesFile();
    await settle();
    expect(h.app.policy.getUsageDataPolicy().isConsentPending()).toBe(true);
  });

  it('keeps a queued opt-in off while the activation defers saves, and turns it on once the daemon acknowledges it', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: false, errorReports: true },
    });
    const h = openApp(daemon);
    daemon.state.open = false;
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.effective().productAnalytics).toBe(false);
    await h.save(optIn);
    expect(h.queued()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);

    daemon.state.open = true;
    h.reach();
    await until(() => !h.queued());
    await until(() => h.effective().productAnalytics);
    expect(h.effective().productAnalytics).toBe(true);
  });

  it('keeps a queued opt-in off with the daemon unreachable over a proven disk copy', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: false, errorReports: true },
    });
    const h = openApp(daemon);
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(false);
    await h.save(optIn);
    expect(h.queued()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('starts with an earlier run’s queued opt-in off', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: false, errorReports: true },
    });
    const first = openApp(daemon);
    first.attempt();
    await first.app.store.readPreferencesFile();
    await first.save(optIn);
    expect(first.queued()).toBe(true);

    // The next run: fresh modules over the same data root.
    const h = openApp(daemon);
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.queued()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('confirms an unchanged held restore with nothing queued: the policy leaves unreadable and one-window follows the restored choice', async () => {
    const root = freshRoot();
    const seeder = startDaemon(root);
    await seed(seeder, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      oneWindowEnabled: true,
      usageData: { productAnalytics: true, errorReports: true },
    });
    // A second save, so the last-good copy holds the first.
    await seed(seeder, { language: 'fr' });
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    const daemon = startDaemon(root, false);
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(true);
    expect(h.unreadable()).toBe(true);
    h.app.oneWindow.applyOneWindowChoice(undefined, true);
    disposers.push(
      h.app.authority.subscribeHostAuthority(
        h.app.effects.applyHostAuthorityGates,
      ),
    );
    expect(h.app.oneWindow.isOneWindowEnabled()).toBe(false);

    // Saves open; a daemon read writes the same values and invalidates.
    daemon.state.open = true;
    await daemon.handlers.queries['core.config.document.get'](
      {},
      context('client-of-cli'),
    );
    await until(() => !h.app.store.arePreferencesUnconfirmed());
    await until(() => !h.unreadable());
    expect(h.effective().productAnalytics).toBe(true);
    expect(h.app.oneWindow.isOneWindowEnabled()).toBe(
      resolveOneWindowEnabled(true, h.app.flavor),
    );
  });

  it('applies an opt-out another client saved before the first daemon read once the daemon is reached', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    // Seeded from the disk copy: no session yet.
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.effective().productAnalytics).toBe(true);
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    // The first attach, with nothing else reading preferences.
    h.live = h.open();
    h.attempt();
    await until(() => !h.effective().productAnalytics);
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('keeps a revocation whose save ends unknown off after a re-read at the same revision', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.effective().productAnalytics).toBe(true);
    daemon.state.loseUpdates = true;
    const readsBefore = h.reads();
    await expect(h.save(optOut)).rejects.toBeDefined();
    // The resync the unknown outcome queued has re-read the same revision.
    await h.quiet();
    expect(h.reads()).toBeGreaterThan(readsBefore);
    await h.app.store.readPreferencesFile();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(false);

    // The resend commits, and the session ends right after it: its reply is
    // the daemon's answer, so the opt-out stays off.
    daemon.state.loseUpdates = false;
    daemon.state.afterUpdate = (): void => {
      h.live?.end();
      h.live = null;
    };
    h.reach();
    await h.quiet();
    const stored = await daemon.handlers.queries['core.config.document.get'](
      {},
      context('client-of-cli'),
    );
    expect(stored.value).toMatchObject({
      usageData: { productAnalytics: false },
    });
    expect(h.effective().productAnalytics).toBe(false);
    expect(h.queued()).toBe(false);

    // A new session: it stays off.
    h.live = h.open();
    h.reach();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('keeps a revocation whose reply is lost off through another client’s change to another flow, then sends it at the next save', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    daemon.state.loseUpdates = true;
    await expect(h.save(optOut)).rejects.toBeDefined();
    daemon.state.loseUpdates = false;

    // The daemon never had the opt-out; its acknowledged value changes.
    await foreignWrite(daemon, { usageData: { errorReports: false } });
    await until(() => !h.effective().errorReports);
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(false);
    expect(h.queued()).toBe(true);

    // The next save resolves it first: its keys are unchanged, so it is sent.
    await h.save((latest) => ({ fileAutoSave: latest.fileAutoSave !== true }));
    await h.quiet();
    expect(h.queued()).toBe(false);
    const stored = await daemon.handlers.queries['core.config.document.get'](
      {},
      context('client-of-cli'),
    );
    expect(stored.value).toMatchObject({
      usageData: { productAnalytics: false, errorReports: false },
    });
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('turns a flow an unconfirmed disk copy denied back on once the daemon confirms the same values', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.app.store.readPreferencesFile();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(true);

    // The session ends; only an older last-good copy, with the opt-out, reads.
    await h.disconnect();
    const primary = join(root, 'preferences.json');
    const lastGood = join(root, 'preferences.last-good.json');
    const stored = readFileSync(primary, 'utf8');
    writeFileSync(primary, '{ damaged');
    writeFileSync(
      lastGood,
      readFileSync(lastGood, 'utf8').replace(
        '"productAnalytics": true',
        '"productAnalytics": false',
      ),
    );
    await h.app.store.readPreferencesFile();
    await settle();
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);

    writeFileSync(primary, stored);
    h.live = h.open();
    h.reach();
    await until(() => !h.app.store.arePreferencesUnconfirmed());
    await until(() => h.effective().productAnalytics);
    expect(h.effective().productAnalytics).toBe(true);
  });

  it('never confirms an unproven disk copy when a dead session’s load error is acknowledged', async () => {
    const root = freshRoot();
    const seeder = startDaemon(root);
    await seed(seeder, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: false, errorReports: true },
    });
    await seed(seeder, { language: 'fr' });
    const primary = join(root, 'preferences.json');
    writeFileSync(primary, '{ damaged');
    const daemon = startDaemon(root);
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    expect(h.app.store.peekPreferencesLoadError()).not.toBeNull();

    await h.disconnect();
    writeFileSync(primary, '{ damaged');
    await h.app.store.readPreferencesFile();
    await settle();
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(true);
    const kinds: string[] = [];
    disposers.push(
      h.app.authority.subscribeHostAuthority(() => {
        kinds.push(h.app.authority.readHostAuthority()?.kind ?? 'none');
      }),
    );
    // Clears the cached notice locally; the session that served it is gone.
    h.app.store.acknowledgePreferencesLoadError();
    await h.app.store.readPreferencesFile();
    await settle();
    expect(kinds).toContain('unconfirmed');
    expect(kinds).not.toContain('confirmed');
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(true);
  });

  it('applies an opt-out committed while startup waits for the organization policy', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    let release: () => void = () => undefined;
    mockProhibitions.held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = mockStoreReads.length;
    const started = h.app.policyHost.initializeStartupUsageDataPolicy();
    // Startup's own read, started synchronously. Startup takes its values as
    // soon as it settles, before this case resumes; the organization read
    // waits.
    const startupRead = mockStoreReads.at(reads);
    expect(startupRead).toBeDefined();
    await startupRead;
    // What startup took: confirmed, with the flow on.
    expect(h.app.authority.readHostAuthority()).toMatchObject({
      kind: 'confirmed',
      served: { usageData: { productAnalytics: true } },
    });
    await h.quiet();
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    await until(
      () =>
        h.app.authority
          .readHostAuthority()
          ?.acknowledged.every((value) => !value.usageData.productAnalytics) ===
        true,
    );
    release();
    await started;
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('keeps a queued opt-out in force over a later queued opt-in until the daemon acknowledges both', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(true);

    // The daemon is away: both saves are kept, and served as the last one.
    await h.disconnect();
    await h.save(optOut);
    expect(h.queued()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);
    await h.save(optIn);
    await expect(h.app.store.readPreferencesFile()).resolves.toMatchObject({
      usageData: { productAnalytics: true },
    });
    expect(h.effective().productAnalytics).toBe(false);

    // Drained: the revocation first, then the opt-in, both acknowledged.
    h.live = h.open();
    h.reach();
    await until(() => !h.queued());
    await until(() => h.effective().productAnalytics);
    expect(h.effective().productAnalytics).toBe(true);
  });

  // Each await that has no bound of its own is given one, so a stall names
  // its step; the case's own timeout leaves those bounds room under the real,
  // durable file writes a loaded runner can slow. The drain's polls keep
  // `until`'s own bound, so a slow drain names itself too.
  it('keeps a queued consent withdrawal in force over a later queued acceptance until the daemon acknowledges both', async () => {
    const daemon = startDaemon();
    await within(
      'seed',
      seed(daemon, {
        legalConsentAcceptedAt: ACCEPTED_AT,
        usageData: { productAnalytics: true, errorReports: true },
      }),
    );
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await within(
      'startup',
      h.app.policyHost.initializeStartupUsageDataPolicy(),
    );
    await within('quiet', h.quiet());
    const consentPending = (): boolean =>
      h.app.policy.getUsageDataPolicy().isConsentPending();
    expect(consentPending()).toBe(false);

    // The daemon is away: both saves are kept, and served as the last one.
    await within('disconnect', h.disconnect());
    await within(
      'withdrawal save',
      h.save(() => ({ legalConsentAcceptedAt: '' })),
    );
    expect(h.queued()).toBe(true);
    expect(consentPending()).toBe(true);
    await within(
      'acceptance save',
      h.save(() => ({ legalConsentAcceptedAt: REACCEPTED_AT })),
    );
    await expect(
      within('read', h.app.store.readPreferencesFile()),
    ).resolves.toMatchObject({
      legalConsentAcceptedAt: REACCEPTED_AT,
    });
    expect(consentPending()).toBe(true);

    // Drained: the withdrawal first, then the acceptance, both acknowledged.
    h.live = h.open();
    h.reach();
    await until(() => !h.queued(), 'drain');
    await until(() => !consentPending(), 'acknowledged acceptance');
    expect(consentPending()).toBe(false);
  }, 20_000);

  it('applies a consent withdrawal queued over an unproven disk copy at once', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    // A second save, so the last-good copy holds the first.
    await seed(daemon, { language: 'fr' });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    const consentPending = (): boolean =>
      h.app.policy.getUsageDataPolicy().isConsentPending();
    expect(consentPending()).toBe(false);

    // The session ends; only the last-good copy reads: unconfirmed.
    await h.disconnect();
    const primary = join(root, 'preferences.json');
    const stored = readFileSync(primary, 'utf8');
    writeFileSync(primary, '{ damaged');
    await h.app.store.readPreferencesFile();
    await settle();
    expect(h.app.authority.readHostAuthority()?.kind).toBe('unconfirmed');
    expect(h.effective().productAnalytics).toBe(true);

    await h.save(() => ({ legalConsentAcceptedAt: '' }));
    expect(h.queued()).toBe(true);
    expect(consentPending()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);
    await h.save(() => ({ legalConsentAcceptedAt: REACCEPTED_AT }));
    expect(consentPending()).toBe(true);

    // Confirmed again: both drain, and the acknowledged acceptance applies.
    writeFileSync(primary, stored);
    h.live = h.open();
    h.reach();
    await until(() => !h.queued());
    await until(() => !consentPending());
    expect(h.effective().productAnalytics).toBe(true);
  });

  it('withdraws consent at once for a withdrawal queued over a disk copy that shows none, before the outbox file is written', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    const primary = join(root, 'preferences.json');
    await seed(daemon, {
      usageData: { productAnalytics: true, errorReports: true },
    });
    const withoutConsent = readFileSync(primary, 'utf8');
    await seed(daemon, { legalConsentAcceptedAt: ACCEPTED_AT });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    const consentPending = (): boolean =>
      h.app.policy.getUsageDataPolicy().isConsentPending();
    expect(consentPending()).toBe(false);

    // The session ends; only a last-good copy from before the acceptance
    // reads.
    await h.disconnect();
    writeFileSync(join(root, 'preferences.last-good.json'), withoutConsent);
    writeFileSync(primary, '{ damaged');
    await expect(h.app.store.readPreferencesFile()).resolves.not.toHaveProperty(
      'legalConsentAcceptedAt',
    );
    await settle();
    expect(consentPending()).toBe(false);

    // The withdrawal is queued, and the outbox file is held open.
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      mockOutboxWrite.hold = {
        entered: resolve,
        held: new Promise<void>((done) => {
          release = done;
        }),
      };
    });
    const saved = h.save(() => ({ legalConsentAcceptedAt: '' }));
    await entered;
    try {
      expect(consentPending()).toBe(true);
      // What the Skill safety check asks before it sends an audit request.
      expect(h.app.policy.getEffectiveUsageDataPolicy().skillSafetyCheck).toBe(
        false,
      );
    } finally {
      // Released either way, so a failure never leaves the write pending.
      release();
      await saved;
    }
    expect(h.queued()).toBe(true);
    expect(consentPending()).toBe(true);
  });

  /**
   * The app with consent and both flows confirmed, then a daemon restarted
   * over a damaged primary with saves held: it serves the current last-good
   * copy, unproven, here one `edit` makes older.
   */
  async function heldRestoreOf(
    edit: (preferences: Record<string, unknown>) => void,
  ): Promise<{
    h: Harness;
    daemon: Daemon;
    /** Writes the primary back as it was, consent accepted, flows on. */
    repair: () => void;
    consentPending: () => boolean;
  }> {
    const root = freshRoot();
    const daemon = startDaemon(root);
    const primary = join(root, 'preferences.json');
    await seed(daemon, {
      usageData: { productAnalytics: true, errorReports: true },
    });
    await seed(daemon, { legalConsentAcceptedAt: ACCEPTED_AT });
    const accepted = readFileSync(primary, 'utf8');
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    const consentPending = (): boolean =>
      h.app.policy.getUsageDataPolicy().isConsentPending();
    expect(consentPending()).toBe(false);

    await h.disconnect();
    const lastGood = join(root, 'preferences.last-good.json');
    const copy: unknown = JSON.parse(readFileSync(lastGood, 'utf8'));
    if (!isObject(copy) || !isObject(copy.preferences))
      throw new Error('No last-good copy.');
    edit(copy.preferences);
    writeFileSync(lastGood, JSON.stringify(copy));
    writeFileSync(primary, '{ damaged');
    restartDaemon(daemon, false);
    h.live = h.open();
    await h.app.store.readPreferencesFile();
    await settle();
    expect(h.app.store.arePreferencesUnconfirmed()).toBe(true);
    expect(consentPending()).toBe(false);
    return {
      h,
      daemon,
      repair: () => writeFileSync(primary, accepted),
      consentPending,
    };
  }
  async function heldRestoreWithoutConsent(): ReturnType<typeof heldRestoreOf> {
    const restore = await heldRestoreOf((preferences) => {
      Reflect.deleteProperty(preferences, 'legalConsentAcceptedAt');
    });
    await expect(
      restore.h.app.store.readPreferencesFile(),
    ).resolves.not.toHaveProperty('legalConsentAcceptedAt');
    return restore;
  }
  const storedValue = async (
    daemon: Daemon,
  ): Promise<Record<string, unknown>> =>
    (
      await daemon.handlers.queries['core.config.document.get'](
        {},
        context('client-of-cli'),
      )
    ).value;
  const storedConsent = async (daemon: Daemon): Promise<unknown> =>
    (await storedValue(daemon)).legalConsentAcceptedAt ?? null;

  it.each(['caller', 'internal'] as const)(
    'withdraws consent at once for a clear saved over a held restore that shows none, and sends it once saves open (%s)',
    async (route) => {
      const { h, daemon, repair, consentPending } =
        await heldRestoreWithoutConsent();

      // Consent is cleared: off at once, and kept for the daemon.
      await h.app.store.updatePreferencesFile(
        () => ({ legalConsentAcceptedAt: undefined }),
        undefined,
        { route },
      );
      expect(consentPending()).toBe(true);
      // What the Skill safety check asks before it sends an audit request.
      expect(h.app.policy.getEffectiveUsageDataPolicy().skillSafetyCheck).toBe(
        false,
      );
      expect(h.queued()).toBe(true);

      // Saves open over the primary as it was, consent accepted: the clear
      // goes, and consent stays withdrawn.
      repair();
      daemon.state.open = true;
      h.reach();
      await until(() => !h.queued());
      await h.quiet();
      expect(h.app.store.arePreferencesUnconfirmed()).toBe(false);
      expect(consentPending()).toBe(true);
      await expect(storedConsent(daemon)).resolves.toBeNull();
    },
  );

  it.each(['caller', 'internal'] as const)(
    'keeps a flow turned off over a held restore that already has it off, and sends it once saves open (%s)',
    async (route) => {
      const { h, daemon, repair } = await heldRestoreOf((preferences) => {
        preferences.usageData = { productAnalytics: false, errorReports: true };
      });
      expect(h.effective().productAnalytics).toBe(false);

      // Turned off as the restore shows it: kept for the daemon all the same.
      await h.app.store.updatePreferencesFile(optOut, undefined, { route });
      expect(h.effective().productAnalytics).toBe(false);
      expect(h.queued()).toBe(true);

      // Saves open over the primary as it was, the flow on: the opt-out goes,
      // and the flow stays off.
      repair();
      daemon.state.open = true;
      h.reach();
      await until(() => !h.queued());
      await h.quiet();
      expect(h.app.store.arePreferencesUnconfirmed()).toBe(false);
      expect(h.effective().productAnalytics).toBe(false);
      await expect(storedValue(daemon)).resolves.toMatchObject({
        usageData: { productAnalytics: false, errorReports: true },
      });
    },
  );

  it('withdraws consent at once for a clear the daemon commits over a held restore before the app hears saves opened', async () => {
    const { h, daemon, consentPending } = await heldRestoreWithoutConsent();

    // Saves open, unannounced: the clear commits over the restore, and
    // consent is already off when the daemon applies it, before any reply.
    daemon.state.open = true;
    let whenApplied: { pending: boolean; check: boolean } | null = null;
    daemon.state.afterUpdate = (): void => {
      whenApplied = {
        pending: consentPending(),
        // What the Skill safety check asks before it sends an audit request.
        check: h.app.policy.getEffectiveUsageDataPolicy().skillSafetyCheck,
      };
    };
    await h.save(() => ({ legalConsentAcceptedAt: undefined }));
    expect(whenApplied).toEqual({ pending: true, check: false });
    expect(h.queued()).toBe(false);
    expect(consentPending()).toBe(true);
    await expect(storedConsent(daemon)).resolves.toBeNull();
    await h.quiet();
    expect(consentPending()).toBe(true);
  });

  it('keeps a queued approval-rule widening ineffective through another client’s commit until it drains (T31)', async () => {
    const daemon = startDaemon();
    await seed(daemon, { globalApprovalRules: [] });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.store.readPreferencesFile();
    await h.quiet();
    /** The rules approval decisions resolve no more permissively than. */
    const confirmedRules = async (): Promise<unknown> =>
      (
        await h.app.rules.readPreferencesApprovalAuthority(() =>
          Promise.resolve(null),
        )
      ).confirmed?.globalApprovalRules;

    // No owner session: the widening is kept for the daemon.
    await h.app.store.updatePreferencesFile(() => ({
      globalApprovalRules: [
        {
          id: 'rule-1',
          behavior: 'allow',
          target: { kind: 'command', pattern: 'git status' },
          createdAt: ACCEPTED_AT,
          origin: 'settings',
        },
      ],
    }));
    expect(h.queued()).toBe(true);
    await expect(confirmedRules()).resolves.toEqual([]);

    // Another client commits another key, through the daemon's journal.
    const sequence = h.app.effects.committedPreferencesSequence();
    await foreignWrite(daemon, { fileAutoSave: true });
    await until(() => h.app.effects.committedPreferencesSequence() > sequence);
    await expect(h.app.store.readPreferencesFile()).resolves.toMatchObject({
      fileAutoSave: true,
    });
    await expect(confirmedRules()).resolves.toEqual([]);

    // The owner session drains it: the widening is confirmed.
    h.owner = h.openOwner();
    h.reach();
    await until(() => !h.queued());
    await h.quiet();
    await expect(confirmedRules()).resolves.toBeUndefined();
  });

  it('settles a drained approval-rule widening when the session closes after the daemon acknowledges it', async () => {
    const daemon = startDaemon();
    await seed(daemon, { globalApprovalRules: [] });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.store.readPreferencesFile();
    await h.quiet();
    const confirmedRules = async (): Promise<unknown> =>
      (
        await h.app.rules.readPreferencesApprovalAuthority(() =>
          Promise.resolve(null),
        )
      ).confirmed?.globalApprovalRules;
    const rule = {
      id: 'rule-1',
      behavior: 'allow',
      target: { kind: 'command', pattern: 'git status' },
      createdAt: ACCEPTED_AT,
      origin: 'settings',
    } as const;

    // No owner session: the widening is kept for the daemon.
    await h.app.store.updatePreferencesFile(() => ({
      globalApprovalRules: [rule],
    }));
    expect(h.queued()).toBe(true);
    await expect(confirmedRules()).resolves.toEqual([]);

    // The owner session drains it, and the session ends once the daemon has
    // applied it: the acknowledgement settles it, with no read after it.
    daemon.state.afterUpdate = (): void => {
      h.live?.end();
      h.live = null;
    };
    h.owner = h.openOwner();
    h.reach();
    await until(() => !h.queued());
    await h.quiet();
    expect(daemon.state.afterUpdate).toBeNull();
    const stored = await daemon.handlers.queries['core.config.document.get'](
      {},
      context('client-of-cli'),
    );
    expect(stored.value).toMatchObject({ globalApprovalRules: [rule] });
    await expect(confirmedRules()).resolves.toBeUndefined();
  });

  it('withdraws consent at startup for a queued withdrawal while preferences are unproven, so no Skill safety check is sent (R9-F1)', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    // A second save, so the last-good copy holds the first.
    await seed(daemon, { language: 'fr' });
    const first = openApp(daemon);
    first.live = first.open();
    first.attempt();
    await first.app.policyHost.initializeStartupUsageDataPolicy();
    await first.quiet();
    expect(first.app.policy.getUsageDataPolicy().isConsentPending()).toBe(
      false,
    );

    // The daemon is away: the withdrawal is kept for it.
    await first.disconnect();
    await first.save(() => ({ legalConsentAcceptedAt: '' }));
    expect(first.queued()).toBe(true);

    // The next run, before anything proves preferences: only the last-good
    // copy reads, and no session is open.
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    const h = openApp(daemon);
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    expect(h.queued()).toBe(true);
    expect(h.app.authority.readHostAuthority()?.kind).toBe('unconfirmed');
    // What the Skill safety check asks before it sends an audit request.
    expect(h.app.policy.getEffectiveUsageDataPolicy().skillSafetyCheck).toBe(
      false,
    );
    expect(h.app.policy.getUsageDataPolicy().isConsentPending()).toBe(true);
  });

  it('never purges skill history for a queued opt-out, nor scans prompts for a queued opt-in, until the daemon acknowledges it (R9-F4)', async () => {
    const daemon = startDaemon();
    await seed(daemon, { skillSuggestionsEnabled: true });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    disposers.push(
      h.app.authority.subscribeHostAuthority(
        h.app.effects.applyHostAuthorityGates,
      ),
    );
    await h.app.store.readPreferencesFile();
    await h.quiet();
    h.app.effects.applyHostAuthorityGates();
    expect(h.app.authority.readHostAuthority()?.kind).toBe('confirmed');
    expect(h.app.gate.isSkillSuggestionsOptedIn()).toBe(true);
    const optedIn = (): boolean => h.app.gate.isSkillSuggestionsOptedIn();

    // The daemon is away: the opt-out is kept and served, never acknowledged.
    await h.disconnect();
    await h.save(() => ({ skillSuggestionsEnabled: false }));
    expect(h.queued()).toBe(true);
    await expect(h.app.store.readPreferencesFile()).resolves.toMatchObject({
      skillSuggestionsEnabled: false,
    });
    expect(h.app.authority.readHostAuthority()?.kind).toBe('confirmed');
    expect(optedIn()).toBe(true);
    // Startup's hydration reads what is served; it leaves the gate too.
    await h.app.suggestions.initializeSuggestionsGate();
    expect(optedIn()).toBe(true);

    // Drained and acknowledged: the opt-out applies.
    h.live = h.open();
    h.reach();
    await until(() => !h.queued());
    await until(() => !optedIn());

    // Likewise a queued opt-in: no fingerprinting until it is acknowledged.
    await h.disconnect();
    await h.save(() => ({ skillSuggestionsEnabled: true }));
    expect(h.queued()).toBe(true);
    expect(optedIn()).toBe(false);
    await h.app.suggestions.initializeSuggestionsGate();
    expect(optedIn()).toBe(false);

    h.live = h.open();
    h.reach();
    await until(() => !h.queued());
    await until(() => optedIn());
  });

  it('keeps a lost reply’s opt-out off through another client’s change to another flow while the outbox file is written', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(true);

    // The opt-out's reply is lost, and the outbox file that keeps it is held
    // open.
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      mockOutboxWrite.hold = {
        entered: resolve,
        held: new Promise<void>((done) => {
          release = done;
        }),
      };
    });
    daemon.state.loseUpdates = true;
    const saved = h.save(optOut).then(
      () => null,
      (error: unknown) => error,
    );
    await entered;
    daemon.state.loseUpdates = false;

    // Another client turns the other flow off: the daemon's snapshot is
    // reconciled while the write is pending.
    await foreignWrite(daemon, { usageData: { errorReports: false } });
    await until(() => !h.effective().errorReports);
    expect(h.effective().productAnalytics).toBe(false);

    release();
    await expect(saved).resolves.not.toBeNull();
    await h.quiet();
    expect(h.queued()).toBe(true);
    expect(h.effective().productAnalytics).toBe(false);
  });

  it('keeps a queued opt-out off through another client’s change to another flow while the outbox file is written', async () => {
    const daemon = startDaemon();
    await seed(daemon, {
      legalConsentAcceptedAt: ACCEPTED_AT,
      usageData: { productAnalytics: true, errorReports: true },
    });
    const h = openApp(daemon);
    h.live = h.open();
    h.attempt();
    await h.app.policyHost.initializeStartupUsageDataPolicy();
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(true);

    // The daemon holds this app's saves; reads and events go on.
    daemon.state.open = false;
    await h.save(() => ({ oneWindowEnabled: true }));
    expect(h.queued()).toBe(true);

    // The opt-out is queued behind it, and the outbox file is held open.
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      mockOutboxWrite.hold = {
        entered: resolve,
        held: new Promise<void>((done) => {
          release = done;
        }),
      };
    });
    const saved = h.save(optOut);
    await entered;

    // Another client turns the other flow off: the daemon's snapshot is
    // reconciled while the write is pending.
    await foreignWrite(daemon, { usageData: { errorReports: false } });
    await until(() => !h.effective().errorReports);
    expect(h.effective().productAnalytics).toBe(false);

    release();
    await saved;
    await h.quiet();
    expect(h.effective().productAnalytics).toBe(false);
  });
});
