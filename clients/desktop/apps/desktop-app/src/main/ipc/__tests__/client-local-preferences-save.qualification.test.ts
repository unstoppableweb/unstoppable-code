// preferences:save over the real store (CAN-4472, r2 seam C1–C3): a purely
// client-local save still runs the save's effects, and a latched domain still
// refuses it before any effect. CAN-7991: with the daemon port selected and
// nothing read yet, a client-local save needs no daemon and applies no
// domain defaults, even when a read lands while it saves. CAN-8422: under the
// daemon-owned port, workflow enablement recovery is judged in the daemon's
// commit, so a concurrent Disable always sticks. Conditional namespace writes
// also retain their revision guard across disconnect and reconnect.
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type {
  CoreConfigNamespaceReadHost,
  readConfigNamespaceDocument,
} from '@canopy/core-runtime/node/preferences/config-namespaces';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  DaemonPreferencesSendInDoubtError,
  type PreferencesDocumentRoute,
} from '../../canopy-runtime/preferences-daemon-client';
import type * as FsPromises from 'node:fs/promises';
import type * as DomainPortModule from '../../lib/preferences-domain-port';
import type { DomainPreferencesPort } from '../../lib/preferences-domain-port';
import type * as CompiledOwnership from '@canopy/core-runtime/storage/storage-ownership.generated';
import type * as CursorConnectionModule from '../../cursor/connection';
import type * as DaemonCursorRouteModule from '../../cursor/daemon-cursor-route';
import type * as CursorIpcModule from '../cursor-connection';
import type * as CursorRuntimeStatusModule from '../../cursor/runtime-status';
import type * as CursorRuntimeAvailabilityModule from '../../cursor/runtime-availability';
import type * as ProviderSetupStatusModule from '../../remote-projection/provider-setup-status';
import type { CursorConnectionStatus } from '@canopy/desktop-shared/types';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { CanopyControlConnectionIdentity } from '@canopy/core-runtime/node/daemon/control-plane';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { ModelGatewayDeviceUseClient } from '../../canopy-runtime/electron-daemon-model-gateway-device-use-access';

// The in-process preferences store under legacy rows, as a build before the
// flip has them; the compiled rows make the daemon the writer (CAN-8422).
jest.mock('@canopy/core-runtime/storage/storage-ownership.generated', () => {
  const actual = jest.requireActual<typeof CompiledOwnership>(
    '@canopy/core-runtime/storage/storage-ownership.generated',
  );
  return {
    ...actual,
    STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
      row.id === 'preferences'
        ? {
            ...row,
            transitionOwner: 'legacy' as const,
            currentWriters: ['electron_main' as const],
          }
        : row,
    ),
  };
});

// The window a sender belongs to; only the Cursor IPC test sets one.
let mockOwnerWindow: object | null = null;
jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: (): string => '/tmp', on: jest.fn() },
  BrowserWindow: {
    getAllWindows: (): [] => [],
    fromWebContents: (): object | null => mockOwnerWindow,
  },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
  nativeTheme: { themeSource: 'system' },
  shell: { openPath: jest.fn() },
}));

jest.mock('../../lib/native-crash-policy', () => ({
  nativeCrashAnnotation: {
    suspendForOptOut: jest.fn(),
    resumeAfterOptIn: jest.fn(),
  },
}));

let mockPreferencesFilePath = '';
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<typeof PathsModule>('../../lib/paths'),
  getPreferencesFilePath: (): string => mockPreferencesFilePath,
  getClientPreferencesFilePath: (): string =>
    path.join(path.dirname(mockPreferencesFilePath), 'client-preferences.json'),
}));

const mockSetEnabled = jest.fn();
jest.mock('../../power/wake-lock-service', () => ({
  getWakeLockService: (): { setEnabled: (enabled: boolean) => void } => ({
    setEnabled: mockSetEnabled,
  }),
}));

const mockBroadcast = jest.fn();
jest.mock('../../lib/preferences-broadcast', () => ({
  broadcastPreferencesSynced: (...args: unknown[]): void => {
    mockBroadcast(...args);
  },
  broadcastPreferencesChanged: jest.fn(),
}));

// The store's port, as the flip selects it: in process unless a test sets one.
// `beforeUpdate` runs between a save's own pre-checks and the port's commit.
const mockSelected: {
  port: DomainPreferencesPort | null;
  beforeUpdate: (() => Promise<void>) | null;
} = { port: null, beforeUpdate: null };
jest.mock('../../lib/preferences-domain-port', () => {
  const actual = jest.requireActual<typeof DomainPortModule>(
    '../../lib/preferences-domain-port',
  );
  return {
    ...actual,
    selectDomainPreferences: (
      ...args: Parameters<typeof actual.selectDomainPreferences>
    ): DomainPreferencesPort => {
      const inProcess = actual.selectDomainPreferences(...args);
      const port = (): DomainPreferencesPort => mockSelected.port ?? inProcess;
      return {
        readStoredPayload: () => port().readStoredPayload(),
        read: (view) => port().read(view),
        readAuthority: (options) => port().readAuthority(options),
        hasPersistedState: () => port().hasPersistedState(),
        update: (updater, onCommitted, options) => {
          const before = mockSelected.beforeUpdate;
          if (before === null)
            return port().update(updater, onCommitted, options);
          mockSelected.beforeUpdate = null;
          return before().then(() =>
            port().update(updater, onCommitted, options),
          );
        },
        stampGeneration: (isStopped) => port().stampGeneration(isStopped),
        runSerialized: (operation) => port().runSerialized(operation),
        flush: () => port().flush(),
        idle: () => port().idle(),
        isRecoveryLatched: () => port().isRecoveryLatched(),
        peekLoadError: () => port().peekLoadError(),
        acknowledgeLoadError: () => port().acknowledgeLoadError(),
        migrationTimestamp: () => port().migrationTimestamp(),
        resetForTests: () => port().resetForTests(),
        readLegacyClientLocal: () => port().readLegacyClientLocal(),
        readStoredProductAnalyticsChoice: () =>
          port().readStoredProductAnalyticsChoice(),
        hasPendingOverlay: () => port().hasPendingOverlay(),
        isDaemonOwned: () => port().isDaemonOwned(),
      };
    },
  };
});

import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  createCoreConfigAdapter,
  isDaemonRoutableConfigUpdate,
  type DaemonConfigUpdate,
} from '../../canopy-runtime/core-config-adapter';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { nativeTheme } from 'electron';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  expectedEnablementGenerationFromSnapshot,
  preserveStoredKeys,
} from '@canopy/core-runtime/node/preferences';
import { createConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { createCoreConfigDocumentHandlers } from '@canopy/core-runtime/node/preferences/document-handlers';
import {
  createCoreConfigUpdateHandlers,
  type CoreConfigUpdateHandlers,
} from '@canopy/core-runtime/node/preferences/config-update';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { USAGE_DATA_KEYS } from '@canopy/desktop-shared/types';
import type { ConfigDocumentUpdateParams } from '@canopy/protocol/canopy-core/core';
import type { StoredDomainPreferences } from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/desktop-shared/node/preferences/desktop-preferences-codec';
import {
  PreferenceOutboxConditionalSaveUnsentError,
  PreferenceOutboxStore,
  createPreferenceOutboxPort,
  type PreferenceOutboxPort,
  readPreferencesProjection,
  supersedeQueuedDaemonOwnedTurnOff,
  beginDaemonOwnedTransition,
  hasQueuedDaemonOwnedTurnOff,
} from '../../lib/preference-outbox';
import {
  notifyHostAuthorityChanged,
  registerHostAuthoritySource,
  usageDataTargetOf,
  type HostAuthority,
} from '../../lib/preference-host-authority';
import {
  __resetUsageDataPolicyForTests,
  denyStoredUsageData,
  withdrawStoredUsageDataConsent,
  getUsageDataPolicy,
} from '../../lib/usage-data-policy';
import { followHostAuthority } from '../../lib/usage-data-policy-host';
import type * as PathsModule from '../../lib/paths';
import {
  arePreferencesUnconfirmed,
  confirmAuthorityAfterAdopt,
  createDaemonDomainPreferences,
  flushPreferencesWrites,
  readLatestPreferencesFile,
  readPreferencesEnablementSnapshot,
  readPreferencesFile,
  resetPreferencesLoadErrorForTests,
  updatePipelineEnabledIfChainUnbroken,
  updatePreferencesFile,
  updatePreferencesFileWithPrevious,
  writePreferencesFile,
} from '../../lib/preferences-store';
import { applyUiScaleCommand } from '../../lib/ui-scale-commands';
import { savePreferencesPatch } from '../preferences';

let dir = '';

async function readPreferencesRecord(
  name: string,
): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(path.join(dir, name), 'utf8');
  } catch {
    return null;
  }
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('preferences' in parsed) ||
    typeof parsed.preferences !== 'object' ||
    parsed.preferences === null
  )
    return null;
  return Object.fromEntries(Object.entries(parsed.preferences));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'client-local-save-'));
  mockPreferencesFilePath = path.join(dir, 'preferences.json');
  mockSetEnabled.mockClear();
  mockBroadcast.mockClear();
  resetPreferencesLoadErrorForTests();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  mockSelected.beforeUpdate = null;
  await flushPreferencesWrites().catch(() => undefined);
  resetPreferencesLoadErrorForTests();
  jest.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it('a client-local save runs the save effects with the merged value and leaves preferences.json alone', async () => {
  await writeFile(
    mockPreferencesFilePath,
    JSON.stringify({
      version: 1,
      preferences: { keepSystemAwakeWhileAgentsActive: false },
    }),
  );
  const before = await readFile(mockPreferencesFilePath, 'utf8');
  const saved = await savePreferencesPatch({ sidebarWidth: 300 });
  expect(saved).toMatchObject({
    sidebarWidth: 300,
    keepSystemAwakeWhileAgentsActive: false,
  });
  expect(saved).not.toHaveProperty('__preferencesUnconfirmed');
  expect(mockSetEnabled).toHaveBeenCalledWith(false);
  await flushPreferencesWrites();
  expect(await readFile(mockPreferencesFilePath, 'utf8')).toBe(before);
  expect(await readPreferencesRecord('client-preferences.json')).toMatchObject({
    sidebarWidth: 300,
  });
});

it('keeps the workflow editor width client-local, clamped to 20–65 percent, and leaves it out when invalid (CAN-8244)', async () => {
  await writeFile(
    mockPreferencesFilePath,
    JSON.stringify({ version: 1, preferences: {} }),
  );
  const before = await readFile(mockPreferencesFilePath, 'utf8');
  await expect(
    savePreferencesPatch({ workflowEditChatWidthPercent: 54 }),
  ).resolves.toMatchObject({ workflowEditChatWidthPercent: 54 });
  await expect(
    savePreferencesPatch({ workflowEditChatWidthPercent: 90 }),
  ).resolves.toMatchObject({ workflowEditChatWidthPercent: 65 });
  await expect(
    savePreferencesPatch({ workflowEditChatWidthPercent: 5 }),
  ).resolves.toMatchObject({ workflowEditChatWidthPercent: 20 });
  await flushPreferencesWrites();
  expect(await readFile(mockPreferencesFilePath, 'utf8')).toBe(before);
  expect(await readPreferencesRecord('client-preferences.json')).toMatchObject({
    workflowEditChatWidthPercent: 20,
  });
  const invalid = await savePreferencesPatch({
    workflowEditChatWidthPercent: Number.NaN,
  });
  expect(invalid.workflowEditChatWidthPercent).not.toBeNaN();
});

it('under a latched domain the same save is refused before any effect', async () => {
  await writeFile(mockPreferencesFilePath, '{ damaged');
  await readPreferencesFile();
  await expect(savePreferencesPatch({ sidebarWidth: 300 })).rejects.toThrow(
    'Preferences could not be read. Changes were not saved.',
  );
  expect(mockSetEnabled).not.toHaveBeenCalled();
  await flushPreferencesWrites();
  expect(await readPreferencesRecord('client-preferences.json')).toBeNull();
});

it('with the daemon port selected, nothing read and the daemon down, a theme or zoom save applies only its client-local effects', async () => {
  await writeFile(
    path.join(dir, 'client-preferences.json'),
    JSON.stringify({
      version: 1,
      preferences: { colorMode: 'light', uiScale: 100 },
    }),
  );
  const sent: string[] = [];
  const down = (name: string) => (): Promise<never> => {
    sent.push(name);
    return Promise.reject(
      new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon is not running.',
        retry: { kind: 'same_request' },
      }),
    );
  };
  const route: PreferencesDocumentRoute = {
    clientInstanceId: 'electron-main-preferences',
    session: () => null,
    get: down('get'),
    update: down('update'),
    ownerUpdate: down('ownerUpdate'),
    acknowledgeLoadError: down('acknowledgeLoadError'),
    subscribe: () => () => undefined,
  };
  const daemonPort = createDaemonDomainPreferences(route);
  mockSelected.port = daemonPort;
  try {
    // The reply says its domain keys are stand-ins, so no renderer takes
    // them as the member's settings; only the client-local keys are saved.
    await expect(
      savePreferencesPatch({ colorMode: 'dark' }),
    ).resolves.toMatchObject({
      colorMode: 'dark',
      __preferencesUnconfirmed: true,
    });
    await expect(
      savePreferencesPatch({ uiScale: 110 }, { view: 'persisted' }),
    ).resolves.toMatchObject({ uiScale: 110, __preferencesUnconfirmed: true });
    expect(nativeTheme.themeSource).toBe('dark');
    await expect(applyUiScaleCommand('in')).resolves.toBeGreaterThan(100);
    const observed = jest.fn();
    await updatePreferencesFile(() => ({ sidebarWidth: 280 }), observed);
    expect(sent).toEqual([]);
    expect(observed).not.toHaveBeenCalled();
    // The domain part is the defaults standing in for an unread document:
    // unconfirmed, never applied, cached or broadcast as the member's.
    expect(arePreferencesUnconfirmed()).toBe(true);
    expect(mockSetEnabled).not.toHaveBeenCalled();
    expect(mockBroadcast).not.toHaveBeenCalled();
    // Nor served as the latest: that read still needs the daemon.
    await expect(readLatestPreferencesFile()).rejects.toThrow(
      'The daemon is not running.',
    );
    await flushPreferencesWrites();
    expect(
      await readPreferencesRecord('client-preferences.json'),
    ).toMatchObject({ colorMode: 'dark', sidebarWidth: 280 });
  } finally {
    daemonPort.dispose();
    mockSelected.port = null;
  }
});

it("a daemon read landing during a cold client-only save never makes that save's defaults stored", async () => {
  await writeFile(
    path.join(dir, 'client-preferences.json'),
    JSON.stringify({ version: 1, preferences: { colorMode: 'light' } }),
  );
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = {};
  const route: PreferencesDocumentRoute = {
    clientInstanceId: 'electron-main-preferences',
    session: () => session,
    get: async () => {
      await held;
      return {
        revision: `sha256:${'a'.repeat(64)}`,
        value: { keepSystemAwakeWhileAgentsActive: false },
        enforcedPaths: [],
        loadError: null,
        legacyClientLocal: { kind: 'missing' },
      };
    },
    update: () => Promise.reject(new Error('no write is sent')),
    ownerUpdate: () => Promise.reject(new Error('no write is sent')),
    acknowledgeLoadError: () => Promise.resolve(undefined),
    subscribe: () => () => undefined,
  };
  const daemonPort = createDaemonDomainPreferences(route);
  mockSelected.port = daemonPort;
  try {
    // The read is in flight; each save releases it once the port has
    // answered on the defaults, so it lands during the client write.
    const load = readPreferencesFile();
    const observed = jest.fn();
    const change = await updatePreferencesFileWithPrevious(() => {
      setTimeout(release, 0);
      return { sidebarWidth: 300 };
    }, observed);
    await load;
    expect(change.domainUnread).toBe(true);
    expect(observed).not.toHaveBeenCalled();
    expect(await readPreferencesFile()).toMatchObject({
      keepSystemAwakeWhileAgentsActive: false,
      sidebarWidth: 300,
    });
  } finally {
    daemonPort.dispose();
    mockSelected.port = null;
  }

  const second = createDaemonDomainPreferences({
    ...route,
    get: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        revision: `sha256:${'b'.repeat(64)}`,
        value: { keepSystemAwakeWhileAgentsActive: false },
        enforcedPaths: [],
        loadError: null,
        legacyClientLocal: { kind: 'missing' },
      };
    },
  });
  mockSelected.port = second;
  resetPreferencesLoadErrorForTests();
  try {
    const load = readPreferencesFile();
    const saved = await savePreferencesPatch({ colorMode: 'dark' });
    await load;
    expect(arePreferencesUnconfirmed()).toBe(false);
    expect(saved).toMatchObject({ __preferencesUnconfirmed: true });
    expect(mockBroadcast).not.toHaveBeenCalled();
    expect(mockSetEnabled).not.toHaveBeenCalled();
  } finally {
    second.dispose();
    mockSelected.port = null;
  }
});

/**
 * A real daemon preferences document over `dir`, as the compiled rows have
 * it (the daemon the writer, envelope version 2), served to the store through
 * the outbox around the daemon client, as `createDaemonOwnedDomainPreferences`
 * composes it. Only the transport is in memory. `other` saves as another
 * client (the renderer, a second window) on the open path.
 */
async function withDaemonPreferences(
  run: (daemon: {
    readonly other: (
      patch: ConfigDocumentUpdateParams['patch'],
    ) => Promise<unknown>;
    /** A daemon-side write on its own repository queue, as its rule writes are. */
    readonly commit: (patch: Record<string, unknown>) => Promise<unknown>;
    readonly sends: ConfigDocumentUpdateParams[];
    readonly state: {
      down: boolean;
      writesHeld: boolean;
      beforeSend: (() => Promise<void>) | null;
    };
    readonly readDaemonNamespace: (
      namespace: string,
    ) => ReturnType<typeof readConfigNamespaceDocument>;
    readonly authority: () => HostAuthority<StoredDomainPreferences> | null;
    readonly restart: () => void;
    readonly pending: () => number;
    readonly drain: () => Promise<void>;
    /** The daemon's own `core.config.update`, over the same repository. */
    readonly daemonUpdate: CoreConfigUpdateHandlers['instructions']['core.config.update'];
  }) => Promise<void>,
): Promise<void> {
  const compiled = jest.requireActual<typeof CompiledOwnership>(
    '@canopy/core-runtime/storage/storage-ownership.generated',
  );
  const events = createConfigCommitEvents({ epoch: 'test-epoch' });
  const preferences = createDaemonPreferences({
    dataRoot: dir,
    codec: DOMAIN_PREFERENCES_RECORD_CODEC,
    usageDataKeys: USAGE_DATA_KEYS,
    syncDirectory: () => Promise.resolve('flushed'),
    ownership: compiled.STORAGE_OWNERSHIP,
    writeVersion: 2,
    hooks: events.hooks,
    log: { error: () => undefined, warn: () => undefined },
  });
  const handlers = createCoreConfigDocumentHandlers({ preferences, events });
  const updateHandlers = createCoreConfigUpdateHandlers({
    preferences,
    events,
    thinkingLevelsForModel: () => [],
  });
  type Context = Parameters<
    (typeof handlers.instructions)['core.config.document.update']
  >[1];
  const contextOf = (id: string, idempotencyKey?: string): Context =>
    ({
      caller: { principalId: id, clientInstanceId: id },
      metadata: idempotencyKey === undefined ? {} : { idempotencyKey },
    }) as unknown as Context;
  const state: {
    down: boolean;
    writesHeld: boolean;
    beforeSend: (() => Promise<void>) | null;
  } = { down: false, writesHeld: false, beforeSend: null };
  const sends: ConfigDocumentUpdateParams[] = [];
  // As the daemon connection answers: its typed refusal, or unavailable.
  const call = async <R>(task: () => Promise<R>): Promise<R> => {
    if (state.down)
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon is not running.',
        retry: { kind: 'same_request' },
      });
    try {
      return await task();
    } catch (error) {
      const payload: unknown = Reflect.get(Object(error), 'payload');
      if (payload !== undefined)
        throw new CanopyClientError(
          payload as ConstructorParameters<typeof CanopyClientError>[0],
        );
      throw error;
    }
  };
  // Each owned write meets another client's commit first, when a test asks.
  const sent = async <R>(
    params: ConfigDocumentUpdateParams,
    commit: (context: Context) => Promise<R>,
  ): Promise<R> =>
    call(async () => {
      if (state.writesHeld) {
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'Preferences writes are held while activation completes.',
          retry: { kind: 'same_request' },
        });
      }
      const before = state.beforeSend;
      state.beforeSend = null;
      await before?.();
      sends.push(params);
      return commit(contextOf('electron-main', params._meta.idempotencyKey));
    });
  const session = {};
  const route: PreferencesDocumentRoute = {
    clientInstanceId: 'electron-main',
    session: () => session,
    get: () =>
      call(() =>
        handlers.queries['core.config.document.get'](
          {},
          contextOf('electron-main'),
        ),
      ),
    update: (params) =>
      sent(params, (context) =>
        handlers.instructions['core.config.document.update'](params, context),
      ),
    ownerUpdate: (params) =>
      sent(params, (context) =>
        handlers.instructions['core.config.document.ownerUpdate'](
          params,
          context,
        ),
      ),
    acknowledgeLoadError: () => Promise.resolve(undefined),
    subscribe: () => () => undefined,
  };
  const filePath = mockPreferencesFilePath;
  const createPort = (): PreferenceOutboxPort<StoredDomainPreferences> =>
    createPreferenceOutboxPort<StoredDomainPreferences>({
      createClient: (seam) => createDaemonDomainPreferences(route, seam),
      hooks: { onSaveDurable: () => confirmAuthorityAfterAdopt(true) },
      codec: preserveStoredKeys(
        DESKTOP_PREFERENCES_CODEC,
        CLIENT_LOCAL_PREFERENCE_KEYS,
      ),
      store: new PreferenceOutboxStore(() => dir),
      readProjection: () =>
        readPreferencesProjection(
          {
            document: filePath,
            lastGood: path.join(dir, 'preferences.last-good.json'),
            usageDataDenials: path.join(
              dir,
              'preferences.json.usage-data-denied.json',
            ),
          },
          USAGE_DATA_KEYS,
        ),
      usageDataKeys: USAGE_DATA_KEYS,
      onHostAuthorityChanged: notifyHostAuthorityChanged,
      warn: () => undefined,
      log: { error: () => undefined },
    });
  let port = createPort();
  mockSelected.port = port;
  try {
    await run({
      other: (patch) =>
        handlers.instructions['core.config.document.update'](
          { patch, _meta: { idempotencyKey: randomUUID() } },
          contextOf('renderer', randomUUID()),
        ),
      commit: (patch) => preferences.repository.update(() => patch),
      sends,
      state,
      readDaemonNamespace: async (namespace) => {
        const { readConfigNamespaceDocument } =
          await import('@canopy/core-runtime/node/preferences/config-namespaces');
        return readConfigNamespaceDocument(
          {
            readPreferences: async () =>
              DESKTOP_PREFERENCES_CODEC.normalize(
                (await preferences.repository.readServed('persisted'))
                  .preferences,
                'runtime',
              ),
            preferencesLoadFailed: () => Promise.resolve(false),
            readAppAdvisorSettings: () =>
              Promise.resolve({
                archiveRetentionDays: null,
                autoArchiveDays: null,
              }),
          },
          { namespace },
        );
      },
      authority: () => port.hostAuthority(),
      restart: () => {
        port.dispose();
        port = createPort();
        mockSelected.port = port;
      },
      pending: () => port.pending(),
      drain: () => port.drain(),
      daemonUpdate: (params, context) =>
        updateHandlers.instructions['core.config.update'](params, context),
    });
  } finally {
    // Settle every write into `dir` before afterEach removes it: the port's
    // queued outbox tasks, then the daemon's saves and the last-good refreshes
    // it runs outside its write queue (`last-good-refresh.ts`), which can
    // still be installing a temporary file after a save is acknowledged.
    // Waits only: a failure here is one the test body already saw or never
    // depended on, and must not replace the body's own error.
    await port.idle().catch(() => undefined);
    port.dispose();
    mockSelected.port = null;
    await preferences.repository.flush().catch(() => undefined);
  }
}

async function storedDisabledPipelineIds(): Promise<unknown> {
  return (await readPreferencesRecord('preferences.json'))?.disabledPipelineIds;
}

async function expectedNow(): Promise<
  NonNullable<ReturnType<typeof expectedEnablementGenerationFromSnapshot>>
> {
  const expected = expectedEnablementGenerationFromSnapshot(
    await readPreferencesEnablementSnapshot(),
  );
  if (expected === null) throw new Error('preferences are unreadable');
  return expected;
}

describe('cursorEnabled has one writer, core-daemon (CAN-9909)', () => {
  it('main has no write path for cursorEnabled: the window save and an internal write both refuse, and nothing reaches the daemon', async () => {
    await withDaemonPreferences(async ({ sends, other }) => {
      await readPreferencesFile();
      await expect(
        savePreferencesPatch({ cursorEnabled: true }),
      ).rejects.toThrow(
        'Cursor must be connected or disconnected with cursorConnection.connect or cursorConnection.disconnect.',
      );
      await expect(
        updatePreferencesFile(() => ({ cursorEnabled: true })),
      ).rejects.toThrow(/cursorEnabled/);
      await expect(
        updatePreferencesFile((latest) => ({
          sidebarWidth: 280,
          cursorEnabled: !latest.cursorEnabled,
        })),
      ).rejects.toThrow(/cursorEnabled/);
      expect(sends).toEqual([]);
      // Another client's generic save is refused by the daemon itself.
      await expect(other({ cursorEnabled: true })).rejects.toMatchObject({
        payload: { code: 'core.config.protectedKey' },
      });
      expect((await readPreferencesFile()).cursorEnabled).not.toBe(true);
      // A write that carries the stored value unchanged is not a change.
      await updatePreferencesFile((latest) => ({
        disabledPipelineIds: [],
        cursorEnabled: latest.cursorEnabled,
      }));
    });
  });
});

