// Golden for the preference outbox (CAN-7993, CAN-5722 slice O): the outbox
// port around the daemon client (CAN-7986), over the daemon's real document
// handlers and repository (CAN-7956) on a temporary data root, while the
// daemon is unavailable and after it is reached again. A route stands in for
// the connection only, so the daemon can be made unreachable.
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type {
  PreferencesChange,
  PreferencesCodec,
} from '@canopy/core-runtime/node/preferences';
import { createConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain';
import {
  createDaemonPreferences,
  type DaemonPreferences,
  type DaemonStoredPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  createCoreConfigDocumentHandlers,
  type CoreConfigDocumentHandlers,
} from '@canopy/core-runtime/node/preferences/document-handlers';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage/storage-ownership.generated';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/desktop-shared/node/preferences/desktop-preferences-codec';
import { installPreferencesNormalizationEnvironment } from '@canopy/desktop-shared/node/preferences/normalization-environment';
import { createCatalogPreferencesModelFacts } from '@canopy/desktop-shared/node/preferences/catalog-model-facts';
import type { DomainPreferencesData } from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import {
  initClaudeModels,
  initCodexModels,
  initOllamaModels,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import type { CanopyHandlerContext } from '@canopy/core-runtime/runtime/types';
import { translateCanopyHandlerError } from '@canopy/core-runtime';
import {
  CONFIG_DOCUMENT_WRITES_HELD_REASON,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  ConfigDocumentGetResultSchema,
  ConfigDocumentUpdateParamsSchema,
  ConfigDocumentUpdateResultSchema,
  CoreConfigCommittedPayloadSchema,
  CoreConfigInvalidatedPayloadSchema,
  isConfigDocumentWritesHeld,
} from '@canopy/protocol/canopy-core/core';
import {
  createEventJournal,
  type CoreEventRecord,
  type EventJournal,
} from '@canopy/core-runtime';
import {
  createDaemonPreferenceDocument,
  type DaemonPreferenceDocument,
  type DaemonPreferencePeer,
} from '../../../../../core-daemon/src/preferences';
import {
  createWriteLatch,
  type WriteLatch,
} from '../../../../../core-daemon/src/write-latch';
import {
  createDefaultApprovalDefaults,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import {
  markPreferencesAuthorityConfirmed,
  markPreferencesAuthorityUnconfirmed,
  readPreferencesApprovalAuthority,
  trackPreferencesAuthoritySave,
} from '../../approvals/rule-revisions';
import {
  DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
  DAEMON_PREFERENCES_DEFERRED_CODE,
  DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
} from '../../canopy-runtime/daemon-preferences-route';
import { createElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import {
  createDaemonPreferencesClient,
  type DaemonForeignCommit,
  type DaemonPreferencesHooks,
  type PreferencesDocumentEvent,
  type PreferencesDocumentRoute,
} from '../../canopy-runtime/preferences-daemon-client';
import {
  createPreferenceOutboxPort,
  PREFERENCE_OUTBOX_FILE_NAME,
  PreferenceOutboxInUseError,
  PreferenceOutboxStore,
  readPreferencesProjection,
  warnThroughDaemonHealth,
  type PreferenceOutboxPort,
  type PreferencesProjection,
} from '../preference-outbox';

type Stored = DaemonStoredPreferences;

const USAGE = ['productAnalytics', 'errorReports'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalize(payload: Record<string, unknown>): Record<string, unknown> {
  const usage = isObject(payload.usageData) ? payload.usageData : {};
  return {
    ...payload,
    fileAutoSave: payload.fileAutoSave === true,
    language: typeof payload.language === 'string' ? payload.language : 'en',
    globalApprovalRules: Array.isArray(payload.globalApprovalRules)
      ? payload.globalApprovalRules
      : [],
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

const DESKTOP = 'electron-main-preferences';
const INTERNAL = { route: 'internal' } as const;
const CALLER = { route: 'caller' } as const;

let roots: string[] = [];
const repositories: DaemonPreferences['repository'][] = [];
const freshRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'preference-outbox-'));
  roots.push(root);
  return root;
};
afterEach(async () => {
  try {
    // A save can acknowledge before its last-good backup refresh finishes.
    await Promise.all(repositories.splice(0).map((repo) => repo.flush()));
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots = [];
    markPreferencesAuthorityConfirmed();
  }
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

interface Daemon {
  handlers: CoreConfigDocumentHandlers;
  root: string;
  codec: PreferencesCodec<Stored>;
  events: ReturnType<typeof createConfigCommitEvents>;
  /** The daemon's write latch, when it composes one (CAN-8593). */
  latch: WriteLatch | null;
}

function startDaemon(
  root = freshRoot(),
  inner: PreferencesCodec<Record<string, unknown>> = codec,
  latch: WriteLatch | null = null,
): Daemon {
  const events = createConfigCommitEvents({ epoch: randomUUID() });
  const preferences = createDaemonPreferences({
    dataRoot: root,
    codec: inner,
    usageDataKeys: USAGE,
    syncDirectory: () => Promise.resolve('flushed'),
    ownership: FLIPPED,
    // As the daemon composes it: a read restores only once saves open.
    ...(latch !== null && {
      readMayRecover: (): boolean => latch.state() !== 'closed',
    }),
    hooks: events.hooks,
    log: { error: jest.fn() },
  });
  repositories.push(preferences.repository);
  return {
    handlers: createCoreConfigDocumentHandlers({ preferences, events }),
    root,
    codec: preferences.codec,
    events,
    latch,
  };
}

/**
 * A daemon on the record codec the daemon itself runs (`core-daemon/src/
 * preferences.ts`), which drops keys and sub-keys no preference has.
 */
function startProductionDaemon(): Daemon {
  installPreferencesNormalizationEnvironment(
    createCatalogPreferencesModelFacts({
      status: () => 'available',
      ollamaEnabled: () => true,
      shortcutPlatform: () => 'darwin',
    }),
  );
  return startDaemon(freshRoot(), DOMAIN_PREFERENCES_RECORD_CODEC);
}

/** The latch's refusal as the dispatcher and then the route answer it. */
function admitClient(
  daemon: Daemon,
  name: 'core.config.document.update' | 'core.config.document.ownerUpdate',
): void {
  try {
    daemon.latch?.admit('client');
  } catch (error) {
    const { payload } = translateCanopyHandlerError(
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[name],
      error,
    );
    if (!isConfigDocumentWritesHeld(payload)) throw error;
    throw new CanopyClientError({
      ...payload,
      code: DAEMON_PREFERENCES_DEFERRED_CODE,
      retry: { kind: 'same_request' },
    });
  }
}

async function stored(daemon: Daemon): Promise<Record<string, unknown>> {
  const document = await daemon.handlers.queries['core.config.document.get'](
    {},
    context(DESKTOP),
  );
  return document.value;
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

/** Another client's owner-path write, protected keys included. */
async function foreignOwnerWrite(
  daemon: Daemon,
  patch: Record<string, unknown>,
): Promise<void> {
  const key = randomUUID();
  await daemon.handlers.instructions['core.config.document.ownerUpdate'](
    ConfigDocumentUpdateParamsSchema.parse({
      patch,
      _meta: { idempotencyKey: key },
    }),
    context('client-of-cli', key),
  );
}

/**
 * The connection to `daemon`; `down` makes every call fail before sending,
 * with `downWith` when set, and `writesUntilDown` sets it after that many
 * more writes. `refuse` has
 * the daemon refuse a patch; `emit` sends the client a document event.
 */
interface Connection {
  readonly route: PreferencesDocumentRoute;
  readonly calls: string[];
  /** The daemon process the session reaches; `restart` replaces it. */
  daemon: Daemon;
  down: boolean;
  /** No live session: the client's cache is no longer kept current. */
  sessionLost: boolean;
  downWith: CanopyClientError | null;
  /** No owner session: an owner write is refused, nothing sent, as the route refuses it. */
  ownerDown: boolean;
  loseNextWrite: boolean;
  /** The daemon is lost once the next write is applied, before its reply. */
  downAfterNextWrite: boolean;
  writesUntilDown: number | null;
  refuse: ((patch: Record<string, unknown>) => boolean) | null;
  emit: (event: PreferencesDocumentEvent) => void;
}

function connect(daemon: Daemon): Connection {
  const unavailable = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'unavailable',
      message: 'The daemon is not running.',
      retry: { kind: 'same_request' },
    });
  const call = async <R>(name: string, work: () => Promise<R>): Promise<R> => {
    connection.calls.push(name);
    const isWrite = name === 'update' || name === 'ownerUpdate';
    if (isWrite && connection.writesUntilDown !== null) {
      if (connection.writesUntilDown === 0) connection.down = true;
      else connection.writesUntilDown -= 1;
    }
    if (connection.down) throw connection.downWith ?? unavailable();
    let result: R;
    try {
      result = await work();
    } catch (error) {
      throw toCanopyClientError(error);
    }
    if (connection.downAfterNextWrite && isWrite) {
      connection.downAfterNextWrite = false;
      connection.down = true;
    }
    if (connection.loseNextWrite && isWrite) {
      connection.loseNextWrite = false;
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The connection closed before the reply.',
        retry: { kind: 'never' },
      });
    }
    return result;
  };
  // A lost session never comes back: the next one is a new client.
  let session = {};
  const route: PreferencesDocumentRoute = {
    clientInstanceId: DESKTOP,
    session: () => {
      if (!connection.sessionLost) return session;
      session = {};
      return null;
    },
    get: () =>
      call('get', () =>
        connection.daemon.handlers.queries['core.config.document.get'](
          {},
          context(DESKTOP),
        ),
      ),
    update: (params, options) =>
      call('update', () => {
        if (connection.refuse?.(params.patch) === true)
          throw new CanopyClientError({
            kind: 'invalid_argument',
            message: 'The daemon refused the patch.',
            retry: { kind: 'never' },
          });
        admitClient(connection.daemon, 'core.config.document.update');
        return connection.daemon.handlers.instructions[
          'core.config.document.update'
        ](params, context(DESKTOP, options.metadata?.idempotencyKey));
      }),
    ownerUpdate: (params, options) =>
      call('ownerUpdate', () => {
        if (connection.ownerDown)
          throw new CanopyClientError({
            kind: 'unavailable',
            code: DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
            message: 'No owner session is open.',
            retry: { kind: 'same_request' },
          });
        admitClient(connection.daemon, 'core.config.document.ownerUpdate');
        return connection.daemon.handlers.instructions[
          'core.config.document.ownerUpdate'
        ](params, context(DESKTOP, options.metadata?.idempotencyKey));
      }),
    acknowledgeLoadError: (params) =>
      connection.daemon.handlers.instructions[
        'core.config.loadError.acknowledge'
      ](params, context(DESKTOP)),
    subscribe: (listener) => {
      connection.emit = listener;
      return () => undefined;
    },
  };
  const connection: Connection = {
    route,
    calls: [],
    daemon,
    down: false,
    sessionLost: false,
    downWith: null,
    ownerDown: false,
    loseNextWrite: false,
    downAfterNextWrite: false,
    writesUntilDown: null,
    refuse: null,
    emit: () => undefined,
  };
  return connection;
}

/**
 * The daemon restarts on the same data root, as a new process: its keyed
 * outcomes are gone, and the session it served ends.
 */
function restartDaemon(connection: Connection): Daemon {
  const next = startDaemon(connection.daemon.root);
  connection.daemon = next;
  connection.sessionLost = true;
  connection.route.session();
  connection.sessionLost = false;
  return next;
}

/** The outbox file, each write through `wrap`. */
class WrappedOutboxStore extends PreferenceOutboxStore {
  public constructor(
    root: () => string,
    private readonly wrap: (write: () => Promise<void>) => Promise<void>,
  ) {
    super(root);
  }

  public override write(
    file: Parameters<PreferenceOutboxStore['write']>[0],
  ): Promise<void> {
    return this.wrap(() => super.write(file));
  }
}

/**
 * Hands each commit and invalidation the daemon journals to the client, as
 * its event stream would; returns the stop.
 */
function followJournal(daemon: Daemon, connection: Connection): () => void {
  const subscribed = daemon.events.journal.subscribe(null, ({ event }) => {
    if (event.name === 'core.config.invalidated')
      connection.emit({
        name: event.name,
        payload: CoreConfigInvalidatedPayloadSchema.parse(event.payload),
      });
    else if (event.name === 'core.config.committed')
      connection.emit({
        name: event.name,
        payload: CoreConfigCommittedPayloadSchema.parse(event.payload),
      });
  });
  if (subscribed.kind !== 'subscribed') throw new Error('No stream.');
  return () => subscribed.unsubscribe();
}

interface Harness {
  port: PreferenceOutboxPort<Stored>;
  connection: Connection;
  outboxRoot: string;
  warn: jest.Mock;
  deny: jest.Mock;
  /** Reaches the daemon again; `writesUntilDown` loses it mid-drain. */
  reconnect(writesUntilDown?: number | null): Promise<void>;
}

function openPort(
  daemon: Daemon,
  extra: {
    outboxRoot?: string;
    hooks?: DaemonPreferencesHooks<Stored>;
    maxEntries?: number;
    warn?: () => void;
    applyForeignCommit?: (commit: DaemonForeignCommit<Stored>) => Promise<void>;
    onHostAuthorityChanged?: () => void;
    onServedChanged?: () => void;
    /** Wraps the disk projection read, to hold it open. */
    readProjection?: (
      read: () => Promise<PreferencesProjection>,
    ) => Promise<PreferencesProjection>;
    /** Wraps each write of the outbox file, to hold it open or fail it. */
    writeOutbox?: (write: () => Promise<void>) => Promise<void>;
  } = {},
): Harness {
  const connection = connect(daemon);
  const outboxRoot = extra.outboxRoot ?? freshRoot();
  const warn = jest.fn(extra.warn);
  const deny = jest.fn();
  let listener: (() => void) | null = null;
  const port = createPreferenceOutboxPort<Stored>({
    createClient: ({
      hooks,
      applyForeignCommit,
      onWritesOpened,
      onSnapshotChanged,
    }) =>
      createDaemonPreferencesClient<Stored>({
        route: connection.route,
        codec: daemon.codec,
        hooks,
        applyForeignCommit,
        onWritesOpened,
        onSnapshotChanged,
        paths: { document: '/data/preferences.json', lastGood: '/data/lg' },
        log: { error: jest.fn() },
      }),
    hooks: extra.hooks,
    applyForeignCommit: extra.applyForeignCommit,
    codec: daemon.codec,
    store:
      extra.writeOutbox === undefined
        ? new PreferenceOutboxStore(() => outboxRoot)
        : new WrappedOutboxStore(() => outboxRoot, extra.writeOutbox),
    readProjection: () => {
      const read = (): Promise<PreferencesProjection> =>
        readPreferencesProjection(
          {
            document: join(daemon.root, 'preferences.json'),
            lastGood: join(daemon.root, 'preferences.last-good.json'),
            usageDataDenials: join(
              daemon.root,
              'preferences.json.usage-data-denied.json',
            ),
          },
          USAGE,
        );
      return extra.readProjection?.(read) ?? read();
    },
    usageDataKeys: USAGE,
    denyUsageData: deny,
    warn,
    onReconnect: (next) => {
      listener = next;
      return (): void => {
        listener = null;
      };
    },
    maxEntries: extra.maxEntries,
    onHostAuthorityChanged: extra.onHostAuthorityChanged,
    onServedChanged: extra.onServedChanged,
    log: { error: jest.fn() },
  });
  return {
    port,
    connection,
    outboxRoot,
    warn,
    deny,
    reconnect: async (writesUntilDown: number | null = null) => {
      connection.down = false;
      connection.writesUntilDown = writesUntilDown;
      listener?.();
      await port.idle();
    },
  };
}

const outboxPath = (harness: Harness): string =>
  join(harness.outboxRoot, PREFERENCE_OUTBOX_FILE_NAME);

/** A save of `patch`, as the renderer's (`CALLER`) or main's own. */
const save = (
  port: PreferenceOutboxPort<Stored>,
  patch: Record<string, unknown>,
  route: typeof CALLER | typeof INTERNAL = CALLER,
): ReturnType<PreferenceOutboxPort<Stored>['update']> =>
  port.update(() => patch, undefined, route);

const selectionsOf = (value: Stored): Record<string, unknown> =>
  isObject(value.globalPluginSelections) ? value.globalPluginSelections : {};

describe('the preference outbox while the daemon is unavailable (CAN-7993)', () => {
  it('keeps saves durably, serves them through the overlay and drains them in order on reconnect', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;

    const first = await save(port, { language: 'fr' });
    expect(first.next.language).toBe('fr');
    const toggled = await port.update(
      (latest) => ({ fileAutoSave: latest.fileAutoSave !== true }),
      undefined,
      INTERNAL,
    );
    expect(toggled.previous.language).toBe('fr');
    await save(port, { language: 'de' });
    // A null and an unchanged save keep nothing.
    await port.update(() => null, undefined, INTERNAL);
    await save(port, { language: 'de' });

    expect(harness.warn).toHaveBeenCalled();
    expect(port.pending()).toBe(3);
    expect(existsSync(outboxPath(harness))).toBe(true);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'de',
      fileAutoSave: true,
    });
    await expect(port.readAuthority()).resolves.toMatchObject({
      authority: 'ok',
      preferences: { language: 'de', fileAutoSave: true },
    });
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'en',
      fileAutoSave: false,
    });

    await harness.reconnect();
    expect(port.pending()).toBe(0);
    expect(existsSync(outboxPath(harness))).toBe(false);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'de',
      fileAutoSave: true,
    });
    // In order: fr, the toggle, then de.
    expect(
      connection.calls.filter((call) => call === 'update').length,
    ).toBeGreaterThanOrEqual(3);
    // Later saves go straight to the daemon again.
    connection.calls.length = 0;
    await save(port, { language: 'it' });
    expect(connection.calls).toEqual(['update']);
  });

  it('keeps the outbox across a restart, cold-starting from the read-only disk projection', async () => {
    const daemon = startDaemon();
    await foreignWrite(daemon, { language: 'fr' });
    const bytes = readFileSync(join(daemon.root, 'preferences.json'));
    const first = openPort(daemon);
    first.connection.down = true;

    // No cache: the disk projection answers.
    await expect(first.port.read('persisted')).resolves.toMatchObject({
      language: 'fr',
    });
    await save(first.port, { fileAutoSave: true });
    first.port.dispose();

    const second = openPort(daemon, { outboxRoot: first.outboxRoot });
    second.connection.down = true;
    await expect(second.port.read('persisted')).resolves.toMatchObject({
      language: 'fr',
      fileAutoSave: true,
    });
    expect(second.port.pending()).toBe(1);
    // Read-only: the projection never writes the preferences row.
    expect(readFileSync(join(daemon.root, 'preferences.json'))).toEqual(bytes);

    await second.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'fr',
      fileAutoSave: true,
    });
    expect(second.port.pending()).toBe(0);

    // A corrupt primary, served from last-good, proves no authority.
    writeFileSync(join(daemon.root, 'preferences.json'), '{"version":');
    const third = openPort(daemon);
    third.connection.down = true;
    await expect(
      third.port.readAuthority({ includeServed: true }),
    ).resolves.toMatchObject({
      authority: 'unreadable',
      served: { language: 'fr' },
    });
  });

  it('keeps usage-data revocations first and never drops them, past the bound or from a damaged outbox', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon, { maxEntries: 2 });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;

    await port.update(
      (latest) => ({
        usageData: {
          ...(isObject(latest.usageData) ? latest.usageData : {}),
          productAnalytics: false,
        },
      }),
      undefined,
      CALLER,
    );
    expect(harness.deny).toHaveBeenCalledWith(['productAnalytics']);
    // Revoked, allowed again, then revoked: the last choice stands.
    await save(port, { usageData: { errorReports: false } });
    await save(port, { usageData: { errorReports: true } });
    for (const language of ['a', 'b', 'c', 'd', 'e'])
      await save(port, { language });
    // Bounded: two entries and the revocations.
    expect(port.pending()).toBe(3);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'e',
      usageData: { productAnalytics: false, errorReports: true },
    });

    await harness.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'e',
      usageData: { productAnalytics: false, errorReports: true },
    });

    // An allow queued before a revocation never follows it to the daemon,
    // even when the daemon is lost again before the queue empties.
    const unbounded = openPort(daemon);
    await unbounded.port.read('persisted');
    unbounded.connection.down = true;
    await save(unbounded.port, {
      language: 'f',
      usageData: { productAnalytics: true },
    });
    await save(unbounded.port, { usageData: { productAnalytics: false } });
    await save(unbounded.port, { language: 'g' });
    // The daemon holds the revocation already: only language f is written.
    await unbounded.reconnect(1);
    expect(unbounded.port.pending()).toBe(1);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'f',
      usageData: { productAnalytics: false },
    });
    await unbounded.reconnect();
    expect(unbounded.port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'g',
      usageData: { productAnalytics: false },
    });

    // A damaged outbox may have held a revocation: every flow is revoked.
    const damaged = openPort(startDaemon());
    writeFileSync(outboxPath(damaged), '{"version":1,"entries":');
    damaged.connection.down = true;
    await expect(damaged.port.read('persisted')).resolves.toMatchObject({
      usageData: { productAnalytics: false, errorReports: false },
    });
    expect(damaged.deny).toHaveBeenCalledWith(USAGE);
    expect(
      readdirSync(damaged.outboxRoot).some((name) =>
        name.startsWith(`${PREFERENCE_OUTBOX_FILE_NAME}.damaged-`),
      ),
    ).toBe(true);

    // One it cannot read is set aside too, never overwritten.
    const unreadable = openPort(startDaemon());
    mkdirSync(outboxPath(unreadable));
    writeFileSync(join(outboxPath(unreadable), 'held'), 'a queued save');
    unreadable.connection.down = true;
    await expect(unreadable.port.read('persisted')).resolves.toMatchObject({
      usageData: { productAnalytics: false, errorReports: false },
    });
    const aside = readdirSync(unreadable.outboxRoot).find((name) =>
      name.startsWith(`${PREFERENCE_OUTBOX_FILE_NAME}.damaged-`),
    );
    expect(aside).toBeDefined();
    expect(
      readFileSync(join(unreadable.outboxRoot, aside ?? '', 'held'), 'utf8'),
    ).toBe('a queued save');
  });

  it('never merges a queued consent withdrawal into a later acceptance past the bound', async () => {
    const acceptedAt = '2026-01-01T00:00:00.000Z';
    const reacceptedAt = '2026-02-01T00:00:00.000Z';
    const daemon = startDaemon();
    await foreignWrite(daemon, { legalConsentAcceptedAt: acceptedAt });
    const harness = openPort(daemon, { maxEntries: 2 });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;

    await save(port, { legalConsentAcceptedAt: '' });
    await save(port, { legalConsentAcceptedAt: reacceptedAt });
    await save(port, { language: 'a' });
    expect(port.pending()).toBe(2);
    // Reads serve the acceptance; the host still holds consent withdrawn.
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'a',
      legalConsentAcceptedAt: reacceptedAt,
    });
    expect(port.hostAuthority()?.pending.consentWithdrawn).toBe(true);

    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'a',
      legalConsentAcceptedAt: reacceptedAt,
    });
    expect(port.hostAuthority()?.pending.consentWithdrawn).toBe(false);
    expect(
      port
        .hostAuthority()
        ?.acknowledged.map((value) => value.legalConsentAcceptedAt),
    ).toEqual([reacceptedAt]);
  });

  it('re-merges the open keys an internal save carries and admits one-key globalPluginSelections saves', async () => {
    const daemon = startDaemon();
    let foreign: (commit: DaemonForeignCommit<Stored>) => void = () =>
      undefined;
    const harness = openPort(daemon, {
      applyForeignCommit: (commit) => {
        foreign(commit);
        return Promise.resolve();
      },
    });
    const { port, connection } = harness;
    await foreignWrite(daemon, {
      globalPluginSelections: { a: true, b: true },
    });
    await port.read('persisted');
    connection.down = true;

    // As the marketplace prune: the selections and a protected key, owner-only.
    await port.update(
      (latest) => ({
        globalPluginSelections: Object.fromEntries(
          Object.entries(selectionsOf(latest)).filter(([id]) => id !== 'b'),
        ),
        suggestions: 'pruned',
      }),
      undefined,
      INTERNAL,
    );
    // A one-key selections save, open on its own.
    await port.update(
      (latest) => ({
        globalPluginSelections: { ...selectionsOf(latest), d: true },
      }),
      undefined,
      INTERNAL,
    );
    // A scalar an internal save derived from its read.
    await port.update(
      (latest) => ({ language: latest.language === 'en' ? 'fr' : 'it' }),
      undefined,
      INTERNAL,
    );
    expect(port.pending()).toBe(3);
    // Meanwhile another client adds a selection and sets the language.
    await foreignWrite(daemon, {
      globalPluginSelections: { a: true, b: true, c: true },
    });
    await foreignWrite(daemon, { language: 'de' });

    // Found before anything drains, the other client's commit reaches the
    // host with the queue over it, as the drain will leave it.
    const found = new Promise<DaemonForeignCommit<Stored>>((resolve) => {
      foreign = resolve;
    });
    connection.down = false;
    connection.emit({ name: 'resync' });
    await expect(found).resolves.toMatchObject({
      next: {
        globalPluginSelections: { a: true, c: true, d: true },
        suggestions: 'pruned',
        language: 'de',
      },
    });

    await harness.reconnect();
    expect(connection.calls).toContain('ownerUpdate');
    await expect(stored(daemon)).resolves.toMatchObject({
      globalPluginSelections: { a: true, c: true, d: true },
      suggestions: 'pruned',
      // The later change by the other client stands.
      language: 'de',
    });
    expect(port.pending()).toBe(0);
  });

  it('applies approval narrowings in memory at once and widenings only once drained (T31)', async () => {
    const daemon = startDaemon();
    const allow = (pattern: string): ApprovalRule => ({
      id: pattern,
      behavior: 'allow',
      target: { kind: 'command', pattern },
      createdAt: '2026-11-26T00:00:00.000Z',
      origin: 'settings',
    });
    const bash = allow('bash');
    const read = allow('read');
    const write = allow('write');
    // The stored rules, as the known rules they hold.
    const rulesOf = (value: unknown): ApprovalRule[] =>
      Array.isArray(value)
        ? [bash, read, write].filter((rule) =>
            value.some((held) => isObject(held) && held.id === rule.id),
          )
        : [];
    const changed = ({ previous, next }: PreferencesChange<Stored>): boolean =>
      JSON.stringify(previous.globalApprovalRules) !==
      JSON.stringify(next.globalApprovalRules);
    const hooks: DaemonPreferencesHooks<Stored> = {
      trackSave: (save, change) =>
        changed(change)
          ? trackPreferencesAuthoritySave(save, { narrowsFileWrites: false })
          : save,
      onSaveOutcomeUnknown: (change) => {
        if (changed(change))
          markPreferencesAuthorityUnconfirmed({
            globalApprovalRules: rulesOf(change.previous.globalApprovalRules),
            approvalDefaults: createDefaultApprovalDefaults(),
          });
      },
      onSaveDurable: () => markPreferencesAuthorityConfirmed(),
      onCommitted: (next) => committed.push(next),
    };
    const committed: Stored[] = [];
    const harness = openPort(daemon, { hooks });
    const { port, connection } = harness;
    await save(port, { globalApprovalRules: [bash, read] }, INTERNAL);
    const authority = (): ReturnType<
      typeof readPreferencesApprovalAuthority<
        Awaited<ReturnType<typeof port.readAuthority>>
      >
    > => readPreferencesApprovalAuthority(() => port.readAuthority());
    expect((await authority()).confirmed).toBeUndefined();
    connection.down = true;

    // Narrowed: the overlay drops Read at once; Read stays confirmed only.
    await save(port, { globalApprovalRules: [bash] }, INTERNAL);
    let current = await authority();
    expect(current.value.preferences.globalApprovalRules).toEqual([bash]);
    expect(current.confirmed?.globalApprovalRules).toEqual([bash, read]);

    // Widened: Write is in the overlay but not in the confirmed rules.
    await save(port, { globalApprovalRules: [bash, write] }, INTERNAL);
    current = await authority();
    expect(current.value.preferences.globalApprovalRules).toEqual([
      bash,
      write,
    ]);
    expect(current.confirmed?.globalApprovalRules).toEqual([bash, read]);

    // Lost again after the narrowing drained: the widening is still queued,
    // so authority stays unconfirmed, and the host is only handed the
    // document with it.
    committed.length = 0;
    await harness.reconnect(1);
    expect(port.pending()).toBe(1);
    expect(committed.length).toBeGreaterThan(0);
    for (const value of committed)
      expect(value.globalApprovalRules).toEqual([bash, write]);
    current = await authority();
    expect(current.confirmed?.globalApprovalRules).toEqual([bash, read]);

    await harness.reconnect();
    current = await authority();
    expect(current.confirmed).toBeUndefined();
    expect(current.value.preferences.globalApprovalRules).toEqual([
      bash,
      write,
    ]);
    await expect(stored(daemon)).resolves.toMatchObject({
      globalApprovalRules: [bash, write],
    });
  });

  it('warns through the background service notice and never queues an unknown outcome', async () => {
    const health = createElectronDaemonHealth({
      warn: jest.fn(),
      info: jest.fn(),
    });
    health.setConsumerEnabled('preferences', true);
    const daemon = startDaemon();
    const harness = openPort(daemon, { warn: warnThroughDaemonHealth(health) });
    const { port, connection } = harness;
    await port.read('persisted');

    connection.loseNextWrite = true;
    await expect(save(port, { language: 'fr' })).rejects.toBeInstanceOf(
      CanopyOutcomeUnknownError,
    );
    expect(port.pending()).toBe(0);
    expect(health.getStatus().state).not.toBe('unavailable');

    connection.down = true;
    await save(port, { language: 'de' });
    expect(health.getStatus()).toMatchObject({
      state: 'unavailable',
      reason: 'host_unavailable',
    });
    // A value the protocol refuses is the save's own error, never queued.
    await expect(
      save(port, { mcpProxyPort: Number.NaN }, INTERNAL),
    ).rejects.toThrow();
    expect(port.pending()).toBe(1);

    // A queued save the daemon refuses is dropped, not held before later ones.
    connection.down = false;
    connection.refuse = (patch): boolean => patch.language === 'de';
    await save(port, { fileAutoSave: true });
    expect(port.pending()).toBe(0);
    // The lost reply's save committed; the refused one never does.
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'fr',
      fileAutoSave: true,
    });
  });

  it('gives a queued caller patch the save rules a live save gets, and keeps it off the owner path', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon, { maxEntries: 3 });
    const { port, connection } = harness;
    await foreignWrite(daemon, { globalPluginSelections: { a: true } });
    const refused = { language: 'fr', approvalDefaults: { mode: 'allow' } };
    const live: unknown = await save(port, refused).catch(
      (error: unknown) => error,
    );
    connection.down = true;

    // Rule 1: refused as live, never queued.
    const queued: unknown = await save(port, refused).catch(
      (error: unknown) => error,
    );
    for (const error of [live, queued])
      expect(toCanopyClientError(error).payload).toMatchObject({
        kind: 'invalid_argument',
        code: 'core.config.protectedKey',
      });
    expect(port.pending()).toBe(0);

    // Rule 3: a wider patch's copy of the selections is never written.
    await save(port, { language: 'fr', globalPluginSelections: { x: true } });
    await save(port, { language: 'de' });
    // The one-key intent is, and never merges into a wider patch.
    await port.update(
      (latest) => ({
        globalPluginSelections: { ...selectionsOf(latest), y: true },
      }),
      undefined,
      CALLER,
    );
    // Curated seeding: two keys and the selections, owner-only.
    await port.update(
      (latest) => ({
        suggestions: 'seeded',
        fileAutoSave: true,
        globalPluginSelections: { ...selectionsOf(latest), z: true },
      }),
      undefined,
      INTERNAL,
    );
    expect(port.pending()).toBe(3);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'de',
      globalPluginSelections: { a: true, y: true, z: true },
    });
    // Full: the language saves merge past the two entries between them,
    // which never write it, and internal saves merge past caller ones.
    await save(port, { language: 'it' });
    await save(port, { suggestions: 'kept' }, INTERNAL);
    expect(port.pending()).toBe(3);

    connection.calls.length = 0;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    expect(connection.calls.filter((call) => call === 'ownerUpdate')).toEqual([
      'ownerUpdate',
    ]);
    const after = await stored(daemon);
    expect(after).toMatchObject({
      language: 'it',
      suggestions: 'kept',
      fileAutoSave: true,
    });
    expect(after.globalPluginSelections).toEqual({ a: true, y: true, z: true });

    // Only saves of two routes alternating on one key fill it: the save
    // fails, and its revocation is still kept.
    connection.down = true;
    await save(port, { language: 'a' });
    await save(port, { language: 'b' }, INTERNAL);
    await save(port, { language: 'c' });
    await expect(
      save(
        port,
        { language: 'd', usageData: { errorReports: false } },
        INTERNAL,
      ),
    ).rejects.toThrow("Couldn't save this preference.");
    expect(port.pending()).toBe(4);
    await harness.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'c',
      usageData: { errorReports: false },
    });
  });

  it("passes the client's unread answer through and marks its own only where no read proved the document (CAN-7991)", async () => {
    const clientOnly = (
      port: PreferenceOutboxPort<Stored>,
    ): ReturnType<PreferenceOutboxPort<Stored>['update']> =>
      port.update(() => null, undefined, {
        route: 'caller',
        isClientOnly: () => true,
      });
    const daemon = startDaemon();
    await foreignWrite(daemon, { language: 'fr' });
    const harness = openPort(daemon);
    const { port, connection } = harness;

    // Nothing queued or read: the client answers on the defaults, unread,
    // with no daemon call, and the outbox returns that answer.
    connection.down = true;
    await expect(clientOnly(port)).resolves.toMatchObject({
      unread: true,
      next: { language: 'en' },
    });
    expect(connection.calls).toEqual([]);
    expect(port.pending()).toBe(0);
    // Once read, the client's answers are unmarked, and so are they here.
    connection.down = false;
    await port.read('persisted');
    const warm = await clientOnly(port);
    expect(warm.next.language).toBe('fr');
    expect(warm.unread).toBeUndefined();
    expect((await save(port, { fileAutoSave: true })).unread).toBeUndefined();

    // The outbox's own answers read the client's cache: unmarked.
    connection.down = true;
    const queued = await save(port, { language: 'de' });
    expect(queued.unread).toBeUndefined();
    const overQueue = await clientOnly(port);
    expect(overQueue.next.language).toBe('de');
    expect(overQueue.unread).toBeUndefined();
    port.dispose();

    // Or the disk projection, which read the document: unmarked.
    const restarted = openPort(daemon, { outboxRoot: harness.outboxRoot });
    restarted.connection.down = true;
    const projected = await clientOnly(restarted.port);
    expect(projected.next).toMatchObject({
      language: 'de',
      fileAutoSave: true,
    });
    expect(projected.unread).toBeUndefined();

    // A corrupt document with no last-good copy proves nothing: a save is
    // refused, as a latched repository refuses it, and its revocation kept.
    const corrupt = startDaemon();
    writeFileSync(join(corrupt.root, 'preferences.json'), '{"version":');
    const latched = openPort(corrupt);
    latched.connection.down = true;
    const recovery = { code: 'PREFERENCES_RECOVERY_REQUIRED' };
    await expect(
      save(latched.port, {
        language: 'fr',
        usageData: { productAnalytics: false },
      }),
    ).rejects.toMatchObject(recovery);
    expect(latched.deny).toHaveBeenCalledWith(['productAnalytics']);
    expect(latched.port.pending()).toBe(1);
    // Over that queue, the outbox answers a client-only save itself, on the
    // defaults standing in: unread.
    await expect(clientOnly(latched.port)).resolves.toMatchObject({
      unread: true,
      next: { language: 'en', usageData: { productAnalytics: false } },
    });
    // Any other save, an updater's own null included, is refused.
    await expect(save(latched.port, { language: 'de' })).rejects.toMatchObject(
      recovery,
    );
    await expect(
      latched.port.update(() => null, undefined, CALLER),
    ).rejects.toMatchObject(recovery);
    expect(latched.port.pending()).toBe(1);

    // Reached again but latched on the same file, the daemon proves nothing
    // either: as the client refuses every save there, client-only included,
    // so does the outbox over its queue, never answering the daemon's
    // stand-in as read. A revocation is still kept.
    latched.connection.down = false;
    await expect(clientOnly(latched.port)).rejects.toMatchObject(recovery);
    await expect(save(latched.port, { language: 'de' })).rejects.toMatchObject(
      recovery,
    );
    await expect(
      save(latched.port, { usageData: { errorReports: false } }),
    ).rejects.toMatchObject(recovery);
    expect(latched.deny).toHaveBeenLastCalledWith(['errorReports']);
    expect(latched.port.pending()).toBe(1);
    expect(JSON.parse(readFileSync(outboxPath(latched), 'utf8'))).toMatchObject(
      {
        revocations: ['productAnalytics', 'errorReports'],
        entries: [],
      },
    );
  });

  it("runs the client's pre-commit step before a save is kept, and proves no stored choice while usage data is queued (CAN-7991)", async () => {
    const daemon = startDaemon();
    const before: PreferencesChange<Stored>[] = [];
    let refuse = false;
    const harness = openPort(daemon, {
      hooks: {
        beforeSave: (change) => {
          before.push(change);
          return refuse
            ? Promise.reject(new Error('Refused before the save.'))
            : Promise.resolve();
        },
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    await expect(port.readStoredProductAnalyticsChoice()).resolves.toBe(
      'allowed',
    );
    connection.down = true;

    await save(port, { usageData: { productAnalytics: false } });
    // Once per attempt, as the client runs it: before the client's send that
    // could not reach the daemon, then on the change the queue makes.
    expect(before).toHaveLength(2);
    for (const change of before)
      expect(change).toMatchObject({
        previous: { usageData: { productAnalytics: true } },
        next: { usageData: { productAnalytics: false } },
      });
    // Reached again, the daemon still reads the allow the queued revocation
    // replaces, so no stored choice is proven until it drains.
    connection.down = false;
    await expect(port.readStoredProductAnalyticsChoice()).resolves.toBe(
      'unconfirmed',
    );
    expect(port.pending()).toBeGreaterThan(0);
    connection.down = true;

    // A rejection keeps nothing.
    const kept = port.pending();
    refuse = true;
    await expect(save(port, { language: 'fr' })).rejects.toThrow(
      'Refused before the save.',
    );
    expect(port.pending()).toBe(kept);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'en',
    });

    refuse = false;
    before.length = 0;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    // The drain's sends run it too, through the client.
    expect(before.length).toBeGreaterThan(0);
    await expect(port.readStoredProductAnalyticsChoice()).resolves.toBe(
      'denied',
    );
  });
});

