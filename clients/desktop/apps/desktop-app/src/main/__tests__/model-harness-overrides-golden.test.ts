// Saved model harness overrides survive a state file that can't be read
// (CAN-7094). The registered harness assignment handlers, the desktop
// assignment controller and the override store run as production code over
// the real overrides file under a temporary data root. Only IPC registration
// is captured, and one fs seam fails reads or the corrupt-file set-aside on
// demand, so the failures are deterministic and need no file permissions.
import type * as FsPromises from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_CHANNELS, initOllamaModels } from '@canopy/desktop-shared/types';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';

const mockFaults: { read?: string; rename?: string } = {};

function mockFault(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const isOverridesFile = (path: unknown): boolean =>
    String(path).endsWith('model-harness-overrides.json');
  return {
    __esModule: true,
    ...actual,
    readFile: (
      ...args: Parameters<typeof actual.readFile>
    ): ReturnType<typeof actual.readFile> =>
      mockFaults.read !== undefined && isOverridesFile(args[0])
        ? Promise.reject(mockFault(mockFaults.read))
        : actual.readFile(...args),
    rename: (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> =>
      mockFaults.rename !== undefined &&
      isOverridesFile(args[0]) &&
      String(args[1]).includes('.corrupt-')
        ? Promise.reject(mockFault(mockFaults.rename))
        : actual.rename(...args),
  };
});

// The test reads and writes the file itself without the fault seam.
const { mkdtemp, readFile, readdir, rm, writeFile } =
  jest.requireActual<typeof FsPromises>('node:fs/promises');

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

import {
  registerModelHarnessAssignmentHandlers,
  setModelHarnessAssignmentController,
} from '../ipc/model-harness-assignments';
import {
  modelHarnessAssignmentController,
  resetModelHarnessRegistryForTests,
} from '../models/model-registry';

// Ollama models run on Codex by default and may be moved to Claude, so both
// are configurable with no account, gateway or runtime.
const SAVED = 'ollama-saved-model';
const EDITED = 'ollama-edited-model';
const SAVED_FILE = `${JSON.stringify(
  { version: 1, overrides: { [SAVED]: 'claude' } },
  null,
  2,
)}\n`;
const CORRUPT_FILE = '{"version": 1, "overrides": {';

let root = '';
let originalDataDir: string | undefined;

function overridesPath(): string {
  return join(root, 'model-harness-overrides.json');
}

function invoke(channel: string, request?: unknown): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`Missing ${channel} handler`);
  return handler({ sender: {} }, request);
}

function setHarness(modelId: string, harness: string): Promise<unknown> {
  return invoke(IPC_CHANNELS.harnessAssignmentsSet, { modelId, harness });
}

function resetHarness(modelId: string): Promise<unknown> {
  return invoke(IPC_CHANNELS.harnessAssignmentsReset, { modelId });
}

async function savedOverrides(): Promise<unknown> {
  const parsed: unknown = JSON.parse(await readFile(overridesPath(), 'utf8'));
  return typeof parsed === 'object' && parsed !== null && 'overrides' in parsed
    ? parsed.overrides
    : undefined;
}

/** Starts the desktop the way main does, over the overrides file on disk. */
async function startDesktop(): Promise<void> {
  resetModelHarnessRegistryForTests();
  setModelHarnessAssignmentController(modelHarnessAssignmentController);
  await invoke(IPC_CHANNELS.harnessAssignmentsLoad);
}

beforeAll(() => {
  registerModelHarnessAssignmentHandlers();
  initOllamaModels(
    [SAVED, EDITED].map((id) => ({
      id,
      rawModelId: id.replace(/^ollama-/, ''),
      label: id,
      show: { capabilities: ['completion', 'tools'] },
    })),
  );
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-overrides-golden-'));
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirCache();
  delete mockFaults.read;
  delete mockFaults.rename;
});

afterEach(async () => {
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  resetResolvedCanopyDataDirCache();
  resetModelHarnessRegistryForTests();
  setModelHarnessAssignmentController(undefined);
  await rm(root, { recursive: true, force: true });
});