describe('main Cursor connection over core-daemon (CAN-9909, RC-10)', () => {
  // Under RC-10, core-daemon owns only cursorEnabled enable/disable/status and
  // setup admission. Main keeps install, CLI sign-in, account reads, account
  // changes and model discovery, and never writes cursorEnabled locally.
  const cursorRoute = {
    sent: [] as Array<{ operation: string; params: unknown }>,
    answer: new Map<string, (params: unknown) => Promise<unknown>>(),
  };
  const cursorPreferenceWrites: unknown[] = [];
  const revoke = jest.fn<Promise<void>, [string]>();
  const installRuntime = jest.fn<
    Promise<{ command: string; prefix: string[] }>,
    unknown[]
  >();
  const runCli = jest.fn<
    Promise<{ code: number; stdout: string; stderr: string }>,
    [unknown, string[]]
  >();
  const prepareEnv = jest.fn<Promise<NodeJS.ProcessEnv>, unknown[]>();
  const storedPreferences: { cursorEnabled?: boolean } = {};
  const supersede = jest.fn<Promise<void>, [string]>();
  // Connect's transition fence, recorded in the same order as daemon calls.
  const transitionMarks: string[] = [];
  // Whether the preference outbox still holds a pre-upgrade Cursor Disconnect.
  let queuedTurnOff = false;
  // When set, main's own preference write (the custom path cleanup) waits.
  let preferenceWriteGate: Promise<void> | undefined;
  class FakeCursorDaemonUnavailableError extends Error {}
  class FakeCursorDaemonRefusal extends Error {}
  let cursor: typeof CursorConnectionModule;
  let runtimeStatus: typeof CursorRuntimeStatusModule;
  // daemon-cursor-route's real imports, as this file's registry already holds
  // them (CAN-9905). The route cases below load the real route in a fresh
  // jest.isolateModules registry so its session owner, health latch and
  // daemon access are their own. Without these shared instances that fresh
  // registry also re-evaluated the whole protocol, client and runtime graph
  // per case, 6-10 s on a contended CPU and past the 5 s test timeout. Only
  // the route itself needs to be fresh. lib/paths stays out: it has a
  // file-level mock that a later jest.dontMock would remove.
  const ROUTE_SHARED_IMPORTS = [
    '@canopy/protocol/canopy-core',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/core-platform',
    '../../canopy-runtime/electron-daemon-connection',
    '../../lib/main-process-logging',
  ] as const;
  /** Call outside the isolate; run the result inside it. */
  const shareRouteImports = (): (() => void) => {
    const loaded = ROUTE_SHARED_IMPORTS.map(
      (dependency) =>
        [dependency, jest.requireActual<object>(dependency)] as const,
    );
    return (): void => {
      for (const [dependency, instance] of loaded)
        jest.doMock(dependency, () => instance);
    };
  };

  beforeAll(() => {
    const send = (operation: string, params: unknown): Promise<unknown> => {
      cursorRoute.sent.push({ operation, params });
      const answer = cursorRoute.answer.get(operation);
      return answer ? answer(params) : Promise.resolve({});
    };
    jest.isolateModules(() => {
      jest.doMock('../../cursor/daemon-cursor-route', () => ({
        CursorDaemonUnavailableError: FakeCursorDaemonUnavailableError,
        CursorDaemonRefusal: FakeCursorDaemonRefusal,
        cancelCursorSetupOnDaemon: (setupId: string): Promise<unknown> =>
          send('core.cursor.connection.cancel', { setupId }),
        instructCursorConnectionOnDaemon: send,
        queryCursorConnectionOnDaemon: send,
      }));
      jest.doMock('@canopy/desktop-shared/node/cursor/runtime-status', () => ({
        cursorRuntimeInstalled: (): Promise<{
          supported: boolean;
          installed: boolean;
          version: string;
        }> =>
          Promise.resolve({
            supported: true,
            installed: true,
            version: '2026.12.01',
          }),
      }));
      jest.doMock('../../cursor/runtime-installer', () => ({
        CursorRuntimeInstaller: class {
          install = installRuntime;
          verify = jest.fn(() =>
            Promise.resolve({ command: '/fake/cursor', prefix: [] }),
          );
        },
      }));
      jest.doMock(
        '@canopy/desktop-shared/node/cursor/runtime-metadata',
        () => ({
          CURSOR_RUNTIME_VERSION: '2026.12.01',
          getCursorRuntimeTargetForHost: (): string => 'darwin-arm64',
          getCursorRuntimeArtifact: (): {
            version: string;
            url: string;
            sha256: string;
            filesSha256: string;
            archiveBytes: number;
          } => ({
            version: '2026.12.01',
            url: 'https://downloads.cursor.com/agent.tar.gz',
            sha256: 'a'.repeat(64),
            filesSha256: 'b'.repeat(64),
            archiveBytes: 1024,
          }),
        }),
      );
      jest.doMock(
        '@canopy/desktop-shared/node/cursor/runtime-environment',
        () => ({
          prepareCursorRuntimeEnvironment: (
            ...args: unknown[]
          ): Promise<NodeJS.ProcessEnv> => prepareEnv(...args),
        }),
      );
      jest.doMock('@canopy/desktop-shared/node/cursor/runtime-process', () => ({
        runCursorRuntimeCommand: (
          launch: unknown,
          args: string[],
        ): Promise<{ code: number; stdout: string; stderr: string }> =>
          runCli(launch, args),
      }));
      jest.doMock('../../pipelines/config-paths', () => ({
        getEnhancedEnv: (): NodeJS.ProcessEnv => ({ PATH: '/usr/bin' }),
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        updatePreferencesFile: async (
          updater: () => unknown,
        ): Promise<object> => {
          cursorPreferenceWrites.push(updater());
          await preferenceWriteGate;
          return {};
        },
        readPreferencesFile: (): Promise<object> =>
          Promise.resolve({ ...storedPreferences }),
        readPreferencesFileDetailed: (): Promise<object> =>
          Promise.resolve({
            authority: 'ok',
            preferences: { ...storedPreferences },
          }),
      }));
      jest.doMock('../../lib/preference-outbox', () => ({
        supersedeQueuedDaemonOwnedTurnOff: (key: string): Promise<void> =>
          supersede(key),
        hasQueuedDaemonOwnedTurnOff: (key: string): boolean =>
          key === 'cursorEnabled' && queuedTurnOff,
        beginDaemonOwnedTransition: (key: string): Promise<() => void> => {
          transitionMarks.push(`begin:${key}@${cursorRoute.sent.length}`);
          return Promise.resolve(() => {
            transitionMarks.push(`end:${key}@${cursorRoute.sent.length}`);
          });
        },
      }));
      jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
        revokeDelegationLifecycle: (provider: string): Promise<void> =>
          revoke(provider),
      }));
      jest.doMock('../../lib/provider-connection-events', () => ({
        withProviderConnectionAttempt: (
          _provider: string,
          _method: string,
          _signal: AbortSignal | undefined,
          run: () => Promise<unknown>,
        ): Promise<unknown> => run(),
      }));
      cursor = jest.requireActual<typeof CursorConnectionModule>(
        '../../cursor/connection',
      );
      runtimeStatus = jest.requireActual<typeof CursorRuntimeStatusModule>(
        '../../cursor/runtime-status',
      );
    });
    for (const path of [
      '../../cursor/daemon-cursor-route',
      '@canopy/desktop-shared/node/cursor/runtime-status',
      '../../cursor/runtime-installer',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '@canopy/desktop-shared/node/cursor/runtime-environment',
      '@canopy/desktop-shared/node/cursor/runtime-process',
      '../../pipelines/config-paths',
      '../../lib/preferences-store',
      '../../lib/preference-outbox',
      '@canopy/core-runtime/node/agent/session',
      '../../lib/provider-connection-events',
    ])
      jest.dontMock(path);
  });

  beforeEach(() => {
    cursorRoute.sent.length = 0;
    cursorRoute.answer.clear();
    cursorPreferenceWrites.length = 0;
    delete storedPreferences.cursorEnabled;
    supersede.mockReset();
    supersede.mockResolvedValue(undefined);
    transitionMarks.length = 0;
    queuedTurnOff = false;
    preferenceWriteGate = undefined;
    revoke.mockReset();
    revoke.mockResolvedValue(undefined);
    installRuntime.mockReset();
    installRuntime.mockResolvedValue({ command: '/fake/cursor', prefix: [] });
    prepareEnv.mockReset();
    prepareEnv.mockResolvedValue({ PATH: '/usr/bin' });
    runCli.mockReset();
    runCli.mockImplementation((_launch: unknown, args: string[]) => {
      if (args[0] === '--version') {
        return Promise.resolve({ code: 0, stdout: '2026.12.01\n', stderr: '' });
      }
      if (args[0] === 'status') {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            isAuthenticated: true,
            userInfo: { email: 'person@example.com' },
          }),
          stderr: '',
        });
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    });
  });

  it('reserves on core-daemon, runs local install/sign-in in main, enables on daemon, and never writes cursorEnabled locally', async () => {
    const progress: CursorConnectionStatus[] = [];
    const status = await cursor.connectCursor(
      new AbortController().signal,
      (next) => progress.push(next),
      {},
    );
    expect(status).toMatchObject({
      supported: true,
      installed: true,
      enabled: true,
      phase: 'connected',
      account: { email: 'person@example.com' },
    });
    expect(cursorRoute.sent).toEqual([
      {
        operation: 'core.cursor.connection.setup.reserve',
        params: { setupId: expect.any(String) as unknown },
      },
      {
        operation: 'core.cursor.connection.enable',
        params: { setupId: expect.any(String) as unknown },
      },
    ]);
    // Main writes only its own key; cursorEnabled is exclusively the daemon's.
    expect(cursorPreferenceWrites).toEqual([{ cursorAgentPath: '' }]);
    expect(cursor.peekCursorAccount()).toEqual({ email: 'person@example.com' });
  });

  it('cancels the daemon reservation when connect aborts or fails locally and never calls enable', async () => {
    const controller = new AbortController();
    installRuntime.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error('aborted'));
    });
    await expect(
      cursor.connectCursor(controller.signal, () => undefined, {}),
    ).rejects.toThrow();
    expect(cursorRoute.sent.map((entry) => entry.operation)).toEqual([
      'core.cursor.connection.setup.reserve',
      'core.cursor.connection.cancel',
    ]);
    expect(cursorPreferenceWrites).toEqual([]);
  });

  it('a cancel after enable is confirmed finds a finished setup: Connect succeeds and nothing rolls it back', async () => {
    let release!: () => void;
    preferenceWriteGate = new Promise((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const connecting = cursor.connectCursor(
      controller.signal,
      () => undefined,
      {},
    );
    // Paused in the custom path cleanup, after enable's reply.
    while (cursorPreferenceWrites.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    release();
    await expect(connecting).resolves.toMatchObject({
      enabled: true,
      phase: 'connected',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cursorRoute.sent.map((entry) => entry.operation)).toEqual([
      'core.cursor.connection.setup.reserve',
      'core.cursor.connection.enable',
    ]);
  });

  it("a direct production status reader (models, usage, pipeline preflight) goes through the shared commit: its newer failure ends Remote Control's ready", async () => {
    const publishes = jest.fn();
    let answer: () => Promise<{
      supported: boolean;
      installed: boolean;
      enabled: boolean;
      setupActive: boolean;
      version: string;
      phase: 'idle' | 'connected';
      archiveBytes?: number;
    }> = () =>
      Promise.resolve({
        supported: true,
        installed: true,
        enabled: true,
        setupActive: false,
        version: '2026.12.01',
        phase: 'connected',
        archiveBytes: 1,
      });
    class Unavailable extends Error {}
    const mockedPaths = [
      '../../cursor/daemon-cursor-route',
      '@canopy/desktop-shared/node/cursor/runtime-status',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '../../lib/preferences-store',
      '../../lib/preference-outbox',
      '../../services/desktop-session-snapshot-invalidation',
      '../../models/model-registry',
      '../../antigravity/account',
      '../../antigravity/connection',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../cursor/daemon-cursor-route', () => ({
          CursorDaemonUnavailableError: Unavailable,
          queryCursorConnectionOnDaemon: (): Promise<object> => answer(),
        }));
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-status',
          () => ({
            cursorRuntimeInstalled: (): Promise<object> =>
              Promise.resolve({
                supported: true,
                installed: true,
                version: '2026.12.01',
              }),
          }),
        );
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-metadata',
          () => ({
            getCursorRuntimeArtifact: (): object => ({ archiveBytes: 1 }),
          }),
        );
        jest.doMock('../../lib/preferences-store', () => ({
          readPreferencesFile: (): Promise<never> =>
            new Promise<never>(() => undefined),
          readPreferencesFileDetailed: (): Promise<never> =>
            new Promise<never>(() => undefined),
        }));
        jest.doMock('../../lib/preference-outbox', () => ({
          hasQueuedDaemonOwnedTurnOff: (): boolean => false,
        }));
        jest.doMock(
          '../../services/desktop-session-snapshot-invalidation',
          () => ({ requestDesktopSessionSnapshotInvalidation: publishes }),
        );
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock('../../antigravity/account', () => ({
          peekAntigravitySignIn: (): undefined => undefined,
        }));
        // The full scan stalls on Antigravity: only Cursor's own reads move.
        jest.doMock('../../antigravity/connection', () => ({
          antigravityRuntimeStatus: (): Promise<never> =>
            new Promise<never>(() => undefined),
          readAntigravityConnectionEnabled: (): Promise<never> =>
            new Promise<never>(() => undefined),
        }));
        const runtimeStatusModule = jest.requireActual<
          typeof CursorRuntimeStatusModule
        >('../../cursor/runtime-status');
        const setup = jest.requireActual<typeof ProviderSetupStatusModule>(
          '../../remote-projection/provider-setup-status',
        );
        const availability = jest.requireActual<
          typeof CursorRuntimeAvailabilityModule
        >('../../cursor/runtime-availability');
        const readiness = (): string | undefined =>
          setup.deriveProviderSetupState({
            available: availability.peekCursorRuntimeAvailability(),
            facts: setup.peekProviderSetupFacts('cursor'),
          });

        await setup.primeProviderSetupFacts();
        await setup.refreshCursorSetupFacts();
        expect(readiness()).toBe('ready');

        // Model discovery, usage or the pipeline preflight reads status
        // directly, and the daemon now refuses: the reader still gets the
        // error, and Remote Control stops showing ready at once.
        const before = publishes.mock.calls.length;
        answer = (): Promise<never> => Promise.reject(new Error('refused'));
        await expect(
          runtimeStatusModule.cursorConnectionStatus(),
        ).rejects.toThrow('refused');
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);
        expect(readiness()).toBe('unavailable');
        expect(publishes.mock.calls.length).toBeGreaterThan(before);

        // And a direct reader's newer "off" answer is committed the same way.
        answer = (): Promise<{
          supported: boolean;
          installed: boolean;
          enabled: boolean;
          setupActive: boolean;
          version: string;
          phase: 'idle' | 'connected';
          archiveBytes?: number;
        }> =>
          Promise.resolve({
            supported: true,
            installed: true,
            enabled: true,
            setupActive: false,
            version: '2026.12.01',
            phase: 'connected',
            archiveBytes: 1,
          });
        await setup.refreshCursorSetupFacts();
        expect(readiness()).toBe('ready');
        answer = (): Promise<{
          supported: boolean;
          installed: boolean;
          enabled: boolean;
          setupActive: boolean;
          version: string;
          phase: 'idle' | 'connected';
          archiveBytes?: number;
        }> =>
          Promise.resolve({
            supported: true,
            installed: true,
            enabled: false,
            setupActive: false,
            version: '2026.12.01',
            phase: 'idle',
            archiveBytes: 1,
          });
        await expect(
          runtimeStatusModule.cursorConnectionStatus(),
        ).resolves.toMatchObject({ enabled: false });
        expect(readiness()).toBe('disabled');
        setup.resetProviderSetupFactsForTesting();
      });
    } finally {
      for (const mockedPath of mockedPaths) jest.dontMock(mockedPath);
    }
  });

  it("a Cursor status read that completed before Remote Control's first attach is not lost: the first projection already says disabled", async () => {
    const statusRead = jest.fn<Promise<CursorConnectionStatus>, [unknown]>();
    const mockedPaths = [
      '../../cursor/runtime-status',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '../../services/desktop-session-snapshot-invalidation',
      '../../models/model-registry',
      '../../antigravity/account',
      '../../antigravity/connection',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../cursor/runtime-status', () => ({
          cursorConnectionStatus: (
            options: unknown,
          ): Promise<CursorConnectionStatus> => statusRead(options),
          readCursorConnectionStatus: async (
            options: unknown,
          ): Promise<{
            status: CursorConnectionStatus;
            fromDaemon: boolean;
          }> => ({ status: await statusRead(options), fromDaemon: true }),
        }));
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-metadata',
          () => ({
            getCursorRuntimeArtifact: (): object => ({ archiveBytes: 1 }),
          }),
        );
        jest.doMock(
          '../../services/desktop-session-snapshot-invalidation',
          () => ({ requestDesktopSessionSnapshotInvalidation: jest.fn() }),
        );
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock('../../antigravity/account', () => ({
          peekAntigravitySignIn: (): undefined => undefined,
        }));
        // Antigravity's status read never answers: the first attach's full
        // scan can't correct Cursor for a long time.
        jest.doMock('../../antigravity/connection', () => ({
          antigravityRuntimeStatus: (): Promise<never> =>
            new Promise<never>(() => undefined),
          readAntigravityConnectionEnabled: (): Promise<never> =>
            new Promise<never>(() => undefined),
        }));
        const availability = jest.requireActual<
          typeof CursorRuntimeAvailabilityModule
        >('../../cursor/runtime-availability');
        // The Settings status read completes before any remote session.
        statusRead.mockResolvedValue({
          supported: true,
          installed: true,
          enabled: false,
          version: '2026.12.01',
          phase: 'idle',
        });
        await availability.probeCursorRuntimeStatus();
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);

        const setup = jest.requireActual<typeof ProviderSetupStatusModule>(
          '../../remote-projection/provider-setup-status',
        );
        await setup.primeProviderSetupFacts();
        expect(setup.peekProviderSetupFacts('cursor')).toMatchObject({
          enabled: false,
        });
        expect(
          setup.deriveProviderSetupState({
            available: availability.peekCursorRuntimeAvailability(),
            facts: setup.peekProviderSetupFacts('cursor'),
          }),
        ).toBe('disabled');
        setup.resetProviderSetupFactsForTesting();
      });
    } finally {
      for (const mockedPath of mockedPaths) jest.dontMock(mockedPath);
    }
  });

  it('what Remote Control last received for Cursor always equals the newest completed Cursor read: full-scan race, older failure, rejected status probe', async () => {
    const statusRead = jest.fn<Promise<CursorConnectionStatus>, [unknown]>();
    const publishes = jest.fn();
    const status = (enabled: boolean): CursorConnectionStatus => ({
      supported: true,
      installed: true,
      enabled,
      version: '2026.12.01',
      phase: enabled ? 'connected' : 'idle',
    });
    const deferred = (): {
      promise: Promise<CursorConnectionStatus>;
      resolve: (value: CursorConnectionStatus) => void;
      reject: (error: Error) => void;
    } => {
      let resolve!: (value: CursorConnectionStatus) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<CursorConnectionStatus>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      return { promise, resolve, reject };
    };
    const mockedPaths = [
      '../../cursor/runtime-status',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '@canopy/desktop-shared/node/copilot/runtime-metadata',
      '../../services/desktop-session-snapshot-invalidation',
      '../../models/model-registry',
      '../../antigravity/account',
      '../../antigravity/connection',
      '../../lib/preferences-store',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../cursor/runtime-status', () => ({
          cursorConnectionStatus: (
            options: unknown,
          ): Promise<CursorConnectionStatus> => statusRead(options),
          readCursorConnectionStatus: async (
            options: unknown,
          ): Promise<{
            status: CursorConnectionStatus;
            fromDaemon: boolean;
          }> => ({ status: await statusRead(options), fromDaemon: true }),
        }));
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-metadata',
          () => ({
            getCursorRuntimeArtifact: (): object => ({ archiveBytes: 1 }),
          }),
        );
        jest.doMock(
          '@canopy/desktop-shared/node/copilot/runtime-metadata',
          () => ({ getCopilotRuntimeArtifact: (): object => ({}) }),
        );
        jest.doMock(
          '../../services/desktop-session-snapshot-invalidation',
          () => ({ requestDesktopSessionSnapshotInvalidation: publishes }),
        );
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock('../../antigravity/account', () => ({
          peekAntigravitySignIn: (): undefined => undefined,
        }));
        // Antigravity answers at once; Copilot, read right after Cursor,
        // never does: a full scan reaches Cursor and then stalls.
        jest.doMock('../../antigravity/connection', () => ({
          antigravityRuntimeStatus: (): Promise<object> =>
            Promise.resolve({ supported: true, installed: true }),
          readAntigravityConnectionEnabled: (): Promise<boolean> =>
            Promise.resolve(true),
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          readPreferencesFile: (): Promise<never> =>
            new Promise<never>(() => undefined),
        }));
        const setup = jest.requireActual<typeof ProviderSetupStatusModule>(
          '../../remote-projection/provider-setup-status',
        );
        const availability = jest.requireActual<
          typeof CursorRuntimeAvailabilityModule
        >('../../cursor/runtime-availability');
        const readiness = (): string | undefined =>
          setup.deriveProviderSetupState({
            available: availability.peekCursorRuntimeAvailability(),
            facts: setup.peekProviderSetupFacts('cursor'),
          });
        const settle = (): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve, 20));

        // (1) A full scan racing a Cursor-only refresh: the refresh starts
        // first (its read answers late), then the first remote attach starts
        // the full scan, which reads Cursor (off) and stalls on Copilot. The
        // scan's newer Cursor read is published when it completes, and the
        // older refresh answering on later never takes it back.
        const older = deferred();
        statusRead.mockImplementationOnce(() => older.promise);
        statusRead.mockResolvedValueOnce(status(false));
        const cursorOnly = setup.refreshCursorSetupFacts();
        await settle();
        await setup.primeProviderSetupFacts();
        await settle();
        expect(readiness()).toBe('disabled');
        expect(publishes).toHaveBeenCalled();
        const beforeLate = publishes.mock.calls.length;
        older.resolve(status(true));
        await cursorOnly;
        await settle();
        expect(readiness()).toBe('disabled');
        expect(publishes.mock.calls.length).toBe(beforeLate);

        // (2) An older read failing after a newer success is dropped: the
        // newer "ready" stands, facts and availability alike.
        statusRead.mockResolvedValue(status(true));
        const failing = deferred();
        statusRead.mockImplementationOnce(() => failing.promise);
        const olderFailure = setup.refreshCursorSetupFacts();
        await setup.refreshCursorSetupFacts();
        await settle();
        expect(readiness()).toBe('ready');
        failing.reject(new Error('daemon unavailable'));
        await olderFailure;
        await settle();
        expect(readiness()).toBe('ready');
        expect(availability.peekCursorRuntimeAvailability()).toBe(true);

        // (3) A rejected status probe after a published "ready" publishes the
        // fail-closed state; the probe still rejects.
        const beforeRejected = publishes.mock.calls.length;
        statusRead.mockRejectedValueOnce(new Error('daemon unavailable'));
        await expect(availability.probeCursorRuntimeStatus()).rejects.toThrow(
          'daemon unavailable',
        );
        await settle();
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);
        expect(readiness()).toBe('unavailable');
        expect(publishes.mock.calls.length).toBeGreaterThan(beforeRejected);
        setup.resetProviderSetupFactsForTesting();
      });
    } finally {
      for (const mockedPath of mockedPaths) jest.dontMock(mockedPath);
    }
  });

  it("Cursor's readiness reaches Remote Control on its own while another provider's scan is stalled, and an older overlapping read never publishes a stale ready", async () => {
    const statusRead = jest.fn<Promise<CursorConnectionStatus>, [unknown]>();
    const publishes = jest.fn();
    const status = (enabled: boolean): CursorConnectionStatus => ({
      supported: true,
      installed: true,
      enabled,
      version: '2026.12.01',
      phase: enabled ? 'connected' : 'idle',
    });
    const mockedPaths = [
      '../../cursor/runtime-status',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '../../services/desktop-session-snapshot-invalidation',
      '../../models/model-registry',
      '../../antigravity/account',
      '../../antigravity/connection',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../cursor/runtime-status', () => ({
          cursorConnectionStatus: (
            options: unknown,
          ): Promise<CursorConnectionStatus> => statusRead(options),
          readCursorConnectionStatus: async (
            options: unknown,
          ): Promise<{
            status: CursorConnectionStatus;
            fromDaemon: boolean;
          }> => ({ status: await statusRead(options), fromDaemon: true }),
        }));
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-metadata',
          () => ({
            getCursorRuntimeArtifact: (): object => ({ archiveBytes: 1 }),
          }),
        );
        jest.doMock(
          '../../services/desktop-session-snapshot-invalidation',
          () => ({ requestDesktopSessionSnapshotInvalidation: publishes }),
        );
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock('../../antigravity/account', () => ({
          peekAntigravitySignIn: (): undefined => undefined,
        }));
        // An unrelated provider whose status read never answers: the full
        // scan, which reads it first, stalls for good.
        jest.doMock('../../antigravity/connection', () => ({
          antigravityRuntimeStatus: (): Promise<never> =>
            new Promise<never>(() => undefined),
          readAntigravityConnectionEnabled: (): Promise<never> =>
            new Promise<never>(() => undefined),
        }));
        const setup = jest.requireActual<typeof ProviderSetupStatusModule>(
          '../../remote-projection/provider-setup-status',
        );
        const availability = jest.requireActual<
          typeof CursorRuntimeAvailabilityModule
        >('../../cursor/runtime-availability');
        const readiness = (): string | undefined =>
          setup.deriveProviderSetupState({
            available: availability.peekCursorRuntimeAvailability(),
            facts: setup.peekProviderSetupFacts('cursor'),
          });

        statusRead.mockResolvedValue(status(true));
        await setup.primeProviderSetupFacts();
        expect(setup.isProviderSetupWatched()).toBe(true);
        await setup.refreshCursorSetupFacts();
        expect(readiness()).toBe('ready');

        // A failed or cancelled Connect left Cursor off: published at once,
        // with the full scan still stalled.
        statusRead.mockResolvedValue(status(false));
        const beforeFailure = publishes.mock.calls.length;
        await setup.refreshCursorSetupFacts();
        expect(readiness()).toBe('disabled');
        expect(publishes.mock.calls.length).toBeGreaterThan(beforeFailure);

        // Overlapping reads: an older read answering "on" late never
        // overwrites the newer "off".
        statusRead.mockResolvedValue(status(true));
        await setup.refreshCursorSetupFacts();
        expect(readiness()).toBe('ready');
        let answerOld!: (value: CursorConnectionStatus) => void;
        statusRead.mockImplementationOnce(
          () =>
            new Promise<CursorConnectionStatus>((resolve) => {
              answerOld = resolve;
            }),
        );
        statusRead.mockResolvedValueOnce(status(false));
        const older = setup.refreshCursorSetupFacts();
        const newer = setup.refreshCursorSetupFacts();
        await newer;
        expect(readiness()).toBe('disabled');
        const beforeStale = publishes.mock.calls.length;
        answerOld(status(true));
        await older;
        expect(readiness()).toBe('disabled');
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);
        expect(publishes.mock.calls.length).toBe(beforeStale);
        setup.resetProviderSetupFactsForTesting();
      });
    } finally {
      for (const mockedPath of mockedPaths) jest.dontMock(mockedPath);
    }
  });

  it("Remote Control's Cursor readiness follows the daemon's answer, and a failed or disabled read never leaves a stale ready", async () => {
    const statusRead = jest.fn<Promise<CursorConnectionStatus>, [unknown]>();
    // While set, an answer that didn't need the daemon came from main's copy.
    let daemonLost = false;
    const status = (enabled: boolean): CursorConnectionStatus => ({
      supported: true,
      installed: true,
      enabled,
      version: '2026.12.01',
      phase: enabled ? 'connected' : 'idle',
    });
    const mockedPaths = [
      '../../cursor/runtime-status',
      '@canopy/desktop-shared/node/cursor/runtime-metadata',
      '../../services/desktop-session-snapshot-invalidation',
      '../../models/model-registry',
      '../../antigravity/account',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../cursor/runtime-status', () => ({
          cursorConnectionStatus: (
            options: unknown,
          ): Promise<CursorConnectionStatus> => statusRead(options),
          readCursorConnectionStatus: async (
            options: unknown,
          ): Promise<{
            status: CursorConnectionStatus;
            fromDaemon: boolean;
          }> => ({
            status: await statusRead(options),
            fromDaemon: !daemonLost,
          }),
        }));
        jest.doMock(
          '@canopy/desktop-shared/node/cursor/runtime-metadata',
          () => ({
            getCursorRuntimeArtifact: (): object => ({ archiveBytes: 1 }),
          }),
        );
        jest.doMock(
          '../../services/desktop-session-snapshot-invalidation',
          () => ({ requestDesktopSessionSnapshotInvalidation: jest.fn() }),
        );
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock('../../antigravity/account', () => ({
          peekAntigravitySignIn: (): undefined => undefined,
        }));
        const setup = jest.requireActual<typeof ProviderSetupStatusModule>(
          '../../remote-projection/provider-setup-status',
        );
        const availability = jest.requireActual<
          typeof CursorRuntimeAvailabilityModule
        >('../../cursor/runtime-availability');
        const readiness = (): string | undefined =>
          setup.deriveProviderSetupState({
            available: availability.peekCursorRuntimeAvailability(),
            facts: setup.peekProviderSetupFacts('cursor'),
          });

        statusRead.mockResolvedValue(status(true));
        await setup.refreshProviderSetupFacts({ fresh: true });
        expect(readiness()).toBe('ready');
        // Readiness never takes main's local fallback.
        expect(statusRead).toHaveBeenLastCalledWith({ requireDaemon: true });

        statusRead.mockRejectedValue(new Error('daemon unavailable'));
        await setup.refreshProviderSetupFacts({ fresh: true });
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);
        expect(readiness()).toBe('unavailable');

        statusRead.mockResolvedValue(status(true));
        await setup.refreshProviderSetupFacts({ fresh: true });
        expect(readiness()).toBe('ready');
        statusRead.mockResolvedValue(status(false));
        await setup.refreshProviderSetupFacts({ fresh: true });
        expect(readiness()).toBe('disabled');

        // Daemon lost: the strict read fails, then a fallback-capable probe
        // (Settings' status) answers from main's local copy. Cursor stays
        // unavailable for every reader of the cached availability.
        daemonLost = true;
        statusRead.mockImplementation((options) =>
          (options as { requireDaemon?: boolean } | undefined)
            ?.requireDaemon === true
            ? Promise.reject(new Error('daemon unavailable'))
            : Promise.resolve(status(true)),
        );
        await setup.refreshProviderSetupFacts({ fresh: true });
        expect(readiness()).toBe('unavailable');
        await expect(
          availability.probeCursorRuntimeStatus(),
        ).resolves.toMatchObject({ enabled: true });
        expect(availability.peekCursorRuntimeAvailability()).toBe(false);
        await expect(availability.isCursorRuntimeAvailable()).resolves.toBe(
          false,
        );
        expect(readiness()).toBe('unavailable');
      });
    } finally {
      for (const mockedPath of mockedPaths) jest.dontMock(mockedPath);
    }
  });

  it('a pending pre-upgrade Disconnect in the outbox keeps every status read, the pipeline preflight included, disconnected', async () => {
    cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
      Promise.resolve({
        supported: true,
        installed: true,
        enabled: true,
        setupActive: false,
        version: '2026.12.01',
        phase: 'connected',
        archiveBytes: 1024,
      }),
    );
    queuedTurnOff = true;
    await expect(runtimeStatus.cursorConnectionStatus()).resolves.toMatchObject(
      { enabled: false, phase: 'idle' },
    );
    await expect(
      runtimeStatus.readCursorConnectionStatus({ requireDaemon: true }),
    ).resolves.toMatchObject({ status: { enabled: false } });
    // Once it is delivered or superseded, the daemon's answer stands.
    queuedTurnOff = false;
    await expect(runtimeStatus.cursorConnectionStatus()).resolves.toMatchObject(
      { enabled: true, phase: 'connected' },
    );
  });

  it('a cancel before enable is confirmed rejects Connect and turns Cursor off', async () => {
    const controller = new AbortController();
    cursorRoute.answer.set('core.cursor.connection.enable', () => {
      controller.abort();
      return Promise.resolve({ enabled: true, setupActive: false });
    });
    await expect(
      cursor.connectCursor(controller.signal, () => undefined, {}),
    ).rejects.toThrow();
    expect(cursorRoute.sent.map((entry) => entry.operation)).toEqual([
      'core.cursor.connection.setup.reserve',
      'core.cursor.connection.enable',
      'core.cursor.connection.cancel',
      'core.cursor.connection.disconnect',
    ]);
  });

  it('Connect fences queued Disconnect delivery from before setup.reserve until it settles, so an old Disconnect never lands after enable', async () => {
    await cursor.connectCursor(
      new AbortController().signal,
      () => undefined,
      {},
    );
    expect(transitionMarks).toEqual([
      'begin:cursorEnabled@0',
      'end:cursorEnabled@2',
    ]);
    transitionMarks.length = 0;
    cursorRoute.sent.length = 0;
    cursorRoute.answer.set('core.cursor.connection.setup.reserve', () =>
      Promise.reject(new FakeCursorDaemonRefusal('busy')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('busy');
    // A failed setup lifts the fence too.
    expect(transitionMarks).toEqual([
      'begin:cursorEnabled@0',
      'end:cursorEnabled@1',
    ]);
  });

  it('only a confirmed Connect or Disconnect supersedes a queued pre-upgrade Disconnect; a failed setup keeps it', async () => {
    cursorRoute.answer.set('core.cursor.connection.setup.reserve', () =>
      Promise.reject(new FakeCursorDaemonRefusal('busy')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('busy');
    cursorRoute.answer.delete('core.cursor.connection.setup.reserve');
    cursorRoute.answer.set('core.cursor.connection.enable', () =>
      Promise.reject(new Error('enable reply lost')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('enable reply lost');
    expect(supersede).not.toHaveBeenCalled();

    cursorRoute.answer.delete('core.cursor.connection.enable');
    await cursor.connectCursor(
      new AbortController().signal,
      () => undefined,
      {},
    );
    expect(supersede).toHaveBeenCalledTimes(1);
    expect(supersede).toHaveBeenCalledWith('cursorEnabled');

    supersede.mockClear();
    await cursor.disconnectCursor();
    expect(supersede).toHaveBeenCalledWith('cursorEnabled');
  });

  it('cancels the setup when setup.reserve was sent but its reply never confirmed', async () => {
    cursorRoute.answer.set('core.cursor.connection.setup.reserve', () =>
      Promise.reject(new Error('reply lost after send')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('reply lost after send');
    const [reserve] = cursorRoute.sent;
    const setupId = (reserve?.params as { setupId: string } | undefined)
      ?.setupId;
    expect(cursorRoute.sent).toEqual([
      {
        operation: 'core.cursor.connection.setup.reserve',
        params: { setupId },
      },
      { operation: 'core.cursor.connection.cancel', params: { setupId } },
    ]);
    expect(installRuntime).not.toHaveBeenCalled();
  });

  it('cancels the same setup when enable was sent but its reply never confirmed', async () => {
    cursorRoute.answer.set('core.cursor.connection.enable', () =>
      Promise.reject(new Error('enable reply lost')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('enable reply lost');
    const ops = cursorRoute.sent.map((entry) => entry.operation);
    // enable may have committed on a daemon that then restarted and forgot
    // the setup, so after the cancel main also turns cursorEnabled off.
    expect(ops).toEqual([
      'core.cursor.connection.setup.reserve',
      'core.cursor.connection.enable',
      'core.cursor.connection.cancel',
      'core.cursor.connection.disconnect',
    ]);
    const ids = new Set(
      cursorRoute.sent
        .filter(
          (entry) => entry.operation !== 'core.cursor.connection.disconnect',
        )
        .map((entry) => (entry.params as { setupId: string }).setupId),
    );
    expect(ids.size).toBe(1);

    // A refusal means enable wrote nothing: cancel only, no disconnect.
    cursorRoute.sent.length = 0;
    cursorRoute.answer.set('core.cursor.connection.enable', () =>
      Promise.reject(new FakeCursorDaemonRefusal('not reserved')),
    );
    await expect(
      cursor.connectCursor(new AbortController().signal, () => undefined, {}),
    ).rejects.toThrow('not reserved');
    expect(cursorRoute.sent.map((entry) => entry.operation)).toEqual([
      'core.cursor.connection.setup.reserve',
      'core.cursor.connection.enable',
      'core.cursor.connection.cancel',
    ]);
  });

  it("reads runtime status from core-daemon's runtimeStatus.get, and main's read-only view only when nothing could be sent", async () => {
    storedPreferences.cursorEnabled = false;
    cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
      Promise.resolve({
        supported: true,
        installed: true,
        enabled: true,
        setupActive: false,
        version: '2026.12.01',
        phase: 'connected',
        archiveBytes: 1024,
      }),
    );
    await expect(runtimeStatus.cursorConnectionStatus()).resolves.toMatchObject(
      { enabled: true, installed: true, phase: 'connected' },
    );
    expect(cursorRoute.sent).toEqual([
      { operation: 'core.cursor.connection.runtimeStatus.get', params: {} },
    ]);

    // The daemon could not take the call (nothing sent): main's read-only view.
    cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
      Promise.reject(new FakeCursorDaemonUnavailableError('unavailable')),
    );
    storedPreferences.cursorEnabled = true;
    await expect(runtimeStatus.cursorConnectionStatus()).resolves.toMatchObject(
      { enabled: true },
    );
    storedPreferences.cursorEnabled = false;
    await expect(runtimeStatus.cursorConnectionStatus()).resolves.toMatchObject(
      { enabled: false, phase: 'idle' },
    );

    // Any other daemon failure is not papered over with a local read.
    cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
      Promise.reject(new Error('refused')),
    );
    storedPreferences.cursorEnabled = true;
    await expect(runtimeStatus.cursorConnectionStatus()).rejects.toThrow(
      'refused',
    );
  });

  it('routes readCursorAccount to core.cursor.connection.account.get with no local CLI fallback', async () => {
    cursor.invalidateCursorAccountCache();
    cursorRoute.answer.set('core.cursor.connection.account.get', () =>
      Promise.resolve({ account: { email: 'daemon@example.com' } }),
    );
    await expect(
      cursor.readCursorAccount(new AbortController().signal),
    ).resolves.toEqual({ email: 'daemon@example.com' });
    expect(cursorRoute.sent).toEqual([
      { operation: 'core.cursor.connection.account.get', params: {} },
    ]);
    expect(runCli).not.toHaveBeenCalled();
    expect(cursor.peekCursorAccount()).toEqual({ email: 'daemon@example.com' });

    // An unavailable daemon fails closed instead of running main's CLI.
    cursor.invalidateCursorAccountCache();
    cursorRoute.sent.length = 0;
    cursorRoute.answer.set('core.cursor.connection.account.get', () =>
      Promise.reject(new FakeCursorDaemonUnavailableError('unavailable')),
    );
    await expect(
      cursor.readCursorAccount(new AbortController().signal),
    ).rejects.toThrow('unavailable');
    expect(runCli).not.toHaveBeenCalled();
  });

  it('changeCursorAccount stands down daemon probes via accountChange.reserve before logout and releases in finally', async () => {
    cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
      Promise.resolve({
        supported: true,
        installed: true,
        enabled: true,
        setupActive: false,
        version: '2026.12.01',
        phase: 'connected',
        archiveBytes: 1024,
      }),
    );

    // When daemon refuses accountChange.reserve, onBeforeChange and logout never run.
    const onBeforeChange = jest.fn((): Promise<void> => Promise.resolve());
    cursorRoute.answer.set('core.cursor.connection.accountChange.reserve', () =>
      Promise.reject(new FakeCursorDaemonRefusal('busy')),
    );
    await expect(
      cursor.changeCursorAccount(
        new AbortController().signal,
        () => undefined,
        'change',
        onBeforeChange,
      ),
    ).rejects.toThrow('busy');
    expect(onBeforeChange).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
    expect(cursorRoute.sent.map((entry) => entry.operation)).toEqual([
      'core.cursor.connection.runtimeStatus.get',
      'core.cursor.connection.accountChange.reserve',
    ]);

    // When reserve succeeds and logout fails, reserve ran before logout and release runs in finally.
    cursorRoute.sent.length = 0;
    cursorRoute.answer.delete('core.cursor.connection.accountChange.reserve');
    const order: string[] = [];
    cursorRoute.answer.set(
      'core.cursor.connection.accountChange.reserve',
      (params) => {
        order.push('reserve');
        return Promise.resolve({
          changeId: (params as { changeId: string }).changeId,
          setupActive: true,
        });
      },
    );
    cursorRoute.answer.set(
      'core.cursor.connection.accountChange.release',
      () => {
        order.push('release');
        return Promise.resolve({});
      },
    );
    runCli.mockImplementation((_launch: unknown, args: string[]) => {
      order.push(`cli:${args[0] ?? ''}`);
      if (args[0] === 'status') {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            isAuthenticated: true,
            userInfo: { email: 'before@example.com' },
          }),
          stderr: '',
        });
      }
      if (args[0] === 'logout') {
        return Promise.resolve({ code: 1, stdout: '', stderr: 'logout fail' });
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    });
    await expect(
      cursor.changeCursorAccount(
        new AbortController().signal,
        () => undefined,
        'change',
        onBeforeChange,
      ),
    ).rejects.toThrow(/Could not sign out of Cursor/);
    expect(order).toEqual(['reserve', 'cli:status', 'cli:logout', 'release']);
    const reserveCall = cursorRoute.sent.find(
      (entry) =>
        entry.operation === 'core.cursor.connection.accountChange.reserve',
    );
    const releaseCall = cursorRoute.sent.find(
      (entry) =>
        entry.operation === 'core.cursor.connection.accountChange.release',
    );
    expect(reserveCall?.params).toEqual(releaseCall?.params);

    // An unconfirmed reserve reply still releases the same changeId in finally.
    cursorRoute.sent.length = 0;
    cursorRoute.answer.set('core.cursor.connection.accountChange.reserve', () =>
      Promise.reject(new Error('reserve reply lost')),
    );
    await expect(
      cursor.changeCursorAccount(
        new AbortController().signal,
        () => undefined,
        'change',
        onBeforeChange,
      ),
    ).rejects.toThrow('reserve reply lost');
    const unconfirmedReserve = cursorRoute.sent.find(
      (entry) =>
        entry.operation === 'core.cursor.connection.accountChange.reserve',
    );
    const unconfirmedRelease = cursorRoute.sent.find(
      (entry) =>
        entry.operation === 'core.cursor.connection.accountChange.release',
    );
    expect(unconfirmedReserve?.params).toEqual(unconfirmedRelease?.params);
  });

  it('cursor-connection:status, :account, :connect, :cancel and :disconnect reach core.cursor.connection.* through the IPC handlers', async () => {
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const handlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => Promise<unknown>
    >();
    let ipcModule!: typeof CursorIpcModule;
    mockOwnerWindow = {};
    const mocked = [
      '../register',
      '../../observability',
      '../../cursor/models',
      '../../models/model-registry',
      '../../remote-control/host/bridge-window',
      '../../lib/web-contents-send',
      '../../cursor/connection',
      '../../cursor/runtime-status',
      '../../cursor/runtime-availability',
      '../../cursor/sign-in-link',
      '../../remote-projection/provider-setup-status',
    ];
    // Remote Control's Cursor-only refresh never finishes here: Cursor
    // operations must complete anyway, and the full provider scan (which a
    // slow, unrelated provider read can stall) is never what they publish
    // through.
    const readinessRefreshes = jest.fn<Promise<boolean>, [unknown]>(
      () => new Promise<boolean>(() => undefined),
    );
    const fullScans = jest.fn<Promise<boolean>, [unknown]>(
      () => new Promise<boolean>(() => undefined),
    );
    const statusPublishes = jest.fn<void, []>();
    const outcome = (
      pending: Promise<unknown>,
    ): Promise<{ value: unknown } | { error: unknown } | 'still waiting'> =>
      Promise.race([
        pending.then(
          (value: unknown) => ({ value }),
          (error: unknown) => ({ error }),
        ),
        new Promise<'still waiting'>((resolve) =>
          setTimeout(() => resolve('still waiting'), 2_000),
        ),
      ]);
    try {
      // Async, so the handlers' own dynamic imports resolve in this registry
      // too and never leave these mocks behind for later tests.
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): object => ({
            invalidateCursorUsage: (): void => undefined,
            refreshProviderUsage: (): Promise<void> => Promise.resolve(),
          }),
        }));
        jest.doMock('../../cursor/models', () => ({
          invalidateCursorModels: (): Promise<void> => Promise.resolve(),
          listCursorModels: (): Promise<unknown[]> => Promise.resolve([]),
        }));
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: (): void => undefined,
        }));
        jest.doMock('../../remote-control/host/bridge-window', () => ({
          resolveRemoteBridgeSender: (): null => null,
        }));
        jest.doMock('../../lib/web-contents-send', () => ({
          sendToWebContents: (): void => undefined,
        }));
        jest.doMock('../../cursor/connection', () => cursor);
        jest.doMock('../../cursor/runtime-status', () => runtimeStatus);
        jest.doMock('../../cursor/runtime-availability', () => ({
          probeCursorRuntimeStatus: (): Promise<CursorConnectionStatus> =>
            runtimeStatus.cursorConnectionStatus(),
          refreshCursorRuntimeAvailability: (): Promise<boolean> =>
            Promise.resolve(true),
        }));
        jest.doMock('../../cursor/sign-in-link', () => ({
          readCursorSignInOptions: (): object => ({}),
          assertCursorSignInReachable: (): void => undefined,
        }));
        jest.doMock('../../remote-projection/provider-setup-status', () => ({
          isProviderSetupWatched: (): boolean => true,
          refreshProviderSetupFacts: (options: unknown): Promise<boolean> =>
            fullScans(options),
          refreshCursorSetupFacts: (): Promise<boolean> =>
            readinessRefreshes(undefined),
          publishCursorReadinessIfChanged: (): void => statusPublishes(),
        }));
        ipcModule = jest.requireActual<typeof CursorIpcModule>(
          '../cursor-connection',
        );
        ipcModule.registerCursorConnectionHandlers();
        const frame = {};
        const event = {
          sender: {
            id: 7,
            mainFrame: frame,
            isDestroyed: (): boolean => false,
            once: (): void => undefined,
            off: (): void => undefined,
          },
          senderFrame: frame,
        };
        const invoke = (channel: string): Promise<unknown> => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`no handler for ${channel}`);
          return handler(event);
        };
        const operations = (): string[] =>
          cursorRoute.sent.map((entry) => entry.operation);

        cursorRoute.answer.set('core.cursor.connection.runtimeStatus.get', () =>
          Promise.resolve({
            supported: true,
            installed: true,
            enabled: true,
            setupActive: false,
            version: '2026.12.01',
            phase: 'connected',
            archiveBytes: 1024,
          }),
        );
        await expect(
          invoke(IPC_CHANNELS.cursorConnectionStatus),
        ).resolves.toMatchObject({ enabled: true });
        expect(operations()).toEqual([
          'core.cursor.connection.runtimeStatus.get',
        ]);
        // A status read publishes Cursor's readiness if it moved.
        expect(statusPublishes).toHaveBeenCalledTimes(1);

        cursor.invalidateCursorAccountCache();
        cursorRoute.sent.length = 0;
        cursorRoute.answer.set('core.cursor.connection.account.get', () =>
          Promise.resolve({ account: { email: 'ipc@example.com' } }),
        );
        await expect(
          invoke(IPC_CHANNELS.cursorConnectionAccount),
        ).resolves.toEqual({ email: 'ipc@example.com' });
        expect(operations()).toEqual(['core.cursor.connection.account.get']);

        cursorRoute.sent.length = 0;
        expect(
          await outcome(invoke(IPC_CHANNELS.cursorConnectionConnect)),
        ).toMatchObject({ value: { enabled: true, phase: 'connected' } });
        expect(operations()).toEqual([
          'core.cursor.connection.setup.reserve',
          'core.cursor.connection.enable',
        ]);
        // Remote Control's readiness follows every state change.
        expect(readinessRefreshes).toHaveBeenCalledTimes(1);
        expect(fullScans).not.toHaveBeenCalled();

        // Cancel while install runs releases the daemon reservation.
        cursorRoute.sent.length = 0;
        installRuntime.mockImplementationOnce(
          (signal: unknown) =>
            new Promise((_resolve, reject) => {
              (signal as AbortSignal).addEventListener('abort', () =>
                reject(new Error('aborted')),
              );
            }),
        );
        const connecting = invoke(IPC_CHANNELS.cursorConnectionConnect);
        while (!operations().includes('core.cursor.connection.setup.reserve'))
          await new Promise((resolve) => setTimeout(resolve, 1));
        await new Promise((resolve) => setTimeout(resolve, 1));
        expect(
          await outcome(invoke(IPC_CHANNELS.cursorConnectionCancel)),
        ).toEqual({ value: undefined });
        expect(await outcome(connecting)).toMatchObject({
          error: expect.any(Error) as unknown,
        });
        expect(operations()).toEqual([
          'core.cursor.connection.setup.reserve',
          'core.cursor.connection.cancel',
        ]);
        // A failed setup changed state too (reserve turned Cursor off).
        expect(readinessRefreshes).toHaveBeenCalledTimes(2);

        cursorRoute.sent.length = 0;
        expect(
          await outcome(invoke(IPC_CHANNELS.cursorConnectionDisconnect)),
        ).toEqual({ value: undefined });
        expect(operations()).toEqual(['core.cursor.connection.disconnect']);
        expect(readinessRefreshes).toHaveBeenCalledTimes(3);
        expect(fullScans).not.toHaveBeenCalled();
      });
    } finally {
      for (const mockedPath of mocked) jest.dontMock(mockedPath);
      mockOwnerWindow = null;
    }
  });

  it('disconnects on the daemon after revoking delegations and writes no cursorEnabled locally', async () => {
    const generation = cursor.getCursorAccountGeneration();
    await cursor.disconnectCursor();
    expect(revoke).toHaveBeenCalledWith('cursor');
    expect(cursorRoute.sent).toEqual([
      { operation: 'core.cursor.connection.disconnect', params: {} },
    ]);
    expect(cursorPreferenceWrites).toEqual([{ cursorAgentPath: '' }]);
    expect(cursor.getCursorAccountGeneration()).toBeGreaterThan(generation);
    expect(cursor.peekCursorAccount()).toBeUndefined();
  });

  it('does not swallow cancel when the daemon health latch is set and bounds hung daemon waits', async () => {
    const instructionMock = jest.fn().mockResolvedValue({});
    const getConnMock = jest.fn().mockResolvedValue({
      client: {
        manifest: { has: () => true },
        signal: new AbortController().signal,
        query: jest.fn(),
        instruction: instructionMock,
      },
    });
    const { getDataDir } = await import('../../lib/paths');
    let route!: typeof DaemonCursorRouteModule;
    const useSharedImports = shareRouteImports();
    try {
      jest.isolateModules(() => {
        useSharedImports();
        jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            isLatched: () => boolean;
            setConsumerEnabled: () => void;
            noteFallback: () => void;
          } => ({
            isLatched: (): boolean => true,
            setConsumerEnabled: (): void => undefined,
            noteFallback: (): void => undefined,
          }),
        }));
        jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonFilesContext: (): Promise<{
            authorityId: string;
            canonicalDataRoot: string;
          }> =>
            Promise.resolve({
              authorityId: 'a',
              canonicalDataRoot: getDataDir(),
            }),
          getElectronDaemonConnections: (): { get: typeof getConnMock } => ({
            get: getConnMock,
          }),
        }));
        route = jest.requireActual<typeof DaemonCursorRouteModule>(
          '../../cursor/daemon-cursor-route',
        );
      });
    } finally {
      for (const mockedPath of [
        '../../canopy-runtime/electron-daemon-health',
        '../../canopy-runtime/electron-daemon-access',
        ...ROUTE_SHARED_IMPORTS,
      ])
        jest.dontMock(mockedPath);
    }

    // Reserve fails closed while latched.
    await expect(
      route.instructCursorConnectionOnDaemon(
        'core.cursor.connection.setup.reserve',
        { setupId: 'latched-1' },
      ),
    ).rejects.toThrow(route.CursorDaemonUnavailableError);
    expect(instructionMock).not.toHaveBeenCalled();

    // Cancel still reaches the daemon even while the health latch is set.
    await expect(
      route.instructCursorConnectionOnDaemon('core.cursor.connection.cancel', {
        setupId: 'latched-1',
      }),
    ).resolves.toEqual({});
    expect(instructionMock).toHaveBeenCalledWith(
      'core.cursor.connection.cancel',
      { setupId: 'latched-1' },
      expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
    );

    // A hung daemon RPC is bounded by timeoutMs rather than waiting forever.
    instructionMock.mockImplementationOnce(
      (_op: string, _params: unknown, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const reason: unknown = opts.signal?.reason;
            reject(reason instanceof Error ? reason : new Error('aborted'));
          });
        }),
    );
    await expect(
      route.instructCursorConnectionOnDaemon(
        'core.cursor.connection.cancel',
        { setupId: 'hung-1' },
        { timeoutMs: 25 },
      ),
    ).rejects.toThrow(route.CursorDaemonUnconfirmedError);
  });

  it('shares one daemon session across overlapping calls and bounds a hung context lookup', async () => {
    const { getDataDir } = await import('../../lib/paths');
    const owners: AbortSignal[] = [];
    let releaseStatus!: () => void;
    const query = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseStatus = (): void =>
            resolve({
              supported: true,
              installed: false,
              enabled: false,
              setupActive: false,
              version: '2026.12.01',
              phase: 'idle',
            });
        }),
    );
    const instruction = jest.fn().mockResolvedValue({});
    const getConn = jest.fn((_caller: unknown, ownerSignal: AbortSignal) => {
      owners.push(ownerSignal);
      return Promise.resolve({
        client: {
          manifest: { has: (): boolean => true },
          signal: new AbortController().signal,
          query,
          instruction,
        },
      });
    });
    let context: () => Promise<{
      authorityId: string;
      canonicalDataRoot: string;
    }> = () =>
      Promise.resolve({ authorityId: 'a', canonicalDataRoot: getDataDir() });
    let route!: typeof DaemonCursorRouteModule;
    const useSharedImports = shareRouteImports();
    try {
      jest.isolateModules(() => {
        useSharedImports();
        jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            isLatched: () => boolean;
            setConsumerEnabled: () => void;
            noteFallback: () => void;
          } => ({
            isLatched: (): boolean => false,
            setConsumerEnabled: (): void => undefined,
            noteFallback: (): void => undefined,
          }),
        }));
        jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonFilesContext: (): Promise<{
            authorityId: string;
            canonicalDataRoot: string;
          }> => context(),
          getElectronDaemonConnections: (): { get: typeof getConn } => ({
            get: getConn,
          }),
        }));
        route = jest.requireActual<typeof DaemonCursorRouteModule>(
          '../../cursor/daemon-cursor-route',
        );
      });
    } finally {
      for (const mockedPath of [
        '../../canopy-runtime/electron-daemon-health',
        '../../canopy-runtime/electron-daemon-access',
        ...ROUTE_SHARED_IMPORTS,
      ])
        jest.dontMock(mockedPath);
    }

    // runtimeStatus.get is still in flight when setup.reserve starts: both use
    // the one long-lived session owner, so neither closes the other's session.
    const status = route.queryCursorConnectionOnDaemon(
      'core.cursor.connection.runtimeStatus.get',
      {},
    );
    await expect(
      route.instructCursorConnectionOnDaemon(
        'core.cursor.connection.setup.reserve',
        { setupId: 'overlap-1' },
      ),
    ).resolves.toEqual({});
    releaseStatus();
    await expect(status).resolves.toEqual({
      supported: true,
      installed: false,
      enabled: false,
      setupActive: false,
      version: '2026.12.01',
      phase: 'idle',
    });
    expect(owners).toHaveLength(2);
    expect(owners[0]).toBe(owners[1]);
    expect(owners[0]?.aborted).toBe(false);

    // A context lookup that never settles is cut off by the call deadline,
    // before anything is sent, cancel included.
    context = (): Promise<never> => new Promise<never>(() => undefined);
    const sentBefore = instruction.mock.calls.length;
    const outcome = await Promise.race([
      route.cancelCursorSetupOnDaemon('hung-context', { timeoutMs: 25 }).then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise((resolve) =>
        setTimeout(() => resolve('still waiting'), 2_000),
      ),
    ]);
    expect(outcome).toBeInstanceOf(route.CursorDaemonUnavailableError);
    expect(instruction.mock.calls.length).toBe(sentBefore);
  });

  it('stops main model discovery on quit (shutdownCursorConnections)', async () => {
    const invalidateCursorModels = jest.fn().mockResolvedValue(undefined);
    const invalidateCursorUsage = jest.fn();
    let ipcModule!: typeof CursorIpcModule;
    try {
      jest.isolateModules(() => {
        jest.doMock('../../cursor/models', () => ({
          invalidateCursorModels,
        }));
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): {
            invalidateCursorUsage: typeof invalidateCursorUsage;
          } => ({ invalidateCursorUsage }),
        }));
        ipcModule = jest.requireActual<typeof CursorIpcModule>(
          '../cursor-connection',
        );
      });
      await ipcModule.shutdownCursorConnections();
      expect(invalidateCursorUsage).toHaveBeenCalledTimes(1);
      expect(invalidateCursorModels).toHaveBeenCalledTimes(1);
    } finally {
      for (const mockedPath of ['../../cursor/models', '../../observability'])
        jest.dontMock(mockedPath);
    }
  });

  it('checks win32 system hooks under the trusted host ProgramData, never a workspace-merged one, and pins it in the child env', async () => {
    const { prepareCursorRuntimeEnvironment, prepareCursorStepEnvironment } =
      await import('@canopy/desktop-shared/node/cursor/runtime-environment');
    const root = await mkdtemp(path.join(tmpdir(), 'cursor-win32-hooks-'));
    const hostKeys = Object.keys(process.env).filter(
      (key) => key.toUpperCase() === 'PROGRAMDATA',
    );
    const saved = hostKeys.map((key) => [key, process.env[key]] as const);
    try {
      const programData = path.join(root, 'program-data');
      const empty = path.join(root, 'empty-program-data');
      await mkdir(path.join(programData, 'Cursor'), { recursive: true });
      await mkdir(empty, { recursive: true });
      await writeFile(
        path.join(programData, 'Cursor', 'hooks.json'),
        '{}',
        'utf8',
      );
      for (const key of hostKeys) delete process.env[key];
      process.env.ProgramData = programData;

      // A workspace variable merged into base cannot move the check away
      // from the host's machine-admin hooks, in any letter case.
      for (const override of [
        { PROGRAMDATA: empty },
        { ProgramData: empty },
        { programdata: empty },
      ])
        await expect(
          prepareCursorRuntimeEnvironment(
            path.join(root, 'state'),
            override,
            'win32',
          ),
        ).rejects.toThrow(/system-wide Cursor hooks/);

      // With no hooks on the host, the child gets exactly the host value.
      process.env.ProgramData = empty;
      const env = await prepareCursorRuntimeEnvironment(
        path.join(root, 'state'),
        { PROGRAMDATA: programData, programdata: programData },
        'win32',
      );
      expect(
        Object.entries(env).filter(
          ([key]) => key.toUpperCase() === 'PROGRAMDATA',
        ),
      ).toEqual([['ProgramData', empty]]);

      // A pipeline step's own ProgramData is stripped as before.
      const stepEnv = await prepareCursorStepEnvironment(
        path.join(root, 'step-state'),
        {},
        { PROGRAMDATA: programData, FOO: 'bar' },
      );
      expect(stepEnv.FOO).toBe('bar');
      expect(stepEnv.PROGRAMDATA).toBeUndefined();
    } finally {
      for (const key of Object.keys(process.env))
        if (key.toUpperCase() === 'PROGRAMDATA') delete process.env[key];
      for (const [key, value] of saved)
        if (value !== undefined) process.env[key] = value;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('strips pre-upgrade cursorEnabled from persisted preference outbox entries on load', async () => {
    await withDaemonPreferences(async ({ sends, restart, drain }) => {
      const outboxFile = path.join(
        path.dirname(mockPreferencesFilePath),
        'preference-outbox.json',
      );
      await writeFile(
        outboxFile,
        JSON.stringify({
          version: 1,
          producer: 'electron_main',
          revocations: [],
          entries: [
            {
              route: 'internal',
              patch: { cursorEnabled: true, cursorAgentPath: '/custom/cursor' },
            },
            {
              route: 'internal',
              patch: { cursorEnabled: false },
            },
          ],
        }),
        'utf8',
      );
      restart();
      await drain();
      const after = await readPreferencesFile();
      expect(after.cursorEnabled).not.toBe(true);
      expect(sends.length).toBeGreaterThan(0);
      for (const sent of sends) {
        expect(sent.patch).not.toHaveProperty('cursorEnabled');
      }
    });
  });

  it('a pre-upgrade queued Disconnect survives the strip and reaches core.cursor.connection.disconnect once the daemon takes it', async () => {
    const calls: string[] = [];
    // What the next Cursor call does: never answers, refuses, or succeeds.
    let mode: 'unavailable' | 'refused' | 'held' | 'stall' | 'ok' =
      'unavailable';
    let releaseStall: (() => void) | undefined;
    class UnavailableNow extends Error {}
    class RefusedNow extends Error {
      constructor(readonly refusalKind: string) {
        super('refused');
      }
    }
    jest.doMock('../../cursor/daemon-cursor-route', () => ({
      CursorDaemonUnavailableError: UnavailableNow,
      CursorDaemonRefusal: RefusedNow,
      instructCursorConnectionOnDaemon: (
        operation: string,
      ): Promise<object> => {
        calls.push(operation);
        const ok = { enabled: false, setupActive: false };
        if (mode === 'unavailable') return Promise.reject(new UnavailableNow());
        if (mode === 'refused')
          return Promise.reject(new RefusedNow('failed_precondition'));
        if (mode === 'held')
          return Promise.reject(new RefusedNow('unavailable'));
        if (mode === 'stall')
          return new Promise((resolve) => {
            releaseStall = (): void => resolve(ok);
          });
        return Promise.resolve(ok);
      },
    }));
    const until = async (done: () => Promise<boolean>): Promise<void> => {
      for (let tries = 0; tries < 400 && !(await done()); tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await done()).toBe(true);
    };
    try {
      await withDaemonPreferences(
        async ({ sends, restart, drain, pending }) => {
          const outboxFile = path.join(
            path.dirname(mockPreferencesFilePath),
            'preference-outbox.json',
          );
          const queue = async (
            entries: Array<Record<string, unknown>>,
          ): Promise<void> => {
            await writeFile(
              outboxFile,
              JSON.stringify({
                version: 1,
                producer: 'electron_main',
                revocations: [],
                entries: entries.map((patch) => ({ route: 'internal', patch })),
              }),
              'utf8',
            );
            restart();
          };
          const onDisk = async (): Promise<unknown> =>
            JSON.parse(await readFile(outboxFile, 'utf8').catch(() => 'null'));
          const kept = async (): Promise<boolean> => {
            const file = (await onDisk()) as {
              daemonOwnedRestrictions?: Record<string, unknown>;
            } | null;
            return file?.daemonOwnedRestrictions?.cursorEnabled === false;
          };
          const attempt = async (): Promise<void> => {
            const before = calls.length;
            await drain();
            await until(() => Promise.resolve(calls.length > before));
            // Let the settled call's outcome land before reading the disk.
            await new Promise((resolve) => setTimeout(resolve, 20));
          };

          // Connected, then disconnected, both still queued at upgrade.
          await queue([
            { cursorEnabled: true, cursorAgentPath: '/custom/cursor' },
            { cursorEnabled: false },
          ]);
          // Nothing could be sent, a held write, and a plain refusal all keep
          // it: none of them is a newer transition.
          for (const next of ['unavailable', 'held', 'refused'] as const) {
            mode = next;
            await attempt();
            expect(await kept()).toBe(true);
            expect(pending()).toBe(0);
          }
          for (const sent of sends)
            expect(sent.patch).not.toHaveProperty('cursorEnabled');

          // While it is queued, readiness reads it as pending.
          expect(hasQueuedDaemonOwnedTurnOff('cursorEnabled')).toBe(true);

          // A stalled Cursor call never holds a document save back.
          mode = 'stall';
          const before = sends.length;
          await drain();
          await until(() => Promise.resolve(releaseStall !== undefined));
          await savePreferencesPatch({ disabledPipelineIds: ['cursor-held'] });
          expect(sends.length).toBe(before + 1);
          expect(pending()).toBe(0);
          expect(await kept()).toBe(true);
          // Once it lands, the restriction is done.
          releaseStall?.();
          await until(async () => (await onDisk()) === null);
          expect(calls.at(-1)).toBe('core.cursor.connection.disconnect');
          expect(hasQueuedDaemonOwnedTurnOff('cursorEnabled')).toBe(false);

          // A disposed outbox runs no follow-up pass and writes nothing: a
          // second request latched during a stalled send dies with it.
          mode = 'stall';
          releaseStall = undefined;
          await queue([{ cursorEnabled: false }]);
          await drain();
          await until(() => Promise.resolve(releaseStall !== undefined));
          const stalledCalls = calls.length;
          await drain();
          restart();
          mode = 'ok';
          (releaseStall as (() => void) | undefined)?.();
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(calls.length).toBe(stalledCalls);
          expect(await kept()).toBe(true);
          await drain();
          await until(async () => (await onDisk()) === null);

          // A live Connect fences delivery: it waits for a Disconnect already
          // sent, and nothing more is sent until it ends.
          mode = 'stall';
          releaseStall = undefined;
          await queue([{ cursorEnabled: false }]);
          await drain();
          await until(() => Promise.resolve(releaseStall !== undefined));
          let fenced = false;
          const fencing = beginDaemonOwnedTransition('cursorEnabled').then(
            (end) => {
              fenced = true;
              return end;
            },
          );
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(fenced).toBe(false);
          // Reassigned by the mocked call, which control flow can't see.
          (releaseStall as (() => void) | undefined)?.();
          const endTransition = await fencing;
          await until(async () => (await onDisk()) === null);
          mode = 'ok';
          await queue([{ cursorEnabled: false }]);
          const fencedCalls = calls.length;
          await drain();
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(calls.length).toBe(fencedCalls);
          expect(await kept()).toBe(true);
          // Releasing the fence (a Connect that failed before reserve) sends
          // the still-queued Disconnect by itself: no save or reconnect drain
          // has to come along for it.
          endTransition();
          await until(async () => (await onDisk()) === null);
          expect(calls.length).toBe(fencedCalls + 1);
          expect(calls.at(-1)).toBe('core.cursor.connection.disconnect');

          // A newer Cursor transition in this run supersedes it: dropped from
          // disk at once and never sent.
          mode = 'ok';
          await queue([{ cursorEnabled: false }]);
          await supersedeQueuedDaemonOwnedTurnOff('cursorEnabled');
          expect(await onDisk()).toBeNull();
          const sentBefore = calls.length;
          await drain();
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(calls.length).toBe(sentBefore);

          // A queued Connect after the Disconnect is a widening: dropped, no call.
          await queue([{ cursorEnabled: false }, { cursorEnabled: true }]);
          await drain();
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(calls.length).toBe(sentBefore);
          expect(await onDisk()).toBeNull();
        },
      );
    } finally {
      jest.dontMock('../../cursor/daemon-cursor-route');
    }
  });
});

describe('workflow enablement recovery under the daemon-owned port (CAN-8422)', () => {
  it('applies when the chain is unbroken, sending the precondition for the daemon to judge', async () => {
    await withDaemonPreferences(async ({ other, sends }) => {
      await other({ disabledPipelineIds: ['wf'] });
      await readPreferencesFile();
      const expected = await expectedNow();
      const result = await updatePipelineEnabledIfChainUnbroken(
        'wf',
        true,
        expected,
      );
      expect(result).toMatchObject({ applied: true, currentEnabled: true });
      expect(await storedDisabledPipelineIds()).toEqual([]);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.expectedEnablement).toEqual(expected);
    });
  });

  it('a Disable committed after the pre-check sticks: the re-run on the newer document is refused in the commit', async () => {
    await withDaemonPreferences(async ({ other, sends }) => {
      await other({ disabledPipelineIds: [] });
      await readPreferencesFile();
      const expected = await expectedNow();
      // Another client disables the workflow once the store's own pre-check
      // passed; the client's cached read is now stale.
      mockSelected.beforeUpdate = async (): Promise<void> => {
        await other({ disabledPipelineIds: ['wf'] });
      };
      const result = await updatePipelineEnabledIfChainUnbroken(
        'wf',
        true,
        expected,
      );
      expect(result).toEqual({ applied: false, currentEnabled: false });
      expect(await storedDisabledPipelineIds()).toEqual(['wf']);
      expect(sends.length).toBeGreaterThan(0);
      for (const sent of sends)
        expect(sent.expectedEnablement).toEqual(expected);
    });
  });

  it('a Disable that lands between the read and the send sticks through a revision-conflict retry', async () => {
    await withDaemonPreferences(async ({ other, sends, state }) => {
      await other({ disabledPipelineIds: ['wf'] });
      await readPreferencesFile();
      const expected = await expectedNow();
      state.beforeSend = async (): Promise<void> => {
        await other({ disabledPipelineIds: ['wf', 'other'] });
      };
      const result = await updatePipelineEnabledIfChainUnbroken(
        'wf',
        true,
        expected,
      );
      expect(result).toEqual({ applied: false, currentEnabled: false });
      expect(await storedDisabledPipelineIds()).toEqual(['wf', 'other']);
      // The first send met a revision conflict; the retry carried the same
      // precondition and the daemon refused it.
      expect(sends).toHaveLength(2);
      for (const sent of sends)
        expect(sent.expectedEnablement).toEqual(expected);
    });
  });

  it('re-enable then Disable by another client leaves the revision unchanged, and the daemon still refuses', async () => {
    await withDaemonPreferences(async ({ other, sends, state }) => {
      await other({ disabledPipelineIds: ['wf'] });
      await readPreferencesFile();
      const expected = await expectedNow();
      // Same content, same revision: only the chain shows the Disable.
      state.beforeSend = async (): Promise<void> => {
        await other({ disabledPipelineIds: [] });
        await other({ disabledPipelineIds: ['wf'] });
      };
      const result = await updatePipelineEnabledIfChainUnbroken(
        'wf',
        true,
        expected,
      );
      expect(result).toEqual({ applied: false, currentEnabled: false });
      expect(await storedDisabledPipelineIds()).toEqual(['wf']);
      expect(sends).toHaveLength(1);
    });
  });

  it('with the daemon down the save is never queued, so a later Disable is not replayed over', async () => {
    await withDaemonPreferences(
      async ({ other, sends, state, pending, drain }) => {
        await other({ disabledPipelineIds: ['wf'] });
        await readPreferencesFile();
        const expected = await expectedNow();
        state.down = true;
        await expect(
          updatePipelineEnabledIfChainUnbroken('wf', true, expected),
        ).rejects.toBeInstanceOf(PreferenceOutboxConditionalSaveUnsentError);
        expect(pending()).toBe(0);
        state.down = false;
        // Meanwhile the member enables the workflow and disables it again.
        await other({ disabledPipelineIds: [] });
        await other({ disabledPipelineIds: ['wf'] });
        await drain();
        expect(sends).toEqual([]);
        expect(await storedDisabledPipelineIds()).toEqual(['wf']);
        // Recovery tries again later: the daemon judges the chain afresh.
        await expect(
          updatePipelineEnabledIfChainUnbroken('wf', true, expected),
        ).resolves.toEqual({ applied: false, currentEnabled: false });
        expect(await storedDisabledPipelineIds()).toEqual(['wf']);
      },
    );
  });
});