describe('the preference outbox over a restore the daemon holds (CAN-8593)', () => {
  /** A saved profile with a current last-good, then a damaged primary. */
  async function damagedProfile(
    lastGood: 'current' | 'gone',
    saved: Record<string, unknown> = { language: 'fr', fileAutoSave: true },
  ): Promise<string> {
    const seed = startDaemon();
    await foreignWrite(seed, saved);
    await repositories[repositories.length - 1]?.flush();
    writeFileSync(join(seed.root, 'preferences.json'), '{ damaged');
    if (lastGood === 'gone')
      rmSync(join(seed.root, 'preferences.last-good.json'));
    return seed.root;
  }
  const writesClosed = (): WriteLatch =>
    createWriteLatch({
      message: "Preferences can't be saved yet.",
      reason: CONFIG_DOCUMENT_WRITES_HELD_REASON,
    });
  const recovery = { code: 'PREFERENCES_RECOVERY_REQUIRED' };

  /**
   * The daemon's own document (`core-daemon/src/preferences.ts`) on `root`,
   * its activation deferred while `peers` lists an app from before the flip,
   * and a route to it whose events arrive as its journal appends them, as a
   * live subscription delivers them.
   */
  function composeDaemon(
    root: string,
    peers: { current: DaemonPreferencePeer[] },
    clock: { now: number },
  ): {
    document: DaemonPreferenceDocument;
    journal: EventJournal<CoreEventRecord>;
    route: (connection: { emit(event: PreferencesDocumentEvent): void }) => {
      route: PreferencesDocumentRoute;
      calls: string[];
    };
  } {
    const journal = createEventJournal<CoreEventRecord>({
      epoch: 'runtime:outbox-golden',
    });
    const runs = new Set<string>();
    const document = createDaemonPreferenceDocument({
      dataRoot: root,
      daemonEpoch: journal.epoch,
      journal,
      platform: 'darwin',
      syncDirectory: () => Promise.resolve('flushed'),
      flushRequiresWriteHandle: process.platform === 'win32',
      ownership: FLIPPED,
      migrationLedger: {
        hasRun: (key) => Promise.resolve(runs.has(key)),
        markRun: (key) => {
          runs.add(key);
          return Promise.resolve();
        },
      },
      peers: () => Promise.resolve(peers.current),
      clock: () => clock.now,
      log: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    });
    repositories.push(document.preferences.repository);
    const { queries, instructions } = document.module.handlers;
    // A handler's refusal as the dispatcher and then the route answer it.
    const answer = async (
      name: 'core.config.document.update' | 'core.config.document.ownerUpdate',
      run: () => unknown,
    ): Promise<unknown> => {
      try {
        return await run();
      } catch (error) {
        const { payload } = translateCanopyHandlerError(
          CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[name],
          error,
        );
        if (!isConfigDocumentWritesHeld(payload))
          throw new CanopyClientError(payload);
        throw new CanopyClientError({
          ...payload,
          code: DAEMON_PREFERENCES_DEFERRED_CODE,
          retry: { kind: 'same_request' },
        });
      }
    };
    return {
      document,
      journal,
      route: (connection) => {
        const calls: string[] = [];
        const subscribed = journal.subscribe(null, ({ event }) => {
          if (event.name === 'core.config.invalidated')
            connection.emit({
              name: event.name,
              payload: CoreConfigInvalidatedPayloadSchema.parse(event.payload),
            });
          else if (event.name === 'core.config.committed')
            connection.emit({
              name: event.name,
              payload: CoreConfigCommittedPayloadSchema.parse(event.payload),
            });
        });
        if (subscribed.kind !== 'subscribed') throw new Error('No stream.');
        const session = {};
        const route: PreferencesDocumentRoute = {
          clientInstanceId: DESKTOP,
          session: () => session,
          get: async () => {
            calls.push('get');
            return ConfigDocumentGetResultSchema.parse(
              await queries['core.config.document.get']({}, context(DESKTOP)),
            );
          },
          update: async (params, options) => {
            calls.push('update');
            return ConfigDocumentUpdateResultSchema.parse(
              await answer('core.config.document.update', () =>
                instructions['core.config.document.update'](
                  params,
                  context(DESKTOP, options.metadata?.idempotencyKey),
                ),
              ),
            );
          },
          ownerUpdate: async (params, options) => {
            calls.push('ownerUpdate');
            return ConfigDocumentGetResultSchema.parse(
              await answer('core.config.document.ownerUpdate', () =>
                instructions['core.config.document.ownerUpdate'](
                  params,
                  context(DESKTOP, options.metadata?.idempotencyKey),
                ),
              ),
            );
          },
          acknowledgeLoadError: (params) =>
            Promise.resolve(
              instructions['core.config.loadError.acknowledge'](
                params,
                context(DESKTOP),
              ),
            ),
          subscribe: () => (): void => subscribed.unsubscribe(),
        };
        return { route, calls };
      },
    };
  }

  it('queues saves over a held restore, unproven and unseeded, and sends them when the activation retry opens writes', async () => {
    // Domain keys, which the daemon's own codec keeps.
    const root = await damagedProfile('current', {
      keepSystemAwakeWhileAgentsActive: false,
      fileAutoSave: true,
    });
    const peers = { current: [{ hostKind: 'electron', flipBuild: false }] };
    const clock = { now: 0 };
    const daemon = composeDaemon(root, peers, clock);
    // An app from before the flip is running: the activation defers.
    await daemon.document.load();
    expect(daemon.document.writes.state()).toBe('closed');

    let emit: (event: PreferencesDocumentEvent) => void = () => undefined;
    const { route, calls } = daemon.route({ emit: (event) => emit(event) });
    const outboxRoot = freshRoot();
    const outboxFile = join(outboxRoot, PREFERENCE_OUTBOX_FILE_NAME);
    const port = createPreferenceOutboxPort<Stored>({
      createClient: ({ hooks, applyForeignCommit, onWritesOpened }) => {
        const client = createDaemonPreferencesClient<Stored>({
          route: {
            ...route,
            subscribe: (listener) => {
              emit = listener;
              return route.subscribe(listener);
            },
          },
          codec: daemon.document.preferences.codec,
          hooks,
          applyForeignCommit,
          onWritesOpened,
          paths: { document: '/data/preferences.json', lastGood: '/data/lg' },
          log: { error: jest.fn() },
        });
        return client;
      },
      codec: daemon.document.preferences.codec,
      store: new PreferenceOutboxStore(() => outboxRoot),
      readProjection: () =>
        readPreferencesProjection(
          {
            document: join(root, 'preferences.json'),
            lastGood: join(root, 'preferences.last-good.json'),
            usageDataDenials: join(
              root,
              'preferences.json.usage-data-denied.json',
            ),
          },
          USAGE,
        ),
      usageDataKeys: USAGE,
      warn: jest.fn(),
      // Never reached again: only the daemon's notice may drain the queue.
      onReconnect: () => (): void => undefined,
      log: { error: jest.fn() },
    });

    // Served as restored, never proven: the seed is this session's only.
    await expect(port.read('persisted')).resolves.toMatchObject({
      keepSystemAwakeWhileAgentsActive: false,
      fileAutoSave: true,
    });
    await expect(port.readLegacyClientLocal()).resolves.toMatchObject({
      kind: 'pending',
    });
    await expect(port.readAuthority()).resolves.toMatchObject({
      authority: 'unreadable',
    });
    expect(port.isRecoveryLatched()).toBe(true);
    expect(port.holdsSaves()).toBe(true);

    // A save waits for the daemon, as any held save does, never refused:
    // through the client, then behind it on the queue, on either route.
    await expect(
      save(port, { keepSystemAwakeWhileAgentsActive: true }),
    ).resolves.toMatchObject({
      next: { keepSystemAwakeWhileAgentsActive: true },
    });
    await expect(
      save(port, { fileAutoSave: false }, INTERNAL),
    ).resolves.toMatchObject({ next: { fileAutoSave: false } });
    expect(port.pending()).toBe(2);
    // One file holds both, durably.
    expect(JSON.parse(readFileSync(outboxFile, 'utf8'))).toMatchObject({
      entries: [
        { route: 'caller', patch: { keepSystemAwakeWhileAgentsActive: true } },
        { route: 'internal', patch: { fileAutoSave: false } },
      ],
    });
    expect(readFileSync(join(root, 'preferences.json'), 'utf8')).toBe(
      '{ damaged',
    );
    // A client-only save over the held restore is answered on it, `unread`,
    // with or without a queue (CAN-8593).
    await expect(
      port.update(() => null, undefined, {
        route: 'caller',
        isClientOnly: () => true,
      }),
    ).resolves.toMatchObject({ unread: true });
    expect(port.pending()).toBe(2);
    await expect(port.readAuthority()).resolves.toMatchObject({
      authority: 'unreadable',
    });

    // The app quits and the deferred activation is retried: it writes the
    // restore, which invalidates while saves are still held, then opens
    // them. Its notice alone drains the queue: no reconnect, no other save.
    peers.current = [];
    clock.now = 60_000;
    daemon.document.retryActivation();
    await daemon.document.load();
    expect(daemon.document.writes.state()).toBe('open');
    const invalidations = (): unknown[] => {
      const replay = daemon.journal.resume({
        daemonEpoch: daemon.journal.epoch,
        sequence: 0,
      });
      if (replay.kind !== 'replay') throw new Error('The journal moved on.');
      return replay.entries
        .filter(({ event }) => event.name === 'core.config.invalidated')
        .map(({ event }) => event.payload);
    };
    expect(invalidations()).toEqual([
      { reason: 'recovered' },
      { reason: 'recovered', writesOpened: true },
    ]);
    const deadline = Date.now() + 2_000;
    while (port.pending() > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await port.idle();
    expect(port.pending()).toBe(0);
    expect(existsSync(outboxFile)).toBe(false);
    // The first held, held again ahead of the second save and of the
    // client-only one, then both sent once writes opened, each once.
    expect(calls.filter((call) => call !== 'get')).toEqual([
      'update',
      'update',
      'update',
      'update',
      'update',
    ]);
    await expect(
      daemon.document.preferences.repository.read('persisted'),
    ).resolves.toMatchObject({
      keepSystemAwakeWhileAgentsActive: true,
      fileAutoSave: false,
    });
    await expect(port.readLegacyClientLocal()).resolves.toMatchObject({
      kind: 'read',
    });
    await expect(port.readAuthority()).resolves.toMatchObject({
      authority: 'ok',
    });
    expect(port.isRecoveryLatched()).toBe(false);
    port.dispose();
  });

  it.each([
    ['held', writesClosed],
    ['open', (): null => null],
  ])(
    'still refuses every save over a restore it refused, saves %s',
    async (_saves, latch) => {
      const root = await damagedProfile('gone');
      const daemon = startDaemon(root, codec, latch());
      const { port } = openPort(daemon);
      await port.read('persisted');
      await expect(port.readLegacyClientLocal()).resolves.toMatchObject({
        kind: 'pending',
      });
      expect(port.holdsSaves()).toBe(false);
      await expect(save(port, { language: 'de' })).rejects.toMatchObject(
        recovery,
      );
      expect(port.pending()).toBe(0);
      await expect(port.readAuthority()).resolves.toMatchObject({
        authority: 'unreadable',
      });
    },
  );
});

describe('the preference outbox before the daemon is read (CAN-8593)', () => {
  const clientOnly = (
    port: PreferenceOutboxPort<Stored>,
  ): ReturnType<PreferenceOutboxPort<Stored>['update']> =>
    port.update(() => null, undefined, {
      route: 'caller',
      isClientOnly: () => true,
    });
  const envelope = (preferences: Record<string, unknown>): string =>
    JSON.stringify({ version: 1, preferences });

  it('proves preferences and seeds client-local values from the disk projection, as with no daemon', async () => {
    // A fresh profile: proven, nothing to seed.
    const fresh = openPort(startDaemon());
    fresh.connection.down = true;
    await fresh.port.read('persisted');
    expect(fresh.port.isRecoveryLatched()).toBe(false);
    await expect(fresh.port.readLegacyClientLocal()).resolves.toEqual({
      kind: 'missing',
    });

    // A readable primary: proven, its copy seeds for good.
    const root = freshRoot();
    writeFileSync(
      join(root, 'preferences.json'),
      envelope({ language: 'fr', theme: 'forest' }),
    );
    const primary = openPort(startDaemon(root));
    primary.connection.down = true;
    // No read yet: unproven.
    expect(primary.port.isRecoveryLatched()).toBe(true);
    await primary.port.read('persisted');
    expect(primary.port.isRecoveryLatched()).toBe(false);
    await expect(primary.port.readLegacyClientLocal()).resolves.toEqual({
      kind: 'read',
      values: { theme: 'forest' },
    });
    // Over a queue the outbox answers a client-only save itself: on a proven
    // read, unmarked. (With nothing queued the client answers first, on its
    // cold cache, CAN-7991.)
    await save(primary.port, { fileAutoSave: true });
    const answered = await clientOnly(primary.port);
    expect(answered.unread).toBeUndefined();
    expect(answered.next).toMatchObject({ language: 'fr', fileAutoSave: true });
  });

  it('serves a last-good copy unproven: seeds this session only, answers a client-only save unread, and queues a domain save', async () => {
    const root = freshRoot();
    writeFileSync(
      join(root, 'preferences.last-good.json'),
      envelope({ language: 'fr', theme: 'forest' }),
    );
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    const { port, connection } = openPort(startDaemon(root));
    connection.down = true;
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'fr',
    });
    expect(port.isRecoveryLatched()).toBe(true);
    await expect(port.readLegacyClientLocal()).resolves.toEqual({
      kind: 'pending',
      served: { theme: 'forest' },
    });
    // A domain save is queued, never refused; over it, a client-only save is
    // answered on the copy, marked `unread`.
    await expect(save(port, { fileAutoSave: true })).resolves.toMatchObject({
      next: { fileAutoSave: true },
    });
    expect(port.pending()).toBe(1);
    await expect(clientOnly(port)).resolves.toMatchObject({
      unread: true,
      next: { language: 'fr', fileAutoSave: true },
    });
    expect(port.pending()).toBe(1);
  });

  it("follows the client's verdict once a daemon read succeeds, whatever a later disk read finds", async () => {
    const root = freshRoot();
    writeFileSync(join(root, 'preferences.json'), envelope({ language: 'fr' }));
    // A daemon whose read holds a restore it may not write yet.
    const daemon = startDaemon(
      root,
      codec,
      createWriteLatch({
        message: "Preferences can't be saved yet.",
        reason: CONFIG_DOCUMENT_WRITES_HELD_REASON,
      }),
    );
    const { port, connection } = openPort(daemon);
    connection.down = true;
    await port.read('persisted');
    expect(port.isRecoveryLatched()).toBe(false);

    writeFileSync(
      join(root, 'preferences.last-good.json'),
      readFileSync(join(root, 'preferences.json')),
    );
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    connection.down = false;
    await port.read('persisted');
    expect(port.holdsSaves()).toBe(true);
    expect(port.isRecoveryLatched()).toBe(true);

    // The primary is readable again, but only the daemon proves it now.
    writeFileSync(join(root, 'preferences.json'), envelope({ language: 'fr' }));
    connection.down = true;
    await port.read('persisted');
    expect(port.isRecoveryLatched()).toBe(true);
    await expect(port.readLegacyClientLocal()).resolves.toMatchObject({
      kind: 'pending',
    });
  });

  it('reads the disk projection, never the warm cache, once the session is lost; a copy it cannot prove takes proof away until a new session', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    const { port, connection } = openPort(daemon);
    await save(port, { language: 'fr' });
    await port.read('persisted');
    expect(port.isRecoveryLatched()).toBe(false);
    const primary = readFileSync(join(root, 'preferences.json'));

    // Another client revokes a flow while this one has no session.
    connection.down = true;
    connection.sessionLost = true;
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'fr',
      usageData: { productAnalytics: false },
    });
    expect(port.isRecoveryLatched()).toBe(false);

    // A damaged primary read from disk proves nothing, whatever the daemon
    // proved before.
    writeFileSync(
      join(root, 'preferences.last-good.json'),
      envelope({ language: 'fr' }),
    );
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    await port.read('persisted');
    expect(port.isRecoveryLatched()).toBe(true);

    // A save on the next session reads the daemon's proven document, before
    // any read through the outbox.
    writeFileSync(join(root, 'preferences.json'), primary);
    connection.down = false;
    connection.sessionLost = false;
    await save(port, { language: 'de' });
    expect(port.pending()).toBe(0);
    expect(port.isRecoveryLatched()).toBe(false);
  });

  it('answers host authority: a queued opt-in is not acknowledged, a queued revocation is served, and a disk read after the session dies narrows what was acknowledged', async () => {
    const root = freshRoot();
    const daemon = startDaemon(root);
    let announced = 0;
    const harness = openPort(daemon, {
      onHostAuthorityChanged: () => {
        announced += 1;
      },
    });
    const { port, connection } = harness;
    // Nothing read yet: no authority.
    expect(port.hostAuthority()).toBeNull();
    await save(port, { usageData: { productAnalytics: false } });
    expect(announced).toBeGreaterThan(0);
    const usage = (value: Stored | undefined): unknown =>
      value === undefined ? undefined : value.usageData;
    expect(port.hostAuthority()).toMatchObject({ kind: 'confirmed' });
    expect(usage(port.hostAuthority()?.served)).toEqual({
      productAnalytics: false,
      errorReports: true,
    });

    // Kept while the daemon is away: served, never acknowledged.
    connection.down = true;
    announced = 0;
    await save(port, { usageData: { productAnalytics: true } });
    await save(port, { usageData: { errorReports: false } });
    expect(port.pending()).toBeGreaterThan(1);
    expect(announced).toBeGreaterThan(0);
    const held = port.hostAuthority();
    expect(held?.kind).toBe('confirmed');
    expect(usage(held?.served)).toEqual({
      productAnalytics: true,
      errorReports: false,
    });
    // The client's cache, still its live session's, is what was acknowledged.
    expect(held?.acknowledged.map(usage)).toEqual([
      { productAnalytics: false, errorReports: true },
    ]);

    // Drained: the daemon acknowledges both.
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    const drained = port.hostAuthority();
    expect(drained?.acknowledged.map(usage)).toEqual([
      { productAnalytics: true, errorReports: false },
    ]);

    // Another client revokes while this one has no session: the disk read
    // joins what was acknowledged, so the cached opt-in no longer stands alone.
    connection.down = true;
    connection.sessionLost = true;
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    announced = 0;
    await port.read('persisted');
    expect(announced).toBeGreaterThan(0);
    const narrowed = port.hostAuthority();
    expect(narrowed?.kind).toBe('confirmed');
    expect(narrowed?.acknowledged.map(usage)).toEqual([
      { productAnalytics: true, errorReports: false },
      { productAnalytics: false, errorReports: false },
    ]);

    // An unproven copy read from disk makes it unconfirmed.
    writeFileSync(
      join(root, 'preferences.last-good.json'),
      readFileSync(join(root, 'preferences.json')),
    );
    writeFileSync(join(root, 'preferences.json'), '{ damaged');
    await port.read('persisted');
    expect(port.hostAuthority()?.kind).toBe('unconfirmed');
  });

  it('hands a foreign commit over as confirming approval authority only while nothing is queued (T31)', async () => {
    // The seam only: the store's guard on it is proven over the real store in
    // preference-host-authority.golden.test.ts.
    const daemon = startDaemon();
    const seen: Array<boolean | undefined> = [];
    const harness = openPort(daemon, {
      applyForeignCommit: (commit) => {
        // As `applyForeignPreferenceCommit`: asked when the commit applies.
        seen.push(commit.confirmsAuthority?.());
        return Promise.resolve();
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    const revision = async (): Promise<string> =>
      (
        await daemon.handlers.queries['core.config.document.get'](
          {},
          context(DESKTOP),
        )
      ).revision;
    /** Another client commits `patch`; its event names both revisions. */
    const foreignCommit = async (
      patch: Record<string, unknown>,
    ): Promise<void> => {
      const previousRevision = await revision();
      await foreignWrite(daemon, patch);
      const committed = await revision();
      expect(committed).not.toBe(previousRevision);
      const before = seen.length;
      connection.emit({
        name: 'core.config.committed',
        payload: CoreConfigCommittedPayloadSchema.parse({
          revision: committed,
          commit: 'config:1',
          keys: Object.keys(patch),
          previousRevision,
        }),
      });
      await port.idle();
      for (let wait = 0; wait < 100 && seen.length === before; wait += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };

    // A save kept while the daemon is away.
    connection.down = true;
    await save(port, { language: 'de' }, INTERNAL);
    expect(port.pending()).toBe(1);

    // Another client commits another key: handed over, never confirming.
    connection.down = false;
    await foreignCommit({ fileAutoSave: true });
    expect(seen).toEqual([false]);

    // Drained: a later commit confirms.
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await foreignCommit({ fileAutoSave: false });
    expect(seen).toEqual([false, true]);
  });
});

describe('the preference outbox after a lost reply or a reconnect (CAN-8593)', () => {
  const usageOf = (value: Stored | undefined): unknown =>
    value === undefined ? undefined : value.usageData;
  /** An unknown outcome on the wire: the reply may follow a commit. */
  const replyLost = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'unavailable',
      message: 'The connection closed before the reply.',
      retry: { kind: 'never' },
    });

  it('never sends a queued opt-in whose reply was lost again, so another client’s later opt-out stands, across a restart (R9-F2)', async () => {
    const daemon = startDaemon();
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    const first = openPort(daemon);
    await first.port.read('persisted');
    first.connection.down = true;
    await save(first.port, { usageData: { productAnalytics: true } });
    expect(first.port.pending()).toBe(1);

    // The opt-in commits, and its reply is lost: nothing is left to send.
    first.connection.loseNextWrite = true;
    await first.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({
      usageData: { productAnalytics: true },
    });
    expect(first.port.pending()).toBe(0);

    // Another client opts out.
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    first.port.dispose();

    // The next run sends nothing over the opt-out.
    const next = openPort(daemon, { outboxRoot: first.outboxRoot });
    await next.reconnect();
    expect(next.port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      usageData: { productAnalytics: false },
    });
    expect(next.port.hostAuthority()?.acknowledged.map(usageOf)).toEqual([
      { productAnalytics: false, errorReports: true },
    ]);
  });
  it('sends a queued save whose reply was lost again whole, the latest write winning (R9-F2)', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await save(port, { language: 'fr', fileAutoSave: true });

    // The send fails before the daemon gets it, with an unknown outcome.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'en',
      fileAutoSave: false,
    });

    // Another client sets one of its keys; the resend writes over it.
    await foreignWrite(daemon, { language: 'de' });
    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'fr',
      fileAutoSave: true,
    });
  });
  it('sends a restricting direct save whose reply was lost again whole after the daemon restarted, holding its restrictions until then (R9-F2)', async () => {
    const before = startDaemon();
    await foreignWrite(before, {
      legalConsentAcceptedAt: '2026-01-01T00:00:00.000Z',
    });
    const harness = openPort(before);
    const { port, connection } = harness;
    await port.read('persisted');

    // A direct opt-out and consent withdrawal, with a language change, whose
    // send is lost before the daemon applies it.
    connection.downWith = replyLost();
    connection.down = true;
    await expect(
      save(port, {
        usageData: { productAnalytics: false },
        legalConsentAcceptedAt: '',
        language: 'fr',
      }),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(port.pending()).toBe(1);
    expect(port.hostAuthority()?.pending).toEqual({
      revokedFlows: ['productAnalytics'],
      consentWithdrawn: true,
      declinedAtOnboarding: false,
    });

    // The daemon restarts; once reached, the whole save goes again.
    const daemon = restartDaemon(connection);
    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      usageData: { productAnalytics: false, errorReports: true },
      legalConsentAcceptedAt: '',
      language: 'fr',
    });
    const authority = port.hostAuthority();
    expect(authority?.acknowledged.map(usageOf)).toEqual([
      { productAnalytics: false, errorReports: true },
    ]);
    expect(authority?.pending).toEqual({
      revokedFlows: [],
      consentWithdrawn: false,
      declinedAtOnboarding: false,
    });
  });
  it('keeps a restriction whose reply was lost in force until the daemon answers its resend', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');

    // A direct opt-out commits, and its reply is lost with the daemon.
    connection.loseNextWrite = true;
    connection.downAfterNextWrite = true;
    await expect(
      save(port, { usageData: { productAnalytics: false } }),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    await expect(stored(daemon)).resolves.toMatchObject({
      usageData: { productAnalytics: false },
    });
    const held = (): void => {
      expect(port.pending()).toBe(1);
      expect(port.hostAuthority()?.pending.revokedFlows).toEqual([
        'productAnalytics',
      ]);
    };
    held();

    // Reached, then lost before the resend goes: still held.
    await harness.reconnect(0);
    held();

    // Reached again: the resend is answered and the daemon's value takes over.
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    const authority = port.hostAuthority();
    expect(authority?.acknowledged.map(usageOf)).toEqual([
      { productAnalytics: false, errorReports: true },
    ]);
    expect(authority?.pending.revokedFlows).toEqual([]);
  });
  it('never sends a consent acceptance or a skill suggestions opt-in whose reply was lost again, and sends the rest of that save', async () => {
    const daemon = startDaemon();
    await foreignWrite(daemon, { skillSuggestionsEnabled: false });
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await save(port, {
      legalConsentAcceptedAt: '2026-01-01T00:00:00.000Z',
      skillSuggestionsEnabled: true,
      language: 'fr',
    });

    // The send fails before the daemon gets it, with an unknown outcome:
    // only the language is left to send.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    await expect(port.read('persisted')).resolves.toMatchObject({
      skillSuggestionsEnabled: false,
      language: 'fr',
    });

    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    const after = await stored(daemon);
    expect(after).toMatchObject({
      skillSuggestionsEnabled: false,
      language: 'fr',
    });
    expect(after).not.toHaveProperty('legalConsentAcceptedAt');
  });
  it('never sends the suggestions master on again after a lost reply, across a restart, and sends the rest of the record and a master turned off', async () => {
    const STAMP = '2026-01-01T00:00:00.000Z';
    const daemon = startDaemon();
    await foreignOwnerWrite(daemon, {
      suggestions: { enabled: true, dismissed: {} },
    });
    const first = openPort(daemon);
    await first.port.read('persisted');
    first.connection.down = true;
    // The suggestions command dismisses a kind: the whole record, master on.
    await save(
      first.port,
      {
        suggestions: {
          enabled: true,
          dismissed: { 'skill-suggestion': STAMP },
        },
      },
      INTERNAL,
    );

    // The send fails before the daemon gets it, with an unknown outcome.
    first.connection.downWith = replyLost();
    await first.reconnect(0);
    expect(first.port.pending()).toBe(1);

    // Another client turns the master off; the next run sends the dismissal
    // over it and leaves the master off.
    await foreignOwnerWrite(daemon, {
      suggestions: { enabled: false, dismissed: {} },
    });
    first.port.dispose();
    const next = openPort(daemon, { outboxRoot: first.outboxRoot });
    await next.reconnect();
    expect(next.port.pending()).toBe(0);
    expect((await stored(daemon)).suggestions).toEqual({
      enabled: false,
      dismissed: { 'skill-suggestion': STAMP },
    });

    // A master turned off whose reply was lost goes again whole, over another
    // client turning it on.
    next.connection.down = true;
    const off = {
      enabled: false,
      dismissed: { 'skill-suggestion': STAMP, 'skill-share': STAMP },
    };
    await save(next.port, { suggestions: off }, INTERNAL);
    next.connection.downWith = replyLost();
    await next.reconnect(0);
    expect(next.port.pending()).toBe(1);
    await foreignOwnerWrite(daemon, {
      suggestions: { enabled: true, dismissed: {} },
    });
    next.connection.downWith = null;
    await next.reconnect();
    expect(next.port.pending()).toBe(0);
    expect((await stored(daemon)).suggestions).toEqual(off);
  });
  it('never sends an older controller’s suggestions master turned on again after a lost reply, and sends one turned off', async () => {
    // The daemon's own rules turn the one-key intent into the master.
    const daemon = startProductionDaemon();
    const master = async (): Promise<unknown> => {
      const { suggestions } = await stored(daemon);
      return isObject(suggestions) ? suggestions.enabled : undefined;
    };
    const setMaster = (enabled: boolean): Promise<void> =>
      foreignOwnerWrite(daemon, { suggestions: { enabled, dismissed: {} } });
    await setMaster(false);
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await save(port, { repeatTaskAutomationSuggestionsEnabled: true });

    // The send fails before the daemon gets it, with an unknown outcome:
    // nothing is left to send. Another client keeps the master off.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(0);
    await setMaster(false);
    connection.downWith = null;
    await harness.reconnect();
    await expect(master()).resolves.toBe(false);

    // Turned off, it goes again over another client turning it on.
    connection.down = true;
    await save(port, { repeatTaskAutomationSuggestionsEnabled: false });
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    await setMaster(true);
    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(master()).resolves.toBe(false);
  });
  it('never turns transcript sharing or catalog sync on again after a lost reply, over another client’s later opt-out, and sends the rest of that save', async () => {
    const off = {
      transcripts: 'off',
      plans: 'off',
      metadata: 'off',
      summaries: 'off',
    };
    const daemon = startDaemon();
    await foreignWrite(daemon, {
      telemetrySharing: { ...off, plans: 'private' },
      personalWorkspaceCatalogSync: 'off',
    });
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    // Transcripts and the catalog on, plans off, in one save.
    await save(port, {
      telemetrySharing: { ...off, transcripts: 'organization' },
      personalWorkspaceCatalogSync: 'private',
      language: 'fr',
    });

    // The save commits, and its reply is lost.
    connection.loseNextWrite = true;
    await harness.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({
      telemetrySharing: { transcripts: 'organization', plans: 'off' },
      personalWorkspaceCatalogSync: 'private',
    });
    expect(port.pending()).toBe(1);

    // Another client opts out of both and turns plans back on; the resend
    // keeps both opt-outs and turns plans off again, the latest write winning.
    await foreignWrite(daemon, {
      telemetrySharing: { ...off, plans: 'private' },
      personalWorkspaceCatalogSync: 'off',
      language: 'de',
    });
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      telemetrySharing: off,
      personalWorkspaceCatalogSync: 'off',
      language: 'fr',
    });
  });
  it('narrows a sharing audience whose reply was lost where the daemon still shares wider, never over a newer opt-out (R7-F1)', async () => {
    const off = {
      transcripts: 'off',
      plans: 'off',
      metadata: 'off',
      summaries: 'off',
    };
    const daemon = startDaemon();
    await foreignWrite(daemon, {
      telemetrySharing: {
        ...off,
        transcripts: 'organization',
        plans: 'organization',
      },
    });
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    // Organization to Just me for both, in one save.
    await save(port, {
      telemetrySharing: { ...off, transcripts: 'private', plans: 'private' },
    });

    // The send fails before the daemon gets it, with an unknown outcome.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    await expect(port.read('persisted')).resolves.toMatchObject({
      telemetrySharing: { transcripts: 'private', plans: 'private' },
    });

    // Another client turns plans off: the resend narrows transcripts and
    // leaves plans off.
    await foreignWrite(daemon, {
      telemetrySharing: { ...off, transcripts: 'organization' },
    });
    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      telemetrySharing: { ...off, transcripts: 'private' },
    });
  });
  it('tells open views to re-read when a lost reply drops a queued opt-in, applying nothing (R7-F2)', async () => {
    const daemon = startDaemon();
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    const served = jest.fn();
    const afterSave = jest.fn();
    const onCommitted = jest.fn();
    const harness = openPort(daemon, {
      onServedChanged: served,
      hooks: { afterSave, onCommitted },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await save(port, { usageData: { productAnalytics: true }, language: 'fr' });
    afterSave.mockClear();
    onCommitted.mockClear();

    // The send fails before the daemon gets it, with an unknown outcome:
    // reads serve the opt-in dropped, and views hear of it.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    expect(served).toHaveBeenCalledTimes(1);
    expect(afterSave).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    await expect(port.read('persisted')).resolves.toMatchObject({
      usageData: { productAnalytics: false },
      language: 'fr',
    });

    // Lost again with no opt-in left to drop: nothing more to hear.
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);
    expect(served).toHaveBeenCalledTimes(1);
  });

  it('sends a save whose reply was lost again whole once the owner session it needs returns, dropping none of its keys (R3-F1)', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    // Curated seeding: two keys and the selections, owner-only.
    await save(
      port,
      {
        fileAutoSave: true,
        language: 'fr',
        globalPluginSelections: { z: true },
      },
      INTERNAL,
    );

    // The send fails before the daemon gets it, with an unknown outcome.
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);

    // The same daemon and session, but no owner session: refused, nothing sent.
    connection.downWith = null;
    connection.ownerDown = true;
    connection.calls.length = 0;
    await harness.reconnect();
    expect(connection.calls).toContain('ownerUpdate');
    expect(port.pending()).toBe(1);
    await expect(stored(daemon)).resolves.toMatchObject({
      fileAutoSave: false,
      language: 'en',
    });

    // The owner session returns: the whole save goes.
    connection.ownerDown = false;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      fileAutoSave: true,
      language: 'fr',
      globalPluginSelections: { z: true },
    });
  });
  it('sends a consent withdrawal alone when the daemon refuses the rest of its save, queued or after a lost reply', async () => {
    const accepted = '2026-01-01T00:00:00.000Z';
    const daemon = startDaemon();
    await foreignWrite(daemon, { legalConsentAcceptedAt: accepted });
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    const withdrawal = { legalConsentAcceptedAt: '', language: 'refused' };
    connection.refuse = (patch): boolean => patch.language === 'refused';

    // Queued: the daemon refuses it, and the withdrawal goes on its own.
    connection.down = true;
    await save(port, withdrawal);
    expect(port.hostAuthority()?.pending.consentWithdrawn).toBe(true);
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      legalConsentAcceptedAt: '',
      language: 'en',
    });

    // After a lost reply: its resend is refused, and the withdrawal goes on
    // its own.
    await foreignWrite(daemon, { legalConsentAcceptedAt: accepted });
    connection.emit({ name: 'resync' });
    const consentOf = (): unknown =>
      Reflect.get(
        port.hostAuthority()?.acknowledged[0] ?? {},
        'legalConsentAcceptedAt',
      );
    for (let wait = 0; wait < 200 && consentOf() !== accepted; wait += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(consentOf()).toBe(accepted);
    connection.downWith = replyLost();
    connection.down = true;
    await expect(save(port, withdrawal)).rejects.toBeInstanceOf(
      CanopyOutcomeUnknownError,
    );
    expect(port.hostAuthority()?.pending.consentWithdrawn).toBe(true);
    connection.downWith = null;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      legalConsentAcceptedAt: '',
      language: 'en',
    });
    expect(port.hostAuthority()?.pending.consentWithdrawn).toBe(false);
  });

  it('drops a disk read a reconnect overtook, so it never replaces the newer daemon snapshot (R9-F3)', async () => {
    const daemon = startProductionDaemon();
    /** Each disk read is held open until the case releases it. */
    const holds: Array<{ entered: Promise<void>; release: () => void }> = [];
    const gates: Array<{ enter: () => void; held: Promise<void> }> = [];
    const hold = (): void => {
      let enter: () => void = () => undefined;
      let release: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.push({ entered, release });
      gates.push({ enter, held });
    };
    const harness = openPort(daemon, {
      readProjection: async (read) => {
        const projection = await read();
        const gate = gates.shift();
        if (gate === undefined) return projection;
        gate.enter();
        await gate.held;
        return projection;
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    const acknowledged = (): unknown =>
      port.hostAuthority()?.acknowledged[0]?.prInstructions;
    /** Another client saves the PR instructions, and the daemon is reached again. */
    const reachedWith = async (prInstructions: string): Promise<void> => {
      await foreignWrite(daemon, { prInstructions });
      connection.down = false;
      connection.sessionLost = false;
      connection.emit({ name: 'resync' });
      for (
        let wait = 0;
        wait < 200 && acknowledged() !== prInstructions;
        wait += 1
      )
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(acknowledged()).toBe(prInstructions);
    };
    const lose = (): void => {
      connection.down = true;
      connection.sessionLost = true;
    };

    // The session is lost: a read goes to disk, which is held open.
    lose();
    hold();
    hold();
    const read = port.read('persisted');
    await holds[0].entered;
    await reachedWith('fresh');

    // Lost again before the disk copy lands: the retry's daemon read fails
    // and its disk read is held open too, while the daemon answers again.
    lose();
    holds[0].release();
    await holds[1].entered;
    await reachedWith('fresher');

    // Both older disk copies land last: the read answers the daemon's.
    holds[1].release();
    await expect(read).resolves.toMatchObject({ prInstructions: 'fresher' });
    const authority = port.hostAuthority();
    expect(authority?.served.prInstructions).toBe('fresher');
    expect(
      authority?.acknowledged.map((value) => value.prInstructions),
    ).toEqual(['fresher']);
    expect(port.isRecoveryLatched()).toBe(false);

    // Overtaken twice with the daemon lost again: unavailable, never a disk
    // copy older than what the daemon answered.
    lose();
    hold();
    hold();
    const unanswered = port.read('persisted');
    await holds[2].entered;
    await reachedWith('freshest');
    lose();
    holds[2].release();
    await holds[3].entered;
    await reachedWith('latest');
    lose();
    holds[3].release();
    const refused: unknown = await unanswered.then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).not.toBeNull();
    expect(toCanopyClientError(refused).payload.kind).toBe('unavailable');
    expect(acknowledged()).toBe('latest');
  });

  it('never lets an older disk read that lands last replace a newer one (R3-F4)', async () => {
    const daemon = startDaemon();
    const gates: Array<{ enter: () => void; held: Promise<void> }> = [];
    const hold = (): { entered: Promise<void>; release: () => void } => {
      let enter: () => void = () => undefined;
      let release: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.push({ enter, held });
      return { entered, release };
    };
    const harness = openPort(daemon, {
      readProjection: async (read) => {
        const projection = await read();
        const gate = gates.shift();
        if (gate === undefined) return projection;
        gate.enter();
        await gate.held;
        return projection;
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    connection.sessionLost = true;

    // The first disk read finds the opt-in and is held open.
    const older = hold();
    const first = port.read('persisted');
    await older.entered;

    // The user opts out through another client; a later disk read finds it.
    await foreignWrite(daemon, { usageData: { productAnalytics: false } });
    const newer = hold();
    const second = port.read('persisted');
    await newer.entered;
    newer.release();
    await second;
    const onDisk = (): unknown =>
      usageOf(port.hostAuthority()?.acknowledged[1]);
    expect(onDisk()).toEqual({ productAnalytics: false, errorReports: true });

    // The older read lands last: the opt-out stands, and its caller gets it.
    older.release();
    await expect(first).resolves.toMatchObject({
      usageData: { productAnalytics: false },
    });
    expect(onDisk()).toEqual({ productAnalytics: false, errorReports: true });
  });
  it('keeps merging another client’s sub-key into an internal save whose reply was lost, on every later send', async () => {
    // Each client changes its own field of the record.
    const collection = 'collection-a';
    const skill = { sourceId: 'source-b', skillName: 'skill-b' };
    const plugin = { marketplaceId: 'market-c', pluginName: 'plugin-c' };
    const daemon = startProductionDaemon();
    await foreignWrite(daemon, {
      globalPluginSelections: {
        collectionIds: [collection],
        skillRefs: [],
        pluginRefs: [],
      },
    });
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await port.update(
      (latest) => ({
        globalPluginSelections: { ...selectionsOf(latest), skillRefs: [skill] },
      }),
      undefined,
      INTERNAL,
    );

    // Another client adds a selection, seen before the send: the send merges
    // it in, and fails before the daemon gets it, with an unknown outcome.
    const seesPlugin = (): boolean => {
      const value = port.hostAuthority()?.acknowledged[0];
      const refs = value === undefined ? [] : selectionsOf(value).pluginRefs;
      return (
        Array.isArray(refs) &&
        refs.some(
          (ref) => isObject(ref) && ref.pluginName === plugin.pluginName,
        )
      );
    };
    connection.down = false;
    const stop = followJournal(daemon, connection);
    await foreignWrite(daemon, {
      globalPluginSelections: {
        collectionIds: [collection],
        skillRefs: [],
        pluginRefs: [plugin],
      },
    });
    stop();
    for (let wait = 0; wait < 200 && !seesPlugin(); wait += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seesPlugin()).toBe(true);
    connection.downWith = replyLost();
    await harness.reconnect(0);
    expect(port.pending()).toBe(1);

    // Another key changes, unseen, so the retry conflicts and is queued
    // again; the daemon is lost before it goes.
    await foreignWrite(daemon, { prInstructions: 'Another client.' });
    connection.downWith = null;
    await harness.reconnect(1);
    expect(port.pending()).toBe(1);

    // Its next send keeps the other client's selection.
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      globalPluginSelections: {
        collectionIds: [collection],
        skillRefs: [skill],
        pluginRefs: [plugin],
      },
      prInstructions: 'Another client.',
    });
  });

  it('sends a restricting save whose reply was lost again whole, which changes nothing once it was applied', async () => {
    const daemon = startDaemon();
    const harness = openPort(daemon);
    const { port, connection } = harness;
    await port.read('persisted');
    const own: string[] = [];
    const stop = followJournal(daemon, connection);
    const subscribed = daemon.events.journal.subscribe(null, ({ event }) => {
      if (event.name !== 'core.config.committed') return;
      const { publishedBy, revision } = CoreConfigCommittedPayloadSchema.parse(
        event.payload,
      );
      if (publishedBy === DESKTOP) own.push(revision);
    });
    if (subscribed.kind !== 'subscribed') throw new Error('No stream.');
    try {
      // A direct opt-out with a language change commits, and its reply is
      // lost with the daemon.
      connection.loseNextWrite = true;
      connection.downAfterNextWrite = true;
      await expect(
        save(port, { usageData: { productAnalytics: false }, language: 'fr' }),
      ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(own).toHaveLength(1);

      // The resend writes the same values: no second commit.
      await harness.reconnect();
      expect(port.pending()).toBe(0);
      expect(own).toHaveLength(1);
      await expect(stored(daemon)).resolves.toMatchObject({
        usageData: { productAnalytics: false },
        language: 'fr',
      });
    } finally {
      subscribed.unsubscribe();
      stop();
    }
  });

  it('holds a revocation for the host from its send, through a read that falls back to disk, until it is queued', async () => {
    const daemon = startDaemon();
    let gate: { entered: () => void; held: Promise<void> } | null = null;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      gate = {
        entered: resolve,
        held: new Promise<void>((done) => {
          release = done;
        }),
      };
    });
    let dropOnSend = false;
    const harness = openPort(daemon, {
      // The session ends as the save goes: the send can't reach the daemon,
      // and the read before it is queued goes to disk.
      hooks: {
        beforeSave: () => {
          if (dropOnSend) {
            dropOnSend = false;
            connection.down = true;
            connection.sessionLost = true;
          }
          return Promise.resolve();
        },
      },
      readProjection: async (read) => {
        const projection = await read();
        const held = gate;
        gate = null;
        if (held === null) return projection;
        held.entered();
        await held.held;
        return projection;
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    dropOnSend = true;
    const saved = save(port, { usageData: { productAnalytics: false } });
    await entered;
    expect(port.hostAuthority()?.pending.revokedFlows).toEqual([
      'productAnalytics',
    ]);
    release();
    await saved;
    // Queued: its revocation and the save.
    expect(port.pending()).toBe(2);
    expect(port.hostAuthority()?.pending.revokedFlows).toEqual([
      'productAnalytics',
    ]);
  });

  it('holds a lost reply’s revocation for the host while the outbox file is written, through another client’s change', async () => {
    const daemon = startDaemon();
    let hold: { entered: () => void; held: Promise<void> } | null = null;
    const harness = openPort(daemon, {
      writeOutbox: async (write) => {
        const held = hold;
        hold = null;
        if (held !== null) {
          held.entered();
          await held.held;
        }
        return write();
      },
    });
    const { port, connection } = harness;
    await port.read('persisted');
    const stop = followJournal(daemon, connection);
    try {
      let release: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => {
        hold = {
          entered: resolve,
          held: new Promise<void>((done) => {
            release = done;
          }),
        };
      });
      // A direct opt-out lost before the daemon applies it.
      connection.downWith = replyLost();
      connection.down = true;
      const saved = save(port, { usageData: { productAnalytics: false } });
      await entered;
      connection.downWith = null;
      connection.down = false;

      // Another client turns the other flow off while the file is written.
      await foreignWrite(daemon, { usageData: { errorReports: false } });
      const seesOptOut = (): boolean => {
        const usage = usageOf(port.hostAuthority()?.acknowledged[0]);
        return isObject(usage) && usage.errorReports === false;
      };
      for (let wait = 0; wait < 200 && !seesOptOut(); wait += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      const authority = port.hostAuthority();
      expect(authority?.acknowledged.map(usageOf)).toEqual([
        { productAnalytics: true, errorReports: false },
      ]);
      expect(authority?.pending.revokedFlows).toEqual(['productAnalytics']);

      release();
      await expect(saved).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(port.hostAuthority()?.pending.revokedFlows).toEqual([
        'productAnalytics',
      ]);
    } finally {
      stop();
    }
  });

  it('keeps a revocation for the host when the save that queued it fails to write', async () => {
    const daemon = startDaemon();
    let fail = false;
    const harness = openPort(daemon, {
      writeOutbox: (write) =>
        fail ? Promise.reject(new Error('The disk is full.')) : write(),
    });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    fail = true;
    await expect(
      save(port, { usageData: { productAnalytics: false }, language: 'fr' }),
    ).rejects.toThrow('The disk is full.');
    // The save failed, but its opt-out holds; the rest of it is gone.
    expect(port.hostAuthority()?.pending.revokedFlows).toEqual([
      'productAnalytics',
    ]);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'en',
    });

    // The next write carries it to the daemon.
    fail = false;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      usageData: { productAnalytics: false },
      language: 'en',
    });
  });

  it('never sends a queued save again once the daemon applied it, though the outbox file could not record that', async () => {
    const daemon = startDaemon();
    let fail = false;
    const harness = openPort(daemon, {
      writeOutbox: (write) =>
        fail ? Promise.reject(new Error('The disk is full.')) : write(),
    });
    const { port, connection } = harness;
    await port.read('persisted');
    connection.down = true;
    await save(port, { language: 'fr' });
    fail = true;
    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({ language: 'fr' });

    // Another client's newer change stands through the next reach.
    await foreignWrite(daemon, { language: 'de' });
    fail = false;
    await harness.reconnect();
    await expect(stored(daemon)).resolves.toMatchObject({ language: 'de' });
  });
});