it('refuses a change while the saved overrides cannot be read, then builds on them', async () => {
  await writeFile(overridesPath(), SAVED_FILE);
  mockFaults.read = 'EIO';
  await startDesktop();

  await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*could not be read \(EIO\)/,
  );
  await expect(resetHarness(SAVED)).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE/,
  );
  await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);

  // The read recovers: the next change keeps what was saved.
  delete mockFaults.read;
  await setHarness(EDITED, 'claude');
  await expect(savedOverrides()).resolves.toEqual({
    [SAVED]: 'claude',
    [EDITED]: 'claude',
  });
});

it('leaves a corrupt overrides file in place while it cannot be set aside', async () => {
  await writeFile(overridesPath(), CORRUPT_FILE);
  mockFaults.rename = 'EACCES';
  await startDesktop();

  await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*could not be set aside \(EACCES\)/,
  );
  await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(CORRUPT_FILE);

  // Once it can be set aside, a copy is kept and the change is saved.
  delete mockFaults.rename;
  await setHarness(EDITED, 'claude');
  await expect(savedOverrides()).resolves.toEqual({ [EDITED]: 'claude' });
  const copies = (await readdir(root)).filter((name) =>
    name.startsWith('model-harness-overrides.json.corrupt-'),
  );
  expect(copies).toHaveLength(1);
  await expect(readFile(join(root, copies[0] ?? ''), 'utf8')).resolves.toBe(
    CORRUPT_FILE,
  );
});