describe('conditional namespace saves under the daemon-owned port (CAN-8422)', () => {
  const context: CanopyHandlerContext = {
    requestId: 'conditional-namespace',
    caller: {
      principalId: 'electron-main',
      clientInstanceId: 'electron-main',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [],
    },
    metadata: {},
    signal: new AbortController().signal,
  };

  function namespaceHandlers(): {
    get: NonNullable<
      NonNullable<
        ReturnType<typeof createCoreConfigAdapter>['queries']
      >['core.config.get']
    >;
    update: NonNullable<
      NonNullable<
        ReturnType<typeof createCoreConfigAdapter>['instructions']
      >['core.config.update']
    >;
  } {
    const adapter = createCoreConfigAdapter();
    const get = adapter.queries?.['core.config.get'];
    const update = adapter.instructions?.['core.config.update'];
    if (!get || !update) throw new Error('config namespace handlers missing');
    return { get, update };
  }

  it('reconnect never replays a conditional namespace patch over an intervening write', async () => {
    await withDaemonPreferences(
      async ({ other, state, pending, drain, sends }) => {
        const { get, update } = namespaceHandlers();
        await other({ claudeMaxTurns: 20 });
        const before = await get({ namespace: 'agent', scope: {} }, context);
        const params = {
          namespace: 'agent' as const,
          patch: { claudeMaxTurns: 30 },
          expectedRevision: before.revision,
          _meta: { idempotencyKey: randomUUID() },
        };
        state.down = true;
        let unsent: unknown;
        try {
          await update(params, context);
        } catch (error) {
          unsent = error;
        }
        state.down = false;
        await other({ claudeMaxTurns: 40 });
        await drain();
        // This is the regression: an offline CAS must never become a blind
        // patch that replaces the concurrent client's authoritative value.
        expect(
          (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
        ).toBe(40);
        expect(unsent).toBeInstanceOf(
          PreferenceOutboxConditionalSaveUnsentError,
        );
        expect(pending()).toBe(0);
        expect(sends).toEqual([]);
        await expect(update(params, context)).rejects.toMatchObject({
          payload: { code: 'core.config.revisionConflict' },
        });
        expect(
          (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
        ).toBe(40);
      },
    );
  });

  it('an intervening live commit conflicts when the daemon client retries the namespace updater', async () => {
    await withDaemonPreferences(async ({ other, state, pending, sends }) => {
      const { get, update } = namespaceHandlers();
      await other({ claudeMaxTurns: 20 });
      const before = await get({ namespace: 'agent', scope: {} }, context);
      state.beforeSend = async (): Promise<void> => {
        await other({ claudeMaxTurns: 40 });
      };
      await expect(
        update(
          {
            namespace: 'agent',
            patch: { claudeMaxTurns: 30 },
            expectedRevision: before.revision,
            _meta: { idempotencyKey: randomUUID() },
          },
          context,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.config.revisionConflict' },
      });
      expect(
        (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
      ).toBe(40);
      expect(pending()).toBe(0);
      expect(sends).toHaveLength(1);
    });
  });
});

describe('conditional privacy restrictions under the daemon-owned port (CAN-8422)', () => {
  it.each([
    { restartAfterFailure: false, withdrawConsent: false },
    { restartAfterFailure: true, withdrawConsent: false },
    { restartAfterFailure: false, withdrawConsent: true },
    { restartAfterFailure: true, withdrawConsent: true },
  ])(
    'retains the denial after an uncertain save and another privacy commit: %j',
    async ({ restartAfterFailure, withdrawConsent }) => {
      await withDaemonPreferences(
        async ({ other, state, authority, restart, sends }) => {
          const acceptedAt = new Date().toISOString();
          const choices = {
            ...DESKTOP_PREFERENCES_CODEC.defaults.usageData,
            productAnalytics: true,
            errorReports: true,
          };
          await other({
            usageData: choices,
            legalConsentAcceptedAt: acceptedAt,
            claudeMaxTurns: 20,
          });
          await readPreferencesFile();
          const initial = authority();
          if (initial === null) throw new Error('host authority missing');
          const target = usageDataTargetOf(initial);
          __resetUsageDataPolicyForTests({
            preferences: target.usageData,
            consent: target.consent,
          });
          const unregister = registerHostAuthoritySource(authority);
          followHostAuthority(target);
          const denied = (): boolean =>
            withdrawConsent
              ? getUsageDataPolicy().isConsentPending()
              : !getUsageDataPolicy().getUsageDataPolicySnapshot().preferences
                  .productAnalytics;
          try {
            expect(denied()).toBe(false);
            state.beforeSend = (): Promise<void> => {
              // Main denies in its real beforeSave hook, before delivery. Use
              // the same policy functions at this in-memory transport seam.
              if (withdrawConsent) withdrawStoredUsageDataConsent();
              else denyStoredUsageData(['productAnalytics']);
              return Promise.reject(new CanopyOutcomeUnknownError());
            };
            await expect(
              savePreferencesPatch(
                {
                  claudeMaxTurns: 30,
                  ...(withdrawConsent
                    ? { legalConsentAcceptedAt: undefined }
                    : { usageData: { productAnalytics: false } }),
                },
                undefined,
                () => undefined,
              ),
            ).rejects.toBeInstanceOf(DaemonPreferencesSendInDoubtError);
            expect(denied()).toBe(true);
            // A precondition's unrelated keys must never become blind replay.
            expect(
              (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
            ).toBe(20);
            if (restartAfterFailure) {
              restart();
              await readPreferencesFile();
              expect(denied()).toBe(true);
            }
            await savePreferencesPatch(
              { usageData: { errorReports: false } },
              undefined,
              () => undefined,
            );
            expect(denied()).toBe(true);
            expect(
              (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
            ).toBe(20);
            expect(
              sends.every((sent) => sent.patch.claudeMaxTurns === undefined),
            ).toBe(true);
            // Only an explicit, acknowledged opt-in may lift this denial.
            await savePreferencesPatch(
              withdrawConsent
                ? { legalConsentAcceptedAt: new Date().toISOString() }
                : { usageData: { productAnalytics: true } },
              undefined,
              () => undefined,
            );
            expect(denied()).toBe(false);
          } finally {
            unregister();
            __resetUsageDataPolicyForTests();
          }
        },
      );
    },
  );
});

it('does not reassert an unchanged denial from an unrelated conditional save over a later explicit opt-in', async () => {
  await withDaemonPreferences(async ({ other, state, authority }) => {
    await other({
      usageData: {
        ...DESKTOP_PREFERENCES_CODEC.defaults.usageData,
        productAnalytics: false,
        errorReports: true,
      },
      legalConsentAcceptedAt: new Date().toISOString(),
      claudeMaxTurns: 20,
    });
    await readPreferencesFile();
    const initial = authority();
    if (initial === null) throw new Error('host authority missing');
    const target = usageDataTargetOf(initial);
    __resetUsageDataPolicyForTests({
      preferences: target.usageData,
      consent: target.consent,
    });
    const unregister = registerHostAuthoritySource(authority);
    followHostAuthority(target);
    try {
      state.beforeSend = async (): Promise<void> => {
        // A later explicit privacy choice, while this unrelated agent save
        // still predicts the old document with analytics already disabled.
        await other({ usageData: { productAnalytics: true } });
        throw new CanopyOutcomeUnknownError();
      };
      await expect(
        savePreferencesPatch(
          { claudeMaxTurns: 30 },
          undefined,
          () => undefined,
        ),
      ).rejects.toBeInstanceOf(DaemonPreferencesSendInDoubtError);
      await savePreferencesPatch(
        { usageData: { errorReports: false } },
        undefined,
        () => undefined,
      );
      expect(
        getUsageDataPolicy().getUsageDataPolicySnapshot().preferences
          .productAnalytics,
      ).toBe(true);
      expect(
        (await readPreferencesRecord('preferences.json'))?.claudeMaxTurns,
      ).toBe(20);
    } finally {
      unregister();
      __resetUsageDataPolicyForTests();
    }
  });
});

it.each([{ withdrawConsent: false }, { withdrawConsent: true }])(
  'a failed conditional save never replays a restriction its own drain already sent over a later opt-in: %j',
  async ({ withdrawConsent }) => {
    await withDaemonPreferences(
      async ({ other, state, authority, pending, drain }) => {
        await other({
          usageData: {
            ...DESKTOP_PREFERENCES_CODEC.defaults.usageData,
            productAnalytics: true,
            errorReports: true,
          },
          legalConsentAcceptedAt: new Date().toISOString(),
          claudeMaxTurns: 20,
        });
        await readPreferencesFile();
        const initial = authority();
        if (initial === null) throw new Error('host authority missing');
        const target = usageDataTargetOf(initial);
        __resetUsageDataPolicyForTests({
          preferences: target.usageData,
          consent: target.consent,
        });
        const unregister = registerHostAuthoritySource(authority);
        followHostAuthority(target);
        const denied = (): boolean =>
          withdrawConsent
            ? getUsageDataPolicy().isConsentPending()
            : !getUsageDataPolicy().getUsageDataPolicySnapshot().preferences
                .productAnalytics;
        try {
          // The restriction is queued while the daemon is down.
          state.down = true;
          await savePreferencesPatch(
            withdrawConsent
              ? { legalConsentAcceptedAt: undefined }
              : { usageData: { productAnalytics: false } },
          );
          expect(pending()).toBeGreaterThan(0);
          expect(denied()).toBe(true);
          state.down = false;
          // A conditional save (a precondition) drains the queue first (acknowledged), then
          // its own send is lost.
          state.beforeSend = (): Promise<void> => {
            state.beforeSend = (): Promise<void> =>
              Promise.reject(new CanopyOutcomeUnknownError());
            return Promise.resolve();
          };
          await expect(
            savePreferencesPatch(
              { claudeMaxTurns: 30 },
              undefined,
              () => undefined,
            ),
          ).rejects.toBeInstanceOf(DaemonPreferencesSendInDoubtError);
          // Nothing of the drained restriction is held again.
          expect(pending()).toBe(0);
          // Another client opts in again; a later drain must not undo it.
          await other(
            withdrawConsent
              ? { legalConsentAcceptedAt: new Date().toISOString() }
              : { usageData: { productAnalytics: true } },
          );
          await drain();
          await savePreferencesPatch({ usageData: { errorReports: false } });
          expect(denied()).toBe(false);
          const stored = await readPreferencesRecord('preferences.json');
          if (withdrawConsent)
            expect(stored?.legalConsentAcceptedAt).toEqual(expect.any(String));
          else
            expect(stored?.usageData).toMatchObject({ productAnalytics: true });
        } finally {
          unregister();
          __resetUsageDataPolicyForTests();
        }
      },
    );
  },
);

describe('serialized authority reads under the daemon-owned port (CAN-9909)', () => {
  it('reads authority inside runSerialized without waiting on its own queue slot', async () => {
    await withDaemonPreferences(async () => {
      const port = mockSelected.port;
      if (!port) throw new Error('daemon-owned port missing');
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<'stalled'>((resolve) => {
        timer = setTimeout(() => resolve('stalled'), 5_000);
      });
      try {
        const result = await Promise.race([
          port.runSerialized(
            async (readAuthority) => (await readAuthority()).authority,
          ),
          stalled,
        ]);
        expect(result).not.toBe('stalled');
      } finally {
        clearTimeout(timer);
      }
    });
  });
});

describe('a daemon commit inside the serialized slot is adopted before it releases (CAN-9909)', () => {
  it('never serves a removed global allow rule from the cached snapshot after the slot settles', async () => {
    await withDaemonPreferences(async (daemon) => {
      const allow = {
        id: 'adopt-allow-1',
        behavior: 'allow',
        target: { kind: 'command', pattern: 'adopt *' },
        createdAt: '2026-12-12T00:00:00.000Z',
        origin: 'settings',
      };
      await daemon.commit({ globalApprovalRules: [allow] });
      // A fresh port caches the seeded document on its first read.
      daemon.restart();
      const port = mockSelected.port;
      if (!port) throw new Error('daemon-owned port missing');
      const before = await port.read('persisted');
      expect(Reflect.get(before, 'globalApprovalRules')).toEqual([allow]);
      await port.runSerialized(
        async (_readAuthority, _readCurrent, adoptCommitted) => {
          // Stands for the daemon's own rule write, which Electron learns of
          // only through core.config.committed (not delivered here).
          await daemon.commit({ globalApprovalRules: [] });
          await adoptCommitted?.();
        },
      );
      const after = await port.read('persisted');
      expect(Reflect.get(after, 'globalApprovalRules')).toEqual([]);
    });
  });
});

describe('which core.config.update calls the daemon serves (CAN-9905)', () => {
  const update = (
    namespace: string,
    patch: Record<string, unknown>,
  ): Parameters<typeof isDaemonRoutableConfigUpdate>[0] =>
    ({
      namespace,
      expectedRevision: 1,
      patch,
      _meta: { idempotencyKey: 'routable' },
    }) as never;

  it('routes namespaces the daemon validates as Electron main does', () => {
    for (const [namespace, patch] of [
      ['ledger', { agentRecordingEnabled: false }],
      ['profile', { role: 'other' }],
      ['navigation', { mode: 'work' }],
      ['accountProxy', { routeClaude: false }],
    ] as const)
      expect(isDaemonRoutableConfigUpdate(update(namespace, patch))).toBe(true);
  });

  it('keeps appAdvisor, agent and memory in process: their values carry fields main normalizes with its live model registry', () => {
    for (const [namespace, patch] of [
      ['appAdvisor', { autoArchiveDays: 7 }],
      ['agent', { claudeMaxTurns: 20, managedDelegationMaxDepth: 2 }],
      ['memory', { enabled: true }],
      ['agent', { managedDelegationMode: 'off' }],
      ['agent', { handoffSummaryModel: 'sonnet' }],
      ['agent', { handoffSummaryThinkingLevel: 'high' }],
      ['agent', { claudeMaxTurns: 20, handoffSummaryModel: 'ollama-llama3' }],
      ['memory', { model: 'haiku' }],
      ['memory', { thinkingLevel: 'low' }],
      ['memory', { enabled: true, thinkingLevel: 'low' }],
    ] as const)
      expect(isDaemonRoutableConfigUpdate(update(namespace, patch))).toBe(
        false,
      );
  });
});

describe('the adapter sends eligible window updates to the daemon route (CAN-9905)', () => {
  const windowCaller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: [],
  };
  const contextFor = (
    caller: CanopyHandlerContext['caller'],
  ): CanopyHandlerContext => ({
    requestId: 'daemon-route-wiring',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  });
  const windowContext = contextFor(windowCaller);
  // A local window's read fails closed without a daemon (CAN-9913 PR 7.11n);
  // these update cases read through a reachable daemon that answers main's
  // same document (parity: 'core.config daemon read parity' below).
  let windowReads: jest.SpyInstance | undefined;
  beforeEach(async () => {
    const route = await import('../../canopy-runtime/daemon-config-read-route');
    windowReads = jest
      .spyOn(route, 'readConfigNamespaceInDaemonFailClosed')
      .mockImplementation((_params, inProcess) => inProcess());
  });
  afterEach(() => {
    windowReads?.mockRestore();
  });
  /** Routing choices as stored: 0 routes both, 1 stops Claude, 2 stops Codex. */
  const routing = (choice: number): PreferencesData => ({
    ...DEFAULT_PREFERENCES,
    accountProxyRouteClaude: choice !== 1,
    accountProxyRouteCodex: choice !== 2,
  });

  /** An adapter over a stub host whose reads answer `answers` in order, then repeat the last. */
  async function catchUp(answers: readonly number[]): Promise<{
    readonly reads: () => number;
    readonly committedRevision: number;
    readonly answered: Promise<unknown>;
  }> {
    let reads = 0;
    const readPreferences = (): Promise<PreferencesData> =>
      Promise.resolve(
        routing(answers[Math.min(reads++, answers.length - 1)] ?? 0),
      );
    const committedAdapter = createCoreConfigAdapter(
      { readPreferences: () => Promise.resolve(routing(1)) },
      { daemonRoute: null },
    );
    const committed = await committedAdapter.queries?.['core.config.get']?.(
      { namespace: 'accountProxy', scope: {} },
      windowContext,
    );
    if (!committed) throw new Error('config namespace handlers missing');
    const adapter = createCoreConfigAdapter(
      { readPreferences },
      { daemonRoute: () => Promise.resolve(committed) },
    );
    const before = await adapter.queries?.['core.config.get']?.(
      { namespace: 'accountProxy', scope: {} },
      windowContext,
    );
    const update = adapter.instructions?.['core.config.update'];
    if (!before || !update)
      throw new Error('config namespace handlers missing');
    return {
      reads: () => reads,
      committedRevision: committed.revision,
      answered: Promise.resolve(
        update(
          {
            namespace: 'accountProxy',
            patch: { routeClaude: false },
            expectedRevision: before.revision,
            _meta: { idempotencyKey: randomUUID() },
          },
          windowContext,
        ),
      ),
    };
  }

  it('answers a routed update once main reads the committed revision, or a later one', async () => {
    const caughtUp = await catchUp([0, 0, 0, 1]);
    await expect(caughtUp.answered).resolves.toMatchObject({
      revision: caughtUp.committedRevision,
    });
    // One read for the caller's get, then three until the commit showed.
    expect(caughtUp.reads()).toBe(4);

    const movedPast = await catchUp([0, 2]);
    await expect(movedPast.answered).resolves.toMatchObject({
      revision: movedPast.committedRevision,
    });
    expect(movedPast.reads()).toBe(2);
  });

  it('answers with the daemon commit after a bounded wait when main never catches up', async () => {
    const stuck = await catchUp([0]);
    await expect(stuck.answered).resolves.toMatchObject({
      revision: stuck.committedRevision,
    });
    expect(stuck.reads()).toBe(41);
  });

  // CAN-9913 L7 S5 (Ruling 15:41 Q3 + R1): a bridge and a relay take the
  // daemon route for a routed namespace; the live-model agent namespace stays
  // in main for every caller.
  it('keeps agent-namespace updates off the daemon route and sends bridge and relay accountProxy updates to it', async () => {
    await withDaemonPreferences(async () => {
      const daemonRoute = jest.fn<
        ReturnType<DaemonConfigUpdate>,
        Parameters<DaemonConfigUpdate>
      >((_params, _context, inProcess) => inProcess());
      const adapter = createCoreConfigAdapter({}, { daemonRoute });
      const get = adapter.queries?.['core.config.get'];
      const update = adapter.instructions?.['core.config.update'];
      if (!get || !update) throw new Error('config namespace handlers missing');
      const remote = contextFor({
        ...windowCaller,
        principalId: 'remote-device:controller-1',
        clientInstanceId: 'remote-bridge:1',
      });
      const current = await get({ namespace: 'agent', scope: {} }, remote);
      await update(
        {
          namespace: 'agent',
          patch: { claudeMaxTurns: 31 },
          expectedRevision: current.revision,
          _meta: { idempotencyKey: randomUUID() },
        },
        remote,
      );
      const latest = await get(
        { namespace: 'agent', scope: {} },
        windowContext,
      );
      await update(
        {
          namespace: 'agent',
          patch: {
            handoffSummaryThinkingLevel: Reflect.get(
              latest.value,
              'handoffSummaryThinkingLevel',
            ),
          },
          expectedRevision: latest.revision,
          _meta: { idempotencyKey: randomUUID() },
        } as never,
        windowContext,
      );
      const remoteAccountProxy = await get(
        { namespace: 'accountProxy', scope: {} },
        remote,
      );
      await update(
        {
          namespace: 'accountProxy',
          patch: { routeClaude: false },
          expectedRevision: remoteAccountProxy.revision,
          _meta: { idempotencyKey: randomUUID() },
        },
        remote,
      );
      const relayCaller = contextFor({
        ...windowCaller,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:1',
      });
      const relayAccountProxy = await get(
        { namespace: 'accountProxy', scope: {} },
        relayCaller,
      );
      await update(
        {
          namespace: 'accountProxy',
          patch: { routeClaude: true },
          expectedRevision: relayAccountProxy.revision,
          _meta: { idempotencyKey: randomUUID() },
        },
        relayCaller,
      );
      expect(
        daemonRoute.mock.calls.map(
          ([params, context]) =>
            `${params.namespace} ${context.caller.clientInstanceId}`,
        ),
      ).toEqual([
        'accountProxy remote-bridge:1',
        'accountProxy renderer-relay:1',
      ]);
    });
  });

  it('forgets transient conditional-save unavailability so keyed retries succeed once the daemon returns', async () => {
    await withDaemonPreferences(async ({ state }) => {
      const adapter = createCoreConfigAdapter(
        {},
        { daemonRoute: (_params, _context, inProcess) => inProcess() },
      );
      const get = adapter.queries?.['core.config.get'];
      const update = adapter.instructions?.['core.config.update'];
      if (!get || !update) throw new Error('config namespace handlers missing');
      const before = await get(
        { namespace: 'accountProxy', scope: {} },
        windowContext,
      );
      const key = randomUUID();
      const keyedContext = {
        ...windowContext,
        metadata: { idempotencyKey: key },
      };
      state.down = true;
      await expect(
        update(
          {
            namespace: 'accountProxy',
            patch: { routeClaude: false },
            expectedRevision: before.revision,
            _meta: { idempotencyKey: key },
          },
          keyedContext,
        ),
      ).rejects.toBeInstanceOf(PreferenceOutboxConditionalSaveUnsentError);
      state.down = false;
      await expect(
        update(
          {
            namespace: 'accountProxy',
            patch: { routeClaude: false },
            expectedRevision: before.revision,
            _meta: { idempotencyKey: key },
          },
          keyedContext,
        ),
      ).resolves.toMatchObject({
        namespace: 'accountProxy',
        value: { routeClaude: false },
      });
    });
  });
});

describe('core.config daemon read parity and pre-send guards (CAN-9905)', () => {
  it('readConfigNamespaceDocument matches core-config-adapter value and revision for all daemon-routed namespaces', async () => {
    const [
      { createCoreConfigAdapter, projectGitPreferences },
      { readConfigNamespaceDocument },
      { DEFAULT_PREFERENCES },
    ] = await Promise.all([
      import('../../canopy-runtime/core-config-adapter'),
      import('@canopy/core-runtime/node/preferences/config-namespaces'),
      import('@canopy/desktop-shared/node/preferences/defaults'),
    ]);
    const preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      branchNamePrefixMode: 'custom',
      branchNameCustomPrefix: 'feat/test',
      branchNamingInstructions: 'Keep branch names short',
      prInstructionMode: 'append',
      prInstructions: 'Include test plan',
      commitInstructionMode: 'replace',
      commitInstructions: 'One line only',
      ledgerAgentRecordingEnabled: false,
      profileRole: 'software-engineer',
      profileRoleDetail: 'Platform',
      skillSuggestionsEnabled: false,
      navigationMode: 'work',
      accountProxyRouteClaude: false,
      accountProxyRouteCodex: true,
      accountProxyKeepChatOnOneAccount: false,
      onboardingTipsDismissed: { workflows: '2026-12-10T00:00:00.000Z' },
    };
    const appAdvisorSettings = {
      archiveRetentionDays: 30,
      autoArchiveDays: 7,
    };
    const daemonHost: CoreConfigNamespaceReadHost = {
      readPreferences: (): Promise<PreferencesData> =>
        Promise.resolve(preferences),
      preferencesLoadFailed: (): Promise<boolean> => Promise.resolve(false),
      readAppAdvisorSettings: (): Promise<typeof appAdvisorSettings> =>
        Promise.resolve(appAdvisorSettings),
    };
    const adapter = createCoreConfigAdapter({
      readPreferences: () => Promise.resolve(preferences),
      preferencesLoadFailed: () => Promise.resolve(false),
      readAppAdvisorSettings: () => Promise.resolve(appAdvisorSettings),
      // Exercises main's real git projection (sanitizeBranchPrefix,
      // resolveCommitMessageInstructions, resolvePrContentInstructions)
      // directly against the daemon's config-namespaces projection.
      readGit: () =>
        projectGitPreferences(preferences, () => Promise.resolve(null)),
    });
    const get = adapter.queries?.['core.config.get'];
    if (!get) throw new Error('core.config.get handler missing');
    const queryContext = {
      requestId: randomUUID(),
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'parity-test',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: ['core.config.read' as const],
      },
      metadata: {},
      signal: new AbortController().signal,
    };

    for (const namespace of [
      'git',
      'ledger',
      'profile',
      'navigation',
      'accountProxy',
      'appAdvisor',
      'onboardingTips',
      'suggestions',
    ]) {
      const fromAdapter = await get({ namespace, scope: {} }, queryContext);
      const fromDaemon = await readConfigNamespaceDocument(daemonHost, {
        namespace,
      });
      expect(fromDaemon).toEqual(fromAdapter);
    }

    // Also verify git namespace parity in `none` prefix mode.
    const noPrefixPrefs: PreferencesData = {
      ...preferences,
      branchNamePrefixMode: 'none',
    };
    const noPrefixAdapter = createCoreConfigAdapter({
      readPreferences: () => Promise.resolve(noPrefixPrefs),
      preferencesLoadFailed: () => Promise.resolve(false),
      readGit: () =>
        projectGitPreferences(noPrefixPrefs, () => Promise.resolve(null)),
    });
    const noPrefixGet = noPrefixAdapter.queries?.['core.config.get'];
    if (!noPrefixGet) throw new Error('core.config.get handler missing');
    expect(
      await readConfigNamespaceDocument(
        {
          ...daemonHost,
          readPreferences: () => Promise.resolve(noPrefixPrefs),
        },
        { namespace: 'git' },
      ),
    ).toEqual(await noPrefixGet({ namespace: 'git', scope: {} }, queryContext));
  });

  it('readAppAdvisorConfigValue returns defaults on ENOENT/SyntaxError and rethrows unexpected fs errors', async () => {
    const { readAppAdvisorConfigValue } =
      await import('@canopy/core-runtime/node/preferences/config-namespaces');
    const root = await mkdtemp(path.join(tmpdir(), 'can-9905-advisor-'));
    try {
      await expect(readAppAdvisorConfigValue(root)).resolves.toEqual({
        archiveRetentionDays: null,
        autoArchiveDays: null,
      });
      const advisorDir = path.join(root, 'app-workspaces', 'app-advisor');
      await mkdir(advisorDir, { recursive: true });
      const settingsPath = path.join(advisorDir, 'settings.json');
      await writeFile(settingsPath, '{malformed json', 'utf8');
      await expect(readAppAdvisorConfigValue(root)).resolves.toEqual({
        archiveRetentionDays: null,
        autoArchiveDays: null,
      });
      await rm(settingsPath, { force: true });
      await mkdir(settingsPath, { recursive: true });
      await expect(readAppAdvisorConfigValue(root)).rejects.toMatchObject({
        code: 'EISDIR',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses onboardingTips and suggestions with core.config.invalidState when preferencesLoadFailed is true', async () => {
    const [{ createCoreConfigAdapter }, { DEFAULT_PREFERENCES }] =
      await Promise.all([
        import('../../canopy-runtime/core-config-adapter'),
        import('@canopy/desktop-shared/node/preferences/defaults'),
      ]);
    const adapter = createCoreConfigAdapter({
      readPreferences: () => Promise.resolve(DEFAULT_PREFERENCES),
      preferencesLoadFailed: () => Promise.resolve(true),
    });
    const get = adapter.queries?.['core.config.get'];
    if (!get) throw new Error('core.config.get handler missing');
    const queryContext = {
      requestId: randomUUID(),
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'load-error-test',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: ['core.config.read' as const],
      },
      metadata: {},
      signal: new AbortController().signal,
    };
    for (const namespace of ['onboardingTips', 'suggestions']) {
      await expect(
        get({ namespace, scope: {} }, queryContext),
      ).rejects.toMatchObject({
        payload: { code: 'core.config.invalidState' },
      });
    }
  });

  it('keeps preference-backed core.config.get on main outbox overlay while daemon writes are held, including across restart, then resumes daemon reads after drain', async () => {
    const [
      daemonReadRoute,
      {
        DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID,
        LOCAL_DESKTOP_AUTHORITY_ID,
      },
    ] = await Promise.all([
      import('../../canopy-runtime/daemon-config-read-route'),
      import('../../canopy-runtime/desktop-runtime-identity'),
    ]);
    await withDaemonPreferences(
      async ({ state, readDaemonNamespace, restart, pending, drain }) => {
        // Seed a healthy daemon document so preferencesLoadFailed() is false.
        await readPreferencesFile();
        const daemonReadSpy = jest
          .spyOn(daemonReadRoute, 'readConfigNamespaceInDaemon')
          .mockImplementation((params) =>
            readDaemonNamespace(params.namespace),
          );
        try {
          // Hold daemon writes while keeping the daemon reachable and healthy.
          state.writesHeld = true;
          const dismissedAt = '2026-12-11T09:00:00.000Z';
          await updatePreferencesFile(() => ({
            onboardingTipsDismissed: { workflows: dismissedAt },
            ledgerAgentRecordingEnabled: false,
          }));
          expect(pending()).toBe(1);

          const adapter = createCoreConfigAdapter();
          const get = adapter.queries?.['core.config.get'];
          if (!get) throw new Error('core.config.get handler missing');
          const mainCallerContext = {
            requestId: randomUUID(),
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID,
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop' as const,
              grants: ['core.config.read' as const],
            },
            metadata: {},
            signal: new AbortController().signal,
          };

          // Queued dismissal and ledger change must stay visible instead of
          // reading the daemon's older persisted document.
          const tipsWhileHeld = await get(
            { namespace: 'onboardingTips', scope: {} },
            mainCallerContext,
          );
          expect(tipsWhileHeld.value).toEqual({
            dismissed: { workflows: dismissedAt },
          });
          const ledgerWhileHeld = await get(
            { namespace: 'ledger', scope: {} },
            mainCallerContext,
          );
          expect(ledgerWhileHeld.value).toEqual({
            agentRecordingEnabled: false,
          });
          expect(daemonReadSpy).not.toHaveBeenCalled();

          // Across a cold restart with persisted outbox entries on disk, the
          // first read for a writable preference namespace still sees the
          // queued overlay without querying the stale daemon document.
          restart();
          const ledgerAfterRestart = await get(
            { namespace: 'ledger', scope: {} },
            mainCallerContext,
          );
          expect(ledgerAfterRestart.value).toEqual({
            agentRecordingEnabled: false,
          });
          const tipsAfterRestart = await get(
            { namespace: 'onboardingTips', scope: {} },
            mainCallerContext,
          );
          expect(tipsAfterRestart.value).toEqual({
            dismissed: { workflows: dismissedAt },
          });
          expect(daemonReadSpy).not.toHaveBeenCalled();

          // Once writes open and the outbox drains, reads route to the daemon
          // and return the drained values.
          state.writesHeld = false;
          await drain();
          expect(pending()).toBe(0);

          const tipsAfterDrain = await get(
            { namespace: 'onboardingTips', scope: {} },
            mainCallerContext,
          );
          expect(daemonReadSpy).toHaveBeenCalledTimes(1);
          expect(tipsAfterDrain.value).toEqual({
            dismissed: { workflows: dismissedAt },
          });

          // After a cold restart with an empty outbox, main has not yet called
          // readPreferencesFile() so arePreferencesUnconfirmed() is true; under
          // daemon-owned preferences, read-only namespaces still route to the
          // daemon so the daemon enforces its authoritative loadError/latch.
          restart();
          expect(arePreferencesUnconfirmed()).toBe(true);
          expect(pending()).toBe(0);
          const tipsOnColdStart = await get(
            { namespace: 'onboardingTips', scope: {} },
            mainCallerContext,
          );
          expect(daemonReadSpy).toHaveBeenCalledTimes(2);
          expect(tipsOnColdStart.value).toEqual({
            dismissed: { workflows: dismissedAt },
          });
        } finally {
          daemonReadSpy.mockRestore();
        }
      },
    );
  });
});

describe('approval rules reconciliation and outbox replay under the daemon-owned port (CAN-9909)', () => {
  const rule = (
    id: string,
    behavior: 'allow' | 'deny',
  ): Record<string, unknown> => ({
    id,
    behavior,
    target: { kind: 'command', pattern: `${id} *` },
    createdAt: '2026-12-12T00:00:00.000Z',
    origin: 'settings',
  });

  it('adopts the daemon document before a settled uncertain write confirms authority', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    await withDaemonPreferences(async (daemon) => {
      const allow = rule('reconcile-allow', 'allow');
      await daemon.commit({ globalApprovalRules: [allow] });
      daemon.restart();
      const port = mockSelected.port;
      if (!port) throw new Error('daemon-owned port missing');
      await port.read('persisted');
      // The uncertain removal latched what enforcement may trust meanwhile.
      revisions.markPreferencesAuthorityUnconfirmed({
        globalApprovalRules: [],
        approvalDefaults: { worktree: 'ask', cowork: 'ask', appAdvisor: 'ask' },
      });
      let settles = 0;
      store.latchUnsettledDaemonPreferencesWrite({
        idempotencyKey: 'reconcile-1',
        narrowsFileWrites: true,
        settle: async () => {
          settles += 1;
          await daemon.commit({ globalApprovalRules: [] });
          // The removal committed, but the re-read that adopts it fails.
          if (settles === 1) daemon.state.down = true;
        },
      });
      await expect(
        store.runSerializedWithPreferencesWrites(() =>
          Promise.resolve(undefined),
        ),
      ).rejects.toThrow();
      expect(store.hasUnsettledDaemonPreferencesWrite()).toBe(true);
      const unconfirmed = await revisions.readPreferencesApprovalAuthority(() =>
        Promise.resolve(null),
      );
      // Still unconfirmed: the cached copy's allow is not authority.
      expect(unconfirmed.confirmed?.globalApprovalRules).toEqual([]);

      daemon.state.down = false;
      await store.runSerializedWithPreferencesWrites(() =>
        Promise.resolve(undefined),
      );
      expect(store.hasUnsettledDaemonPreferencesWrite()).toBe(false);
      expect(settles).toBe(1);
      const confirmed = await revisions.readPreferencesApprovalAuthority(() =>
        Promise.resolve(null),
      );
      expect(confirmed.confirmed).toBeUndefined();
      const after = await port.read('persisted');
      expect(Reflect.get(after, 'globalApprovalRules')).toEqual([]);
    });
  });

  it('replays a queued rule list only where it narrows the daemon list', async () => {
    await withDaemonPreferences(async (daemon) => {
      const allowA = rule('allow-a', 'allow');
      const allowB = rule('allow-b', 'allow');
      const allowC = rule('allow-c', 'allow');
      const denyD = rule('deny-d', 'deny');
      const denyE = rule('deny-e', 'deny');
      // Allow B was removed after an older build queued its whole list.
      await daemon.commit({ globalApprovalRules: [allowA, allowC, denyE] });
      await writeFile(
        path.join(dir, 'preference-outbox.json'),
        JSON.stringify({
          version: 1,
          producer: 'electron_main',
          revocations: [],
          entries: [
            {
              route: 'internal',
              patch: { globalApprovalRules: [allowA, allowB, denyD] },
            },
          ],
        }),
      );
      daemon.restart();
      await daemon.drain();
      const stored = await readPreferencesRecord('preferences.json');
      // B is not restored and E is not removed (widenings); C, which the
      // queued list lacks, is removed and D is added (narrowings).
      expect(stored?.globalApprovalRules).toEqual([allowA, denyE, denyD]);
    });
  });
});

describe('approval authority confirmation needs a daemon read taken after the rule commit (CAN-9909)', () => {
  it('a foreign commit read before a global allow removal never confirms authority after the removal cannot be re-read', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    const compiled = jest.requireActual<typeof CompiledOwnership>(
      '@canopy/core-runtime/storage/storage-ownership.generated',
    );
    const events = createConfigCommitEvents({ epoch: 'test-epoch' });
    const preferences = createDaemonPreferences({
      dataRoot: dir,
      codec: DOMAIN_PREFERENCES_RECORD_CODEC,
      usageDataKeys: USAGE_DATA_KEYS,
      syncDirectory: () => Promise.resolve('flushed'),
      ownership: compiled.STORAGE_OWNERSHIP,
      writeVersion: 2,
      hooks: events.hooks,
      log: { error: () => undefined, warn: () => undefined },
    });
    const handlers = createCoreConfigDocumentHandlers({ preferences, events });
    type Context = Parameters<
      (typeof handlers.queries)['core.config.document.get']
    >[1];
    const context = {
      caller: {
        principalId: 'electron-main',
        clientInstanceId: 'electron-main',
      },
      metadata: {},
    } as unknown as Context;
    const readDocument = (): ReturnType<
      (typeof handlers.queries)['core.config.document.get']
    > => handlers.queries['core.config.document.get']({}, context);
    let down = false;
    let holdRead: Promise<void> | null = null;
    let listener: Parameters<PreferencesDocumentRoute['subscribe']>[0] | null =
      null;
    const route: PreferencesDocumentRoute = {
      clientInstanceId: 'electron-main',
      session: () => route,
      get: async () => {
        const hold = holdRead;
        holdRead = null;
        // Taken when the read reaches the daemon; answered when released.
        const document = down
          ? Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'The daemon is not running.',
                retry: { kind: 'same_request' },
              }),
            )
          : readDocument();
        document.catch(() => undefined);
        await hold;
        return document;
      },
      update: () => Promise.reject(new Error('not used')),
      ownerUpdate: () => Promise.reject(new Error('not used')),
      acknowledgeLoadError: () => Promise.resolve(undefined),
      subscribe: (next) => {
        listener = next;
        return () => undefined;
      },
    };
    const committed = async (
      previousRevision: string,
      keys: string[],
      publishedBy?: string,
    ): Promise<string> => {
      const { revision } = await readDocument();
      listener?.({
        name: 'core.config.committed',
        payload: {
          commit: `config:${revision}`,
          previousRevision,
          revision,
          keys,
          ...(publishedBy !== undefined && { publishedBy }),
        },
      });
      return revision;
    };
    const rule = {
      id: 'race-allow',
      behavior: 'allow',
      target: { kind: 'command', pattern: 'race *' },
      createdAt: '2026-12-12T00:00:00.000Z',
      origin: 'settings',
    };
    await preferences.repository.update(() => ({
      globalApprovalRules: [rule],
    }));
    const port = createPreferenceOutboxPort<StoredDomainPreferences>({
      createClient: (seam) => createDaemonDomainPreferences(route, seam),
      applyForeignCommit: store.applyForeignPreferenceCommit,
      codec: preserveStoredKeys(
        DESKTOP_PREFERENCES_CODEC,
        CLIENT_LOCAL_PREFERENCE_KEYS,
      ),
      store: new PreferenceOutboxStore(() => dir),
      readProjection: () =>
        readPreferencesProjection(
          {
            document: mockPreferencesFilePath,
            lastGood: path.join(dir, 'preferences.last-good.json'),
            usageDataDenials: path.join(
              dir,
              'preferences.json.usage-data-denied.json',
            ),
          },
          USAGE_DATA_KEYS,
        ),
      usageDataKeys: USAGE_DATA_KEYS,
      onHostAuthorityChanged: notifyHostAuthorityChanged,
      warn: () => undefined,
      log: { error: () => undefined },
    });
    mockSelected.port = port;
    try {
      await port.read('persisted');
      const unconfirmedRules = async (): Promise<unknown> =>
        (
          await revisions.readPreferencesApprovalAuthority(() =>
            Promise.resolve(null),
          )
        ).confirmed?.globalApprovalRules;
      expect(await unconfirmedRules()).toBeUndefined();

      // Another client commits document A, which still holds the allow. Its
      // event's re-read reaches the daemon and is held there.
      const { revision: before } = await readDocument();
      let releaseRead = (): void => undefined;
      holdRead = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      await handlers.instructions['core.config.document.update'](
        {
          patch: { disabledPipelineIds: ['wf'] },
          _meta: { idempotencyKey: 'a' },
        },
        {
          caller: { principalId: 'renderer', clientInstanceId: 'renderer' },
          metadata: { idempotencyKey: 'a' },
        } as unknown as Context,
      );
      const documentA = await committed(
        before,
        ['disabledPipelineIds'],
        'renderer',
      );

      // The removal queues on the composite queue first, then waits for the
      // daemon client's slot behind that read.
      const removal = store.runSerializedWithPreferencesWrites(
        async ({ adoptCommittedDirect }) => {
          await preferences.repository.update(() => ({
            globalApprovalRules: [],
          }));
          // Committed, as the route's send is; its re-read fails.
          down = true;
          try {
            await adoptCommittedDirect();
          } catch {
            revisions.markPreferencesAuthorityUnconfirmed({
              globalApprovalRules: [],
              approvalDefaults: {
                worktree: 'ask',
                cowork: 'ask',
                appAdvisor: 'ask',
              },
            });
          }
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      // Document A's read answers now, so its foreign commit is handed over
      // while the removal is queued, and applies after the removal.
      releaseRead();
      await removal;
      await flushPreferencesWrites();

      // The cached copy is still document A, which holds the revoked allow.
      // Authority must stay unconfirmed: only the removal's snapshot counts.
      expect(
        Reflect.get(await port.read('persisted'), 'globalApprovalRules'),
      ).toEqual([rule]);
      expect(await unconfirmedRules()).toEqual([]);

      // The removal's own event re-reads after the commit: that read confirms.
      down = false;
      await committed(documentA, ['globalApprovalRules']);
      // Its re-read runs in the client's order before this slot; the foreign
      // commit it hands over applies once the composite queue drains.
      await store.runSerializedWithPreferencesWrites(() =>
        Promise.resolve(undefined),
      );
      await flushPreferencesWrites();
      expect(
        Reflect.get(await port.read('persisted'), 'globalApprovalRules'),
      ).toEqual([]);
      expect(await unconfirmedRules()).toBeUndefined();
    } finally {
      await port.idle().catch(() => undefined);
      port.dispose();
      mockSelected.port = null;
      await preferences.repository.flush().catch(() => undefined);
    }
  });
});

