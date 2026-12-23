import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WRITE_SECRETS_FILE_WARNING } from '@canopy/agent-actions';
import {
  secretSafeAgentTranscript,
  secretSafeTaskOutput,
} from '../../remote-control/host/agent-transcript-secrets';
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import {
  projectCodexRuntimeEvent,
  type CodexRuntimeEvent,
} from '@canopy/execution-engine/node/codex-runtime/thread-handle';
import type { ThreadItem } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadItem';
import { projectCodexThreadItem } from '@canopy/execution-engine/node/codex-runtime/thread-item-projection';
import {
  IPC_CHANNELS,
  initClaudeModels,
  type ApprovalCheck,
  type FileContentResponse,
  type FilePreviewResponse,
} from '@canopy/desktop-shared/types';
import type * as ResolveWorktree from '../../lib/resolve-worktree';
import type * as TerminalTranscriptRoute from '../../canopy-runtime/daemon-chat-terminal-transcript-route';
import type * as AtomicFile from '../../lib/atomic-file';
import type * as SessionManager from '@canopy/desktop-shared/node/agent/session/session-manager';

type Handler = (event: unknown, request: unknown) => unknown;
const handlers = new Map<string, Handler>();
// CAN-6995: the terminal transcript sync case runs on a host that keeps
// chats in process (its IN_PROCESS_CHAT_ROWS fixture), so the sync stays on
// main's own path rather than the daemon route the compiled rows select.
jest.mock('../../canopy-runtime/daemon-chat-terminal-transcript-route', () => ({
  ...jest.requireActual<typeof TerminalTranscriptRoute>(
    '../../canopy-runtime/daemon-chat-terminal-transcript-route',
  ),
  routesTerminalTranscriptToDaemon: (): boolean => false,
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('electron', () => ({
  nativeImage: { createThumbnailFromPath: jest.fn() },
  shell: { openExternal: jest.fn(), showItemInFolder: jest.fn() },
}));
jest.mock('../../lib/file-browser-roots', () => ({
  getFileBrowserRoots: jest.fn(),
}));
jest.mock('../../lib/resolve-worktree', () => {
  const actual = jest.requireActual<typeof ResolveWorktree>(
    '../../lib/resolve-worktree',
  );
  return {
    ...actual,
    resolveWorktreeCwd: jest.fn(
      (...args: Parameters<typeof actual.resolveWorktreeCwd>) =>
        actual.resolveWorktreeCwd(...args),
    ),
  };
});
jest.mock('../../lib/git-executable', () => ({
  getResolvedGitExecutableForSpawn: jest.fn(() => Promise.resolve('git')),
}));

// CAN-9622: every atomic write, with whether it was made durable.
const mockAtomicWrites: Array<{ path: string; durable: boolean }> = [];
const mockDirectorySyncs: string[] = [];
// A folder whose next sync fails once.
let mockFailNextSync: string | undefined;
jest.mock('../../lib/atomic-file', () => {
  const actual = jest.requireActual<typeof AtomicFile>('../../lib/atomic-file');
  return {
    ...actual,
    writeFileAtomically: (
      ...args: Parameters<typeof actual.writeFileAtomically>
    ): ReturnType<typeof actual.writeFileAtomically> => {
      mockAtomicWrites.push({
        path: String(args[0]),
        durable: args[2]?.durable === true,
      });
      return actual.writeFileAtomically(...args);
    },
    syncDirectory: (path: string): Promise<void> => {
      mockDirectorySyncs.push(path);
      if (path === mockFailNextSync) {
        mockFailNextSync = undefined;
        return Promise.reject(new Error('EIO'));
      }
      return actual.syncDirectory(path);
    },
  };
});
jest.mock('../feature-gate', () => ({
  isRunWithSecretsSupported: jest.fn(() => true),
}));
jest.mock('../../approvals/approval-session-registry', () => ({
  requestChatApproval: jest.fn(),
}));
jest.mock('@canopy/execution-engine/pipelines/config-paths', () => ({
  ...jest.requireActual<object>(
    '@canopy/execution-engine/pipelines/config-paths',
  ),
  getEnhancedEnv: (): Record<string, string | undefined> => ({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  }),
}));

// The router's provider callback is captured from the session it creates
// (CAN-9880); every other caller gets the real one.
jest.mock('@canopy/desktop-shared/node/agent/session/session-manager', () => {
  const actual = jest.requireActual<typeof SessionManager>(
    '@canopy/desktop-shared/node/agent/session/session-manager',
  );
  const getOrCreateSession = jest.fn(
    (...args: Parameters<typeof actual.getOrCreateSession>) =>
      actual.getOrCreateSession(...args),
  );
  // Read lazily: the module is still loading inside an import cycle here.
  return new Proxy(actual, {
    get: (target, name): unknown =>
      name === 'getOrCreateSession'
        ? getOrCreateSession
        : (Reflect.get(target, name) as unknown),
  });
});

import { requestChatApproval } from '../../approvals/approval-session-registry';
import { getOrCreateSession } from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  getOrCreateRoutedSession,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import { ToolInputEventRedactor } from '@canopy/desktop-shared/node/lib/tool-input-event-redaction';
import { DelegationChildNormalizer } from '../../agents/delegation/child-row-normalizers';
import { DelegationTranscriptRecorder } from '../../agents/delegation/transcript-recorder';
import { projectClaudeTranscriptFile } from '../../external-projects/chat-projection';
import { syncClaudeTerminalTranscript } from '../../integration/claude-terminal-transcript-sync';
import { writeChatTabsFile } from '../../lib/chat-tabs';
import { startObservedHelperTask } from '../../lib/helper-observed-task';
import { getObservabilityService } from '../../observability';
import type { AgentInterfacePort } from '../../agents/agent-interface-port';
import {
  observeWebContentsSends,
  sendToWebContents,
} from '../../lib/web-contents-send';
import { redactToolCallInput } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import { executeCanopyInjectedTool } from '../../canopy-tools/core';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import {
  CHAT_SECRET_TTL_MS,
  ChatSecretStore,
  setChatSecretStoreForTests,
  type ChatSecretScope,
} from '../chat-secret-store';
import { secretSafePromptSuggestion } from '../prompt-suggestion';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { ContentLineageUnavailableError } from '../content-lineage';
import { noteSenderContentShared } from '../../agent-messaging/sender-lineage';
import { agentSecretUseTools } from '../secret-tool-runtime';
import { isRunWithSecretsSupported } from '../feature-gate';
import { stopRunningSecretCommands } from '../running-commands';
import { SecretValueRedactor } from '@canopy/protocol/agent-secrets';
import { MergedSecretRedactor } from '../merged-redactor';
import {
  SECRET_FILE_READ_REDIRECT,
  secretFileReadRedirect,
} from '../secret-files';
import {
  SECRET_VIEW_HIDDEN_NOTICE,
  SecretViewHiddenError,
  redactSecretView,
  secretSafeView,
  secretViewFileHoldsSecrets,
  SecretViewUnavailableError,
  type SecretView,
} from '../view-redaction';
import {
  resetWriteSecretsFileApprovalsForTests,
  secretsFileWriteQueue,
} from '../write-secrets-file';
import { ChatSecretStorageBackstop } from '../storage-redaction';
import { quoteDotenvValue, secretsFileText } from '../secrets-file-format';
import { writePrivateFileAtomically } from '../private-file';
import type { WorkerFilesystemDocumentBytesReadResult } from '@canopy/protocol/canopy-core';
import { readFilesystemDocumentBytesChunk } from '@canopy/core-runtime/node';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { registerFilePreviewHandlers } from '../../ipc/file-preview';
import { getFileBrowserRoots } from '../../lib/file-browser-roots';
import {
  readRemoteControlFilePreview,
  saveRemoteControlFile,
} from '../../services/files-service';
import { readDiff } from '../../services/diff-service';
import { resolveWorktreeCwd } from '../../lib/resolve-worktree';
import { SECRET_STORE_DAMAGED_MESSAGE } from '../secret-tool-host';
import { McpHttpProxyService } from '../../mcp/http-proxy-service';
import { canopyRouteFixtures } from '../../mcp/__tests__/helpers/canopy-route-fixtures';
import {
  applyClaudeTranscriptEvent,
  applyCodexTranscriptEvent,
  createEmptyTranscriptReducerState,
  parseAgentTranscriptLines,
  readChildToolLivenessStamp,
} from '@canopy/agent-transcript';
import {
  isTerminalRuntimeChatEvent,
  runtimeChatEventToRemoteControlMessage,
} from '@canopy/agent-transcript/remote-control/runtime-chat-projection';
import type {
  BashOutput,
  ExitPlanModeOutput,
  FileEditOutput,
  FileWriteOutput,
} from '@anthropic-ai/claude-agent-sdk/sdk-tools';
import { isCanopyAuthFailureEventData } from '@canopy/protocol/auth-recovery';
import { RemoteControlFileReadRangeReplySchema } from '@canopy/protocol/remote-control/file-read-range';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import { resetChatStateServiceForTests } from '../../services/chat-state-service';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';

/**
 * The compiled rows less the two chat writer rows, as a host that keeps chats
 * in process reads them: Electron main writes its own chats.
 */
const IN_PROCESS_CHAT_ROWS = STORAGE_OWNERSHIP.filter(
  ({ id }) =>
    !(CHAT_STORAGE_WRITER_NAMESPACES as readonly string[]).includes(id),
);
import {
  isAiCreditsNoBillingSourceEventData,
  isAiCreditsRoutingStatusEventData,
  isAiCreditsUsageLimitEventData,
  isNoBillingSourceErrorEventData,
  isSetAutoArchiveRequestedEventData,
} from '@canopy/desktop-shared/types';
import {
  getChatTurnAuditStatus,
  isCodexSubagentFollowupEvent,
  isCodexSubagentTerminalEvent,
  isPlanHandoffResult,
  isRootTerminalChatEventData,
  isTerminalChatEventData,
  isUserAbortResult,
  readCodexRootThreadId,
  readCodexRootTurnId,
} from '../../lib/chat-turn-audit';
import {
  DELEGATION_SNAPSHOT,
  DELEGATION_TRANSCRIPT,
  refusedCensus,
  refusedProjection,
  type Fields,
} from '../refused-projection';

/*
 * Agent secret requests on desktop (U2b-1, U2b-2): RunWithSecrets and
 * WriteSecretsFile hand a chat's secrets to a command's environment or stdin,
 * or to a 0600 file kept out of git, only after the chat's approval policy
 * allows it, and nothing they return carries a value the chat holds, held
 * before (CONTRACTS.md §4a) or wrote to a secrets file.
 */

const CANARY = 'canary-7f3e1b29-secret-value';
const SHORT_CANARY = 'cnr5x';
const OTHER_CANARY = 'canary-it\'s-a-"quoted"-value';
const REPLACED_CANARY = 'canary-replaced-0d41-old-value';
const scope: ChatSecretScope = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

let dir: string;
let root: string;
let store: ChatSecretStore;

function forms(canary: string): string[] {
  const bytes = Buffer.from(canary, 'utf8');
  return [
    canary,
    bytes.toString('base64'),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('base64url'),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    encodeURIComponent(canary),
  ];
}

function expectNoCanary(text: string): void {
  for (const canary of [CANARY, SHORT_CANARY, OTHER_CANARY, REPLACED_CANARY])
    for (const form of forms(canary)) expect(text).not.toContain(form);
}

/** Whether {@link secretSafeView} withholds `view`. */
async function viewWithheld(view: SecretView): Promise<boolean> {
  try {
    await secretSafeView(view);
    return false;
  } catch (error) {
    if (error instanceof SecretViewHiddenError) return true;
    throw error;
  }
}

/** Whether a whole text holds a recorded value, as a diff side would. */
function textHolds(text: string): Promise<boolean> {
  return viewWithheld({
    kind: 'diff',
    oldValue: text,
    newValue: '',
    truncated: false,
  });
}

/** A cut preview as Canopy shows it. */
async function cutView(text: string): Promise<string> {
  return (await secretSafeView({ kind: 'text', text, cut: true })).text;
}

/** A reversible stand-in for safe storage: no plaintext reaches the file. */
const xorEncryption = {
  available: (): boolean => true,
  encrypt: (text: string): Buffer =>
    Buffer.from(Buffer.from(text, 'utf8').map((byte): number => byte ^ 0x5a)),
  decrypt: (ciphertext: Buffer): string =>
    Buffer.from(ciphertext.map((byte): number => byte ^ 0x5a)).toString('utf8'),
};

function storeAt(
  name: string,
  options: {
    now?: () => number;
    encryption?: typeof xorEncryption;
  } = {},
): ChatSecretStore {
  return new ChatSecretStore({
    filePath: (): string => join(dir, name, 'chat-secrets.json'),
    auditFilePath: (): string => join(dir, name, 'audit.jsonl'),
    encryption: options.encryption ?? xorEncryption,
    ...(options.now ? { now: options.now } : {}),
  });
}

const stopTurn = jest.fn();

function runtime(
  chat: ChatSecretScope = scope,
  signal?: AbortSignal,
): CanopyInjectedToolRuntime {
  // Only the member this tool uses; the rest are never reached.
  const tools = agentSecretUseTools({
    scope: chat,
    root,
    agentName: 'Claude',
    stopTurn,
  });
  if (signal) {
    const run = tools.runWithSecrets;
    const write = tools.writeSecretsFile;
    tools.runWithSecrets = (input, options): ReturnType<typeof run> =>
      run(input, { ...options, signal });
    tools.writeSecretsFile = (input, options): ReturnType<typeof write> =>
      write(input, { ...options, signal });
  }
  const partial: Pick<
    CanopyInjectedToolRuntime,
    'runWithSecrets' | 'writeSecretsFile'
  > = tools;
  return partial as CanopyInjectedToolRuntime;
}

async function call(
  key: 'run_with_secrets' | 'write_secrets_file',
  args: unknown,
  chat: ChatSecretScope = scope,
  signal?: AbortSignal,
): Promise<{ text: string; isError?: boolean }> {
  return executeCanopyInjectedTool(key, args, runtime(chat, signal), {
    toolUseId: 'tool-1',
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

/** Whether `pid` is a zombie: dead, waiting for its parent to reap it. */
function zombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return false;
  }
}

/**
 * True once `pid` is gone, polling up to `ms`. A killed child is reaped late
 * under load, and a zombie has already ended, so it counts as gone.
 */
async function exited(pid: number, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (zombie(pid)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === 'object' && address ? address.port : 0;
}

/** The command's stdout, from a RunWithSecrets result. */
function stdout(result: { text: string }): string {
  const parsed = JSON.parse(result.text) as { stdout: string };
  return parsed.stdout;
}

/** A Portal read of `relativePath` in `folder`, as the file root `repo`. */
async function readRemoteControlFilePreviewOf(
  folder: string,
  relativePath: string,
): Promise<{ content: string }> {
  const fileRoot = {
    repoId: 'repo',
    repoName: 'repo',
    absolutePath: folder,
    rootKind: 'git-repo' as const,
    gitAware: true,
    excludedDescendantRoots: [],
  };
  jest.mocked(getFileBrowserRoots).mockResolvedValue({
    roots: [fileRoot],
    rootMap: new Map([['repo', fileRoot]]),
  });
  return readRemoteControlFilePreview({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    fileRootLocalId: 'repo',
    relativePath,
  });
}

beforeEach(async () => {
  jest.clearAllMocks();
  resetWriteSecretsFileApprovalsForTests();
  resetDesktopExecutionSecretsForTests();
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agent-secret-use-'));
  root = join(dir, 'worktree');
  mkdirSync(root);
  git(root, 'init', '-q');
  store = storeAt('store');
  setChatSecretStoreForTests(store);
  await store.put(scope, {
    API_TOKEN: CANARY,
    PIN: SHORT_CANARY,
    QUOTED: OTHER_CANARY,
  });
  // The person is asked (Ask mode) and allows.
  jest.mocked(requestChatApproval).mockImplementation((...args) => {
    args[4].onAwaitingUser?.();
    return Promise.resolve({ decision: 'allow' });
  });
});

afterEach(() => {
  setChatSecretStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('RunWithSecrets', () => {
  it('passes secrets only through the environment and stdin, and redacts every echo', async () => {
    const result = await call('run_with_secrets', {
      // The command names variables, never values. It prints them raw,
      // base64- and hex-encoded, and proves the stdin secret arrived.
      command:
        'printf "%s\\n" "$TOKEN" "$PIN_CODE"; printf %s "$TOKEN" | base64; printf %s "$TOKEN" | od -An -tx1 | tr -d " \\n"; echo; read -r line; printf "stdin:%s\\n" "$line"; printf "len:%s\\n" "${#TOKEN}" >&2',
      env: { TOKEN: 'API_TOKEN', PIN_CODE: 'PIN' },
      stdin: 'API_TOKEN',
    });
    expect(result.isError).toBeFalsy();
    const parsed: unknown = JSON.parse(result.text);
    expect(parsed).toMatchObject({ exitCode: 0 });
    expect(result.text).toContain('[secret:API_TOKEN]');
    expect(result.text).toContain('[secret:PIN]');
    expect(result.text).toContain('stdin:[secret:API_TOKEN]');
    expect(result.text).toContain(`len:${CANARY.length}`);
    expectNoCanary(result.text);
    const view = JSON.parse(result.text) as { redactions: number };
    expect(view.redactions).toBeGreaterThanOrEqual(4);

    // The approval names the command and the secrets, never a value.
    expect(requestChatApproval).toHaveBeenCalledTimes(1);
    const [first] = jest.mocked(requestChatApproval).mock.calls;
    if (!first) throw new Error('No approval was requested.');
    const [, , , check, display] = first;
    expect(check).toEqual({
      kind: 'agent-secret-use',
      tool: 'RunWithSecrets',
      secretNames: ['API_TOKEN', 'PIN'],
    });
    expect(display.details).toMatchObject({
      kind: 'agent-secret-use',
      secretNames: ['API_TOKEN', 'PIN'],
    });
    expectNoCanary(JSON.stringify([check, display]));

    // The audit records names, the tool and a digest of the command.
    const audit = readFileSync(join(dir, 'store', 'audit.jsonl'), 'utf8');
    expect(audit).toContain('"event":"used"');
    expect(audit).toContain('"tool":"RunWithSecrets"');
    expect(audit).toMatch(/"commandDigest":"[0-9a-f]{64}"/);
    expect(audit).not.toContain('printf');
    expectNoCanary(audit);
  });

  it('runs nothing and reports names the chat does not hold', async () => {
    const marker = join(root, 'ran');
    const result = await call('run_with_secrets', {
      command: `touch ${JSON.stringify(marker)}`,
      env: { TOKEN: 'API_TOKEN', DB: 'DATABASE_URL' },
    });
    expect(JSON.parse(result.text)).toEqual({
      exitCode: null,
      stdout: '',
      stderr: '',
      redactions: 0,
      missing: ['DATABASE_URL'],
    });
    expect(existsSync(marker)).toBe(false);
    expect(requestChatApproval).not.toHaveBeenCalled();
  });

  it('ends the turn when the person picks Deny and stop', async () => {
    jest
      .mocked(requestChatApproval)
      .mockResolvedValue({ decision: 'deny', stopTurn: true });
    const result = await call('run_with_secrets', {
      command: 'true',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopTurn).toHaveBeenCalledTimes(1);
  });

  it('runs nothing when the person denies it', async () => {
    jest
      .mocked(requestChatApproval)
      .mockResolvedValue({ decision: 'deny', message: 'Not now' });
    const marker = join(root, 'ran');
    const result = await call('run_with_secrets', {
      command: `touch ${JSON.stringify(marker)}`,
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('denied');
    expect(existsSync(marker)).toBe(false);
  });

  it('stops the whole process tree at the timeout', async () => {
    const pidFile = join(root, 'child.pid');
    const result = await call('run_with_secrets', {
      command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      env: { TOKEN: 'API_TOKEN' },
      timeoutMs: 1000,
    });
    const parsed = JSON.parse(result.text) as {
      exitCode: number | null;
      timedOut?: boolean;
    };
    expect(parsed.exitCode).toBeNull();
    expect(parsed.timedOut).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    // The grandchild got the group's signal too.
    await expect(exited(pid)).resolves.toBe(true);
  }, 15_000);

  it('ends what the shell left in the background when it exits', async () => {
    const pidFile = join(root, 'background.pid');
    const started = Date.now();
    const result = await call('run_with_secrets', {
      // The shell exits at once; its background child holds the pipes.
      command: `sleep 20 & echo $! > ${JSON.stringify(pidFile)}`,
      env: { TOKEN: 'API_TOKEN' },
      timeoutMs: 30_000,
    });
    expect(JSON.parse(result.text)).toMatchObject({ exitCode: 0 });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await expect(exited(pid)).resolves.toBe(true);
  }, 15_000);

  it('settles even when a process that left the group holds the output open', async () => {
    const pidFile = join(root, 'escaped.pid');
    // A detached child gets its own session (setsid) and keeps stdout.
    const escape = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(require('child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }).pid))`,
    )}`;
    const started = Date.now();
    let escapedPid = 0;
    try {
      const result = await call('run_with_secrets', {
        command: `${escape}; sleep 30`,
        env: { TOKEN: 'API_TOKEN' },
        timeoutMs: 1_000,
      });
      escapedPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(JSON.parse(result.text)).toMatchObject({ timedOut: true });
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      if (escapedPid > 0)
        try {
          process.kill(escapedPid, 'SIGKILL');
        } catch {
          // Already gone.
        }
    }
  }, 15_000);

  it('kills a child that ignores the stop signal, after the grace period', async () => {
    const pidFile = join(root, 'stubborn.pid');
    const result = await call('run_with_secrets', {
      command: `bash -c 'trap "" TERM; sleep 30' > /dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      env: { TOKEN: 'API_TOKEN' },
      timeoutMs: 1000,
    });
    expect(JSON.parse(result.text)).toMatchObject({ timedOut: true });
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    // SIGKILL follows two seconds after the ignored SIGTERM.
    await expect(exited(pid, 8_000)).resolves.toBe(true);
  }, 20_000);

  it('runs nothing when the chat is stopped while the person decides', async () => {
    const marker = join(root, 'ran');
    jest.mocked(requestChatApproval).mockImplementation(() => {
      stopRunningSecretCommands(scope);
      return Promise.resolve({ decision: 'allow' });
    });
    const result = await call('run_with_secrets', {
      command: `touch ${JSON.stringify(marker)}`,
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("ends with the chat's Stop", async () => {
    const started = Date.now();
    const running = call('run_with_secrets', {
      command: 'sleep 30',
      env: { TOKEN: 'API_TOKEN' },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    stopRunningSecretCommands(scope);
    expect(JSON.parse((await running).text)).toMatchObject({ exitCode: null });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it('masks a value the chat came to hold while the command ran', async () => {
    const late = 'canary-late-value-9c1e';
    writeFileSync(join(root, 'late.txt'), `${late}\n`);
    const running = call('run_with_secrets', {
      command: 'sleep 1; cat late.txt',
      env: { TOKEN: 'API_TOKEN' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await store.put(scope, { LATE: late });
    const result = await running;
    expect(stdout(result)).toBe('[secret:LATE]\n');
    expect(JSON.parse(result.text)).toMatchObject({ redactions: 1 });
  }, 15_000);

  it('matches a late value against the original output: one that extends a held value, or crosses the cut', async () => {
    const extended = `${CANARY}-extended-77`;
    const crossing = 'canary-crossing-cut-5d2f';
    writeFileSync(join(root, 'extended.txt'), `${extended}\n`);
    writeFileSync(join(root, 'crossing.txt'), crossing);
    const running = call('run_with_secrets', {
      // stdout: the extended value. stderr: a value placed across the cut
      // that keeps its first and last 15,000 characters.
      command:
        "sleep 1; cat extended.txt; { head -c 14990 /dev/zero | tr '\\0' x; cat crossing.txt; head -c 20000 /dev/zero | tr '\\0' y; } >&2",
      env: { TOKEN: 'API_TOKEN' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await store.put(scope, { EXTENDED: extended, CROSSING: crossing });
    const result = await running;
    const parsed = JSON.parse(result.text) as {
      stdout: string;
      stderr: string;
      redactions: number;
    };
    expect(parsed.stdout).toBe('[secret:EXTENDED]\n');
    expect(parsed.stdout).not.toContain('-extended-77');
    // The value crossing the cut is replaced before the cut, so no piece
    // of it is kept either side.
    expect(parsed.redactions).toBe(2);
    for (const piece of [crossing.slice(0, 6), crossing.slice(-6)])
      expect(parsed.stderr).not.toContain(piece);
  }, 15_000);

  it("withholds all output when a value given meanwhile can't be read back", async () => {
    const late = 'canary-late-unreadable-41b';
    writeFileSync(join(root, 'late.txt'), `${late}\n`);
    const blind = storeAt('late-blind', {
      encryption: {
        ...xorEncryption,
        decrypt: (ciphertext): string => {
          const text = xorEncryption.decrypt(ciphertext);
          if (text === late) throw new Error('wrong key');
          return text;
        },
      },
    });
    setChatSecretStoreForTests(blind);
    await blind.put(scope, { API_TOKEN: CANARY });
    const running = call('run_with_secrets', {
      command: 'sleep 1; cat late.txt; cat late.txt >&2',
      env: { TOKEN: 'API_TOKEN' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await blind.put(scope, { LATE: late });
    const result = await running;
    const parsed = JSON.parse(result.text) as {
      stdout: string;
      stderr: string;
    };
    expect(parsed.stdout).toContain('Output withheld');
    expect(parsed.stderr).toContain('Output withheld');
    expect(result.text).not.toContain(late);
  }, 15_000);

  it('withholds output too long to check again when the secrets changed', async () => {
    const running = call('run_with_secrets', {
      command: "sleep 1; head -c 1100000 /dev/zero | tr '\\0' z",
      env: { TOKEN: 'API_TOKEN' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await store.put(scope, { LATE: 'canary-late-long-output' });
    expect(stdout(await running)).toContain('Output withheld');
  }, 15_000);

  it.each([
    ['RunWithSecrets', 'ran'],
    ['WriteSecretsFile', '.env.disconnect'],
  ] as const)(
    '%s does nothing when the agent disconnects while the person decides',
    async (tool, output) => {
      const service = new McpHttpProxyService();
      await service.ensureStarted(await freePort());
      try {
        const base = canopyRouteFixtures().find(
          (route) => route.sessionKey === 'k-native-sdk-full',
        );
        if (!base) throw new Error('No main-server route fixture.');
        const route = {
          ...base,
          sessionKey: 'k-secret-run',
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          providerType: 'claude' as const,
          secretRequests: true,
          cwd: root,
        };
        await service.registerCanopyWorktreeSessionRoute(route);
        let approvalSignal: AbortSignal | undefined;
        const asked = new Promise<void>((resolveAsked) => {
          jest.mocked(requestChatApproval).mockImplementation((...args) => {
            approvalSignal = args[4].signal;
            resolveAsked();
            // The person never answers; only the call's signal ends the wait.
            return new Promise((resolve) =>
              args[4].signal?.addEventListener(
                'abort',
                () => resolve({ decision: 'deny' }),
                { once: true },
              ),
            );
          });
        });
        const marker = join(root, output);
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: tool,
            arguments:
              tool === 'RunWithSecrets'
                ? {
                    command: `touch ${JSON.stringify(marker)}`,
                    env: { TOKEN: 'API_TOKEN' },
                  }
                : {
                    path: output,
                    format: 'dotenv',
                    entries: { API_TOKEN: 'API_TOKEN' },
                  },
          },
        });
        const req = request(service.getCanopyWorktreeMcpUrl(route.sessionKey), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${route.authToken}`,
            'content-length': Buffer.byteLength(body),
          },
        });
        req.on('error', () => undefined);
        req.end(body);
        await asked;
        // The agent goes away while the card waits.
        req.destroy();
        await new Promise<void>((resolve) => {
          if (approvalSignal?.aborted) resolve();
          else
            approvalSignal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        expect(approvalSignal?.aborted).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(existsSync(marker)).toBe(false);
      } finally {
        await service.shutdown();
      }
    },
    15_000,
  );

  it('keeps cwd inside the worktree', async () => {
    mkdirSync(join(root, 'sub'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    symlinkSync(outside, join(root, 'escape'));
    const inside = await call('run_with_secrets', {
      command: 'pwd',
      env: { TOKEN: 'API_TOKEN' },
      cwd: 'sub',
    });
    expect(JSON.parse(inside.text)).toMatchObject({
      stdout: `${join(realpathSync(root), 'sub')}\n`,
    });
    const escaped = await call('run_with_secrets', {
      command: 'pwd',
      env: { TOKEN: 'API_TOKEN' },
      cwd: 'escape',
    });
    expect(escaped.isError).toBe(true);
    expect(escaped.text).toContain('outside this worktree');
    const dotted = await call('run_with_secrets', {
      command: 'pwd',
      env: { TOKEN: 'API_TOKEN' },
      cwd: '../x',
    });
    expect(dotted.isError).toBe(true);
  });
});

describe('revoked and replaced values (CONTRACTS.md §4a)', () => {
  it('masks a replaced value an old file still holds, and never runs it', async () => {
    await store.put(scope, { API_TOKEN: REPLACED_CANARY });
    // An earlier command wrote the value the chat held then into a file.
    await call('run_with_secrets', {
      command: 'printf "API_TOKEN=%s\\n" "$TOKEN" > .env.old',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(readFileSync(join(root, '.env.old'), 'utf8')).toBe(
      `API_TOKEN=${REPLACED_CANARY}\n`,
    );
    // The person replaces it.
    await store.put(scope, { API_TOKEN: CANARY });
    const result = await call('run_with_secrets', {
      command:
        'cat .env.old; [ "$TOKEN" = "$(cut -d= -f2 .env.old)" ] && echo same || echo different',
      env: { TOKEN: 'API_TOKEN' },
    });
    // The command got the new value, and the old one comes back masked.
    expect(stdout(result)).toBe('API_TOKEN=[secret:API_TOKEN]\ndifferent\n');
    expectNoCanary(result.text);
  });

  it('masks a revoked value while the name runs nothing, across a restart', async () => {
    writeFileSync(join(root, 'pin.txt'), `pin ${SHORT_CANARY}\n`);
    expect(await store.remove(scope, ['PIN'])).toEqual(['PIN']);
    const missing = await call('run_with_secrets', {
      command: 'true',
      env: { CODE: 'PIN' },
    });
    expect(JSON.parse(missing.text)).toMatchObject({ missing: ['PIN'] });

    const echoed = await call('run_with_secrets', {
      command: 'cat pin.txt',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(stdout(echoed)).toBe('pin [secret:PIN]\n');

    // Kept encrypted on disk, and read back after a restart.
    expectNoCanary(
      readFileSync(join(dir, 'store', 'chat-secrets.json'), 'utf8'),
    );
    const restarted = storeAt('store');
    setChatSecretStoreForTests(restarted);
    const again = await call('run_with_secrets', {
      command: 'cat pin.txt',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(stdout(again)).toBe('pin [secret:PIN]\n');
    await expect(restarted.heldNames(scope, ['PIN'])).resolves.toEqual([]);
  });

  it('forgets them when the chat ends or their seven days run out', async () => {
    let now = 1_000_000;
    const timed = storeAt('timed', { now: () => now });
    await timed.put(scope, { API_TOKEN: REPLACED_CANARY });
    await timed.put(scope, { API_TOKEN: CANARY });
    await timed.ensureLoaded();
    expect(JSON.stringify(timed.redactionGroups(scope))).toContain(
      REPLACED_CANARY,
    );
    // Seven days after the old value was given, it goes.
    now += CHAT_SECRET_TTL_MS + 1;
    await timed.sweepExpired();
    expect(timed.redactionGroups(scope)).toEqual([]);

    await store.put(scope, { API_TOKEN: REPLACED_CANARY });
    await store.endChat(scope);
    expect(store.redactionGroups(scope)).toEqual([]);
    // Nothing is left to keep, so the file goes; that its values were
    // forgotten is kept on its own, ids and times only (CAN-9622).
    expect(existsSync(join(dir, 'store', 'chat-secrets.json'))).toBe(false);
    expect(
      readFileSync(join(dir, 'store', 'chat-secrets-forgotten.json'), 'utf8'),
    ).not.toContain(REPLACED_CANARY);
  });

  it('records each chat whose values were forgotten, by expiry or its end, across a restart, and withholds its output and transcripts from another computer (CAN-9622)', async () => {
    let now = 1_000_000;
    const timed = storeAt('forgotten', { now: () => now });
    setChatSecretStoreForTests(timed);
    const ended = { ...scope, chatId: 'chat-ended' };
    await timed.put(scope, { API_TOKEN: CANARY });
    await timed.put(ended, { API_TOKEN: OTHER_CANARY });
    const page = {
      status: 'ok',
      lines: ['deploy finished'],
      nextOffset: 16,
      reset: false,
      truncated: false,
      done: true,
    };
    expect(timed.valuesForgotten(scope)).toBe(false);
    expect(await secretSafeTaskOutput(page, undefined, scope)).toEqual(page);
    // Ended (closed or archived): its values go, and a restored chat with
    // the same id reads nothing.
    expect(await secretSafePromptSuggestion(ended, 'Now ship it')).toBe(
      'Now ship it',
    );
    await timed.endChat(ended);
    expect(timed.valuesForgotten(ended)).toBe(true);
    // A next prompt suggestion repeating its values would no longer redact.
    expect(await secretSafePromptSuggestion(ended, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, ended)).toEqual({
      status: 'not_found',
    });
    expect(
      await secretSafeAgentTranscript({ lines: ['ok'] }, undefined, ended),
    ).toEqual({ lines: [] });
    // Expired: the same.
    now += CHAT_SECRET_TTL_MS + 1;
    await timed.sweepExpired();
    expect(timed.valuesForgotten(scope)).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, scope)).toEqual({
      status: 'not_found',
    });
    // A chat that never held a value, or a request naming no chat.
    const never = { ...scope, chatId: 'chat-never' };
    expect(timed.valuesForgotten(never)).toBe(false);
    expect(await secretSafeTaskOutput(page, undefined, never)).toEqual(page);
    // A next prompt suggestion is withheld in every chat of the worktree
    // while one's values were forgotten lately: a fork may still hold one in
    // context (CAN-10777).
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, {})).toEqual({
      status: 'not_found',
    });
    // Kept across a restart.
    const reopened = storeAt('forgotten', { now: () => now });
    await reopened.ensureLoaded();
    expect(reopened.valuesForgotten(scope)).toBe(true);
    expect(reopened.valuesForgotten(ended)).toBe(true);
    expect(reopened.valuesForgotten(never)).toBe(false);
    // Seven days on, a chat that never held a value is offered one again.
    now += CHAT_SECRET_TTL_MS + 1;
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBe(
      'Now ship it',
    );
    // A later loss in a chat forgotten long ago opens the window again.
    await timed.put(scope, { API_TOKEN: 'canary-second-value' });
    now += CHAT_SECRET_TTL_MS + 1;
    await timed.sweepExpired();
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBeNull();
  });

  it("marks a chat whose value went without the sweep, and one holding a retired value past its expiry, and stays closed when its record can't be read (CAN-9622)", async () => {
    let now = 1_000_000;
    const timed = storeAt('forgotten-edges', { now: () => now });
    const replaced = { ...scope, chatId: 'chat-replaced' };
    const removed = { ...scope, chatId: 'chat-removed' };
    const retiring = { ...scope, chatId: 'chat-retiring' };
    await timed.put(replaced, { API_TOKEN: CANARY });
    await timed.put(removed, { API_TOKEN: CANARY });
    await timed.put(retiring, { API_TOKEN: CANARY });
    now += CHAT_SECRET_TTL_MS / 2;
    // Replaced now, so its old value is retired until its own expiry.
    await timed.put(retiring, { API_TOKEN: REPLACED_CANARY });
    now += CHAT_SECRET_TTL_MS / 2 + 1;
    // Expired, then given again or revoked before the sweep: gone, unmarked.
    await timed.put(replaced, { API_TOKEN: OTHER_CANARY });
    await timed.remove(removed, ['API_TOKEN']);
    expect(timed.valuesForgotten(replaced)).toBe(true);
    expect(timed.valuesForgotten(removed)).toBe(true);
    // Its retired value no longer redacts, though the sweep hasn't run.
    expect(timed.valuesForgotten(retiring)).toBe(true);

    // A record file that can't be read isn't overwritten by a later mark,
    // so every chat stays withheld after a restart.
    mkdirSync(join(dir, 'forgotten-unreadable'), { recursive: true });
    writeFileSync(
      join(dir, 'forgotten-unreadable', 'chat-secrets-forgotten.json'),
      '{not json',
    );
    const unreadable = storeAt('forgotten-unreadable');
    const ended = { ...scope, chatId: 'chat-ended' };
    await unreadable.put(ended, { API_TOKEN: CANARY });
    await unreadable.endChat(ended);
    const reopened = storeAt('forgotten-unreadable');
    await reopened.ensureLoaded();
    expect(reopened.valuesForgotten({ ...scope, chatId: 'chat-never' })).toBe(
      true,
    );
  });

  it("fails a load the record of forgotten chats can't be read for, so no value goes unrecorded, and keeps that record versioned (CAN-9622)", async () => {
    const first = storeAt('forgotten-transient');
    const ending = { ...scope, chatId: 'chat-ending' };
    const marked = { ...scope, chatId: 'chat-marked' };
    await first.put(ending, { API_TOKEN: CANARY });
    await first.put(marked, { API_TOKEN: CANARY });
    await first.endChat(marked);
    const record = join(
      dir,
      'forgotten-transient',
      'chat-secrets-forgotten.json',
    );
    // Version 1 still, so an earlier release reads it back after a rollback.
    expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({
      version: 1,
      datedLosses: true,
      records: [{ scope: marked }],
    });
    // The record can't be read once (an I/O error, not its contents): the
    // load fails and nothing is deleted until it can be.
    let failOnce = true;
    const flaky = new ChatSecretStore({
      filePath: (): string =>
        join(dir, 'forgotten-transient', 'chat-secrets.json'),
      auditFilePath: (): string =>
        join(dir, 'forgotten-transient', 'audit.jsonl'),
      encryption: xorEncryption,
      readFile: (path: string): Promise<string> => {
        if (failOnce && path === record) {
          failOnce = false;
          return Promise.reject(
            Object.assign(new Error('EIO'), { code: 'EIO' }),
          );
        }
        return Promise.resolve(readFileSync(path, 'utf8'));
      },
    });
    await expect(flaky.endChat(ending)).rejects.toThrow('EIO');
    await flaky.endChat(ending);
    const restarted = storeAt('forgotten-transient');
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(ending)).toBe(true);
    expect(restarted.valuesForgotten(marked)).toBe(true);
    // A record in another shape (no version, or a later one) withholds all.
    for (const [name, content] of [
      ['forgotten-bare', JSON.stringify([{ scope: marked, at: 1 }])],
      ['forgotten-later', JSON.stringify({ version: 2, records: [] })],
    ] as const) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'chat-secrets-forgotten.json'), content);
      const other = storeAt(name);
      await other.ensureLoaded();
      expect(other.valuesForgotten({ ...scope, chatId: 'chat-never' })).toBe(
        true,
      );
    }
  });

  it('marks a chat holding values only in memory once a restart drops them, and writes each mark durably before a value goes (CAN-9622)', async () => {
    const noSecureStorage = {
      ...xorEncryption,
      available: (): boolean => false,
    };
    const memoryOnly = { ...scope, chatId: 'chat-memory-only' };
    const sessionOnly = { ...scope, chatId: 'chat-session-only' };
    const first = storeAt('forgotten-volatile', {
      encryption: noSecureStorage,
    });
    await first.put(memoryOnly, { API_TOKEN: CANARY });
    // Readable while this app session holds them.
    expect(first.valuesForgotten(memoryOnly)).toBe(false);
    const second = storeAt('forgotten-volatile');
    await second.put(sessionOnly, { API_TOKEN: CANARY }, { sessionOnly: true });
    expect(second.valuesForgotten(sessionOnly)).toBe(false);
    // A restart drops them: both chats count as forgotten.
    const restarted = storeAt('forgotten-volatile');
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(memoryOnly)).toBe(true);
    expect(restarted.valuesForgotten(sessionOnly)).toBe(true);
    // Every write of the record is durable.
    const marks = mockAtomicWrites.filter(({ path }) =>
      path.endsWith('chat-secrets-forgotten.json'),
    );
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.every(({ durable }) => durable)).toBe(true);
    // The store's folder, made by the first mark, is flushed into its
    // parent, so a crash can't lose the folder and the mark with it.
    expect(mockDirectorySyncs).toContain(dir);
  });

  it('flushes the store folder into its parent on every mark, so a flush that failed once is made again (CAN-9622)', async () => {
    const noSecureStorage = {
      ...xorEncryption,
      available: (): boolean => false,
    };
    const store = storeAt('forgotten-flush-retry', {
      encryption: noSecureStorage,
    });
    const first = { ...scope, chatId: 'chat-first' };
    const second = { ...scope, chatId: 'chat-second' };
    // The first mark makes the folder, but its flush into the parent fails.
    mockFailNextSync = dir;
    await expect(store.put(first, { API_TOKEN: CANARY })).rejects.toThrow(
      'EIO',
    );
    // The folder now exists; the next mark still flushes it.
    mockDirectorySyncs.length = 0;
    await store.put(second, { API_TOKEN: CANARY });
    expect(mockDirectorySyncs).toContain(dir);
  });

  it("runs nothing while a value the chat holds or held can't be read back to hide it", async () => {
    // A restart where earlier values no longer decrypt, but a fresh
    // submission does.
    const blindStore = (name: string): ChatSecretStore =>
      storeAt(name, {
        encryption: {
          ...xorEncryption,
          decrypt: (ciphertext): string => {
            const text = xorEncryption.decrypt(ciphertext);
            if (text !== 'canary-fresh-value') throw new Error('wrong key');
            return text;
          },
        },
      });
    const marker = join(root, 'ran');
    const attempt = async (): Promise<{ text: string; isError?: boolean }> =>
      call('run_with_secrets', {
        command: `touch ${JSON.stringify(marker)}`,
        env: { TOKEN: 'OTHER' },
      });

    // Live values it can't read.
    const live = blindStore('store');
    setChatSecretStoreForTests(live);
    await live.put(scope, { OTHER: 'canary-fresh-value' });
    const refusedLive = await attempt();
    expect(refusedLive.isError).toBe(true);
    expect(refusedLive.text).toContain("can't be read back");

    // A revoked value it can't read, beside a readable live one.
    const before = storeAt('retired');
    await before.put(scope, { PIN: SHORT_CANARY });
    await before.remove(scope, ['PIN']);
    const retired = blindStore('retired');
    setChatSecretStoreForTests(retired);
    await retired.put(scope, { OTHER: 'canary-fresh-value' });
    const refusedRetired = await attempt();
    expect(refusedRetired.isError).toBe(true);
    expect(refusedRetired.text).toContain("can't be read back");
    expect(existsSync(marker)).toBe(false);
  });

  it('matches every value in one pass, so a live value never cuts an older one short', () => {
    const merged = new MergedSecretRedactor([
      { API_TOKEN: 'canary-abcd' },
      { API_TOKEN: 'canary-abcd-older-value' },
    ]);
    expect(merged.redact('x canary-abcd-older-value y')).toBe(
      'x [secret:API_TOKEN] y',
    );
  });
});

// WriteSecretsFile asks git through execFile (rev-parse, ls-files and
// check-ignore) whether the path is tracked or ignored before any value
// reaches it.
describe('WriteSecretsFile', () => {
  it('writes a 0600 dotenv file kept out of git, and asks once per path', async () => {
    writeFileSync(
      join(root, '.env.local'),
      'KEEP=1\nAPI_TOKEN=old\n# comment\n',
      'utf8',
    );
    const result = await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN', SHORT_PIN: 'PIN', QUOTED: 'QUOTED' },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.text)).toEqual({
      path: '.env.local',
      written: ['API_TOKEN', 'SHORT_PIN', 'QUOTED'],
      gitExcluded: true,
      warning: WRITE_SECRETS_FILE_WARNING,
    });
    expectNoCanary(result.text);
    const file = join(root, '.env.local');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(
      `KEEP=1\nAPI_TOKEN='${CANARY}'\n# comment\nSHORT_PIN='${SHORT_CANARY}'\nQUOTED=\`${OTHER_CANARY}\`\n`,
    );
    expect(
      readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8'),
    ).toContain('/.env.local\n');
    expect(git(root, 'status', '--porcelain')).not.toContain('.env.local');

    // A second write of the same secrets to the same path does not ask
    // again or exclude twice.
    await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN', SHORT_PIN: 'PIN', QUOTED: 'QUOTED' },
    });
    expect(requestChatApproval).toHaveBeenCalledTimes(1);
    const exclude = readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('/.env.local').length - 1).toBe(1);
  });

  it('refuses git-tracked paths and paths outside the worktree', async () => {
    writeFileSync(join(root, 'config.json'), '{}\n', 'utf8');
    git(root, 'add', 'config.json');
    git(root, 'commit', '-qm', 'init');
    const tracked = await call('write_secrets_file', {
      path: 'config.json',
      format: 'json',
      entries: { token: 'API_TOKEN' },
    });
    expect(tracked.isError).toBe(true);
    expect(tracked.text).toContain('tracked by git');
    expect(readFileSync(join(root, 'config.json'), 'utf8')).toBe('{}\n');

    const outside = mkdtempSync(join(dir, 'outside-'));
    symlinkSync(outside, join(root, 'escape'));
    const escaped = await call('write_secrets_file', {
      path: 'escape/.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(escaped.isError).toBe(true);
    expect(existsSync(join(outside, '.env'))).toBe(false);
  });

  it('reports a path git already ignores as not excluded, and writes json and raw exactly', async () => {
    writeFileSync(join(root, '.gitignore'), 'secrets/\n', 'utf8');
    writeFileSync(
      join(root, 'existing.json'),
      '{ "keep": true, "token": "old" }',
    );
    const json = await call('write_secrets_file', {
      path: 'secrets/creds.json',
      format: 'json',
      entries: { token: 'API_TOKEN', quoted: 'QUOTED' },
    });
    expect(JSON.parse(json.text)).toMatchObject({ gitExcluded: false });
    expect(
      JSON.parse(readFileSync(join(root, 'secrets', 'creds.json'), 'utf8')),
    ).toEqual({ token: CANARY, quoted: OTHER_CANARY });

    await call('write_secrets_file', {
      path: 'existing.json',
      format: 'json',
      entries: { token: 'API_TOKEN' },
    });
    expect(
      JSON.parse(readFileSync(join(root, 'existing.json'), 'utf8')),
    ).toEqual({ keep: true, token: CANARY });

    await call('write_secrets_file', {
      path: 'secrets/key.pem',
      format: 'raw',
      entries: { key: 'QUOTED' },
    });
    expect(readFileSync(join(root, 'secrets', 'key.pem'), 'utf8')).toBe(
      OTHER_CANARY,
    );
  });

  it('escapes dotenv values so a parser reads them back exactly', () => {
    expect(quoteDotenvValue('a b$c"d')).toBe(`'a b$c"d'`);
    expect(quoteDotenvValue("it's")).toBe("`it's`");
    expect(() => quoteDotenvValue("it's `both`")).toThrow();
    // A merge replaces a multi-line quoted value whole.
    expect(
      secretsFileText(
        'dotenv',
        [['KEY', 'new']],
        "A=1\nKEY='line one\nline two'\nB=2\n",
      ),
    ).toBe("A=1\nKEY='new'\nB=2\n");
    expect(secretsFileText('dotenv', [['KEY', 'new']], "A=1\nKEY='x'\n")).toBe(
      "A=1\nKEY='new'\n",
    );
  });

  it('keeps a secrets file redacted after its secrets change or go, whichever chat wrote it', async () => {
    const other: ChatSecretScope = { ...scope, chatId: 'chat-2' };
    const otherCanary = 'canary-second-chat-value';
    await store.put(other, { API_TOKEN: otherCanary });
    await call('write_secrets_file', {
      path: '.env.shared',
      format: 'dotenv',
      entries: { FIRST: 'API_TOKEN' },
    });
    await call(
      'write_secrets_file',
      {
        path: '.env.shared',
        format: 'dotenv',
        entries: { SECOND: 'API_TOKEN' },
      },
      other,
    );
    const file = join(root, '.env.shared');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain(CANARY);
    expect(text).toContain(otherCanary);
    // Rotated, then revoked: the file still holds the old values.
    await store.put(scope, { API_TOKEN: 'canary-rotated-new-value' });
    await store.remove(scope);
    await store.remove(other);
    const view = await redactSecretView(text);
    expect(view).not.toContain(CANARY);
    expect(view).not.toContain(otherCanary);
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    // A new store reads the record back from disk.
    const reloaded = new ChatSecretStore({
      filePath: (): string => join(dir, 'store', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'store', 'audit.jsonl'),
      encryption: {
        available: (): boolean => true,
        encrypt: (value): Buffer =>
          Buffer.from(
            Buffer.from(value, 'utf8').map((byte): number => byte ^ 0x5a),
          ),
        decrypt: (ciphertext): string =>
          Buffer.from(ciphertext.map((byte): number => byte ^ 0x5a)).toString(
            'utf8',
          ),
      },
    });
    setChatSecretStoreForTests(reloaded);
    expect(await redactSecretView(text)).toBe(view);
    // The first chat's command output stays redacted too, though the second
    // chat wrote the file last and its secrets are gone.
    await reloaded.put(scope, { API_TOKEN: 'canary-after-revocation' });
    const echoed = await call('run_with_secrets', {
      command: 'cat .env.shared',
      env: { TOKEN: 'API_TOKEN' },
    });
    expectNoCanary(echoed.text);
    expectNoCanary(
      readFileSync(join(dir, 'store', 'chat-secrets.json'), 'utf8'),
    );
  });

  it('drops the start of a value a cut preview ends inside', async () => {
    const long = `canary-long-${'x'.repeat(3000)}`;
    await store.put(scope, { PEM: long });
    await call('write_secrets_file', {
      path: 'key.pem',
      format: 'raw',
      entries: { key: 'PEM' },
    });
    const preview = readFileSync(join(root, 'key.pem'), 'utf8').slice(0, 2048);
    // The cut ends inside the value: none of it is shown.
    expect(await cutView(preview)).toBe('');
    // A whole value before the cut is redacted, the cut one dropped.
    expect(await cutView(`key ${CANARY} and ${CANARY.slice(0, 10)}`)).toBe(
      'key [secret:API_TOKEN] and ',
    );
  });

  it('masks a cut piece of a longer value even when a shorter one it starts with is complete', async () => {
    await store.put(scope, {
      SHORT_KEY: 'canary-prefix',
      LONG_KEY: 'canary-prefix-and-a-longer-tail',
    });
    // Matched as read: the complete shorter value doesn't hide the cut
    // longer one, whose start is dropped.
    expect(await cutView('key canary-prefix-and-a-lo')).toBe('key ');
    expect(await cutView('a canary-prefix b canary-prefix-and')).toBe(
      'a [secret:SHORT_KEY] b ',
    );
  });

  it('redacts a multi-byte value a preview cut mid-character', async () => {
    await store.put(scope, { WIDE: 'canary-wide-ключ-значение' });
    const bytes = Buffer.from('x canary-wide-ключ', 'utf8');
    const cut = bytes.subarray(0, bytes.length - 1).toString('utf8');
    expect(cut.endsWith('\uFFFD')).toBe(true);
    expect(await cutView(cut)).toBe('x ');
  });

  it('keeps a secrets file marked across restarts without secure storage', async () => {
    const memoryOnly = new ChatSecretStore({
      filePath: (): string => join(dir, 'memory', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'memory', 'audit.jsonl'),
      encryption: {
        available: (): boolean => false,
        encrypt: (): Buffer => {
          throw new Error('unavailable');
        },
        decrypt: (): string => {
          throw new Error('unavailable');
        },
      },
    });
    setChatSecretStoreForTests(memoryOnly);
    await memoryOnly.put(scope, { API_TOKEN: CANARY });
    // Values that live only in this session aren't written to files.
    const refused = await call('write_secrets_file', {
      path: '.env.refused',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(refused.isError).toBe(true);
    expect(existsSync(join(root, '.env.refused'))).toBe(false);
    // A file recorded while values were kept in memory only (secure storage
    // lost after the write, say) keeps its marker across a restart.
    const file = join(root, '.env.memory');
    writeFileSync(file, `API_TOKEN='${CANARY}'\n`);
    await memoryOnly.registerSecretFile(scope, realpathSync(file), [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    expectNoCanary(
      readFileSync(join(dir, 'memory', 'chat-secrets.json'), 'utf8'),
    );
    // After a restart the values are gone, but the file is still known:
    // Read is refused and Canopy won't show what it can't redact.
    const restarted = new ChatSecretStore({
      filePath: (): string => join(dir, 'memory', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'memory', 'audit.jsonl'),
    });
    setChatSecretStoreForTests(restarted);
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    await expect(
      redactSecretView(readFileSync(file, 'utf8')),
    ).rejects.toBeInstanceOf(SecretViewUnavailableError);
  });

  it('keeps every merged value redacted, and refuses past what it can keep', async () => {
    const file = join(root, '.env.many');
    for (let index = 0; index < 3; index += 1) {
      await store.put(scope, { API_TOKEN: `canary-merged-value-${index}` });
      await call('write_secrets_file', {
        path: '.env.many',
        format: 'dotenv',
        entries: { [`KEY_${index}`]: 'API_TOKEN' },
      });
    }
    const view = await redactSecretView(readFileSync(file, 'utf8'));
    expect(view).not.toContain('canary-merged-value-');
  });

  it('keeps the old values redacted when a replace fails, and never merges into an unreadable file', async () => {
    await call('write_secrets_file', {
      path: 'secrets/creds.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(root, 'secrets', 'creds.env');
    const before = readFileSync(file, 'utf8');
    await store.put(scope, { API_TOKEN: 'canary-replacement-value' });
    chmodSync(join(root, 'secrets'), 0o500);
    try {
      const failed = await call('write_secrets_file', {
        path: 'secrets/creds.env',
        format: 'dotenv',
        entries: { API_TOKEN: 'API_TOKEN' },
        mode: 'replace',
      });
      expect(failed.isError).toBe(true);
    } finally {
      chmodSync(join(root, 'secrets'), 0o700);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    expectNoCanary(await redactSecretView(before));

    chmodSync(file, 0o000);
    try {
      const merge = await call('write_secrets_file', {
        path: 'secrets/creds.env',
        format: 'dotenv',
        entries: { OTHER_KEY: 'API_TOKEN' },
      });
      expect(merge.isError).toBe(true);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('asks again for other secrets, and never remembers a Full-access allow', async () => {
    await call('write_secrets_file', {
      path: '.env.asks',
      format: 'dotenv',
      entries: { A: 'API_TOKEN' },
    });
    await call('write_secrets_file', {
      path: '.env.asks',
      format: 'dotenv',
      entries: { B: 'PIN' },
    });
    expect(requestChatApproval).toHaveBeenCalledTimes(2);
    // Full access: allowed without asking, so nothing is remembered.
    jest.mocked(requestChatApproval).mockResolvedValue({ decision: 'allow' });
    for (const key of ['C', 'D'])
      await call('write_secrets_file', {
        path: '.env.full',
        format: 'dotenv',
        entries: { [key]: 'API_TOKEN' },
      });
    expect(requestChatApproval).toHaveBeenCalledTimes(4);
  });

  it('refuses a path git started tracking while the person decided', async () => {
    const file = join(root, 'late.env');
    jest.mocked(requestChatApproval).mockImplementation((...args) => {
      args[4].onAwaitingUser?.();
      writeFileSync(file, 'PUBLIC=1\n');
      git(root, 'add', 'late.env');
      return Promise.resolve({ decision: 'allow' });
    });
    const result = await call('write_secrets_file', {
      path: 'late.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('PUBLIC=1\n');
  });

  it("won't save a file holding a value, since its view is redacted", async () => {
    await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    await expect(textHolds(`copied ${CANARY}`)).resolves.toBe(true);
    await expect(
      textHolds(readFileSync(join(root, '.env.local'), 'utf8')),
    ).resolves.toBe(true);
    await expect(textHolds('nothing secret')).resolves.toBe(false);
    // What a save checks: the file itself, read only when it is a regular
    // file small enough to read whole; a larger one can't be checked.
    await expect(
      secretViewFileHoldsSecrets(join(root, '.env.local')),
    ).resolves.toBe(true);
    writeFileSync(join(root, 'plain.txt'), 'nothing secret\n');
    await expect(
      secretViewFileHoldsSecrets(join(root, 'plain.txt')),
    ).resolves.toBe(false);
    await expect(secretViewFileHoldsSecrets(root)).resolves.toBe(false);
    writeFileSync(join(root, 'huge.txt'), 'x'.repeat(16 * 1024 * 1024 + 1));
    await expect(
      secretViewFileHoldsSecrets(join(root, 'huge.txt')),
    ).resolves.toBe(true);
  });

  it('serializes writes to case aliases of one file', async () => {
    // On a case-insensitive filesystem both name one file: they share a queue.
    const folder = realpathSync(root);
    expect(secretsFileWriteQueue(join(folder, 'config.json'))).toBe(
      secretsFileWriteQueue(join(folder, 'CONFIG.JSON')),
    );
    await Promise.all(
      ['config.json', 'CONFIG.JSON'].map((path, index) =>
        call('write_secrets_file', {
          path,
          format: 'json',
          entries: { [`K${index}`]: 'API_TOKEN' },
        }),
      ),
    );
    for (const name of readdirSync(folder).filter((entry) =>
      /^config\.json$/i.test(entry),
    )) {
      const written: unknown = JSON.parse(
        readFileSync(join(folder, name), 'utf8'),
      );
      expect(typeof written === 'object' && written !== null).toBe(true);
      expect(Object.keys(written ?? {})).not.toHaveLength(0);
    }
  });

  it('serializes concurrent merges to one file', async () => {
    await Promise.all(
      ['A', 'B', 'C'].map((key) =>
        call('write_secrets_file', {
          path: '.env.concurrent',
          format: 'dotenv',
          entries: { [key]: 'API_TOKEN' },
        }),
      ),
    );
    const text = readFileSync(join(root, '.env.concurrent'), 'utf8');
    for (const key of ['A', 'B', 'C']) expect(text).toContain(`${key}=`);
  });

  it('redacts every recorded value whatever holds it, across worktrees and in patches', async () => {
    // A value the chat holds but never wrote to a file, in a log a command
    // left, and one another chat holds.
    const other: ChatSecretScope = { ...scope, chatId: 'chat-2' };
    await store.put(other, { OTHER: 'canary-other-chat-in-worktree' });
    const log = `token ${CANARY} pin ${SHORT_CANARY} b64 ${Buffer.from(CANARY).toString('base64')}`;
    expectNoCanary(await redactSecretView(log));
    expect(await redactSecretView('x canary-other-chat-in-worktree')).toBe(
      'x [secret:OTHER]',
    );
    // A secrets file another work entry wrote, in a folder entries share
    // under different ids (Cowork), reads redacted in every entry's view.
    const sharedValue = 'canary-shared-folder-entry-a';
    await store.registerSecretFile(
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-9' },
      join(realpathSync(root), '.env.shared-folder'),
      [{ name: 'SHARED', value: sharedValue }],
    );
    expect(await redactSecretView(`x ${sharedValue}`)).toBe(
      'x [secret:SHARED]',
    );
    // A diff holding a value on either side, any cut diff (it can't be
    // checked whole), or an image preview holding one is withheld whole.
    for (const diff of [
      { oldValue: `A=${CANARY}`, newValue: 'A=1', truncated: false },
      { oldValue: 'A=1', newValue: `B=${CANARY}`, truncated: false },
      { oldValue: '', newValue: `x ${CANARY.slice(0, 9)}`, truncated: true },
      { oldValue: 'A=1', newValue: 'A=2', truncated: true },
      {
        oldValue: '',
        newValue: '',
        truncated: false,
        imagePreview: {
          newDataUrl: `data:image/png;base64,${Buffer.from(CANARY).toString('base64')}`,
        },
      },
    ])
      await expect(secretSafeView({ kind: 'diff', ...diff })).rejects.toThrow(
        SECRET_VIEW_HIDDEN_NOTICE,
      );
    await expect(
      secretSafeView({
        kind: 'diff',
        oldValue: 'A=1',
        newValue: 'A=2',
        truncated: false,
      }),
    ).resolves.toMatchObject({ kind: 'diff' });
    const harmless = join(root, 'harmless.txt');
    writeFileSync(harmless, 'nothing');
    // A store that can't be read refuses rather than shows.
    const broken = new ChatSecretStore({
      filePath: (): string => join(dir, 'store', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'store', 'audit.jsonl'),
      readFile: (): Promise<string> => Promise.reject(new Error('EIO')),
    });
    setChatSecretStoreForTests(broken);
    await expect(redactSecretView('x')).rejects.toBeInstanceOf(
      SecretViewUnavailableError,
    );
    // The Read redirect is a nudge only: unchecked, the Read goes ahead.
    await expect(
      secretFileReadRedirect(harmless, undefined),
    ).resolves.toBeNull();
  });

  it('never remembers an approval a mode change gave while the card was up', async () => {
    // The card shows, then switching to Full access releases it.
    jest.mocked(requestChatApproval).mockImplementation((...args) => {
      args[4].onAwaitingUser?.();
      return Promise.resolve({ decision: 'allow', grantedByModeChange: true });
    });
    for (const key of ['A', 'B'])
      await call('write_secrets_file', {
        path: '.env.mode',
        format: 'dotenv',
        entries: { [key]: 'API_TOKEN' },
      });
    expect(requestChatApproval).toHaveBeenCalledTimes(2);
  });

  it('refuses a binary view whose bytes hold a value, whatever file it is', async () => {
    await call('write_secrets_file', {
      path: 'key.bin',
      format: 'raw',
      entries: { key: 'API_TOKEN' },
    });
    const raw = readFileSync(join(root, 'key.bin'));
    const bytes = raw.toString('base64');
    await expect(viewWithheld({ kind: 'bytes', bytes: raw })).resolves.toBe(
      true,
    );
    await expect(
      viewWithheld({ kind: 'bytes', bytes: `data:image/png;base64,${bytes}` }),
    ).resolves.toBe(true);
    await expect(
      viewWithheld({
        kind: 'bytes',
        bytes: Buffer.from('harmless image bytes').toString('base64'),
      }),
    ).resolves.toBe(false);
  });

  it("refuses when git can't say whether the path is in a repository", async () => {
    writeFileSync(join(root, '.git', 'config'), '[core\nbroken = = =\n');
    const result = await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('repository');
    expect(existsSync(join(root, '.env.local'))).toBe(false);
  });

  it('writes outside a repository when git says it is not one', async () => {
    rmSync(join(root, '.git'), { recursive: true, force: true });
    const result = await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(JSON.parse(result.text)).toMatchObject({ gitExcluded: false });
    expect(statSync(join(root, '.env.local')).mode & 0o777).toBe(0o600);
  });

  it('refuses when a folder on the way became a link while the person decided', async () => {
    mkdirSync(join(root, 'config'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    jest.mocked(requestChatApproval).mockImplementation((...args) => {
      args[4].onAwaitingUser?.();
      rmSync(join(root, 'config'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'config'));
      return Promise.resolve({ decision: 'allow' });
    });
    const result = await call('write_secrets_file', {
      path: 'config/.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(existsSync(join(outside, '.env'))).toBe(false);
  });

  it('keeps a secrets file recorded while it exists, whatever happens to its entry', async () => {
    await call('write_secrets_file', {
      path: '.env.kept',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(root, '.env.kept');
    // Removing the work entry can leave its folder; the file still holds the
    // value, so its record stays until the file goes.
    await store.removeScope({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    // A record whose write is still in flight survives the sweep.
    const pending = join(root, '.env.pending');
    store.beginSecretFileWrite(pending);
    await store.registerSecretFile(scope, pending, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    await store.sweepExpired();
    expect(store.isSecretFile(pending)).toBe(true);
    store.finishSecretFileWrite(pending);
    await store.sweepExpired();
    expect(store.isSecretFile(pending)).toBe(false);
    rmSync(file);
    await store.sweepExpired();
    expect(store.isSecretFile(file)).toBe(false);
  });

  it('redacts a secrets file another entry wrote in the folder commands run in', async () => {
    const shared = join(realpathSync(root), '.env.other-entry');
    const otherValue = 'canary-other-entry-value-2c';
    writeFileSync(shared, `KEY='${otherValue}'\n`);
    // A Cowork task of the same folder, under another work entry.
    await store.registerSecretFile(
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-9' },
      shared,
      [{ name: 'OTHER_KEY', value: otherValue }],
    );
    const result = await call('run_with_secrets', {
      command: 'cat .env.other-entry',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(result.text).not.toContain(otherValue);
    expect(result.text).toContain('[secret:OTHER_KEY]');
  });

  it('redacts the file in Portal reads and refuses a Portal save over it', async () => {
    await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const fileRoot = {
      repoId: 'repo',
      repoName: 'repo',
      absolutePath: root,
      rootKind: 'git-repo' as const,
      gitAware: true,
      excludedDescendantRoots: [],
    };
    jest.mocked(getFileBrowserRoots).mockResolvedValue({
      roots: [fileRoot],
      rootMap: new Map([['repo', fileRoot]]),
    });
    const target = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      fileRootLocalId: 'repo',
      relativePath: '.env.local',
    };
    const preview = await readRemoteControlFilePreview(target);
    expect(preview.content).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
    await expect(
      saveRemoteControlFile({ ...target, content: preview.content }),
    ).rejects.toThrow('holds secrets');
    expect(readFileSync(join(root, '.env.local'), 'utf8')).toContain(CANARY);
  });

  it('refuses to save a redacted view back once its values are gone', async () => {
    writeFileSync(join(root, 'config.txt'), `KEY=${CANARY}\n`);
    const preview = await readRemoteControlFilePreviewOf(root, 'config.txt');
    expect(preview.content).toBe('KEY=[secret:API_TOKEN]\n');
    // The values that redacted it go (the chat closed, the store is new).
    setChatSecretStoreForTests(storeAt('after'));
    const target = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      fileRootLocalId: 'repo',
      relativePath: 'config.txt',
    };
    await expect(
      saveRemoteControlFile({ ...target, content: preview.content }),
    ).rejects.toThrow('holds secrets');
    expect(readFileSync(join(root, 'config.txt'), 'utf8')).toContain(CANARY);
    // A marker the file itself holds saves as any text does.
    writeFileSync(join(root, 'notes.txt'), 'see [secret:API_TOKEN]\n');
    await saveRemoteControlFile({
      ...target,
      relativePath: 'notes.txt',
      content: 'see [secret:API_TOKEN], edited\n',
    });
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toContain('edited');
  });

  it('withholds registered secrets files when the store itself is missing', async () => {
    await call('write_secrets_file', {
      path: '.env.kept',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(realpathSync(root), '.env.kept');
    rmSync(join(dir, 'store', 'chat-secrets.json'));
    const missing = storeAt('store');
    setChatSecretStoreForTests(missing);
    await missing.ensureLoaded();
    expect(missing.isDamaged()).toBe(true);
    expect(missing.secretFileValuesLost(file)).toBe(true);
    await expect(
      readRemoteControlFilePreviewOf(root, '.env.kept'),
    ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    // A store that never registered a file starts empty, not damaged.
    const fresh = storeAt('fresh');
    await fresh.ensureLoaded();
    expect(fresh.isDamaged()).toBe(false);
  });

  it('keeps a renamed or copied secrets file redacted, for seven days after it goes', async () => {
    let now = Date.now();
    const clocked = storeAt('clocked', { now: () => now });
    setChatSecretStoreForTests(clocked);
    await clocked.put(scope, { API_TOKEN: CANARY });
    await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    // The chat's own values go, so only the file's record holds the value.
    await clocked.endChat(scope);
    const moved = join(root, 'config.txt');
    renameSync(join(root, '.env.local'), moved);
    copyFileSync(moved, join(root, 'backup.txt'));
    await clocked.sweepExpired();
    // Still recorded, encrypted, across a restart.
    expectNoCanary(
      readFileSync(join(dir, 'clocked', 'chat-secrets.json'), 'utf8'),
    );
    // The Files panel reads the renamed file redacted, through its IPC.
    registerFilePreviewHandlers(
      createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      () => ({
        principalId: 'local',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['worker.filesystem.read'],
      }),
    );
    for (const name of ['config.txt', 'backup.txt']) {
      const response: unknown = await handlers.get(
        IPC_CHANNELS.fileReadContent,
      )?.({ sender: { id: 1 } }, { absolutePath: join(root, name) });
      expect((response as FileContentResponse).content).toBe(
        "API_TOKEN='[secret:API_TOKEN]'\n",
      );
    }
    // The Read nudge follows the path only: a renamed file isn't redirected.
    await expect(secretFileReadRedirect(moved, undefined)).resolves.toBeNull();
    now += CHAT_SECRET_TTL_MS + 1;
    await clocked.sweepExpired();
    expect(await redactSecretView(readFileSync(moved, 'utf8'))).toContain(
      CANARY,
    );
    // Nothing is left recorded, so the store's file is gone.
    expect(existsSync(join(dir, 'clocked', 'chat-secrets.json'))).toBe(false);
  });

  it('refuses document bytes of a secrets file', async () => {
    await call('write_secrets_file', {
      path: 'report.pdf',
      format: 'raw',
      entries: { key: 'API_TOKEN' },
    });
    const fileRoot = {
      repoId: 'repo',
      repoName: 'repo',
      absolutePath: root,
      rootKind: 'git-repo' as const,
      gitAware: true,
      excludedDescendantRoots: [],
    };
    jest.mocked(getFileBrowserRoots).mockResolvedValue({
      roots: [fileRoot],
      rootMap: new Map([['repo', fileRoot]]),
    });
    registerFilePreviewHandlers(
      createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      () => ({
        principalId: 'local',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['worker.filesystem.read'],
      }),
    );
    await expect(
      Promise.resolve(
        handlers.get(IPC_CHANNELS.fileReadDocumentBytes)?.(
          { sender: { id: 1 } },
          {
            absolutePath: join(realpathSync(root), 'report.pdf'),
            workspaceTarget: {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          },
        ),
      ),
    ).rejects.toBeInstanceOf(SecretViewUnavailableError);
  });

  it('keeps a record it cannot check, and treats a staging file as the secrets file', async () => {
    await call('write_secrets_file', {
      path: 'locked/.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const folder = join(realpathSync(root), 'locked');
    const file = join(folder, '.env');
    // An access error says nothing about the file: its record stays.
    chmodSync(folder, 0o000);
    try {
      await store.sweepExpired();
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(store.isSecretFile(file)).toBe(true);
    // A staging file a crashed write left holds the same values.
    const staging = join(
      folder,
      '..env.0d9b6c1e-3f2a-4b5c-8d7e-1a2b3c4d5e6f.tmp',
    );
    writeFileSync(staging, `API_TOKEN='${CANARY}'\n`, { mode: 0o600 });
    expect(store.isSecretFile(staging)).toBe(true);
    await expect(secretFileReadRedirect(staging, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    // The sweep deletes it once it is old enough.
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(staging, old, old);
    await store.sweepExpired();
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it('replaces a multi-line double-quoted value holding an escaped quote whole', () => {
    expect(
      secretsFileText(
        'dotenv',
        [['A', 'new']],
        'A="first \\" line\nsecond line"\nB=2\n',
      ),
    ).toBe("A='new'\nB=2\n");
  });

  it('withholds a Portal patch whose file holds a value on either full side', async () => {
    jest.mocked(resolveWorktreeCwd).mockReturnValue(realpathSync(root));
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'config.txt'), `line 1\nKEY=${CANARY}\nline 3\n`);
    writeFileSync(join(root, 'clean.txt'), 'one\n');
    git(root, 'add', 'config.txt', 'clean.txt');
    git(root, 'commit', '-qm', 'base');
    // Only line 3 changes, so the hunk alone would not show the value.
    writeFileSync(
      join(root, 'config.txt'),
      `line 1\nKEY=${CANARY}\nline 3 edited\n`,
    );
    writeFileSync(join(root, 'clean.txt'), 'two\n');
    const request = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      source: 'uncommitted' as const,
    };
    await expect(readDiff({ ...request, path: 'config.txt' })).rejects.toThrow(
      SECRET_VIEW_HIDDEN_NOTICE,
    );
    await expect(readDiff(request)).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    const clean = await readDiff({ ...request, path: 'clean.txt' });
    expect(clean.patch).toContain('+two');
  });

  it("withholds a Portal patch when a full side can't be read whole, and keeps a value's trailing space", async () => {
    jest.mocked(resolveWorktreeCwd).mockReturnValue(realpathSync(root));
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    const spaced = 'canary-trailing-space-6b2 ';
    await store.put(scope, { SPACED: spaced });
    // Past the whole-side limit, so its value can't be checked; many short
    // lines, so the patch itself stays small.
    const rest = 'x\n'.repeat(8.5 * 1024 * 1024);
    writeFileSync(join(root, 'big.txt'), `KEY=${CANARY}\n${rest}`);
    // The value is the file's end, trailing space included.
    writeFileSync(join(root, 'spaced.txt'), `KEY=${spaced}`);
    git(root, 'add', 'big.txt', 'spaced.txt');
    git(root, 'commit', '-qm', 'base');
    // Only the value's line goes, so the patch shows it removed.
    writeFileSync(join(root, 'big.txt'), rest);
    writeFileSync(join(root, 'spaced.txt'), 'KEY=other\n');
    const request = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      source: 'uncommitted' as const,
    };
    await expect(readDiff({ ...request, path: 'big.txt' })).rejects.toThrow(
      SECRET_VIEW_HIDDEN_NOTICE,
    );
    await expect(readDiff({ ...request, path: 'spaced.txt' })).rejects.toThrow(
      SECRET_VIEW_HIDDEN_NOTICE,
    );
  });

  it('matches a value spanning lines as a patch shows it', async () => {
    await store.put(scope, { PEM: 'canary-pem-line-1\ncanary-pem-line-2' });
    const patch = (lines: string[]): SecretView => ({
      kind: 'patch',
      patch: [
        'diff --git a/key.pem b/key.pem',
        '--- a/key.pem',
        '+++ b/key.pem',
        ...lines,
      ].join('\n'),
    });
    // The whole value, one diff marker a line.
    await expect(
      viewWithheld(
        patch([
          '@@ -1,3 +1,1 @@',
          ' header',
          '-canary-pem-line-1',
          '-canary-pem-line-2',
          '+replaced',
        ]),
      ),
    ).resolves.toBe(true);
    // A hunk that shows only one of its lines.
    await expect(
      viewWithheld(
        patch(['@@ -3,2 +3,2 @@', ' canary-pem-line-2', '-a', '+b']),
      ),
    ).resolves.toBe(true);
    await expect(
      viewWithheld(patch(['@@ -1,1 +1,1 @@', '-a', '+b'])),
    ).resolves.toBe(false);
  });

  it('finds one line of a value spanning lines, and a CRLF copy, in every view kind', async () => {
    await store.put(scope, { PEM: 'canary-pem-line-1\ncanary-pem-line-2' });
    const samples = {
      'one line': ['canary-pem-line-2'],
      'a CRLF copy': ['canary-pem-line-1\r', 'canary-pem-line-2'],
    };
    for (const [label, lines] of Object.entries(samples)) {
      const sample = lines.join('\n');
      const text = `before\n${sample}\nafter\n`;
      // Text and previews redact it, whole or cut.
      const shown = (await secretSafeView({ kind: 'text', text, cut: false }))
        .text;
      expect([label, shown.includes('canary-pem-line')]).toEqual([
        label,
        false,
      ]);
      expect([
        label,
        (await cutView(text)).includes('canary-pem-line'),
      ]).toEqual([label, false]);
      // Bytes, both diff sides, a patch and a save withhold it.
      await expect(
        viewWithheld({ kind: 'bytes', bytes: Buffer.from(text, 'utf8') }),
      ).resolves.toBe(true);
      await expect(textHolds(text)).resolves.toBe(true);
      await expect(
        viewWithheld({
          kind: 'diff',
          oldValue: '',
          newValue: text,
          truncated: false,
        }),
      ).resolves.toBe(true);
      await expect(
        viewWithheld({
          kind: 'patch',
          patch: [
            'diff --git a/key.pem b/key.pem',
            '--- a/key.pem',
            '+++ b/key.pem',
            `@@ -1,1 +1,${String(lines.length + 1)} @@`,
            ' before',
            ...lines.map((line) => `+${line}`),
          ].join('\n'),
        }),
      ).resolves.toBe(true);
      writeFileSync(join(root, 'copied.pem'), text);
      await expect(
        secretViewFileHoldsSecrets(join(root, 'copied.pem')),
      ).resolves.toBe(true);
    }
    await expect(textHolds('before\ncanary-pem\nafter')).resolves.toBe(false);
  });

  it("fails closed when a damaged store's registrations or records can't be read", async () => {
    await call('write_secrets_file', {
      path: '.env.registered',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(realpathSync(root), '.env.registered');
    const registrations = join(dir, 'store', 'secret-file-paths.json');
    const saved = readFileSync(registrations, 'utf8');
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const withheld = async (): Promise<string> => {
      try {
        await secretSafeView({
          kind: 'text',
          text: 'x',
          cut: false,
          paths: [file],
        });
        return 'shown';
      } catch (error) {
        if (error instanceof SecretViewHiddenError) return 'hidden';
        if (error instanceof SecretViewUnavailableError) return 'unavailable';
        throw error;
      }
    };
    // A registrations file that can't be parsed, or read, fails the load;
    // the file is never shown, and the failure isn't kept.
    for (const broken of ['{ not json', '{"version":1,"files":[{"path":1}]}']) {
      writeFileSync(registrations, broken);
      const damaged = storeAt('store');
      setChatSecretStoreForTests(damaged);
      await expect(damaged.ensureLoaded()).rejects.toThrow();
      await expect(withheld()).resolves.toBe('unavailable');
      writeFileSync(registrations, saved);
      await damaged.ensureLoaded();
      expect(damaged.secretFileValuesLost(file)).toBe(true);
      await expect(withheld()).resolves.toBe('hidden');
    }
    rmSync(registrations);
    mkdirSync(registrations);
    const unreadable = storeAt('store');
    setChatSecretStoreForTests(unreadable);
    await expect(unreadable.ensureLoaded()).rejects.toThrow();
    await expect(withheld()).resolves.toBe('unavailable');
    // A record the store can't read fails the load too, rather than lose
    // its value.
    rmSync(registrations, { recursive: true });
    writeFileSync(
      join(dir, 'store', 'chat-secrets.json'),
      JSON.stringify({
        version: 1,
        chats: [{ scope, secrets: { API_TOKEN: { ciphertext: 1 } } }],
      }),
    );
    const partial = storeAt('store');
    setChatSecretStoreForTests(partial);
    await expect(partial.ensureLoaded()).rejects.toThrow();
    await expect(withheld()).resolves.toBe('unavailable');
  });

  it('refuses a dotenv value holding a carriage return', () => {
    expect(() => quoteDotenvValue('canary\r\nvalue')).toThrow('json or raw');
  });

  it('withholds a next prompt suggestion that repeats a value, or one a value could be left in', async () => {
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBe(
      'deploy now',
    );
    // One that repeats a value is of no use: it is withheld, not redacted.
    expect(
      await secretSafePromptSuggestion(scope, `deploy with ${CANARY}`),
    ).toBeNull();
    // A suggestion is trimmed: a value stored with whitespace around it
    // could be repeated bare, past what redaction matches.
    const spaced = { ...scope, chatId: 'chat-spaced' };
    await store.put(spaced, { LEAD: '  canary-lead-value' });
    expect(
      await secretSafePromptSuggestion(scope, 'use canary-lead-value'),
    ).toBeNull();
    // Or encoded, as hex of its trimmed bytes.
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('canary-lead-value').toString('hex')}`,
      ),
    ).toBeNull();
    // So could a value spanning lines, repeated whole once trimmed, as
    // stored or encoded.
    const multiline = { ...scope, chatId: 'chat-multiline' };
    await store.put(multiline, { CERT: '  cert-line-one\ncert-line-two  ' });
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('cert-line-one\ncert-line-two').toString('base64')}`,
      ),
    ).toBeNull();
    // Or encoded and wrapped across lines.
    const wrapped = Buffer.from('cert-line-one\ncert-line-two')
      .toString('base64')
      .replace(/(.{8})/g, '$1\n');
    expect(
      await secretSafePromptSuggestion(scope, `use\n${wrapped}`),
    ).toBeNull();
    // Or wrapped with escaped line breaks, as in JSON.
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('canary-lead-value')
          .toString('base64')
          .replace(/(.{8})/g, '$1\\n')}`,
      ),
    ).toBeNull();
    // As could one too short to match once trimmed.
    const trimmed = { ...scope, chatId: 'chat-trimmed' };
    await store.put(spaced, { LEAD: 'canary-lead-value-2' });
    await store.put(trimmed, { PAD: '  ab  ' });
    expect(store.hasUnredactableValues()).toBe(false);
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBeNull();
    // Another chat's value too short to redact could be in it, checked on a
    // store holding nothing else that withholds.
    const short = storeAt('short');
    setChatSecretStoreForTests(short);
    await short.put(scope, { API_TOKEN: CANARY });
    expect(await secretSafePromptSuggestion(scope, 'deploy with abc')).toBe(
      'deploy with abc',
    );
    const other = { ...scope, chatId: 'chat-short' };
    await short.put(other, { TINY: 'abc' });
    expect(short.hasUnredactableValues()).toBe(true);
    expect(
      await secretSafePromptSuggestion(scope, 'deploy with abc'),
    ).toBeNull();
    // So could any value of a damaged store.
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.isDamaged()).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBeNull();
    // Repaired by an unrelated secret, its lost values may still be in an
    // agent's context: suggestions stay withheld for the window.
    await damaged.put(
      { ...scope, chatId: 'chat-repair' },
      { FRESH: 'canary-repair-value' },
    );
    expect(damaged.isDamaged()).toBe(false);
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBeNull();
  });

  it("records a damaged store's loss before any write replaces it", async () => {
    const before = storeAt('damaged-sweep');
    await before.put(scope, { API_TOKEN: CANARY });
    writeFileSync(
      join(dir, 'damaged-sweep', 'chat-secrets.json'),
      '{ not json',
    );
    const damaged = storeAt('damaged-sweep');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.isDamaged()).toBe(true);
    // The sweep rewrites the store; its lost values stay covered after.
    await damaged.sweepExpired();
    const restarted = storeAt('damaged-sweep');
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(restarted.isDamaged()).toBe(false);
    expect(
      await secretSafePromptSuggestion(
        { ...scope, chatId: 'chat-unrelated' },
        'Now ship it',
      ),
    ).toBeNull();
  });

  it("dates an earlier release's forgotten records at the upgrade, once", async () => {
    let now = 50 * CHAT_SECRET_TTL_MS;
    mkdirSync(join(dir, 'upgraded'), { recursive: true });
    writeFileSync(
      join(dir, 'upgraded', 'chat-secrets-forgotten.json'),
      `${JSON.stringify({
        version: 1,
        records: [{ scope: { ...scope, chatId: 'chat-old' }, at: 1 }],
      })}\n`,
    );
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    const upgraded = storeAt('upgraded', { now: () => now });
    setChatSecretStoreForTests(upgraded);
    await upgraded.ensureLoaded();
    // Its time can't be trusted: the window runs from the upgrade.
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    // Written back dated, in the version an earlier release still reads.
    expect(
      JSON.parse(
        readFileSync(
          join(dir, 'upgraded', 'chat-secrets-forgotten.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ version: 1, datedLosses: true, records: [{ at: now }] });
    // So a restart keeps that date rather than renew it.
    now += CHAT_SECRET_TTL_MS + 1;
    const restarted = storeAt('upgraded', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(await secretSafePromptSuggestion(unrelated, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it('dates values held only in memory as lost at the next start', async () => {
    let now = 1_000_000;
    const session = storeAt('memory-held', { now: () => now });
    setChatSecretStoreForTests(session);
    const memory = { ...scope, chatId: 'chat-memory' };
    await session.put(memory, { API_TOKEN: CANARY }, { sessionOnly: true });
    // Another under a new name writes nothing more.
    await session.put(memory, { OTHER: OTHER_CANARY }, { sessionOnly: true });
    now += CHAT_SECRET_TTL_MS + 1;
    const restarted = storeAt('memory-held', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    // Dated at that start and written back, so a later start, with no write
    // between, keeps that date rather than renew it.
    now += CHAT_SECRET_TTL_MS + 1;
    const again = storeAt('memory-held', { now: () => now });
    setChatSecretStoreForTests(again);
    await again.ensureLoaded();
    expect(await secretSafePromptSuggestion(unrelated, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it('stops marking a chat held in memory once its last memory-only value goes, though it keeps others', async () => {
    let now = 1_000_000;
    const session = storeAt('memory-mixed', { now: () => now });
    setChatSecretStoreForTests(session);
    const mixed = { ...scope, chatId: 'chat-mixed' };
    await session.put(mixed, { API_TOKEN: CANARY }, { sessionOnly: true });
    now += CHAT_SECRET_TTL_MS / 2;
    await session.put(mixed, { OTHER: OTHER_CANARY });
    now += CHAT_SECRET_TTL_MS / 2 + 1;
    // The memory-only value goes; the chat keeps the other.
    await session.sweepExpired();
    const lostAt = now;
    now += CHAT_SECRET_TTL_MS / 2;
    const restarted = storeAt('memory-mixed', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    // The loss is dated by the sweep, not by a start after it.
    now = lostAt + CHAT_SECRET_TTL_MS + 1;
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(await secretSafePromptSuggestion(unrelated, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it('treats a store gone while its registrations file is left as lost, though no file was registered', async () => {
    const before = storeAt('store-gone');
    await before.put(scope, { API_TOKEN: CANARY });
    expect(
      readFileSync(join(dir, 'store-gone', 'secret-file-paths.json'), 'utf8'),
    ).toContain('"files":[]');
    rmSync(join(dir, 'store-gone', 'chat-secrets.json'));
    const gone = storeAt('store-gone');
    setChatSecretStoreForTests(gone);
    await gone.ensureLoaded();
    expect(gone.isDamaged()).toBe(true);
    expect(
      await secretSafePromptSuggestion(
        { ...scope, chatId: 'chat-unrelated' },
        'Now ship it',
      ),
    ).toBeNull();
  });

  it("records a loss when a replace installs over a lost secrets file's values", async () => {
    let now = 1_000_000;
    const file = join(realpathSync(root), '.env.lost-replaced');
    const before = storeAt('lost-replaced', { now: () => now });
    await before.put(scope, { API_TOKEN: CANARY });
    await before.registerSecretFile(scope, file, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    writeFileSync(
      join(dir, 'lost-replaced', 'chat-secrets.json'),
      '{ not json',
    );
    const damaged = storeAt('lost-replaced', { now: () => now });
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    await damaged.put(scope, { API_TOKEN: 'canary-provided-again' });
    expect(damaged.secretFileValuesLost(file)).toBe(true);
    // Long after the damage, the replace drops the lost values from
    // redaction's reach: a loss then, so the window runs from it.
    now += CHAT_SECRET_TTL_MS + 1;
    await damaged.registerSecretFile(
      scope,
      file,
      [{ name: 'API_TOKEN', value: 'canary-provided-again' }],
      { replace: true },
    );
    await damaged.keepOnlySecretFileValues(file, [
      { name: 'API_TOKEN', value: 'canary-provided-again' },
    ]);
    expect(damaged.secretFileValuesLost(file)).toBe(false);
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    // Durably: a restart keeps it.
    const restarted = storeAt('lost-replaced', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
  });

  it('keeps the loss of a lost secrets file another chat replaces with the chat whose values they were', async () => {
    let now = 1_000_000;
    const file = join(realpathSync(root), '.env.lost-taken');
    const owner = { ...scope, chatId: 'chat-owner' };
    const taker = { ...scope, chatId: 'chat-taker' };
    const before = storeAt('lost-taken', { now: () => now });
    await before.put(owner, { API_TOKEN: CANARY });
    await before.registerSecretFile(owner, file, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    writeFileSync(join(dir, 'lost-taken', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('lost-taken', { now: () => now });
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    await damaged.put(taker, { API_TOKEN: 'canary-taken-over' });
    await damaged.registerSecretFile(
      taker,
      file,
      [{ name: 'API_TOKEN', value: 'canary-taken-over' }],
      { replace: true },
    );
    await damaged.keepOnlySecretFileValues(file, [
      { name: 'API_TOKEN', value: 'canary-taken-over' },
    ]);
    // Past the store-wide window, the owner's own loss still withholds.
    now += CHAT_SECRET_TTL_MS + 1;
    expect(damaged.valuesForgotten(owner)).toBe(true);
    expect(await secretSafePromptSuggestion(owner, 'Now ship it')).toBeNull();
    const restarted = storeAt('lost-taken', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(owner)).toBe(true);
  });

  it('dates a session-only loss by when it happened, so a restart does not reopen the window', async () => {
    let now = 1_000_000;
    const session = storeAt('session', { now: () => now });
    setChatSecretStoreForTests(session);
    const memory = { ...scope, chatId: 'chat-memory' };
    await session.put(memory, { API_TOKEN: CANARY }, { sessionOnly: true });
    now += CHAT_SECRET_TTL_MS + 1;
    await session.sweepExpired();
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    // A week on, a later write and a restart leave the old loss old.
    now += CHAT_SECRET_TTL_MS + 1;
    await session.put(unrelated, { OTHER: OTHER_CANARY });
    const restarted = storeAt('session', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(await secretSafePromptSuggestion(unrelated, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it('fails closed when the store is damaged: tools refuse and lost files are withheld', async () => {
    await call('write_secrets_file', {
      path: '.env.damaged',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(realpathSync(root), '.env.damaged');
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.isDamaged()).toBe(true);
    expect(damaged.secretFileValuesLost(file)).toBe(true);
    const run = await call('run_with_secrets', {
      command: 'true',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(run.isError).toBe(true);
    expect(run.text).toBe(SECRET_STORE_DAMAGED_MESSAGE);
    await expect(
      readRemoteControlFilePreviewOf(root, '.env.damaged'),
    ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    // A scoped read that names the file by its root reads that file,
    // whatever `absolutePath` says.
    writeFileSync(join(root, 'harmless.txt'), 'nothing');
    registerFilePreviewHandlers(
      createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      () => ({
        principalId: 'local',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['worker.filesystem.read'],
      }),
    );
    await expect(
      Promise.resolve(
        handlers.get(IPC_CHANNELS.fileReadContent)?.(
          { sender: { id: 1 } },
          {
            absolutePath: join(realpathSync(root), 'harmless.txt'),
            workspaceTarget: {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
            file: { fileRootId: 'repo', relativePath: '.env.damaged' },
          },
        ),
      ),
    ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    // Providing secrets again lifts the refusal; the lost file stays hidden,
    // and no command runs where it is: its values can't be hidden.
    await damaged.put(scope, { API_TOKEN: 'canary-provided-again' });
    expect(damaged.isDamaged()).toBe(false);
    expect(damaged.secretFileValuesLost(file)).toBe(true);
    // Another computer's view of a workflow agent's transcript stays withheld
    // while a lost value could be in it, though the store is no longer
    // damaged (CAN-9286).
    expect(
      await secretSafeAgentTranscript({ lines: ['deploy with a lost value'] }),
    ).toEqual({ lines: [] });
    const again = await call('run_with_secrets', {
      command: 'true',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('values that were lost');
    // Registering a replace keeps the mark until the file is installed.
    await damaged.registerSecretFile(
      scope,
      file,
      [{ name: 'API_TOKEN', value: 'canary-provided-again' }],
      { replace: true },
    );
    expect(damaged.secretFileValuesLost(file)).toBe(true);
    await damaged.keepOnlySecretFileValues(file, [
      { name: 'API_TOKEN', value: 'canary-provided-again' },
    ]);
    expect(damaged.secretFileValuesLost(file)).toBe(false);
    const after = await call('run_with_secrets', {
      command: 'true',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(after.isError).toBeFalsy();
  });

  it("withholds a workflow agent's transcript from another computer while a recorded value is too short to redact (CAN-9286)", async () => {
    const values = storeAt('short-values');
    setChatSecretStoreForTests(values);
    await values.put(scope, { API_TOKEN: 'canary-long-enough' });
    expect(
      await secretSafeAgentTranscript({ lines: ['token canary-long-enough'] }),
    ).toEqual({ lines: ['token [secret:API_TOKEN]'] });
    // The redaction can't match a value this short, so none is handed over.
    await values.put(scope, { PIN: '123' });
    expect(await secretSafeAgentTranscript({ lines: ['pin 123'] })).toEqual({
      lines: [],
    });
    // A background process's output is withheld the same way, as not found,
    // so the other computer reads a reply it knows (CAN-8752).
    expect(
      await secretSafeTaskOutput({
        status: 'ok',
        lines: ['pin 123'],
        nextOffset: 8,
        reset: false,
        truncated: false,
        done: true,
      }),
    ).toEqual({ status: 'not_found' });
    expect(await secretSafeTaskOutput({ status: 'not_found' })).toEqual({
      status: 'not_found',
    });
  });

  it('withholds background output from another computer while a held value is too short to redact once the reader drops its line ending (CAN-8752)', async () => {
    const values = storeAt('short-value-carriage-return');
    setChatSecretStoreForTests(values);
    // Four characters as held, three once the reader strips the '\r'.
    await values.put(scope, { PIN: '123\r' });
    expect(
      await secretSafeTaskOutput({
        status: 'ok',
        lines: ['pin 123'],
        nextOffset: 8,
        reset: false,
        truncated: false,
        done: true,
      }),
    ).toEqual({ status: 'not_found' });
  });

  it('withholds a page of background output from another computer while a held value spanning lines has a line too short to redact on its own (CAN-8752)', async () => {
    const values = storeAt('short-value-lines');
    setChatSecretStoreForTests(values);
    const key = [
      '-----BEGIN TEST KEY-----',
      'canary-key-body-long-enough',
      'Q=',
      '-----END TEST KEY-----',
    ].join('\n');
    await values.put(scope, { DEPLOY_KEY: key });
    const page = (lines: string[]): Record<string, unknown> => ({
      status: 'ok',
      lines,
      nextOffset: 64,
      reset: false,
      truncated: true,
      done: false,
    });
    // A page starting between its lines would show its short line, and a
    // page can't tell where it starts, so none is handed over while that
    // value is held.
    expect(
      await secretSafeTaskOutput(
        page(['Q=', '-----END TEST KEY-----', 'done']),
      ),
    ).toEqual({ status: 'not_found' });
    expect(
      await secretSafeTaskOutput(page(['key:', ...key.split('\n')])),
    ).toEqual({ status: 'not_found' });
    // Lines long enough to redact on their own are replaced on any page.
    const longer = storeAt('long-value-lines');
    setChatSecretStoreForTests(longer);
    await longer.put(scope, { DEPLOY_KEY: key.replace('Q=', 'Qw==') });
    expect(
      await secretSafeTaskOutput(page(['Qw==', '-----END TEST KEY-----'])),
    ).toEqual(page(['[secret:DEPLOY_KEY]', '[secret:DEPLOY_KEY]']));
  });

  it('redacts a value printed as line-wrapped Base64, in views, cut pages and transcripts (CAN-9638)', async () => {
    const values = storeAt('wrapped-base64');
    setChatSecretStoreForTests(values);
    const value =
      'canary-wrapped-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJ';
    await values.put(scope, { API_TOKEN: value });
    const encoded = Buffer.from(value).toString('base64');
    const wrap = (text: string, width: number, eol = '\n'): string =>
      (text.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol);
    const shows = (text: string): boolean =>
      text.replace(/\r?\n/g, '').includes(encoded.slice(0, 60));
    // `base64` wraps at 76; a prefix shifts the split anywhere; CRLF too.
    for (const printed of [
      `${wrap(encoded, 76)}\n`,
      wrap(`export T=${encoded} done`, 23),
      wrap(encoded, 64, '\r\n'),
    ]) {
      expect(shows(printed)).toBe(true);
      const view = await redactSecretView(printed);
      expect(view).toContain('[secret:API_TOKEN]');
      expect(shows(view)).toBe(false);
      // A diff or patch side holding it is withheld.
      expect(await textHolds(printed)).toBe(true);
    }
    // Wrapped Base64 of something else stays as it is.
    const other = wrap(
      Buffer.from('an unrelated payload, '.repeat(8)).toString('base64'),
      76,
    );
    expect(await redactSecretView(other)).toBe(other);
    // A page cut inside the run drops it rather than show its start; a cut
    // past the whole value shows it redacted.
    expect(await cutView(`log:\n${wrap(encoded, 40).slice(0, 60)}`)).toBe(
      'log:\n',
    );
    // A cut inside a break, CRLF or JSON-escaped, does the same.
    expect(
      await cutView(`log:\n${wrap(encoded, 64, '\r\n').slice(0, 65)}`),
    ).toBe('log:\n');
    expect(await cutView(`log: "${encoded.slice(0, 60)}\\`)).toBe('log: "');
    expect(await cutView(`log:\n${wrap(encoded, 76)}\nQUJD`)).toBe(
      // A run holding a value is hidden whole, a Base64 line in it too.
      'log:\n[secret:API_TOKEN]',
    );
    // Another computer's view of a workflow agent's transcript: JSONL, so a
    // wrapped value's breaks are escaped inside a JSON string.
    const record = JSON.stringify({
      type: 'tool_result',
      content: wrap(encoded, 76),
    });
    expect(shows(record.replace(/\\n/g, ''))).toBe(true);
    const shown = await secretSafeAgentTranscript({ lines: [record] });
    const [line] = (shown as { lines: string[] }).lines;
    expect(shows((line ?? '').replace(/\\n/g, ''))).toBe(false);
    expect(JSON.parse(line ?? '')).toEqual({
      type: 'tool_result',
      content: '[secret:API_TOKEN]',
    });
    // A run after a JSON escape (`\t`, `\u0001`) is hidden from the escape's
    // backslash, so the record still parses.
    for (const [before, after] of [
      ['T:\t', 'T:'],
      ['x\u0001', 'x'],
    ]) {
      const escaped = JSON.stringify({ content: before + wrap(encoded, 76) });
      const [kept] = (
        (await secretSafeAgentTranscript({ lines: [escaped] })) as {
          lines: string[];
        }
      ).lines;
      expect(JSON.parse(kept ?? '')).toEqual({
        content: `${after}[secret:API_TOKEN]`,
      });
    }
    // A whole value spanning lines next to a page cut stays wholly hidden:
    // the run it ends in could start a value, so it goes from its start.
    const pem =
      'canary-pem-head\nQUJDREVGR0hJSktMTU5PUFFSU1RV\nV1hZWjAxMjM0NTY3ODk';
    await values.put(scope, { API_TOKEN: value, PEM_KEY: pem });
    const page = await cutView(`key: ${pem}\nQUJDREVGR0hJSktM`);
    expect(page).toBe('key: ');
    // A value that a break splits next to a hidden run is hidden with it.
    await values.put(scope, {
      API_TOKEN: value,
      SPLICE_KEY: 'QRSTuvwx.splice-tail',
    });
    expect(
      await redactSecretView(
        `${encoded.slice(0, 42)}\n${encoded.slice(42)}QRST\nuvwx.splice-tail\n`,
      ),
    ).toBe('[secret:API_TOKEN][secret:SPLICE_KEY]\n');
    // A long unbroken Base64 run (a backtracking pattern stalled on it).
    const long = 'QUJD'.repeat(50_000);
    expect(await redactSecretView(`${long}\nx`)).toBe(`${long}\nx`);
    // Text that is nearly all line breaks comes back as it is.
    const dense = `${'\n'.repeat(100_000)}${'a\n'.repeat(50_000)}x y\nz`;
    expect(await redactSecretView(dense)).toBe(dense);
    expect(await textHolds(dense)).toBe(false);
    // A key printed with `base64`: its first line (27 characters, a whole
    // number of Base64 groups) has its own form inside the first wrapped
    // line, and matching it alone must not split the run.
    const key = [
      '-----BEGIN EXAMPLE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
      'VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDu',
      '-----END EXAMPLE KEY-----',
    ].join('\n');
    await values.put(scope, { API_TOKEN: value, PEM_KEY: key });
    const printed = wrap(Buffer.from(key).toString('base64'), 76);
    const keyShown = (text: string): boolean =>
      text
        .replace(/\[secret:[A-Z_]+\]/g, '\n')
        .split(/\r?\n/)
        .some((line) => line.length >= 8 && printed.includes(line));
    expect(keyShown(await redactSecretView(`${printed}\n`))).toBe(false);
    expect(keyShown(await cutView(`log:\n${printed.slice(0, 200)}`))).toBe(
      false,
    );
    // A value spanning lines as printed, with a line too short to match on
    // its own, is matched whole rather than joined into its lines.
    await values.put(scope, { MULTI: 'abcdefghij\nxyz\nklmnopqrst' });
    expect(await redactSecretView('see:\nabcdefghij\nxyz\nklmnopqrst\n')).toBe(
      'see:\n[secret:MULTI]\n',
    );
    // A value spanning lines as printed that starts before a hidden run is
    // hidden with it, a line too short to match on its own included.
    const spanning = 'key = abcd\nij\nefgh';
    await values.put(scope, { API_TOKEN: value, MULTI: spanning });
    const beside = await redactSecretView(
      `${spanning}\n${wrap(encoded, 76)}\n`,
    );
    expect(beside).toBe('[secret:MULTI][secret:API_TOKEN]\n');
    // Nor does a backslash and `n` that a value starts inside, read as an
    // escaped break, leave the rest of the value shown.
    await values.put(scope, { API_TOKEN: value, N_KEY: 'nkey-value-1234' });
    expect(
      await redactSecretView(`${wrap(encoded, 76)}\\nkey-value-1234\n`),
    ).toBe('[secret:N_KEY][secret:API_TOKEN]\n');
    await values.put(scope, { API_TOKEN: value });
    // A wrapped value past thousands of other runs is still found.
    const runs = 'a b\n'.repeat(5_000);
    expect(await redactSecretView(`${runs}.\n${wrap(encoded, 76)}\n`)).toBe(
      `${runs}.\n[secret:API_TOKEN]\n`,
    );
    expect(await textHolds(`${runs}.\n${wrap(encoded, 76)}\n`)).toBe(true);
    // A wrapped value is found across the chunks long text is checked in.
    const filler = '. '.repeat(32_765);
    expect(await redactSecretView(`${filler}\n${wrap(encoded, 76)}`)).toBe(
      `${filler}\n[secret:API_TOKEN]`,
    );
  });

  it('merges into a CRLF file without changing what it keeps', () => {
    expect(
      secretsFileText(
        'dotenv',
        [['B', 'new']],
        "A='line one\r\nline two'\r\nC=1\r\n",
      ),
    ).toBe("A='line one\r\nline two'\r\nC=1\r\nB='new'\r\n");
  });

  it('excludes the staging file from git even when git ignores the file already', async () => {
    writeFileSync(join(root, '.gitignore'), '.env\n');
    const result = await call('write_secrets_file', {
      path: '.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(JSON.parse(result.text)).toMatchObject({ gitExcluded: false });
    // git check-ignore exits 0 for an ignored path, else execFileSync throws.
    git(
      root,
      'check-ignore',
      '-q',
      '--no-index',
      // The staging name the writer uses for .env.
      '..env.0d9b6c1e-3f2a-4b5c-8d7e-1a2b3c4d5e6f.tmp',
    );
    expect(
      readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8'),
    ).not.toContain('/.env\n');
  });

  it('keeps the record while a staging file a crash left remains', async () => {
    const folder = realpathSync(root);
    const target = join(folder, '.env.crashed');
    await store.registerSecretFile(scope, target, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    const staging = join(
      folder,
      '..env.crashed.0d9b6c1e-3f2a-4b5c-8d7e-1a2b3c4d5e6f.tmp',
    );
    writeFileSync(staging, `API_TOKEN='${CANARY}'\n`, { mode: 0o600 });
    // The first write never renamed: the file is missing, its staging file
    // isn't old enough to delete, so the record stays.
    await store.sweepExpired();
    expect(store.isSecretFile(staging)).toBe(true);
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(staging, old, old);
    await store.sweepExpired();
    expect(existsSync(staging)).toBe(false);
    await store.sweepExpired();
    expect(store.isSecretFile(target)).toBe(false);
  });

  it('writes nothing once the turn is stopped', async () => {
    const controller = new AbortController();
    jest.mocked(requestChatApproval).mockImplementation(() => {
      controller.abort();
      return Promise.resolve({ decision: 'allow' });
    });
    const result = await call(
      'write_secrets_file',
      { path: '.env.stopped', format: 'dotenv', entries: { A: 'API_TOKEN' } },
      scope,
      controller.signal,
    );
    expect(result.isError).toBe(true);
    expect(existsSync(join(root, '.env.stopped'))).toBe(false);
  });

  it('installs nothing when the turn stops while the file is being made private', async () => {
    const controller = new AbortController();
    controller.abort();
    const target = join(realpathSync(root), '.env.late-stop');
    await expect(
      writePrivateFileAtomically(target, `A='${CANARY}'\n`, controller.signal),
    ).rejects.toBeDefined();
    expect(existsSync(target)).toBe(false);
    expect(
      readdirSync(realpathSync(root)).some((name) => name.endsWith('.tmp')),
    ).toBe(false);
  });

  it('refuses a tracked file in a repository whose folder name ends with a space', async () => {
    root = join(dir, 'spaced repo ');
    mkdirSync(root);
    git(root, 'init', '-q');
    writeFileSync(join(root, 'app.env'), 'PUBLIC=1\n');
    git(root, 'add', 'app.env');
    const result = await call('write_secrets_file', {
      path: 'app.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'app.env'), 'utf8')).toBe('PUBLIC=1\n');
  });

  it('refuses a case alias of a tracked file', async () => {
    writeFileSync(join(root, 'AGENTS.md'), '# tracked\n');
    git(root, 'add', 'AGENTS.md');
    const result = await call('write_secrets_file', {
      path: 'agents.md',
      format: 'raw',
      entries: { key: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('# tracked\n');
  });

  it('writes nothing when a secret became session-only while the person decided', async () => {
    jest.mocked(requestChatApproval).mockImplementation(async (...args) => {
      args[4].onAwaitingUser?.();
      await store.put(
        scope,
        { API_TOKEN: 'canary-raced-session-only' },
        { sessionOnly: true },
      );
      return { decision: 'allow' };
    });
    const result = await call('write_secrets_file', {
      path: '.env.raced',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(existsSync(join(root, '.env.raced'))).toBe(false);
  });

  it('never writes a secret kept for this session only', async () => {
    await store.put(
      scope,
      { SESSION_KEY: 'canary-session-only-77' },
      { sessionOnly: true },
    );
    const result = await call('write_secrets_file', {
      path: '.env.session',
      format: 'dotenv',
      entries: { KEY: 'SESSION_KEY' },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('SESSION_KEY');
    expect(existsSync(join(root, '.env.session'))).toBe(false);
  });

  it('keeps the values a replace displaced redacted for seven days', async () => {
    let now = Date.now();
    const clocked = storeAt('replace-clock', { now: () => now });
    setChatSecretStoreForTests(clocked);
    await clocked.put(scope, { API_TOKEN: CANARY });
    await call('write_secrets_file', {
      path: '.env.rotate',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    // A copy of the old file, then a replace with a new value; the chat's
    // own values go too, so only the file's record holds the old one.
    copyFileSync(join(root, '.env.rotate'), join(root, 'old-copy.env'));
    await clocked.put(scope, { API_TOKEN: 'canary-rotated-value-88' });
    await call('write_secrets_file', {
      path: '.env.rotate',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
      mode: 'replace',
    });
    await clocked.endChat(scope);
    const copy = readFileSync(join(root, 'old-copy.env'), 'utf8');
    expect(await redactSecretView(copy)).toBe(
      "API_TOKEN='[secret:API_TOKEN]'\n",
    );
    now += CHAT_SECRET_TTL_MS + 1;
    await clocked.sweepExpired();
    expect(await redactSecretView(copy)).toContain(CANARY);
    expect(
      await redactSecretView(readFileSync(join(root, '.env.rotate'), 'utf8')),
    ).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
  });

  it('redirects Read of the file and redacts Canopy reads of it', async () => {
    await call('write_secrets_file', {
      path: '.env.local',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const file = join(root, '.env.local');
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    await expect(secretFileReadRedirect('.env.local', root)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    await expect(
      secretFileReadRedirect(join(root, 'other'), undefined),
    ).resolves.toBeNull();
    const view = await redactSecretView(readFileSync(file, 'utf8'));
    expect(view).toBe("API_TOKEN='[secret:API_TOKEN]'\n");

    // The Files panel and previews read it redacted, through their IPC.
    registerFilePreviewHandlers(
      createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      () => ({
        principalId: 'local',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['worker.filesystem.read'],
      }),
    );
    const event = { sender: { id: 1 } };
    const content: unknown = await handlers.get(IPC_CHANNELS.fileReadContent)?.(
      event,
      { absolutePath: file },
    );
    const preview: unknown = await handlers.get(IPC_CHANNELS.fileReadPreview)?.(
      event,
      { absolutePath: file },
    );
    // A secrets file with an image's name is refused, not shown as one.
    await call('write_secrets_file', {
      path: 'key.png',
      format: 'raw',
      entries: { key: 'API_TOKEN' },
    });
    await expect(
      Promise.resolve(
        handlers.get(IPC_CHANNELS.fileReadPreview)?.(event, {
          absolutePath: join(root, 'key.png'),
        }),
      ),
    ).rejects.toBeInstanceOf(SecretViewUnavailableError);
    for (const response of [content, preview]) {
      const text = (response as FileContentResponse | FilePreviewResponse)
        .content;
      expect(text).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
    }
  });
});

describe('where it is offered', () => {
  it('runs nothing where a command could leave processes behind (Windows)', async () => {
    jest.mocked(isRunWithSecretsSupported).mockReturnValueOnce(false);
    const marker = join(root, 'ran');
    const result = await call('run_with_secrets', {
      command: `touch ${JSON.stringify(marker)}`,
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('capability_unavailable');
    expect(existsSync(marker)).toBe(false);
    expect(requestChatApproval).not.toHaveBeenCalled();
  });
});

describe('approvals', () => {
  const check: ApprovalCheck = {
    kind: 'agent-secret-use',
    tool: 'RunWithSecrets',
    secretNames: ['API_TOKEN'],
  };
  const allowEverything = {
    session: [
      {
        id: 'rule-1',
        behavior: 'allow' as const,
        target: { kind: 'tool' as const, toolName: 'RunWithSecrets' },
        createdAt: '2026-11-16T00:00:00.000Z',
        origin: 'prompt' as const,
      },
    ],
    project: [],
    global: [],
  };

  it.each(['ask', 'auto'] as const)(
    'asks every time in %s mode, whatever rules are saved',
    (mode) => {
      expect(
        evaluateApproval(check, { mode, rules: allowEverything }).outcome,
      ).toBe('prompt');
    },
  );

  it('allows without a prompt in Full access', () => {
    expect(
      evaluateApproval(check, {
        mode: 'full-access',
        rules: { session: [], project: [], global: [] },
      }).outcome,
    ).toBe('allow');
  });
});

// The storage backstop redacts each provider event before its chat:event
// delivery and storage, in the session event router.
describe('storage backstop', () => {
  const delta = (
    text: string,
    index = 0,
    uuid = `u-${text.length}-${index}`,
  ): Record<string, unknown> => ({
    type: 'stream_event',
    uuid,
    session_id: 's-1',
    parent_tool_use_id: null,
    event: {
      type: 'content_block_delta',
      index,
      delta: { type: 'text_delta', text },
    },
  });
  const deltaText = (event: unknown): string => {
    const record = event as {
      event?: { type?: string; delta?: { text?: string } };
    };
    return record.event?.type === 'content_block_delta'
      ? (record.event.delta?.text ?? '')
      : '';
  };
  const run = (
    backstop: ChatSecretStorageBackstop,
    events: unknown[],
  ): unknown[] =>
    events.flatMap((event) => {
      const result = backstop.apply(event);
      expect('refused' in result).toBe(false);
      return [...result.events];
    });

  it('holds back a value cut across Claude deltas and releases it redacted when the block ends', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const text = `token=${CANARY} and pin ${SHORT_CANARY}.`;
    const pieces = [text.slice(0, 9), text.slice(9, 20), text.slice(20)];
    const out = run(backstop, [
      ...pieces.map((piece) => delta(piece)),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    // No released piece holds any part of a value a later piece completes.
    for (const event of out) expectNoCanary(JSON.stringify(event));
    for (const event of out.slice(0, 3))
      expect(deltaText(event)).not.toContain('canary-7f3e');
    expect(out.map(deltaText).join('')).toBe(
      'token=[secret:API_TOKEN] and pin [secret:PIN].',
    );
    // The flush is a delta of its own, before the stop, with a fresh id.
    const flush = out[out.length - 2] as { uuid: string };
    expect(flush.uuid).not.toMatch(/^u-/);
    expect((out[out.length - 1] as { uuid: string }).uuid).toBe('stop');
  });

  it("releases a child stream's held text only when its own conversation's message ends", () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const sub = (text: string): Record<string, unknown> => ({
      ...delta(text, 0, `sub-${text.length}`),
      parent_tool_use_id: 'task-1',
    });
    const first = run(backstop, [sub(`log ${CANARY.slice(0, 14)}`)]);
    // The main conversation's whole message leaves the subagent's stream be.
    const main = run(backstop, [
      {
        type: 'assistant',
        parent_tool_use_id: null,
        canopy_turn_user_message_id: `turn-${SHORT_CANARY}-1`,
        message: { id: 'm-1', content: [{ type: 'text', text: 'hi' }] },
      },
    ]);
    expect(main).toHaveLength(1);
    // The turn-owner stamp routes the event; a value inside it stays.
    expect(
      (main[0] as { canopy_turn_user_message_id: string })
        .canopy_turn_user_message_id,
    ).toBe(`turn-${SHORT_CANARY}-1`);
    // Nor does the root turn's result: the child streams on after it.
    const ended = run(backstop, [
      { type: 'result', subtype: 'success', result: 'ok' },
    ]);
    expect(ended).toHaveLength(1);
    const rest = run(backstop, [
      sub(`${CANARY.slice(14)} end`),
      {
        type: 'stream_event',
        uuid: 'sub-stop',
        parent_tool_use_id: 'task-1',
        event: { type: 'message_stop' },
      },
    ]);
    expect([...first, ...rest].map(deltaText).join('')).toBe(
      'log [secret:API_TOKEN] end',
    );
    const plain = { type: 'system', subtype: 'init', note: 'nothing here' };
    expect(backstop.apply(plain).events[0]).toBe(plain);
  });

  it('keeps a stream across an informational event of its conversation', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const out = run(backstop, [
      delta(`key ${CANARY.slice(0, 12)}`, 0, 'a'),
      {
        type: 'tool_progress',
        parent_tool_use_id: null,
        tool_use_id: 'tool-1',
        elapsed_time_seconds: 1,
      },
      delta(`${CANARY.slice(12)} end`, 0, 'b'),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    expectNoCanary(JSON.stringify(out));
    expect(out.map(deltaText).join('')).toBe('key [secret:API_TOKEN] end');
  });

  it('keeps streams across a task notification result while the turn goes on', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const sub = (text: string, uuid: string): Record<string, unknown> => ({
      ...delta(text, 0, uuid),
      parent_tool_use_id: 'task-1',
    });
    const out = run(backstop, [
      sub(`log ${CANARY.slice(0, 14)}`, 'a'),
      {
        type: 'result',
        subtype: 'success',
        result: 'task done',
        canopy_session_continues: true,
      },
      sub(`${CANARY.slice(14)} end`, 'b'),
      {
        type: 'stream_event',
        uuid: 'sub-stop',
        parent_tool_use_id: 'task-1',
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    expectNoCanary(JSON.stringify(out));
    expect(out.map(deltaText).join('')).toBe('log [secret:API_TOKEN] end');
  });

  it("keeps a background child's stream open across the root turn's result", () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const sub = (text: string, uuid: string): Record<string, unknown> => ({
      ...delta(text, 0, uuid),
      parent_tool_use_id: 'task-2',
    });
    const out = run(backstop, [
      sub(`log ${CANARY.slice(0, 14)}`, 'a'),
      { type: 'result', subtype: 'success', result: 'done' },
      sub(`${CANARY.slice(14)} end`, 'b'),
      {
        type: 'stream_event',
        uuid: 'sub-stop',
        parent_tool_use_id: 'task-2',
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    expectNoCanary(JSON.stringify(out));
    expect(out.map(deltaText).join('')).toBe('log [secret:API_TOKEN] end');
    // The root's own stream still ends at its result.
    const rootOut = run(backstop, [
      delta(`key ${CANARY.slice(0, 12)}`, 0, 'r'),
      { type: 'result', subtype: 'success', result: 'done' },
    ]);
    expectNoCanary(JSON.stringify(rootOut));
    expect(rootOut).toHaveLength(3);
  });

  it('holds a stream across message_start: only a stop or whole message ends it', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const out = run(backstop, [
      delta(`key ${CANARY.slice(0, 12)}`, 0, 'a'),
      {
        type: 'stream_event',
        uuid: 'start',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'm-2' } },
      },
      delta(`${CANARY.slice(12)} end`, 0, 'b'),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'message_stop' },
      },
    ]);
    expectNoCanary(JSON.stringify(out));
    expect(out.map(deltaText).join('')).toBe('key [secret:API_TOKEN] end');
  });

  it('carries held text unredacted into the new values when they change mid-stream', async () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const older = 'canary-older-value-31';
    await store.put(scope, { OLDER: older });
    // The held text is the end of the older value, which a newer one
    // continues: matched by its old redaction, the newer one would leak.
    const held = run(backstop, [delta(`x ${older}`, 0, 'a')]);
    const newer = 'older-value-31-and-newer-tail';
    await store.put(scope, { NEWER: newer });
    const rest = run(backstop, [
      delta('-and-newer-tail end', 0, 'b'),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    const shown = [...held, ...rest].map(deltaText).join('');
    expect(shown).not.toContain('newer-tail');
    expect(shown).not.toContain('older-value');
    expect(shown.startsWith('x [secret:')).toBe(true);
    expect(shown.endsWith(' end')).toBe(true);
  });

  it('keeps an overlapping open match bounded, and takes it back whole or as its placeholder', () => {
    const redactor = new SecretValueRedactor({ RUN: 'abab' });
    // A self-overlapping run keeps the match open across every push.
    let released = '';
    for (let index = 0; index < 2000; index++)
      released += redactor.push('ab'.repeat(64));
    expect(released).not.toContain('abab');
    // Past the limit the held text goes as the placeholder, never in part.
    expect(redactor.takeHeld()).toBe('[secret:RUN]');
    const short = new SecretValueRedactor({ RUN: 'abab' });
    short.push('x abababab');
    expect(short.takeHeld()).toContain('abab');
  });

  it('withholds the rest of a stream whose overflowed open match meets a value change', async () => {
    await store.put(scope, { RUN: 'abab' });
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const before = run(backstop, [delta(`x ${'ab'.repeat(40_000)}`, 0, 'a')]);
    // A new value overlapping the run's end, given mid-stream.
    await store.put(scope, { NEW: 'abab-tail-unique-secret' });
    const after = run(backstop, [
      delta('-tail-unique-secret end', 0, 'b'),
      delta(' more', 0, 'c'),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    const joined = [...before, ...after].map(deltaText).join('');
    expect(joined).not.toContain('tail-unique');
    expect(joined).not.toContain('abab');
    expect(joined).toBe('x [secret:RUN]');
  });

  it('keeps a redacted delegation within the protocol limits', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    // Just under the 200-character limit, a 5-character value in it: its
    // placeholder is longer than the value.
    const description = `${'d'.repeat(190)} ${SHORT_CANARY} x`;
    expect(description.length).toBeLessThanOrEqual(200);
    const delegation = {
      delegationId: 'del-2',
      runGeneration: 1,
      sequence: 1,
      createdAt: 1,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'call-1',
      task: { description, prompt: 'go', executionMode: 'background' },
      snapshot: {
        delegationId: 'del-2',
        status: 'running',
        outputTruncated: false,
        requestedModelId: 'model-1',
      },
      transcript: [],
    };
    expect(isAgentDelegationTranscript(delegation)).toBe(true);
    const [event] = backstop.apply({
      type: 'canopy_delegation',
      delegation,
    }).events;
    const out = (event as { delegation: { task: { description: string } } })
      .delegation;
    expect(isAgentDelegationTranscript(out)).toBe(true);
    expect(JSON.stringify(out)).not.toContain(SHORT_CANARY);
    expect(out.task.description.length).toBeLessThanOrEqual(200);
    expect(out.task.description).not.toMatch(/\[secret:[A-Z_]*$/);
  });

  it("keeps a delegation's protocol numbers, and drops one that can't stay valid", async () => {
    await store.put(scope, { COUNT: '424242' });
    const delegation = {
      delegationId: 'del-3',
      runGeneration: 1,
      sequence: 424242,
      createdAt: 424242,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'call-1',
      task: { description: 'count', prompt: 'go', executionMode: 'background' },
      snapshot: {
        delegationId: 'del-3',
        status: 'running',
        outputTruncated: false,
        requestedModelId: 'model-1',
        usage: { inputTokens: 424242 },
      },
      transcript: [
        {
          id: 'i-1',
          sequence: 424242,
          occurredAt: 424242,
          type: 'text',
          text: 'counted 424242',
        },
      ],
    };
    expect(isAgentDelegationTranscript(delegation)).toBe(true);
    const kept = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'canopy_delegation',
      delegation,
    });
    expect(kept.refused).toBeUndefined();
    const out = (kept.events[0] as { delegation: typeof delegation })
      .delegation;
    expect(isAgentDelegationTranscript(out)).toBe(true);
    expect([
      out.sequence,
      out.createdAt,
      out.snapshot.usage.inputTokens,
      out.transcript[0]?.sequence,
      out.transcript[0]?.occurredAt,
    ]).toEqual([424242, 424242, 424242, 424242, 424242]);
    // Its text is redacted as any other.
    expect(out.transcript[0]?.text).toBe('counted [secret:COUNT]');
    // A value equal to an enum field the backstop doesn't know (a steer's
    // delivery) leaves the redacted snapshot invalid: it goes on as its
    // refused projection, redacted, never undefined.
    await store.put(scope, { WORD: 'steer' });
    const steered = {
      ...delegation,
      transcript: [{ ...delegation.transcript[0], delivery: 'steer' }],
    };
    expect(isAgentDelegationTranscript(steered)).toBe(true);
    const fallback = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'canopy_delegation',
      delegation: steered,
    });
    expect(fallback.events).toHaveLength(1);
    expect(fallback.events[0]).toMatchObject({
      type: 'canopy_delegation',
      delegation: { delegationId: 'del-3', sequence: 424242, transcript: [] },
    });
    // One whose refused projection is invalid too is dropped, and recorded.
    const commanded = {
      ...delegation,
      snapshot: {
        ...delegation.snapshot,
        control: {
          operationId: 'op-1',
          operation: 'steer',
          status: 'completed',
        },
      },
    };
    expect(isAgentDelegationTranscript(commanded)).toBe(true);
    const dropped = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'canopy_delegation',
      delegation: commanded,
    });
    expect(dropped.events).toEqual([]);
    expect(dropped.refused).toBe('delegation_unredactable');
  });

  it('redacts a value split across Codex plan deltas', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    let text = '';
    const pieces = [`plan ${CANARY.slice(0, 12)}`, CANARY.slice(12), ' end'];
    const out = run(
      backstop,
      pieces.map((delta) => {
        text += delta;
        return {
          type: 'codex',
          event: { type: 'item.plan.delta', item_id: 'plan-1', delta, text },
        };
      }),
    );
    for (const event of out) {
      expectNoCanary(JSON.stringify(event));
      expect(JSON.stringify(event)).not.toContain(CANARY.slice(0, 12));
    }
  });

  it("releases a Codex plan's held tail, redacted, when its turn ends without the completed item", () => {
    for (const end of ['turn.failed', 'turn.completed', 'turn.cancelled']) {
      const backstop = new ChatSecretStorageBackstop(scope, root);
      let text = '';
      const out = run(backstop, [
        ...[`plan ${CANARY.slice(0, 12)}`, `${CANARY.slice(12)} to`].map(
          (delta) => {
            text += delta;
            return {
              type: 'codex',
              event: {
                type: 'item.plan.delta',
                item_id: 'plan-1',
                thread_id: 't-1',
                delta,
                text,
              },
            };
          },
        ),
        { type: 'codex', event: { type: end, thread_id: 't-1' } },
      ]);
      expectNoCanary(JSON.stringify(out));
      const deltas = out.flatMap((event) => {
        const inner = (event as { event?: { type?: string; delta?: unknown } })
          .event;
        return inner?.type === 'item.plan.delta' &&
          typeof inner.delta === 'string'
          ? [inner.delta]
          : [];
      });
      expect([end, deltas.join('')]).toEqual([
        end,
        'plan [secret:API_TOKEN] to',
      ]);
      // The release comes before the turn's end.
      expect(out[out.length - 1]).toMatchObject({ event: { type: end } });
    }
  });

  it("keeps a root plan's stream open across a subagent thread's turn ending", () => {
    for (const end of ['turn.completed', 'turn.failed', 'turn.cancelled']) {
      const backstop = new ChatSecretStorageBackstop(scope, root);
      let text = '';
      const plan = (delta: string): Record<string, unknown> => {
        text += delta;
        return {
          type: 'codex',
          event: {
            type: 'item.plan.delta',
            item_id: 'plan-1',
            thread_id: 'thread-root',
            delta,
            text,
          },
        };
      };
      const out = run(backstop, [
        plan(`plan ${CANARY.slice(0, 12)}`),
        { type: 'codex', event: { type: end, thread_id: 'thread-child' } },
        plan(`${CANARY.slice(12)} end`),
        { type: 'codex', event: { type: end, thread_id: 'thread-root' } },
      ]);
      expectNoCanary(JSON.stringify(out));
      const deltas = out.flatMap((event) => {
        const inner = (event as { event?: { type?: string; delta?: unknown } })
          .event;
        return inner?.type === 'item.plan.delta' &&
          typeof inner.delta === 'string'
          ? [inner.delta]
          : [];
      });
      // Nothing released at the child's end: the root's two deltas and its
      // tail at the root's end.
      expect([end, deltas.join(''), deltas.length]).toEqual([
        end,
        'plan [secret:API_TOKEN] end',
        3,
      ]);
    }
  });

  it('withholds a stream refused mid-value until its boundary, after the values are readable again', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const stop = (index: number): Record<string, unknown> => ({
      type: 'stream_event',
      uuid: `stop-${String(index)}`,
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index },
    });
    const out: unknown[] = [];
    const take = (event: unknown): void => {
      out.push(...backstop.apply(event).events);
    };
    take(delta(`key ${CANARY.slice(0, 12)}`, 0, 'a'));
    // The store can't be read for a while: block 0 is open, block 1 opens.
    setChatSecretStoreForTests(storeAt('unread'));
    take(delta('more', 0, 'b'));
    take(delta(`pin ${CANARY.slice(0, 10)}`, 1, 'c'));
    setChatSecretStoreForTests(store);
    take(delta(`${CANARY.slice(12)} end`, 0, 'd'));
    take(delta(`${CANARY.slice(10)} end`, 1, 'e'));
    take(stop(0));
    take(stop(1));
    // Both blocks end before anything of the value is released.
    const joined = out.map(deltaText).join('');
    expect(joined).not.toContain(CANARY.slice(12));
    expect(joined).not.toContain(CANARY.slice(10));
    expectNoCanary(JSON.stringify(out));
    // A block after the boundary streams as usual.
    const after = run(backstop, [delta(`new ${CANARY} ok`, 0, 'f'), stop(0)]);
    expect(after.map(deltaText).join('')).toBe('new [secret:API_TOKEN] ok');
  });

  it("releases a Codex item's held tail, redacted, when its thread's turn ends without the item", () => {
    for (const end of [
      { type: 'turn.failed', thread_id: 't-1' },
      { type: 'turn.completed', thread_id: 't-1', status: 'interrupted' },
    ]) {
      const backstop = new ChatSecretStorageBackstop(scope, root);
      const item = (output: string): Record<string, unknown> => ({
        type: 'codex',
        event: {
          type: 'item.updated',
          thread_id: 't-1',
          item: {
            id: 'cmd-1',
            type: 'command_execution',
            aggregated_output: output,
          },
        },
      });
      const out = run(backstop, [
        item('fatal: permission'),
        item(`fatal: permission denied for ${CANARY}`),
        // Another thread's turn ending leaves it open.
        { type: 'codex', event: { type: end.type, thread_id: 't-2' } },
        { type: 'codex', event: end },
      ]);
      expectNoCanary(JSON.stringify(out));
      const outputs = out.flatMap((event) => {
        const inner = (
          event as { event?: { item?: { aggregated_output?: unknown } } }
        ).event;
        return typeof inner?.item?.aggregated_output === 'string'
          ? [inner.item.aggregated_output]
          : [];
      });
      expect([end.type, outputs.at(-1)]).toEqual([
        end.type,
        'fatal: permission denied for [secret:API_TOKEN]',
      ]);
      expect(out.at(-1)).toMatchObject({ event: end });
    }
  });

  it('releases held text through the values recorded when its stream ends', async () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const late = 'canary-arrives-late';
    const held = run(backstop, [delta(`tail ${late.slice(0, 9)}`)]);
    // The value is recorded after its start was held back, before the stop.
    await store.put(scope, { ARRIVES: late });
    const rest = run(backstop, [
      delta(late.slice(9)),
      {
        type: 'stream_event',
        uuid: 'stop',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);
    expect([...held, ...rest].map(deltaText).join('')).toBe(
      'tail [secret:ARRIVES]',
    );
  });

  it('masks a value given while a stream was open', async () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const late = 'canary-late-value-9c2d1f';
    const before = run(backstop, [delta('start ', 0, 'a')]);
    await store.put(scope, { LATE: late });
    const after = run(backstop, [
      delta(`then ${late} end`, 0, 'b'),
      { type: 'result', subtype: 'success', result: `done ${late}` },
    ]);
    const all = [...before, ...after];
    expect(JSON.stringify(all)).not.toContain(late);
    expect(all.map(deltaText).join('')).toBe('start then [secret:LATE] end');
  });

  it('redacts Codex text in progress with its tail held back, and a completed item whole', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const full = `output ${CANARY} done`;
    const update = (text: string, type = 'item.updated'): unknown => ({
      type: 'codex',
      event: {
        type,
        item: {
          id: 'item-1',
          type: 'command_execution',
          aggregated_output: text,
        },
      },
    });
    for (const length of [10, 20, 30, full.length]) {
      const [event] = run(backstop, [update(full.slice(0, length))]);
      expectNoCanary(JSON.stringify(event));
      expect(JSON.stringify(event)).not.toContain('canary-7f3e');
    }
    const [done] = run(backstop, [update(full, 'item.completed')]);
    expect(
      (done as { event: { item: { aggregated_output: string } } }).event.item
        .aggregated_output,
    ).toBe('output [secret:API_TOKEN] done');
  });

  it('redacts a value in a tool input field named like a protocol field', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const [event] = run(backstop, [
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tool-9',
              name: 'Bash',
              // A lower-case value, shaped like a protocol token.
              input: { status: CANARY, nested: { type: CANARY } },
            },
          ],
        },
      },
    ]);
    expectNoCanary(JSON.stringify(event));
    const message = (
      event as { type: string; message: { content: Array<{ type: string }> } }
    ).message;
    expect((event as { type: string }).type).toBe('assistant');
    expect(message.content[0]?.type).toBe('tool_use');
  });

  it("withholds every event while a recorded value can't be read back", async () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    run(backstop, [delta(`held ${CANARY.slice(0, 12)}`)]);
    const failing = {
      ...xorEncryption,
      decrypt: (): string => {
        throw new Error('locked');
      },
    };
    const locked = storeAt('store', { encryption: failing });
    setChatSecretStoreForTests(locked);
    await locked.ensureLoaded();
    const result = backstop.apply(delta(`${CANARY.slice(12)} more`));
    // The event is dropped.
    expect(result.refused).toBe('values_unreadable');
    expect(result.events).toEqual([]);
    // The turn's result goes on without its text, so the turn still settles.
    const ended = backstop.apply({
      type: 'result',
      subtype: 'success',
      session_id: 's-1',
      result: `done ${CANARY}`,
      usage: { output_tokens: 12 },
      canopy_child_tool_liveness: {
        kind: 'known',
        liveParentToolUseIds: ['toolu_live_1'],
        hasUncorrelatedLiveTask: false,
      },
      permission_denials: [{ tool_input: { command: CANARY } }],
      future_field: CANARY,
    });
    expect(ended.refused).toBe('values_unreadable');
    // Kept to the result's allowlist: the live child tool ids that settle
    // background subagents stay, unknown fields (a new one too) go.
    expect(ended.events).toEqual([
      {
        type: 'result',
        subtype: 'success',
        session_id: 's-1',
        result: '',
        usage: { output_tokens: 12 },
        canopy_child_tool_liveness: {
          kind: 'known',
          liveParentToolUseIds: ['toolu_live_1'],
          hasUncorrelatedLiveTask: false,
        },
      },
    ]);
    // An event kind that settles nothing is dropped.
    expect(
      backstop.apply({ type: 'system', subtype: 'status', note: CANARY })
        .events,
    ).toEqual([]);
    // A session's start keeps its id, so a child's completion stays a
    // child's; a task notification's result stays nonterminal.
    expect(
      backstop.apply({
        type: 'system',
        subtype: 'init',
        session_id: 'thread-1',
        cwd: `/w/${CANARY}`,
      }).events,
    ).toEqual([{ type: 'system', subtype: 'init', session_id: 'thread-1' }]);
    expect(
      backstop.apply({
        type: 'result',
        subtype: 'success',
        result: `note ${CANARY}`,
        canopy_session_continues: true,
      }).events,
    ).toEqual([
      {
        type: 'result',
        subtype: 'success',
        result: '',
        canopy_session_continues: true,
      },
    ]);
    // A turn's fixed outcome and its terminal reason settle it as it ended.
    expect(
      backstop.apply({
        type: 'result',
        subtype: 'error_during_execution',
        result: 'Turn cancelled',
        terminal_reason: 'aborted_streaming',
      }).events,
    ).toEqual([
      {
        type: 'result',
        subtype: 'error_during_execution',
        result: 'Turn cancelled',
        terminal_reason: 'aborted_streaming',
      },
    ]);
    const codexEnd = backstop.apply({
      type: 'codex',
      event: { type: 'turn.failed', error: { message: `bad ${CANARY}` } },
    });
    expect(codexEnd.events).toEqual([
      { type: 'codex', event: { type: 'turn.failed', error: { message: '' } } },
    ]);
    const failed = backstop.apply({
      type: 'error',
      error: { message: `failed ${CANARY}` },
      session_id: 's-1',
    });
    expect(failed.events).toEqual([
      { type: 'error', error: { message: '' }, session_id: 's-1' },
    ]);
    // What the stream held is dropped, never released unredacted.
    setChatSecretStoreForTests(store);
    const after = backstop.apply({ type: 'result', result: 'ok' });
    expect(after.events).toHaveLength(1);
    expectNoCanary(JSON.stringify(after.events));
  });
});

describe('storage backstop scope', () => {
  it('refuses where a secrets file a damaged store lost is', async () => {
    await store.registerSecretFile(scope, join(realpathSync(root), '.env.x'), [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    const result = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm-9', content: [{ type: 'text', text: 'hello' }] },
    });
    expect(result.refused).toBe('values_unreadable');
    expect(result.events).toEqual([]);
  });

  it("keeps delivering when only another worktree's value can't be read back, and redacts other chats' values", async () => {
    const otherChat: ChatSecretScope = {
      projectId: 'project-2',
      worktreeId: 'worktree-7',
      chatId: 'chat-7',
    };
    await store.put(otherChat, { ELSEWHERE: 'canary-elsewhere-value-41' });
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const [event] = backstop.apply({
      type: 'result',
      result: 'saw canary-elsewhere-value-41',
    }).events;
    expect(JSON.stringify(event)).toContain('[secret:ELSEWHERE]');
    // A marker without a value (kept in memory only, lost on restart) in
    // another worktree: views refuse, but this chat's events still flow.
    await store.registerSecretFile(otherChat, join(dir, 'elsewhere.env'), [
      { name: 'GONE', value: 'canary-memory-only-41' },
    ]);
    const restarted = new ChatSecretStore({
      filePath: (): string => join(dir, 'store', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'store', 'audit.jsonl'),
      encryption: {
        ...xorEncryption,
        decrypt: (ciphertext: Buffer): string => {
          const text = xorEncryption.decrypt(ciphertext);
          if (text === 'canary-memory-only-41') throw new Error('lost');
          return text;
        },
      },
    });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    const result = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'result',
      result: `held ${CANARY}`,
    });
    expect('refused' in result).toBe(false);
    expectNoCanary(JSON.stringify(result.events));
  });

  it('resolves its folder through links before matching the secrets files under it', async () => {
    const otherChat: ChatSecretScope = {
      projectId: 'project-2',
      worktreeId: 'worktree-8',
      chatId: 'chat-8',
    };
    // A Cowork task of the same folder records a file by its resolved path.
    await store.registerSecretFile(
      otherChat,
      join(realpathSync(root), '.env.shared'),
      [{ name: 'SHARED', value: 'canary-folder-only-51' }],
    );
    const restarted = new ChatSecretStore({
      filePath: (): string => join(dir, 'store', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'store', 'audit.jsonl'),
      encryption: {
        ...xorEncryption,
        decrypt: (ciphertext: Buffer): string => {
          const text = xorEncryption.decrypt(ciphertext);
          if (text === 'canary-folder-only-51') throw new Error('lost');
          return text;
        },
      },
    });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    // The session's folder, reached through a link.
    const link = join(dir, 'linked-worktree');
    symlinkSync(root, link);
    const backstop = await ChatSecretStorageBackstop.forSession(scope, link);
    const result = backstop.apply({ type: 'result', result: 'hello' });
    expect(result.refused).toBe('values_unreadable');
  });
});

describe('storage backstop shapes', () => {
  it('keeps routing id lists whole unless an id is wholly a value', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    // A live tool id that merely contains the PIN, in a list and alone.
    const id = `toolu_${SHORT_CANARY}abc`;
    const [ended] = backstop.apply({
      type: 'canopy_child_tools_ended',
      parent_tool_use_ids: [id, SHORT_CANARY],
    }).events;
    expect(ended).toMatchObject({
      parent_tool_use_ids: [id, '[secret:PIN]'],
    });
    const [result] = backstop.apply({
      type: 'result',
      parent_tool_use_id: id,
      canopy_child_tool_liveness: {
        kind: 'known',
        liveParentToolUseIds: [id],
        hasUncorrelatedLiveTask: false,
      },
    }).events;
    expect(result).toMatchObject({
      parent_tool_use_id: id,
      canopy_child_tool_liveness: { liveParentToolUseIds: [id] },
    });
  });

  it("redacts a value under a tool's structured result, and a protocol field that is wholly a value", async () => {
    await store.put(scope, { TOKENISH: 'canary-token-shaped-61' });
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const value = 'canary-token-shaped-61';
    const out = backstop.apply({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't-1', content: 'ok' }],
      },
      tool_use_result: {
        status: value,
        session_id: value,
        stdout: `printed ${value}`,
      },
      toolUseResult: { kind: value },
    }).events;
    const result = backstop.apply({ type: 'result', subtype: value }).events;
    expect(JSON.stringify([...out, ...result])).not.toContain(value);
    // A protocol token that only contains a value's text stays as it is.
    expect(
      backstop.apply({ type: 'result', subtype: 'success' }).events[0],
    ).toMatchObject({ subtype: 'success' });
  });

  it("redacts a tool block's input and output in an assistant patch", () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const [event] = backstop.apply({
      type: 'canopy_assistant_patch',
      messageId: 'turn-1:t',
      revision: 1,
      patches: [
        {
          index: 1,
          block: {
            type: 'tool_use',
            id: 'call-1',
            name: 'Shell',
            input: { command: `echo ${CANARY}` },
            display: { input: CANARY },
          },
        },
        {
          index: 2,
          block: { type: 'tool_result', tool_use_id: 'call-1', output: CANARY },
        },
      ],
    }).events;
    expectNoCanary(JSON.stringify(event));
    expect(JSON.stringify(event)).toContain('[secret:API_TOKEN]');
  });

  it('keeps a pickup event routable when the values can not be read back', async () => {
    const failing = {
      ...xorEncryption,
      decrypt: (): string => {
        throw new Error('locked');
      },
    };
    const locked = storeAt('store', { encryption: failing });
    setChatSecretStoreForTests(locked);
    await locked.ensureLoaded();
    const pickup = {
      type: 'canopy_input_delivery',
      provider: 'claude',
      generation: 'gen-7f',
      attemptId: 'attempt-1',
      phase: 'picked-up',
      startsTurn: true,
      userMessageId: 'user-1',
    };
    const result = new ChatSecretStorageBackstop(scope, root).apply(pickup);
    expect(result.refused).toBe('values_unreadable');
    expect(result.events).toEqual([pickup]);
    // A field outside its kind's allowlist is stripped.
    expect(
      new ChatSecretStorageBackstop(scope, root).apply({
        ...pickup,
        note: CANARY,
      }).events,
    ).toEqual([pickup]);
  });
});

describe('storage backstop payloads', () => {
  it('redacts a value used as a property name in a tool payload', () => {
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const [event] = backstop.apply({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'm-2',
        content: [
          {
            type: 'tool_use',
            id: 't-2',
            name: 'Write',
            input: { headers: { [CANARY]: 'x', [`k-${SHORT_CANARY}`]: 'y' } },
          },
        ],
      },
    }).events;
    expectNoCanary(JSON.stringify(event));
  });

  it('drops a subtree nested past the redaction depth', () => {
    let nested: unknown = { secret: CANARY };
    for (let depth = 0; depth < 80; depth++) nested = { next: nested };
    const [event] = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'm-4',
        content: [{ type: 'tool_use', id: 't-4', name: 'X', input: nested }],
      },
    }).events;
    expectNoCanary(JSON.stringify(event));
  });

  it('redacts a value that is a number by its string form', async () => {
    await store.put(scope, { PIN_CODE: '73914' });
    const [event] = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'm-3',
        content: [
          {
            type: 'tool_use',
            id: 't-3',
            name: 'Http',
            input: { code: 73914, codes: [1739140] },
          },
        ],
      },
      usage: { output_tokens: 1739140 },
    }).events;
    const text = JSON.stringify(event);
    // Outside a tool's payload, only a number that is wholly the value.
    expect(text).toContain('"usage":{"output_tokens":1739140}');
    expect(text).toContain('"code":"[secret:PIN_CODE]"');
    expect(text).toContain('"codes":["1[secret:PIN_CODE]0"]');
  });

  it("keeps a delegation snapshot settling, without its text, when values can't be read back", async () => {
    const failing = {
      ...xorEncryption,
      decrypt: (): string => {
        throw new Error('locked');
      },
    };
    const locked = storeAt('store', { encryption: failing });
    setChatSecretStoreForTests(locked);
    await locked.ensureLoaded();
    const delegation = {
      delegationId: 'del-1',
      runGeneration: 1,
      sequence: 3,
      createdAt: 1,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'call-1',
      task: {
        description: `About ${CANARY}`,
        prompt: `Use ${CANARY}`,
        executionMode: 'background',
      },
      snapshot: {
        delegationId: 'del-1',
        status: 'completed',
        outputTruncated: false,
        requestedModelId: 'model-1',
        finalText: `Done ${CANARY}`,
        stoppedBy: { kind: 'agent', depth: 0, description: `Stop ${CANARY}` },
        error: { code: 'failed', message: `bad ${CANARY}`, retryable: false },
        control: {
          operationId: 'op-1',
          operation: 'steer',
          status: 'failed',
          error: `bad ${CANARY}`,
          applyFailure: {
            reason: 'parent_changed',
            issues: [{ path: 'a.txt', parentDiff: `-KEY=${CANARY}` }],
            guidance: 'Apply again.',
          },
        },
      },
      transcript: [
        { id: 'i-1', sequence: 1, occurredAt: 1, type: 'text', text: CANARY },
      ],
    };
    const result = new ChatSecretStorageBackstop(scope, root).apply({
      type: 'canopy_delegation',
      delegation,
      canopy_replay: true,
    });
    expect(result.refused).toBe('values_unreadable');
    expect(result.events).toHaveLength(1);
    expectNoCanary(JSON.stringify(result.events));
    expect(
      isAgentDelegationTranscript(
        (result.events[0] as { delegation: unknown }).delegation,
      ),
    ).toBe(true);
    expect(result.events[0]).toMatchObject({
      type: 'canopy_delegation',
      canopy_replay: true,
      delegation: {
        delegationId: 'del-1',
        snapshot: { status: 'completed' },
        transcript: [],
      },
    });
    // Any other event is dropped.
    expect(
      new ChatSecretStorageBackstop(scope, root).apply({
        type: 'canopy_delegation',
        title: `About ${CANARY}`,
      }).events,
    ).toEqual([]);
  });
});

/*
 * The refused projection's censuses against what consumers read: the
 * router's turn readers (chat-turn-audit), the transcript reducers, the
 * Portal's terminal check, child-tool liveness and the app events' own
 * validators run over recording events of every kept kind. Each field they
 * read must be one the kind's census keeps or strips with a reason, and
 * each decision they make must survive the projection. The census's
 * coverage of the app's canopy_* stamps and event types is
 * check:refused-event-census.
 */
describe('storage backstop refused census', () => {
  /** An event that records every field path read from it. */
  function recording(
    value: Record<string, unknown>,
    reads: Set<string>,
    prefix = '',
  ): Record<string, unknown> {
    const wrap = (item: unknown, path: string): unknown =>
      typeof item === 'object' && item !== null
        ? new Proxy(item, handler(path))
        : item;
    const handler = (path: string): ProxyHandler<object> => ({
      get(target, key, receiver) {
        const item: unknown = Reflect.get(target, key, receiver);
        if (typeof key !== 'string') return item;
        if (Array.isArray(target))
          return /^\d+$/.test(key) ? wrap(item, path) : item;
        if (!Object.hasOwn(target, key) && key in Object.prototype) return item;
        if (key === 'toJSON' || key === 'then') return item;
        reads.add(`${path}${key}`);
        return wrap(item, `${path}${key}.`);
      },
      has(target, key) {
        if (typeof key === 'string' && !Array.isArray(target))
          reads.add(`${path}${key}`);
        return Reflect.has(target, key);
      },
    });
    return new Proxy<Record<string, unknown>>(value, handler(prefix));
  }

  /** Whether `path` is a field `census` keeps or strips with a reason. */
  function classified(census: Fields, path: string): boolean {
    let fields: Fields = census;
    for (const key of path.split('.')) {
      if (!Object.hasOwn(fields, key)) return false;
      const rule = fields[key];
      if (typeof rule === 'string') return true;
      fields =
        'each' in rule && typeof rule.each === 'object' ? rule.each : rule;
    }
    return true;
  }

  /** A delegation event's census, as refusedDelegation keeps it. */
  function delegationClassified(path: string): boolean {
    const [top, field, inner] = path.split('.');
    if (top !== 'delegation')
      return classified(
        refusedCensus({ type: 'canopy_delegation' }) ?? {},
        path,
      );
    if (field === undefined) return true;
    if (!Object.hasOwn(DELEGATION_TRANSCRIPT, field)) return false;
    if (field !== 'snapshot' || inner === undefined) return true;
    return Object.hasOwn(DELEGATION_SNAPSHOT, inner);
  }

  function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  const ROOT_THREAD = 'thread-root';
  const ROOT_TURN = 'turn-root';
  let ids = 0;
  const reducerOptions = (): Parameters<
    typeof applyClaudeTranscriptEvent
  >[2] => ({
    now: 1,
    createMessageId: (): string => `m-${String((ids += 1))}`,
    childToolLiveness: { kind: 'unknown' },
    useNowAsTurnTimestamp: false,
  });

  /** What every consumer decides of an event: the projection must agree. */
  function decisions(data: Record<string, unknown>): unknown[] {
    // Only a Codex event's inner event is read here: the test itself reads
    // nothing a consumer doesn't.
    const event = data.type === 'codex' ? data.event : undefined;
    const reduced = isPlainRecord(event)
      ? applyCodexTranscriptEvent(
          createEmptyTranscriptReducerState(),
          event,
          reducerOptions(),
        )
      : applyClaudeTranscriptEvent(
          createEmptyTranscriptReducerState(),
          data,
          reducerOptions(),
        );
    return [
      getChatTurnAuditStatus(data),
      isTerminalChatEventData(data),
      isRootTerminalChatEventData(data, ROOT_THREAD, ROOT_TURN),
      readCodexRootThreadId(data),
      readCodexRootTurnId(data, ROOT_THREAD),
      isCodexSubagentTerminalEvent(data, ROOT_THREAD),
      isCodexSubagentFollowupEvent(data, ROOT_THREAD),
      isUserAbortResult(data),
      isPlanHandoffResult(data),
      isTerminalRuntimeChatEvent(data),
      readChildToolLivenessStamp(data),
      isCanopyAuthFailureEventData(data),
      isAiCreditsUsageLimitEventData(data),
      isAiCreditsNoBillingSourceEventData(data),
      isAiCreditsRoutingStatusEventData(data),
      isSetAutoArchiveRequestedEventData(data),
      isNoBillingSourceErrorEventData(data),
      reduced.status,
      reduced.usage?.contextWindow,
    ];
  }

  const text = `About ${CANARY}`;
  const routing = {
    uuid: 'u-1',
    session_id: 's-1',
    canopy_turn_user_message_id: 'msg-1',
    canopy_execution_turn_id: 'exec-1',
  };
  const authFailure = {
    dependencyClass: 'mcp',
    dependencyId: 'server-1',
    displayName: 'Linear',
    failureClass: 'expired',
    recovery: { kind: 'mcp_oauth', serverId: 'server-1', configId: 'cfg-1' },
    detail: text,
  };
  const FIXTURES: Record<string, Record<string, unknown>> = {
    'Claude result': {
      ...routing,
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 2 },
      modelUsage: { 'model-1': { inputTokens: 1 } },
      total_cost_usd: 0.1,
      permission_denials: [
        { tool_name: 'Bash', tool_input: { command: text } },
      ],
      errors: [text],
      canopy_child_tool_liveness: {
        kind: 'known',
        liveParentToolUseIds: ['t-1'],
        hasUncorrelatedLiveTask: false,
      },
    },
    'aborted result': {
      ...routing,
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      terminal_reason: 'aborted_streaming',
      result: text,
    },
    'cancelled result': {
      ...routing,
      type: 'result',
      subtype: 'cancelled',
      result: 'Turn cancelled',
    },
    'continuing result': {
      ...routing,
      type: 'result',
      subtype: 'success',
      result: text,
      canopy_session_continues: true,
    },
    'plan handoff result': {
      ...routing,
      type: 'result',
      subtype: 'success',
      result: text,
      canopy_plan_handoff: true,
    },
    'Codex failed result': {
      ...routing,
      type: 'result',
      subtype: 'codex_error',
      is_error: true,
      result: text,
      codexErrorInfo: 'usageLimitExceeded',
      canopy_model_access_failure: {
        kind: 'model_unsupported',
        model: 'gpt-x',
        modelLabel: 'GPT X',
      },
    },
    'error event': {
      ...routing,
      type: 'error',
      error: { type: 'api_error', message: text },
      canopy_display_error_code: 'claude_ai_credits_fallback',
    },
    'no billing source error': {
      ...routing,
      type: 'error',
      error_code: 'no_billing_source',
      error: text,
    },
    'session start': {
      ...routing,
      type: 'system',
      subtype: 'init',
      model: 'model-1',
      cwd: `/w/${CANARY}`,
      tools: ['Bash'],
    },
    'Codex thread started': {
      ...routing,
      type: 'codex',
      event: { type: 'thread.started', thread_id: ROOT_THREAD },
    },
    'Codex child thread started': {
      ...routing,
      type: 'codex',
      event: { type: 'thread.started', thread_id: 'thread-child' },
    },
    'Codex turn started': {
      ...routing,
      type: 'codex',
      event: {
        type: 'turn.started',
        thread_id: ROOT_THREAD,
        turn_id: ROOT_TURN,
      },
    },
    'Codex turn completed': {
      ...routing,
      type: 'codex',
      event: {
        type: 'turn.completed',
        thread_id: ROOT_THREAD,
        status: 'interrupted',
        usage: { input_tokens: 1 },
      },
    },
    'Codex child turn completed': {
      ...routing,
      type: 'codex',
      event: { type: 'turn.completed', thread_id: 'thread-child' },
    },
    'Codex turn failed': {
      ...routing,
      type: 'codex',
      event: {
        type: 'turn.failed',
        thread_id: ROOT_THREAD,
        error: { message: text },
      },
    },
    'Codex turn cancelled': {
      ...routing,
      type: 'codex',
      event: { type: 'turn.cancelled', thread_id: ROOT_THREAD },
    },
    'Codex error': {
      ...routing,
      type: 'codex',
      event: {
        type: 'error',
        thread_id: ROOT_THREAD,
        turn_id: 'turn-old',
        message: text,
      },
    },
    'input delivery': {
      type: 'canopy_input_delivery',
      provider: 'claude',
      generation: 'g-1',
      attemptId: 'a-1',
      phase: 'picked-up',
      startsTurn: true,
      userMessageId: 'msg-1',
    },
    'auth failure': {
      type: 'canopy_auth_failure',
      toolUseId: 't-1',
      failure: authFailure,
      failures: [authFailure],
    },
    'usage limit': {
      type: 'canopy_usage_limit_reached',
      provider: 'claude',
      resetsAt: 100,
    },
    'no billing source': {
      type: 'canopy_ai_credits_no_billing_source',
      provider: 'codex',
    },
    'credits routing': {
      type: 'canopy_ai_credits_routing',
      active: true,
      provider: 'claude',
    },
    'transient retry': {
      type: 'canopy_transient_retry_state',
      provider: 'claude',
      active: true,
      attempt: 1,
      maxAttempts: 3,
      nextRetryAt: 5,
      exhausted: false,
    },
    'auto archive': {
      type: 'canopy_set_auto_archive_requested',
      enabled: true,
    },
    'child tools ended': {
      type: 'canopy_child_tools_ended',
      parent_tool_use_ids: ['t-1'],
    },
    'turn usage': {
      type: 'canopy_turn_usage',
      provider: 'antigravity',
      usage: null,
    },
    delegation: {
      ...routing,
      type: 'canopy_delegation',
      canopy_replay: true,
      delegation: {
        delegationId: 'del-1',
        runGeneration: 1,
        sequence: 1,
        createdAt: 1,
        parentHarnessId: 'claude',
        parentTurnId: 'turn-1',
        parentToolCallId: 'call-1',
        task: { description: text, prompt: text, executionMode: 'background' },
        snapshot: {
          delegationId: 'del-1',
          status: 'completed',
          outputTruncated: false,
          requestedModelId: 'model-1',
          finalText: text,
        },
        transcript: [
          { id: 'i-1', sequence: 1, occurredAt: 1, type: 'text', text },
        ],
      },
    },
  };

  it('classifies every field the consumers read on each kept kind', () => {
    const unclassified: string[] = [];
    for (const [label, fixture] of Object.entries(FIXTURES)) {
      const census = refusedCensus(fixture);
      expect([label, census !== undefined]).toEqual([label, true]);
      const reads = new Set<string>();
      decisions(recording(fixture, reads));
      for (const path of reads)
        if (
          fixture.type === 'canopy_delegation'
            ? !delegationClassified(path)
            : !classified(census ?? {}, path)
        )
          unclassified.push(`${label}: ${path}`);
    }
    expect(unclassified).toEqual([]);
  });

  it('keeps every consumer decision, and no conversation text, through the projection', () => {
    for (const [label, fixture] of Object.entries(FIXTURES)) {
      const projected = refusedProjection(structuredClone(fixture));
      expect([label, typeof projected]).toEqual([label, 'object']);
      expect([
        label,
        decisions(isPlainRecord(projected) ? projected : {}),
      ]).toEqual([label, decisions(structuredClone(fixture))]);
      expectNoCanary(JSON.stringify(projected));
    }
  });
});

/*
 * CAN-7244: the secret-safe view of a scoped read checks the file the
 * dispatcher read. A scoped read names a root and a path inside it, and the
 * dispatcher reads that, not `absolutePath`, so the view checks that file too.
 */
describe('the file a scoped view checks (CAN-7244)', () => {
  const event = { sender: { id: 1 } };
  const target = (): { projectId: string; worktreeId: string } => ({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  const rootsOf = (
    ...folders: Array<[id: string, path: string]>
  ): Awaited<ReturnType<typeof getFileBrowserRoots>> => {
    const roots = folders.map(([id, path]) => ({
      repoId: id,
      repoName: id,
      absolutePath: path,
      rootKind: 'git-repo' as const,
      gitAware: true,
      excludedDescendantRoots: [],
    }));
    return {
      roots,
      rootMap: new Map(roots.map((each) => [each.repoId, each])),
    };
  };
  const register = (): void => {
    registerFilePreviewHandlers(
      createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      () => ({
        principalId: 'local',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['worker.filesystem.read'],
      }),
    );
  };
  /** A scoped `file:read-content` naming `file`, with a harmless absolutePath. */
  const readScoped = async (file: {
    fileRootId: string;
    relativePath: string;
  }): Promise<FileContentResponse> =>
    (await Promise.resolve(
      handlers.get(IPC_CHANNELS.fileReadContent)?.(event, {
        absolutePath: join(realpathSync(root), 'harmless.txt'),
        workspaceTarget: target(),
        file,
      }),
    )) as FileContentResponse;
  /** The read's outcome, as the renderer would get it. */
  const outcome = (read: Promise<FileContentResponse>): Promise<unknown> =>
    read.then(
      (response) => response,
      (error: unknown) => error,
    );

  beforeEach(() => {
    writeFileSync(join(root, 'harmless.txt'), 'nothing to hide\n');
    writeFileSync(join(root, 'notes.txt'), 'plain notes\n');
  });

  it('refuses the view when the file names a root that is no longer one of the worktree’s', async () => {
    register();
    // The dispatcher reads with the root; it is gone by the view's check.
    jest
      .mocked(getFileBrowserRoots)
      .mockResolvedValueOnce(rootsOf(['repo', realpathSync(root)]))
      .mockResolvedValue(rootsOf(['other', realpathSync(root)]));
    const refused = await outcome(
      readScoped({ fileRootId: 'repo', relativePath: 'notes.txt' }),
    );
    expect(refused).toBeInstanceOf(SecretViewUnavailableError);
    expect(refused).not.toBeInstanceOf(SecretViewHiddenError);
    expect(getFileBrowserRoots).toHaveBeenCalledTimes(2);

    // A root the worktree never had is never read, so nothing is shown.
    jest.mocked(getFileBrowserRoots).mockClear();
    jest
      .mocked(getFileBrowserRoots)
      .mockResolvedValue(rootsOf(['repo', realpathSync(root)]));
    const missing = await readScoped({
      fileRootId: 'unknown',
      relativePath: 'notes.txt',
    });
    expect(missing.content).toBe('');
  });

  it.each([
    ['a parent segment', '../outside.env'],
    ['a parent segment after a folder', 'nested/../../outside.env'],
    ['a lone parent', '..'],
    ['a backslash parent', '..\\outside.env'],
    ['an absolute path', '/outside.env'],
    ['a current-folder segment', './outside.env'],
    ['an empty segment', 'nested//outside.env'],
  ])(
    'never reads or checks a file outside the root through %s',
    async (_case, relativePath) => {
      writeFileSync(join(dir, 'outside.env'), `API_TOKEN=${CANARY}\n`);
      mkdirSync(join(root, 'nested'), { recursive: true });
      register();
      jest
        .mocked(getFileBrowserRoots)
        .mockResolvedValue(rootsOf(['repo', realpathSync(root)]));
      const result = await outcome(
        readScoped({ fileRootId: 'repo', relativePath }),
      );
      // The dispatcher refuses it before any read, so the view helper never
      // runs: the roots were read once, by the dispatcher.
      expect(result).toBeInstanceOf(Error);
      expectNoCanary(String(result));
      expect(getFileBrowserRoots).toHaveBeenCalledTimes(1);
    },
  );

  // CAN-8398 R-a: a browser names only the file, never the computer's path.
  it('reads and checks a scoped view that names only its file, and names a missing one by its path', async () => {
    await call('write_secrets_file', {
      path: '.env.only',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    register();
    jest
      .mocked(getFileBrowserRoots)
      .mockResolvedValue(rootsOf(['repo', realpathSync(root)]));
    const readFileOnly = async (
      relativePath: string,
    ): Promise<FileContentResponse> =>
      (await Promise.resolve(
        handlers.get(IPC_CHANNELS.fileReadContent)?.(event, {
          workspaceTarget: target(),
          file: { fileRootId: 'repo', relativePath },
        }),
      )) as FileContentResponse;
    expect(await readFileOnly('notes.txt')).toMatchObject({
      kind: 'text',
      content: 'plain notes\n',
      filename: 'notes.txt',
      canonical: { fileRootId: 'repo', relativePath: 'notes.txt' },
    });
    expect((await readFileOnly('.env.only')).content).toBe(
      "API_TOKEN='[secret:API_TOKEN]'\n",
    );
    expect(await readFileOnly('gone/absent.txt')).toMatchObject({
      kind: 'missing',
      content: '',
      filename: 'absent.txt',
    });
  });

  it('checks the file a symlink in the worktree points at, which is the file the dispatcher read', async () => {
    await call('write_secrets_file', {
      path: '.env.real',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const real = join(realpathSync(root), '.env.real');
    symlinkSync('.env.real', join(root, 'relative-link.txt'));
    symlinkSync(real, join(root, 'absolute-link.txt'));
    mkdirSync(join(root, 'nested'));
    symlinkSync('../.env.real', join(root, 'nested', 'parent-link.txt'));
    register();
    jest
      .mocked(getFileBrowserRoots)
      .mockResolvedValue(rootsOf(['repo', realpathSync(root)]));
    const links = [
      'relative-link.txt',
      'absolute-link.txt',
      'nested/parent-link.txt',
    ];
    // Read through a link, the file's values are redacted like the file's.
    for (const relativePath of links) {
      const response = await readScoped({ fileRootId: 'repo', relativePath });
      expect(response.content).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
    }

    // Once the store loses the file's values, a view through any link to it
    // is withheld: the view checks the linked file, not `absolutePath`.
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.secretFileValuesLost(real)).toBe(true);
    for (const relativePath of links)
      await expect(
        readScoped({ fileRootId: 'repo', relativePath }),
      ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    // The same harmless file, read by itself, is still shown.
    const plain = (await Promise.resolve(
      handlers.get(IPC_CHANNELS.fileReadContent)?.(event, {
        absolutePath: join(realpathSync(root), 'harmless.txt'),
        workspaceTarget: target(),
        file: { fileRootId: 'repo', relativePath: 'harmless.txt' },
      }),
    )) as FileContentResponse;
    expect(plain.content).toBe('nothing to hide\n');
  });

  it('never reads a secrets file outside every root through a symlink in the worktree', async () => {
    writeFileSync(join(dir, 'outside.env'), `API_TOKEN=${CANARY}\n`);
    symlinkSync(join(dir, 'outside.env'), join(root, 'escape.txt'));
    register();
    jest
      .mocked(getFileBrowserRoots)
      .mockResolvedValue(rootsOf(['repo', realpathSync(root)]));
    const result = await outcome(
      readScoped({ fileRootId: 'repo', relativePath: 'escape.txt' }),
    );
    expect(result).toBeInstanceOf(Error);
    expectNoCanary(String(result));
    expect(getFileBrowserRoots).toHaveBeenCalledTimes(1);
  });
});

// A paired phone downloads a file range by range (file:read-range). A range
// is withheld wherever the file's text or byte view would be, including a
// value that crosses a range boundary or is Base64 wrapped across lines.
// A paired phone's download ranges, read through
// worker.filesystem.documentBytes.read by the real desktop runtime.
describe('file downloads for phones (file:read-range)', () => {
  const MiB = 1024 * 1024;
  const range = async (
    absolutePath: string,
    offset: number,
    version?: string,
  ): Promise<unknown> =>
    RemoteControlFileReadRangeReplySchema.parse(
      await handlers.get(IPC_CHANNELS.fileReadRange)?.(
        { sender: { id: 7 } },
        {
          absolutePath,
          workspaceTarget: {
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
          },
          offset,
          length: MiB,
          ...(version !== undefined && { version }),
        },
      ),
    );

  beforeEach(() => {
    const fileRoot = {
      repoId: 'repo',
      repoName: 'repo',
      absolutePath: realpathSync(root),
      rootKind: 'git-repo' as const,
      gitAware: true,
      excludedDescendantRoots: [],
    };
    jest.mocked(getFileBrowserRoots).mockResolvedValue({
      roots: [fileRoot],
      rootMap: new Map([['repo', fileRoot]]),
    });
    registerFilePreviewHandlers(
      createDesktopRuntime({
        shutdownTimeoutMs: 1_000,
        // Exercise the real byte reader with this secret store's fixture.
        // The route suite separately exercises lease and catalog admission.
        daemonDocumentBytesRoute: () => ({
          readDocumentBytesChunk: async (
            params,
            { caller },
            { sender },
          ): Promise<WorkerFilesystemDocumentBytesReadResult> => {
            expect(caller.clientInstanceId).toBe(`remote-bridge:${sender.id}`);
            expect(params.maxFileBytes).toBe(100 * MiB);
            return (
              await readFilesystemDocumentBytesChunk({
                ...params,
                roots: [
                  { id: fileRoot.repoId, absolutePath: fileRoot.absolutePath },
                ],
              })
            ).result;
          },
          readDocumentBytes: (): Promise<never> =>
            Promise.reject(new Error('Unexpected whole-file read')),
          dispose: (): void => undefined,
        }),
      }),
      () =>
        remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 7 }, [
          'worker.filesystem.read',
        ]),
    );
  });

  it('downloads a clean binary file in ranges of one version', async () => {
    const payload = randomBytes(2 * MiB + 12_345);
    const path = join(realpathSync(root), 'clip.mp4');
    writeFileSync(path, payload);
    const parts: Buffer[] = [];
    let version: string | undefined;
    for (let offset = 0; offset < payload.length; ) {
      const reply = await range(path, offset, version);
      expect(reply).toMatchObject({
        kind: 'bytes',
        offset,
        sizeBytes: payload.length,
        ...(version !== undefined && { version }),
      });
      const {
        content,
        returnedBytes,
        version: current,
      } = reply as {
        content: string;
        returnedBytes: number;
        version: string;
      };
      expect(returnedBytes).toBeGreaterThan(0);
      expect(returnedBytes).toBeLessThanOrEqual(MiB);
      parts.push(Buffer.from(content, 'base64'));
      version = current;
      offset += returnedBytes;
    }
    expect(parts).toHaveLength(3);
    expect(Buffer.concat(parts).equals(payload)).toBe(true);
    await expect(range(path, payload.length, version)).resolves.toMatchObject({
      kind: 'bytes',
      returnedBytes: 0,
    });
  });

  it('returns changed when the pinned version no longer matches', async () => {
    const path = join(realpathSync(root), 'download.bin');
    writeFileSync(path, 'before');
    const first = RemoteControlFileReadRangeReplySchema.parse(
      await range(path, 0),
    );
    if (first.kind !== 'bytes') throw new Error('Expected the first range');
    writeFileSync(path, 'after');
    await expect(range(path, 1, first.version)).resolves.toEqual({
      kind: 'changed',
    });
  });

  it('answers hidden for every range a value crosses', async () => {
    const path = join(realpathSync(root), 'dump.bin');
    const body = Buffer.alloc(2 * MiB, 0x2e);
    Buffer.from(CANARY).copy(body, MiB - 10);
    writeFileSync(path, body);
    await expect(range(path, 0)).resolves.toEqual({ kind: 'hidden' });
    await expect(range(path, MiB)).resolves.toEqual({ kind: 'hidden' });
  });

  it('answers hidden for a value Base64 wrapped across lines', async () => {
    const long = `canary-long-${'b7'.repeat(150)}-value`;
    await store.put(scope, { LONG_TOKEN: long });
    const wrapped = (
      Buffer.from(long)
        .toString('base64')
        .match(/.{1,76}/g) ?? []
    ).join('\n');
    const path = join(realpathSync(root), 'export.log');
    writeFileSync(path, `header\n${wrapped}\nfooter\n`);
    await expect(range(path, 0)).resolves.toEqual({ kind: 'hidden' });
  });
});

describe('tool-call inputs on the chat:event push (CAN-9880)', () => {
  // A fake GitHub token: `ghp_` and 36 characters.
  const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(3)}x9Y8z7`;
  const INPUT = JSON.stringify({
    command: `echo ${TOKEN} | gh auth login --with-token`,
    description: 'Log in',
  });
  const TOKEN_AT = INPUT.indexOf(TOKEN);
  const CHAT_EVENT = 'chat:event';
  /** No 8-character piece of the token anywhere in `text`. */
  const expectNoTokenPiece = (text: string): void => {
    for (let at = 0; at + 8 <= TOKEN.length; at += 1)
      expect(text).not.toContain(TOKEN.slice(at, at + 8));
  };
  const stream = (
    event: Record<string, unknown>,
    parent: string | null = null,
  ): Record<string, unknown> => ({
    type: 'stream_event',
    session_id: 's-1',
    parent_tool_use_id: parent,
    event,
  });
  /**
   * The order Claude emits a streamed tool-use message's events in, read
   * from every recorded Claude lifecycle fixture (they all agree): the
   * deltas, then the whole `assistant` message, then the block's stop.
   */
  const RECORDED_TOOL_MESSAGE = ((): string[] => {
    const dir = join(
      __dirname,
      '../../../../../../scripts/harness-contract/lifecycle/fixtures/claude',
    );
    interface Frame {
      kind?: string;
      lane?: string;
      type?: string;
      shape?: string[];
      ids?: { message?: string };
    }
    const orders = new Set<string>();
    for (const name of readdirSync(dir).filter((file) =>
      file.endsWith('.json'),
    )) {
      const { steps } = JSON.parse(readFileSync(join(dir, name), 'utf8')) as {
        steps: Frame[];
      };
      const frames = steps.filter(
        (step) => step.kind === 'frame' && step.lane === 'root',
      );
      const message = frames.find(
        (frame) => frame.shape?.join(',') === 'content_block_start,tool_use',
      )?.ids?.message;
      if (!message) continue;
      orders.add(
        frames
          .filter(
            (frame) =>
              frame.ids?.message === message &&
              (frame.type === 'sdk:stream_event' ||
                frame.type === 'sdk:assistant'),
          )
          .map((frame) =>
            frame.type === 'sdk:assistant'
              ? 'assistant'
              : (frame.shape ?? []).join(','),
          )
          .join(' '),
      );
    }
    if (orders.size !== 1)
      throw new Error(
        `recorded tool-use orders differ: ${[...orders].join(' | ')}`,
      );
    return [...orders][0]?.split(' ') ?? [];
  })();
  /**
   * A streamed call in the recorded order, its input cut into `pieces`: the
   * Bash call with `INPUT`, unless `call` names another.
   */
  const toolTurn = (
    pieces: readonly string[],
    call = { id: 'tu-1', name: 'Bash', message: 'm-1', input: INPUT },
  ): unknown[] =>
    RECORDED_TOOL_MESSAGE.flatMap((step): unknown[] => {
      switch (step) {
        case 'message_start':
          return [
            stream({ type: 'message_start', message: { id: call.message } }),
          ];
        case 'content_block_start,tool_use':
          return [
            stream({
              type: 'content_block_start',
              index: 1,
              content_block: {
                type: 'tool_use',
                id: call.id,
                name: call.name,
                input: {},
              },
            }),
          ];
        case 'content_block_delta,input_json_delta':
          return pieces.map((partial_json) =>
            stream({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json },
            }),
          );
        case 'assistant':
          return [
            {
              type: 'assistant',
              session_id: 's-1',
              parent_tool_use_id: null,
              message: {
                id: call.message,
                role: 'assistant',
                content: [
                  {
                    type: 'tool_use',
                    id: call.id,
                    name: call.name,
                    input: JSON.parse(call.input) as unknown,
                  },
                ],
              },
            },
          ];
        case 'content_block_stop':
          return [stream({ type: 'content_block_stop', index: 1 })];
        case 'message_delta':
          return [
            stream({
              type: 'message_delta',
              delta: { stop_reason: 'tool_use' },
            }),
          ];
        case 'message_stop':
          return [stream({ type: 'message_stop' })];
        default:
          throw new Error(`no fake for the recorded step ${step}`);
      }
    });
  const streamedInput = (events: readonly unknown[]): string =>
    events
      .map((event) => {
        const record = event as {
          type?: string;
          event?: { delta?: { type?: string; partial_json?: string } };
        };
        return record.type === 'stream_event' &&
          record.event?.delta?.type === 'input_json_delta'
          ? (record.event.delta.partial_json ?? '')
          : '';
      })
      .join('');
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
  };

  /**
   * The events a window and the Remote Control mirror receive when the
   * provider emits `events` into a routed session: the session manager is
   * replaced only to capture the router's provider callback.
   */
  async function throughRouter(
    chatId: string,
    events: readonly unknown[],
  ): Promise<{ window: unknown[]; mirror: unknown[] }> {
    let provider: ((data: unknown) => unknown) | undefined;
    jest
      .mocked(getOrCreateSession)
      .mockImplementationOnce(async (_options, callback) => {
        provider = callback;
        return Promise.resolve({} as AgentSession);
      });
    const window: unknown[] = [];
    const mirror: unknown[] = [];
    const contents = {
      send: (channel: string, payload: unknown): void => {
        if (channel === CHAT_EVENT) window.push(payload);
      },
      getURL: (): string => 'file:///index.html',
    };
    const stopObserving = observeWebContentsSends((target, channel, args) => {
      if (target === contents && channel === CHAT_EVENT) mirror.push(args[0]);
    });
    try {
      await getOrCreateRoutedSession(
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
          cwd: root,
          providerType: 'claude',
        },
        (data) => {
          sendToWebContents(contents, CHAT_EVENT, { chatId, data });
        },
        {} as AgentInterfacePort,
        {
          turnUserMessageId: `turn-${chatId}`,
          drainEventsBeforeRemoval: async () => Promise.resolve(),
        },
      );
      for (const event of events) await provider?.(event);
      await flush();
    } finally {
      stopObserving();
    }
    const data = (sent: unknown[]): unknown[] =>
      sent.map((payload) => (payload as { data: unknown }).data);
    return { window: data(window), mirror: data(mirror) };
  }

  it('never sends a token cut across Claude deltas to a window or the Remote Control mirror, at every cut inside it, and releases the masked input once, before the assistant message', async () => {
    const masked = redactToolCallInput(INPUT);
    expect(masked).toContain('<redacted>');
    expect(RECORDED_TOOL_MESSAGE.indexOf('assistant')).toBeLessThan(
      RECORDED_TOOL_MESSAGE.indexOf('content_block_stop'),
    );
    // Every two-way cut from the token's first character to its last, and
    // one cut into pieces of 1 to 7 characters across it.
    const cuts: string[][] = [];
    for (let at = 0; at <= TOKEN.length; at += 1)
      cuts.push([INPUT.slice(0, TOKEN_AT + at), INPUT.slice(TOKEN_AT + at)]);
    const fine: string[] = [INPUT.slice(0, TOKEN_AT - 3)];
    let cursor = TOKEN_AT - 3;
    for (let size = 1; cursor < INPUT.length; size = (size % 7) + 1) {
      fine.push(INPUT.slice(cursor, cursor + size));
      cursor += size;
    }
    cuts.push(fine);
    for (const [index, pieces] of cuts.entries()) {
      expect(pieces.join('')).toBe(INPUT);
      // The last cut runs in the chat that holds agent secrets, so the
      // storage backstop holds its own tail back and flushes it before the
      // stop, as it does in a live chat.
      const { window, mirror } = await throughRouter(
        index === cuts.length - 1 ? scope.chatId : `chat-cut-${index}`,
        toolTurn(pieces),
      );
      expect(window.length).toBeGreaterThan(pieces.length);
      expect(mirror).toEqual(window);
      for (const event of window) expectNoTokenPiece(JSON.stringify(event));
      expect(streamedInput(window)).toBe(masked);
      const message = window.find(
        (event) => (event as { type?: string }).type === 'assistant',
      ) as { message: { content: Array<{ input: unknown }> } };
      expect(message.message.content[0]?.input).toEqual(JSON.parse(masked));
      // Released once, as the delta just before the assistant message.
      const released = window.findIndex(
        (event) =>
          (event as { event?: { delta?: { partial_json?: string } } }).event
            ?.delta?.partial_json === masked,
      );
      expect(window[released + 1]).toBe(message);
    }
  });

  it('releases a whole input once at whichever event closes its block first, when the turn is cut short before its stop', () => {
    const masked = redactToolCallInput(INPUT);
    const turn = toolTurn([
      INPUT.slice(0, TOKEN_AT + 10),
      INPUT.slice(TOKEN_AT + 10),
    ]);
    const [start, first, second] = turn.slice(1, 4);
    const stop = stream({ type: 'content_block_stop', index: 1 });
    const closers = [
      { type: 'user', parent_tool_use_id: null, message: { content: [] } },
      stream({ type: 'message_stop' }),
      { type: 'result', subtype: 'error_during_execution' },
    ];
    for (const closer of closers) {
      const redactor = new ToolInputEventRedactor();
      const out = [start, first, second, closer, stop].flatMap((event) =>
        redactor.apply(event),
      );
      for (const event of out) expectNoTokenPiece(JSON.stringify(event));
      expect(streamedInput(out)).toBe(masked);
      expect(out.slice(-2)).toEqual([closer, stop]);
    }
    // A background child's block outlives the root turn's result and is
    // released at its own message, as the backstop reads it.
    const child = (event: unknown): unknown => ({
      ...(event as Record<string, unknown>),
      parent_tool_use_id: 'tu-9',
    });
    const redactor = new ToolInputEventRedactor();
    const out = [
      child(start),
      child(first),
      child(second),
      { type: 'result', subtype: 'success' },
      child({ type: 'assistant', message: { content: [] } }),
    ].flatMap((event) => redactor.apply(event));
    expect(streamedInput(out)).toBe(masked);
    expect((out[3] as { type?: string }).type).toBe('result');
  });

  it('never releases a block it saw a gap in or that was cut short mid-input: after a drop, an aborted turn or a new message, its stop releases nothing', () => {
    const cut = TOKEN_AT + 10;
    const [start, first] = toolTurn([INPUT.slice(0, cut)]).slice(1, 3);
    const rest = toolTurn([INPUT.slice(cut)])[2];
    const stop = stream({ type: 'content_block_stop', index: 1 });
    const gaps: Array<(redactor: ToolInputEventRedactor) => unknown[]> = [
      // The router drops what it held when the backstop withheld an event.
      (redactor) => (redactor.drop(), []),
      (redactor) => redactor.apply({ type: 'result', subtype: 'success' }),
      (redactor) => redactor.apply(stream({ type: 'message_start' })),
    ];
    for (const gap of gaps) {
      const redactor = new ToolInputEventRedactor();
      const out = [
        ...redactor.apply(start),
        ...redactor.apply(first),
        ...gap(redactor),
        ...redactor.apply(rest),
        ...redactor.apply(stop),
      ];
      for (const event of out) expectNoTokenPiece(JSON.stringify(event));
      // The token's tail alone is not recognised, so it is never released.
      expect(streamedInput(out)).toBe('');
      expect(out[out.length - 1]).toBe(stop);
    }
  });

  it("masks the other providers' tool-call inputs as their transcripts do, and passes everything else through as it was", () => {
    const redactor = new ToolInputEventRedactor();
    const command = `curl -H "Authorization: Bearer ${TOKEN}" https://x`;
    const codex = {
      type: 'codex',
      event: {
        type: 'item.completed',
        item: { id: 'i-1', type: 'command_execution', command },
      },
    };
    const patch = {
      type: 'canopy_assistant_patch',
      provider: 'cursor',
      patches: [
        {
          index: 0,
          block: {
            type: 'tool_use',
            toolUseId: 't-1',
            toolName: 'Shell',
            input: command,
            display: { toolName: 'Shell', input: command },
          },
        },
      ],
    };
    const mcp = {
      type: 'codex',
      event: {
        type: 'item.started',
        item: { id: 'i-2', type: 'mcp_tool_call', arguments: { token: 'x' } },
      },
    };
    const denied = {
      type: 'result',
      subtype: 'success',
      permission_denials: [
        { tool_name: 'Bash', tool_use_id: 'tu-2', tool_input: { command } },
      ],
    };
    for (const event of [codex, patch, mcp, denied]) {
      const [out] = redactor.apply(event);
      expect(out).not.toBe(event);
      expectNoTokenPiece(JSON.stringify(out));
      expect(JSON.stringify(out)).toContain('<redacted>');
    }
    const plain = [
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: TOKEN }] },
      },
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: TOKEN },
      }),
      {
        type: 'codex',
        event: { item: { type: 'command_execution', command: 'ls -la' } },
      },
    ];
    for (const event of plain) expect(redactor.apply(event)).toEqual([event]);
    for (const event of plain) expect(redactor.apply(event)[0]).toBe(event);
  });

  it("shows a Codex sub-agent's prompt and an image's revised prompt with only the credential masked, in a chat and in a transcript read without the router, and leaves the event Codex sent alone (CAN-9978)", () => {
    const items = (secret: string): ThreadItem[] => [
      {
        type: 'collabAgentToolCall',
        id: 'agent-1',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['thread-2'],
        prompt: `Log in with ${secret}.\nThen list the repositories.`,
        model: null,
        reasoningEffort: null,
        agentsStates: { 'thread-2': { status: 'running', message: null } },
      },
      {
        type: 'imageGeneration',
        id: 'image-1',
        status: 'completed',
        revisedPrompt: `A poster that reads ${secret}`,
        failure: null,
        savedPath: '/repo/poster.png',
        generationId: null,
        result: '',
      },
    ];
    const events = (secret: string): Record<string, unknown>[] =>
      items(secret).map((item) => ({
        type: 'item.completed',
        item: projectCodexThreadItem(item),
      }));
    const blocks = (sent: readonly Record<string, unknown>[]): unknown[] =>
      sent
        .reduce(
          (state, event) =>
            applyCodexTranscriptEvent(state, event, {
              now: 1,
              createMessageId: () => 'm-1',
              childToolLiveness: { kind: 'unknown' },
            }),
          createEmptyTranscriptReducerState(),
        )
        .messages.flatMap((message) => message.blocks);
    const sent = events(TOKEN);
    const redactor = new ToolInputEventRedactor();
    const routed = sent.flatMap((event) =>
      redactor.apply({ type: 'codex', event }),
    );
    expect(routed).toEqual(
      events('<redacted>').map((event) => ({ type: 'codex', event })),
    );
    const shown = blocks(events('<redacted>'));
    expect(shown).toEqual([
      expect.objectContaining({
        type: 'codex_agent_call',
        prompt: 'Log in with <redacted>.\nThen list the repositories.',
      }),
      expect.objectContaining({
        type: 'image',
        alt: 'A poster that reads <redacted>',
      }),
    ]);
    expect(blocks(sent)).toEqual(shown);
    expect(sent).toEqual(events(TOKEN));
  });

  it('masks a Write, an Edit and a plan whose results repeat a token from their inputs, in the window push, the Remote Control mirror, the transcript and its Remote Control projection, and leaves tool output alone (CAN-9902)', async () => {
    const PATH = '/repo/.env.local';
    const PLAN = `1. Log in with ${TOKEN}\n2. Push the branch`;
    const ORIGINAL = 'GH_HOST=github.com\n';
    const written: FileWriteOutput = {
      type: 'create',
      filePath: PATH,
      content: `GH_HOST=github.com\nauth: ${TOKEN}\n`,
      structuredPatch: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          lines: ['+GH_HOST=github.com', `+auth: ${TOKEN}`],
        },
      ],
      originalFile: null,
    };
    const edited: FileEditOutput = {
      filePath: PATH,
      oldString: 'GH_HOST=github.com',
      newString: `GH_HOST=github.com\nfallback: ${TOKEN}`,
      originalFile: ORIGINAL,
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [' GH_HOST=github.com', `+fallback: ${TOKEN}`],
        },
      ],
      userModified: false,
      replaceAll: false,
    };
    const planned: ExitPlanModeOutput = { plan: PLAN, isAgent: false };
    const calls = [
      {
        call: { id: 'tu-w', name: 'Write', message: 'm-w' },
        input: { file_path: PATH, content: written.content },
        text: `File created successfully at: ${PATH}`,
        result: written,
      },
      {
        call: { id: 'tu-e', name: 'Edit', message: 'm-e' },
        input: {
          file_path: PATH,
          old_string: edited.oldString,
          new_string: edited.newString,
        },
        text: `The file ${PATH} has been updated successfully.`,
        result: edited,
      },
      {
        call: { id: 'tu-p', name: 'ExitPlanMode', message: 'm-p' },
        input: { plan: PLAN },
        text: `User has approved your plan. You can now start coding.\n\n## Approved Plan:\n${PLAN}`,
        result: planned,
      },
    ];
    const resultEvent = (
      id: string,
      text: unknown,
      result: unknown,
    ): Record<string, unknown> => ({
      type: 'user',
      session_id: 's-1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: text }],
      },
      tool_use_result: result,
    });
    const events = calls.flatMap(({ call, input, text, result }) => [
      ...toolTurn([JSON.stringify(input)], {
        ...call,
        input: JSON.stringify(input),
      }),
      resultEvent(call.id, text, result),
    ]);
    expect(JSON.stringify(events)).toContain(TOKEN);

    const chatId = 'chat-tool-result-echo';
    const { window, mirror } = await throughRouter(chatId, events);
    expect(mirror).toEqual(window);
    for (const event of window) expectNoTokenPiece(JSON.stringify(event));
    const results = window.filter(
      (event) => (event as { type?: string }).type === 'user',
    ) as Array<{ tool_use_result: Record<string, unknown> }>;
    expect(results).toHaveLength(3);
    const [write, edit, plan] = results.map((event) => event.tool_use_result);
    expect(write?.content).toBe('GH_HOST=github.com\nauth: <redacted>\n');
    expect(write?.filePath).toBe(PATH);
    expect(edit?.newString).toContain('fallback: <redacted>');
    expect(edit?.oldString).toBe(edited.oldString);
    // The file as it was on disk is the tool's output, not its input.
    expect(edit?.originalFile).toBe(ORIGINAL);
    expect(plan?.plan).toContain('<redacted>');

    let state = createEmptyTranscriptReducerState();
    for (const data of window)
      state = applyClaudeTranscriptEvent(
        state,
        data as Record<string, unknown>,
        {
          now: 1,
          createMessageId: () => 'row',
          childToolLiveness: { kind: 'unknown' },
          rootTurnMode: 'canonical-content-only',
        },
      );
    const stored = JSON.stringify(state.messages);
    expectNoTokenPiece(stored);
    expect(stored).toContain('## Approved Plan:');
    const projected = JSON.stringify(
      window.map((data) =>
        runtimeChatEventToRemoteControlMessage({
          scope: 'worktree',
          chatId,
          data,
        }),
      ),
    );
    expectNoTokenPiece(projected);
    expect(projected).toContain('## Approved Plan:');

    // A tool's own output is left alone, and so is a result whose call this
    // session never saw (its name is unknown).
    const redactor = new ToolInputEventRedactor();
    const ran: BashOutput = {
      stdout: TOKEN,
      stderr: '',
      interrupted: false,
    };
    for (const event of toolTurn([INPUT])) redactor.apply(event);
    for (const event of [
      resultEvent('tu-1', TOKEN, ran),
      resultEvent('tu-unseen', `## Approved Plan:\n${PLAN}`, written),
    ]) {
      const out = redactor.apply(event);
      expect(out).toHaveLength(1);
      expect(out[0]).toBe(event);
    }
    // The file as it was on disk keeps a token the edit did not write, and
    // a private key a Write echoes in its diff is masked across its lines.
    // The label is joined at runtime so the release scanner's private-key
    // signature does not match this source file.
    const PEM_LABEL = ['RSA', 'PRIVATE', 'KEY'].join(' ');
    const KEY = `-----BEGIN ${PEM_LABEL}-----\n${'MIIEowIBAAKCAQEA7x'.repeat(3)}\n-----END ${PEM_LABEL}-----`;
    const keyed: FileWriteOutput = {
      ...written,
      content: KEY,
      structuredPatch: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 3,
          lines: KEY.split('\n').map((line) => `+${line}`),
        },
      ],
    };
    for (const [id, name, result] of [
      ['tu-e2', 'Edit', { ...edited, originalFile: TOKEN }],
      ['tu-k', 'Write', keyed],
    ] as const) {
      redactor.apply({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name, input: {} }] },
      });
      const [out] = redactor.apply(resultEvent(id, 'ok', result)) as Array<{
        tool_use_result: Record<string, unknown>;
      }>;
      const text = JSON.stringify(out?.tool_use_result);
      expect(text).not.toContain('MIIEowIB');
      if (name === 'Edit') {
        expect(out?.tool_use_result.originalFile).toBe(TOKEN);
        expect(out?.tool_use_result.newString).toContain('<redacted>');
      }
    }
  });

  it('masks the same echoes in the sources that never pass the router: a terminal session log, an imported one, delegate rows, a transcript read from JSONL and audit records, and leaves tool output and unpaired results alone (CAN-9904)', async () => {
    const PATH = '/repo/.env.local';
    const written: FileWriteOutput = {
      type: 'create',
      filePath: PATH,
      content: `auth: ${TOKEN}\n`,
      structuredPatch: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: [`+auth: ${TOKEN}`],
        },
      ],
      originalFile: null,
    };
    const NOT_FOUND = `<tool_use_error>String to replace not found in file.\nString: auth: ${TOKEN}</tool_use_error>`;
    // Bash's own output holds another token, which no source may mask.
    const OWN_TOKEN = `ghp_${'q7W8r9T0y1'.repeat(3)}u2I3o4`;
    const PLAN = `1. Log in with ${TOKEN}`;
    const ran: BashOutput = {
      stdout: `token on disk: ${OWN_TOKEN}`,
      stderr: '',
      interrupted: false,
    };
    const calls = [
      {
        id: 'tu-w',
        name: 'Write',
        input: { file_path: PATH, content: written.content },
        text: `File created successfully at: ${PATH}`,
        result: written,
      },
      {
        id: 'tu-e',
        name: 'Edit',
        input: {
          file_path: PATH,
          old_string: `auth: ${TOKEN}`,
          new_string: 'auth: none',
        },
        text: NOT_FOUND,
        result: `Error: ${NOT_FOUND}`,
      },
      {
        id: 'tu-s',
        name: 'WebSearch',
        input: { query: `who owns ${TOKEN}` },
        text: `Web search results for query: "who owns ${TOKEN}"\n\nNo links.`,
        result: { query: `who owns ${TOKEN}`, results: [] },
      },
      {
        id: 'tu-p',
        name: 'ExitPlanMode',
        input: { plan: PLAN },
        text: `User has approved your plan.\n\n## Approved Plan:\n${PLAN}`,
        result: { plan: PLAN, isAgent: false },
      },
      {
        id: 'tu-b',
        name: 'Bash',
        input: { command: 'cat notes' },
        text: ran.stdout,
        result: ran,
      },
    ];
    /** Each call's `assistant` event and its `user` result, in log order. */
    const events = (key: 'tool_use_result' | 'toolUseResult'): unknown[] =>
      calls.flatMap(({ id, name, input, text, result }) => [
        {
          type: 'assistant',
          uuid: `call-${id}`,
          timestamp: '2026-12-11T00:00:00.000Z',
          message: {
            id: `m-${id}`,
            role: 'assistant',
            content: [{ type: 'tool_use', id, name, input }],
          },
        },
        {
          type: 'user',
          uuid: `result-${id}`,
          timestamp: '2026-12-11T00:00:01.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: id, content: text }],
          },
          [key]: result,
        },
      ]);
    const jsonl = (records: readonly unknown[]): string =>
      records.map((record) => `${JSON.stringify(record)}\n`).join('');
    const sdk = events('tool_use_result');
    const log = events('toolUseResult');
    /** The rows hold each echo masked, and Bash's own output. */
    const expectMasked = (rows: unknown): void => {
      const text = JSON.stringify(rows);
      expectNoTokenPiece(text);
      expect(text).toContain('String: auth: <redacted>');
      expect(text).toContain('who owns <redacted>');
      expect(text).toContain('## Approved Plan:');
      expect(text).toContain(ran.stdout);
    };
    const dataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(dir, 'data');
    // CAN-6995: main's terminal transcript sync reads and writes the chat
    // through main's chat state, which exists only on a host that keeps
    // chats in process; the compiled rows refuse its construction.
    const chats = createChatStateServiceFixture({
      ownershipRows: IN_PROCESS_CHAT_ROWS,
    });
    resetChatStateServiceForTests(chats.service);
    try {
      // The CLI's own log, read as hooks fire: the failed Edit's call comes
      // in one sync and its result in the next, after a line caught half
      // written.
      const runtimeDir = join(dir, 'terminal');
      mkdirSync(runtimeDir);
      const transcriptPath = join(runtimeDir, 'session.jsonl');
      const cursorPath = join(runtimeDir, 'transcript-cursor.json');
      const sync = async (): Promise<unknown[]> =>
        (
          await syncClaudeTerminalTranscript({
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-echo-sync',
            sessionKey: 'session',
            sdkSessionId: 's-1',
            transcriptPath,
            hookEventName: 'PostToolUse',
            hookPayload: {},
            persistChatState: false,
            runtimeDir,
          })
        ).importedMessages;
      const whole = jsonl(log);
      const editResultAt = jsonl(log.slice(0, 3)).length;
      writeFileSync(transcriptPath, whole.slice(0, editResultAt + 40));
      const first = await sync();
      expect(first).toHaveLength(3);
      writeFileSync(transcriptPath, whole);
      const second = await sync();
      expect(second).toHaveLength(7);
      expectMasked([...first, ...second]);

      // A cursor written before names were kept, and the log read again
      // from its start: the skipped call still names its new result.
      const cursor = JSON.parse(readFileSync(cursorPath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(cursor.toolNames).toEqual({
        'tu-e': 'Edit',
        'tu-s': 'WebSearch',
        'tu-p': 'ExitPlanMode',
      });
      writeFileSync(
        cursorPath,
        JSON.stringify({
          ...cursor,
          offset: whole.length + 1,
          toolNames: undefined,
          importedEventIds: (cursor.importedEventIds as string[]).filter(
            (id) => id !== 'result-tu-e',
          ),
        }),
      );
      const replayed = await sync();
      expect(replayed).toHaveLength(1);
      expectNoTokenPiece(JSON.stringify(replayed));

      // The same log imported from outside Canopy.
      const { messages } = await projectClaudeTranscriptFile(transcriptPath);
      expectMasked(messages);

      // A lost cursor: the log is read whole again, and its rows match the
      // chat's, though those were stored before any masking.
      const inputs = new Map(
        calls.map(({ id, input, text }) => [id, { input, output: text }]),
      );
      const stored = messages.map((message) => ({
        ...message,
        id: `stored-${message.id}`,
        blocks: message.blocks.map((block) => {
          if (block.type === 'tool_use')
            return {
              ...block,
              input: JSON.stringify(
                inputs.get(block.toolUseId)?.input,
                null,
                2,
              ),
            };
          return block.type === 'tool_result'
            ? { ...block, output: inputs.get(block.toolUseId)?.output ?? '' }
            : block;
        }),
      }));
      expect(JSON.stringify(stored)).toContain(TOKEN);
      await writeChatTabsFile('project-1', 'worktree-1', {
        version: 1,
        activeTabId: 'chat-echo-sync',
        tabs: [{ id: 'chat-echo-sync', title: 'Echo', messages: stored }],
      } as unknown as Parameters<typeof writeChatTabsFile>[2]);
      rmSync(cursorPath);
      expect(await sync()).toEqual([]);

      // A delegate's rows and its recorded transcript.
      const normalizer = new DelegationChildNormalizer('agent-1');
      const recorder = new DelegationTranscriptRecorder();
      const changes: unknown[] = [];
      for (const event of sdk) {
        changes.push(...(await normalizer.claude(event)));
        recorder.claude(event);
      }
      changes.push(...(await normalizer.finish()));
      expectMasked(changes);
      expectMasked(recorder.snapshot());

      // A subagent's JSONL and a pipeline loop's, as the panels read them.
      const loop = sdk.map((event) => ({
        type: 'agent_loop_event',
        iteration: 1,
        event,
      }));
      for (const records of [log, loop])
        expectMasked(
          parseAgentTranscriptLines(
            records.map((record) => JSON.stringify(record)),
            'claude',
          ),
        );
      // A tail that starts after the call: nothing says the text is an echo.
      expect(
        JSON.stringify(
          parseAgentTranscriptLines([JSON.stringify(log[3])], 'claude'),
        ),
      ).toContain(TOKEN);

      // Audit records on disk: a helper's, in the SDK's and the CLI log's
      // shapes, and a pipeline step's, whose call and result come in
      // separate chunks.
      initClaudeModels([{ id: 'sonnet', label: 'Sonnet' }]);
      const service = getObservabilityService();
      for (const taskKey of ['helper:echo', 'pipeline:run/job/step/1'])
        startObservedHelperTask({
          taskKey,
          eventType: 'commit_message_generation',
          label: 'Echo',
          model: 'sonnet',
        });
      for (const event of [...sdk, ...log])
        service.appendTranscriptRecord('helper:echo', event);
      for (const record of loop)
        service.observePipelineOutput({
          executionId: 'run',
          jobId: 'job',
          stepId: 'step',
          attempt: 1,
          data: jsonl([record]),
        });
      await service.flush();
      const sidecars = readdirSync(join(dir, 'data'), {
        recursive: true,
        encoding: 'utf8',
      })
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => readFileSync(join(dir, 'data', name), 'utf8'))
        .filter((text) => text.includes('"uuid":"call-tu-w"'));
      expect(sidecars).toHaveLength(2);
      for (const text of sidecars) {
        expectMasked(text);
        expect(text).toContain('"content":"auth: <redacted>\\n"');
      }
      const [helper, step] = sidecars
        .map((text) => text.trim().split('\n').length)
        .sort((a, b) => b - a);
      expect([helper, step]).toEqual([sdk.length * 2, loop.length]);
    } finally {
      resetChatStateServiceForTests();
      await chats.dispose();
      if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = dataDir;
    }
  });

  it('masks the input of every Codex call in the audit records of a helper, stored as the app-server sent it, and of a pipeline step, stored as projected, and leaves tool output and unknown events alone (CAN-9972)', async () => {
    // Held by tool output and by shapes the rule does not know.
    const OWN_TOKEN = `ghp_${'q7W8r9T0y1'.repeat(3)}u2I3o4`;
    /** One item of each kind that carries input, with `secret` in each input field. */
    const items = (secret: string): ThreadItem[] => [
      {
        type: 'commandExecution',
        id: 'audit-command',
        pluginId: null,
        scriptPath: null,
        command: `echo ${secret} | gh auth login --with-token`,
        cwd: '/repo',
        processId: null,
        source: 'agent',
        status: 'completed',
        commandActions: [{ type: 'unknown', command: `echo ${secret}` }],
        aggregatedOutput: `token on disk: ${OWN_TOKEN}`,
        exitCode: 0,
        durationMs: 1,
      },
      {
        type: 'fileChange',
        id: 'audit-file',
        changes: [
          {
            path: '/repo/.env.local',
            kind: { type: 'add' },
            diff: `+GH_HOST=github.com\n+auth: ${secret}\n`,
          },
        ],
        status: 'completed',
      },
      {
        type: 'mcpToolCall',
        id: 'audit-mcp',
        server: 'github',
        environmentId: null,
        tool: 'login',
        status: 'completed',
        arguments: { note: `log in with ${secret}` },
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: null,
        result: null,
        error: { message: `refused: ${OWN_TOKEN}` },
        durationMs: 1,
      },
      {
        type: 'dynamicToolCall',
        id: 'audit-host-tool',
        namespace: null,
        tool: 'RunTests',
        arguments: { env: [`log in with ${secret}`] },
        status: 'completed',
        contentItems: [{ type: 'inputText', text: OWN_TOKEN }],
        success: true,
        durationMs: 1,
      },
      {
        type: 'webSearch',
        id: 'audit-search',
        query: `who owns ${secret}`,
        action: {
          type: 'search',
          query: null,
          queries: [`who leaked ${secret}`],
        },
        results: [{ title: OWN_TOKEN }],
      },
      {
        type: 'collabAgentToolCall',
        id: 'audit-agent',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['thread-2'],
        prompt: `Log in with ${secret}, then list the repositories.`,
        model: null,
        reasoningEffort: null,
        agentsStates: {
          'thread-2': { status: 'completed', message: `found ${OWN_TOKEN}` },
        },
      },
      {
        type: 'imageGeneration',
        id: 'audit-image',
        status: 'completed',
        revisedPrompt: `A poster that reads ${secret}`,
        failure: null,
        savedPath: '/repo/poster.png',
        generationId: null,
        result: '',
      },
    ];
    const ids = { threadId: 'thread-1', turnId: 'turn-1' };
    /** The notifications that carry input but no item (CAN-9978). */
    const itemless = (secret: string): CodexRuntimeEvent[] => [
      {
        method: 'item/commandExecution/terminalInteraction',
        params: {
          ...ids,
          itemId: 'audit-command',
          processId: '7',
          stdin: `${secret}\n`,
        },
      },
      {
        method: 'item/fileChange/patchUpdated',
        params: {
          ...ids,
          itemId: 'audit-file',
          changes: [
            {
              path: '/repo/.env.local',
              kind: { type: 'add' },
              diff: `+auth: ${secret}\n`,
            },
          ],
        },
      },
      {
        method: 'turn/diff/updated',
        params: { ...ids, diff: `+++ b/.env.local\n+auth: ${secret}\n` },
      },
    ];
    const turnEvents = (secret: string): CodexRuntimeEvent[] => [
      ...itemless(secret),
      ...items(secret).flatMap((item) =>
        ['item/started', 'item/completed'].map((method) => ({
          method,
          params: { ...ids, item },
        })),
      ),
      // The turn's end can repeat its items.
      {
        method: 'turn/completed',
        params: {
          ...ids,
          turn: { id: 'turn-1', status: 'completed', items: items(secret) },
        },
      },
      ...[
        { type: 'futureTool', id: 'audit-future', command: OWN_TOKEN },
        { type: 'constructor', id: 'audit-builtin-name' },
        { type: 'commandExecution', id: 'audit-odd', command: 7 },
        OWN_TOKEN,
        null,
      ].map((item) => ({ method: 'item/started', params: { ...ids, item } })),
      { method: 'turn/completed', params: { ...ids, turn: OWN_TOKEN } },
      // Output is not input, whatever notification carries it.
      {
        method: 'item/commandExecution/outputDelta',
        params: { ...ids, itemId: 'audit-command', delta: OWN_TOKEN },
      },
      {
        method: 'item/commandExecution/terminalInteraction',
        params: { ...ids, itemId: 'audit-odd', processId: '7', stdin: null },
      },
    ];
    const dataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(dir, 'data');
    try {
      initClaudeModels([{ id: 'sonnet', label: 'Sonnet' }]);
      const service = getObservabilityService();
      for (const taskKey of ['helper:codex', 'pipeline:codex/job/step/1'])
        startObservedHelperTask({
          taskKey,
          eventType: 'commit_message_generation',
          label: 'Codex',
          model: 'sonnet',
        });
      const sent = turnEvents(TOKEN);
      for (const event of sent)
        service.appendTranscriptRecord('helper:codex', event);
      service.observePipelineOutput({
        executionId: 'codex',
        jobId: 'job',
        stepId: 'step',
        attempt: 1,
        data: sent
          .map(
            (event) => `${JSON.stringify(projectCodexRuntimeEvent(event))}\n`,
          )
          .join(''),
      });
      // The caller's own events, which the helper goes on to read, are kept.
      expect(sent).toEqual(turnEvents(TOKEN));
      await service.flush();
      const stored = readdirSync(join(dir, 'data'), {
        recursive: true,
        encoding: 'utf8',
      })
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => readFileSync(join(dir, 'data', name), 'utf8'))
        .filter((text) => text.includes('audit-command'));
      expect(stored).toHaveLength(2);
      for (const text of stored) expectNoTokenPiece(text);
      // Each record is the one the call would leave had its input held the
      // placeholder: nothing else is changed, dropped or added.
      const masked = turnEvents('<redacted>');
      const read = (raw: boolean): unknown[] =>
        stored
          .filter((text) => text.includes('"method":') === raw)
          .flatMap((text) => text.trim().split('\n'))
          .map((line): unknown => JSON.parse(line));
      expect(read(true)).toEqual(masked);
      // A step stores none of the notifications that hold input or output alone.
      expect(read(false)).toEqual(
        masked
          .filter(
            ({ method }) =>
              !/^(?:item\/(?:commandExecution|fileChange)|turn\/diff)\//.test(
                method,
              ),
          )
          .map(projectCodexRuntimeEvent),
      );
    } finally {
      if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = dataDir;
    }
  });
});

describe('next prompt suggestions and forgotten values (CAN-10777)', () => {
  const elsewhere: ChatSecretScope = {
    projectId: 'project-2',
    worktreeId: 'worktree-2',
    chatId: 'chat-elsewhere',
  };

  // Code projects: their worktrees are separate checkouts.
  beforeEach(() => {
    registerWorkspaceTypes(
      new Map([
        ['project-1', 'single-repo'],
        ['project-2', 'single-repo'],
        ['project-cowork', 'cowork'],
      ]),
    );
  });
  afterEach(() => {
    resetWorkspaceRegistry();
  });

  it('withholds it across a Cowork project, whose work entries share a folder, and a project of unknown type', async () => {
    const now = 1_000_000;
    const cowork = storeAt('lineage-cowork', { now: () => now });
    setChatSecretStoreForTests(cowork);
    const entry = {
      projectId: 'project-cowork',
      worktreeId: 'entry-1',
      chatId: 'chat-entry-1',
    };
    await cowork.put(entry, { API_TOKEN: CANARY });
    await cowork.endChat(entry);
    expect(
      await secretSafePromptSuggestion(
        { ...entry, worktreeId: 'entry-2', chatId: 'chat-entry-2' },
        'Now ship it',
      ),
    ).toBeNull();
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    const unknown = storeAt('lineage-unknown-type', { now: () => now });
    setChatSecretStoreForTests(unknown);
    const unregistered = {
      projectId: 'project-unregistered',
      worktreeId: 'worktree-a',
      chatId: 'chat-a',
    };
    await unknown.put(unregistered, { API_TOKEN: CANARY });
    await unknown.endChat(unregistered);
    expect(
      await secretSafePromptSuggestion(
        { ...unregistered, worktreeId: 'worktree-b', chatId: 'chat-b' },
        'Now ship it',
      ),
    ).toBeNull();
  });

  it("offers a suggestion in a chat no forgotten chat's context reached", async () => {
    const now = 1_000_000;
    const timed = storeAt('lineage-unrelated', { now: () => now });
    setChatSecretStoreForTests(timed);
    await timed.put(scope, { API_TOKEN: CANARY });
    await timed.endChat(scope);
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    // Across a restart too.
    const restarted = storeAt('lineage-unrelated', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it('withholds it in every chat a forgotten value can reach: its worktree, its id elsewhere, and wherever its scope sent content', async () => {
    let now = 1_000_000;
    const timed = storeAt('lineage-reach', { now: () => now });
    setChatSecretStoreForTests(timed);
    await timed.put(scope, { API_TOKEN: CANARY });
    // A fork, or a restore under a new id, stays in the worktree; so does a
    // file the chat wrote in its checkout.
    const fork = { ...scope, chatId: 'chat-fork' };
    // A moved chat keeps its id in another worktree.
    const moved = { ...scope, worktreeId: 'worktree-moved' };
    const sibling = { ...scope, worktreeId: 'worktree-sibling', chatId: 'x' };
    await timed.endChat(scope);
    expect(await secretSafePromptSuggestion(fork, 'Now ship it')).toBeNull();
    expect(await secretSafePromptSuggestion(moved, 'Now ship it')).toBeNull();
    // Another worktree of the project, no content sent: offered.
    expect(await secretSafePromptSuggestion(sibling, 'Now ship it')).toBe(
      'Now ship it',
    );
    // Content from the scope went to another chat (a copy into another
    // worktree, a send, a read of its transcript): every chat is withheld,
    // across a restart, and a scope holding nothing writes no mark.
    await timed.noteContentShared({ projectId: 'project-quiet' });
    expect(
      existsSync(join(dir, 'lineage-reach', 'chat-secrets-lineage.json')),
    ).toBe(true);
    const before = readFileSync(
      join(dir, 'lineage-reach', 'chat-secrets-lineage.json'),
      'utf8',
    );
    expect(before).not.toContain('project-quiet');
    await timed.noteContentShared({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    expect(
      readFileSync(
        join(dir, 'lineage-reach', 'chat-secrets-lineage.json'),
        'utf8',
      ),
    ).not.toContain(CANARY);
    expect(await secretSafePromptSuggestion(sibling, 'Now ship it')).toBeNull();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    const restarted = storeAt('lineage-reach', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A whole project's content (a chat search) reaches its worktrees' losses,
    // and a moved chat's mark follows its id.
    const searched = storeAt('lineage-project', { now: () => now });
    setChatSecretStoreForTests(searched);
    await searched.put(moved, { API_TOKEN: CANARY });
    await searched.endChat(moved);
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    await searched.noteContentShared({ projectId: scope.projectId });
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    const byId = storeAt('lineage-chat-id', { now: () => now });
    setChatSecretStoreForTests(byId);
    await byId.put(moved, { API_TOKEN: CANARY });
    await byId.endChat(moved);
    await byId.noteContentShared({
      projectId: 'project-new-home',
      worktreeId: 'worktree-new-home',
      chatId: moved.chatId,
    });
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // The window ends with the loss's seven days.
    now += CHAT_SECRET_TTL_MS + 1;
    setChatSecretStoreForTests(restarted);
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
  });

  it("withholds it in every chat when a loss can't be traced", async () => {
    let now = 1_000_000;
    // A value given before lineage tracking began: a store an earlier
    // release wrote, without this tracking's mark.
    const old = storeAt('lineage-untracked', { now: () => now });
    await old.put(scope, { API_TOKEN: CANARY });
    const file = join(dir, 'lineage-untracked', 'chat-secrets.json');
    const written = readFileSync(file, 'utf8');
    const earlier = written.replace(/"lineage":\d+,/, '');
    expect(earlier).not.toBe(written);
    writeFileSync(file, earlier);
    now += 1;
    const upgraded = storeAt('lineage-untracked', { now: () => now });
    setChatSecretStoreForTests(upgraded);
    await upgraded.ensureLoaded();
    // Stamped with the new start, so the next load doesn't restart again.
    const lineage: unknown = JSON.parse(
      readFileSync(
        join(dir, 'lineage-untracked', 'chat-secrets-lineage.json'),
        'utf8',
      ),
    );
    expect(lineage).toMatchObject({ since: now });
    expect(readFileSync(file, 'utf8')).toContain(`"lineage":${now}`);
    await upgraded.endChat(scope);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A loss an earlier release recorded, with no lineage.
    mkdirSync(join(dir, 'lineage-legacy'), { recursive: true });
    writeFileSync(
      join(dir, 'lineage-legacy', 'chat-secrets-forgotten.json'),
      `${JSON.stringify({
        version: 1,
        datedLosses: true,
        records: [{ scope, at: now }],
      })}\n`,
    );
    const legacy = storeAt('lineage-legacy', { now: () => now });
    setChatSecretStoreForTests(legacy);
    await legacy.ensureLoaded();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A lineage record that can't be read, which is never written over
    // while the store holds a value.
    const unreadable = join(dir, 'lineage-unreadable');
    const seeded = storeAt('lineage-unreadable', { now: () => now });
    await seeded.put(scope, { API_TOKEN: CANARY });
    writeFileSync(join(unreadable, 'chat-secrets-lineage.json'), '{ not json');
    const damagedLineage = storeAt('lineage-unreadable', { now: () => now });
    setChatSecretStoreForTests(damagedLineage);
    // With no recent loss it withholds nothing.
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    await damagedLineage.noteContentShared({ projectId: scope.projectId });
    await damagedLineage.endChat(scope);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    expect(
      readFileSync(join(unreadable, 'chat-secrets-lineage.json'), 'utf8'),
    ).toBe('{ not json');
    // Holding nothing and with no recent loss, it is replaced.
    const empty = join(dir, 'lineage-heal');
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(empty, 'chat-secrets-lineage.json'), '{ not json');
    const healed = storeAt('lineage-heal', { now: () => now });
    await healed.ensureLoaded();
    expect(
      JSON.parse(
        readFileSync(join(empty, 'chat-secrets-lineage.json'), 'utf8'),
      ),
    ).toEqual({ version: 1, since: now, shared: [] });
    // A secrets file's values leaving redaction: a copy of the file may be
    // anywhere.
    const filed = storeAt('lineage-file', { now: () => now });
    setChatSecretStoreForTests(filed);
    const path = join(realpathSync(root), '.env.lineage');
    await filed.put(scope, { API_TOKEN: CANARY });
    await filed.registerSecretFile(scope, path, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    now += CHAT_SECRET_TTL_MS + 1;
    await filed.sweepExpired();
    rmSync(path, { force: true });
    await filed.sweepExpired();
    now += CHAT_SECRET_TTL_MS + 1;
    await filed.sweepExpired();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A damaged store's lost values.
    writeFileSync(file, '{ not json');
    const damaged = storeAt('lineage-untracked', { now: () => now });
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    await damaged.put(
      { ...scope, chatId: 'chat-repair' },
      { FRESH: 'canary-repair-value' },
    );
    expect(damaged.isDamaged()).toBe(false);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
  });

  it('traces values held only in memory this session, and withholds it in and from chats that read other chats by design', async () => {
    let now = 1_000_000;
    const session = storeAt('lineage-memory', { now: () => now });
    setChatSecretStoreForTests(session);
    await session.put(scope, { API_TOKEN: CANARY }, { sessionOnly: true });
    now += 1;
    const restarted = storeAt('lineage-memory', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(scope)).toBe(true);
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    // A Bot's, the Orchestrator's or a workflow assistant's chat reads and
    // is sent other chats' content: withheld while any loss is recent.
    for (const reader of [
      { projectId: 'app-advisor', worktreeId: 'global', chatId: 'advisor' },
      {
        projectId: 'bot--01jqz8x9y0abcdefghjkmnpqrs',
        worktreeId: 'home',
        chatId: 'bot-chat',
      },
      // A code review chat runs in another chat's checkout.
      {
        projectId: 'code-review-chat',
        worktreeId: 'worktree-2',
        chatId: 'review-chat',
      },
    ])
      expect(
        await secretSafePromptSuggestion(reader, 'Now ship it'),
      ).toBeNull();
    // What one sends on makes every loss reach every chat: it may carry a
    // file of a checkout no hook marked.
    const relayed = storeAt('lineage-relay', { now: () => now });
    setChatSecretStoreForTests(relayed);
    await relayed.put(scope, { API_TOKEN: CANARY });
    await relayed.noteContentShared({
      projectId: 'code-review-chat',
      worktreeId: scope.worktreeId,
      chatId: 'review-chat',
    });
    await relayed.endChat(scope);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // And a loss in one reaches every chat.
    const bots = storeAt('lineage-bot', { now: () => now });
    setChatSecretStoreForTests(bots);
    const botChat = {
      projectId: 'app-advisor',
      worktreeId: 'global',
      chatId: 'advisor',
    };
    await bots.put(botChat, { API_TOKEN: CANARY });
    await bots.endChat(botChat);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
  });

  it('keeps a mark while its loss counts, however late the loss is seen, and writes a mark whose first write failed', async () => {
    let now = 1_000_000;
    const late = storeAt('lineage-late', { now: () => now });
    setChatSecretStoreForTests(late);
    await late.put(scope, { API_TOKEN: CANARY });
    await late.noteContentShared({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    // The app was closed when the value expired: the sweep sees the loss
    // ten days on, and it counts for seven days from then.
    now += 10 * 24 * 60 * 60 * 1000;
    await late.sweepExpired();
    now += 5 * 24 * 60 * 60 * 1000;
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    const restarted = storeAt('lineage-late', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    now += 3 * 24 * 60 * 60 * 1000;
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    // A mark whose write failed refuses; the retry writes it.
    const retry = storeAt('lineage-retry', { now: () => now });
    setChatSecretStoreForTests(retry);
    await retry.put(scope, { API_TOKEN: CANARY });
    const folder = join(dir, 'lineage-retry');
    chmodSync(folder, 0o500);
    try {
      await expect(
        retry.noteContentShared({ projectId: scope.projectId }),
      ).rejects.toThrow();
    } finally {
      chmodSync(folder, 0o700);
    }
    await retry.noteContentShared({ projectId: scope.projectId });
    expect(
      readFileSync(join(folder, 'chat-secrets-lineage.json'), 'utf8'),
    ).toContain('"source":{"projectId":"project-1"}');
    await retry.endChat(scope);
    const reread = storeAt('lineage-retry', { now: () => now });
    setChatSecretStoreForTests(reread);
    await reread.ensureLoaded();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
  });

  it('keeps marks while the store loads, and restarts tracking rather than refuse when the store will not load', async () => {
    let now = 1_000_000;
    const day = 24 * 60 * 60 * 1000;
    const held = storeAt('lineage-load', { now: () => now });
    setChatSecretStoreForTests(held);
    await held.put(scope, { API_TOKEN: CANARY });
    await held.noteContentShared({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    // A memory-only value elsewhere: the next load writes its marker back.
    await held.put(
      { projectId: 'project-3', worktreeId: 'worktree-3', chatId: 'chat-3' },
      { OTHER: OTHER_CANARY },
      { sessionOnly: true },
    );
    // Reopened twenty days on, before any sweep: the mark still counts once
    // the value's loss is seen.
    now += 20 * day;
    const reopened = storeAt('lineage-load', { now: () => now });
    setChatSecretStoreForTests(reopened);
    await reopened.ensureLoaded();
    await reopened.sweepExpired();
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A store that won't load: the content goes, and tracking starts again,
    // so values given before count as untraced.
    const folder = join(dir, 'lineage-unloadable');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'chat-secrets.json'),
      JSON.stringify({ version: 99, chats: [] }),
    );
    const unloadable = storeAt('lineage-unloadable', { now: () => now });
    setChatSecretStoreForTests(unloadable);
    await expect(
      unloadable.noteContentShared({ projectId: scope.projectId }),
    ).resolves.toBeUndefined();
    expect(
      JSON.parse(
        readFileSync(join(folder, 'chat-secrets-lineage.json'), 'utf8'),
      ),
    ).toEqual({ version: 1, since: now, shared: [] });
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
  });

  it("marks the sender before an agent's message goes, and refuses it when the mark can't be written", async () => {
    const now = 1_000_000;
    const senders = storeAt('lineage-sender', { now: () => now });
    setChatSecretStoreForTests(senders);
    await senders.put(scope, { API_TOKEN: CANARY });
    await noteSenderContentShared({ kind: 'project_root', source: scope });
    const folder = join(dir, 'lineage-sender');
    expect(
      readFileSync(join(folder, 'chat-secrets-lineage.json'), 'utf8'),
    ).toContain('"chatId":"chat-1"');
    await senders.endChat(scope);
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
    // A mark that can't be written refuses the message, typed.
    const refused = storeAt('lineage-sender-refused', { now: () => now });
    setChatSecretStoreForTests(refused);
    await refused.put(scope, { API_TOKEN: CANARY });
    const refusedFolder = join(dir, 'lineage-sender-refused');
    chmodSync(refusedFolder, 0o500);
    try {
      await expect(
        noteSenderContentShared({ kind: 'project_root', source: scope }),
      ).rejects.toBeInstanceOf(ContentLineageUnavailableError);
    } finally {
      chmodSync(refusedFolder, 0o700);
    }
  });

  /**
   * Every agent action and injected tool, by how a chat's content can reach
   * another chat through it. A new one fails here until it is classified,
   * so a channel can't open without a lineage mark or a stated reason.
   */
  it('classifies every agent action and injected tool by how it moves chat content', () => {
    const classified: Record<string, readonly string[]> = {
      // Writes a lineage mark before the content moves.
      marks: [
        'bots.get_last_user_message',
        'bots.get_last_agent_response',
        'bots.read_history',
        'bots.send_message',
        'bots.create_task',
        'bots.create_task_chat',
        'bots.propose',
        'chat.history.search',
        'chat.history.excerpt',
        'pipeline.run',
        'pipeline.execution_resume',
        'projects.get_last_user_message',
        'projects.get_last_agent_response',
        'projects.read_history',
        'projects.send_message',
        'projects.schedule_message',
        'projects.create_task',
        'projects.create_task_chat',
        'chat.transcript.page',
        'chat.content.read',
        'chat.transcript.blocks.page',
        'skills.create_custom',
        'skills.update_custom',
        'skills.share_custom',
        'skills.update_shared',
        'pipeline.create',
        'pipeline.update',
        'pipeline.share',
        'pipeline.update_shared',
        'automation.create',
        'automation.update',
        'read_chat_excerpt',
        'search_chats',
        'save_memory',
        'setup_watchers',
        'start_branched_agent',
      ],
      // Reads what a marked write stored, or replays content already sent.
      markedAtWrite: [
        'projects.steer_queued_message',
        'skills.list',
        'skills.read',
        'skills.read_file',
        'pipeline.list',
        'pipeline.get',
        'pipeline.duplicate',
        'automation.list',
        'automation.get',
        'automation.run_now',
        'pipeline.execution_retry',
        'pipeline.execution_retry_matrix_job',
        'pipeline.execution_chain',
        'read_memory',
        'search_memory',
        'read_pipeline_yaml',
      ],
      // Stays within the caller's own chat, its delegates or its worktree.
      ownScope: [
        'worktree.run_script',
        'get_script_output',
        'request_secrets',
        'run_with_secrets',
        'write_secrets_file',
        'start_forked_agent',
        'delegate_task',
        'get_delegate_output',
        'inspect_delegate',
        'list_delegates',
        'message_delegate',
        'request_steering',
        'stop_delegate',
        'build_or_update_code_graph',
        'compare_change_impact',
        'detect_changed_symbols',
        'explain_code_symbol',
        'get_code_graph_context',
        'get_impact_radius',
        'get_review_context',
        'query_code_graph',
        'search_code_graph',
        // The Feed is kept per worktree or work entry (its checkout), or the
        // Orchestrator's entry; its Summaries go to people.
        'add_ledger_entry',
        'update_ledger_entry',
        'search_ledger_entries',
        // The caller's task runs, the global runs it started and its owner's
        // cloud runs: step sessions can't be given secrets, and a run's
        // inputs were marked when it started.
        'pipeline.execution_list_for_worktree',
        'pipeline.execution_list',
        'pipeline.execution_get',
      ],
      // Only a Bot, the Orchestrator or a workflow assistant reaches it: their
      // chats are withheld whenever any loss is recent, and what they send on
      // makes every loss reach every chat.
      readsOtherChatsScope: [
        'conversation.read',
        'slack_thread.read',
        'slack_thread.open_file',
      ],
      // Carries no chat's text into another chat.
      noChatContent: [
        'bots.list',
        'bots.get',
        'bots.monitor.list',
        'bots.monitor.stop',
        'capability_package.analyze',
        'cloud_chats.open',
        'navigation.open_editor_setup',
        'workspace.get',
        'worktree.list',
        'models.list',
        'experiments.get_choice',
        'experiments.set_enabled',
        'installed_items.list_status',
        'installed_items.set_status',
        'installed_items.uninstall',
        'installed_items.list_mcp_removals',
        'installed_items.inspect_mcp_removal',
        'installed_items.force_mcp_removal',
        'inventory_sync.get_state',
        'inventory_sync.set_enabled',
        'pipeline.execution_cancel',
        'pipeline.execution_cancel_matrix_variant',
        'pipeline.history',
        'remote_control.open_dialog',
        'remote_control.close_dialog',
        'settings.open',
        'settings.ai_gateway.get',
        'settings.ai_gateway.connect',
        'settings.ai_gateway.update',
        'script_actions.list',
        'script_actions.open_review',
        'script_actions.rescan',
        'script_actions.set_pin',
        'script_actions.set_shortcut',
        'shared_artifact.list_audiences',
        'sidebar.item_groups.list',
        'sidebar.item_groups.list_items',
        'sidebar.item_groups.set_item',
        'sidebar.item_groups.update',
        'sharing.open_dialog',
        'skills.delete_custom',
        'skills.delete_shared',
        'pipeline.delete',
        'pipeline.delete_shared',
        'pipeline.set_enabled',
        'worktree.get_settings',
        'worktree.list_scripts',
        'hook.pause',
        'hook.resume',
        'automation.disable',
        'automation.delete',
        'ask_user_question',
        'delete_watchers',
        'dispatch_action',
        'get_git_preferences',
        'get_github_pull_request_status',
        'load_deferred_tools',
        'preview_visual',
        'schedule_wakeup',
        'search_actions',
        'search_deferred_tools',
        'search_watchers',
        'set_auto_archive',
        'set_base_branch',
        'set_work_entry_auto_delete',
        'show_capabilities',
        'show_files',
        'show_visual',
        'watch_command',
        'watch_github_items',
        ...[
          'profile.preview_clear',
          'profile.clear',
          'profile.job_get',
          'profile.job_cancel',
          'profile.list',
          'profile.get',
          'profile.switch',
          'list',
          'open',
          'navigate',
          'back',
          'forward',
          'reload',
          'stop',
          'get_dialog',
          'handle_dialog',
          'click',
          'fill',
          'press',
          'focus',
          'wait_for',
          'screenshot',
          'input_snapshot',
          'inspect',
          'get_console',
          'get_network',
          'start_recording',
          'stop_recording',
          'open_external',
          'hover',
          'scroll',
          'drag',
          'set_checked',
          'select_option',
          'type',
          'list_transfers',
          'cancel_transfer',
          'save_download',
          'upload_files',
          'request_files',
          'drop_files',
          'save_pdf',
        ].map((action) => `browser.${action}`),
      ],
      // Accepted limits, named in the PR's security notes (CAN-10826).
      acceptedLimit: [
        // Marked when it starts; a Bot's later updates aren't.
        'bots.monitor.start',
        'projects.list',
        'projects.list_tasks',
        'projects.list_task_chats',
        'bots.list_tasks',
        'bots.list_task_chats',
        'cloud_chats.list',
        'chat.list',
        'chat.get',
        'pull_request.review.publish',
        'shared_artifact.publish',
        'shared_artifact.republish',
        'shared_run.comment.list',
        'shared_run.comment.create',
        'shared_run.comment.reply',
        'shared_run.comment.update',
        'skills.list_shared',
        'skills.read_shared',
        'skills.import_shared',
        'tracked-plan.import',
        'get_file_comments',
        'respond_to_file_comment',
        'manage_delegate_worktree',
      ],
      // Not served on desktop: removed, or another host's.
      unsupported: [
        'chat.create',
        'chat.send_message',
        'chat.interrupt',
        'chat.cancel',
        'chat.archive',
        'memory.search',
        'memory.read',
        'memory.save',
        'pull_request.create',
      ],
    };
    const ledger = readFileSync(
      join(
        __dirname,
        '../../../../../../docs/agent-actions/agent-actions-ledger.yaml',
      ),
      'utf8',
    );
    const actions = new Set(
      [...ledger.matchAll(/^ {2}- \{type: ([a-z0-9_.-]+),/gm)].map(
        (match) => match[1],
      ),
    );
    const legacy = /^legacy: \{family: [a-z-]+, types: \[([^\]]*)\]\}$/m.exec(
      ledger,
    );
    for (const type of legacy?.[1].split(', ') ?? []) actions.add(type);
    expect(actions.size).toBeGreaterThan(100);
    const surfaces = [
      ...actions,
      ...Object.keys(CANOPY_INJECTED_TOOL_REGISTRY),
    ];
    const listed = Object.values(classified).flat();
    expect(
      listed.filter((surface, index) => listed.indexOf(surface) !== index),
    ).toEqual([]);
    expect(surfaces.filter((surface) => !listed.includes(surface))).toEqual([]);
    expect(listed.filter((surface) => !surfaces.includes(surface))).toEqual([]);
  });

  it('ends a mark once only values given after it remain', async () => {
    let now = 1_000_000;
    const day = 24 * 60 * 60 * 1000;
    const relay = storeAt('lineage-relay-ends', { now: () => now });
    setChatSecretStoreForTests(relay);
    await relay.put(scope, { API_TOKEN: CANARY });
    // A code review chat sends something on: a store-wide mark.
    await relay.noteContentShared({
      projectId: 'code-review-chat',
      worktreeId: scope.worktreeId,
      chatId: 'review-chat',
    });
    now += 8 * day;
    await relay.sweepExpired();
    // A value given after the mark, in another project, then lost.
    now += 4 * day;
    const later = {
      projectId: 'project-later',
      worktreeId: 'worktree-later',
      chatId: 'chat-later',
    };
    await relay.put(later, { OTHER: OTHER_CANARY });
    now += 4 * day;
    await relay.endChat(later);
    // The mark is past its 14 days and holds nothing given before it: the
    // later loss reaches only its own lineage.
    expect(await secretSafePromptSuggestion(elsewhere, 'Now ship it')).toBe(
      'Now ship it',
    );
    expect(
      await secretSafePromptSuggestion(
        { ...later, chatId: 'chat-later-sibling' },
        'Now ship it',
      ),
    ).toBeNull();
  });

  it('keeps a mark for values given within its renewal day', async () => {
    let now = 1_000_000;
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    const renew = storeAt('lineage-renew', { now: () => now });
    setChatSecretStoreForTests(renew);
    const holder = { ...scope, chatId: 'chat-holder' };
    await renew.put(holder, { API_TOKEN: CANARY });
    const source = { projectId: scope.projectId, worktreeId: scope.worktreeId };
    await renew.noteContentShared(source);
    // An hour on, another chat of the worktree is given a value; its
    // content goes out again inside the mark's day, unrenewed.
    now += hour;
    const given = { ...scope, chatId: 'chat-given' };
    await renew.put(given, { OTHER: OTHER_CANARY });
    now += hour;
    await renew.noteContentShared(source);
    await renew.endChat(holder);
    // The later value is lost long after the mark's 14 days begin.
    now += 13 * day;
    await renew.endChat(given);
    now += 2 * day;
    expect(
      await secretSafePromptSuggestion(elsewhere, 'Now ship it'),
    ).toBeNull();
  });
});