// CAN-9459: Copilot's connection reads no longer assert the retired Copilot
// harness flag. The registered `copilot-connection:account`, `:models` and
// `:usage` handlers run as production code, in an isolated registry with only
// the Copilot connection service, the owning window lookup and the model
// broadcasts replaced: each reaches its service read for the owning window,
// and a sender with no window is still refused.
describe('Copilot connection reads (CAN-9459)', () => {
  const ACCOUNT = { host: 'github.com', login: 'person' };
  const MODELS = [{ id: 'copilot-gpt', label: 'GPT' }];
  const USAGE = { premiumRequests: { used: 3, limit: 300 } };

  /** A renderer sender whose window exists unless `windowless`. */
  function sender(windowless = false): {
    readonly sender: EventEmitter & {
      id: number;
      mainFrame: object;
      isDestroyed: () => boolean;
      windowless: boolean;
    };
    readonly senderFrame: object;
  } {
    const mainFrame = {};
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      mainFrame,
      isDestroyed: (): boolean => false,
      windowless,
    });
    return { sender: contents, senderFrame: mainFrame };
  }

  it('reads the account, models and usage with no harness flag gate', async () => {
    const reads: string[] = [];
    let published = 0;
    async function exercise({
      account,
      models,
      usage,
    }: {
      account: string;
      models: string;
      usage: string;
    }): Promise<void> {
      expect([account, models, usage]).toEqual([
        IPC_CHANNELS.copilotConnectionAccount,
        IPC_CHANNELS.copilotConnectionModels,
        IPC_CHANNELS.copilotConnectionUsage,
      ]);
      const call = (channel: string, event: unknown): Promise<unknown> => {
        // The file's IPC registration capture records these handlers too.
        const handler = mockHandlers.get(channel);
        if (!handler) throw new Error(`Missing ${channel} handler`);
        return handler(event, undefined);
      };

      await expect(call(account, sender())).resolves.toEqual(ACCOUNT);
      await expect(call(models, sender())).resolves.toEqual(MODELS);
      await expect(call(usage, sender())).resolves.toEqual(USAGE);
      expect(reads).toEqual(['account', 'models', 'usage']);
      // A model list refreshes the model registry for every window.
      expect(published).toBe(1);

      // The owning-window check stays: a sender with no window reads nothing.
      await expect(call(account, sender(true))).rejects.toThrow(
        'Copilot setup window is unavailable.',
      );
      expect(reads).toEqual(['account', 'models', 'usage']);
    }

    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('electron', () => ({
          BrowserWindow: {
            fromWebContents: (contents: {
              windowless?: boolean;
            }): object | null => (contents.windowless === true ? null : {}),
          },
        }));
        jest.doMock('../lib/web-contents-send', () => ({
          sendToWebContents: (): boolean => true,
        }));
        jest.doMock('../models/model-registry', () => ({
          broadcastModelRegistryUpdated: (): void => {
            published += 1;
          },
        }));
        jest.doMock('../remote-projection/agent-catalog-compatibility', () => ({
          notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
        }));
        jest.doMock('../copilot/connection', () => ({
          COPILOT_SETUP_TIMEOUT_MS: 60_000,
          readCopilotAccount: (): Promise<unknown> => {
            reads.push('account');
            return Promise.resolve(ACCOUNT);
          },
          listCopilotModels: (): Promise<unknown> => {
            reads.push('models');
            return Promise.resolve(MODELS);
          },
          readCopilotAccountUsage: (): Promise<unknown> => {
            reads.push('usage');
            return Promise.resolve(USAGE);
          },
        }));
        const shared = await import('@canopy/desktop-shared/types');
        const { registerCopilotConnectionHandlers } =
          await import('../ipc/copilot-connection');
        registerCopilotConnectionHandlers();
        // The handlers load the service on each call, so they run while the
        // replacements are in place.
        await exercise({
          account: shared.IPC_CHANNELS.copilotConnectionAccount,
          models: shared.IPC_CHANNELS.copilotConnectionModels,
          usage: shared.IPC_CHANNELS.copilotConnectionUsage,
        });
      });
    } finally {
      for (const name of [
        'electron',
        '../lib/web-contents-send',
        '../models/model-registry',
        '../remote-projection/agent-catalog-compatibility',
        '../copilot/connection',
      ])
        jest.dontMock(name);
    }
  });

  // CAN-7884: a connect that GitHub declined crosses IPC as its own code and
  // copy, not the generic defect, and a cancelled one as a cancellation.
  it('rejects a declined or cancelled connect with its own outcome', async () => {
    try {
      await jest.isolateModulesAsync(async () => {
        const { copilotSignInDeclinedError } =
          await import('@canopy/desktop-shared/node/copilot/setup-flow');
        const { CopilotSetupCancelledError } =
          await import('../copilot/service-errors');
        const outcomes: Error[] = [
          copilotSignInDeclinedError(),
          new CopilotSetupCancelledError(),
        ];
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: (): object => ({}) },
        }));
        jest.doMock('../lib/web-contents-send', () => ({
          sendToWebContents: (): boolean => true,
        }));
        jest.doMock('../models/model-registry', () => ({
          broadcastModelRegistryUpdated: (): void => undefined,
        }));
        jest.doMock('../remote-projection/agent-catalog-compatibility', () => ({
          notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
        }));
        // Stable builds, which show catalog copy instead of the message.
        jest.doMock('../ipc/app-error-policy', () => ({
          ipcShowsRawErrorDetail: (): boolean => false,
        }));
        jest.doMock('../copilot/connection', () => ({
          COPILOT_SETUP_TIMEOUT_MS: 60_000,
          connectCopilot: (): Promise<never> =>
            Promise.reject(outcomes.shift() ?? new Error('unexpected call')),
          listCopilotModels: (): Promise<unknown[]> => Promise.resolve([]),
        }));
        const shared = await import('@canopy/desktop-shared/types');
        const { toIpcRejection } = await import('../ipc/app-error-rejection');
        const { registerCopilotConnectionHandlers } =
          await import('../ipc/copilot-connection');
        registerCopilotConnectionHandlers();
        const connect = mockHandlers.get(
          shared.IPC_CHANNELS.copilotConnectionConnect,
        );
        if (!connect) throw new Error('Missing copilot-connection:connect');
        const crossing = async (): Promise<unknown> => {
          const thrown = await connect(sender(), undefined).then(
            () => new Error('connected'),
            (error: unknown) => error,
          );
          return JSON.parse(
            toIpcRejection(IPC_CHANNELS.copilotConnectionConnect, thrown)
              .message,
          );
        };

        await expect(crossing()).resolves.toMatchObject({
          appError: {
            code: 'external.sign_in_declined',
            kind: 'external',
            copy: { title: 'Sign-in was declined.' },
          },
          legacy:
            'Error: Sign-in was declined. Connect again and approve access to continue.',
        });
        const cancelled = await crossing();
        expect(cancelled).toMatchObject({
          legacy: 'AbortError: Copilot setup was cancelled.',
        });
        expect(cancelled).not.toHaveProperty('appError');
      });
    } finally {
      for (const name of [
        'electron',
        '../lib/web-contents-send',
        '../models/model-registry',
        '../remote-projection/agent-catalog-compatibility',
        '../ipc/app-error-policy',
        '../copilot/connection',
      ])
        jest.dontMock(name);
    }
  });
});