describe('approval authority after an unadopted rule commit: queued saves and read-only retries (CAN-9909)', () => {
  const ask = { worktree: 'ask', cowork: 'ask', appAdvisor: 'ask' } as const;
  const fullAccess = { ...ask, worktree: 'full-access' } as const;

  /** What enforcement trusts while authority is unconfirmed; undefined once confirmed. */
  async function latchedAuthority(): Promise<unknown> {
    const revisions = await import('../../approvals/rule-revisions');
    return (
      await revisions.readPreferencesApprovalAuthority(() =>
        Promise.resolve(null),
      )
    ).confirmed;
  }

  /** `retryAdopt`'s timers, fired by the test instead of the clock. */
  function holdRetryTimers(): {
    fire: () => void;
    held: () => number;
    restore: () => void;
  } {
    const real = global.setTimeout;
    const held: Array<() => void> = [];
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((
      handler: () => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (new Error().stack?.includes('retryAdopt') === true) {
        held.push(handler);
        return { unref: (): undefined => undefined };
      }
      return real(handler, ms, ...args);
    }) as unknown as typeof setTimeout);
    return {
      fire: () => held.shift()?.(),
      held: () => held.length,
      restore: () => spy.mockRestore(),
    };
  }

  it.each([false, true])(
    'confirms adopted approval rules when a lost opt-in reply empties the queue (disconnect: %s)',
    async (disconnect) => {
      const store = await import('../../lib/preferences-store');
      const revisions = await import('../../approvals/rule-revisions');
      await withDaemonPreferences(async (daemon) => {
        await daemon.commit({
          legalConsentAcceptedAt: null,
          approvalDefaults: ask,
        });
        daemon.restart();
        await mockSelected.port?.read('persisted');
        daemon.state.writesHeld = true;
        await store.updatePreferencesFile(() => ({
          legalConsentAcceptedAt: new Date().toISOString(),
        }));
        expect(daemon.pending()).toBe(1);
        revisions.markPreferencesAuthorityUnconfirmed({
          globalApprovalRules: [],
          approvalDefaults: ask,
        });
        await store.runSerializedWithPreferencesWrites(async (slot) => {
          store.confirmAuthorityAfterAdopt(await slot.adoptCommittedDirect());
        });
        expect(await latchedAuthority()).toBeDefined();
        daemon.state.writesHeld = false;
        daemon.state.beforeSend = (): Promise<void> => {
          daemon.state.down = disconnect;
          return Promise.reject(new CanopyOutcomeUnknownError());
        };
        await daemon.drain();
        expect(daemon.pending()).toBe(0);
        if (disconnect) {
          expect(await latchedAuthority()).toBeDefined();
          daemon.state.down = false;
          await daemon.drain();
        }
        expect(await latchedAuthority()).toBeUndefined();
        expect(daemon.sends).toHaveLength(0);
      });
    },
  );

  it('a queued Cursor Disconnect never holds back the reconnect confirmation of a lost opt-in reply (CAN-9909)', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    class CursorUnavailable extends Error {}
    jest.doMock('../../cursor/daemon-cursor-route', () => ({
      CursorDaemonUnavailableError: CursorUnavailable,
      CursorDaemonRefusal: class extends Error {},
      // The Cursor owner stays unreachable: the turn-off stays queued.
      instructCursorConnectionOnDaemon: (): Promise<never> =>
        Promise.reject(new CursorUnavailable()),
    }));
    try {
      await withDaemonPreferences(async (daemon) => {
        await daemon.commit({
          legalConsentAcceptedAt: null,
          approvalDefaults: ask,
        });
        // A pre-upgrade Disconnect waits in the outbox.
        await writeFile(
          path.join(
            path.dirname(mockPreferencesFilePath),
            'preference-outbox.json',
          ),
          JSON.stringify({
            version: 1,
            producer: 'electron_main',
            revocations: [],
            entries: [{ route: 'internal', patch: { cursorEnabled: false } }],
          }),
          'utf8',
        );
        daemon.restart();
        await mockSelected.port?.read('persisted');
        daemon.state.writesHeld = true;
        await store.updatePreferencesFile(() => ({
          legalConsentAcceptedAt: new Date().toISOString(),
        }));
        expect(daemon.pending()).toBe(1);
        revisions.markPreferencesAuthorityUnconfirmed({
          globalApprovalRules: [],
          approvalDefaults: ask,
        });
        await store.runSerializedWithPreferencesWrites(async (slot) => {
          store.confirmAuthorityAfterAdopt(await slot.adoptCommittedDirect());
        });
        expect(await latchedAuthority()).toBeDefined();
        daemon.state.writesHeld = false;
        daemon.state.beforeSend = (): Promise<void> => {
          daemon.state.down = true;
          return Promise.reject(new CanopyOutcomeUnknownError());
        };
        await daemon.drain();
        expect(daemon.pending()).toBe(0);
        expect(await latchedAuthority()).toBeDefined();
        // Reconnected, with only the Cursor turn-off still queued: the fresh
        // read still confirms authority.
        daemon.state.down = false;
        await daemon.drain();
        expect(await latchedAuthority()).toBeUndefined();
        expect(daemon.sends).toHaveLength(0);
      });
    } finally {
      jest.dontMock('../../cursor/daemon-cursor-route');
    }
  });

  it('a retried re-read never confirms authority while a wider approval default waits in the outbox', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    const timers = holdRetryTimers();
    try {
      await withDaemonPreferences(async (daemon) => {
        await daemon.commit({ approvalDefaults: ask });
        daemon.restart();
        await mockSelected.port?.read('persisted');
        // A rule write committed and its re-read failed: authority is
        // latched on the document from before it, and a retry is armed.
        revisions.markPreferencesAuthorityUnconfirmed({
          globalApprovalRules: [],
          approvalDefaults: ask,
        });
        store.retryAdopt();
        // The owner connection is down while reads still answer: Settings'
        // Ask -> Full Access is queued, not committed.
        daemon.state.writesHeld = true;
        await store.updatePreferencesFile(() => ({
          approvalDefaults: fullAccess,
        }));
        expect(daemon.pending()).toBe(1);
        // Diagnostics for a one-off CI failure (run 49259764635) where the
        // final read found authority confirmed. Each check names a path:
        // held() !== 1 means retryAdopt was re-armed before the re-read; a
        // confirmed authority here means something other than the retry
        // confirmed it; pending() !== 1 after the re-read means the queued
        // save drained. If all pass and the final read still fails, the
        // read-only re-read confirmed authority over a queued save.
        expect(timers.held()).toBe(1);
        expect(await latchedAuthority()).toBeDefined();
        // The retry's re-read lands.
        timers.fire();
        await flushPreferencesWrites();
        expect(daemon.pending()).toBe(1);
        expect(await latchedAuthority()).toEqual({
          globalApprovalRules: [],
          approvalDefaults: ask,
        });
      });
    } finally {
      timers.restore();
    }
  });

  it('a retry armed or in flight before a store reset never confirms authority after it', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    const timers = holdRetryTimers();
    const unconfirmed = {
      globalApprovalRules: [],
      approvalDefaults: ask,
    };
    try {
      await withDaemonPreferences(async (daemon) => {
        await daemon.commit({ approvalDefaults: ask });
        daemon.restart();
        await mockSelected.port?.read('persisted');
        // Armed, then reset: the stale timer never re-reads.
        revisions.markPreferencesAuthorityUnconfirmed(unconfirmed);
        store.retryAdopt();
        expect(timers.held()).toBe(1);
        store.resetPreferencesLoadErrorForTests();
        revisions.markPreferencesAuthorityUnconfirmed(unconfirmed);
        timers.fire();
        await flushPreferencesWrites();
        expect(await latchedAuthority()).toEqual(unconfirmed);
        // Fired, then reset before its re-read lands: it confirms nothing.
        store.retryAdopt();
        timers.fire();
        store.resetPreferencesLoadErrorForTests();
        revisions.markPreferencesAuthorityUnconfirmed(unconfirmed);
        await flushPreferencesWrites();
        expect(await latchedAuthority()).toEqual(unconfirmed);
        expect(timers.held()).toBe(0);
      });
    } finally {
      timers.restore();
    }
  });

  it('settling an uncertain rule write never confirms authority while a wider approval default waits in the outbox', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    await withDaemonPreferences(async (daemon) => {
      await daemon.commit({ approvalDefaults: ask });
      daemon.restart();
      await mockSelected.port?.read('persisted');
      revisions.markPreferencesAuthorityUnconfirmed({
        globalApprovalRules: [],
        approvalDefaults: ask,
      });
      daemon.state.writesHeld = true;
      await store.updatePreferencesFile(() => ({
        approvalDefaults: fullAccess,
      }));
      expect(daemon.pending()).toBe(1);
      // An uncertain rule removal settles: the daemon has it, and the
      // re-read that adopts it lands.
      store.latchUnsettledDaemonPreferencesWrite({
        idempotencyKey: 'settle-over-queued-default',
        narrowsFileWrites: true,
        settle: async () => {
          await daemon.commit({ globalApprovalRules: [] });
        },
      });
      await store.runSerializedWithPreferencesWrites(() =>
        Promise.resolve(undefined),
      );
      expect(store.hasUnsettledDaemonPreferencesWrite()).toBe(false);
      expect(daemon.pending()).toBe(1);
      expect(await latchedAuthority()).toEqual({
        globalApprovalRules: [],
        approvalDefaults: ask,
      });
    });
  });

  it('a read-only retry does not move the read floor: a read sent after the commit still confirms authority', async () => {
    const store = await import('../../lib/preferences-store');
    const revisions = await import('../../approvals/rule-revisions');
    const compiled = jest.requireActual<typeof CompiledOwnership>(
      '@canopy/core-runtime/storage/storage-ownership.generated',
    );
    const events = createConfigCommitEvents({ epoch: 'test-epoch' });
    const preferences = createDaemonPreferences({
      dataRoot: dir,
      codec: DOMAIN_PREFERENCES_RECORD_CODEC,
      usageDataKeys: USAGE_DATA_KEYS,
      syncDirectory: () => Promise.resolve('flushed'),
      ownership: compiled.STORAGE_OWNERSHIP,
      writeVersion: 2,
      hooks: events.hooks,
      log: { error: () => undefined, warn: () => undefined },
    });
    const handlers = createCoreConfigDocumentHandlers({ preferences, events });
    type Context = Parameters<
      (typeof handlers.queries)['core.config.document.get']
    >[1];
    const context = {
      caller: {
        principalId: 'electron-main',
        clientInstanceId: 'electron-main',
      },
      metadata: {},
    } as unknown as Context;
    const readDocument = (): ReturnType<
      (typeof handlers.queries)['core.config.document.get']
    > => handlers.queries['core.config.document.get']({}, context);
    let down = false;
    let holdRead: Promise<void> | null = null;
    const subscription: {
      listener?: Parameters<PreferencesDocumentRoute['subscribe']>[0];
    } = {};
    const route: PreferencesDocumentRoute = {
      clientInstanceId: 'electron-main',
      session: () => route,
      get: async () => {
        const hold = holdRead;
        holdRead = null;
        const document = down
          ? Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'The daemon is not running.',
                retry: { kind: 'same_request' },
              }),
            )
          : readDocument();
        document.catch(() => undefined);
        await hold;
        return document;
      },
      update: () => Promise.reject(new Error('not used')),
      ownerUpdate: () => Promise.reject(new Error('not used')),
      acknowledgeLoadError: () => Promise.resolve(undefined),
      subscribe: (next) => {
        subscription.listener = next;
        return () => undefined;
      },
    };
    const rule = {
      id: 'floor-allow',
      behavior: 'allow',
      target: { kind: 'command', pattern: 'floor *' },
      createdAt: '2026-12-12T00:00:00.000Z',
      origin: 'settings',
    };
    await preferences.repository.update(() => ({
      globalApprovalRules: [rule],
    }));
    const port = createPreferenceOutboxPort<StoredDomainPreferences>({
      createClient: (seam) => createDaemonDomainPreferences(route, seam),
      applyForeignCommit: store.applyForeignPreferenceCommit,
      codec: preserveStoredKeys(
        DESKTOP_PREFERENCES_CODEC,
        CLIENT_LOCAL_PREFERENCE_KEYS,
      ),
      store: new PreferenceOutboxStore(() => dir),
      readProjection: () =>
        readPreferencesProjection(
          {
            document: mockPreferencesFilePath,
            lastGood: path.join(dir, 'preferences.last-good.json'),
            usageDataDenials: path.join(
              dir,
              'preferences.json.usage-data-denied.json',
            ),
          },
          USAGE_DATA_KEYS,
        ),
      usageDataKeys: USAGE_DATA_KEYS,
      onHostAuthorityChanged: notifyHostAuthorityChanged,
      warn: () => undefined,
      log: { error: () => undefined },
    });
    mockSelected.port = port;
    const timers = holdRetryTimers();
    try {
      await port.read('persisted');
      const { revision: before } = await readDocument();
      // The removal commits; its re-read fails, so authority is latched on
      // the rules without the allow and a retry is armed.
      await store.runSerializedWithPreferencesWrites(
        async ({ adoptCommittedDirect }) => {
          await preferences.repository.update(() => ({
            globalApprovalRules: [],
          }));
          down = true;
          try {
            await adoptCommittedDirect();
          } catch {
            revisions.markPreferencesAuthorityUnconfirmed({
              globalApprovalRules: [],
              approvalDefaults: ask,
            });
            store.retryAdopt();
          }
        },
      );
      expect(await latchedAuthority()).toEqual({
        globalApprovalRules: [],
        approvalDefaults: ask,
      });

      // The removal's own event: its re-read is sent after the commit and
      // held at the daemon.
      down = false;
      let releaseRead = (): void => undefined;
      holdRead = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const { revision } = await readDocument();
      subscription.listener?.({
        name: 'core.config.committed',
        payload: {
          commit: `config:${revision}`,
          previousRevision: before,
          revision,
          keys: ['globalApprovalRules'],
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      // The retry fires meanwhile and only reads; its read fails.
      down = true;
      timers.fire();
      await new Promise((resolve) => setImmediate(resolve));
      releaseRead();
      await flushPreferencesWrites();
      await new Promise((resolve) => setImmediate(resolve));
      await flushPreferencesWrites();

      // The event's read was sent after the commit: it shows the removal
      // and confirms authority, whatever the read-only retry did.
      expect(
        Reflect.get(await port.read('persisted'), 'globalApprovalRules'),
      ).toEqual([]);
      expect(await latchedAuthority()).toBeUndefined();
    } finally {
      timers.restore();
      down = false;
      await port.idle().catch(() => undefined);
      port.dispose();
      mockSelected.port = null;
      await preferences.repository.flush().catch(() => undefined);
    }
  });
});

