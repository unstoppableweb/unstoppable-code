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
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { WRITE_SECRETS_FILE_WARNING } from '@canopy/agent-actions';
import {
  secretSafeAgentTranscript,
  secretSafeTaskOutput,
  secretSafeWorkflowRun,
  type PairedReadChat,
} from '../../remote-control/host/agent-transcript-secrets';
import { CHAT_CLOSE_PENDING_REVOCATIONS_FILE } from '@canopy/core-runtime/node/chat/archive-effects';
import { storedAttachmentDigest } from '@canopy/core-runtime/node/chat/stored-attachments';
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
const mockSecretSettings = jest.fn<Promise<unknown>, []>();
jest.mock('../../canopy-runtime/daemon-chat-hosted-turn-settings', () => ({
  readHostedTurnSettings: (): Promise<unknown> => mockSecretSettings(),
}));
const handlers = new Map<string, Handler>();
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

const mockAtomicWrites: Array<{ path: string; durable: boolean }> = [];
const mockDirectorySyncs: string[] = [];
const mockSyncedFiles = new Map<string, string[]>();
let mockFailNextSync: string | undefined;
let mockFailNextWrite: string | undefined;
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
      if (args[0] === mockFailNextWrite) {
        mockFailNextWrite = undefined;
        return Promise.reject(new Error('ENOSPC'));
      }
      return actual.writeFileAtomically(...args);
    },
    syncDirectory: (path: string): Promise<void> => {
      mockDirectorySyncs.push(path);
      mockSyncedFiles.set(path, readdirSync(path));
      if (path === mockFailNextSync) {
        mockFailNextSync = undefined;
        return Promise.reject(new Error('EIO'));
      }
      return actual.syncDirectory(path);
    },
  };
});
const mockReportContainedFailure = jest.fn<void, [string, unknown]>();
jest.mock('../../observability/contained-failure-reporter', () => ({
  reportContainedFailure: (source: string, error: unknown): void =>
    mockReportContainedFailure(source, error),
}));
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

jest.mock('@canopy/desktop-shared/node/agent/session/session-manager', () => {
  const actual = jest.requireActual<typeof SessionManager>(
    '@canopy/desktop-shared/node/agent/session/session-manager',
  );
  const getOrCreateSession = jest.fn(
    (...args: Parameters<typeof actual.getOrCreateSession>) =>
      actual.getOrCreateSession(...args),
  );
  return new Proxy(actual, {
    get: (target, name): unknown =>
      name === 'getOrCreateSession'
        ? getOrCreateSession
        : (Reflect.get(target, name) as unknown),
  });
});

import { requestChatApproval } from '../../approvals/approval-session-registry';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  hideForDaemonTurn,
} from '../../approvals/daemon-turn-requests';
import { answerDaemonAgentSecrets } from '../../canopy-runtime/daemon-agent-secrets';
import * as secretRequests from '../request-secrets';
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
import { agentSecretUseTools } from '../secret-tool-runtime';
import { isRunWithSecretsSupported } from '../feature-gate';
import { stopRunningSecretCommands } from '@canopy/desktop-shared/node/lib/running-secret-commands';
import { SecretValueRedactor } from '@canopy/protocol/agent-secrets';
import { MergedSecretRedactor } from '../merged-redactor';
import { SECRET_FILE_READ_REDIRECT } from '@canopy/core-runtime/node/agent/secrets';
import { secretFileReadRedirect } from '../secret-files';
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
import {
  readFilesystemDocumentBytesChunk,
  readFilesystemPathPreview,
} from '@canopy/core-runtime/node';
import * as pathPreviewRoute from '../../canopy-runtime/daemon-path-preview-route';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { CanopyClientError } from '@canopy/core-client';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  RENDERER_RELAY_SURFACES,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import { registerFilePreviewHandlers } from '../../ipc/file-preview';
import { getWorkflowAssistantAttachmentsDir } from '../../lib/paths';
import {
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
  WorkflowChatScopeAccessError,
} from '../../pipeline-editor/workflow-scope-access';
import { getFileBrowserRoots } from '../../lib/file-browser-roots';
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
} from '@canopy/desktop-shared/node/agent-secrets/refused-projection';

const CANARY = 'canary-7f3e1b29-secret-value';
const SHORT_CANARY = 'cnr5x';
const OTHER_CANARY = 'canary-it\'s-a-"quoted"-value';
const REPLACED_CANARY = 'canary-replaced-0d41-old-value';

const asked = (
  request: object,
  copies: Partial<Awaited<ReturnType<PairedReadChat['copies']>>> = {},
): PairedReadChat => ({
  request,
  copies: () =>
    Promise.resolve({
      chatIds: [],
      createdAt: 0,
      incomplete: false,
      ...copies,
    }),
});
const scope: ChatSecretScope = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

let dir: string;
let root: string;
let store: ChatSecretStore;
let stores: ChatSecretStore[] = [];
let auditSpy: jest.SpiedFunction<ChatSecretStore['audit']>;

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

async function viewWithheld(view: SecretView): Promise<boolean> {
  try {
    await secretSafeView(view);
    return false;
  } catch (error) {
    if (error instanceof SecretViewHiddenError) return true;
    throw error;
  }
}

function textHolds(text: string): Promise<boolean> {
  return viewWithheld({
    kind: 'diff',
    paths: [],
    oldValue: text,
    newValue: '',
    truncated: false,
  });
}

async function cutView(text: string): Promise<string> {
  return (await secretSafeView({ kind: 'text', text, cut: true })).text;
}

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
    dataRoot?: string;
  } = {},
): ChatSecretStore {
  const { dataRoot } = options;
  const made = new ChatSecretStore({
    filePath: (): string => join(dir, name, 'chat-secrets.json'),
    auditFilePath: (): string => join(dir, name, 'audit.jsonl'),
    encryption: options.encryption ?? xorEncryption,
    ...(options.now ? { now: options.now } : {}),
    ...(dataRoot ? { dataRoot: (): string => dataRoot } : {}),
  });
  stores.push(made);
  return made;
}

const stopTurn = jest.fn();

function runtime(
  chat: ChatSecretScope = scope,
  signal?: AbortSignal,
): CanopyInjectedToolRuntime {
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

function zombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return false;
  }
}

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

function stdout(result: { text: string }): string {
  const parsed = JSON.parse(result.text) as { stdout: string };
  return parsed.stdout;
}

type SaveTextFile = Parameters<
  typeof registerFilePreviewHandlers
>[0]['saveTextFileForLegacyIpc'];

const saveTextFile = jest.fn<
  ReturnType<SaveTextFile>,
  Parameters<SaveTextFile>
>((save) => {
  writeFileSync(save.realPath, save.content);
  return Promise.resolve({
    sizeBytes: Buffer.byteLength(save.content),
    modifiedAtMs: Date.now(),
  });
});

function registerFileViewHandlers(): void {
  registerFilePreviewHandlers(
    {
      ...createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
      saveTextFileForLegacyIpc: saveTextFile,
    },
    () => ({
      principalId: 'local',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['worker.filesystem.read'],
    }),
  );
}

async function readFileView(
  relativePath: string,
): Promise<FileContentResponse> {
  const response: unknown = await handlers.get(IPC_CHANNELS.fileReadContent)?.(
    { sender: { id: 1 } },
    { absolutePath: join(realpathSync(root), relativePath) },
  );
  return response as FileContentResponse;
}

function saveFileView(relativePath: string, content: string): Promise<unknown> {
  jest.mocked(resolveWorktreeCwd).mockReturnValueOnce(realpathSync(root));
  return Promise.resolve(
    handlers.get(IPC_CHANNELS.fileSaveContent)?.(
      { sender: { id: 1 } },
      {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        absolutePath: join(realpathSync(root), relativePath),
        content,
      },
    ),
  );
}

beforeEach(async () => {
  auditSpy = jest.spyOn(ChatSecretStore.prototype, 'audit');
  jest.clearAllMocks();
  stores = [];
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
  jest.mocked(requestChatApproval).mockImplementation((...args) => {
    args[4].onAwaitingUser?.();
    return Promise.resolve({ decision: 'allow' });
  });
});

async function storeWritesLeftRunningByCalls(): Promise<void> {
  await Promise.allSettled([
    ...auditSpy.mock.results.map((result): unknown => result.value),
    ...stores.map((made) => made.ensureLoaded()),
  ]);
}