describe('the preference outbox in the app (CAN-8235)', () => {
  it('refuses a second outbox on one file until the first is disposed (T37)', () => {
    const daemon = startDaemon();
    const first = openPort(daemon);
    expect(() => openPort(daemon, { outboxRoot: first.outboxRoot })).toThrow(
      PreferenceOutboxInUseError,
    );
    // The same file, spelled another way.
    expect(() =>
      openPort(daemon, { outboxRoot: join(first.outboxRoot, '.', 'x', '..') }),
    ).toThrow(PreferenceOutboxInUseError);
    // Another file is its own.
    openPort(daemon).port.dispose();
    first.port.dispose();
    openPort(daemon, { outboxRoot: first.outboxRoot }).port.dispose();
  });

  it('latches health on no read before the first attach attempt, and holds an older daemon’s refusal from disk without a latch', async () => {
    const health = createElectronDaemonHealth({
      warn: jest.fn(),
      info: jest.fn(),
    });
    const daemon = startDaemon();
    await foreignWrite(daemon, { language: 'fr' });
    const harness = openPort(daemon, { warn: warnThroughDaemonHealth(health) });
    const { port, connection } = harness;
    connection.down = true;

    // Preferences are read before the daemon attaches: served from disk and
    // held, with nothing shown or latched.
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'fr',
    });
    await save(port, { fileAutoSave: true });
    expect(harness.warn).toHaveBeenCalled();
    expect(health.isLatched()).toBe(false);
    expect(health.getStatus().state).toBe('ok');

    // After the first attach attempt, an older build refusing the document
    // still reached a daemon: held, read back from disk, never latched.
    health.setConsumerEnabled('preferences', true);
    connection.downWith = new CanopyClientError({
      kind: 'unavailable',
      code: DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
      message: 'Another build.',
      retry: { kind: 'same_request' },
    });
    await save(port, { language: 'de' });
    expect(port.pending()).toBe(2);
    await expect(port.read('persisted')).resolves.toMatchObject({
      language: 'de',
      fileAutoSave: true,
    });
    expect(health.isLatched()).toBe(false);
    expect(health.getStatus().state).toBe('ok');

    // A daemon that can't be reached does latch, once the consumer is on.
    connection.downWith = null;
    await port.read('persisted');
    expect(health.isLatched()).toBe(true);
    expect(health.getStatus()).toMatchObject({
      state: 'unavailable',
      reason: 'host_unavailable',
    });

    await harness.reconnect();
    expect(port.pending()).toBe(0);
    await expect(stored(daemon)).resolves.toMatchObject({
      language: 'de',
      fileAutoSave: true,
    });
  });
});