describe('a widening global rule save in process while the owner connection is down (CAN-9909)', () => {
  it('refuses removal of a deny queued just ahead of it and carries the refusal through IPC', async () => {
    const store = await import('../../lib/preferences-store');
    const { readIpcOperationFailure } =
      await import('@canopy/desktop-shared/ipc/operation-failure');
    await withDaemonPreferences(async (daemon) => {
      await daemon.commit({ globalApprovalRules: [] });
      daemon.restart();
      daemon.state.writesHeld = true;
      const deny = {
        id: 'queued-deny',
        behavior: 'deny',
        target: { kind: 'command', pattern: 'deny *' },
        createdAt: '2026-12-12T00:00:00.000Z',
        origin: 'settings',
      } as const;
      const add = store.updatePreferencesFile(() => ({
        globalApprovalRules: [deny],
      }));
      const remove = store.updatePreferencesFile((current) => ({
        globalApprovalRules: current.globalApprovalRules.filter(
          (entry) => entry.id !== deny.id,
        ),
      }));
      await add;
      await expect(remove).rejects.toBeInstanceOf(
        PreferenceOutboxConditionalSaveUnsentError,
      );
      const failure = readIpcOperationFailure(
        await remove.catch((error: unknown) => error),
      );
      const { operationFailurePresentation } =
        await import('@canopy/protocol/app-errors/operation-codes');
      expect(
        failure && operationFailurePresentation(failure)?.appErrorCode,
      ).toBe('external.preference_change_unsent');
      expect(failure).toMatchObject({
        status: 'unavailable',
        code: 'core.config.conditionalSaveUnsent',
        effects: 'none',
      });
      expect(daemon.pending()).toBe(1);
    });
  });

  it('is refused with a typed error, reports nothing saved and queues nothing', async () => {
    const store = await import('../../lib/preferences-store');
    await withDaemonPreferences(async (daemon) => {
      const allow = {
        id: 'widening-allow',
        behavior: 'allow',
        target: { kind: 'command', pattern: 'widen *' },
        createdAt: '2026-12-12T00:00:00.000Z',
        origin: 'settings',
      } as const;
      await daemon.commit({ globalApprovalRules: [] });
      daemon.restart();
      daemon.state.writesHeld = true;
      const save = store.updatePreferencesFile(
        (existing) => ({
          globalApprovalRules: [...existing.globalApprovalRules, allow],
        }),
        undefined,
        { route: 'internal', conditional: true },
      );
      await expect(save).rejects.toMatchObject({
        code: 'PREFERENCES_CONDITIONAL_SAVE_UNSENT',
      });
      const { readIpcOperationFailure } =
        await import('@canopy/desktop-shared/ipc/operation-failure');
      expect(
        readIpcOperationFailure(await save.catch((error: unknown) => error)),
      ).toMatchObject({
        status: 'unavailable',
        code: 'core.config.conditionalSaveUnsent',
        effects: 'none',
      });
      expect(daemon.pending()).toBe(0);
      daemon.state.writesHeld = false;
      await daemon.drain();
      expect(
        (await readPreferencesRecord('preferences.json'))?.globalApprovalRules,
      ).toEqual([]);
    });
  });
});