afterEach(async () => {
  await storeWritesLeftRunningByCalls();
  auditSpy.mockRestore();
  setChatSecretStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('RunWithSecrets', () => {
  it('passes secrets only through the environment and stdin, and redacts every echo', async () => {
    const result = await call('run_with_secrets', {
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
    await expect(exited(pid)).resolves.toBe(true);
  }, 15_000);

  it('ends what the shell left in the background when it exits', async () => {
    const pidFile = join(root, 'background.pid');
    const started = Date.now();
    const result = await call('run_with_secrets', {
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
        } catch {}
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

describe('a turn that core-daemon runs (CAN-9911)', () => {
  type Answer = Awaited<ReturnType<typeof answerDaemonAgentSecrets>>;
  type Use = Extract<
    Parameters<typeof answerDaemonAgentSecrets>[0]['call'],
    { op: 'use' }
  >;
  const ask = (
    tool: Use['tool'],
    toolInput: Use['input'],
    approved?: Use['approved'],
  ): Promise<Answer> =>
    answerDaemonAgentSecrets(
      {
        kind: 'owner.agentSecrets',
        ...scope,
        call: {
          op: 'use',
          tool,
          root,
          input: toolInput,
          ...(approved && { approved }),
        },
      },
      new AbortController().signal,
    );
  const command = (text: string): Use['input'] => ({
    command: text,
    env: { TOKEN: 'API_TOKEN' },
  });

  const settings = (
    providerType?: Use['provider'],
    unreadable = false,
  ): object => ({
    status: 'read',
    stored: providerType === undefined ? {} : { providerType },
    answered: unreadable ? [] : ['providerType'],
    unreadable: unreadable ? ['providerType'] : [],
  });

  beforeEach(() => {
    mockSecretSettings.mockReset().mockResolvedValue(settings('claude'));
  });

  describe.each(['ask', 'use'] as const)('provider check for %s', (op) => {
    const send = (
      provider?: Use['provider'],
      signal = new AbortController().signal,
    ): Promise<Answer> => {
      const caller = provider === undefined ? {} : { provider };
      return answerDaemonAgentSecrets(
        {
          kind: 'owner.agentSecrets',
          ...scope,
          call:
            op === 'ask'
              ? {
                  op,
                  ...caller,
                  approvalMode: 'full-access',
                  input: { reason: 'Deploy', secrets: [{ name: 'API_TOKEN' }] },
                }
              : {
                  op,
                  ...caller,
                  tool: 'RunWithSecrets',
                  root,
                  input: command('deploy'),
                },
        },
        signal,
      );
    };
    const accepted =
      op === 'ask'
        ? { outcome: 'result', result: { status: 'provided' } }
        : {
            outcome: 'approval',
            use: { command: 'deploy', secretNames: ['API_TOKEN'] },
          };
    const refused = { outcome: 'unavailable' };

    it.each([undefined, 'claude'] as const)(
      'accepts a legacy chat with no saved provider for caller %s',
      async (provider) => {
        mockSecretSettings.mockResolvedValueOnce(settings());
        await expect(send(provider)).resolves.toMatchObject(accepted);
      },
    );

    it('requires a saved Codex provider for a Codex call', async () => {
      mockSecretSettings.mockResolvedValueOnce(settings());
      await expect(send('codex')).resolves.toEqual(refused);
      mockSecretSettings.mockResolvedValueOnce(settings('claude'));
      await expect(send('codex')).resolves.toEqual(refused);
      mockSecretSettings.mockResolvedValueOnce(settings('codex'));
      await expect(send('codex')).resolves.toMatchObject(accepted);
    });

    it('rejects explicit and implicit Claude calls for a saved Codex chat', async () => {
      mockSecretSettings.mockResolvedValue(settings('codex'));
      await expect(send()).resolves.toEqual(refused);
      await expect(send('claude')).resolves.toEqual(refused);
    });

    it('refuses an unreadable provider, unread settings or an aborted request', async () => {
      mockSecretSettings.mockResolvedValueOnce(settings(undefined, true));
      await expect(send()).resolves.toEqual(refused);
      mockSecretSettings.mockResolvedValueOnce({ status: 'unread' });
      await expect(send()).resolves.toEqual(refused);
      await expect(send(undefined, AbortSignal.abort())).resolves.toEqual(
        refused,
      );
    });
  });

  it('runs nothing before the approval, then only what was approved, and hides the value', async () => {
    const marker = join(root, 'ran.txt');
    const text = `touch ${JSON.stringify(marker)}; echo "$TOKEN"`;
    const first = await ask('RunWithSecrets', command(text));
    if (first.outcome !== 'approval') throw new Error(first.outcome);
    expect(first.use).toEqual({
      tool: 'RunWithSecrets',
      command: text,
      secretNames: ['API_TOKEN'],
    });
    expect(existsSync(marker)).toBe(false);
    expect(
      await ask('RunWithSecrets', command('echo another'), {
        use: first.use,
        byPerson: true,
      }),
    ).toMatchObject({ outcome: 'refused' });

    const done = await ask('RunWithSecrets', command(text), {
      use: first.use,
      byPerson: true,
    });
    expect(done).toMatchObject({
      outcome: 'result',
      result: { exitCode: 0, stdout: '[secret:API_TOKEN]\n' },
    });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    expect(requestChatApproval).not.toHaveBeenCalled();
  });

  it('gives back the longest output a command may have', async () => {
    const text = `node -e "process.stdout.write('o'.repeat(30000)); process.stderr.write('e'.repeat(30000))"`;
    const first = await ask('RunWithSecrets', command(text));
    if (first.outcome !== 'approval') throw new Error(first.outcome);
    expect(
      await ask('RunWithSecrets', command(text), {
        use: first.use,
        byPerson: true,
      }),
    ).toMatchObject({
      outcome: 'result',
      result: { stdout: 'o'.repeat(30_000), stderr: 'e'.repeat(30_000) },
    });
  });

  it('CAN-9905: hides a saved value in what it asks the person for, or says why it did not ask', async () => {
    const shown: string[] = [];
    const asking = jest
      .spyOn(secretRequests, 'requestSecrets')
      .mockImplementation(async ({ scope: chat }, { reason }) => {
        shown.push(await hideForDaemonTurn(chat, reason));
        return { status: 'declined', secrets: [], usage: '' };
      });
    const request = (): Promise<Answer> =>
      answerDaemonAgentSecrets(
        {
          kind: 'owner.agentSecrets',
          ...scope,
          call: {
            op: 'ask',
            approvalMode: 'ask',
            input: {
              reason: `Replace ${CANARY} with a new key.`,
              secrets: [{ name: 'API_TOKEN' }],
            },
          },
        },
        new AbortController().signal,
      );
    try {
      await expect(request()).resolves.toMatchObject({ outcome: 'result' });
      expect(shown).toEqual(['Replace [secret:API_TOKEN] with a new key.']);
      asking.mockImplementation(async ({ scope: chat }) => {
        await hideForDaemonTurn(chat, new Map([[1, CANARY]])).catch(
          () => undefined,
        );
        return { status: 'cancelled', secrets: [], usage: '' };
      });
      setChatSecretStoreForTests(
        new ChatSecretStore({
          filePath: (): string => join(root, 'unreadable.json'),
          readFile: (): Promise<never> => Promise.reject(new Error('locked')),
        }),
      );
      await expect(request()).resolves.toEqual({
        outcome: 'refused',
        message: DAEMON_TURN_REQUEST_UNHIDDEN,
      });
    } finally {
      asking.mockRestore();
      setChatSecretStoreForTests(store);
    }
  });

  it('asks about nothing when the chat does not hold the secret', async () => {
    expect(
      await ask('RunWithSecrets', {
        command: 'echo hi',
        env: { TOKEN: 'NOT_HELD' },
      }),
    ).toMatchObject({ outcome: 'result', result: { missing: ['NOT_HELD'] } });
  });

  it("remembers a file only when the person allowed it, not when the chat's mode did", async () => {
    const file = (path: string): Use['input'] => ({
      path,
      format: 'dotenv',
      entries: { KEY: 'API_TOKEN' },
    });
    for (const [path, byPerson, again] of [
      ['.env.mode', false, 'approval'],
      ['.env.person', true, 'result'],
    ] as const) {
      const first = await ask('WriteSecretsFile', file(path));
      if (first.outcome !== 'approval') throw new Error(first.outcome);
      expect(existsSync(join(root, path))).toBe(false);
      expect(
        await ask('WriteSecretsFile', file(path), { use: first.use, byPerson }),
      ).toMatchObject({ outcome: 'result', result: { written: ['KEY'] } });
      expect((await ask('WriteSecretsFile', file(path))).outcome).toBe(again);
      rmSync(join(root, path));
    }
  });
});

describe('revoked and replaced values (CONTRACTS.md §4a)', () => {
  it('masks a replaced value an old file still holds, and never runs it', async () => {
    await store.put(scope, { API_TOKEN: REPLACED_CANARY });
    await call('run_with_secrets', {
      command: 'printf "API_TOKEN=%s\\n" "$TOKEN" > .env.old',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(readFileSync(join(root, '.env.old'), 'utf8')).toBe(
      `API_TOKEN=${REPLACED_CANARY}\n`,
    );
    await store.put(scope, { API_TOKEN: CANARY });
    const result = await call('run_with_secrets', {
      command:
        'cat .env.old; [ "$TOKEN" = "$(cut -d= -f2 .env.old)" ] && echo same || echo different',
      env: { TOKEN: 'API_TOKEN' },
    });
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
    now += CHAT_SECRET_TTL_MS + 1;
    await timed.sweepExpired();
    expect(timed.redactionGroups(scope)).toEqual([]);

    await store.put(scope, { API_TOKEN: REPLACED_CANARY });
    await store.endChat(scope);
    expect(store.redactionGroups(scope)).toEqual([]);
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
    expect(await secretSafeTaskOutput(page, undefined, asked(scope))).toEqual(
      page,
    );
    expect(await secretSafePromptSuggestion(ended, 'Now ship it')).toBe(
      'Now ship it',
    );
    await timed.endChat(ended);
    expect(timed.valuesForgotten(ended)).toBe(true);
    expect(await secretSafePromptSuggestion(ended, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, asked(ended))).toEqual({
      status: 'not_found',
    });
    expect(
      await secretSafeAgentTranscript(
        { lines: ['ok'] },
        undefined,
        asked(ended),
      ),
    ).toEqual({ lines: [] });
    now += CHAT_SECRET_TTL_MS + 1;
    await timed.sweepExpired();
    expect(timed.valuesForgotten(scope)).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, asked(scope))).toEqual({
      status: 'not_found',
    });
    const never = { ...scope, chatId: 'chat-never' };
    expect(timed.valuesForgotten(never)).toBe(false);
    expect(await secretSafeTaskOutput(page, undefined, asked(never))).toEqual(
      page,
    );
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBeNull();
    expect(await secretSafeTaskOutput(page, undefined, asked({}))).toEqual({
      status: 'not_found',
    });
    const reopened = storeAt('forgotten', { now: () => now });
    await reopened.ensureLoaded();
    expect(reopened.valuesForgotten(scope)).toBe(true);
    expect(reopened.valuesForgotten(ended)).toBe(true);
    expect(reopened.valuesForgotten(never)).toBe(false);
    setChatSecretStoreForTests(reopened);
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBeNull();
    setChatSecretStoreForTests(timed);
    now += CHAT_SECRET_TTL_MS + 1;
    expect(await secretSafePromptSuggestion(never, 'Now ship it')).toBe(
      'Now ship it',
    );
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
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
    await timed.put(retiring, { API_TOKEN: REPLACED_CANARY });
    now += CHAT_SECRET_TTL_MS / 2 + 1;
    await timed.put(replaced, { API_TOKEN: OTHER_CANARY });
    await timed.remove(removed, ['API_TOKEN']);
    expect(timed.valuesForgotten(replaced)).toBe(true);
    expect(timed.valuesForgotten(removed)).toBe(true);
    expect(timed.valuesForgotten(retiring)).toBe(true);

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
    expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({
      version: 1,
      datedLosses: true,
      records: [{ scope: marked }],
    });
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
    expect(first.valuesForgotten(memoryOnly)).toBe(false);
    const second = storeAt('forgotten-volatile');
    await second.put(sessionOnly, { API_TOKEN: CANARY }, { sessionOnly: true });
    expect(second.valuesForgotten(sessionOnly)).toBe(false);
    const restarted = storeAt('forgotten-volatile');
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(memoryOnly)).toBe(true);
    expect(restarted.valuesForgotten(sessionOnly)).toBe(true);
    const marks = mockAtomicWrites.filter(({ path }) =>
      path.endsWith('chat-secrets-forgotten.json'),
    );
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.every(({ durable }) => durable)).toBe(true);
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
    mockFailNextSync = dir;
    await expect(store.put(first, { API_TOKEN: CANARY })).rejects.toThrow(
      'EIO',
    );
    mockDirectorySyncs.length = 0;
    await store.put(second, { API_TOKEN: CANARY });
    expect(mockDirectorySyncs).toContain(dir);
  });

  it("runs nothing while a value the chat holds or held can't be read back to hide it", async () => {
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

    const live = blindStore('store');
    setChatSecretStoreForTests(live);
    await live.put(scope, { OTHER: 'canary-fresh-value' });
    const refusedLive = await attempt();
    expect(refusedLive.isError).toBe(true);
    expect(refusedLive.text).toContain("can't be read back");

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
    await store.put(scope, { API_TOKEN: 'canary-rotated-new-value' });
    await store.remove(scope);
    await store.remove(other);
    const view = await redactSecretView(text);
    expect(view).not.toContain(CANARY);
    expect(view).not.toContain(otherCanary);
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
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
    expect(await cutView(preview)).toBe('');
    expect(await cutView(`key ${CANARY} and ${CANARY.slice(0, 10)}`)).toBe(
      'key [secret:API_TOKEN] and ',
    );
  });

  it('masks a cut piece of a longer value even when a shorter one it starts with is complete', async () => {
    await store.put(scope, {
      SHORT_KEY: 'canary-prefix',
      LONG_KEY: 'canary-prefix-and-a-longer-tail',
    });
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
    const refused = await call('write_secrets_file', {
      path: '.env.refused',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    expect(refused.isError).toBe(true);
    expect(existsSync(join(root, '.env.refused'))).toBe(false);
    const file = join(root, '.env.memory');
    writeFileSync(file, `API_TOKEN='${CANARY}'\n`);
    await memoryOnly.registerSecretFile(scope, realpathSync(file), [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    expectNoCanary(
      readFileSync(join(dir, 'memory', 'chat-secrets.json'), 'utf8'),
    );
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
    const other: ChatSecretScope = { ...scope, chatId: 'chat-2' };
    await store.put(other, { OTHER: 'canary-other-chat-in-worktree' });
    const log = `token ${CANARY} pin ${SHORT_CANARY} b64 ${Buffer.from(CANARY).toString('base64')}`;
    expectNoCanary(await redactSecretView(log));
    expect(await redactSecretView('x canary-other-chat-in-worktree')).toBe(
      'x [secret:OTHER]',
    );
    const sharedValue = 'canary-shared-folder-entry-a';
    await store.registerSecretFile(
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-9' },
      join(realpathSync(root), '.env.shared-folder'),
      [{ name: 'SHARED', value: sharedValue }],
    );
    expect(await redactSecretView(`x ${sharedValue}`)).toBe(
      'x [secret:SHARED]',
    );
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
      await expect(
        secretSafeView({ kind: 'diff', paths: [], ...diff }),
      ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
    await expect(
      secretSafeView({
        kind: 'diff',
        paths: [],
        oldValue: 'A=1',
        newValue: 'A=2',
        truncated: false,
      }),
    ).resolves.toMatchObject({ kind: 'diff' });
    const harmless = join(root, 'harmless.txt');
    writeFileSync(harmless, 'nothing');
    const broken = new ChatSecretStore({
      filePath: (): string => join(dir, 'store', 'chat-secrets.json'),
      auditFilePath: (): string => join(dir, 'store', 'audit.jsonl'),
      readFile: (): Promise<string> => Promise.reject(new Error('EIO')),
    });
    setChatSecretStoreForTests(broken);
    await expect(redactSecretView('x')).rejects.toBeInstanceOf(
      SecretViewUnavailableError,
    );
    await expect(
      secretFileReadRedirect(harmless, undefined),
    ).resolves.toBeNull();
  });

  it('never remembers an approval a mode change gave while the card was up', async () => {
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
    await store.removeScope({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    await expect(secretFileReadRedirect(file, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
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
    registerFileViewHandlers();
    const view = await readFileView('.env.local');
    expect(view.content).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
    await expect(saveFileView('.env.local', view.content)).rejects.toThrow(
      'holds secrets',
    );
    expect(saveTextFile).not.toHaveBeenCalled();
    expect(readFileSync(join(root, '.env.local'), 'utf8')).toContain(CANARY);
  });

  it('refuses to save a redacted view back once its values are gone', async () => {
    writeFileSync(join(root, 'config.txt'), `KEY=${CANARY}\n`);
    registerFileViewHandlers();
    const view = await readFileView('config.txt');
    expect(view.content).toBe('KEY=[secret:API_TOKEN]\n');
    setChatSecretStoreForTests(storeAt('after'));
    await expect(saveFileView('config.txt', view.content)).rejects.toThrow(
      'holds secrets',
    );
    expect(saveTextFile).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'config.txt'), 'utf8')).toContain(CANARY);
    writeFileSync(join(root, 'notes.txt'), 'see [secret:API_TOKEN]\n');
    await saveFileView('notes.txt', 'see [secret:API_TOKEN], edited\n');
    expect(saveTextFile.mock.calls.map(([save]) => save)).toEqual([
      expect.objectContaining({
        realPath: join(realpathSync(root), 'notes.txt'),
        content: 'see [secret:API_TOKEN], edited\n',
      }),
    ]);
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe(
      'see [secret:API_TOKEN], edited\n',
    );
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
    registerFileViewHandlers();
    await expect(readFileView('.env.kept')).rejects.toThrow(
      SECRET_VIEW_HIDDEN_NOTICE,
    );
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
    await clocked.endChat(scope);
    const moved = join(root, 'config.txt');
    renameSync(join(root, '.env.local'), moved);
    copyFileSync(moved, join(root, 'backup.txt'));
    await clocked.sweepExpired();
    expectNoCanary(
      readFileSync(join(dir, 'clocked', 'chat-secrets.json'), 'utf8'),
    );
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
    await expect(secretFileReadRedirect(moved, undefined)).resolves.toBeNull();
    now += CHAT_SECRET_TTL_MS + 1;
    await clocked.sweepExpired();
    expect(await redactSecretView(readFileSync(moved, 'utf8'))).toContain(
      CANARY,
    );
    expect(existsSync(join(dir, 'clocked', 'chat-secrets.json'))).toBe(false);
    const restarted = storeAt('clocked', { now: () => now });
    await restarted.ensureLoaded();
    const gone = join(realpathSync(root), '.env.local');
    expect(restarted.isSecretFile(gone)).toBe(false);
    expect(restarted.wasEverSecretFile(gone)).toBe(true);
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

  it("opens an archived workflow chat's attachment from core-daemon's record for this computer only, and never one holding a value (CAN-9908)", async () => {
    const archive = {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'wf-legacy-01234567-89ab-4def-8123-456789abcdef',
    };
    const name = '89abcdef-0123-4567-89ab-cdef01234567.cwfblob';
    const access = await import('../../pipeline-editor/workflow-scope-access');
    const attachments =
      await import('../../pipeline-editor/workflow-attachments');
    const sessions = await import('../../canopy-runtime/daemon-chat-session');
    const reads = await import('../../canopy-runtime/daemon-chat-route');
    const bridges = await import('../../remote-control/host/bridge-window');
    const attached = attachments.getWorkflowAttachmentStore();
    const path = attached.blobPath(archive.worktreeId, name);
    let text = 'Quarterly notes';
    let selection = 1;
    let duringRead = (): void => undefined;
    const readBlob = jest.fn(() => {
      duringRead();
      const bytes = Buffer.from(text);
      return Promise.resolve({
        bytes,
        metadata: {
          originalFilename: 'notes.txt',
          mimeType: 'text/plain',
          createdAt: '2026-12-21T00:00:00.000Z',
          sizeBytes: bytes.byteLength,
        },
      });
    });
    const query = jest.fn(
      (_operation: string, { messageIds }: { messageIds: string[] }) =>
        Promise.resolve({
          messages: messageIds
            .filter((messageId) => messageId === 'message-1')
            .map((messageId) => ({
              messageId,
              attachments: [{ name, pathDigest: storedAttachmentDigest(path) }],
            })),
        }),
    );
    const bridge = jest
      .spyOn(bridges, 'resolveRemoteBridgeSender')
      .mockReturnValue(null);
    const allowed = jest
      .spyOn(access, 'assertWorkflowChatScopeAccess')
      .mockResolvedValue();
    const spies = [
      bridge,
      allowed,
      jest
        .spyOn(access, 'selectedWorkflowSelectionRevisionNow')
        .mockImplementation(() => selection),
      jest
        .spyOn(attachments, 'getWorkflowAttachmentStore')
        .mockReturnValue({ ...attached, read: readBlob }),
      jest
        .spyOn(sessions, 'resolveDaemonChatRoute')
        .mockReturnValue(() => 'daemon'),
      jest
        .spyOn(reads, 'daemonSession')
        .mockImplementation(jest.fn().mockResolvedValue({ query })),
    ];
    try {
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
      const open = (messageId = 'message-1'): Promise<unknown> =>
        Promise.resolve(
          handlers.get(IPC_CHANNELS.fileReadDocumentBytes)?.(
            { sender: { id: 1 } },
            {
              absolutePath: path,
              workspaceTarget: archive,
              workflowArchiveAttachment: { chatId: 'chat-1', messageId },
            },
          ),
        );
      await expect(open()).resolves.toMatchObject({
        status: 'ready',
        filename: 'notes.txt',
        bytes: Uint8Array.from(Buffer.from(text)),
      });
      expect(query).toHaveBeenCalledWith('core.chat.storedAttachments.get', {
        scope: {
          workspaceId: archive.projectId,
          worktreeId: archive.worktreeId,
          chatId: 'chat-1',
        },
        messageIds: ['message-1'],
      });

      readBlob.mockClear();
      await expect(open('another')).resolves.toEqual({ status: 'missing' });
      expect(readBlob).not.toHaveBeenCalled();

      text = `key=${CANARY}`;
      await expect(open()).rejects.toBeInstanceOf(SecretViewHiddenError);
      text = 'Quarterly notes';

      duringRead = (): void => {
        selection += 1;
      };
      await expect(open()).rejects.toBeInstanceOf(
        access.WorkflowChatScopeAccessError,
      );
      duringRead = (): void => undefined;

      query.mockClear();
      allowed.mockRejectedValue(new access.WorkflowChatScopeAccessError());
      await expect(open()).rejects.toBeInstanceOf(
        access.WorkflowChatScopeAccessError,
      );
      allowed.mockResolvedValue();
      bridge.mockReturnValue('paired-phone');
      await expect(open()).rejects.toBeInstanceOf(
        access.WorkflowChatScopeAccessError,
      );
      expect(query).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('keeps a record it cannot check, and treats a staging file as the secrets file', async () => {
    await call('write_secrets_file', {
      path: 'locked/.env',
      format: 'dotenv',
      entries: { API_TOKEN: 'API_TOKEN' },
    });
    const folder = join(realpathSync(root), 'locked');
    const file = join(folder, '.env');
    chmodSync(folder, 0o000);
    try {
      await store.sweepExpired();
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(store.isSecretFile(file)).toBe(true);
    const staging = join(
      folder,
      '..env.0d9b6c1e-3f2a-4b5c-8d7e-1a2b3c4d5e6f.tmp',
    );
    writeFileSync(staging, `API_TOKEN='${CANARY}'\n`, { mode: 0o600 });
    expect(store.isSecretFile(staging)).toBe(true);
    await expect(secretFileReadRedirect(staging, undefined)).resolves.toBe(
      SECRET_FILE_READ_REDIRECT,
    );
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
    const rest = 'x\n'.repeat(8.5 * 1024 * 1024);
    writeFileSync(join(root, 'big.txt'), `KEY=${CANARY}\n${rest}`);
    writeFileSync(join(root, 'spaced.txt'), `KEY=${spaced}`);
    git(root, 'add', 'big.txt', 'spaced.txt');
    git(root, 'commit', '-qm', 'base');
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
      paths: [],
      patch: [
        'diff --git a/key.pem b/key.pem',
        '--- a/key.pem',
        '+++ b/key.pem',
        ...lines,
      ].join('\n'),
    });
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
      await expect(
        viewWithheld({ kind: 'bytes', bytes: Buffer.from(text, 'utf8') }),
      ).resolves.toBe(true);
      await expect(textHolds(text)).resolves.toBe(true);
      await expect(
        viewWithheld({
          kind: 'diff',
          paths: [],
          oldValue: '',
          newValue: text,
          truncated: false,
        }),
      ).resolves.toBe(true);
      await expect(
        viewWithheld({
          kind: 'patch',
          paths: [],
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
    await store.put(scope, { SHORT_PEM: 'q7\ncanary-crlf-tail' });
    const crlf = (
      await secretSafeView({
        kind: 'text',
        text: 'x\nq7\r\ncanary-crlf-tail\ny',
        cut: false,
      })
    ).text;
    expect(crlf).toContain('[secret:SHORT_PEM]');
    expect(crlf).not.toContain('q7');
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
    expect(
      await secretSafePromptSuggestion(scope, `deploy with ${CANARY}`),
    ).toBeNull();
    const spaced = { ...scope, chatId: 'chat-spaced' };
    await store.put(spaced, { LEAD: '  canary-lead-value' });
    expect(
      await secretSafePromptSuggestion(scope, 'use canary-lead-value'),
    ).toBeNull();
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('canary-lead-value').toString('hex')}`,
      ),
    ).toBeNull();
    const multiline = { ...scope, chatId: 'chat-multiline' };
    await store.put(multiline, { CERT: '  cert-line-one\ncert-line-two  ' });
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('cert-line-one\ncert-line-two').toString('base64')}`,
      ),
    ).toBeNull();
    const wrapped = Buffer.from('cert-line-one\ncert-line-two')
      .toString('base64')
      .replace(/(.{8})/g, '$1\n');
    expect(
      await secretSafePromptSuggestion(scope, `use\n${wrapped}`),
    ).toBeNull();
    expect(
      await secretSafePromptSuggestion(
        scope,
        `use ${Buffer.from('canary-lead-value')
          .toString('base64')
          .replace(/(.{8})/g, '$1\\n')}`,
      ),
    ).toBeNull();
    const trimmed = { ...scope, chatId: 'chat-trimmed' };
    await store.put(spaced, { LEAD: 'canary-lead-value-2' });
    await store.put(trimmed, { PAD: '  ab  ' });
    expect(store.hasUnredactableValues()).toBe(false);
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBeNull();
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
    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.isDamaged()).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'deploy now')).toBeNull();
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
    const old = { ...scope, chatId: 'chat-old' };
    const upgraded = storeAt('upgraded', { now: () => now });
    setChatSecretStoreForTests(upgraded);
    await upgraded.ensureLoaded();
    expect(await secretSafePromptSuggestion(old, 'Now ship it')).toBeNull();
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    const forgotten = join(dir, 'upgraded', 'chat-secrets-forgotten.json');
    const upgradedAt = now;
    expect(JSON.parse(readFileSync(forgotten, 'utf8'))).toMatchObject({
      version: 1,
      datedLosses: true,
      records: [{ at: upgradedAt }],
    });
    now += CHAT_SECRET_TTL_MS + 1;
    const restarted = storeAt('upgraded', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(JSON.parse(readFileSync(forgotten, 'utf8'))).toMatchObject({
      records: [{ at: upgradedAt }],
    });
    expect(await secretSafePromptSuggestion(old, 'Now ship it')).toBeNull();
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
    await session.put(memory, { OTHER: OTHER_CANARY }, { sessionOnly: true });
    now += CHAT_SECRET_TTL_MS + 1;
    const restarted = storeAt('memory-held', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(restarted.valuesForgotten(memory)).toBe(true);
    expect(await secretSafePromptSuggestion(memory, 'Now ship it')).toBeNull();
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    const forgotten = join(dir, 'memory-held', 'chat-secrets-forgotten.json');
    const lostAt = now;
    expect(JSON.parse(readFileSync(forgotten, 'utf8'))).toEqual({
      version: 1,
      datedLosses: true,
      records: [{ scope: memory, at: lostAt }],
    });
    now += CHAT_SECRET_TTL_MS + 1;
    const again = storeAt('memory-held', { now: () => now });
    setChatSecretStoreForTests(again);
    await again.ensureLoaded();
    expect(JSON.parse(readFileSync(forgotten, 'utf8'))).toEqual({
      version: 1,
      datedLosses: true,
      records: [{ scope: memory, at: lostAt }],
    });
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
    await session.sweepExpired();
    const lostAt = now;
    now += CHAT_SECRET_TTL_MS / 2;
    const restarted = storeAt('memory-mixed', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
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

  it.each([true, false])(
    'repairs a missing store at the next start and keeps the loss on record (a file was registered: %s)',
    async (registered) => {
      const name = `store-repaired-${String(registered)}`;
      const file = join(realpathSync(root), '.env.repaired');
      const before = storeAt(name);
      await before.put(scope, { API_TOKEN: CANARY });
      if (registered)
        await before.registerSecretFile(scope, file, [
          { name: 'API_TOKEN', value: CANARY },
        ]);
      rmSync(join(dir, name, 'chat-secrets.json'));
      const repaired = storeAt(name);
      await repaired.ensureLoaded();
      expect(repaired.isDamaged()).toBe(true);
      expect(existsSync(join(dir, name, 'chat-secrets.json'))).toBe(registered);
      expect(existsSync(join(dir, name, 'secret-file-paths.json'))).toBe(
        registered,
      );
      const restarted = storeAt(name);
      setChatSecretStoreForTests(restarted);
      await restarted.ensureLoaded();
      expect(restarted.isDamaged()).toBe(false);
      expect(restarted.secretFileValuesLost(file)).toBe(registered);
      expect(
        await secretSafePromptSuggestion(
          { ...scope, chatId: 'chat-unrelated' },
          'Now ship it',
        ),
      ).toBeNull();
    },
  );

  it('leaves the files as they are when the loss cannot be recorded, and still starts', async () => {
    const before = storeAt('store-unrepaired');
    await before.put(scope, { API_TOKEN: CANARY });
    const folder = join(dir, 'store-unrepaired');
    const saved = join(folder, 'chat-secrets.json');
    const forgotten = join(folder, 'chat-secrets-forgotten.json');
    const startsUnrepaired = async (): Promise<void> => {
      const started = storeAt('store-unrepaired');
      await started.ensureLoaded();
      expect(started.isDamaged()).toBe(true);
      expect(existsSync(join(folder, 'secret-file-paths.json'))).toBe(true);
    };
    writeFileSync(saved, '{ not json');
    await startsUnrepaired();
    expect(readFileSync(saved, 'utf8')).toBe('{ not json');
    rmSync(saved);
    writeFileSync(forgotten, '{ not json');
    const fileList = readFileSync(
      join(folder, 'secret-file-paths.json'),
      'utf8',
    );
    mockReportContainedFailure.mockClear();
    await startsUnrepaired();
    expect(readFileSync(forgotten, 'utf8')).toBe('{ not json');
    expect(readFileSync(join(folder, 'secret-file-paths.json'), 'utf8')).toBe(
      fileList,
    );
    expect(existsSync(saved)).toBe(false);
    expect(mockReportContainedFailure.mock.calls).toEqual([
      [
        'agent-secrets.lost-store-repair',
        expect.objectContaining({
          message: 'Unreadable record of lost chat secrets',
        }),
      ],
    ]);
    rmSync(forgotten);
    mockFailNextSync = dir;
    mockReportContainedFailure.mockClear();
    await startsUnrepaired();
    expect(mockFailNextSync).toBeUndefined();
    expect(existsSync(forgotten)).toBe(false);
    expect(mockReportContainedFailure).toHaveBeenCalledWith(
      'agent-secrets.lost-store-repair',
      expect.objectContaining({ message: 'EIO' }),
    );
  });

  const STORE_FILE = 'chat-secrets.json';
  const FILE_LIST = 'secret-file-paths.json';
  const CLOSE_RECORD = 'chat-secret-replacements.json';
  it.each<{
    when: string;
    history?: Array<'save' | 'restart' | 'clear' | 'clear, sync fails'>;
    pendingClose?: true;
    deleted?: string[];
    failing?: string;
    undoFails?: 'removal' | 'sync';
    left: string[];
    names?: string[];
  }>([
    { when: 'nothing was ever saved', left: [] },
    {
      when: 'nothing was ever saved and the cleanup cannot be synced',
      undoFails: 'sync',
      left: [],
    },
    {
      when: 'nothing was ever saved and the file list cannot be removed',
      undoFails: 'removal',
      left: [FILE_LIST],
    },
    {
      when: 'the last secret was cleared',
      history: ['save', 'clear'],
      left: [],
    },
    {
      when: 'the last secret was cleared but that could not be synced',
      history: ['save', 'clear, sync fails'],
      left: [],
    },
    {
      when: 'nothing was ever saved and an earlier close cannot be recorded',
      pendingClose: true,
      failing: CLOSE_RECORD,
      left: [],
    },
    {
      when: 'a secret is saved',
      history: ['save'],
      left: [STORE_FILE, FILE_LIST],
      names: ['API_TOKEN'],
    },
    {
      when: 'the store was deleted',
      history: ['save'],
      deleted: [STORE_FILE],
      left: [FILE_LIST],
    },
    {
      when: 'both files were deleted after a save',
      history: ['save'],
      deleted: [STORE_FILE, FILE_LIST],
      left: [FILE_LIST],
    },
    {
      when: 'both files were deleted after a restart',
      history: ['save', 'restart'],
      deleted: [STORE_FILE, FILE_LIST],
      left: [FILE_LIST],
    },
    {
      when: 'both files were deleted and an earlier close cannot be recorded',
      history: ['save', 'restart'],
      pendingClose: true,
      deleted: [STORE_FILE, FILE_LIST],
      failing: CLOSE_RECORD,
      left: [FILE_LIST],
    },
  ])(
    'a save that fails leaves a lost store only if there was something to lose: $when',
    async ({
      when,
      history = [],
      pendingClose,
      deleted = [],
      failing = STORE_FILE,
      undoFails,
      left,
      names = [],
    }) => {
      const name = `failed-save-${when.replaceAll(/\W+/g, '-')}`;
      const folder = join(dir, name);
      if (pendingClose) {
        const journal = join(folder, CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
        mkdirSync(dirname(journal), { recursive: true });
        const closed = {
          ...scope,
          closeId: 'close-1',
          committed: true,
          receipt: { commandId: 'close', fingerprint: 'bound' },
        };
        writeFileSync(
          journal,
          JSON.stringify({ version: 1, pending: [closed] }),
        );
      }
      const start = async (): Promise<ChatSecretStore> => {
        const started = storeAt(name, pendingClose ? { dataRoot: folder } : {});
        await started.ensureLoaded();
        return started;
      };
      const closeRecord = (): string | undefined =>
        existsSync(join(folder, CLOSE_RECORD))
          ? readFileSync(join(folder, CLOSE_RECORD), 'utf8')
          : undefined;
      let store = await start();
      for (const step of history) {
        if (step === 'save') await store.put(scope, { API_TOKEN: CANARY });
        else if (step === 'restart') store = await start();
        else if (step === 'clear') await store.endChat(scope);
        else {
          mockFailNextSync = folder;
          await expect(store.endChat(scope)).rejects.toThrow('EIO');
        }
      }
      const recorded = closeRecord();
      const removalFails = undoFails === 'removal';
      for (const attempt of removalFails ? ['first'] : ['first', 'second']) {
        for (const file of deleted) rmSync(join(folder, file), { force: true });
        mockFailNextWrite = join(folder, failing);
        if (undoFails === 'sync') mockFailNextSync = folder;
        const removal = jest.spyOn(fs, 'rm');
        if (removalFails) removal.mockRejectedValueOnce(new Error('EBUSY'));
        mockReportContainedFailure.mockClear();
        await expect(store.put(scope, { LATER: CANARY })).rejects.toThrow(
          'ENOSPC',
        );
        if (removalFails)
          expect(removal.mock.calls).toEqual([
            [join(folder, FILE_LIST), { force: true }],
          ]);
        removal.mockRestore();
        expect([mockFailNextWrite, mockFailNextSync]).toEqual([
          undefined,
          undefined,
        ]);
        expect([
          attempt,
          [STORE_FILE, FILE_LIST].filter((file) =>
            existsSync(join(folder, file)),
          ),
        ]).toEqual([attempt, left]);
        expect(
          undoFails === 'sync' ? mockSyncedFiles.get(folder) : [],
        ).not.toContain(FILE_LIST);
        expect(mockReportContainedFailure.mock.calls).toEqual(
          undoFails
            ? [
                [
                  'agent-secrets.failed-save-undo',
                  expect.objectContaining({
                    message: removalFails ? 'EBUSY' : 'EIO',
                  }),
                ],
              ]
            : [],
        );
      }
      expect(closeRecord()).toBe(recorded);

      const restarted = await start();
      expect(restarted.isDamaged()).toBe(left.length === 1);
      expect(await restarted.listNames(scope)).toEqual(names);
      await restarted.put(scope, { LATER: CANARY });
      expect(
        pendingClose
          ? await restarted.endChat(scope, undefined, 'close-1')
          : [],
      ).toEqual([]);
      const last = await start();
      expect(last.isDamaged()).toBe(false);
      expect(await last.listNames(scope)).toEqual([...names, 'LATER']);
    },
  );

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
    expect(damaged.valuesForgotten(scope)).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    const restarted = storeAt('lost-replaced', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(scope)).toBe(true);
    expect(await secretSafePromptSuggestion(scope, 'Now ship it')).toBeNull();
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
    now += CHAT_SECRET_TTL_MS + 1;
    expect(damaged.valuesForgotten(owner)).toBe(true);
    expect(await secretSafePromptSuggestion(owner, 'Now ship it')).toBeNull();
    const restarted = storeAt('lost-taken', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(restarted.valuesForgotten(owner)).toBe(true);
  });

  it('withholds from another computer what every chat from before a lost store printed, and every copy, after the store is repaired (CAN-9776)', async () => {
    let now = 5_000_000;
    const before = storeAt('paired-loss', { now: () => now });
    await before.put(scope, { API_TOKEN: CANARY });
    writeFileSync(join(dir, 'paired-loss', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('paired-loss', { now: () => now });
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    const lines = { lines: [`token ${CANARY}`] };
    const other = { ...scope, chatId: 'chat-other' };
    const old = { createdAt: now - 1 };
    expect(
      await secretSafeAgentTranscript(lines, undefined, asked(other, old)),
    ).toEqual({ lines: [] });
    await damaged.put(scope, { OTHER: OTHER_CANARY });
    expect(damaged.isDamaged()).toBe(false);
    now += CHAT_SECRET_TTL_MS * 2;
    const repaired = storeAt('paired-loss', { now: () => now });
    setChatSecretStoreForTests(repaired);
    await repaired.ensureLoaded();
    expect(repaired.valuesForgotten(other)).toBe(false);
    const after = { createdAt: now };
    for (const chat of [
      asked(other, old),
      asked(other, { createdAt: Number.NaN }),
      asked(other, { ...after, chatIds: ['chat-first'] }),
      asked(other, { ...after, incomplete: true }),
    ])
      expect(await secretSafeAgentTranscript(lines, undefined, chat)).toEqual({
        lines: [],
      });
    expect(
      await secretSafeAgentTranscript(lines, undefined, asked(other, after)),
    ).toEqual(lines);
  });

  it("hides a saved value in every text of a workflow run's summary for another computer, and answers null when it can't (CAN-9776)", async () => {
    const values = storeAt('paired-run');
    setChatSecretStoreForTests(values);
    await values.put(scope, { API_TOKEN: CANARY });
    const served = (): Promise<boolean> => Promise.resolve(true);
    const summary = (text: string, cut = text): unknown => ({
      runId: 'wf_abc123',
      taskId: text,
      status: 'completed',
      workflowName: text,
      summary: text,
      phases: [{ title: text, detail: text }],
      agents: [
        {
          index: 1,
          label: text,
          phaseIndex: 0,
          phaseTitle: text,
          agentId: 'a1',
          agentType: text,
          model: text,
          state: 'done',
          lastToolName: text,
          lastToolSummary: cut,
          promptPreview: cut,
          resultPreview: cut,
          tokens: 12,
          error: cut,
        },
      ],
      result: cut,
      startedAt: 1,
    });
    const hidden = '[secret:API_TOKEN]';
    expect(
      await secretSafeWorkflowRun(
        summary(`use ${CANARY} now.`),
        served,
        asked(scope),
      ),
    ).toEqual(summary(`use ${hidden} now.`));
    const half = CANARY.slice(0, CANARY.length - 3);
    for (const mark of ['', '\u2026', '...'])
      expect(
        await secretSafeWorkflowRun(
          summary('plain.', `use ${half}${mark}`),
          served,
          asked(scope),
        ),
      ).toEqual(summary('plain.', `use ${mark}`));
    const plain = summary('plain.');
    expect(await secretSafeWorkflowRun(plain, served, asked(scope))).toEqual(
      plain,
    );
    expect(await secretSafeWorkflowRun(null, served, asked(scope))).toBeNull();
    const refused: Array<[() => Promise<boolean>, PairedReadChat]> = [
      [(): Promise<boolean> => Promise.resolve(false), asked(scope)],
      [served, { request: scope, copies: () => Promise.resolve(null) }],
      [served, asked({})],
    ];
    for (const [stillServed, chat] of refused)
      expect(await secretSafeWorkflowRun(plain, stillServed, chat)).toBeNull();
    await values.put(scope, { PIN: '123' });
    expect(await secretSafeWorkflowRun(plain, served, asked(scope))).toBeNull();
    await values.endChat(scope);
    expect(await secretSafeWorkflowRun(plain, served, asked(scope))).toBeNull();
    const elsewhere = { ...scope, worktreeId: 'moved', chatId: 'chat-moved' };
    expect(
      await secretSafeWorkflowRun(plain, served, asked(elsewhere)),
    ).toEqual(plain);
    expect(
      await secretSafeWorkflowRun(
        plain,
        served,
        asked(elsewhere, { chatIds: [scope.chatId] }),
      ),
    ).toBeNull();
  });

  describe("an agent's label in a workflow run's summary (CAN-9776)", () => {
    const labelled = (...labels: string[]): unknown => ({
      runId: 'wf_abc123',
      status: 'completed',
      agents: labels.map((label, index) => ({
        index,
        label,
        agentId: `a${index}`,
        state: 'done',
      })),
    });
    const shown = async (...labels: string[]): Promise<unknown> => {
      const values = storeAt('paired-label');
      setChatSecretStoreForTests(values);
      await values.put(scope, { API_TOKEN: CANARY });
      return secretSafeWorkflowRun(
        labelled(...labels),
        () => Promise.resolve(true),
        asked(scope),
      );
    };

    it('keeps no part of a saved value that a 60-character label ends inside', async () => {
      const before = Array.from({ length: CANARY.length - 1 }, (_, index) =>
        'Check it with '.padEnd(59 - index, '.'),
      );
      const cut = before.map((text) =>
        `${text}${CANARY} and report`.slice(0, 60),
      );
      expect(cut.every((label) => !label.includes(CANARY))).toBe(true);
      expect(await shown(...cut)).toEqual(labelled(...before));
    });

    it('leaves an ordinary label as it is', async () => {
      const labels = [
        'Review the deploy script',
        'Check every changed file for missing tests, then report them',
        'plain.',
      ];
      expect(await shown(...labels)).toEqual(labelled(...labels));
    });
  });

  it('dates a session-only loss by when it happened, so a restart does not reopen the window', async () => {
    let now = 1_000_000;
    const session = storeAt('session', { now: () => now });
    setChatSecretStoreForTests(session);
    const memory = { ...scope, chatId: 'chat-memory' };
    await session.put(memory, { API_TOKEN: CANARY }, { sessionOnly: true });
    now += CHAT_SECRET_TTL_MS + 1;
    await session.sweepExpired();
    const lostAt = now;
    const unrelated = { ...scope, chatId: 'chat-unrelated' };
    expect(await secretSafePromptSuggestion(memory, 'Now ship it')).toBeNull();
    expect(
      await secretSafePromptSuggestion(unrelated, 'Now ship it'),
    ).toBeNull();
    now += CHAT_SECRET_TTL_MS + 1;
    await session.put(unrelated, { OTHER: OTHER_CANARY });
    const restarted = storeAt('session', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    expect(
      JSON.parse(
        readFileSync(
          join(dir, 'session', 'chat-secrets-forgotten.json'),
          'utf8',
        ),
      ),
    ).toEqual({
      version: 1,
      datedLosses: true,
      records: [{ scope: memory, at: lostAt }],
    });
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
    registerFileViewHandlers();
    await expect(readFileView('.env.damaged')).rejects.toThrow(
      SECRET_VIEW_HIDDEN_NOTICE,
    );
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
    await damaged.put(scope, { API_TOKEN: 'canary-provided-again' });
    expect(damaged.isDamaged()).toBe(false);
    expect(damaged.secretFileValuesLost(file)).toBe(true);
    expect(
      await secretSafeAgentTranscript({ lines: ['deploy with a lost value'] }),
    ).toEqual({ lines: [] });
    const again = await call('run_with_secrets', {
      command: 'true',
      env: { TOKEN: 'API_TOKEN' },
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('values that were lost');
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
    await values.put(scope, { PIN: '123' });
    expect(await secretSafeAgentTranscript({ lines: ['pin 123'] })).toEqual({
      lines: [],
    });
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
    expect(
      await secretSafeTaskOutput(
        page(['Q=', '-----END TEST KEY-----', 'done']),
      ),
    ).toEqual({ status: 'not_found' });
    expect(
      await secretSafeTaskOutput(page(['key:', ...key.split('\n')])),
    ).toEqual({ status: 'not_found' });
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
    for (const printed of [
      `${wrap(encoded, 76)}\n`,
      wrap(`export T=${encoded} done`, 23),
      wrap(encoded, 64, '\r\n'),
    ]) {
      expect(shows(printed)).toBe(true);
      const view = await redactSecretView(printed);
      expect(view).toContain('[secret:API_TOKEN]');
      expect(shows(view)).toBe(false);
      expect(await textHolds(printed)).toBe(true);
    }
    const other = wrap(
      Buffer.from('an unrelated payload, '.repeat(8)).toString('base64'),
      76,
    );
    expect(await redactSecretView(other)).toBe(other);
    expect(await cutView(`log:\n${wrap(encoded, 40).slice(0, 60)}`)).toBe(
      'log:\n',
    );
    expect(
      await cutView(`log:\n${wrap(encoded, 64, '\r\n').slice(0, 65)}`),
    ).toBe('log:\n');
    expect(await cutView(`log: "${encoded.slice(0, 60)}\\`)).toBe('log: "');
    expect(await cutView(`log:\n${wrap(encoded, 76)}\nQUJD`)).toBe(
      'log:\n[secret:API_TOKEN]',
    );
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
    const pem =
      'canary-pem-head\nQUJDREVGR0hJSktMTU5PUFFSU1RV\nV1hZWjAxMjM0NTY3ODk';
    await values.put(scope, { API_TOKEN: value, PEM_KEY: pem });
    const page = await cutView(`key: ${pem}\nQUJDREVGR0hJSktM`);
    expect(page).toBe('key: ');
    await values.put(scope, {
      API_TOKEN: value,
      SPLICE_KEY: 'QRSTuvwx.splice-tail',
    });
    expect(
      await redactSecretView(
        `${encoded.slice(0, 42)}\n${encoded.slice(42)}QRST\nuvwx.splice-tail\n`,
      ),
    ).toBe('[secret:API_TOKEN][secret:SPLICE_KEY]\n');
    const long = 'QUJD'.repeat(50_000);
    expect(await redactSecretView(`${long}\nx`)).toBe(`${long}\nx`);
    const dense = `${'\n'.repeat(100_000)}${'a\n'.repeat(50_000)}x y\nz`;
    expect(await redactSecretView(dense)).toBe(dense);
    expect(await textHolds(dense)).toBe(false);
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
    await values.put(scope, { MULTI: 'abcdefghij\nxyz\nklmnopqrst' });
    expect(await redactSecretView('see:\nabcdefghij\nxyz\nklmnopqrst\n')).toBe(
      'see:\n[secret:MULTI]\n',
    );
    const spanning = 'key = abcd\nij\nefgh';
    await values.put(scope, { API_TOKEN: value, MULTI: spanning });
    const beside = await redactSecretView(
      `${spanning}\n${wrap(encoded, 76)}\n`,
    );
    expect(beside).toBe('[secret:MULTI][secret:API_TOKEN]\n');
    await values.put(scope, { API_TOKEN: value, N_KEY: 'nkey-value-1234' });
    expect(
      await redactSecretView(`${wrap(encoded, 76)}\\nkey-value-1234\n`),
    ).toBe('[secret:N_KEY][secret:API_TOKEN]\n');
    await values.put(scope, { API_TOKEN: value });
    const runs = 'a b\n'.repeat(5_000);
    expect(await redactSecretView(`${runs}.\n${wrap(encoded, 76)}\n`)).toBe(
      `${runs}.\n[secret:API_TOKEN]\n`,
    );
    expect(await textHolds(`${runs}.\n${wrap(encoded, 76)}\n`)).toBe(true);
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
    git(
      root,
      'check-ignore',
      '-q',
      '--no-index',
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
    const daemonPreview = jest
      .spyOn(pathPreviewRoute, 'readPathPreviewOnDaemon')
      .mockImplementation((params) => readFilesystemPathPreview(params));
    const event = { sender: { id: 1 } };
    const content: unknown = await handlers.get(IPC_CHANNELS.fileReadContent)?.(
      event,
      { absolutePath: file },
    );
    const preview: unknown = await handlers.get(IPC_CHANNELS.fileReadPreview)?.(
      event,
      { absolutePath: file },
    );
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
    writeFileSync(
      join(root, 'cut.txt'),
      `${'x'.repeat(2048 - 10)}${CANARY}${'y'.repeat(2048)}`,
    );
    const cut: unknown = await handlers.get(IPC_CHANNELS.fileReadPreview)?.(
      event,
      { absolutePath: join(root, 'cut.txt') },
    );
    expect(cut).toMatchObject({ kind: 'text', truncated: true });
    expect((cut as FilePreviewResponse).content).not.toContain(
      CANARY.slice(0, 10),
    );
    expect(daemonPreview).toHaveBeenCalledTimes(3);
    daemonPreview.mockRestore();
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
    for (const event of out) expectNoCanary(JSON.stringify(event));
    for (const event of out.slice(0, 3))
      expect(deltaText(event)).not.toContain('canary-7f3e');
    expect(out.map(deltaText).join('')).toBe(
      'token=[secret:API_TOKEN] and pin [secret:PIN].',
    );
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
    const main = run(backstop, [
      {
        type: 'assistant',
        parent_tool_use_id: null,
        canopy_turn_user_message_id: `turn-${SHORT_CANARY}-1`,
        message: { id: 'm-1', content: [{ type: 'text', text: 'hi' }] },
      },
    ]);
    expect(main).toHaveLength(1);
    expect(
      (main[0] as { canopy_turn_user_message_id: string })
        .canopy_turn_user_message_id,
    ).toBe(`turn-${SHORT_CANARY}-1`);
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
    let released = '';
    for (let index = 0; index < 2000; index++)
      released += redactor.push('ab'.repeat(64));
    expect(released).not.toContain('abab');
    expect(redactor.takeHeld()).toBe('[secret:RUN]');
    const short = new SecretValueRedactor({ RUN: 'abab' });
    short.push('x abababab');
    expect(short.takeHeld()).toContain('abab');
  });

  it('withholds the rest of a stream whose overflowed open match meets a value change', async () => {
    await store.put(scope, { RUN: 'abab' });
    const backstop = new ChatSecretStorageBackstop(scope, root);
    const before = run(backstop, [delta(`x ${'ab'.repeat(40_000)}`, 0, 'a')]);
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
    expect(out.transcript[0]?.text).toBe('counted [secret:COUNT]');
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
    setChatSecretStoreForTests(storeAt('unread'));
    take(delta('more', 0, 'b'));
    take(delta(`pin ${CANARY.slice(0, 10)}`, 1, 'c'));
    setChatSecretStoreForTests(store);
    take(delta(`${CANARY.slice(12)} end`, 0, 'd'));
    take(delta(`${CANARY.slice(10)} end`, 1, 'e'));
    take(stop(0));
    take(stop(1));
    const joined = out.map(deltaText).join('');
    expect(joined).not.toContain(CANARY.slice(12));
    expect(joined).not.toContain(CANARY.slice(10));
    expectNoCanary(JSON.stringify(out));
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
    expect(result.refused).toBe('values_unreadable');
    expect(result.events).toEqual([]);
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
    expect(
      backstop.apply({ type: 'system', subtype: 'status', note: CANARY })
        .events,
    ).toEqual([]);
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
    expect(
      new ChatSecretStorageBackstop(scope, root).apply({
        type: 'canopy_delegation',
        title: `About ${CANARY}`,
      }).events,
    ).toEqual([]);
  });
});

describe('storage backstop refused census', () => {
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

  function decisions(data: Record<string, unknown>): unknown[] {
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
      expect(result).toBeInstanceOf(Error);
      expectNoCanary(String(result));
      expect(getFileBrowserRoots).toHaveBeenCalledTimes(1);
    },
  );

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
    for (const relativePath of links) {
      const response = await readScoped({ fileRootId: 'repo', relativePath });
      expect(response.content).toBe("API_TOKEN='[secret:API_TOKEN]'\n");
    }

    writeFileSync(join(dir, 'store', 'chat-secrets.json'), '{ not json');
    const damaged = storeAt('store');
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.secretFileValuesLost(real)).toBe(true);
    for (const relativePath of links)
      await expect(
        readScoped({ fileRootId: 'repo', relativePath }),
      ).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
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
    for (let offset = 0; offset < payload.length;) {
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
  const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(3)}x9Y8z7`;
  const INPUT = JSON.stringify({
    command: `echo ${TOKEN} | gh auth login --with-token`,
    description: 'Log in',
  });
  const TOKEN_AT = INPUT.indexOf(TOKEN);
  const CHAT_EVENT = 'chat:event';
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
    const chats = createChatStateServiceFixture({
      ownershipRows: IN_PROCESS_CHAT_ROWS,
    });
    resetChatStateServiceForTests(chats.service);
    try {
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

      const { messages } = await projectClaudeTranscriptFile(transcriptPath);
      expectMasked(messages);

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
      expect(
        JSON.stringify(
          parseAgentTranscriptLines([JSON.stringify(log[3])], 'claude'),
        ),
      ).toContain(TOKEN);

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
    const OWN_TOKEN = `ghp_${'q7W8r9T0y1'.repeat(3)}u2I3o4`;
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
      const masked = turnEvents('<redacted>');
      const read = (raw: boolean): unknown[] =>
        stored
          .filter((text) => text.includes('"method":') === raw)
          .flatMap((text) => text.trim().split('\n'))
          .map((line): unknown => JSON.parse(line));
      expect(read(true)).toEqual(masked);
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

describe('next prompt suggestions and forgotten values', () => {
  const offered = 'Now ship it';
  const cowork: ChatSecretScope = {
    projectId: 'project-cowork',
    worktreeId: 'entry-1',
    chatId: 'chat-entry-1',
  };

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

  it('withholds it in the chat whose values were forgotten, and for seven days in chats of its checkout and its moved id', async () => {
    let now = 1_000_000;
    const timed = storeAt('suggestion-checkout', { now: () => now });
    setChatSecretStoreForTests(timed);
    await timed.put(scope, { API_TOKEN: CANARY });
    await timed.put(cowork, { OTHER: OTHER_CANARY });
    await timed.endChat(scope);
    await timed.endChat(cowork);
    expect(await secretSafePromptSuggestion(scope, offered)).toBeNull();
    expect(await secretSafePromptSuggestion(cowork, offered)).toBeNull();
    const reached: ChatSecretScope[] = [
      { ...scope, chatId: 'chat-fork' },
      { ...scope, worktreeId: 'worktree-moved' },
      { ...cowork, worktreeId: 'entry-2', chatId: 'chat-entry-2' },
    ];
    for (const chat of reached)
      expect(await secretSafePromptSuggestion(chat, offered)).toBeNull();
    const restarted = storeAt('suggestion-checkout', { now: () => now });
    setChatSecretStoreForTests(restarted);
    await restarted.ensureLoaded();
    for (const chat of [scope, ...reached])
      expect(await secretSafePromptSuggestion(chat, offered)).toBeNull();
    now += CHAT_SECRET_TTL_MS + 1;
    for (const chat of reached)
      expect(await secretSafePromptSuggestion(chat, offered)).toBe(offered);
    expect(await secretSafePromptSuggestion(scope, offered)).toBeNull();
    expect(await secretSafePromptSuggestion(cowork, offered)).toBeNull();
  });

  it('offers it in chats outside the checkout: another worktree of a code project, another project, the Orchestrator and a Bot', async () => {
    const now = 1_000_000;
    const timed = storeAt('suggestion-elsewhere', { now: () => now });
    setChatSecretStoreForTests(timed);
    await timed.put(scope, { API_TOKEN: CANARY });
    await timed.endChat(scope);
    expect(await secretSafePromptSuggestion(scope, offered)).toBeNull();
    const others: ChatSecretScope[] = [
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-sibling' },
      { projectId: 'project-2', worktreeId: 'worktree-2', chatId: 'chat-2' },
      { ...cowork, chatId: 'chat-cowork' },
      { projectId: 'app-advisor', worktreeId: 'global', chatId: 'advisor' },
      {
        projectId: 'bot--01jqz8x9y0abcdefghjkmnpqrs',
        worktreeId: 'home',
        chatId: 'bot-chat',
      },
    ];
    for (const chat of others)
      expect(await secretSafePromptSuggestion(chat, offered)).toBe(offered);
    const advisor = {
      projectId: 'app-advisor',
      worktreeId: 'global',
      chatId: 'advisor',
    };
    await timed.put(advisor, { OTHER: OTHER_CANARY });
    await timed.endChat(advisor);
    expect(await secretSafePromptSuggestion(advisor, offered)).toBeNull();
    expect(
      await secretSafePromptSuggestion(
        { projectId: 'project-2', worktreeId: 'worktree-2', chatId: 'chat-2' },
        offered,
      ),
    ).toBe(offered);
    expect(
      await secretSafePromptSuggestion(
        { ...advisor, worktreeId: 'other', chatId: 'advisor-2' },
        offered,
      ),
    ).toBeNull();
  });

  it('matches a loss kept under the legacy Cowork scope to its Cowork project', async () => {
    let now = 1_000_000;
    const timed = storeAt('suggestion-legacy', { now: () => now });
    setChatSecretStoreForTests(timed);
    const legacy: ChatSecretScope = {
      projectId: 'standalone-chat',
      worktreeId: 'project-cowork',
      chatId: 'chat-legacy',
    };
    await timed.put(legacy, { API_TOKEN: CANARY });
    await timed.endChat(legacy);
    expect(await secretSafePromptSuggestion(cowork, offered)).toBeNull();
    expect(
      await secretSafePromptSuggestion(
        {
          projectId: 'standalone-chat',
          worktreeId: 'cowork-other',
          chatId: 'chat-elsewhere',
        },
        offered,
      ),
    ).toBe(offered);
    now += CHAT_SECRET_TTL_MS + 1;
    expect(await secretSafePromptSuggestion(cowork, offered)).toBe(offered);
  });

  it('withholds it in its checkout while a held chat keeps a retired value past its expiry', async () => {
    let now = 1_000_000;
    const timed = storeAt('suggestion-retired', { now: () => now });
    setChatSecretStoreForTests(timed);
    await timed.put(scope, { API_TOKEN: CANARY });
    now += CHAT_SECRET_TTL_MS / 2;
    await timed.put(scope, { API_TOKEN: 'canary-replacement-value' });
    const fork = { ...scope, chatId: 'chat-fork' };
    const sibling = { ...scope, worktreeId: 'worktree-2', chatId: 'chat-2' };
    expect(await secretSafePromptSuggestion(fork, offered)).toBe(offered);
    now += CHAT_SECRET_TTL_MS / 2 + 1;
    expect(await secretSafePromptSuggestion(fork, offered)).toBeNull();
    expect(await secretSafePromptSuggestion(sibling, offered)).toBe(offered);
  });

  it('withholds it in every chat for seven days after a damaged store lost values it cannot attribute', async () => {
    let now = 1_000_000;
    const before = storeAt('suggestion-damaged', { now: () => now });
    await before.put(scope, { API_TOKEN: CANARY });
    writeFileSync(
      join(dir, 'suggestion-damaged', 'chat-secrets.json'),
      '{ not json',
    );
    const damaged = storeAt('suggestion-damaged', { now: () => now });
    setChatSecretStoreForTests(damaged);
    await damaged.ensureLoaded();
    expect(damaged.isDamaged()).toBe(true);
    const unrelated: ChatSecretScope = {
      projectId: 'project-2',
      worktreeId: 'worktree-2',
      chatId: 'chat-unrelated',
    };
    expect(await secretSafePromptSuggestion(unrelated, offered)).toBeNull();
    await damaged.put(
      { ...scope, chatId: 'chat-repair' },
      { FRESH: 'canary-repair-value' },
    );
    expect(damaged.isDamaged()).toBe(false);
    expect(await secretSafePromptSuggestion(unrelated, offered)).toBeNull();
    expect(await secretSafePromptSuggestion(scope, offered)).toBeNull();
    now += CHAT_SECRET_TTL_MS + 1;
    expect(await secretSafePromptSuggestion(unrelated, offered)).toBe(offered);
    expect(await secretSafePromptSuggestion(scope, offered)).toBe(offered);
  });

  it('still withholds a suggestion that repeats a held value', async () => {
    const now = 1_000_000;
    const held = storeAt('suggestion-repeats', { now: () => now });
    setChatSecretStoreForTests(held);
    const holder = { ...scope, chatId: 'chat-holder' };
    await held.put(holder, { API_TOKEN: CANARY });
    await held.put(scope, { OTHER: OTHER_CANARY });
    await held.endChat(scope);
    const unrelated: ChatSecretScope = {
      projectId: 'project-2',
      worktreeId: 'worktree-2',
      chatId: 'chat-unrelated',
    };
    expect(await secretSafePromptSuggestion(unrelated, offered)).toBe(offered);
    expect(
      await secretSafePromptSuggestion(unrelated, `deploy with ${CANARY}`),
    ).toBeNull();
  });

  it("loads an earlier release's lineage records and ignores them", async () => {
    const now = 1_000_000;
    const folder = join(dir, 'suggestion-earlier');
    const earlier = storeAt('suggestion-earlier', { now: () => now });
    await earlier.put(scope, { API_TOKEN: CANARY });
    const file = join(folder, 'chat-secrets.json');
    const written = readFileSync(file, 'utf8');
    const stamped = written.replace(
      '{"version":1,',
      '{"version":1,"lineage":1,',
    );
    expect(stamped).not.toBe(written);
    writeFileSync(file, stamped);
    writeFileSync(
      join(folder, 'chat-secrets-forgotten.json'),
      `${JSON.stringify({
        version: 1,
        datedLosses: true,
        records: [
          {
            scope: { ...scope, chatId: 'chat-lost' },
            at: now - CHAT_SECRET_TTL_MS - 1,
            lineage: 1,
            given: 1,
          },
        ],
      })}\n`,
    );
    writeFileSync(join(folder, 'chat-secrets-lineage.json'), '{ not json');
    const upgraded = storeAt('suggestion-earlier', { now: () => now });
    setChatSecretStoreForTests(upgraded);
    await upgraded.ensureLoaded();
    expect(upgraded.isDamaged()).toBe(false);
    expect(upgraded.valuesForgotten({ ...scope, chatId: 'chat-lost' })).toBe(
      true,
    );
    expect(
      await secretSafePromptSuggestion(
        { ...scope, chatId: 'chat-lost' },
        offered,
      ),
    ).toBeNull();
    expect(await secretSafePromptSuggestion(scope, offered)).toBe(offered);
    expect(
      await secretSafePromptSuggestion(scope, `deploy with ${CANARY}`),
    ).toBeNull();
  });
});

describe('attachment pictures of workflow chats (CAN-9908)', () => {
  it('never reach a renderer relay before their secret screen', () => {
    for (const mode of [
      'authority',
      'replica',
      'delegated-execution',
      'read-only',
      'owner',
    ] as const)
      for (const surface of RENDERER_RELAY_SURFACES)
        expect(
          relayAllows(
            surface,
            'query',
            'core.chat.attachmentPreview.bytes',
            mode,
          ),
        ).toBe(false);
  });

  it('shows what core-daemon opened for the selected owner, screens it, and reads nothing itself when core-daemon refuses', async () => {
    const worktreeId = 'wf-01234567-89ab-4def-8123-456789abcdef';
    const name = '01234567-89ab-4cde-8f01-23456789abcd.cwfblob';
    const picture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const personal: WorkspaceContext = { kind: 'personal' };
    let selected: WorkspaceContext = personal;
    let revision = 1;
    let answer = (): Buffer => picture;
    let tellAccount = (): Promise<unknown> => Promise.resolve();
    const asked: unknown[] = [];
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve(personal),
      selectedOwner: () => Promise.resolve(selected),
    });
    setWorkflowScopeSelectedOwnerReader(
      () => selected,
      () => revision,
    );
    const runtime = createDesktopRuntime({
      shutdownTimeoutMs: 1_000,
      chatAttachmentPreviewRoute: {
        route: () => 'daemon',
        daemon: async ({ scope: chat, messageId, path }, attempt) => {
          attempt.markReached();
          asked.push({ chat, messageId, path });
          const bytes = await Promise.resolve(answer());
          return {
            mediaType: 'image/png',
            data: bytes.toString('base64'),
            byteLength: bytes.byteLength,
          };
        },
        tellAccount: () => tellAccount(),
      },
    });
    registerFilePreviewHandlers(runtime, () => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.chat.read'],
    }));
    const read = async (
      chatWorktreeId = worktreeId,
      folder = worktreeId,
    ): Promise<unknown> =>
      await handlers.get(IPC_CHANNELS.fileReadPreview)?.(
        { sender: { id: 1 } },
        {
          absolutePath: join(
            getWorkflowAssistantAttachmentsDir(),
            folder,
            name,
          ),
          workflowAttachment: {
            worktreeId: chatWorktreeId,
            chatId: 'chat-1',
            messageId: 'message-1',
          },
        },
      );
    const refused = {
      payload: { code: 'core.chat.attachmentPreview.read.refused' as const },
    };
    const refuse =
      (
        payload: ConstructorParameters<typeof CanopyClientError>[0],
      ): (() => never) =>
      () => {
        throw new CanopyClientError(payload);
      };
    try {
      await expect(read()).resolves.toMatchObject({
        kind: 'image',
        content: `data:image/png;base64,${picture.toString('base64')}`,
      });
      expect(asked).toEqual([
        {
          chat: {
            workspaceId: PIPELINE_EDITOR_PROJECT_ID,
            worktreeId,
            chatId: 'chat-1',
          },
          messageId: 'message-1',
          path: name,
        },
      ]);

      answer = (): Buffer => Buffer.concat([picture, Buffer.from(CANARY)]);
      await expect(read()).rejects.toMatchObject(refused);
      answer = (): Buffer => {
        revision += 1;
        return picture;
      };
      await expect(read()).rejects.toMatchObject(refused);
      answer = refuse({
        kind: 'failed_precondition',
        code: refused.payload.code,
        message: 'The attachment file cannot be read.',
        retry: { kind: 'never' },
      });
      await expect(read()).rejects.toMatchObject(refused);
      const unknownAccount = refuse({
        kind: 'unavailable',
        message: 'The selected organization is not known yet.',
        retry: { kind: 'same_request' },
      });
      answer = unknownAccount;
      tellAccount = async (): Promise<void> => {
        await new Promise((resolve) => setImmediate(resolve));
        answer = (): Buffer => picture;
      };
      await expect(read()).resolves.toEqual({ kind: 'busy' });
      await expect(read()).resolves.toMatchObject({ kind: 'image' });
      answer = unknownAccount;
      const unanswered = jest.fn(() => new Promise<void>(() => undefined));
      tellAccount = unanswered;
      await expect(read()).resolves.toEqual({ kind: 'busy' });
      await expect(read()).resolves.toEqual({ kind: 'busy' });
      expect(unanswered).toHaveBeenCalledTimes(1);
      const now = performance.now.bind(performance);
      const later = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => now() + 60_000);
      tellAccount = async (): Promise<void> => {
        await new Promise((resolve) => setImmediate(resolve));
        answer = (): Buffer => picture;
      };
      try {
        await expect(read()).resolves.toEqual({ kind: 'busy' });
        await expect(read()).resolves.toMatchObject({
          kind: 'image',
          sizeBytes: picture.byteLength,
        });
      } finally {
        later.mockRestore();
      }

      asked.length = 0;
      answer = (): Buffer => picture;
      await expect(
        read(worktreeId, 'wf-11234567-89ab-4def-8123-456789abcdef'),
      ).rejects.toMatchObject(refused);
      await expect(read('main')).rejects.toBeInstanceOf(
        WorkflowChatScopeAccessError,
      );
      selected = {
        kind: 'organization',
        organizationId: '6e20ec28-4080-4a6f-b8c8-236654fa4783',
      };
      await expect(read()).rejects.toMatchObject(refused);
      expect(asked).toEqual([]);
    } finally {
      setWorkflowScopeSelectedOwnerReader(null);
      setWorkflowScopeOwnerSourcesForTesting(null);
      await runtime.shutdown();
    }
  });
});