describe('the preference outbox over the stored record (CAN-8045)', () => {
  const recordOf = (value: object): Record<string, unknown> => ({ ...value });
  /** The desktop codec over the daemon module's opaque records. */
  const desktopRecords: PreferencesCodec<Record<string, unknown>> = {
    defaults: recordOf(DESKTOP_PREFERENCES_CODEC.defaults),
    normalize: (payload, view) =>
      recordOf(DESKTOP_PREFERENCES_CODEC.normalize(payload, view)),
    project: (value) =>
      recordOf(DESKTOP_PREFERENCES_CODEC.normalize(value, 'runtime')),
    inspect: (payload) => DESKTOP_PREFERENCES_CODEC.inspect(payload),
    merge: (existing, patch, mergeContext) => {
      // The patch's own keys, typed by the persisted view (which keeps them).
      const typed: Partial<DomainPreferencesData> = {
        ...DESKTOP_PREFERENCES_CODEC.normalize(
          { ...existing, ...patch },
          'persisted',
        ),
      };
      for (const key of Object.keys(typed))
        if (!(key in patch)) Reflect.deleteProperty(typed, key);
      return recordOf(
        DESKTOP_PREFERENCES_CODEC.merge(
          DESKTOP_PREFERENCES_CODEC.normalize(existing, 'persisted'),
          typed,
          mergeContext,
        ),
      );
    },
  };
  const QWEN = {
    id: 'ollama-qwen3-coder',
    rawModelId: 'qwen3-coder',
    label: 'qwen3-coder',
    show: { capabilities: ['completion', 'tools'] },
  };
  const OPUS = { model: 'opus[1m]', thinkingLevel: 'high' };
  const OLLAMA = { model: 'ollama-qwen3-coder', thinkingLevel: 'high' };
  // One default for new chats on every surface (Settings › Models,
  // 2026-11-23): the default is stored and saved through the worktree keys,
  // and the chat keys are its projection.
  const SAVED = {
    defaultWorktreeProvider: 'ollama',
    defaultWorktreeModelByProvider: {
      claude: { model: 'sonnet', thinkingLevel: 'high' },
      codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
      ollama: OLLAMA,
      aiCredits: null,
    },
  };
  beforeEach(() => {
    initClaudeModels([
      { id: 'opus[1m]', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
    ]);
    initCodexModels([{ id: 'gpt-6.1-sol', label: 'Codex default' }]);
    initOllamaModels([QWEN]);
    installPreferencesNormalizationEnvironment(
      createCatalogPreferencesModelFacts({
        status: (model) =>
          resolveKnownModel(model) ? 'available' : 'unavailable',
        ollamaEnabled: () => true,
        shortcutPlatform: () => 'darwin',
      }),
    );
  });
  afterEach(() => initOllamaModels([QWEN]));
  const byProviderOf = (value: Stored): Record<string, unknown> =>
    isObject(value.defaultWorktreeModelByProvider)
      ? value.defaultWorktreeModelByProvider
      : {};

  /** Persisted reads keep the queued save over the stored Ollama default; runtime reads project it. */
  async function expectViews(
    port: PreferenceOutboxPort<Stored>,
  ): Promise<void> {
    const persisted = await port.read('persisted');
    expect(byProviderOf(persisted)).toMatchObject({
      claude: OPUS,
      ollama: OLLAMA,
    });
    expect(persisted.defaultChatModelByProvider).toEqual(
      byProviderOf(persisted),
    );
    const runtime = await port.read('runtime');
    expect(runtime.defaultWorktreeProvider).toBe('claude');
    expect(runtime.defaultChatProvider).toBe('claude');
    expect(byProviderOf(runtime)).toMatchObject({ claude: OPUS, ollama: null });
    expect(runtime.defaultChatModelByProvider).toEqual(byProviderOf(runtime));
    const authority = await port.readAuthority();
    expect(authority.authority).toBe('ok');
    expect(authority.preferences).toEqual(runtime);
  }

  it('queues a {...byProvider, claude} save over the stored record and projects runtime reads with the live catalog', async () => {
    const root = freshRoot();
    writeFileSync(
      join(root, 'preferences.json'),
      JSON.stringify({ version: 1, preferences: SAVED }),
    );
    const daemon = startDaemon(root, desktopRecords);
    const harness = openPort(daemon);
    const { port, connection } = harness;
    // Discovery is asynchronous, so a save can land before it.
    initOllamaModels([]);
    const settings = await port.read('persisted');
    connection.down = true;

    // As ChatTab saves one provider's default over Settings' persisted read.
    await save(port, {
      defaultWorktreeModelByProvider: {
        ...byProviderOf(settings),
        claude: OPUS,
      },
    });
    expect(port.pending()).toBe(1);
    // Over the client's cached record, then over the disk projection.
    await expectViews(port);
    // A cold start on the queued file: a copy, as one file has one port (T37).
    const coldRoot = freshRoot();
    copyFileSync(
      outboxPath(harness),
      join(coldRoot, PREFERENCE_OUTBOX_FILE_NAME),
    );
    const cold = openPort(daemon, { outboxRoot: coldRoot });
    cold.connection.down = true;
    await expectViews(cold.port);
    cold.port.dispose();

    await harness.reconnect();
    expect(port.pending()).toBe(0);
    const file: unknown = JSON.parse(
      readFileSync(join(root, 'preferences.json'), 'utf8'),
    );
    expect(file).toMatchObject({
      preferences: {
        defaultWorktreeProvider: 'ollama',
        defaultWorktreeModelByProvider: { claude: OPUS, ollama: OLLAMA },
        defaultChatProvider: 'ollama',
        defaultChatModelByProvider: { claude: OPUS, ollama: OLLAMA },
      },
    });
    initOllamaModels([QWEN]);
    const discovered = await port.read('runtime');
    expect(discovered.defaultWorktreeProvider).toBe('ollama');
    expect(discovered.defaultChatProvider).toBe('ollama');
    expect(byProviderOf(discovered).ollama).toEqual(OLLAMA);
    expect(discovered.defaultChatModelByProvider).toEqual(
      byProviderOf(discovered),
    );
    port.dispose();
  });
});