describe('App Advisor config reads come from the authority its updates commit in (CAN-9905)', () => {
  it('reads ledger, profile, navigation and accountProxy from the daemon, keeps them in main while saves are queued, and keeps excluded agent and bridge reads in process', async () => {
    const [
      daemonReadRoute,
      appAdvisorRoute,
      { LOCAL_DESKTOP_AUTHORITY_ID },
      { createCoreAppAdvisorWorkspaceRuntime },
      { BRAND },
      { CORE_APP_ADVISOR_WORKSPACE_GRANTS },
      { markCanopyAnswer },
      { CanopyOperationError },
    ] = await Promise.all([
      import('../../canopy-runtime/daemon-config-read-route'),
      import('../../lib/daemon-app-advisor-route'),
      import('../../canopy-runtime/desktop-runtime-identity'),
      import('@canopy/core-runtime/node/app-advisor'),
      import('@canopy/brand/current'),
      import('@canopy/protocol/canopy-core'),
      import('@canopy/core-client/outcome'),
      import('@canopy/core-runtime'),
    ]);
    const advisorCaller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:advisor-chat',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp' as const,
      grants: ['core.config.read' as const],
    };
    const contextFor = (
      caller: CanopyHandlerContext['caller'],
    ): CanopyHandlerContext => ({
      requestId: randomUUID(),
      caller,
      metadata: {},
      signal: new AbortController().signal,
    });
    const advisor = contextFor(advisorCaller);
    const advisorWrite = contextFor({
      ...advisorCaller,
      grants: ['core.config.write'],
    });
    await withDaemonPreferences(async (daemon) => {
      const { state, readDaemonNamespace, daemonUpdate } = daemon;
      await readPreferencesFile();
      // App Advisor settings reads and updates both commit through
      // core-daemon (`core.appAdvisor.settings.{read,save}`) rather than an
      // in-process settings file (CAN-9910); wire the daemon workspace runtime
      // over `dir` behind the real daemon route.
      const appAdvisorRuntime = createCoreAppAdvisorWorkspaceRuntime({
        dataRoot: dir,
        projectConfigDirName: BRAND.storage.projectConfigDirNames[0],
        touchAllWorkEntries: () => Promise.resolve(),
      });
      const appAdvisorInstructions =
        appAdvisorRuntime.module.handlers.instructions;
      const appAdvisorQueries = appAdvisorRuntime.module.handlers.queries;
      const appAdvisorOps = new Set([
        ...Object.keys(appAdvisorInstructions),
        ...Object.keys(appAdvisorQueries),
      ]);
      const appAdvisorDaemonOps: string[] = [];
      const invokeAppAdvisorDaemon = async (
        registry: Record<string, unknown>,
        operation: string,
        params: Record<string, unknown>,
        options?: {
          metadata?: { idempotencyKey?: string };
          markDispatched?: () => void;
        },
      ): Promise<unknown> => {
        appAdvisorDaemonOps.push(operation);
        options?.markDispatched?.();
        const handler = registry[operation] as (
          p: Record<string, unknown>,
          ctx: unknown,
        ) => Promise<unknown>;
        try {
          return await handler(params, {
            requestId: randomUUID(),
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:app-advisor-workspace',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              dispatchTagPrincipal: 'local-desktop',
              grants: [
                CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
                CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
                CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
                CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite,
              ],
            },
            metadata: options?.metadata ?? {},
            signal: new AbortController().signal,
          });
        } catch (error) {
          if (error instanceof CanopyOperationError) {
            throw markCanopyAnswer(new CanopyClientError(error.payload));
          }
          throw error;
        }
      };
      type WorkspaceSenderHost = Parameters<
        typeof appAdvisorRoute.appAdvisorWorkspaceSender
      >[0];
      const appAdvisorSender = appAdvisorRoute.appAdvisorWorkspaceSender({
        selected: (): boolean => true,
        connections: (): {
          get: () => Promise<object>;
          idle: () => Promise<boolean>;
        } => ({
          get: (): Promise<object> =>
            Promise.resolve({
              client: {
                manifest: {
                  has: (_kind: string, operation: string): boolean =>
                    appAdvisorOps.has(operation),
                },
                identity: { runtimeId: 'rt-test', buildVersion: 'test' },
                signal: new AbortController().signal,
                query: (
                  operation: string,
                  params: Record<string, unknown>,
                  options?: {
                    metadata?: { idempotencyKey?: string };
                    markDispatched?: () => void;
                  },
                ): Promise<unknown> =>
                  invokeAppAdvisorDaemon(
                    appAdvisorQueries,
                    operation,
                    params,
                    options,
                  ),
                instruction: (
                  operation: string,
                  params: Record<string, unknown>,
                  options?: {
                    metadata?: { idempotencyKey?: string };
                    markDispatched?: () => void;
                  },
                ): Promise<unknown> =>
                  invokeAppAdvisorDaemon(
                    appAdvisorInstructions,
                    operation,
                    params,
                    options,
                  ),
              },
              isClosed: (): boolean => false,
              close: (): Promise<void> => Promise.resolve(),
            }),
          idle: (): Promise<boolean> => Promise.resolve(false),
        }),
        filesContext: (): Promise<{
          authorityId: string;
          canonicalDataRoot: string;
        }> =>
          Promise.resolve({
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            canonicalDataRoot: dir,
          }),
        sameDataRoot: (candidate: string): Promise<boolean> =>
          Promise.resolve(candidate === dir),
        health: {
          isLatched: (): boolean => false,
          enableConsumer: (): void => undefined,
          noteFallback: (): void => undefined,
        },
        onLeaseActive: (): (() => void) => (): void => undefined,
        adoptOwner: (): Promise<null> => Promise.resolve(null),
        isAnotherBuild: (): boolean => false,
      } as unknown as WorkspaceSenderHost);
      appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests(
        appAdvisorSender,
      );
      const daemonReadSpy = jest
        .spyOn(daemonReadRoute, 'readConfigNamespaceInDaemon')
        .mockImplementation((params) => readDaemonNamespace(params.namespace));
      try {
        const routedUpdates: { namespace: string; expectedRevision: number }[] =
          [];
        // The update commits in the daemon's own handler, against the
        // document the daemon read was served from; the git namespace is
        // stubbed so an in-process git read never asks the GitHub CLI.
        const readGit = jest.fn(() =>
          Promise.resolve({
            branchName: {
              instructions: '',
              prefixMode: 'none' as const,
              prefix: null,
            },
            pullRequest: { instructions: '' },
            commitMessage: { instructions: '' },
          }),
        );
        const adapter = createCoreConfigAdapter(
          { readGit },
          {
            routeToDaemon: true,
            daemonRoute: async (params, context) => {
              routedUpdates.push({
                namespace: params.namespace,
                expectedRevision: params.expectedRevision,
              });
              const committed = await daemonUpdate(params, {
                ...context,
                metadata: { idempotencyKey: params._meta.idempotencyKey },
              });
              // Stands in for main's refresh on the daemon's
              // core.config.committed event, already finished here (in
              // production it runs asynchronously). This fixture's
              // subscription delivers no events, so without it each changing
              // update waits out the adapter's whole bounded catch-up
              // (about 1 s each), most of Jest's 5 s budget.
              const port = mockSelected.port;
              if (!port?.refresh) throw new Error('daemon-owned port missing');
              await port.refresh();
              return committed;
            },
          },
        );
        const get = adapter.queries?.['core.config.get'];
        const update = adapter.instructions?.['core.config.update'];
        if (!get || !update)
          throw new Error('config namespace handlers missing');

        // One authority: the revision the Advisor reads from the daemon is
        // the one its update names, and the update commits against it.
        for (const [namespace, patch] of [
          ['ledger', { agentRecordingEnabled: false }],
          ['profile', { role: 'other' }],
          // Navigation is a removed setting held at `code`; its read still
          // has to carry the revision the update commits against.
          ['navigation', { mode: 'code' }],
          ['accountProxy', { routeClaude: false }],
        ] as const) {
          daemonReadSpy.mockClear();
          const read = await get({ namespace, scope: {} }, advisor);
          expect(daemonReadSpy).toHaveBeenCalledTimes(1);
          expect(daemonReadSpy.mock.calls[0]?.[0]).toMatchObject({ namespace });
          const committed = await update(
            {
              namespace,
              patch,
              expectedRevision: read.revision,
              _meta: { idempotencyKey: randomUUID() },
            } as never,
            advisorWrite,
          );
          expect(routedUpdates.at(-1)).toEqual({
            namespace,
            expectedRevision: read.revision,
          });
          expect(committed.value).toMatchObject(patch);
          daemonReadSpy.mockClear();
          const after = await get({ namespace, scope: {} }, advisor);
          expect(daemonReadSpy).toHaveBeenCalledTimes(1);
          expect(after.revision).toBe(committed.revision);
        }

        // Agent-action callers keep the namespaces whose updates main
        // commits (and appAdvisor, which routes via core.appAdvisor.settings.*)
        // off the core.config.get daemon route, and the agent tools' git reads
        // stay in process.
        // GetGitPreferences uses the gitPreferences row in agent-core-operations.ts.
        const gitToolCaller = contextFor({
          principalId: 'desktop-agent-git-preferences',
          clientInstanceId: 'desktop-main',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'mcp',
          grants: ['core.config.read'],
        });
        const negatives: readonly [string, CanopyHandlerContext][] = [
          ['agent', advisor],
          ['memory', advisor],
          ['appAdvisor', advisor],
          ['onboardingTips', advisor],
          ['suggestions', advisor],
          ['git', advisor],
          ['git', gitToolCaller],
          ['ledger', gitToolCaller],
          [
            'ledger',
            contextFor({
              ...advisorCaller,
              principalId: 'remote-device:controller-1',
              clientInstanceId: 'remote-bridge:1',
            }),
          ],
          [
            'ledger',
            contextFor({
              ...advisorCaller,
              principalId: 'remote-device:controller-1',
            }),
          ],
          [
            'ledger',
            contextFor({ ...advisorCaller, authorityId: 'peer-desktop' }),
          ],
          [
            'ledger',
            contextFor({
              ...advisorCaller,
              principalId: 'desktop-agent-memory',
            }),
          ],
          [
            'ledger',
            contextFor({ ...advisorCaller, interfaceKind: 'desktop' }),
          ],
        ];
        daemonReadSpy.mockClear();
        appAdvisorDaemonOps.length = 0;
        for (const [namespace, context] of negatives)
          await get({ namespace, scope: {} }, context);
        expect(readGit).toHaveBeenCalledTimes(2);
        expect(daemonReadSpy).not.toHaveBeenCalled();
        expect(appAdvisorDaemonOps).toEqual(['core.appAdvisor.settings.read']);

        // App Advisor's own reads and updates share the same daemon authority
        // (`core.appAdvisor.settings.{read,save}`): the read revision commits
        // cleanly and the follow-up read reflects the committed revision.
        appAdvisorDaemonOps.length = 0;
        const appAdvisorRead = await get(
          { namespace: 'appAdvisor', scope: {} },
          advisor,
        );
        const appAdvisorCommitted = await update(
          {
            namespace: 'appAdvisor',
            patch: { autoArchiveDays: 14 },
            expectedRevision: appAdvisorRead.revision,
            _meta: { idempotencyKey: randomUUID() },
          } as never,
          advisorWrite,
        );
        expect(appAdvisorCommitted.value).toMatchObject({
          autoArchiveDays: 14,
        });
        const appAdvisorAfter = await get(
          { namespace: 'appAdvisor', scope: {} },
          advisor,
        );
        expect(appAdvisorAfter.revision).toBe(appAdvisorCommitted.revision);
        expect(appAdvisorAfter.value).toMatchObject({ autoArchiveDays: 14 });
        expect(appAdvisorDaemonOps).toEqual([
          'core.appAdvisor.settings.read',
          'core.appAdvisor.settings.save',
          'core.appAdvisor.settings.read',
        ]);
        expect(daemonReadSpy).not.toHaveBeenCalled();

        // Queued saves keep the Advisor's reads on main's outbox overlay.
        state.writesHeld = true;
        await updatePreferencesFile(() => ({
          ledgerAgentRecordingEnabled: true,
          skillSuggestionsEnabled: false,
        }));
        const ledgerWhileHeld = await get(
          { namespace: 'ledger', scope: {} },
          advisor,
        );
        const profileWhileHeld = await get(
          { namespace: 'profile', scope: {} },
          advisor,
        );
        expect(ledgerWhileHeld.value).toEqual({ agentRecordingEnabled: true });
        expect(profileWhileHeld.value).toMatchObject({
          skillSuggestionsEnabled: false,
        });
        expect(daemonReadSpy).not.toHaveBeenCalled();
      } finally {
        appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests(undefined);
        daemonReadSpy.mockRestore();
      }
    });
  });
});

// CAN-9913 PR 7.11n (Ruling 17:00 option b): core.config.get from this
// computer's own windows, routed to the daemon, fails closed on a daemon
// outage; main's preferences reads for a Remote Control bridge and local
// agent-action reads of daemon-routable namespaces (CAN-9905 / #13400) keep
// their in-process outage fallback. Only the daemon session, its health and
// the host platform are doubled; the adapter's caller split and the route's
// refusal logic run.
import type * as ConfigFailClosedHealth from '../../canopy-runtime/electron-daemon-health';
import type * as ConfigFailClosedAccess from '../../canopy-runtime/electron-daemon-access';
import type * as ConfigFailClosedPlatform from '@canopy/core-platform';
import type * as ConfigFailClosedRuntime from '../../canopy-runtime/desktop-runtime';
import type * as ConfigFailClosedBridge from '../../remote-control/host/bridge-window';
import type * as ConfigFailClosedConnection from '../../canopy-runtime/electron-daemon-connection';
import type * as ConfigFailClosedAdapter from '../../canopy-runtime/core-config-adapter';
import type { CanopyCallerDescriptor as ConfigFailClosedCaller } from '@canopy/protocol/canopy-core';

describe('core.config.get fails closed on a daemon outage for a local window (CAN-9913 PR 7.11n)', () => {
  const caller = (
    principalId: string,
    clientInstanceId: string,
    interfaceKind: ConfigFailClosedCaller['interfaceKind'] = 'desktop',
  ): ConfigFailClosedCaller => ({
    principalId,
    clientInstanceId,
    authorityId: 'local-desktop',
    interfaceKind,
    grants: ['core.config.read'],
  });
  const WINDOW = caller('local-desktop-user', 'electron-web-contents:7');
  const RELAY = caller('local-desktop-renderer:main', 'renderer-relay:main-1');
  const WINDOW_PREFERENCES = caller(
    'local-desktop-user',
    'desktop-main-preferences:window',
  );
  const BRIDGE_PREFERENCES = caller(
    'local-desktop-user',
    'desktop-main-preferences',
  );
  const REMOTE_BRIDGE = caller('remote-device:phone-1', 'remote-bridge:12');
  const AGENT_ACTION = caller(
    'local-desktop-user',
    'agent-action:chat-1',
    'mcp',
  );
  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const DAEMON_DOCUMENT = {
    namespace: 'ledger',
    revision: 'daemon-rev',
    value: { agentRecordingEnabled: true },
  };

  let health: typeof ConfigFailClosedHealth;
  let access: typeof ConfigFailClosedAccess;
  let platform: typeof ConfigFailClosedPlatform;
  let markUnreachable: (typeof ConfigFailClosedConnection)['markUnreachable'];
  let createCoreConfigAdapter: (typeof ConfigFailClosedAdapter)['createCoreConfigAdapter'];
  let DEFAULT_PREFERENCES: PreferencesData;
  let dataDir: string;

  let latched = false;
  let host = 'linux';
  let sessionSignal = new AbortController();
  let advertised = true;
  const noteFallback = jest.fn();
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connect = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const query = jest.fn<Promise<unknown>, [string, unknown]>();
  const readPreferences = jest.fn<Promise<PreferencesData>, []>();
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    health = await import('../../canopy-runtime/electron-daemon-health');
    access = await import('../../canopy-runtime/electron-daemon-access');
    platform = await import('@canopy/core-platform');
    ({ markUnreachable } =
      await import('../../canopy-runtime/electron-daemon-connection'));
    ({ createCoreConfigAdapter } =
      await import('../../canopy-runtime/core-config-adapter'));
    ({ DEFAULT_PREFERENCES } =
      await import('@canopy/desktop-shared/node/preferences/defaults'));
    dataDir = (await import('../../lib/paths')).getDataDir();
  });

  beforeEach(() => {
    latched = false;
    host = 'linux';
    advertised = true;
    sessionSignal = new AbortController();
    noteFallback.mockReset();
    filesContext.mockReset().mockImplementation(() =>
      Promise.resolve({
        authorityId: 'daemon-auth',
        canonicalDataRoot: dataDir,
      }),
    );
    query.mockReset().mockResolvedValue(DAEMON_DOCUMENT);
    connect.mockReset().mockImplementation(() =>
      Promise.resolve({
        client: {
          query: (operation: string, params: unknown) =>
            query(operation, params),
          signal: sessionSignal.signal,
          manifest: { has: (): boolean => advertised },
        },
      }),
    );
    readPreferences.mockReset().mockResolvedValue(DEFAULT_PREFERENCES);
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => latched,
        noteFallback: (...args: unknown[]): void => {
          noteFallback(...args);
        },
      } as unknown as ReturnType<
        (typeof ConfigFailClosedHealth)['getElectronDaemonHealth']
      >),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(
          () =>
            filesContext() as ReturnType<
              (typeof ConfigFailClosedAccess)['getElectronDaemonFilesContext']
            >,
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: (who: unknown, signal: unknown) => connect(who, signal),
      } as unknown as ReturnType<
        (typeof ConfigFailClosedAccess)['getElectronDaemonConnections']
      >),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(
          () =>
            host as ReturnType<
              (typeof ConfigFailClosedPlatform)['hostPlatformOperatingSystem']
            >,
        ),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const read = (
    who: ConfigFailClosedCaller | undefined,
    namespace: 'ledger' | 'onboardingTips' = 'ledger',
  ): Promise<unknown> => {
    const adapter = createCoreConfigAdapter(
      {
        readPreferences,
        preferencesLoadFailed: () => Promise.resolve(false),
        hasPendingPreferenceOutbox: () => Promise.resolve(false),
        isPreferencesDaemonOwned: () => Promise.resolve(true),
      },
      { routeToDaemon: true, daemonRoute: null },
    );
    const get = adapter.queries?.['core.config.get'];
    if (!get) throw new Error('core.config.get handler missing');
    return Promise.resolve(
      get({ namespace, scope: {} }, {
        requestId: randomUUID(),
        caller: who,
        metadata: {},
        signal: new AbortController().signal,
      } as never),
    );
  };
  const lapsedLease = (): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        kind: 'not_found',
        message:
          'This operation requires a live client lease on this connection.',
        retry: { kind: 'never' },
      }),
    );
  const refusal = (kind: string) => (): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        kind,
        message: 'refused',
        retry: { kind: 'never' },
      } as ConstructorParameters<typeof CanopyClientError>[0]),
    );

  const outages: [string, () => void, string | null][] = [
    [
      'the daemon is latched',
      (): void => {
        latched = true;
      },
      null,
    ],
    [
      'its host cannot be set up',
      (): void => {
        filesContext.mockRejectedValue(new Error('no trusted host'));
      },
      'host_unavailable',
    ],
    [
      'it is found unreachable',
      (): void => {
        connect.mockRejectedValue(
          markUnreachable(new Error('dial failed'), 'connect_timeout'),
        );
      },
      'connect_timeout',
    ],
    [
      'the session drops under the read',
      (): void => {
        query.mockImplementation(() => {
          sessionSignal.abort();
          return Promise.reject(new Error('socket closed'));
        });
      },
      'connection_lost',
    ],
    [
      'the lease lapsed',
      (): void => {
        query.mockImplementation(lapsedLease);
      },
      null,
    ],
    [
      'the daemon is stopping',
      (): void => {
        query.mockRejectedValue(
          new CanopyClientError({
            kind: 'capability_unavailable',
            code: 'core.runtime.notAdmitted',
            message:
              'This service is stopping and no longer reads configuration.',
            retry: { kind: 'never' },
          }),
        );
      },
      null,
    ],
  ];

  it.each(['linux', 'darwin', 'win32'])(
    'serves a window read from the daemon on %s',
    async (os) => {
      host = os;
      await expect(read(WINDOW)).resolves.toEqual(DAEMON_DOCUMENT);
      await expect(read(WINDOW_PREFERENCES)).resolves.toEqual(DAEMON_DOCUMENT);
      expect(readPreferences).not.toHaveBeenCalled();
    },
  );

  it('serves an agent action read of a routable namespace (ledger) from the daemon (CAN-9905)', async () => {
    await expect(read(AGENT_ACTION, 'ledger')).resolves.toEqual(
      DAEMON_DOCUMENT,
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(readPreferences).not.toHaveBeenCalled();
  });

  describe.each(outages)('when %s', (_label, arrange, reason) => {
    it.each([
      ['window IPC', WINDOW],
      ['renderer relay', RELAY],
      ["main's preferences read for a local window", WINDOW_PREFERENCES],
    ] as const)(
      'a %s read refuses as unavailable, reading nothing in process',
      async (_who, who) => {
        arrange();
        await expect(read(who)).rejects.toMatchObject(UNAVAILABLE);
        expect(readPreferences).not.toHaveBeenCalled();
        if (latched) {
          expect(filesContext).not.toHaveBeenCalled();
          expect(connect).not.toHaveBeenCalled();
        }
        expect(noteFallback.mock.calls).toEqual(
          reason === null ? [] : [['config_reads', reason]],
        );
      },
    );

    it("main's preferences read for a Remote Control bridge keeps reading in process", async () => {
      arrange();
      const document = (await read(BRIDGE_PREFERENCES)) as {
        namespace: string;
      };
      expect(document.namespace).toBe('ledger');
      expect(document).not.toEqual(DAEMON_DOCUMENT);
      expect(readPreferences).toHaveBeenCalled();
    });

    it('an agent action reading a routable namespace (ledger) reaches the daemon and falls back in process on outage (CAN-9905)', async () => {
      arrange();
      const document = (await read(AGENT_ACTION, 'ledger')) as {
        namespace: string;
      };
      expect(document.namespace).toBe('ledger');
      expect(document).not.toEqual(DAEMON_DOCUMENT);
      if (latched) {
        expect(filesContext).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      } else if (reason === 'host_unavailable') {
        expect(filesContext).toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      } else {
        expect(connect).toHaveBeenCalled();
      }
      expect(noteFallback.mock.calls).toEqual(
        reason === null ? [] : [['config_reads', reason]],
      );
      expect(readPreferences).toHaveBeenCalled();
    });

    it.each([
      ['a Remote Control bridge', REMOTE_BRIDGE, 'ledger'],
      [
        'an agent action reading a non-routable namespace (onboardingTips)',
        AGENT_ACTION,
        'onboardingTips',
      ],
      ['no caller', undefined, 'ledger'],
    ] as const)(
      '%s, never sent to the daemon, still reads in process',
      async (_who, who, namespace) => {
        arrange();
        await expect(read(who, namespace)).resolves.toMatchObject({
          namespace,
        });
        expect(filesContext).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
        expect(readPreferences).toHaveBeenCalled();
      },
    );
  });

  it.each<[string, () => void]>([
    [
      'a daemon on another data root',
      (): void => {
        filesContext.mockResolvedValue({
          authorityId: 'daemon-auth',
          canonicalDataRoot: `${dataDir}-other`,
        });
      },
    ],
    [
      'a daemon that does not advertise the read',
      (): void => {
        advertised = false;
      },
    ],
    [
      'a permission_denied refusal (an unproven peer on Windows)',
      (): void => {
        host = 'win32';
        query.mockImplementation(refusal('permission_denied'));
      },
    ],
    [
      'a capability_unavailable refusal',
      (): void => {
        query.mockImplementation(refusal('capability_unavailable'));
      },
    ],
  ])(
    '%s still reads in process for a local window',
    async (_label, arrange) => {
      arrange();
      await expect(read(WINDOW)).resolves.toMatchObject({
        namespace: 'ledger',
      });
      expect(readPreferences).toHaveBeenCalled();
    },
  );

  it("core.config.get declares the runtime's not-admitted code the stopping daemon sends", async () => {
    const { ConfigGetErrorSchema, canopyErrorSchemaDeclaresCode } =
      await import('@canopy/protocol/canopy-core');
    expect(
      canopyErrorSchemaDeclaresCode(
        ConfigGetErrorSchema,
        'core.runtime.notAdmitted',
      ),
    ).toBe(true);
  });

  it('a core.config.notFound refusal stands as the answer', async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.config.notFound',
        message: 'No such namespace.',
        retry: { kind: 'never' },
      }),
    );
    await expect(read(WINDOW)).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.config.notFound' },
    });
    expect(readPreferences).not.toHaveBeenCalled();
  });

  it('preferences:load-onboarding-tips and load-suggestions read as the local window, or as the bridge for a Remote Control sender', async () => {
    const electron = await import('electron');
    const runtimeModule: typeof ConfigFailClosedRuntime =
      await import('../../canopy-runtime/desktop-runtime');
    const bridge: typeof ConfigFailClosedBridge =
      await import('../../remote-control/host/bridge-window');
    const { registerPreferenceHandlers } = await import('../preferences');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const runtimeQuery = jest.fn((...[, params]: [string, unknown, unknown]) =>
      Promise.resolve({
        namespace: (params as { namespace: string }).namespace,
        revision: 'r',
        value: { dismissed: {} },
      }),
    );
    const { ipcMain } = electron as unknown as {
      ipcMain: { handle: jest.Mock<void, [string, unknown]> };
    };
    ipcMain.handle.mockClear();
    const local = spies.length;
    spies.push(
      jest.spyOn(runtimeModule, 'getActiveDesktopRuntime').mockReturnValue({
        query: runtimeQuery,
      } as unknown as ReturnType<
        (typeof ConfigFailClosedRuntime)['getActiveDesktopRuntime']
      >),
      jest
        .spyOn(bridge, 'isRemoteBridgeSender')
        .mockImplementation((sender) => sender.id === 99),
    );
    registerPreferenceHandlers({} as never);
    const handler = (
      channel: string,
    ): ((event: unknown) => Promise<unknown>) => {
      const found = ipcMain.handle.mock.calls.find(
        ([name]) => name === channel,
      );
      if (!found) throw new Error(`${channel} not registered`);
      return found[1] as (event: unknown) => Promise<unknown>;
    };
    for (const channel of [
      IPC_CHANNELS.preferencesLoadOnboardingTips,
      IPC_CHANNELS.preferencesLoadSuggestions,
    ]) {
      runtimeQuery.mockClear();
      await handler(channel)({ sender: { id: 7 } }).catch(() => undefined);
      await handler(channel)({ sender: { id: 99 } }).catch(() => undefined);
      expect(
        runtimeQuery.mock.calls.map(
          ([, , options]) =>
            (options as { caller: ConfigFailClosedCaller }).caller
              .clientInstanceId,
        ),
      ).toEqual([
        'desktop-main-preferences:window',
        'desktop-main-preferences',
      ]);
    }
    expect(spies.length).toBeGreaterThan(local);
  });
});

describe('core.config.update outage matrix for window and agent callers (CAN-9913 PR 7.11ak)', () => {
  // CAN-9913 L7 S5: every caller main admits for core.config.update, one
  // shape per caller kind.
  const callers = {
    window: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      interfaceKind: 'desktop',
    },
    agent: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:advisor',
      interfaceKind: 'mcp',
    },
    relay: {
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:main-1',
      interfaceKind: 'desktop',
    },
    'app advisor relay': {
      principalId: 'local-desktop-renderer:app-advisor',
      clientInstanceId: 'renderer-relay:app-advisor-1',
      interfaceKind: 'desktop',
    },
    'Remote Control bridge': {
      principalId: 'remote-device:controller-1',
      clientInstanceId: 'remote-bridge:4',
      interfaceKind: 'desktop',
    },
    'wire CLI': {
      principalId: 'local-desktop-user',
      clientInstanceId: 'cli:1',
      interfaceKind: 'cli',
    },
    'main feature': {
      principalId: 'local-desktop-user',
      clientInstanceId: 'desktop-main:settings-sync',
      interfaceKind: 'desktop',
    },
  } as const;
  type CallerKind = keyof typeof callers;

  const routed = [
    { namespace: 'ledger', patch: { agentRecordingEnabled: false } },
    { namespace: 'profile', patch: { role: 'other' } },
    { namespace: 'navigation', patch: { mode: 'code' } },
    { namespace: 'accountProxy', patch: { routeClaude: false } },
  ] as const;

  type Change =
    | (typeof routed)[number]
    | { namespace: 'appAdvisor'; patch: { autoArchiveDays: number } };
  async function harness(
    outage: 'latched' | 'unreachable' | 'writes held' | 'reachable',
  ): Promise<{
    run: (caller: CallerKind, change: Change) => Promise<unknown>;
    session: jest.Mock;
    instruction: jest.Mock;
    onFallback: jest.Mock;
    daemonRoute: jest.Mock;
    savePreferences: jest.Mock;
    saveAppAdvisorSettings: jest.Mock;
  }> {
    const { createDaemonConfigUpdateRoute } =
      await import('../../canopy-runtime/daemon-config-update-route');
    const unreachable = new Error('daemon unavailable');
    const onFallback = jest.fn();
    let committed: unknown;
    const instruction = jest.fn(
      (): Promise<never> =>
        outage === 'reachable'
          ? Promise.resolve(committed as never)
          : Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'Settings are still loading.',
                details: { reason: 'core.config.writesHeld' },
                retry: { kind: 'same_idempotency_key' },
              }),
            ),
    );
    const session = jest.fn(() => {
      if (outage === 'unreachable') return Promise.reject(unreachable);
      return Promise.resolve({
        instruction,
        query: () => Promise.reject(new Error('not a query')),
        manifest: { has: (): boolean => true },
        signal: new AbortController().signal,
      });
    });
    const route = createDaemonConfigUpdateRoute({
      platform: 'win32',
      reachable: () => outage !== 'latched',
      session,
      unreachableReason: (error) =>
        error === unreachable ? 'host_unavailable' : null,
      onFallback,
    });
    const savePreferences = jest.fn((patch: Partial<PreferencesData>) =>
      Promise.resolve({
        ...DEFAULT_PREFERENCES,
        ...patch,
      }),
    );
    const settings = { autoArchiveDays: null, archiveRetentionDays: null };
    const saveAppAdvisorSettings = jest.fn(() =>
      Promise.resolve({
        ...settings,
        autoArchiveDays: 7,
      }),
    );
    const daemonRoute = jest.fn(route.update);
    const adapter = createCoreConfigAdapter(
      {
        readPreferences: () => Promise.resolve(DEFAULT_PREFERENCES),
        preferencesLoadFailed: () => Promise.resolve(false),
        savePreferences,
        readAppAdvisorSettings: () => Promise.resolve(settings),
        saveAppAdvisorSettings,
      },
      { daemonRoute },
    );
    const get = adapter.queries?.['core.config.get'];
    const update = adapter.instructions?.['core.config.update'];
    if (!get || !update) throw new Error('config namespace handlers missing');
    const run = async (
      caller: CallerKind,
      change: Change,
    ): Promise<unknown> => {
      const idempotencyKey = randomUUID();
      const context: CanopyHandlerContext = {
        caller: {
          ...callers[caller],
          authorityId: 'local-desktop',
          grants: ['core.config.read', 'core.config.write'],
        },
        requestId: randomUUID(),
        metadata: { idempotencyKey },
        signal: new AbortController().signal,
      };
      const before = await get(
        { namespace: change.namespace, scope: {} },
        context,
      );
      // A reachable daemon commits at the revision main then reads.
      committed = { ...before, value: { ...before.value, ...change.patch } };
      return update(
        {
          ...change,
          expectedRevision: before.revision,
          _meta: { idempotencyKey },
        },
        context,
      );
    };
    return {
      run,
      session,
      instruction,
      onFallback,
      daemonRoute,
      savePreferences,
      saveAppAdvisorSettings,
    };
  }

  describe.each(['latched', 'unreachable', 'writes held'] as const)(
    '%s',
    (outage) => {
      it('refuses keyed window updates without saving in main', async () => {
        const { CanopyOperationError } = await import('@canopy/core-runtime');
        const h = await harness(outage);
        for (const change of routed) {
          const result = h.run('window', change);
          await expect(result).rejects.toBeInstanceOf(CanopyOperationError);
          await expect(result).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: { kind: 'same_idempotency_key' },
              ...(outage === 'writes held'
                ? { details: { reason: 'core.config.writesHeld' } }
                : {}),
            },
          });
        }
        expect(h.savePreferences).not.toHaveBeenCalled();
        expect(h.session).toHaveBeenCalledTimes(
          outage === 'latched' ? 0 : routed.length,
        );
        expect(h.instruction).toHaveBeenCalledTimes(
          outage === 'writes held' ? routed.length : 0,
        );
        if (outage === 'unreachable')
          expect(h.onFallback).toHaveBeenCalledWith('host_unavailable');
        else expect(h.onFallback).not.toHaveBeenCalled();
      });

      // CAN-9913 L7 S5: no caller keeps an in-process fallback on an outage.
      it.each(Object.keys(callers) as CallerKind[])(
        'refuses a keyed %s update typed unavailable without saving in main',
        async (caller) => {
          const { CanopyOperationError } = await import('@canopy/core-runtime');
          const h = await harness(outage);
          for (const change of routed) {
            const result = h.run(caller, change);
            await expect(result).rejects.toBeInstanceOf(CanopyOperationError);
            await expect(result).rejects.toMatchObject({
              payload: {
                kind: 'unavailable',
                retry: { kind: 'same_idempotency_key' },
              },
            });
          }
          expect(h.daemonRoute).toHaveBeenCalledTimes(routed.length);
          expect(h.savePreferences).not.toHaveBeenCalled();
        },
      );
    },
  );

  // CAN-9913 L7 S5 (Ruling 15:41 Q3 + R1): with the daemon reachable, every
  // caller main admits takes the one daemon route for a routed namespace.
  it.each(Object.keys(callers) as CallerKind[])(
    'sends a %s update to the daemon with its key and never saves in main',
    async (caller) => {
      const h = await harness('reachable');
      for (const change of routed) {
        await expect(h.run(caller, change)).resolves.toMatchObject({
          namespace: change.namespace,
          value: change.patch,
        });
      }
      expect(h.daemonRoute).toHaveBeenCalledTimes(routed.length);
      expect(h.instruction).toHaveBeenCalledTimes(routed.length);
      for (const [operation, , options] of h.instruction.mock.calls as [
        string,
        { _meta: { idempotencyKey: string } },
        { metadata: { idempotencyKey: string } },
      ][]) {
        expect(operation).toBe('core.config.update');
        expect(options.metadata.idempotencyKey).toEqual(expect.any(String));
      }
      expect(h.savePreferences).not.toHaveBeenCalled();
    },
  );

  it('keeps agent appAdvisor writes local and git read-only', async () => {
    const h = await harness('unreachable');
    await expect(
      h.run('agent', {
        namespace: 'appAdvisor',
        patch: { autoArchiveDays: 7 },
      }),
    ).resolves.toMatchObject({ value: { autoArchiveDays: 7 } });
    expect(h.saveAppAdvisorSettings).toHaveBeenCalledTimes(1);
    expect(h.daemonRoute).not.toHaveBeenCalled();
    const { CONFIG_WRITABLE_NAMESPACES } =
      await import('@canopy/protocol/canopy-core');
    expect(CONFIG_WRITABLE_NAMESPACES).not.toContain('git');
  });
});

describe('opencodeEnabled has one writer, the core daemon (CAN-9909)', () => {
  it('drops opencodeEnabled from every main save, caller patches included, and still saves the other keys', async () => {
    await writeFile(
      mockPreferencesFilePath,
      JSON.stringify({
        version: 1,
        preferences: {
          opencodeEnabled: false,
          keepSystemAwakeWhileAgentsActive: true,
        },
      }),
    );
    // Every main save, the renderer's generic one included, goes through
    // updatePreferencesFileWithPrevious.
    await updatePreferencesFileWithPrevious(
      () => ({ opencodeEnabled: true }),
      undefined,
      { route: 'caller' },
    );
    await updatePreferencesFile((latest) => ({
      ...latest,
      opencodeEnabled: true,
      keepSystemAwakeWhileAgentsActive: false,
    }));
    await writePreferencesFile({ opencodeEnabled: true });
    await flushPreferencesWrites();
    const record = await readPreferencesRecord('preferences.json');
    expect(record?.opencodeEnabled).not.toBe(true);
    expect(record?.keepSystemAwakeWhileAgentsActive).toBe(false);
    expect((await readPreferencesFile()).opencodeEnabled).toBe(false);
  });

  it('leaves no opencodeEnabled write in Electron main', async () => {
    const mainRoot = path.resolve(__dirname, '../..');
    const sources: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== '__scratch__')
            await walk(full);
        } else if (/\.tsx?$/.test(entry.name)) sources.push(full);
      }
    };
    await walk(mainRoot);
    const writers: string[] = [];
    for (const file of sources) {
      // Code only: comment lines are dropped. An object-literal value for the
      // key is a write; reads use `.opencodeEnabled`, and a `: boolean`
      // annotation is a declaration.
      const code = (await readFile(file, 'utf8'))
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join('\n');
      if (/\bopencodeEnabled\s*:(?!\s*boolean\b)/.test(code))
        writers.push(path.relative(mainRoot, file));
    }
    expect(sources.length).toBeGreaterThan(100);
    expect(writers).toEqual([]);
  });

  it('strips pre-upgrade queued opencodeEnabled from preference outbox entries before overlay or replay while preserving unrelated keys', async () => {
    const outboxStore = new PreferenceOutboxStore(() =>
      path.dirname(mockPreferencesFilePath),
    );
    await outboxStore.write({
      version: 1,
      producer: 'electron_main',
      revocations: [],
      entries: [
        {
          route: 'caller',
          patch: { opencodeEnabled: true },
          base: { opencodeEnabled: false },
        },
        {
          route: 'caller',
          patch: {
            opencodeEnabled: true,
            keepSystemAwakeWhileAgentsActive: false,
          },
          base: {
            opencodeEnabled: false,
            keepSystemAwakeWhileAgentsActive: true,
          },
        },
      ],
    });
    await withDaemonPreferences(async ({ other, state, drain, sends }) => {
      await other({
        opencodeEnabled: false,
        keepSystemAwakeWhileAgentsActive: true,
      });
      // Overlay before drain never surfaces opencodeEnabled: true while keeping unrelated keys.
      state.down = true;
      const beforeDrain = await readPreferencesFile();
      expect(beforeDrain.opencodeEnabled).toBe(false);
      expect(beforeDrain.keepSystemAwakeWhileAgentsActive).toBe(false);
      state.down = false;
      await drain();
      // Replay preserves unrelated keys and never sends opencodeEnabled.
      expect(sends.length).toBeGreaterThan(0);
      expect(
        sends.every((sent) => sent.patch.opencodeEnabled === undefined),
      ).toBe(true);
      const stored = await readPreferencesRecord('preferences.json');
      expect(stored?.opencodeEnabled).toBe(false);
      expect(stored?.keepSystemAwakeWhileAgentsActive).toBe(false);
    });
  });
});

// Migration equivalence (CAN-9905): main's preferences save retries a Windows
// sharing violation (core-platform rename-with-retry); the daemon-owned
// document that replaced it must complete the same save, not fail it.
describe("the daemon's preferences save on Windows (CAN-9905)", () => {
  it('retries a rename a scanner briefly blocks, as main does, instead of failing the save', async () => {
    const fsPromises =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const compiled = jest.requireActual<typeof CompiledOwnership>(
      '@canopy/core-runtime/storage/storage-ownership.generated',
    );
    const preferences = createDaemonPreferences({
      dataRoot: dir,
      codec: DOMAIN_PREFERENCES_RECORD_CODEC,
      usageDataKeys: USAGE_DATA_KEYS,
      syncDirectory: () => Promise.resolve('flushed'),
      ownership: compiled.STORAGE_OWNERSHIP,
      writeVersion: 2,
      log: { error: () => undefined, warn: () => undefined },
      platform: 'win32',
    });
    const target = path.join(dir, 'preferences.json');
    const realRename = fsPromises.rename;
    let blocked = 0;
    // As Defender holds the file just written: the first install of the
    // primary is refused with a sharing violation, the next one goes through.
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === target && blocked === 0) {
        blocked += 1;
        throw Object.assign(new Error('EPERM: operation not permitted'), {
          code: 'EPERM',
        });
      }
      return realRename(from, to);
    });
    await expect(
      preferences.repository.update(() => ({
        keepSystemAwakeWhileAgentsActive: false,
      })),
    ).resolves.toBeDefined();
    // The last-good refresh runs after the save; wait for it too.
    await preferences.repository.flush();
    expect(blocked).toBe(1);
    const stored = await readPreferencesRecord('preferences.json');
    expect(stored?.keepSystemAwakeWhileAgentsActive).toBe(false);
    expect(
      (await readdir(dir)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });
});

import { registerUsageDataPolicyRouteSuite } from './usage-data-policy-route-suite';

registerUsageDataPolicyRouteSuite();

describe('CAN-9913: model-gateway-device-use daemon module and Electron route', () => {
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';
  const ORG_C = '33333333-3333-4333-8333-333333333333';

  async function makeModuleClient(
    dataRoot: string,
    opts: {
      latch?: { admit: (writer: 'host' | 'client') => void };
      isStopped?: () => boolean;
      advertised?: ReadonlySet<string>;
    } = {},
  ): Promise<{
    mod: RuntimeModule;
    client: ModelGatewayDeviceUseClient;
  }> {
    const { createDaemonModelGatewayDeviceUseModule } =
      await import('../../../../../core-daemon/src/model-gateway-device-use');
    const mod = createDaemonModelGatewayDeviceUseModule({
      dataRoot,
      ...(opts.latch ? { latch: opts.latch } : {}),
      ...(opts.isStopped ? { isStopped: opts.isStopped } : {}),
    });
    const getHandler =
      mod.handlers.queries['core.config.modelGatewayDeviceUse.get'];
    const setHandler =
      mod.handlers.instructions['core.config.modelGatewayDeviceUse.set'];
    if (!getHandler || !setHandler) {
      throw new Error('Expected model-gateway-device-use daemon handlers');
    }
    const advertised =
      opts.advertised ??
      new Set([
        'core.config.modelGatewayDeviceUse.get',
        'core.config.modelGatewayDeviceUse.set',
      ]);
    const ctx = {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:model-gateway-device-use',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: [
          'core.config.modelGatewayDeviceUse.read' as const,
          'core.config.modelGatewayDeviceUse.write' as const,
        ],
      },
      signal: new AbortController().signal,
      metadata: {},
      requestId: 'test-req',
      operation: 'core.config.modelGatewayDeviceUse',
    };
    const query = ((name: string, params: Record<string, never>): unknown => {
      if (name !== 'core.config.modelGatewayDeviceUse.get') {
        return Promise.reject(new Error(`Unexpected query ${name}`));
      }
      return Promise.resolve().then(() => getHandler(params, ctx));
    }) as ModelGatewayDeviceUseClient['query'];
    const instruction = ((
      name: string,
      params: { organizationId: string; used: boolean },
    ): unknown => {
      if (name !== 'core.config.modelGatewayDeviceUse.set') {
        return Promise.reject(new Error(`Unexpected instruction ${name}`));
      }
      return Promise.resolve().then(() => setHandler(params, ctx));
    }) as ModelGatewayDeviceUseClient['instruction'];
    const client: ModelGatewayDeviceUseClient = {
      manifest: {
        has: (_kind, name) => advertised.has(name),
      },
      query,
      instruction,
    };
    return { mod, client };
  }

  it('persists sorted lowercase UUIDs atomically, handles missing/malformed files, and serializes concurrent writes', async () => {
    const fsPromises =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const tempDir = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-'));
    try {
      const { client } = await makeModuleClient(tempDir);
      const filePath = path.join(tempDir, 'model-gateway-device-use.json');

      await expect(
        client.query('core.config.modelGatewayDeviceUse.get', {}),
      ).resolves.toEqual({ offOrganizationIds: [] });

      // No-op enable does not create the file.
      await expect(
        client.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: true,
        }),
      ).resolves.toEqual({ changed: false, offOrganizationIds: [] });
      await expect(fsPromises.stat(filePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Concurrent opt-outs serialize without losing either update.
      const [first, second] = await Promise.all([
        client.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_B.toUpperCase(),
          used: false,
        }),
        client.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: false,
        }),
      ]);
      expect(first.changed).toBe(true);
      expect(second.changed).toBe(true);
      await expect(
        client.query('core.config.modelGatewayDeviceUse.get', {}),
      ).resolves.toEqual({ offOrganizationIds: [ORG_A, ORG_B] });

      const persisted: unknown = JSON.parse(await readFile(filePath, 'utf8'));
      expect(persisted).toEqual({
        version: 1,
        offOrganizationIds: [ORG_A, ORG_B],
      });
      if (process.platform !== 'win32') {
        const info = await fsPromises.stat(filePath);
        expect(info.mode & 0o777).toBe(0o600);
      }

      // Fresh module reads back persisted state; malformed JSON defaults to empty.
      const { client: reloaded } = await makeModuleClient(tempDir);
      await expect(
        reloaded.query('core.config.modelGatewayDeviceUse.get', {}),
      ).resolves.toEqual({ offOrganizationIds: [ORG_A, ORG_B] });

      await writeFile(filePath, '{not valid json', 'utf8');
      const { client: afterCorrupt } = await makeModuleClient(tempDir);
      await expect(
        afterCorrupt.query('core.config.modelGatewayDeviceUse.get', {}),
      ).resolves.toEqual({ offOrganizationIds: [] });
      await expect(
        afterCorrupt.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_C,
          used: false,
        }),
      ).resolves.toEqual({ changed: true, offOrganizationIds: [ORG_C] });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses symlinks, directories, oversized files, limit overflow, closed write latch, and stopping daemon', async () => {
    const fsPromises =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const { createWriteLatch } =
      await import('../../../../../core-daemon/src/write-latch');
    const { MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS } =
      await import('@canopy/protocol/canopy-core');

    // Directory at target path
    const dirCase = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-dir-'));
    try {
      await mkdir(path.join(dirCase, 'model-gateway-device-use.json'));
      const { client } = await makeModuleClient(dirCase);
      await expect(
        client.query('core.config.modelGatewayDeviceUse.get', {}),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });
      await expect(
        client.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: false,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });
    } finally {
      await rm(dirCase, { recursive: true, force: true });
    }

    // Symlink at target path (POSIX)
    if (process.platform !== 'win32') {
      const symCase = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-sym-'));
      try {
        const realTarget = path.join(symCase, 'outside.json');
        await writeFile(
          realTarget,
          JSON.stringify({ version: 1, offOrganizationIds: [ORG_A] }),
          'utf8',
        );
        await fsPromises.symlink(
          realTarget,
          path.join(symCase, 'model-gateway-device-use.json'),
        );
        const { client } = await makeModuleClient(symCase);
        await expect(
          client.query('core.config.modelGatewayDeviceUse.get', {}),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.config.modelGatewayDeviceUse.unavailable',
          },
        });
        await expect(
          client.instruction('core.config.modelGatewayDeviceUse.set', {
            organizationId: ORG_B,
            used: false,
          }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.config.modelGatewayDeviceUse.unavailable',
          },
        });
      } finally {
        await rm(symCase, { recursive: true, force: true });
      }
    }

    // Oversized file + max opt-outs cap + closed latch + stopping daemon
    const guardCase = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-guard-'));
    try {
      const filePath = path.join(guardCase, 'model-gateway-device-use.json');
      await writeFile(filePath, 'x'.repeat(200 * 1024), 'utf8');
      const { client: oversizeClient } = await makeModuleClient(guardCase);
      await expect(
        oversizeClient.query('core.config.modelGatewayDeviceUse.get', {}),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });

      const fullIds = Array.from(
        { length: MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS },
        (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      );
      await writeFile(
        filePath,
        JSON.stringify({ version: 1, offOrganizationIds: fullIds }),
        'utf8',
      );
      const { client: fullClient } = await makeModuleClient(guardCase);
      await expect(
        fullClient.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: false,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.config.modelGatewayDeviceUse.limitExceeded',
        },
      });

      await rm(filePath, { force: true });
      const latch = createWriteLatch({
        message: 'Daemon write latch closed',
        reason: 'latch_closed',
      });
      let stopping = false;
      const { client: fencedClient, mod } = await makeModuleClient(guardCase, {
        latch,
        isStopped: (): boolean => stopping,
      });
      await expect(
        fencedClient.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: false,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      latch.open();
      await expect(
        fencedClient.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: false,
        }),
      ).resolves.toEqual({ changed: true, offOrganizationIds: [ORG_A] });

      stopping = true;
      await expect(
        fencedClient.query('core.config.modelGatewayDeviceUse.get', {}),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          code: 'core.runtime.notAdmitted',
        },
      });
      stopping = false;
      const stopHook = mod.services?.[0]?.stop?.[3];
      await stopHook?.(new AbortController().signal);
      await expect(
        fencedClient.instruction('core.config.modelGatewayDeviceUse.set', {
          organizationId: ORG_A,
          used: true,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          code: 'core.runtime.notAdmitted',
        },
      });
    } finally {
      await rm(guardCase, { recursive: true, force: true });
    }
  });

  it('routes desktop access on darwin/linux/win32, fails closed on outage/unadvertised, retains confirmed opt-outs for background reads, and keeps main disk-free', async () => {
    const access =
      await import('../../canopy-runtime/electron-daemon-model-gateway-device-use-access');
    const { CONFIG_ROUTE_REGISTRY } =
      await import('../../../../../core-daemon/src/route-registry/config');
    const { DESKTOP_QUERY_DEFINITIONS } =
      await import('../../canopy-runtime/desktop-query-definitions');
    const { DESKTOP_INSTRUCTION_DEFINITIONS } =
      await import('../../canopy-runtime/desktop-instruction-definitions');

    expect(access.DAEMON_MODEL_GATEWAY_DEVICE_USE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(CONFIG_ROUTE_REGISTRY.leaseBoundOperations).toEqual(
      expect.arrayContaining([
        'core.config.modelGatewayDeviceUse.get',
        'core.config.modelGatewayDeviceUse.set',
      ]),
    );
    expect(
      Object.prototype.hasOwnProperty.call(
        DESKTOP_QUERY_DEFINITIONS,
        'core.config.modelGatewayDeviceUse.get',
      ),
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(
        DESKTOP_INSTRUCTION_DEFINITIONS,
        'core.config.modelGatewayDeviceUse.set',
      ),
    ).toBe(false);

    const tempDir = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-route-'));
    try {
      access.resetModelGatewayDeviceUseCacheForTests();
      const { client } = await makeModuleClient(tempDir);
      let latched = false;
      let notifications = 0;
      const route = {
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.resolve(client),
        isLatched: (): boolean => latched,
        notifyChanged: (): void => {
          notifications += 1;
        },
      };

      await expect(
        access.readModelGatewayDeviceOptOutsStrict(route),
      ).resolves.toEqual(new Set());
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, false, route),
      ).resolves.toBe(true);
      expect(notifications).toBe(1);
      // Idempotent repeat does not re-broadcast.
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, false, route),
      ).resolves.toBe(false);
      expect(notifications).toBe(1);

      // Latched daemon refuses strict read and write with zero fallback,
      // while background reader retains last daemon-confirmed opt-outs.
      latched = true;
      await expect(
        access.readModelGatewayDeviceOptOutsStrict(route),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, true, route),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set([ORG_A]));

      // Unadvertised operation refuses strictly.
      latched = false;
      const { client: unadvertised } = await makeModuleClient(tempDir, {
        advertised: new Set(),
      });
      await expect(
        access.readModelGatewayDeviceOptOutsStrict({
          client: (): Promise<ModelGatewayDeviceUseClient> =>
            Promise.resolve(unadvertised),
          isLatched: (): boolean => false,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
        },
      });

      // Reconciling an enforced personal gateway clears the opt-out via daemon.
      await expect(
        access.reconcileModelGatewayDeviceOptOuts(
          {
            personalModelGateway: {
              organizationId: ORG_A,
              kind: 'model-gateway',
              enforced: true,
              models: [],
              baseUrl: 'https://gateway.example',
              displayName: 'Personal',
              promptCachePassthrough: false,
            },
            personalModelGatewayConfig: undefined,
          },
          route,
        ),
      ).resolves.toEqual(new Set());
      expect(notifications).toBe(2);

      // Invalid UUID is refused before reaching daemon.
      await expect(
        access.setModelGatewayUsedOnThisComputer('not-a-uuid', false, route),
      ).rejects.toThrow('Invalid organization');

      // Eviction boundary: main/lib shim and daemon access perform zero disk I/O.
      const shimSource = await readFile(
        path.resolve(__dirname, '../../lib/model-gateway-device-use.ts'),
        'utf8',
      );
      expect(shimSource).not.toMatch(
        /node:fs|writeFileAtomically|getModelGatewayDeviceUseFilePath/,
      );
      const accessSource = await readFile(
        path.resolve(
          __dirname,
          '../../canopy-runtime/electron-daemon-model-gateway-device-use-access.ts',
        ),
        'utf8',
      );
      expect(accessSource).not.toMatch(/node:fs|writeFileAtomically/);
    } finally {
      access.resetModelGatewayDeviceUseCacheForTests();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('fails closed when the device choice is unknown, answers warm reads from the confirmed set, keeps the newest answer, and never writes after the lease ends', async () => {
    const access =
      await import('../../canopy-runtime/electron-daemon-model-gateway-device-use-access');
    const tempDir = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-closed-'));
    const unavailable = {
      payload: {
        kind: 'unavailable',
        code: 'core.config.modelGatewayDeviceUse.unavailable',
      },
    };
    try {
      access.resetModelGatewayDeviceUseCacheForTests();
      // The user opted out on this computer before main ever reached the
      // daemon in this run.
      await writeFile(
        path.join(tempDir, 'model-gateway-device-use.json'),
        JSON.stringify({ version: 1, offOrganizationIds: [ORG_A] }),
        'utf8',
      );
      const { client } = await makeModuleClient(tempDir);
      let latched = true;
      let queries = 0;
      const counted: ModelGatewayDeviceUseClient = {
        manifest: client.manifest,
        query: ((): unknown => {
          queries += 1;
          return client.query('core.config.modelGatewayDeviceUse.get', {});
        }) as ModelGatewayDeviceUseClient['query'],
        instruction: client.instruction,
      };
      const route = {
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.resolve(counted),
        isLatched: (): boolean => latched,
        notifyChanged: (): void => undefined,
      };

      const hostedPersonal = {
        personalModelGateway: {
          organizationId: ORG_A,
          kind: 'model-gateway' as const,
          enforced: false,
          models: [],
          baseUrl: 'https://gateway.example',
          displayName: 'Personal',
          promptCachePassthrough: false,
        },
        personalModelGatewayConfig: undefined,
      };

      // Never confirmed + latched daemon: unknown is not "used". Strict and
      // background reads refuse; routing readers count the optional hosted
      // Personal gateway as off and keep every other policy.
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).rejects.toMatchObject(unavailable);
      await expect(
        access.isModelGatewayUsedOnThisComputer(ORG_A, route),
      ).rejects.toMatchObject(unavailable);
      let drifts = 0;
      const stopDrift = access.onModelGatewayDeviceUseDrift(() => {
        drifts += 1;
      });
      await expect(
        access.readModelGatewayDeviceOptOutsForRouting(hostedPersonal, route),
      ).resolves.toEqual(new Set([ORG_A]));
      await expect(
        access.reconcileModelGatewayDeviceOptOuts(hostedPersonal, route),
      ).resolves.toEqual(new Set([ORG_A]));
      await expect(
        access.reconcileModelGatewayDeviceOptOuts(null, route),
      ).resolves.toEqual(new Set());

      // A host setup error carrying a native path reaches callers as fixed text.
      const setupFailure = access.readModelGatewayDeviceOptOutsStrict({
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.reject(
            new Error("EACCES: permission denied, mkdir '/Users/someone/x'"),
          ),
        isLatched: (): boolean => false,
      });
      const setupError: unknown = await setupFailure.catch(
        (error: unknown) => error,
      );
      expect(setupError).toMatchObject(unavailable);
      expect(setupError instanceof Error ? setupError.message : '').not.toMatch(
        /Users|EACCES/,
      );

      // While a re-read is pending, background readers answer at once instead
      // of queueing behind a daemon that is not answering.
      latched = false;
      await expect(
        access.isModelGatewayUsedOnThisComputer(ORG_A, route),
      ).rejects.toMatchObject(unavailable);
      expect(queries).toBe(0);

      // The re-read confirms the choice; the first answer after an unknown one
      // reaches windows and policy. Background reads then keep the opt-out
      // without a round trip, through a later outage too.
      await expect(
        access.readModelGatewayDeviceOptOutsStrict(route),
      ).resolves.toEqual(new Set([ORG_A]));
      expect(drifts).toBe(1);
      await expect(
        access.isModelGatewayUsedOnThisComputer(ORG_A, route),
      ).resolves.toBe(false);
      expect(queries).toBe(1);
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set([ORG_A]));
      latched = true;
      await expect(
        access.isModelGatewayUsedOnThisComputer(ORG_A, route),
      ).resolves.toBe(false);
      expect(queries).toBe(1);

      // Reads and saves reach the daemon one at a time, so the newest answer
      // main keeps is the daemon's latest.
      latched = false;
      let releaseRead: () => void = () => undefined;
      const slowRoute = {
        ...route,
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.resolve({
            ...counted,
            query: ((): unknown =>
              new Promise<{ offOrganizationIds: string[] }>((resolve) => {
                releaseRead = (): void =>
                  resolve({ offOrganizationIds: [ORG_A] });
              })) as ModelGatewayDeviceUseClient['query'],
          }),
      };
      const earlierRead = access.readModelGatewayDeviceOptOutsStrict(slowRoute);
      await new Promise((resolve) => setImmediate(resolve));
      const laterSave = access.setModelGatewayUsedOnThisComputer(
        ORG_A,
        true,
        route,
      );
      releaseRead();
      await expect(earlierRead).resolves.toEqual(new Set([ORG_A]));
      await expect(laterSave).resolves.toBe(true);
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set());

      // A save whose reply was lost may have committed: the choice is unknown
      // until the daemon answers again, so routing counts the hosted Personal
      // gateway as off meanwhile. A save refused before sending changes
      // nothing main knows.
      latched = true;
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, false, route),
      ).rejects.toMatchObject(unavailable);
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set());
      latched = false;
      const driftsBefore = drifts;
      const lostReply = {
        ...route,
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.resolve({
            ...counted,
            instruction: (async (
              name: 'core.config.modelGatewayDeviceUse.set',
              params: { organizationId: string; used: boolean },
            ): Promise<never> => {
              await client.instruction(name, params);
              throw new Error('socket closed');
            }) as ModelGatewayDeviceUseClient['instruction'],
          }),
      };
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, false, lostReply),
      ).rejects.toThrow('socket closed');
      // Policy re-resolves at once with the hosted Personal gateway off.
      expect(drifts).toBe(driftsBefore + 1);
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).rejects.toMatchObject(unavailable);
      await expect(
        access.readModelGatewayDeviceOptOutsForRouting(hostedPersonal, route),
      ).resolves.toEqual(new Set([ORG_A]));
      // The user retries the toggle: the daemon already holds it, so the save
      // answers unchanged, yet it is the first answer since the choice became
      // unknown, so windows and policy hear of it.
      await expect(
        access.setModelGatewayUsedOnThisComputer(ORG_A, false, route),
      ).resolves.toBe(true);
      expect(drifts).toBe(driftsBefore + 1);
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set([ORG_A]));
      stopDrift();

      // A set whose lease ended before it left the queue, or while its file
      // was written, never changes the stored choice.
      const { createDaemonModelGatewayDeviceUseModule } =
        await import('../../../../../core-daemon/src/model-gateway-device-use');
      const mod = createDaemonModelGatewayDeviceUseModule({
        dataRoot: tempDir,
      });
      const setHandler =
        mod.handlers.instructions['core.config.modelGatewayDeviceUse.set'];
      const getHandler =
        mod.handlers.queries['core.config.modelGatewayDeviceUse.get'];
      if (!setHandler || !getHandler) throw new Error('Expected handlers');
      const baseContext = {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:model-gateway-device-use',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop' as const,
          grants: [
            'core.config.modelGatewayDeviceUse.read' as const,
            'core.config.modelGatewayDeviceUse.write' as const,
          ],
        },
        metadata: {},
        requestId: 'lease-test',
        operation: 'core.config.modelGatewayDeviceUse',
      };
      const contextWith = (
        signal: AbortSignal,
      ): typeof baseContext & { signal: AbortSignal } => ({
        ...baseContext,
        signal,
      });
      const live = new AbortController();
      const ended = new AbortController();
      const first = setHandler(
        { organizationId: ORG_B, used: false },
        contextWith(live.signal),
      );
      const queued = setHandler(
        { organizationId: ORG_C, used: false },
        contextWith(ended.signal),
      );
      ended.abort();
      await expect(first).resolves.toMatchObject({ changed: true });
      await expect(queued).rejects.toMatchObject({
        payload: { code: 'core.runtime.notAdmitted' },
      });
      // The lease ends once the save left the queue and passed the write
      // latch: the check before the rename refuses it.
      const midWrite = new AbortController();
      let admits = 0;
      const fenced = createDaemonModelGatewayDeviceUseModule({
        dataRoot: tempDir,
        latch: {
          admit: (): void => {
            admits += 1;
            if (admits === 2) midWrite.abort();
          },
        },
      });
      const fencedSet =
        fenced.handlers.instructions['core.config.modelGatewayDeviceUse.set'];
      if (!fencedSet) throw new Error('Expected handlers');
      const writing = fencedSet(
        { organizationId: ORG_C, used: false },
        contextWith(midWrite.signal),
      );
      await expect(writing).rejects.toMatchObject({
        payload: { code: 'core.runtime.notAdmitted' },
      });
      await expect(getHandler({}, contextWith(live.signal))).resolves.toEqual({
        offOrganizationIds: [ORG_A, ORG_B],
      });
      const persisted: unknown = JSON.parse(
        await readFile(
          path.join(tempDir, 'model-gateway-device-use.json'),
          'utf8',
        ),
      );
      expect(persisted).toEqual({
        version: 1,
        offOrganizationIds: [ORG_A, ORG_B],
      });
      // A save that committed while main never saw its reply: the next
      // daemon read finds it, tells windows and policy, and later saves agree.
      let directDrifts = 0;
      let broadcasts = 0;
      const stopDirectDrift = access.onModelGatewayDeviceUseDrift(() => {
        directDrifts += 1;
      });
      const { client: restarted } = await makeModuleClient(tempDir);
      const driftRoute = {
        client: (): Promise<ModelGatewayDeviceUseClient> =>
          Promise.resolve(restarted),
        isLatched: (): boolean => false,
        notifyChanged: (): void => {
          broadcasts += 1;
        },
      };
      await expect(
        access.readModelGatewayDeviceOptOutsStrict(driftRoute),
      ).resolves.toEqual(new Set([ORG_A, ORG_B]));
      expect({ directDrifts, broadcasts }).toEqual({
        directDrifts: 1,
        broadcasts: 1,
      });
      await expect(
        access.readModelGatewayDeviceOptOuts(route),
      ).resolves.toEqual(new Set([ORG_A, ORG_B]));
      stopDirectDrift();
      const leftovers = (
        await jest
          .requireActual<typeof FsPromises>('node:fs/promises')
          .readdir(tempDir)
      ).filter((name) => name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    } finally {
      access.resetModelGatewayDeviceUseCacheForTests();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('grants core.config.modelGatewayDeviceUse.{read,write} only to the proven desktop peer and wires model-gateway-device-use IPC handlers', async () => {
    const { connectionCaller } =
      await import('../../../../../core-daemon/src/daemon');
    const { CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS } =
      await import('@canopy/protocol/canopy-core');

    const baseIdentity: CanopyControlConnectionIdentity = {
      connectionId: 'conn-1',
      lease: {
        clientInstanceId: 'electron-main:model-gateway-device-use',
        interfaceKind: 'desktop',
        principalId: 'local-desktop-user',
        leaseId: 'lease-1',
        label: 'Electron main',
        interactive: false,
        foreground: false,
        renewAfterMs: 30_000,
        revision: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      owner: false,
      peer: true,
      window: null,
    };
    const call = (
      identity: CanopyControlConnectionIdentity,
      preferenceGrants: readonly (
        | `core.${string}.${string}`
        | `worker.${string}.${string}`
      )[],
    ): CanopyCallerDescriptor =>
      connectionCaller(
        identity,
        'local-desktop',
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        preferenceGrants,
        [],
        [],
      );

    // Proven launching desktop peer when preferences are daemon-hosted gets both grants.
    const provenPeer = call(baseIdentity, ['core.config.read']);
    expect(provenPeer.grants).toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
    );
    expect(provenPeer.grants).toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
    );

    // Ordinary same-user peer gets neither.
    const ordinaryPeer = call({ ...baseIdentity, peer: false }, [
      'core.config.read',
    ]);
    expect(ordinaryPeer.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
    );
    expect(ordinaryPeer.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
    );

    // Renderer window gets neither.
    const windowCaller = call(
      {
        ...baseIdentity,
        window: {
          windowInstanceId: 'win-1',
          issuerLeaseId: 'lease-1',
        },
      },
      ['core.config.read'],
    );
    expect(windowCaller.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
    );
    expect(windowCaller.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
    );

    // Daemon without preferences hosted grants neither.
    const noPrefs = call(baseIdentity, []);
    expect(noPrefs.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
    );
    expect(noPrefs.grants).not.toContain(
      CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
    );

    // End-to-end IPC registration check via registerModelGatewayDeviceUseHandlers().
    const { ipcMain } = await import('electron');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const access =
      await import('../../canopy-runtime/electron-daemon-model-gateway-device-use-access');
    const { registerModelGatewayDeviceUseHandlers } =
      await import('../model-gateway-device-use');

    const tempDir = await mkdtemp(path.join(tmpdir(), 'canopy-mgdu-ipc-'));
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const handleSpy = jest
      .spyOn(ipcMain, 'handle')
      .mockImplementation((channel, listener) => {
        registered.set(channel, (...args) =>
          (listener as (...callArgs: unknown[]) => unknown)(...args),
        );
      });
    const refreshPolicy = jest.fn((): Promise<void> => Promise.resolve());
    const { client } = await makeModuleClient(tempDir);
    let latched = false;

    try {
      access.resetModelGatewayDeviceUseCacheForTests();
      registerModelGatewayDeviceUseHandlers({
        route: {
          client: (): Promise<ModelGatewayDeviceUseClient> =>
            Promise.resolve(client),
          isLatched: (): boolean => latched,
          notifyChanged: (): void => undefined,
        },
        refreshPolicy,
      });
      const readHandler = registered.get(
        IPC_CHANNELS.modelGatewayDeviceUseRead,
      );
      const setHandler = registered.get(IPC_CHANNELS.modelGatewayDeviceUseSet);
      if (!readHandler || !setHandler) {
        throw new Error('Expected model-gateway-device-use IPC handlers');
      }

      await expect(readHandler({})).resolves.toEqual([]);
      await setHandler({}, { organizationId: ORG_A, used: false });
      await expect(readHandler({})).resolves.toEqual([ORG_A]);
      expect(refreshPolicy).toHaveBeenCalledTimes(1);

      // Idempotent set does not trigger another policy refresh.
      await setHandler({}, { organizationId: ORG_A, used: false });
      expect(refreshPolicy).toHaveBeenCalledTimes(1);

      // Latched daemon rejects both IPC channels with typed operationFailure and zero fallback.
      latched = true;
      const readRejection: unknown = await Promise.resolve()
        .then(() => readHandler({}))
        .catch((error: unknown) => error);
      expect(readRejection).toBeInstanceOf(Error);
      expect(
        JSON.parse(
          readRejection instanceof Error ? readRejection.message : '{}',
        ),
      ).toMatchObject({
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
          retry: { kind: 'same_request' },
        },
      });
      const setRejection: unknown = await Promise.resolve()
        .then(() => setHandler({}, { organizationId: ORG_A, used: true }))
        .catch((error: unknown) => error);
      expect(setRejection).toBeInstanceOf(Error);
      expect(
        JSON.parse(setRejection instanceof Error ? setRejection.message : '{}'),
      ).toMatchObject({
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.modelGatewayDeviceUse.unavailable',
          retry: { kind: 'same_request' },
        },
      });
      latched = false;

      // Malformed payload throws before contacting daemon.
      await expect(
        setHandler({}, { organizationId: 'bad', used: false }),
      ).rejects.toThrow('Invalid AI gateway choice');
    } finally {
      handleSpy.mockRestore();
      access.resetModelGatewayDeviceUseCacheForTests();
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 15_000);
});

import { registerAntigravityModelsAndNotificationOfferRouteSuite } from '../../canopy-runtime/__tests__/antigravity-models-and-notification-offer-route-suite';
import { registerDaemonOrgMemberMultiRepoCreateRouteSuite } from '../../lib/__tests__/daemon-org-member-multi-repo-create-route-suite';
registerAntigravityModelsAndNotificationOfferRouteSuite();
registerDaemonOrgMemberMultiRepoCreateRouteSuite();
