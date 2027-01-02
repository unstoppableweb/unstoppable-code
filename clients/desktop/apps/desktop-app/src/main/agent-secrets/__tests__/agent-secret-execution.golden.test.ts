import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  WRITE_SECRETS_FILE_WARNING,
  type RunWithSecretsResult,
} from '@canopy/agent-actions';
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
import { CanopyClientError } from '@canopy/core-client';
import { readFilesystemDocumentBytesChunk } from '@canopy/core-runtime/node';
import {
  SECRET_FILE_READ_REDIRECT,
  secretFileReadRedirectFor,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  getOrCreateRoutedSession,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import { CHAT_CLOSE_PENDING_REVOCATIONS_FILE } from '@canopy/core-runtime/node/chat/archive-effects';
import {
  terminalImportedMessages,
  type PersistedChatTab,
} from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import { storedAttachmentDigest } from '@canopy/core-runtime/node/chat/stored-attachments';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import {
  DELEGATION_SNAPSHOT,
  DELEGATION_TRANSCRIPT,
  refusedCensus,
  refusedProjection,
  type Fields,
} from '@canopy/desktop-shared/node/agent-secrets/refused-projection';
import type * as SessionManager from '@canopy/desktop-shared/node/agent/session/session-manager';
import { getOrCreateSession } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { stopRunningSecretCommands } from '@canopy/desktop-shared/node/lib/running-secret-commands';
import { ToolInputEventRedactor } from '@canopy/desktop-shared/node/lib/tool-input-event-redaction';
import {
  IPC_CHANNELS,
  initClaudeModels,
  isAiCreditsNoBillingSourceEventData,
  isAiCreditsRoutingStatusEventData,
  isAiCreditsUsageLimitEventData,
  isNoBillingSourceErrorEventData,
  isSetAutoArchiveRequestedEventData,
  type FileContentResponse,
} from '@canopy/desktop-shared/types';
import {
  projectCodexRuntimeEvent,
  type CodexRuntimeEvent,
} from '@canopy/execution-engine/node/codex-runtime/thread-handle';
import { isCanopyAuthFailureEventData } from '@canopy/protocol/auth-recovery';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import { RemoteControlFileReadRangeReplySchema } from '@canopy/protocol/remote-control/file-read-range';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { AgentInterfacePort } from '../../agents/agent-interface-port';
import { DelegationChildNormalizer } from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';
import { DelegationTranscriptRecorder } from '@canopy/core-runtime/node/chat/delegation-streaming/transcript-recorder';
import { requestChatApproval } from '../../approvals/approval-session-registry';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  hideForDaemonTurn,
} from '../../approvals/daemon-turn-requests';
import { answerDaemonAgentSecrets } from '../../canopy-runtime/daemon-agent-secrets';
import * as terminalTranscriptRoute from '../../canopy-runtime/daemon-chat-terminal-transcript-route';
import * as chatReads from '../../canopy-runtime/daemon-chat-route';
import * as chatSessions from '../../canopy-runtime/daemon-chat-session';
import * as pathPreviewRoute from '../../canopy-runtime/daemon-path-preview-route';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  RENDERER_RELAY_SURFACES,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  executeCanopyInjectedTool,
  type CanopyInjectedToolRuntime,
} from '../../canopy-tools/core';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import { projectClaudeTranscriptFile } from '../../external-projects/chat-projection';
import { syncClaudeTerminalTranscript } from '../../integration/claude-terminal-transcript-sync';
import { registerFilePreviewHandlers } from '../../ipc/file-preview';
import type * as AtomicFile from '../../lib/atomic-file';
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
import { getFileBrowserRoots } from '../../lib/file-browser-roots';
import { startObservedHelperTask } from '../../lib/helper-observed-task';
import { getWorkflowAssistantAttachmentsDir } from '../../lib/paths';
import type * as ResolveWorktree from '../../lib/resolve-worktree';
import { resolveWorktreeCwd } from '../../lib/resolve-worktree';
import {
  observeWebContentsSends,
  sendToWebContents,
} from '../../lib/web-contents-send';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import { canopyRouteFixtures } from '../../mcp/__tests__/helpers/canopy-route-fixtures';
import { McpHttpProxyService } from '../../mcp/http-proxy-service';
import { getObservabilityService } from '../../observability';
import * as attachments from '../../pipeline-editor/workflow-attachments';
import * as workflowAccess from '../../pipeline-editor/workflow-scope-access';
import {
  secretSafeAgentTranscript,
  secretSafeTaskOutput,
  secretSafeWorkflowRun,
  type PairedReadChat,
} from '../../remote-control/host/agent-transcript-secrets';
import * as bridges from '../../remote-control/host/bridge-window';
import {
  CHAT_SECRET_TTL_MS as WEEK,
  ChatSecretStore,
  getChatSecretStore,
  setChatSecretStoreForTests,
  type ChatSecretScope,
} from '../chat-secret-store';
import { isRunWithSecretsSupported } from '../feature-gate';
import { writePrivateFileAtomically } from '../private-file';
import { secretSafePromptSuggestion } from '../prompt-suggestion';
import * as secretRequests from '../request-secrets';
import { SECRET_STORE_DAMAGED_MESSAGE } from '../secret-tool-host';
import { agentSecretUseTools } from '../secret-tool-runtime';
import { secretsFileText } from '../secrets-file-format';
import { ChatSecretStorageBackstop } from '../storage-redaction';
import {
  SECRET_VIEW_HIDDEN_NOTICE,
  SecretViewHiddenError,
  SecretViewUnavailableError,
  redactSecretView,
  secretSafeView,
  secretViewFileHoldsSecrets,
  type SecretView,
} from '../view-redaction';
import {
  resetWriteSecretsFileApprovalsForTests,
  secretsFileWriteQueue,
} from '../write-secrets-file';
import type {
  DaemonDocumentBytesRoute,
  DocumentBytesReadOutcome,
} from '../../canopy-runtime/daemon-document-bytes-route';

const containing = (text: string): unknown => expect.stringContaining(text);

const handlers = new Map<
  string,
  (event: unknown, request: unknown) => unknown
>();
const mockSavedSettings = jest.fn<Promise<unknown>, []>();
jest.mock('../../canopy-runtime/daemon-chat-hosted-turn-settings', () => ({
  readHostedTurnSettings: (): Promise<unknown> => mockSavedSettings(),
}));
const mockReported = jest.fn<void, [string, unknown]>();
jest.mock('../../observability/contained-failure-reporter', () => ({
  reportContainedFailure: (source: string, error: unknown): void =>
    mockReported(source, error),
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: () => unknown): void => {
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
    resolveWorktreeCwd: jest.fn(actual.resolveWorktreeCwd),
  };
});
jest.mock('../../lib/git-executable', () => ({
  getResolvedGitExecutableForSpawn: jest.fn(() => Promise.resolve('git')),
}));
const mockWrites: Array<{ path: string; durable: boolean }> = [];
const mockSyncs: string[] = [];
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
      mockWrites.push({
        path: String(args[0]),
        durable: args[2]?.durable === true,
      });
      if (args[0] !== mockFailNextWrite)
        return actual.writeFileAtomically(...args);
      mockFailNextWrite = undefined;
      return Promise.reject(new Error('ENOSPC'));
    },
    syncDirectory: (path: string): Promise<void> => {
      mockSyncs.push(path);
      mockSyncedFiles.set(path, readdirSync(path));
      if (path !== mockFailNextSync) return actual.syncDirectory(path);
      mockFailNextSync = undefined;
      return Promise.reject(new Error('EIO'));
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
jest.mock('@canopy/desktop-shared/node/agent/session/session-manager', () => {
  const actual = jest.requireActual<typeof SessionManager>(
    '@canopy/desktop-shared/node/agent/session/session-manager',
  );
  const getOrCreateSession = jest.fn(actual.getOrCreateSession);
  return new Proxy(actual, {
    get: (target, name): unknown =>
      name === 'getOrCreateSession'
        ? getOrCreateSession
        : (Reflect.get(target, name) as unknown),
  });
});

const CANARY = 'canary-7f3e1b29-secret-value';
const PIN = 'cnr5x';
const QUOTED = 'canary-it\'s-a-"quoted"-value';
const PEM = 'canary-pem-line-1\ncanary-pem-line-2';
const TOKEN = '[secret:API_TOKEN]';
const HIDDEN_FILE = `API_TOKEN='${TOKEN}'\n`;
const scope: ChatSecretScope = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const chat = (chatId: string): ChatSecretScope => ({ ...scope, chatId });
const worktree = { projectId: scope.projectId, worktreeId: scope.worktreeId };
const stopTurn = jest.fn();

let dir: string;
let root: string;
let store: ChatSecretStore;
let opened: ChatSecretStore[] = [];
let audits: jest.SpiedFunction<ChatSecretStore['audit']>;
let clock: number;

const inRoot = (...names: string[]): string =>
  join(realpathSync(root), ...names);
const put = (name: string, text: string): string => {
  mkdirSync(dirname(inRoot(name)), { recursive: true });
  writeFileSync(inRoot(name), text);
  return inRoot(name);
};
const text = (path: string): string => readFileSync(path, 'utf8');
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function forms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  return [
    value,
    bytes.toString('base64'),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('base64url'),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    encodeURIComponent(value),
  ];
}
function expectNoCanary(shown: unknown): void {
  const all = typeof shown === 'string' ? shown : JSON.stringify(shown);
  for (const value of [CANARY, PIN, QUOTED].flatMap(forms))
    expect(all).not.toContain(value);
}

const flip = (bytes: Buffer): Buffer =>
  Buffer.from(bytes.map((byte): number => byte ^ 0x5a));
const encryption = {
  available: (): boolean => true,
  encrypt: (value: string): Buffer => flip(Buffer.from(value, 'utf8')),
  decrypt: (sealed: Buffer): string => flip(sealed).toString('utf8'),
};
const noSecureStorage = { ...encryption, available: (): boolean => false };
const unreadable = (...values: string[]): typeof encryption => ({
  ...encryption,
  decrypt: (sealed): string => {
    const value = encryption.decrypt(sealed);
    if (!values.length || values.includes(value)) throw new Error('wrong key');
    return value;
  },
});
function open(
  name = 'store',
  options: Partial<ConstructorParameters<typeof ChatSecretStore>[0]> = {},
): ChatSecretStore {
  const made = new ChatSecretStore({
    filePath: (): string => join(dir, name, 'chat-secrets.json'),
    auditFilePath: (): string => join(dir, name, 'audit.jsonl'),
    encryption,
    now: (): number => clock,
    ...options,
  });
  opened.push(made);
  setChatSecretStoreForTests(made);
  return made;
}
async function reopen(
  ...args: Parameters<typeof open>
): Promise<ChatSecretStore> {
  const made = open(...args);
  await made.ensureLoaded();
  return made;
}
const damage = (name = 'store'): Promise<ChatSecretStore> => {
  writeFileSync(join(dir, name, 'chat-secrets.json'), '{ not json');
  return reopen(name);
};

function whileDeciding(
  change: () => unknown = () => undefined,
  outcome: Awaited<ReturnType<typeof requestChatApproval>> = {
    decision: 'allow',
  },
): void {
  jest.mocked(requestChatApproval).mockImplementation(async (...args) => {
    args[4].onAwaitingUser?.();
    await change();
    return outcome;
  });
}

const RunAnswerSchema = z.object({
  exitCode: z.number().nullable(),
  signal: z.string().optional(),
  timedOut: z.boolean().optional(),
  stdout: z.string(),
  stderr: z.string(),
  redactions: z.number(),
  missing: z.array(z.string()).optional(),
}) satisfies z.ZodType<RunWithSecretsResult>;
type Called = Partial<RunWithSecretsResult> & {
  text: string;
  isError: boolean;
};
async function use(
  tool: 'run_with_secrets' | 'write_secrets_file',
  args: unknown,
  as: ChatSecretScope,
): Promise<Called> {
  const tools: Pick<
    CanopyInjectedToolRuntime,
    'runWithSecrets' | 'writeSecretsFile'
  > = agentSecretUseTools({ scope: as, root, agentName: 'Claude', stopTurn });
  const { text: answer, isError = false } = await executeCanopyInjectedTool(
    tool,
    args,
    standIn<CanopyInjectedToolRuntime>(tools),
    { toolUseId: 'tool-1' },
  );
  return {
    ...(isError ? {} : RunAnswerSchema.partial().parse(JSON.parse(answer))),
    text: answer,
    isError,
  };
}
const run = (command: string, extra = {}, as = scope): Promise<Called> =>
  use('run_with_secrets', { command, env: { T: 'API_TOKEN' }, ...extra }, as);
const write = (
  path: string,
  entries: Record<string, string> = { API_TOKEN: 'API_TOKEN' },
  extra = {},
  as = scope,
): Promise<Called> =>
  use('write_secrets_file', { path, format: 'dotenv', entries, ...extra }, as);

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args],
    { cwd, encoding: 'utf8' },
  );
const track = (name: string): void => {
  put(name, 'PUBLIC=1\n');
  git(root, 'add', name);
};

function secretFileReadRedirect(
  filePath: unknown,
  cwd: string | undefined,
): Promise<string | null> {
  return secretFileReadRedirectFor(
    async (path) => {
      const store = getChatSecretStore();
      await store.ensureLoaded();
      return store.isSecretFile(path);
    },
    filePath,
    cwd,
  );
}

const withheld = async (view: SecretView): Promise<string> => {
  try {
    await secretSafeView(view);
    return 'shown';
  } catch (error) {
    if (error instanceof SecretViewHiddenError) return 'hidden';
    if (error instanceof SecretViewUnavailableError) return 'unavailable';
    throw error;
  }
};
const cutView = async (shown: string): Promise<string> =>
  (await secretSafeView({ kind: 'text', text: shown, cut: true })).text;
const page = (lines: string[]): Record<string, unknown> => ({
  status: 'ok',
  lines,
  nextOffset: 64,
  reset: false,
  truncated: false,
  done: true,
});
const suggested = async (to: ChatSecretScope): Promise<boolean> =>
  (await secretSafePromptSuggestion(to, 'Now ship it')) !== null;
const pairedRead = (
  of: object,
  copies: Partial<Awaited<ReturnType<PairedReadChat['copies']>>> = {},
): PairedReadChat => ({
  request: of,
  copies: () =>
    Promise.resolve({
      chatIds: [],
      createdAt: 0,
      incomplete: false,
      ...copies,
    }),
});
const outputServed = async (
  of?: object,
  copies?: Parameters<typeof pairedRead>[1],
): Promise<boolean> => {
  const transcript = { lines: ['ok'] };
  const from = of && pairedRead(of, copies);
  const served = await secretSafeTaskOutput(page(['ok']), undefined, from);
  const read = await secretSafeAgentTranscript(transcript, undefined, from);
  const kept = JSON.stringify(served) === JSON.stringify(page(['ok']));
  expect(served).toEqual(kept ? page(['ok']) : { status: 'not_found' });
  expect(read).toEqual(kept ? transcript : { lines: [] });
  return kept;
};

const rootsOf = (
  path = realpathSync(root),
  repoId = 'repo',
): Awaited<ReturnType<typeof getFileBrowserRoots>> => {
  const fileRoot = {
    repoId,
    repoName: repoId,
    absolutePath: path,
    rootKind: 'git-repo' as const,
    gitAware: true,
    excludedDescendantRoots: [],
  };
  return { roots: [fileRoot], rootMap: new Map([[repoId, fileRoot]]) };
};
type Runtime = Parameters<typeof registerFilePreviewHandlers>[0];
type SaveFile = Runtime['saveTextFileForLegacyIpc'];
const saveFile = jest.fn<ReturnType<SaveFile>, Parameters<SaveFile>>((save) => {
  writeFileSync(save.realPath, save.content);
  const sizeBytes = Buffer.byteLength(save.content);
  return Promise.resolve({ sizeBytes, modifiedAtMs: clock });
});
function serveFiles(
  runtime: Runtime = createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
): void {
  jest.mocked(getFileBrowserRoots).mockResolvedValue(rootsOf());
  registerFilePreviewHandlers(
    { ...runtime, saveTextFileForLegacyIpc: saveFile },
    () => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['worker.filesystem.read', 'core.chat.read'],
    }),
  );
}
const read = async (
  file: object,
  channel: string = IPC_CHANNELS.fileReadContent,
): Promise<FileContentResponse> =>
  standIn<FileContentResponse>(
    Object.assign(
      {},
      await handlers.get(channel)?.({ sender: { id: 1 } }, file),
    ),
  );

beforeEach(async () => {
  audits = jest.spyOn(ChatSecretStore.prototype, 'audit');
  jest.clearAllMocks();
  opened = [];
  resetWriteSecretsFileApprovalsForTests();
  resetDesktopExecutionSecretsForTests();
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agent-secret-use-'));
  root = join(dir, 'worktree');
  mkdirSync(root);
  git(root, 'init', '-q');
  clock = Date.now();
  store = open();
  await store.put(scope, { API_TOKEN: CANARY, PIN, QUOTED });
  whileDeciding();
});
afterEach(async () => {
  await Promise.allSettled([
    ...audits.mock.results.map((result): unknown => result.value),
    ...opened.map((made) => made.ensureLoaded()),
  ]);
  audits.mockRestore();
  setChatSecretStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('running a command with secrets', () => {
  const pid = (name: string): number => Number(text(inRoot(name)).trim());
  const BEGIN = ': > begun';
  const WAIT = `${BEGIN}; until [ -e given ]; do sleep 0.05; done`;
  async function begun(): Promise<void> {
    for (let tries = 0; tries < 400 && !existsSync(inRoot('begun')); tries += 1)
      await delay(20);
    expect(existsSync(inRoot('begun'))).toBe(true);
  }
  async function exited(process_: number, ms = 5_000): Promise<boolean> {
    const stat = `/proc/${process_}/stat`;
    for (const deadline = Date.now() + ms; Date.now() < deadline;) {
      try {
        process.kill(process_, 0);
        if (existsSync(stat) && /\) Z [^)]*$/.test(text(stat))) return true;
      } catch (error) {
        const code: unknown = Reflect.get(Object(error), 'code');
        if (code === 'ESRCH' || code === 'ENOENT') return true;
        throw error;
      }
      await delay(100);
    }
    return false;
  }

  it('hands over only the named secrets, through the environment and stdin, hides every echo and records the use without values', async () => {
    mkdirSync(inRoot('sub'));
    const command =
      'printf "%s\\n" "$T" "$CODE"; printf %s "$T" | base64; printf %s "$T" | od -An -tx1 | tr -d " \\n"; echo; read -r line; printf "stdin:%s\\n" "$line"; env | grep -c canary; pwd; printf "len:%s\\n" "${#T}" >&2';
    const result = await run(command, {
      env: { T: 'API_TOKEN', CODE: 'PIN' },
      stdin: 'API_TOKEN',
      cwd: 'sub',
    });
    expect(result).toMatchObject({
      isError: false,
      exitCode: 0,
      stdout: `${TOKEN}\n[secret:PIN]\n${TOKEN}\n${TOKEN}\nstdin:${TOKEN}\n1\n${inRoot('sub')}\n`,
      stderr: `len:${CANARY.length}\n`,
      redactions: 5,
    });
    expect(requestChatApproval).toHaveBeenCalledTimes(1);
    const asked = jest.mocked(requestChatApproval).mock.calls[0];
    const secretNames = ['API_TOKEN', 'PIN'];
    expect(asked).toMatchObject([
      scope.projectId,
      scope.worktreeId,
      scope.chatId,
      { kind: 'agent-secret-use', tool: 'RunWithSecrets', secretNames },
      { details: { kind: 'agent-secret-use', command, secretNames } },
    ]);
    const audit = text(join(dir, 'store', 'audit.jsonl'));
    expect(audit).toContain('"event":"used"');
    expect(audit).toMatch(/"commandDigest":"[0-9a-f]{64}"/);
    expect(audit).not.toContain('printf');
    expectNoCanary([asked, audit, result.text]);
  });

  it("asks nobody and runs nothing for a secret this chat doesn't hold, even one another chat holds", async () => {
    const answers = [
      await run('touch ran', { env: { T: 'API_TOKEN', DB: 'DATABASE_URL' } }),
      await run('touch ran', {}, chat('chat-2')),
    ];
    expect(answers).toMatchObject([
      { exitCode: null, stdout: '', missing: ['DATABASE_URL'] },
      { exitCode: null, stdout: '', missing: ['API_TOKEN'] },
    ]);
    expect(existsSync(inRoot('ran'))).toBe(false);
    expect(requestChatApproval).not.toHaveBeenCalled();
  });

  it.each<[string, string, number, () => unknown, object?]>([
    [
      'the person denies it',
      'denied',
      1,
      (): void =>
        whileDeciding(undefined, { decision: 'deny', message: 'Not now' }),
    ],
    [
      'the chat is stopped while the person decides',
      'stopped',
      1,
      (): void => whileDeciding(() => stopRunningSecretCommands(scope)),
    ],
    [
      'a command could leave processes behind (Windows)',
      'capability_unavailable',
      0,
      (): jest.MockedFunctionDeep<() => boolean> =>
        jest.mocked(isRunWithSecretsSupported).mockReturnValueOnce(false),
    ],
    [
      'its folder is a link out of the worktree',
      'outside this worktree',
      0,
      (): void => symlinkSync(dir, inRoot('escape')),
      { cwd: 'escape' },
    ],
    [
      'its folder is above the worktree',
      'cwd',
      0,
      (): undefined => undefined,
      { cwd: '../x' },
    ],
    [
      "a value the chat holds can't be read back to hide it",
      "can't be read back",
      1,
      (): ChatSecretStore => open('store', { encryption: unreadable(PIN) }),
    ],
    [
      "a value the chat gave up can't be read back to hide it",
      "can't be read back",
      1,
      async (): Promise<void> => {
        await store.remove(scope, ['PIN']);
        open('store', { encryption: unreadable(PIN) });
      },
    ],
    [
      'the store is damaged',
      SECRET_STORE_DAMAGED_MESSAGE,
      0,
      (): Promise<ChatSecretStore> => damage('store'),
    ],
  ])(
    'runs nothing when %s',
    async (_case, reason, asked, prepare, ...extra) => {
      await prepare();
      const result = await run(
        `touch ${JSON.stringify(inRoot('ran'))}`,
        ...extra,
      );
      expect(result.isError).toBe(true);
      expect(result.text).toContain(reason);
      expect(existsSync(inRoot('ran'))).toBe(false);
      expect(requestChatApproval).toHaveBeenCalledTimes(asked);
    },
  );

  it('ends the turn only when the person picks Deny and stop', async () => {
    for (const [stop, times] of [
      [false, 0],
      [true, 1],
    ] as const) {
      whileDeciding(undefined, { decision: 'deny', stopTurn: stop });
      expect((await run('true')).isError).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopTurn).toHaveBeenCalledTimes(times);
    }
  });

  it('asks every time unless the chat has Full access, whatever rules are saved', () => {
    const rules = {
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
    expect(
      (['ask', 'auto', 'full-access'] as const).map(
        (mode) =>
          evaluateApproval(
            {
              kind: 'agent-secret-use',
              tool: 'RunWithSecrets',
              secretNames: ['API_TOKEN'],
            },
            { mode, rules },
          ).outcome,
      ),
    ).toEqual(['prompt', 'prompt', 'allow']);
  });

  it('ends every process of a command that runs too long, and answers even when one that got away holds its output', async () => {
    const escape = `require('fs').writeFileSync('away', String(require('child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }).pid))`;
    const started = Date.now();
    const result = await run(
      `sleep 30 & echo $! > child; bash -c 'trap "" TERM; sleep 30' > /dev/null 2>&1 & echo $! > stubborn; ${JSON.stringify(process.execPath)} -e ${JSON.stringify(escape)}; wait`,
      { timeoutMs: 2_000 },
    );
    try {
      expect(result).toMatchObject({ exitCode: null, timedOut: true });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await exited(pid('child'))).toBe(true);
      expect(await exited(pid('stubborn'), 8_000)).toBe(true);
    } finally {
      process.kill(pid('away'), 'SIGKILL');
    }
  }, 30_000);

  it("ends what a command left running when it exits, and a running command with the chat's Stop", async () => {
    const started = Date.now();
    const left = await run('sleep 20 & echo $! > left', { timeoutMs: 30_000 });
    expect(left.exitCode).toBe(0);
    expect(await exited(pid('left'))).toBe(true);
    const running = run(`${BEGIN}; sleep 30`);
    await begun();
    stopRunningSecretCommands(scope);
    expect(await running).toMatchObject({ isError: false, exitCode: null });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('hides values the chat was given while the command ran, matched against its original output', async () => {
    const extended = `${CANARY}-extended-77`;
    const crossing = 'canary-crossing-cut-5d2f';
    const late = 'canary-late-value-9c1e';
    put('late', `${late}\n${extended}\n`);
    put('crossing', crossing);
    const running = run(
      `${WAIT}; cat late; { head -c 14990 /dev/zero | tr '\\0' x; cat crossing; head -c 20000 /dev/zero | tr '\\0' y; } >&2`,
    );
    await begun();
    await store.put(scope, { EXTENDED: extended, CROSS: crossing, LATE: late });
    put('given', '');
    const { stdout, stderr, redactions } = await running;
    expect(stdout).toBe('[secret:LATE]\n[secret:EXTENDED]\n');
    expect(redactions).toBe(3);
    expect(stderr).toContain('xxx');
    for (const piece of [crossing.slice(0, 6), crossing.slice(-6)])
      expect(stderr).not.toContain(piece);
  }, 15_000);

  it.each([
    [
      "a value given meanwhile can't be read back",
      'cat late; cat late >&2',
      'canary-late-unreadable-41b',
    ],
    [
      'it is too long to check again',
      "head -c 1100000 /dev/zero | tr '\\0' z; head -c 1100000 /dev/zero | tr '\\0' z >&2",
      'canary-late-readable',
    ],
  ])(
    'withholds the output when %s',
    async (_case, command, late) => {
      put('late', `${late}\n`);
      const held = open('store', {
        encryption: unreadable('canary-late-unreadable-41b'),
      });
      const running = run(`${WAIT}; ${command}`);
      await begun();
      await held.put(scope, { LATE: late });
      put('given', '');
      const result = await running;
      expect(result.stdout).toContain('Output withheld');
      expect(result.stderr).toContain('Output withheld');
      expect(result.text).not.toContain(late);
    },
    15_000,
  );

  it.each([
    [
      'RunWithSecrets',
      { command: 'touch done.env', env: { T: 'API_TOKEN' } },
    ] as const,
    [
      'WriteSecretsFile',
      {
        path: 'done.env',
        format: 'dotenv',
        entries: { API_TOKEN: 'API_TOKEN' },
      },
    ] as const,
  ])(
    '%s does nothing when the agent disconnects while the person decides',
    async (name, args) => {
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
      const { port } = z.object({ port: z.number() }).parse(probe.address());
      await new Promise((done) => probe.close(done));
      const service = new McpHttpProxyService();
      await service.ensureStarted(port);
      try {
        const base = canopyRouteFixtures().find(
          (route) => route.sessionKey === 'k-native-sdk-full',
        );
        if (!base) throw new Error('No main-server route fixture.');
        const route = {
          ...base,
          ...scope,
          sessionKey: 'k-secret-run',
          providerType: 'claude' as const,
          secretRequests: true,
          cwd: root,
        };
        await service.registerCanopyWorktreeSessionRoute(route);
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        const call = request(
          service.getCanopyWorktreeMcpUrl(route.sessionKey),
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              authorization: `Bearer ${route.authToken}`,
              'content-length': Buffer.byteLength(body),
            },
          },
        );
        call.on('error', () => undefined);
        const disconnected = new Promise<void>((resolve) => {
          jest.mocked(requestChatApproval).mockImplementation((...asked) => {
            call.destroy();
            return new Promise((decide) =>
              asked[4].signal?.addEventListener('abort', () => {
                decide({ decision: 'allow' });
                resolve();
              }),
            );
          });
        });
        call.end(body);
        await disconnected;
        await delay(500);
        expect(existsSync(inRoot('done.env'))).toBe(false);
      } finally {
        await service.shutdown();
      }
    },
    15_000,
  );

  it('never runs a replaced or revoked value, and still hides it in old files, across a restart', async () => {
    const older = 'canary-older-4c-and-its-tail';
    await store.put(scope, { API_TOKEN: older });
    await store.put(scope, { API_TOKEN: 'canary-older-4c' });
    expect(await store.remove(scope, ['PIN'])).toEqual(['PIN']);
    await store.registerSecretFile(
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-9' },
      put('.env.other', 'canary-other-entry-2c\n'),
      [{ name: 'OTHER', value: 'canary-other-entry-2c' }],
    );
    put('old.env', `${older} ${CANARY} ${PIN}\n`);
    for (const reader of [store, open()]) {
      setChatSecretStoreForTests(reader);
      const shown = await run(
        'cat old.env .env.other; case "$(cat old.env)" in "$T "*) ;; *) echo "${#T}";; esac',
      );
      expect(shown.stdout).toBe(
        `${TOKEN} ${TOKEN} [secret:PIN]\n[secret:OTHER]\n15\n`,
      );
      expect(await run('true', { env: { CODE: 'PIN' } })).toMatchObject({
        missing: ['PIN'],
      });
    }
    expectNoCanary(text(join(dir, 'store', 'chat-secrets.json')));
  });
});

describe('in a turn the background service runs', () => {
  type Request = Parameters<typeof answerDaemonAgentSecrets>[0];
  type Answer = Awaited<ReturnType<typeof answerDaemonAgentSecrets>>;
  type Use = Extract<Request['call'], { op: 'use' }>;
  const answer = (
    call: Request['call'],
    signal = new AbortController().signal,
  ): Promise<Answer> =>
    answerDaemonAgentSecrets(
      { kind: 'owner.agentSecrets', ...scope, call },
      signal,
    );
  const useIt = (
    tool: Use['tool'],
    input: Use['input'],
    approved?: Use['approved'],
  ): Promise<Answer> =>
    answer({ op: 'use', tool, root, input, ...(approved && { approved }) });
  const command = (line: string): Use['input'] => ({
    command: line,
    env: { TOKEN: 'API_TOKEN' },
  });
  const wanted = async (
    ...args: [Use['tool'], Use['input']]
  ): Promise<NonNullable<Use['approved']>['use']> => {
    const first = await useIt(...args);
    if (first.outcome !== 'approval') throw new Error(first.outcome);
    return first.use;
  };
  const saved = (providerType?: string, unreadable: string[] = []): object => ({
    status: 'read',
    stored: providerType === undefined ? {} : { providerType },
    answered: unreadable.length ? [] : ['providerType'],
    unreadable,
  });
  beforeEach(() => {
    mockSavedSettings.mockReset().mockResolvedValue(saved('claude'));
  });

  it.each(['ask', 'use'] as const)(
    'answers a request to %s secrets only for the provider the chat is saved with',
    async (op) => {
      const send = (
        provider?: Use['provider'],
        signal?: AbortSignal,
      ): Promise<Answer> => {
        const from = provider === undefined ? {} : { provider };
        return answer(
          op === 'ask'
            ? {
                op,
                ...from,
                approvalMode: 'full-access',
                input: { reason: 'Deploy', secrets: [{ name: 'API_TOKEN' }] },
              }
            : {
                op,
                ...from,
                tool: 'RunWithSecrets',
                root,
                input: command('deploy'),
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
      for (const [settings, provider, expected] of [
        [saved(), undefined, accepted],
        [saved(), 'claude', accepted],
        [saved(), 'codex', refused],
        [saved('claude'), 'codex', refused],
        [saved('codex'), 'codex', accepted],
        [saved('codex'), undefined, refused],
        [saved('codex'), 'claude', refused],
        [saved(undefined, ['providerType']), undefined, refused],
        [{ status: 'unread' }, undefined, refused],
      ] as const) {
        mockSavedSettings.mockResolvedValueOnce(settings);
        expect({ settings, provider, got: await send(provider) }).toMatchObject(
          { settings, provider, got: expected },
        );
      }
      expect(await send(undefined, AbortSignal.abort())).toEqual(refused);
    },
  );

  it('runs nothing before the approval, then only what was approved, hides the value and gives back all the output a command may have', async () => {
    const long = `node -e "process.stdout.write('o'.repeat(30000)); process.stderr.write('e'.repeat(30000))"`;
    const line = `touch ran; echo "$TOKEN"`;
    const approved = { use: await wanted('RunWithSecrets', command(line)) };
    expect(approved.use).toEqual({
      tool: 'RunWithSecrets',
      command: line,
      secretNames: ['API_TOKEN'],
    });
    expect(
      await useIt('RunWithSecrets', command('touch ran; echo another'), {
        ...approved,
        byPerson: true,
      }),
    ).toMatchObject({ outcome: 'refused' });
    expect(existsSync(inRoot('ran'))).toBe(false);
    expect(
      await useIt('RunWithSecrets', command(line), {
        ...approved,
        byPerson: true,
      }),
    ).toMatchObject({
      outcome: 'result',
      result: { exitCode: 0, stdout: `${TOKEN}\n` },
    });
    expect(existsSync(inRoot('ran'))).toBe(true);
    expect(
      await useIt('RunWithSecrets', command(long), {
        use: await wanted('RunWithSecrets', command(long)),
        byPerson: true,
      }),
    ).toMatchObject({
      outcome: 'result',
      result: { stdout: 'o'.repeat(30_000), stderr: 'e'.repeat(30_000) },
    });
    expect(
      await useIt('RunWithSecrets', {
        command: 'echo hi',
        env: { TOKEN: 'NOT_HELD' },
      }),
    ).toMatchObject({ outcome: 'result', result: { missing: ['NOT_HELD'] } });
    expect(requestChatApproval).not.toHaveBeenCalled();
  });

  it('hides a saved value in the reason it gives the person, or says why it did not ask', async () => {
    const shown: string[] = [];
    const failures: unknown[] = [];
    const asking = jest
      .spyOn(secretRequests, 'requestSecrets')
      .mockImplementation(async ({ scope: of }, { reason }) => {
        try {
          shown.push(await hideForDaemonTurn(of, reason));
        } catch (error) {
          failures.push(error);
        }
        return { status: 'declined', secrets: [], usage: '' };
      });
    const request = (): Promise<Answer> =>
      answer({
        op: 'ask',
        approvalMode: 'ask',
        input: {
          reason: `Replace ${CANARY} with a new key.`,
          secrets: [{ name: 'API_TOKEN' }],
        },
      });
    try {
      expect(await request()).toMatchObject({ outcome: 'result' });
      expect(shown).toEqual([`Replace ${TOKEN} with a new key.`]);
      expect(failures).toEqual([]);
      open('locked', { readFile: () => Promise.reject(new Error('locked')) });
      expect(await request()).toEqual({
        outcome: 'refused',
        message: DAEMON_TURN_REQUEST_UNHIDDEN,
      });
      expect(shown).toHaveLength(1);
      expect(failures).toMatchObject([
        { message: DAEMON_TURN_REQUEST_UNHIDDEN },
      ]);
    } finally {
      asking.mockRestore();
    }
  });

  it.each([
    ["not when the chat's mode did", '.env.mode', false, 'approval'],
    ['so the next write asks nothing', '.env.person', true, 'result'],
  ])(
    'remembers a file only when the person allowed it, %s',
    async (_case, path, byPerson, again) => {
      const file = {
        path,
        format: 'dotenv',
        entries: { KEY: 'API_TOKEN' },
      } as const;
      const use = await wanted('WriteSecretsFile', file);
      expect(existsSync(inRoot(path))).toBe(false);
      expect(
        await useIt('WriteSecretsFile', file, { use, byPerson }),
      ).toMatchObject({ outcome: 'result', result: { written: ['KEY'] } });
      expect((await useIt('WriteSecretsFile', file)).outcome).toBe(again);
    },
  );
});

describe('writing a secrets file', () => {
  const stagingOf = (name: string): string =>
    `.${name}.0d9b6c1e-3f2a-4b5c-8d7e-1a2b3c4d5e6f.tmp`;
  const exclude = (): string => text(inRoot('.git', 'info', 'exclude'));

  it('merges into a private file kept out of git, and asks once for the same path and secrets', async () => {
    const file = put('.env.local', 'KEEP=1\nAPI_TOKEN=old\n# comment\n');
    const entries = { API_TOKEN: 'API_TOKEN', CODE: 'PIN', QUOTED: 'QUOTED' };
    const result = await write('.env.local', entries);
    expect(JSON.parse(result.text)).toEqual({
      path: '.env.local',
      written: ['API_TOKEN', 'CODE', 'QUOTED'],
      gitExcluded: true,
      warning: WRITE_SECRETS_FILE_WARNING,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(text(file)).toBe(
      `KEEP=1\nAPI_TOKEN='${CANARY}'\n# comment\nCODE='${PIN}'\nQUOTED=\`${QUOTED}\`\n`,
    );
    expect(git(root, 'status', '--porcelain')).toBe('');
    await write('.env.local', entries);
    expect(requestChatApproval).toHaveBeenCalledTimes(1);
    expect(exclude().split('/.env.local\n')).toHaveLength(2);
    await write('.env.local', { CODE: 'PIN' });
    expect(requestChatApproval).toHaveBeenCalledTimes(2);
    const audit = text(join(dir, 'store', 'audit.jsonl'));
    expect(audit).toContain('"tool":"WriteSecretsFile"');
    expectNoCanary(
      audit + JSON.stringify(jest.mocked(requestChatApproval).mock.calls),
    );
  });

  it('never remembers an allow the person did not give themselves', async () => {
    jest.mocked(requestChatApproval).mockResolvedValue({ decision: 'allow' });
    for (const key of ['A', 'B']) await write('full', { [key]: 'API_TOKEN' });
    whileDeciding(undefined, { decision: 'allow', grantedByModeChange: true });
    for (const key of ['A', 'B']) await write('mode', { [key]: 'API_TOKEN' });
    expect(requestChatApproval).toHaveBeenCalledTimes(4);
  });

  it('writes json and raw exactly, says when git ignored the path already, and works outside a repository', async () => {
    put('.gitignore', 'secrets/\n.env\n');
    put('existing.json', '{ "keep": true, "token": "old" }');
    const token = { token: 'API_TOKEN' };
    const json = { format: 'json' };
    await write('existing.json', token, json);
    expect(JSON.parse(text(inRoot('existing.json')))).toEqual({
      keep: true,
      token: CANARY,
    });
    const ignored = [
      await write('secrets/a.json', { ...token, quoted: 'QUOTED' }, json),
      await write('secrets/key.pem', { key: 'QUOTED' }, { format: 'raw' }),
      await write('.env'),
    ];
    for (const { text: answer } of ignored)
      expect(JSON.parse(answer)).toMatchObject({ gitExcluded: false });
    expect(JSON.parse(text(inRoot('secrets/a.json')))).toEqual({
      token: CANARY,
      quoted: QUOTED,
    });
    expect(text(inRoot('secrets/key.pem'))).toBe(QUOTED);
    git(root, 'check-ignore', '-q', '--no-index', stagingOf('.env'));
    expect(exclude()).not.toContain('/.env\n');
    rmSync(inRoot('.git'), { recursive: true });
    const outside = await write('.env.outside');
    expect(JSON.parse(outside.text)).toMatchObject({ gitExcluded: false });
    expect(statSync(inRoot('.env.outside')).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['a b$c"d', 'A=1\nKEY=x\n', `A=1\nKEY='a b$c"d'\n`],
    ["it's", null, "KEY=`it's`\n"],
    ['new', "A=1\nKEY='line one\nline two'\nB=2\n", "A=1\nKEY='new'\nB=2\n"],
    ['new', 'KEY="first \\" line\nsecond line"\nB=2\n', "KEY='new'\nB=2\n"],
    [
      'new',
      "A='one\r\ntwo'\r\nC=1\r\n",
      "A='one\r\ntwo'\r\nC=1\r\nKEY='new'\r\n",
    ],
  ])('sets %j in a .env file and keeps the rest', (value, before, after) => {
    expect(secretsFileText('dotenv', [['KEY', value]], before)).toBe(after);
  });

  it.each<[reason: string, says: string, path: string, prepare: () => unknown]>(
    [
      [
        'git tracks it',
        'tracked by git',
        'app.env',
        (): void => track('app.env'),
      ],
      [
        'git tracks it in other letter case',
        'tracked by git',
        'app.env',
        (): void => track('APP.env'),
      ],
      [
        'git tracks it in a folder whose name ends in a space',
        'tracked by git',
        'app.env',
        (): void => {
          root = join(dir, 'spaced repo ');
          mkdirSync(root);
          git(root, 'init', '-q');
          track('app.env');
        },
      ],
      [
        'git starts tracking it while the person decides',
        'tracked by git',
        'app.env',
        (): void => whileDeciding(() => track('app.env')),
      ],
      [
        "git can't say",
        'repository',
        '.env',
        (): void =>
          writeFileSync(inRoot('.git', 'config'), '[core\nbroken = = =\n'),
      ],
      [
        'its folder is a link out of the worktree',
        'outside this worktree',
        'config/.env',
        (): void =>
          symlinkSync(mkdtempSync(join(dir, 'out-')), inRoot('config')),
      ],
      [
        'its folder becomes a link while the person decides',
        'changed while you decided',
        'config/.env',
        (): void =>
          whileDeciding(() => {
            rmSync(inRoot('config'), { recursive: true });
            symlinkSync(mkdtempSync(join(dir, 'out-')), inRoot('config'));
          }),
      ],
      [
        'it is a link',
        'not a regular file',
        '.env',
        (): void => symlinkSync(put('plain', 'PUBLIC=1\n'), inRoot('.env')),
      ],
      [
        'the person denies it',
        'denied',
        '.env',
        (): void => whileDeciding(undefined, { decision: 'deny' }),
      ],
      [
        'the chat is stopped while the person decides',
        'stopped',
        '.env',
        (): void => whileDeciding(() => stopRunningSecretCommands(scope)),
      ],
      [
        'the chat does not hold the secret',
        "doesn't hold API_TOKEN",
        '.env',
        (): Promise<string[]> => store.remove(scope),
      ],
      [
        'the secret is kept for this session only',
        'API_TOKEN',
        '.env',
        (): Promise<() => Promise<void>> =>
          store.put(scope, { API_TOKEN: CANARY }, { sessionOnly: true }),
      ],
      [
        'the secret becomes session-only while the person decides',
        'for this session only',
        '.env',
        (): void =>
          whileDeciding(() =>
            store.put(scope, { API_TOKEN: CANARY }, { sessionOnly: true }),
          ),
      ],
      [
        'this computer has no secure storage',
        "Secure storage isn't available",
        '.env',
        (): ChatSecretStore => open('memory', { encryption: noSecureStorage }),
      ],
      [
        'the file to merge into is not JSON',
        'not valid JSON',
        'x.json',
        (): string => put('x.json', 'PUBLIC=1\n'),
      ],
      [
        'the value cannot be held exactly',
        'json or raw',
        '.env',
        (): Promise<() => Promise<void>> =>
          store.put(scope, { API_TOKEN: 'canary\r\nvalue' }),
      ],
      [
        'the value holds both quote marks',
        'json or raw',
        '.env',
        (): Promise<() => Promise<void>> =>
          store.put(scope, { API_TOKEN: "canary's `both`" }),
      ],
    ],
  )('writes nothing when %s', async (_case, says, path, prepare) => {
    await prepare();
    const format = path.endsWith('.json') ? 'json' : 'dotenv';
    const result = await write(path, undefined, { format });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(says);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => !/\/\.git\/|\/(?:store|memory)\//.test(file));
    expect(files.length).toBeLessThanOrEqual(1);
    for (const file of files) expect(text(file)).toBe('PUBLIC=1\n');
    if (/tracks|tracking|JSON|is a link$/.test(_case))
      expect(files).toHaveLength(1);
  });

  it('leaves nothing behind when stopped while the file is made private', async () => {
    await expect(
      writePrivateFileAtomically(inRoot('.env'), CANARY, AbortSignal.abort()),
    ).rejects.toBeDefined();
    expect(readdirSync(root)).toEqual(['.git']);
  });

  it('keeps every entry of writes made at once, one file at a time whatever its letter case', async () => {
    await Promise.all(
      ['A', 'B', 'C'].map((key) => write('.env', { [key]: 'API_TOKEN' })),
    );
    for (const key of ['A', 'B', 'C'])
      expect(text(inRoot('.env'))).toContain(`${key}='${CANARY}'`);
    expect(secretsFileWriteQueue(inRoot('.env'))).toBe(
      secretsFileWriteQueue(inRoot('.ENV')),
    );
  });

  it('leaves the file, and its old values hidden, when a replace fails or a merge cannot read it', async () => {
    await write('secrets/creds.env');
    const file = inRoot('secrets/creds.env');
    const before = text(file);
    await store.put(scope, { API_TOKEN: 'canary-replacement-value' });
    for (const [path, mode, extra] of [
      [inRoot('secrets'), 0o500, { mode: 'replace' }],
      [file, 0o000, {}],
    ] as const) {
      const usual = statSync(path).mode;
      chmodSync(path, mode);
      try {
        const failed = await write('secrets/creds.env', undefined, extra);
        expect(failed.isError).toBe(true);
      } finally {
        chmodSync(path, usual);
      }
      expect(text(file)).toBe(before);
      expect(await redactSecretView(before)).toBe(HIDDEN_FILE);
    }
  });

  it('hides everything a file was ever given after its secrets change or go, whichever chat wrote it, across a restart', async () => {
    const other = chat('chat-2');
    for (const [key, value, as] of [
      ['FIRST', CANARY, scope],
      ['SECOND', 'canary-second-chat', other],
      ['THIRD', 'canary-rotated', scope],
    ] as const) {
      await store.put(as, { API_TOKEN: value });
      await write('.env.shared', { [key]: 'API_TOKEN' }, {}, as);
    }
    await store.remove(scope);
    await store.remove(other);
    const file = inRoot('.env.shared');
    const hidden = `FIRST='${TOKEN}'\nSECOND='${TOKEN}'\nTHIRD='${TOKEN}'\n`;
    for (const reader of [store, open()]) {
      setChatSecretStoreForTests(reader);
      expect(await redactSecretView(text(file))).toBe(hidden);
      await reader.put(scope, { API_TOKEN: 'canary-given-later' });
      expect((await run('cat .env.shared')).stdout).toBe(hidden);
      expect(await secretFileReadRedirect(file, undefined)).toBe(
        SECRET_FILE_READ_REDIRECT,
      );
      expect(await secretFileReadRedirect('.env.shared', root)).toBe(
        SECRET_FILE_READ_REDIRECT,
      );
    }
    expect(await secretFileReadRedirect(put('plain', 'x'), root)).toBeNull();
    expect(text(join(dir, 'store', 'chat-secrets.json'))).not.toContain(
      'canary-',
    );
  });

  it('keeps copies, a renamed file and displaced values hidden for seven days, and the file in place for as long as it exists', async () => {
    await write('.env.kept');
    await write('.env.moved');
    copyFileSync(inRoot('.env.kept'), inRoot('copy.txt'));
    await store.put(scope, { API_TOKEN: 'canary-rotated-value-88' });
    await write('.env.kept', undefined, { mode: 'replace' });
    renameSync(inRoot('.env.moved'), inRoot('moved.txt'));
    await store.removeScope(worktree);
    await store.sweepExpired();
    serveFiles();
    const shown = async (): Promise<string[]> =>
      Promise.all(
        ['.env.kept', 'copy.txt', 'moved.txt'].map(
          async (name) => (await read({ absolutePath: inRoot(name) })).content,
        ),
      );
    expect(await shown()).toEqual([HIDDEN_FILE, HIDDEN_FILE, HIDDEN_FILE]);
    expect(
      await secretFileReadRedirect(inRoot('moved.txt'), undefined),
    ).toBeNull();
    clock += WEEK + 1;
    await store.sweepExpired();
    const plain = `API_TOKEN='${CANARY}'\n`;
    expect(await shown()).toEqual([HIDDEN_FILE, plain, plain]);
    rmSync(inRoot('.env.kept'));
    await store.sweepExpired();
    expect(store.isSecretFile(inRoot('.env.kept'))).toBe(false);
    clock += WEEK + 1;
    await store.sweepExpired();
    expect(existsSync(join(dir, 'store', 'chat-secrets.json'))).toBe(false);
    const restarted = await reopen();
    expect(restarted.isSecretFile(inRoot('.env.kept'))).toBe(false);
    expect(restarted.wasEverSecretFile(inRoot('.env.kept'))).toBe(true);
  }, 15_000);

  it("keeps watching a file it can't check, one being written, and a copy a crash left behind", async () => {
    const values = [{ name: 'API_TOKEN', value: CANARY }];
    const watched = async (path: string): Promise<boolean> => {
      await store.sweepExpired();
      return store.isSecretFile(path);
    };
    await write('locked/.env');
    chmodSync(inRoot('locked'), 0o000);
    try {
      expect(await watched(inRoot('locked/.env'))).toBe(true);
    } finally {
      chmodSync(inRoot('locked'), 0o700);
    }
    const pending = inRoot('.env.pending');
    store.beginSecretFileWrite(pending);
    await store.registerSecretFile(scope, pending, values);
    expect(await watched(pending)).toBe(true);
    store.finishSecretFileWrite(pending);
    expect(await watched(pending)).toBe(false);
    const crashed = inRoot('.env.crashed');
    await store.registerSecretFile(scope, crashed, values);
    const staging = put(stagingOf('.env.crashed'), `API_TOKEN='${CANARY}'\n`);
    expect(await watched(staging)).toBe(true);
    expect(await secretFileReadRedirect(staging, undefined)).toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(staging, old, old);
    await store.sweepExpired();
    expect(existsSync(staging)).toBe(false);
    expect(await watched(crashed)).toBe(false);
    expect(existsSync(inRoot('locked/.env'))).toBe(true);
  });

  it('keeps a file marked, and unshown, after a restart when its values were only in memory', async () => {
    const memory = open('memory', { encryption: noSecureStorage });
    const file = put('.env.memory', `API_TOKEN='${CANARY}'\n`);
    await memory.registerSecretFile(scope, file, [
      { name: 'API_TOKEN', value: CANARY },
    ]);
    expectNoCanary(text(join(dir, 'memory', 'chat-secrets.json')));
    open('memory', { encryption: noSecureStorage });
    expect(await secretFileReadRedirect(file, undefined)).toBe(
      SECRET_FILE_READ_REDIRECT,
    );
    await expect(redactSecretView(text(file))).rejects.toBeInstanceOf(
      SecretViewUnavailableError,
    );
  });
});

describe('hiding values in what people and other computers see', () => {
  const wrap = (value: string, width: number, eol = '\n'): string =>
    (value.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol);
  const base64 = (value: string): string =>
    Buffer.from(value).toString('base64');
  const diff = (
    oldValue: string,
    newValue: string,
    extra = {},
  ): SecretView => ({
    kind: 'diff',
    paths: [],
    oldValue,
    newValue,
    truncated: false,
    ...extra,
  });
  const bytes = (value: Uint8Array | string): SecretView => ({
    kind: 'bytes',
    bytes: value,
  });

  it.each<[string, SecretView, string]>([
    ['the old side of a diff', diff(`A=${CANARY}`, 'A=1'), 'hidden'],
    ['the new side of a diff', diff('A=1', `A=${CANARY}`), 'hidden'],
    [
      'a diff that changes another line',
      diff(`A=${CANARY}\nB=1`, `A=${CANARY}\nB=2`),
      'hidden',
    ],
    ['a diff that was cut', diff('A=1', 'A=2', { truncated: true }), 'hidden'],
    [
      'the image of a diff',
      diff('', '', {
        imagePreview: {
          newDataUrl: `data:image/png;base64,${base64(CANARY)}`,
        },
      }),
      'hidden',
    ],
    [
      'a value wrapped as Base64 in a diff',
      diff(wrap(base64(CANARY), 20), ''),
      'hidden',
    ],
    ['another diff', diff('A=1', 'A=2'), 'shown'],
    ['bytes', bytes(Buffer.from(`x${CANARY}`)), 'hidden'],
    ['a data URL', bytes(`data:image/png;base64,${base64(CANARY)}`), 'hidden'],
    [
      'a CRLF copy in bytes',
      bytes(Buffer.from(`x\n${PEM.replace('\n', '\r\n')}\ny`)),
      'hidden',
    ],
    ['other bytes', bytes(base64('harmless image bytes')), 'shown'],
  ])('answers for %s', async (_case, view, answer) => {
    await store.put(scope, { PEM });
    expect(await withheld(view)).toBe(answer);
  });

  it('withholds a diff that holds a value with its trailing space', async () => {
    const spaced = 'canary-trailing-space-6b2 ';
    await store.put(scope, { SPACED: spaced });
    expect(await withheld(diff(`KEY=${spaced}`, 'KEY=other\n'))).toBe('hidden');
  });

  it('masks each value whole in text, and drops the start of one a cut ends inside', async () => {
    const long = `canary-long-${'x'.repeat(3000)}`;
    await store.put(scope, {
      PEM,
      LONG: long,
      WIDE: 'canary-wide-ключ-значение',
      SHORT_KEY: 'canary-prefix',
      LONG_KEY: 'canary-prefix-and-a-longer-tail',
      CRLF_KEY: 'q7\ncanary-crlf-tail',
    });
    await store.put(chat('chat-2'), { OTHER: 'canary-other-chat' });
    await store.registerSecretFile(
      { projectId: 'p-2', worktreeId: 'w-2', chatId: 'chat-9' },
      inRoot('.env.elsewhere'),
      [{ name: 'SHARED', value: 'canary-shared-entry' }],
    );
    for (const [before, after] of [
      [`t ${forms(CANARY).join(' ')} ${PIN}`, undefined],
      ['x canary-other-chat', 'x [secret:OTHER]'],
      ['x canary-shared-entry', 'x [secret:SHARED]'],
      ['a\ncanary-pem-line-2\nb', 'a\n[secret:PEM]\nb'],
      ['a\ncanary-pem\nb', 'a\ncanary-pem\nb'],
      ['x\nq7\r\ncanary-crlf-tail\ny', 'x\n[secret:CRLF_KEY]\ny'],
    ] as const) {
      const shown = await redactSecretView(before);
      expectNoCanary(shown);
      if (after !== undefined) expect(shown).toBe(after);
    }
    const wide = Buffer.from('x canary-wide-ключ');
    for (const [cut, after] of [
      [`a ${CANARY} b ${CANARY.slice(0, 10)}`, `a ${TOKEN} b `],
      [long.slice(0, 2048), ''],
      ['key canary-prefix-and-a-lo', 'key '],
      ['a canary-prefix b canary-prefix-and', 'a [secret:SHORT_KEY] b '],
      [wide.subarray(0, wide.length - 1).toString('utf8'), 'x '],
      ['a\ncanary-pem-line-2\nb\n', 'a\n[secret:PEM]\nb\n'],
    ])
      expect(await cutView(cut ?? '')).toBe(after);
  });

  describe("in a workflow run's summary for another computer", () => {
    const summary = (shown: string, cut = shown): object => ({
      runId: 'wf_abc123',
      taskId: shown,
      status: 'completed',
      workflowName: shown,
      summary: shown,
      phases: [{ title: shown, detail: shown }],
      agents: [
        {
          index: 1,
          label: shown,
          phaseIndex: 0,
          phaseTitle: shown,
          agentId: 'a1',
          agentType: shown,
          model: shown,
          state: 'done',
          lastToolName: shown,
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
    const labelled = (labels: string[]): object => ({
      runId: 'wf_abc123',
      agents: labels.map((label, index) => ({ index, label, state: 'done' })),
    });
    const served = (
      of: unknown,
      from = pairedRead(scope),
      still = true,
    ): Promise<unknown> =>
      secretSafeWorkflowRun(of, () => Promise.resolve(still), from);
    beforeEach(() => open('runs').put(scope, { API_TOKEN: CANARY }));

    it("hides a value in every text, also one a cut ends inside, and answers nothing when it can't", async () => {
      expect(await served(summary(`use ${CANARY} now.`))).toEqual(
        summary(`use ${TOKEN} now.`),
      );
      for (const mark of ['', '\u2026', '...'])
        expect(
          await served(summary('plain.', `use ${CANARY.slice(0, -3)}${mark}`)),
        ).toEqual(summary('plain.', `use ${mark}`));
      const plain = summary('plain.');
      expect(await served(plain)).toEqual(plain);
      const noCopies = {
        request: scope,
        copies: (): Promise<null> => Promise.resolve(null),
      };
      expect([
        await served(null),
        await served(plain, undefined, false),
        await served(plain, noCopies),
        await served(plain, pairedRead({})),
      ]).toEqual([null, null, null, null]);
      const held = await reopen('runs');
      await held.put(scope, { PIN: '123' });
      expect(await served(plain)).toBeNull();
      await held.endChat(scope);
      expect(await served(plain)).toBeNull();
      const moved = { ...chat('chat-moved'), worktreeId: 'moved' };
      expect(await served(plain, pairedRead(moved))).toEqual(plain);
      expect(
        await served(plain, pairedRead(moved, { chatIds: [scope.chatId] })),
      ).toBeNull();
    });

    it('keeps no part of a value a 60-character label ends inside, and leaves an ordinary label as it is', async () => {
      const before = Array.from({ length: CANARY.length - 1 }, (_, index) =>
        'Check it with '.padEnd(59 - index, '.'),
      );
      const cut = before.map((start) => `${start}${CANARY}`.slice(0, 60));
      expect(cut.filter((label) => label.includes(CANARY))).toEqual([]);
      expect(await served(labelled(cut))).toEqual(labelled(before));
      const ordinary = labelled([
        'Review the deploy script',
        'Check every changed file for missing tests, then report them',
        'plain.',
      ]);
      expect(await served(ordinary)).toEqual(ordinary);
    });
  });

  it('masks a value printed as Base64 wrapped over lines, whole or cut, and leaves other text alone', async () => {
    const value =
      'canary-wrapped-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJ';
    const encoded = base64(value);
    const wrapped = wrap(encoded, 76);
    const pem =
      'canary-pem-head\nR0hJSktMTU5PUFFSU1RVV1hZ\nV1hZWjAxMjM0NTY3ODk';
    const spanning = 'key = abcd\nij\nefgh';
    const values = {
      API_TOKEN: value,
      HEAD: pem,
      SPLICE: 'QRSTuvwx.splice-tail',
      MULTI: 'abcdefghij\nxyz\nklmnopqrst',
      SPAN: spanning,
      N_KEY: 'nkey-value-1234',
    };
    await open('wrapped').put(scope, values);
    const unrelated = wrap(base64('an unrelated payload, '.repeat(8)), 76);
    const dense = `${'\n'.repeat(100_000)}${'a\n'.repeat(50_000)}x y\nz`;
    const runs = `${'a b\n'.repeat(5_000)}.\n`;
    const filler = '. '.repeat(32_765);
    for (const [before, after] of [
      [`${wrapped}\n`, `${TOKEN}\n`],
      [wrap(encoded, 64, '\r\n'), TOKEN],
      [`${wrap(base64(pem), 76)}\n`, '[secret:HEAD]\n'],
      [unrelated, unrelated],
      [
        `${encoded.slice(0, 42)}\n${encoded.slice(42)}QRST\nuvwx.splice-tail\n`,
        `${TOKEN}[secret:SPLICE]\n`,
      ],
      ['see:\nabcdefghij\nxyz\nklmnopqrst\n', 'see:\n[secret:MULTI]\n'],
      [`${spanning}\n${wrapped}\n`, `[secret:SPAN]${TOKEN}\n`],
      [`${wrapped}\\nkey-value-1234\n`, `[secret:N_KEY]${TOKEN}\n`],
      [`${runs}${wrapped}\n`, `${runs}${TOKEN}\n`],
      [`${filler}\n${wrapped}`, `${filler}\n${TOKEN}`],
      [`${'QUJD'.repeat(50_000)}\nx`, `${'QUJD'.repeat(50_000)}\nx`],
      [dense, dense],
    ])
      expect((await redactSecretView(before)) === after).toBe(true);
    const inline = await redactSecretView(wrap(`export T=${encoded} done`, 23));
    expect(inline).toContain(TOKEN);
    expect(inline.replace(/\n/g, '')).not.toContain(encoded.slice(0, 60));
    for (const [cut, after] of [
      [`log:\n${wrap(encoded, 40).slice(0, 60)}`, 'log:\n'],
      [`log:\n${wrap(encoded, 64, '\r\n').slice(0, 65)}`, 'log:\n'],
      [`log: "${encoded.slice(0, 60)}\\`, 'log: "'],
      [`log:\n${wrapped}\nQUJD`, `log:\n${TOKEN}`],
      [`key: ${pem}\nR0hJSktMTU5P`, 'key: '],
    ] as const)
      expect(await cutView(cut)).toBe(after);
    const lines = ['', 'T:\t', 'x\u0001'].map((before) =>
      JSON.stringify({ content: before + wrapped }),
    );
    const served = await secretSafeAgentTranscript({ lines });
    expect(
      z
        .object({ lines: z.array(z.string()) })
        .parse(served)
        .lines.map((line): unknown => JSON.parse(line)),
    ).toEqual([
      { content: TOKEN },
      { content: `T:${TOKEN}` },
      { content: `x${TOKEN}` },
    ]);
  });

  it.each<[string, string, string[], string[] | null]>([
    ['whole', 'canary-long', ['t canary-long'], [`t ${TOKEN}`]],
    ['not at all, too short to mask', '123', ['pin 123'], null],
    ['not at all, too short without its CR', '123\r', ['pin 123'], null],
    [
      'not at all, one of its lines too short',
      'canary-line-one\nQ=\ncanary-line-end',
      ['Q=', 'canary-line-end', 'done'],
      null,
    ],
    [
      'line by line',
      'canary-line-one\nQw==\ncanary-line-end',
      ['Qw==', 'canary-line-end'],
      [TOKEN, TOKEN],
    ],
  ])(
    'serves background output to another computer with a value masked: %s',
    async (_case, value, lines, shown) => {
      await open('served').put(scope, { API_TOKEN: value });
      expect(await secretSafeTaskOutput(page(lines))).toEqual(
        shown ? page(shown) : { status: 'not_found' },
      );
      if (value === '123' || shown)
        expect(await secretSafeAgentTranscript({ lines })).toEqual({
          lines: shown ?? [],
        });
    },
  );

  it('withholds a next prompt suggestion that repeats a value another chat holds, in any form, or while one is too short to tell', async () => {
    const inner = 'cert-line-one\ncert-line-two';
    await store.put(chat('chat-2'), {
      LEAD: '  canary-lead-value',
      CERT: `  ${inner}  `,
    });
    for (const repeats of [
      CANARY,
      'canary-lead-value',
      Buffer.from('canary-lead-value').toString('hex'),
      base64(inner),
      `\n${wrap(base64(inner), 8)}`,
      wrap(base64('canary-lead-value'), 8, '\\n'),
    ])
      expect(
        await secretSafePromptSuggestion(scope, `deploy with ${repeats}`),
      ).toBeNull();
    expect(await suggested(scope)).toBe(true);
    for (const tiny of ['abc', '  ab  ']) {
      const held = open(`tiny-${tiny.length}`);
      expect(await suggested(scope)).toBe(true);
      await held.put(chat('chat-2'), { TINY: tiny });
      expect(await suggested(scope)).toBe(false);
    }
  });

  describe('files opened in Canopy', () => {
    const preview = (name: string): Promise<FileContentResponse> =>
      read({ absolutePath: inRoot(name) });
    const save = (name: string, content: string): Promise<unknown> => {
      jest.mocked(resolveWorktreeCwd).mockReturnValueOnce(realpathSync(root));
      return read(
        { ...worktree, absolutePath: inRoot(name), content },
        IPC_CHANNELS.fileSaveContent,
      );
    };

    it('masks a secrets file however it is opened, and refuses its image and document bytes', async () => {
      await write('.env.local');
      await write('key.png', undefined, { format: 'raw' });
      await write('report.pdf', undefined, { format: 'raw' });
      put('cut.txt', `${'x'.repeat(2038)}${CANARY}${'y'.repeat(2048)}`);
      serveFiles();
      const daemon = jest.spyOn(pathPreviewRoute, 'readPathPreviewOnDaemon');
      type Reader = typeof pathPreviewRoute.readPathPreviewOnDaemon;
      const { readFilesystemPathPreview } = jest.requireActual<{
        readFilesystemPathPreview: (
          params: Parameters<Reader>[0],
        ) => ReturnType<Reader>;
      }>('@canopy/core-runtime/node');
      daemon.mockImplementation((params) => readFilesystemPathPreview(params));
      const quick = (name: string): Promise<FileContentResponse> =>
        read({ absolutePath: inRoot(name) }, IPC_CHANNELS.fileReadPreview);
      expect((await quick('.env.local')).content).toBe(HIDDEN_FILE);
      const cut = await quick('cut.txt');
      expect(cut).toMatchObject({ kind: 'text', truncated: true });
      expect(cut.content).not.toContain(CANARY.slice(0, 10));
      await expect(quick('key.png')).rejects.toBeInstanceOf(
        SecretViewUnavailableError,
      );
      daemon.mockRestore();
      await expect(
        read(
          { absolutePath: inRoot('report.pdf'), workspaceTarget: worktree },
          IPC_CHANNELS.fileReadDocumentBytes,
        ),
      ).rejects.toBeInstanceOf(SecretViewUnavailableError);
    });

    it('never saves a masked view over the real values, even once they are forgotten', async () => {
      await write('.env.local');
      put('config.txt', `KEY=${CANARY}\n`);
      put('notes.txt', `see ${TOKEN}\n`);
      serveFiles();
      expect((await preview('.env.local')).content).toBe(HIDDEN_FILE);
      const { content } = await preview('config.txt');
      expect(content).toBe(`KEY=${TOKEN}\n`);
      await expect(save('.env.local', HIDDEN_FILE)).rejects.toThrow(
        'holds secrets',
      );
      open('forgotten-since');
      await expect(save('config.txt', content)).rejects.toThrow(
        'holds secrets',
      );
      expect(saveFile).not.toHaveBeenCalled();
      expect(text(inRoot('config.txt'))).toBe(`KEY=${CANARY}\n`);
      await save('notes.txt', `see ${TOKEN}, edited\n`);
      expect(text(inRoot('notes.txt'))).toContain('edited');
    });

    describe('attached to a workflow chat', () => {
      afterEach(() => {
        jest.restoreAllMocks();
        workflowAccess.setWorkflowScopeSelectedOwnerReader(null);
        workflowAccess.setWorkflowScopeOwnerSourcesForTesting(null);
      });

      it('opens the attachment of an archived chat only for its own message, on this computer, for the owner still selected, and without a value', async () => {
        const archive = {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: 'wf-legacy-01234567-89ab-4def-8123-456789abcdef',
        };
        const name = '89abcdef-0123-4567-89ab-cdef01234567.cwfblob';
        const files = attachments.getWorkflowAttachmentStore();
        const path = files.blobPath(archive.worktreeId, name);
        let body = 'Quarterly notes';
        let selection = 1;
        let duringRead = (): void => undefined;
        const readBlob = jest.fn(() => {
          duringRead();
          const bytes = Buffer.from(body);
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
        const kept = { name, pathDigest: storedAttachmentDigest(path) };
        const query = jest.fn(
          (_operation: string, { messageIds }: { messageIds: string[] }) =>
            Promise.resolve({
              messages: messageIds
                .filter((messageId) => messageId === 'message-1')
                .map((messageId) => ({ messageId, attachments: [kept] })),
            }),
        );
        const bridge = jest
          .spyOn(bridges, 'resolveRemoteBridgeSender')
          .mockReturnValue(null);
        const allowed = jest
          .spyOn(workflowAccess, 'assertWorkflowChatScopeAccess')
          .mockResolvedValue();
        jest
          .spyOn(workflowAccess, 'selectedWorkflowSelectionRevisionNow')
          .mockImplementation(() => selection);
        jest
          .spyOn(attachments, 'getWorkflowAttachmentStore')
          .mockReturnValue({ ...files, read: readBlob });
        jest
          .spyOn(chatSessions, 'resolveDaemonChatRoute')
          .mockReturnValue(() => 'daemon');
        jest
          .spyOn(chatReads, 'daemonSession')
          .mockImplementation(jest.fn().mockResolvedValue({ query }));
        serveFiles();
        const opened = (messageId = 'message-1'): Promise<unknown> =>
          read(
            {
              absolutePath: path,
              workspaceTarget: archive,
              workflowArchiveAttachment: { chatId: 'chat-1', messageId },
            },
            IPC_CHANNELS.fileReadDocumentBytes,
          );
        const denied = workflowAccess.WorkflowChatScopeAccessError;
        await expect(opened()).resolves.toMatchObject({
          status: 'ready',
          filename: 'notes.txt',
          bytes: Uint8Array.from(Buffer.from(body)),
        });
        expect(query).toHaveBeenCalledWith('core.chat.storedAttachments.get', {
          scope: {
            workspaceId: archive.projectId,
            worktreeId: archive.worktreeId,
            chatId: 'chat-1',
          },
          messageIds: ['message-1'],
        });
        await expect(opened('another')).resolves.toEqual({ status: 'missing' });
        expect(readBlob).toHaveBeenCalledTimes(1);
        body = `key=${CANARY}`;
        await expect(opened()).rejects.toBeInstanceOf(SecretViewHiddenError);
        body = 'Quarterly notes';
        duringRead = (): void => {
          selection += 1;
        };
        await expect(opened()).rejects.toBeInstanceOf(denied);

        query.mockClear();
        allowed.mockRejectedValueOnce(new denied());
        await expect(opened()).rejects.toBeInstanceOf(denied);
        bridge.mockReturnValue('paired-phone');
        await expect(opened()).rejects.toBeInstanceOf(denied);
        expect(query).not.toHaveBeenCalled();
      });

      it('shows a picture the background service opened for the selected owner only after checking it for values', async () => {
        const worktreeId = 'wf-01234567-89ab-4def-8123-456789abcdef';
        const name = '01234567-89ab-4cde-8f01-23456789abcd.cwfblob';
        const picture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]);
        const personal: WorkspaceContext = { kind: 'personal' };
        let selected: WorkspaceContext = personal;
        let revision = 1;
        let answer = (): Buffer => picture;
        const unanswered = jest.fn(
          (): Promise<void> => new Promise(() => undefined),
        );
        let tellAccount: () => Promise<unknown> = unanswered;
        const asked = jest.fn();
        workflowAccess.setWorkflowScopeOwnerSourcesForTesting({
          pinnedOwner: () => Promise.resolve(personal),
          selectedOwner: () => Promise.resolve(selected),
        });
        workflowAccess.setWorkflowScopeSelectedOwnerReader(
          () => selected,
          () => revision,
        );
        const runtime = createDesktopRuntime({
          shutdownTimeoutMs: 1_000,
          chatAttachmentPreviewRoute: {
            route: () => 'daemon',
            daemon: async ({ scope: of, messageId, path }, attempt) => {
              attempt.markReached();
              asked(of, messageId, path);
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
        serveFiles(runtime);
        const shown = (
          of = worktreeId,
          folder = worktreeId,
        ): Promise<unknown> =>
          read(
            {
              absolutePath: join(
                getWorkflowAssistantAttachmentsDir(),
                folder,
                name,
              ),
              workflowAttachment: {
                worktreeId: of,
                chatId: 'chat-1',
                messageId: 'message-1',
              },
            },
            IPC_CHANNELS.fileReadPreview,
          );
        const code = 'core.chat.attachmentPreview.read.refused' as const;
        const refused = { payload: { code } };
        const shownPicture = {
          kind: 'image',
          content: `data:image/png;base64,${picture.toString('base64')}`,
        };
        try {
          await expect(shown()).resolves.toMatchObject(shownPicture);
          expect(asked.mock.calls).toEqual([
            [
              {
                workspaceId: PIPELINE_EDITOR_PROJECT_ID,
                worktreeId,
                chatId: 'chat-1',
              },
              'message-1',
              name,
            ],
          ]);
          for (const unsafe of [
            (): Buffer => Buffer.concat([picture, Buffer.from(CANARY)]),
            (): Buffer => {
              revision += 1;
              return picture;
            },
            (): never => {
              throw new CanopyClientError({
                kind: 'failed_precondition',
                code,
                message: 'The attachment file cannot be read.',
                retry: { kind: 'never' },
              });
            },
          ]) {
            answer = unsafe;
            await expect(shown()).rejects.toMatchObject(refused);
          }

          answer = (): never => {
            throw new CanopyClientError({
              kind: 'unavailable',
              message: 'The selected organization is not known yet.',
              retry: { kind: 'same_request' },
            });
          };
          await expect(shown()).resolves.toEqual({ kind: 'busy' });
          await expect(shown()).resolves.toEqual({ kind: 'busy' });
          expect(unanswered).toHaveBeenCalledTimes(1);
          tellAccount = async (): Promise<void> => {
            await new Promise((resolve) => setImmediate(resolve));
            answer = (): Buffer => picture;
          };
          await expect(shown()).resolves.toEqual({ kind: 'busy' });
          const now = performance.now.bind(performance);
          jest
            .spyOn(performance, 'now')
            .mockImplementation(() => now() + 60_000);
          await expect(shown()).resolves.toEqual({ kind: 'busy' });
          await expect(shown()).resolves.toMatchObject(shownPicture);

          asked.mockClear();
          await expect(
            shown(worktreeId, 'wf-11234567-89ab-4def-8123-456789abcdef'),
          ).rejects.toMatchObject(refused);
          await expect(shown('main')).rejects.toBeInstanceOf(
            workflowAccess.WorkflowChatScopeAccessError,
          );
          selected = {
            kind: 'organization',
            organizationId: '6e20ec28-4080-4a6f-b8c8-236654fa4783',
          };
          await expect(shown()).rejects.toMatchObject(refused);
          expect(asked).not.toHaveBeenCalled();
        } finally {
          await runtime.shutdown();
        }
      });

      it('never lets a window ask the background service for a picture directly, past that check', () => {
        const picture = 'core.chat.attachmentPreview.bytes';
        for (const mode of [
          'authority',
          'replica',
          'delegated-execution',
          'read-only',
          'owner',
        ] as const)
          for (const surface of RENDERER_RELAY_SURFACES)
            expect(relayAllows(surface, 'query', picture, mode)).toBe(false);
      });
    });

    it.each<[string, string, boolean]>([
      ['a value', `x ${CANARY}`, true],
      ['one line of a value', `x\ncanary-pem-line-2\ny`, true],
      ['too much to check', 'x'.repeat(16 * 1024 * 1024 + 1), true],
      ['nothing secret', 'nothing secret', false],
    ])(
      'knows whether a file to save over holds %s',
      async (_c, body, holds) => {
        await store.put(scope, { PEM });
        expect(await secretViewFileHoldsSecrets(put('f', body))).toBe(holds);
        expect(await secretViewFileHoldsSecrets(root)).toBe(false);
      },
    );

    describe('named by a root and a path inside it', () => {
      const scoped = (
        relativePath: string,
        fileRootId = 'repo',
        beside: string | null = 'harmless.txt',
      ): Promise<FileContentResponse> =>
        read({
          ...(beside && { absolutePath: inRoot(beside) }),
          workspaceTarget: worktree,
          file: { fileRootId, relativePath },
        });
      beforeEach(() => {
        put('harmless.txt', 'nothing to hide\n');
        put('nested/notes.txt', 'plain notes\n');
        writeFileSync(join(dir, 'outside.env'), 'outside the worktree\n');
        serveFiles();
      });

      it.each([
        '../outside.env',
        'nested/../../outside.env',
        '..',
        '..\\outside.env',
        '/outside.env',
        './harmless.txt',
        'nested//notes.txt',
        'escape.txt',
      ])('refuses %s', async (relativePath) => {
        symlinkSync(join(dir, 'outside.env'), inRoot('escape.txt'));
        await expect(scoped(relativePath)).rejects.toBeInstanceOf(Error);
      });

      it('reads and checks that file, not the path beside it, and refuses once its root is gone', async () => {
        await write('.env.real');
        expect((await scoped('.env.real')).content).toBe(HIDDEN_FILE);
        expect(await scoped('nested/notes.txt', 'repo', null)).toMatchObject({
          kind: 'text',
          content: 'plain notes\n',
          filename: 'notes.txt',
          canonical: { fileRootId: 'repo', relativePath: 'nested/notes.txt' },
        });
        expect((await scoped('.env.real', 'repo', null)).content).toBe(
          HIDDEN_FILE,
        );
        expect(await scoped('gone/absent.txt', 'repo', null)).toMatchObject({
          kind: 'missing',
          content: '',
          filename: 'absent.txt',
        });
        expect((await scoped('nested/notes.txt', 'unknown')).content).toBe('');
        jest
          .mocked(getFileBrowserRoots)
          .mockResolvedValueOnce(rootsOf())
          .mockResolvedValue(rootsOf(undefined, 'other'));
        const refused: unknown = await scoped('nested/notes.txt').catch(
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(SecretViewUnavailableError);
        expect(refused).not.toBeInstanceOf(SecretViewHiddenError);
      });

      it('checks the secrets file a link in the worktree points at, also once its values are lost', async () => {
        await write('.env.real');
        const links = {
          'relative.txt': '.env.real',
          'absolute.txt': inRoot('.env.real'),
          'nested/parent.txt': '../.env.real',
        };
        for (const [name, to] of Object.entries(links))
          symlinkSync(to, inRoot(name));
        for (const name of Object.keys(links))
          expect((await scoped(name)).content).toBe(HIDDEN_FILE);
        await damage();
        for (const name of ['.env.real', ...Object.keys(links)])
          await expect(scoped(name)).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
        expect((await scoped('harmless.txt')).content).toBe(
          'nothing to hide\n',
        );
      });
    });

    it('downloads a file to a phone in ranges of one version, and hides every range a value reaches', async () => {
      const MiB = 1024 * 1024;
      jest.mocked(getFileBrowserRoots).mockResolvedValue(rootsOf());
      registerFilePreviewHandlers(
        createDesktopRuntime({
          shutdownTimeoutMs: 1_000,
          daemonDocumentBytesRoute: () => ({
            readDocumentBytesChunk: async (
              params,
              { caller },
              { sender },
            ): ReturnType<
              DaemonDocumentBytesRoute['readDocumentBytesChunk']
            > => {
              expect(caller.clientInstanceId).toBe(
                `remote-bridge:${sender.id}`,
              );
              expect(params.maxFileBytes).toBe(100 * MiB);
              const roots = [{ id: 'repo', absolutePath: realpathSync(root) }];
              return (
                await readFilesystemDocumentBytesChunk({ ...params, roots })
              ).result;
            },
            readDocumentBytes: (): Promise<DocumentBytesReadOutcome> =>
              Promise.reject(new Error('Unexpected whole-file read')),
            dispose: (): undefined => undefined,
          }),
        }),
        () =>
          remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 7 }, [
            'worker.filesystem.read',
          ]),
      );
      const range = async (
        name: string,
        offset: number,
        version?: string,
      ): Promise<
        ReturnType<typeof RemoteControlFileReadRangeReplySchema.parse>
      > =>
        RemoteControlFileReadRangeReplySchema.parse(
          await handlers.get(IPC_CHANNELS.fileReadRange)?.(
            { sender: { id: 7 } },
            {
              absolutePath: inRoot(name),
              workspaceTarget: worktree,
              offset,
              length: MiB,
              ...(version !== undefined && { version }),
            },
          ),
        );
      const payload = randomBytes(2 * MiB + 12_345);
      writeFileSync(inRoot('clip.mp4'), payload);
      const parts: Buffer[] = [];
      let version: string | undefined;
      for (let offset = 0; offset < payload.length;) {
        const reply = await range('clip.mp4', offset, version);
        if (reply.kind !== 'bytes') throw new Error(reply.kind);
        expect(reply).toMatchObject({ offset, sizeBytes: payload.length });
        expect(reply.returnedBytes).toBeGreaterThan(0);
        if (version !== undefined) expect(reply.version).toBe(version);
        expect(reply.returnedBytes).toBeLessThanOrEqual(MiB);
        parts.push(Buffer.from(reply.content, 'base64'));
        version = reply.version;
        offset += reply.returnedBytes;
      }
      expect(parts).toHaveLength(3);
      expect(Buffer.concat(parts).equals(payload)).toBe(true);
      expect(await range('clip.mp4', payload.length, version)).toMatchObject({
        kind: 'bytes',
        returnedBytes: 0,
      });
      put('clip.mp4', 'changed since');
      expect(await range('clip.mp4', 1, version)).toEqual({ kind: 'changed' });

      const body = Buffer.alloc(2 * MiB, 0x2e);
      Buffer.from(CANARY).copy(body, MiB - 10);
      writeFileSync(inRoot('dump.bin'), body);
      const long = `canary-long-${'b7'.repeat(150)}-value`;
      await store.put(scope, { LONG_TOKEN: long });
      put('export.log', `header\n${wrap(base64(long), 76)}\nfooter\n`);
      for (const [name, offset] of [
        ['dump.bin', 0],
        ['dump.bin', MiB],
        ['export.log', 0],
      ] as const)
        expect(await range(name, offset)).toEqual({ kind: 'hidden' });
    });
  });
});

describe('values that were forgotten or lost', () => {
  const FORGOTTEN = 'chat-secrets-forgotten.json';
  const cowork = {
    projectId: 'project-cowork',
    worktreeId: 'entry-1',
    chatId: 'chat-entry-1',
  };
  const elsewhere = {
    projectId: 'project-2',
    worktreeId: 'worktree-2',
    chatId: 'chat-elsewhere',
  };
  const prepareFolder = (
    name: string,
    files: Record<string, unknown>,
  ): void => {
    mkdirSync(join(dir, name));
    for (const [file, content] of Object.entries(files))
      writeFileSync(
        join(dir, name, file),
        typeof content === 'string' ? content : JSON.stringify(content),
      );
  };
  beforeEach(() =>
    registerWorkspaceTypes(
      new Map([
        ['project-1', 'single-repo'],
        ['project-2', 'single-repo'],
        ['project-cowork', 'cowork'],
        ['project-older-cowork', 'cowork'],
      ]),
    ),
  );
  afterEach(() => resetWorkspaceRegistry());

  it("forgets a chat's values when it ends or after seven days, and then never serves its output to another computer, across a restart", async () => {
    const ended = chat('chat-ended');
    await store.put(ended, { API_TOKEN: QUOTED });
    await store.put(scope, { API_TOKEN: 'canary-new-value' });
    expect(JSON.stringify(store.redactionGroups(scope))).toContain(CANARY);
    expect(await outputServed(scope)).toBe(true);
    expect(await outputServed(ended)).toBe(true);
    await store.endChat(ended);
    expect(await outputServed(ended)).toBe(false);
    expect(await outputServed(scope)).toBe(true);
    clock += WEEK + 1;
    await store.sweepExpired();
    expect(store.redactionGroups(scope)).toEqual([]);
    expect(existsSync(join(dir, 'store', 'chat-secrets.json'))).toBe(false);
    for (const reader of [store, await reopen()]) {
      setChatSecretStoreForTests(reader);
      for (const gone of [scope, ended, {}])
        expect(await outputServed(gone)).toBe(false);
      expect(await outputServed(chat('chat-never'))).toBe(true);
    }
    expectNoCanary(text(join(dir, 'store', FORGOTTEN)));
  });

  it.each<[string, (held: ChatSecretStore) => Promise<unknown>]>([
    [
      'a value replaced after it expired',
      async (held): Promise<void> => {
        clock += WEEK + 1;
        await held.put(scope, { API_TOKEN: 'canary-new' });
      },
    ],
    [
      'a value revoked after it expired',
      async (held): Promise<void> => {
        clock += WEEK + 1;
        await held.remove(scope, ['API_TOKEN']);
      },
    ],
    [
      'a replaced value that expired before the sweep',
      async (held): Promise<void> => {
        clock += WEEK / 2;
        await held.put(scope, { API_TOKEN: 'canary-new' });
        expect(await suggested(chat('chat-fork'))).toBe(true);
        clock += WEEK / 2 + 1;
      },
    ],
    [
      'a value kept for the session only, after a restart',
      async (held): Promise<void> => {
        await held.remove(scope);
        await held.put(chat('m'), { T: CANARY }, { sessionOnly: true });
        expect(await outputServed(chat('m'))).toBe(true);
        await reopen('marks');
      },
    ],
    [
      'a value held without secure storage, after a restart',
      async (): Promise<void> => {
        await open('marks', { encryption: noSecureStorage }).put(chat('m'), {
          T: CANARY,
        });
        expect(await outputServed(chat('m'))).toBe(true);
        await reopen('marks');
      },
    ],
  ])('counts %s as forgotten', async (label, lose) => {
    const held = open('marks');
    await held.put(scope, { API_TOKEN: CANARY });
    await lose(held);
    expect(
      await outputServed(label.includes('restart') ? chat('m') : scope),
    ).toBe(false);
    expect(await suggested(chat('chat-fork'))).toBe(false);
    expect(await outputServed(chat('chat-never'))).toBe(true);
    expect(await suggested(elsewhere)).toBe(true);
  });

  it('never drops a value it could not first record as forgotten', async () => {
    const record = join(dir, 'store', FORGOTTEN);
    await store.put(chat('chat-ended'), { API_TOKEN: CANARY });
    await store.endChat(chat('chat-ended'));
    let failures = 1;
    const flaky = open('store', {
      readFile: (path) =>
        path === record && failures-- > 0
          ? Promise.reject(new Error('EIO'))
          : Promise.resolve(text(path)),
    });
    await expect(flaky.endChat(scope)).rejects.toThrow('EIO');
    await flaky.endChat(scope);
    await reopen();
    for (const gone of [scope, chat('chat-ended')])
      expect(await outputServed(gone)).toBe(false);

    const memory = open('new-folder', { encryption: noSecureStorage });
    mockFailNextSync = dir;
    await expect(memory.put(scope, { API_TOKEN: CANARY })).rejects.toThrow(
      'EIO',
    );
    mockSyncs.length = 0;
    await memory.put(scope, { API_TOKEN: CANARY });
    expect(mockSyncs).toContain(dir);
    const marks = mockWrites.filter(({ path }) => path.endsWith(FORGOTTEN));
    expect(marks.map(({ durable }) => durable)).not.toContain(false);
    expect(marks.length).toBeGreaterThan(1);
  });

  it.each([
    ['damaged', '{not json'],
    ['of no version', [{ scope: chat('chat-ended'), at: 1 }]],
    ['of a later version', { version: 2, records: [] }],
  ])(
    'treats every chat as forgotten while its record is %s, and leaves that record alone',
    async (_case, content) => {
      prepareFolder('unread', { [FORGOTTEN]: content });
      const before = text(join(dir, 'unread', FORGOTTEN));
      const held = open('unread');
      await held.put(scope, { API_TOKEN: CANARY });
      await held.endChat(scope);
      await reopen('unread');
      expect(await outputServed(chat('chat-never'))).toBe(false);
      expect(text(join(dir, 'unread', FORGOTTEN))).toBe(before);
    },
  );

  it('withholds suggestions from the chats that could repeat a forgotten value for seven days, and from its own chat for good', async () => {
    const advisor = {
      projectId: 'app-advisor',
      worktreeId: 'global',
      chatId: 'advisor',
    };
    const older = {
      projectId: 'standalone-chat',
      worktreeId: 'project-older-cowork',
      chatId: 'chat-older',
    };
    for (const from of [scope, cowork, older]) {
      await store.put(from, { API_TOKEN: CANARY });
      await store.endChat(from);
    }
    expect(await suggested(advisor)).toBe(true);
    await store.put(advisor, { API_TOKEN: CANARY });
    await store.endChat(advisor);
    const reached = [
      chat('chat-fork'),
      { ...scope, worktreeId: 'worktree-moved' },
      { ...cowork, worktreeId: 'entry-2', chatId: 'chat-entry-2' },
      { ...cowork, projectId: 'project-older-cowork', chatId: 'chat-new' },
      { ...advisor, worktreeId: 'other', chatId: 'advisor-2' },
    ];
    const outside = [
      { ...scope, worktreeId: 'worktree-2', chatId: 'chat-sibling' },
      elsewhere,
      { ...older, worktreeId: 'cowork-other', chatId: 'chat-other' },
      {
        projectId: 'bot--01jqz8x9y0abcdefghjkmnpqrs',
        worktreeId: 'home',
        chatId: 'bot-chat',
      },
    ];
    const offered = async (to: ChatSecretScope[]): Promise<boolean[]> => {
      const answers: boolean[] = [];
      for (const one of to) answers.push(await suggested(one));
      return answers;
    };
    for (const reader of [store, await reopen()]) {
      setChatSecretStoreForTests(reader);
      expect(await offered(reached)).toEqual(reached.map(() => false));
      expect(await offered(outside)).toEqual(outside.map(() => true));
    }
    clock += WEEK + 1;
    expect(await offered(reached)).toEqual(reached.map(() => true));
    expect(await offered([scope, cowork, advisor])).toEqual([
      false,
      false,
      false,
    ]);
    const reopened = await reopen();
    await reopened.put(scope, { API_TOKEN: 'canary-second' });
    await reopened.endChat(scope);
    expect(await suggested(chat('chat-fork'))).toBe(false);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'when a session-only value expired, not at a later restart',
      async (): Promise<void> => {
        const held = open('dated');
        await held.put(scope, { API_TOKEN: CANARY }, { sessionOnly: true });
        clock += WEEK + 1;
        await held.sweepExpired();
        await held.put(elsewhere, { OTHER: QUOTED });
      },
    ],
    [
      'the first start after values were held in memory',
      async (): Promise<void> => {
        const held = open('dated');
        await held.put(scope, { API_TOKEN: CANARY }, { sessionOnly: true });
        clock += WEEK + 1;
        await reopen('dated');
      },
    ],
    [
      "the upgrade, for an earlier release's undated records",
      async (): Promise<void> => {
        prepareFolder('dated', {
          [FORGOTTEN]: { version: 1, records: [{ scope, at: 1 }] },
        });
        await reopen('dated');
      },
    ],
  ])('counts the seven days from %s', async (_case, lose) => {
    await lose();
    for (const [later, offered] of [
      [WEEK - 1, false],
      [2, true],
    ] as const) {
      clock += later;
      await reopen('dated');
      expect(await suggested(chat('chat-fork'))).toBe(offered);
      expect(await suggested(scope)).toBe(false);
    }
  });

  it("reads an earlier release's store and records, and ignores what it no longer keeps", async () => {
    const lost = chat('chat-lost');
    const file = join(dir, 'store', 'chat-secrets.json');
    prepareFolder('earlier', {
      'chat-secrets.json': text(file).replace('{', '{"lineage":1,'),
      [FORGOTTEN]: {
        version: 1,
        datedLosses: true,
        records: [{ scope: lost, at: clock - WEEK - 1, lineage: 1, given: 1 }],
      },
      'chat-secrets-lineage.json': '{ not json',
    });
    const upgraded = await reopen('earlier');
    expect(upgraded.isDamaged()).toBe(false);
    expect(await outputServed(lost)).toBe(false);
    expect(await suggested(scope)).toBe(true);
    expect((await run('echo $T')).stdout).toBe(`${TOKEN}\n`);
  });

  it.each<[string, (file: string) => void]>([
    [
      'can no longer be read',
      (file): void => writeFileSync(file, '{ not json'),
    ],
    ['is gone', (file): void => rmSync(file)],
  ])(
    'withholds suggestions everywhere for seven days when the store %s, however it is repaired',
    async (_case, lose) => {
      for (const repair of [
        (held: ChatSecretStore): Promise<unknown> => held.sweepExpired(),
        (held: ChatSecretStore): Promise<unknown> =>
          held.put(chat('chat-new'), { FRESH: 'canary-fresh' }),
      ]) {
        await open('lossy').put(scope, { API_TOKEN: CANARY });
        lose(join(dir, 'lossy', 'chat-secrets.json'));
        const damaged = await reopen('lossy');
        expect(await suggested(elsewhere)).toBe(false);
        await repair(damaged);
        await reopen('lossy');
        clock += WEEK - 1;
        expect(await suggested(elsewhere)).toBe(false);
        clock += 2;
        expect(await suggested(elsewhere)).toBe(true);
        rmSync(join(dir, 'lossy'), { recursive: true });
      }
      expect((await reopen('never-used')).isDamaged()).toBe(false);
    },
  );

  it.each([
    ['the chat whose values they were', scope],
    ['another chat', chat('chat-2')],
  ])(
    'withholds a secrets file whose values were lost, and runs no command beside it, until %s writes it again',
    async (_who, writer) => {
      await write('.env.lost');
      clock += WEEK + 1;
      rmSync(join(dir, 'store', 'chat-secrets.json'));
      const damaged = await reopen();
      serveFiles();
      const target = {
        workspaceTarget: worktree,
        file: { fileRootId: 'repo', relativePath: '.env.lost' },
      };
      const refusals = async (): Promise<void> => {
        await expect(read(target)).rejects.toThrow(SECRET_VIEW_HIDDEN_NOTICE);
        expect(await outputServed(undefined)).toBe(false);
        expect((await run('true', {}, writer)).isError).toBe(true);
      };
      await refusals();
      await damaged.put(writer, { API_TOKEN: 'canary-given-again' });
      await refusals();
      const run2 = await run('true', {}, writer);
      expect(run2.text).toContain('values that were lost');
      const replaced = await write(
        '.env.lost',
        undefined,
        { mode: 'replace' },
        writer,
      );
      expect(replaced.isError).toBe(false);
      expect((await read(target)).content).toBe(HIDDEN_FILE);
      expect((await run('true', {}, writer)).exitCode).toBe(0);
      await reopen();
      expect(await outputServed(scope)).toBe(false);
      clock += WEEK - 1;
      expect(await suggested(chat('chat-fork'))).toBe(false);
      clock += 2;
      expect(await suggested(chat('chat-fork'))).toBe(true);
      expect(await suggested(scope)).toBe(false);
    },
  );

  it.each([true, false])(
    'repairs a missing store at the next start and keeps the loss on record (a file was registered: %s)',
    async (registered) => {
      const file = inRoot('.env.repaired');
      const before = open('missing');
      await before.put(scope, { API_TOKEN: CANARY });
      if (registered)
        await before.registerSecretFile(scope, file, [
          { name: 'API_TOKEN', value: CANARY },
        ]);
      const kept = ['chat-secrets.json', 'secret-file-paths.json'].map((name) =>
        join(dir, 'missing', name),
      );
      rmSync(kept[0]);
      expect((await reopen('missing')).isDamaged()).toBe(true);
      expect(kept.map((path) => existsSync(path))).toEqual([
        registered,
        registered,
      ]);
      const restarted = await reopen('missing');
      expect(restarted.isDamaged()).toBe(false);
      expect(restarted.secretFileValuesLost(file)).toBe(registered);
      expect(await suggested(chat('chat-unrelated'))).toBe(false);
    },
  );

  it('leaves the files as they are when the loss cannot be recorded, and still starts', async () => {
    const [saved, files, forgotten] = [
      'chat-secrets.json',
      'secret-file-paths.json',
      FORGOTTEN,
    ].map((name) => join(dir, 'unrepaired', name));
    await open('unrepaired').put(scope, { API_TOKEN: CANARY });
    const list = text(files);
    const startsUnrepaired = async (reason?: string): Promise<void> => {
      mockReported.mockClear();
      expect((await reopen('unrepaired')).isDamaged()).toBe(true);
      expect(text(files)).toBe(list);
      if (reason)
        expect(mockReported.mock.calls).toEqual([
          [
            'agent-secrets.lost-store-repair',
            expect.objectContaining({ message: reason }),
          ],
        ]);
    };
    writeFileSync(saved, '{ not json');
    await startsUnrepaired();
    expect(text(saved)).toBe('{ not json');
    rmSync(saved);
    writeFileSync(forgotten, '{ not json');
    await startsUnrepaired('Unreadable record of lost chat secrets');
    expect(text(forgotten)).toBe('{ not json');
    expect(existsSync(saved)).toBe(false);
    rmSync(forgotten);
    mockFailNextSync = dir;
    await startsUnrepaired('EIO');
    expect(mockFailNextSync).toBeUndefined();
    expect(existsSync(forgotten)).toBe(false);
  });

  const STORE = 'chat-secrets.json';
  const FILES = 'secret-file-paths.json';
  const CLOSED = 'chat-secret-replacements.json';
  it.each<{
    when: string;
    history?: Array<'save' | 'restart' | 'clear' | 'clear, sync fails'>;
    pendingClose?: true;
    deleted?: string[];
    failing?: string;
    undoFails?: 'EBUSY' | 'EIO';
    left: string[];
  }>([
    { when: 'nothing was ever saved', left: [] },
    {
      when: 'nothing was ever saved and the cleanup cannot be synced',
      undoFails: 'EIO',
      left: [],
    },
    {
      when: 'nothing was ever saved and the file list cannot be removed',
      undoFails: 'EBUSY',
      left: [FILES],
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
      failing: CLOSED,
      left: [],
    },
    { when: 'a secret is saved', history: ['save'], left: [STORE, FILES] },
    {
      when: 'the store was deleted',
      history: ['save'],
      deleted: [STORE],
      left: [FILES],
    },
    {
      when: 'both files were deleted after a save',
      history: ['save'],
      deleted: [STORE, FILES],
      left: [FILES],
    },
    {
      when: 'both files were deleted after a restart',
      history: ['save', 'restart'],
      deleted: [STORE, FILES],
      left: [FILES],
    },
    {
      when: 'both files were deleted and an earlier close cannot be recorded',
      history: ['save', 'restart'],
      pendingClose: true,
      deleted: [STORE, FILES],
      failing: CLOSED,
      left: [FILES],
    },
  ])(
    'a save that fails leaves a lost store only if there was something to lose: $when',
    async ({
      history = [],
      pendingClose,
      deleted = [],
      failing = STORE,
      undoFails,
      left,
    }) => {
      const folder = join(dir, 'failed-save');
      const at = (name: string): string => join(folder, name);
      const closed = (): string | null =>
        existsSync(at(CLOSED)) ? text(at(CLOSED)) : null;
      if (pendingClose) {
        const journal = at(CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
        mkdirSync(dirname(journal), { recursive: true });
        const receipt = { commandId: 'close', fingerprint: 'bound' };
        const pending = [
          { ...scope, closeId: 'close-1', committed: true, receipt },
        ];
        writeFileSync(journal, JSON.stringify({ version: 1, pending }));
      }
      const start = (): Promise<ChatSecretStore> =>
        reopen('failed-save', pendingClose && { dataRoot: () => folder });
      let held = await start();
      for (const step of history) {
        if (step === 'save') await held.put(scope, { API_TOKEN: CANARY });
        else if (step === 'restart') held = await start();
        else if (step === 'clear') await held.endChat(scope);
        else {
          mockFailNextSync = folder;
          await expect(held.endChat(scope)).rejects.toThrow('EIO');
        }
      }
      const recorded = closed();
      for (const attempt of undoFails === 'EBUSY' ? [1] : [1, 2]) {
        for (const name of deleted) rmSync(at(name), { force: true });
        mockFailNextWrite = at(failing);
        if (undoFails === 'EIO') mockFailNextSync = folder;
        const removal = jest.spyOn(fs, 'rm');
        if (undoFails === 'EBUSY')
          removal.mockRejectedValueOnce(new Error('EBUSY'));
        mockReported.mockClear();
        try {
          await expect(held.put(scope, { LATER: CANARY })).rejects.toThrow(
            'ENOSPC',
          );
          if (undoFails === 'EBUSY')
            expect(removal.mock.calls).toEqual([[at(FILES), { force: true }]]);
        } finally {
          removal.mockRestore();
        }
        expect([mockFailNextWrite, mockFailNextSync]).toEqual([
          undefined,
          undefined,
        ]);
        const present = [STORE, FILES].filter((name) => existsSync(at(name)));
        expect({ attempt, present }).toEqual({ attempt, present: left });
        if (undoFails === 'EIO')
          expect(mockSyncedFiles.get(folder)).not.toContain(FILES);
        expect(mockReported.mock.calls).toEqual(
          undoFails
            ? [
                [
                  'agent-secrets.failed-save-undo',
                  expect.objectContaining({ message: undoFails }),
                ],
              ]
            : [],
        );
      }
      expect(closed()).toBe(recorded);

      const names = left.includes(STORE) ? ['API_TOKEN'] : [];
      const restarted = await start();
      expect(restarted.isDamaged()).toBe(left.length === 1);
      expect(await restarted.listNames(scope)).toEqual(names);
      await restarted.put(scope, { LATER: CANARY });
      if (pendingClose)
        expect(await restarted.endChat(scope, undefined, 'close-1')).toEqual(
          [],
        );
      const last = await start();
      expect(last.isDamaged()).toBe(false);
      expect(await last.listNames(scope)).toEqual([...names, 'LATER']);
    },
  );

  it('withholds from another computer what every chat from before a lost store printed, and every copy, even once the store is repaired', async () => {
    await open('paired').put(scope, { API_TOKEN: CANARY });
    const damaged = await damage('paired');
    const other = chat('chat-other');
    const old = { createdAt: clock - 1 };
    expect(await outputServed(other, old)).toBe(false);
    await damaged.put(scope, { OTHER: QUOTED });
    expect(damaged.isDamaged()).toBe(false);
    clock += WEEK * 2;
    const repaired = await reopen('paired');
    expect(repaired.valuesForgotten(other)).toBe(false);
    const later = { createdAt: clock };
    for (const copies of [
      old,
      { createdAt: Number.NaN },
      { ...later, chatIds: ['chat-first'] },
      { ...later, incomplete: true },
    ])
      expect({ copies, served: await outputServed(other, copies) }).toEqual({
        copies,
        served: false,
      });
    expect(await outputServed(other, later)).toBe(true);
  });

  it("shows nothing while what a damaged store registered can't be read", async () => {
    await write('.env.registered');
    const registered = join(dir, 'store', 'secret-file-paths.json');
    const stored = join(dir, 'store', 'chat-secrets.json');
    const saved = text(registered);
    const view = (): Promise<string> =>
      withheld({
        kind: 'text',
        text: 'x',
        cut: false,
        paths: [inRoot('.env.registered')],
      });
    writeFileSync(stored, '{ not json');
    for (const broken of ['{ not json', '{"version":1,"files":[{"path":1}]}']) {
      writeFileSync(registered, broken);
      open();
      expect(await view()).toBe('unavailable');
      writeFileSync(registered, saved);
      expect(await view()).toBe('hidden');
    }
    rmSync(registered);
    mkdirSync(registered);
    open();
    expect(await view()).toBe('unavailable');
    rmSync(registered, { recursive: true });
    const secrets = { API_TOKEN: { ciphertext: 1 } };
    writeFileSync(
      stored,
      JSON.stringify({ version: 1, chats: [{ scope, secrets }] }),
    );
    open();
    expect(await view()).toBe('unavailable');
    open('store', { readFile: () => Promise.reject(new Error('EIO')) });
    expect(await view()).toBe('unavailable');
    expect(await suggested(scope)).toBe(false);
  });
});

describe('hiding values in chat events before they are stored or sent', () => {
  type Event = Record<string, unknown>;
  const claude = (event: Event, parent: string | null = null): Event => ({
    type: 'stream_event',
    uuid: 'u-1',
    session_id: 's-1',
    parent_tool_use_id: parent,
    event,
  });
  const delta = (piece: string, parent?: string | null, index = 0): Event =>
    claude(
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: piece },
      },
      parent,
    );
  const stop = (parent?: string | null, index = 0): Event =>
    claude({ type: 'content_block_stop', index }, parent);
  const codex = (event: Event): Event => ({ type: 'codex', event });
  const start = (cwd = root): ChatSecretStorageBackstop =>
    new ChatSecretStorageBackstop(scope, cwd);
  const pass = (stream: ChatSecretStorageBackstop, ...sent: Event[]): Event[] =>
    sent.flatMap((event) => {
      const { events, refused } = stream.apply(event);
      expect(refused).toBeUndefined();
      return events.map((shown) => standIn<Event>(Object.assign({}, shown)));
    });
  const ShownDeltaSchema = z.object({
    event: z
      .object({
        delta: z
          .union([z.string(), z.object({ text: z.string().optional() })])
          .optional(),
      })
      .optional(),
  });
  const shownText = (events: unknown[]): string =>
    events
      .map((event) => {
        const piece = ShownDeltaSchema.parse(event).event?.delta;
        return (typeof piece === 'string' ? piece : piece?.text) ?? '';
      })
      .join('');
  const locked = (): Promise<ChatSecretStore> =>
    reopen('store', { encryption: unreadable() });
  const HEAD = CANARY.slice(0, 12);
  const TAIL = CANARY.slice(12);
  const toolUse = (input: unknown, extra = {}): Event => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      id: 'm-1',
      content: [{ type: 'tool_use', id: 't-1', name: 'Bash', input }],
    },
    ...extra,
  });
  const result = (extra: Event = {}): Event => ({
    type: 'result',
    subtype: 'success',
    result: 'ok',
    ...extra,
  });

  it.each<[string, string | null, () => Event, () => Event]>([
    [
      'a progress event',
      null,
      (): { type: string; parent_tool_use_id: null; tool_use_id: string } => ({
        type: 'tool_progress',
        parent_tool_use_id: null,
        tool_use_id: 't-1',
      }),
      (): Record<string, unknown> => stop(),
    ],
    [
      'the start of a message',
      null,
      (): Record<string, unknown> =>
        claude({ type: 'message_start', message: { id: 'm-2' } }),
      (): Record<string, unknown> => claude({ type: 'message_stop' }),
    ],
    [
      "the main conversation's message, for a subagent",
      'task-1',
      (): Record<string, unknown> => toolUse({}),
      (): Record<string, unknown> => claude({ type: 'message_stop' }, 'task-1'),
    ],
    [
      "the main turn's result, for a background subagent",
      'task-1',
      (): Record<string, unknown> => result(),
      (): Record<string, unknown> => stop('task-1'),
    ],
    [
      'the result of a turn that goes on',
      null,
      (): Record<string, unknown> => result({ canopy_session_continues: true }),
      (): Record<string, unknown> => result(),
    ],
  ])(
    'holds back a value cut in two across %s, and shows it masked once its own stream ends',
    (_case, parent, between, end) => {
      const stream = start();
      const early = pass(stream, delta(`key ${HEAD}`, parent), between());
      expect(JSON.stringify(early)).not.toContain(HEAD);
      const events = [
        ...early,
        ...pass(stream, delta(`${TAIL} pin ${PIN}.`, parent), end()),
      ];
      expectNoCanary(events);
      expect(shownText(events)).toBe(`key ${TOKEN} pin [secret:PIN].`);
      expect(events.at(-1)).toEqual(end());
      expect(events.at(-2)).not.toMatchObject({ uuid: 'u-1' });
    },
  );

  it('uses the values a chat holds by the end of the stream', async () => {
    const older = 'canary-older-value-31';
    await store.put(scope, { OLDER: older });
    const extended = start();
    const first = pass(extended, delta(`x ${older}`));
    const late = start();
    const second = pass(late, delta('tail canary-ar'));
    await store.put(scope, {
      NEWER: 'older-value-31-and-newer-tail',
      LATE: 'canary-arrives-late',
    });
    first.push(...pass(extended, delta('-and-newer-tail end'), stop()));
    second.push(...pass(late, delta('rives-late'), stop()));
    expect(shownText(first)).toMatch(/^x \[secret:.* end$/);
    expect(shownText(first)).not.toMatch(/newer-tail|older-value/);
    expect(shownText(second)).toBe('tail [secret:LATE]');
  });

  it('withholds the rest of a stream whose overlong match meets a new value', async () => {
    await store.put(scope, { RUN: 'abab' });
    const stream = start();
    const events = pass(stream, delta(`x ${'ab'.repeat(40_000)}`));
    await store.put(scope, { NEW: 'abab-tail-unique-secret' });
    events.push(...pass(stream, delta('-tail-unique-secret end')));
    events.push(...pass(stream, delta(' more'), stop()));
    expect(shownText(events)).toBe('x [secret:RUN]');
  });

  it.each(['turn.completed', 'turn.failed', 'turn.cancelled'])(
    "shows a Codex plan's and command's text masked when their own thread's %s ends them early",
    (type) => {
      const plan = start();
      let sofar = '';
      const piece = (part: string): Event => {
        sofar += part;
        return codex({
          type: 'item.plan.delta',
          item_id: 'plan-1',
          thread_id: 't-1',
          delta: part,
          text: sofar,
        });
      };
      const child = codex({ type, thread_id: 't-2' });
      const end = codex({ type, thread_id: 't-1' });
      const early = pass(plan, piece(`plan ${HEAD}`), child);
      expect(JSON.stringify(early)).not.toContain(HEAD);
      const events = [...early, ...pass(plan, piece(`${TAIL} to`), end)];
      expectNoCanary(events);
      expect(shownText(events)).toBe(`plan ${TOKEN} to`);
      expect(events.at(-1)).toEqual(end);

      const output = `fatal: denied for ${CANARY}`;
      const command = (shown: string, kind = 'item.updated'): Event =>
        codex({
          type: kind,
          thread_id: 't-1',
          item: {
            id: 'cmd-1',
            type: 'command_execution',
            aggregated_output: shown,
          },
        });
      const item = start();
      const running = pass(
        item,
        ...[10, 25, 35].map((length) => command(output.slice(0, length))),
        child,
      );
      expect(JSON.stringify(running)).not.toContain('canary-');
      const masked = command(`fatal: denied for ${TOKEN}`);
      expect(pass(item, command(output), end).slice(-2)).toEqual([masked, end]);
      expect(pass(item, command(output, 'item.completed'))).toEqual([
        command(`fatal: denied for ${TOKEN}`, 'item.completed'),
      ]);
    },
  );

  it('passes an event on untouched when it holds no value', () => {
    const plain = { type: 'system', subtype: 'init', note: 'nothing here' };
    expect(start().apply(plain).events[0]).toBe(plain);
  });

  it('masks tool payloads through and through, and keeps ids, counts and event kinds that only contain a value', async () => {
    await store.put(scope, { CODE: '73914', SHAPED: 'canary-token-61' });
    let deep: unknown = { secret: CANARY };
    for (let depth = 0; depth < 80; depth++) deep = { next: deep };
    const input = {
      status: CANARY,
      nested: { type: CANARY },
      headers: { [CANARY]: 'x', [`k-${PIN}`]: 'y' },
      code: 73914,
      codes: [1739140],
      deep,
    };
    const id = `toolu_${PIN}abc`;
    const [call] = pass(
      start(),
      toolUse(input, {
        usage: { output_tokens: 1739140 },
        canopy_turn_user_message_id: id,
      }),
    );
    expectNoCanary({ ...call, canopy_turn_user_message_id: '' });
    expect(call).toMatchObject({
      type: 'assistant',
      usage: { output_tokens: 1739140 },
      canopy_turn_user_message_id: id,
      message: {
        content: [
          {
            type: 'tool_use',
            input: {
              code: '[secret:CODE]',
              codes: ['1[secret:CODE]0'],
              headers: { [TOKEN]: 'x', 'k-[secret:PIN]': 'y' },
            },
          },
        ],
      },
    });
    const value = 'canary-token-61';
    const rest = pass(
      start(),
      {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [] },
        tool_use_result: { status: value, session_id: value, stdout: value },
        toolUseResult: { kind: value },
      },
      result({ subtype: value }),
      {
        type: 'canopy_assistant_patch',
        messageId: 'turn-1:t',
        patches: [
          {
            index: 1,
            block: {
              type: 'tool_use',
              input: { command: value },
              display: { input: value },
            },
          },
          { index: 2, block: { type: 'tool_result', output: value } },
        ],
      },
    );
    expect(JSON.stringify(rest)).not.toContain(value);
    expect(
      pass(
        start(),
        { type: 'canopy_child_tools_ended', parent_tool_use_ids: [id, PIN] },
        result({ canopy_child_tool_liveness: { liveParentToolUseIds: [id] } }),
      ),
    ).toEqual([
      {
        type: 'canopy_child_tools_ended',
        parent_tool_use_ids: [id, '[secret:PIN]'],
      },
      result({ canopy_child_tool_liveness: { liveParentToolUseIds: [id] } }),
    ]);
  });

  it("masks other chats' values too, and stops only for a value of this chat or its folder that can't be read back", async () => {
    const other = {
      projectId: 'project-2',
      worktreeId: 'worktree-7',
      chatId: 'chat-7',
    };
    await store.put(other, { ELSEWHERE: 'canary-elsewhere' });
    const lost = 'canary-unreadable-41';
    await store.registerSecretFile(other, join(dir, 'elsewhere.env'), [
      { name: 'GONE', value: lost },
    ]);
    const said = result({ result: `canary-elsewhere ${CANARY}` });
    await reopen('store', { encryption: unreadable(lost) });
    expect(pass(start(), said)).toEqual([
      result({ result: `[secret:ELSEWHERE] ${TOKEN}` }),
    ]);
    await store.registerSecretFile(other, inRoot('.env.shared'), [
      { name: 'GONE', value: lost },
    ]);
    const link = join(dir, 'linked-worktree');
    symlinkSync(root, link);
    const linked = await ChatSecretStorageBackstop.forSession(scope, link);
    await reopen('store', { encryption: unreadable(lost) });
    expect(linked.apply(said).refused).toBe('values_unreadable');
    await damage();
    expect(start().apply(toolUse({}))).toEqual({
      events: [],
      refused: 'values_unreadable',
    });
  });

  it('drops a stream it could not check for a while until its end, and masks the next one again', async () => {
    const stream = start();
    const events: unknown[] = [];
    const send = (event: Event): number =>
      events.push(...stream.apply(event).events);
    send(delta(`key ${HEAD}`));
    open('not-read-yet');
    send(delta('more'));
    send(delta(`pin ${HEAD}`, null, 1));
    setChatSecretStoreForTests(store);
    send(delta(`${TAIL} end`));
    send(delta(`${TAIL} end`, null, 1));
    send(stop());
    send(stop(null, 1));
    expect(JSON.stringify(events)).not.toContain(TAIL);
    expect(shownText(pass(stream, delta(`new ${CANARY}`), stop()))).toBe(
      `new ${TOKEN}`,
    );
    await locked();
    expect(stream.apply(delta(CANARY))).toEqual({
      events: [],
      refused: 'values_unreadable',
    });
  });

  const DELEGATION = {
    delegationId: 'del-1',
    runGeneration: 1,
    sequence: 424242,
    createdAt: 424242,
    parentHarnessId: 'claude',
    parentTurnId: 'turn-1',
    parentToolCallId: 'call-1',
    task: {
      description: `${'d'.repeat(190)} ${PIN} x`,
      prompt: `Use ${CANARY}`,
      executionMode: 'background',
    },
    snapshot: {
      delegationId: 'del-1',
      status: 'completed',
      outputTruncated: false,
      requestedModelId: 'model-1',
      usage: { inputTokens: 424242 },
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
      {
        id: 'i-1',
        sequence: 424242,
        occurredAt: 424242,
        type: 'text',
        text: `counted 424242 ${CANARY}`,
      },
    ],
  };
  const delegated = (delegation: unknown): Event => ({
    type: 'canopy_delegation',
    canopy_replay: true,
    delegation,
  });

  it('keeps a masked delegation valid, down to its numbers and lengths, or shows it without its text, or not at all', async () => {
    await store.put(scope, { COUNT: '424242' });
    const masked = (delegation: unknown): unknown[] => {
      expect(isAgentDelegationTranscript(delegation)).toBe(true);
      const { events } = start().apply(delegated(delegation));
      expectNoCanary(events);
      return events.map((event) => {
        const { delegation: shown } = z
          .object({ delegation: z.unknown() })
          .parse(event);
        expect(isAgentDelegationTranscript(shown)).toBe(true);
        return shown;
      });
    };
    const [shown] = masked(DELEGATION);
    expect(shown).toMatchObject({
      sequence: 424242,
      createdAt: 424242,
      snapshot: { usage: { inputTokens: 424242 }, finalText: `Done ${TOKEN}` },
      transcript: [
        {
          sequence: 424242,
          occurredAt: 424242,
          text: `counted [secret:COUNT] ${TOKEN}`,
        },
      ],
    });
    const { task } = z
      .object({ task: z.object({ description: z.string() }) })
      .parse(shown);
    expect(task.description.length).toBeLessThanOrEqual(200);
    expect(task.description).not.toMatch(/\[secret:[A-Z_]*$/);

    await store.put(scope, { WORD: 'steer' });
    const uncontrolled = Object.fromEntries(
      Object.entries(DELEGATION.snapshot).filter(([key]) => key !== 'control'),
    );
    const steered = { ...DELEGATION.transcript[0], delivery: 'steer' };
    expect(
      masked({
        ...DELEGATION,
        snapshot: uncontrolled,
        transcript: [steered],
      }),
    ).toMatchObject([
      { delegationId: 'del-1', sequence: 424242, transcript: [] },
    ]);
    expect(start().apply(delegated(DELEGATION))).toEqual({
      events: [],
      refused: 'delegation_unredactable',
    });
  });

  it("still settles a chat, without any of its text, while its values can't be read back", async () => {
    await locked();
    const { events, refused } = start().apply(delegated(DELEGATION));
    expect(refused).toBe('values_unreadable');
    expectNoCanary(events);
    expect(events).toMatchObject([
      {
        type: 'canopy_delegation',
        canopy_replay: true,
        delegation: { snapshot: { status: 'completed' }, transcript: [] },
      },
    ]);
    expect(
      isAgentDelegationTranscript(
        z.object({ delegation: z.unknown() }).parse(events[0]).delegation,
      ),
    ).toBe(true);
    const liveness = {
      kind: 'known',
      liveParentToolUseIds: ['toolu_live_1'],
      hasUncorrelatedLiveTask: false,
    };
    const pickup = {
      type: 'canopy_input_delivery',
      provider: 'claude',
      generation: 'gen-7f',
      attemptId: 'attempt-1',
      phase: 'picked-up',
      startsTurn: true,
      userMessageId: 'user-1',
    };
    const cancelled = result({
      subtype: 'error_during_execution',
      result: 'Turn cancelled',
      terminal_reason: 'aborted_streaming',
    });
    for (const [sent, kept] of [
      [
        result({
          result: `done ${CANARY}`,
          usage: { output_tokens: 12 },
          canopy_child_tool_liveness: liveness,
          canopy_session_continues: true,
          permission_denials: [{ tool_input: { command: CANARY } }],
          future_field: CANARY,
        }),
        result({
          result: '',
          usage: { output_tokens: 12 },
          canopy_child_tool_liveness: liveness,
          canopy_session_continues: true,
        }),
      ],
      [cancelled, cancelled],
      [
        { type: 'system', subtype: 'init', session_id: 't', cwd: CANARY },
        { type: 'system', subtype: 'init', session_id: 't' },
      ],
      [{ ...pickup, note: CANARY }, pickup],
      [
        codex({ type: 'turn.failed', error: { message: CANARY } }),
        codex({ type: 'turn.failed', error: { message: '' } }),
      ],
      [
        { type: 'error', error: { message: CANARY }, session_id: 's-1' },
        { type: 'error', error: { message: '' }, session_id: 's-1' },
      ],
      [{ type: 'system', subtype: 'status', note: CANARY }, null],
      [{ type: 'canopy_delegation', title: `About ${CANARY}` }, null],
    ] as const)
      expect(start().apply(sent)).toEqual({
        events: kept ? [kept] : [],
        refused: 'values_unreadable',
      });
  });

  it('decides everything about a turn the same from an event without its text', () => {
    const said = `About ${CANARY}`;
    const failure = {
      dependencyClass: 'mcp',
      dependencyId: 'server-1',
      displayName: 'Linear',
      failureClass: 'expired',
      recovery: { kind: 'mcp_oauth', serverId: 'server-1', configId: 'cfg-1' },
      detail: said,
    };
    const turn = (type: string, extra: Event = {}): Event =>
      codex({ type, thread_id: 'root', ...extra });
    const sent: Event[] = [
      result({
        is_error: false,
        result: said,
        usage: { input_tokens: 1, output_tokens: 2 },
        modelUsage: { 'model-1': { inputTokens: 1 } },
        total_cost_usd: 0.1,
        errors: [said],
        canopy_child_tool_liveness: {
          kind: 'known',
          liveParentToolUseIds: ['t-1'],
          hasUncorrelatedLiveTask: false,
        },
      }),
      result({
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: 'aborted_streaming',
        result: said,
      }),
      result({ subtype: 'cancelled', result: 'Turn cancelled' }),
      result({ result: said, canopy_session_continues: true }),
      result({ result: said, canopy_plan_handoff: true }),
      result({
        subtype: 'codex_error',
        is_error: true,
        result: said,
        codexErrorInfo: 'usageLimitExceeded',
        canopy_model_access_failure: {
          kind: 'model_unsupported',
          model: 'gpt-x',
          modelLabel: 'GPT X',
        },
      }),
      {
        type: 'error',
        error: { type: 'api_error', message: said },
        canopy_display_error_code: 'claude_ai_credits_fallback',
      },
      { type: 'error', error_code: 'no_billing_source', error: said },
      {
        type: 'system',
        subtype: 'init',
        model: 'model-1',
        cwd: `/w/${CANARY}`,
      },
      turn('thread.started'),
      turn('thread.started', { thread_id: 'child' }),
      turn('turn.started', { turn_id: 'turn-root' }),
      turn('turn.completed', {
        status: 'interrupted',
        usage: { input_tokens: 1 },
      }),
      turn('turn.completed', { thread_id: 'child' }),
      turn('turn.failed', { error: { message: said } }),
      turn('turn.cancelled'),
      turn('error', { turn_id: 'turn-old', message: said }),
      {
        type: 'canopy_auth_failure',
        toolUseId: 't-1',
        failure,
        failures: [failure],
      },
      { type: 'canopy_usage_limit_reached', provider: 'claude', resetsAt: 100 },
      { type: 'canopy_ai_credits_no_billing_source', provider: 'codex' },
      { type: 'canopy_ai_credits_routing', active: true, provider: 'claude' },
      {
        type: 'canopy_transient_retry_state',
        provider: 'claude',
        active: true,
        attempt: 1,
        maxAttempts: 3,
        nextRetryAt: 5,
        exhausted: false,
      },
      { type: 'canopy_set_auto_archive_requested', enabled: true },
      { type: 'canopy_child_tools_ended', parent_tool_use_ids: ['t-1'] },
      { type: 'canopy_turn_usage', provider: 'antigravity', usage: null },
      delegated(DELEGATION),
    ];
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
        get(target, key, receiver): unknown {
          const item: unknown = Reflect.get(target, key, receiver);
          if (typeof key !== 'string') return item;
          if (Array.isArray(target))
            return /^\d+$/.test(key) ? wrap(item, path) : item;
          if (!Object.hasOwn(target, key) && key in Object.prototype)
            return item;
          if (key === 'toJSON' || key === 'then') return item;
          reads.add(`${path}${key}`);
          return wrap(item, `${path}${key}.`);
        },
        has(target, key): boolean {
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
    const isRecord = (value: unknown): value is Event =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    const decisions = (data: Event): unknown[] => {
      let ids = 0;
      const options = {
        now: 1,
        createMessageId: (): string => `m-${String((ids += 1))}`,
        childToolLiveness: { kind: 'unknown' as const },
        useNowAsTurnTimestamp: false,
      };
      const state = createEmptyTranscriptReducerState();
      const reduced =
        data.type === 'codex' && isRecord(data.event)
          ? applyCodexTranscriptEvent(state, data.event, options)
          : applyClaudeTranscriptEvent(state, data, options);
      return [
        getChatTurnAuditStatus(data),
        isTerminalChatEventData(data),
        isRootTerminalChatEventData(data, 'root', 'turn-root'),
        readCodexRootThreadId(data),
        readCodexRootTurnId(data, 'root'),
        isCodexSubagentTerminalEvent(data, 'root'),
        isCodexSubagentFollowupEvent(data, 'root'),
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
    };
    for (const event of sent) {
      const full = {
        ...event,
        uuid: 'u-1',
        session_id: 's-1',
        canopy_turn_user_message_id: 'msg-1',
      };
      const projected = standIn<Event>(
        Object.assign({}, refusedProjection(structuredClone(full))),
      );
      const census = refusedCensus(full);
      if (!census) throw new Error('Missing refusal census');
      const reads = new Set<string>();
      decisions(recording(full, reads));
      expect(reads.size).toBeGreaterThan(0);
      expect(
        [...reads].filter((path) =>
          event.type === 'canopy_delegation'
            ? !delegationClassified(path)
            : !classified(census, path),
        ),
      ).toEqual([]);
      expectNoCanary(projected);
      expect([event.type, ...decisions(projected)]).toEqual([
        event.type,
        ...decisions(full),
      ]);
    }
  });
});

describe('masking credentials in tool-call inputs everywhere they are shown or kept', () => {
  const SECRET = `ghp_${'A1b2C3d4E5'.repeat(3)}x9Y8z7`;
  const OWN = `ghp_${'q7W8r9T0y1'.repeat(3)}u2I3o4`;
  const PEM_LABEL = ['RSA', 'PRIVATE', 'KEY'].join(' ');
  const PEM_KEY = `-----BEGIN ${PEM_LABEL}-----\n${'MIIEowIBAAKCAQEA7x'.repeat(3)}\n-----END ${PEM_LABEL}-----`;
  type Event = Record<string, unknown>;
  const expectMasked = (shown: unknown): string => {
    const all = typeof shown === 'string' ? shown : JSON.stringify(shown);
    for (let at = 0; at + 8 <= SECRET.length; at += 1)
      expect(all).not.toContain(SECRET.slice(at, at + 8));
    expect(all).not.toContain('MIIEowIB');
    return all;
  };
  const commandInput = (secret: string): string =>
    JSON.stringify({
      command: `echo ${secret} | gh auth login --with-token`,
      description: 'Log in',
    });
  const INPUT = commandInput(SECRET);
  const MASKED = commandInput('<redacted>');
  const AT = INPUT.indexOf(SECRET);
  const stream = (event: Event): Event => ({
    type: 'stream_event',
    session_id: 's-1',
    parent_tool_use_id: null,
    event,
  });
  const blockStart = stream({
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} },
  });
  const piece = (partial_json: string): Event =>
    stream({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json },
    });
  const blockStop = stream({ type: 'content_block_stop', index: 1 });
  const toolCall = (id: string, name: string, input: unknown): Event => ({
    type: 'assistant',
    uuid: `call-${id}`,
    timestamp: '2026-12-11T00:00:00.000Z',
    parent_tool_use_id: null,
    message: {
      id: `m-${id}`,
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }],
    },
  });
  const InputDeltaSchema = z.object({
    event: z
      .object({
        delta: z.object({ partial_json: z.string().optional() }).optional(),
      })
      .optional(),
  });
  const streamedInput = (events: readonly unknown[]): string =>
    events
      .map(
        (event) =>
          InputDeltaSchema.parse(event).event?.delta?.partial_json ?? '',
      )
      .join('');

  async function throughRouter(
    chatId: string,
    events: readonly unknown[],
  ): Promise<Event[]> {
    let provider: ((data: unknown) => unknown) | undefined;
    jest
      .mocked(getOrCreateSession)
      .mockImplementationOnce((_options, callback) => {
        provider = callback;
        return Promise.resolve(standIn<AgentSession>({}));
      });
    const sent: unknown[] = [];
    const mirrored: unknown[] = [];
    const contents = {
      send: (_channel: string, payload: unknown): number => sent.push(payload),
      getURL: (): string => 'file:///index.html',
    };
    const stopObserving = observeWebContentsSends((target, _channel, args) => {
      if (target === contents) mirrored.push(args[0]);
    });
    try {
      await getOrCreateRoutedSession(
        { ...scope, chatId, cwd: root, providerType: 'claude' },
        (data) => sendToWebContents(contents, 'chat:event', { chatId, data }),
        standIn<AgentInterfacePort>({}),
        {
          turnUserMessageId: `turn-${chatId}`,
          drainEventsBeforeRemoval: () => Promise.resolve(),
        },
      );
      for (const event of events) await provider?.(event);
      for (let turn = 0; turn < 5; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    } finally {
      stopObserving();
    }
    expect(mirrored).toEqual(sent);
    return sent.map(
      (payload) => z.object({ data: z.custom<Event>() }).parse(payload).data,
    );
  }

  it('never streams a credential cut across deltas to a window or a paired device, wherever it is cut, and sends the masked input once, before the message', async () => {
    const cuts = Array.from({ length: SECRET.length + 1 }, (_, at) => [
      INPUT.slice(0, AT + at),
      INPUT.slice(AT + at),
    ]);
    cuts.push(INPUT.match(/.{1,5}/g) ?? []);
    for (const [index, pieces] of cuts.entries()) {
      const shown = await throughRouter(`chat-cut-${index}`, [
        stream({ type: 'message_start', message: { id: 'm-tu-1' } }),
        blockStart,
        ...pieces.map(piece),
        toolCall('tu-1', 'Bash', JSON.parse(INPUT)),
        blockStop,
        stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
        stream({ type: 'message_stop' }),
      ]);
      for (const event of shown) expectMasked(event);
      expect(streamedInput(shown)).toBe(MASKED);
      const message = shown.findIndex(({ type }) => type === 'assistant');
      expect(streamedInput([shown[message - 1]])).toBe(MASKED);
      expect(shown[message]).toMatchObject(
        toolCall('tu-1', 'Bash', JSON.parse(MASKED)),
      );
    }
  });

  it.each<[string, Event | null, string]>([
    ['a user message', { type: 'user', message: { content: [] } }, MASKED],
    ['the end of the message', stream({ type: 'message_stop' }), MASKED],
    [
      'the result of the turn',
      { type: 'result', subtype: 'error_during_execution' },
      MASKED,
    ],
    ['a gap in the stream', null, ''],
    ['a new message', stream({ type: 'message_start' }), ''],
  ])(
    'sends a streamed input at most once, whole and masked, when %s comes before its end',
    (_case, closer, whole) => {
      const redactor = new ToolInputEventRedactor();
      const cut = INPUT.slice(0, AT + 10);
      const rest = INPUT.slice(AT + 10);
      const shown = [blockStart, piece(cut)].flatMap((event) =>
        redactor.apply(event),
      );
      if (whole) shown.push(...redactor.apply(piece(rest)));
      if (closer) shown.push(...redactor.apply(closer));
      else redactor.drop();
      if (!whole) shown.push(...redactor.apply(piece(rest)));
      shown.push(...redactor.apply(blockStop));
      for (const event of shown) expectMasked(event);
      expect(streamedInput(shown)).toBe(whole);
      expect(shown.at(-1)).toBe(blockStop);
    },
  );

  it("keeps a subagent's input apart from the main turn's result, and never sends one that was cut short", () => {
    const child = (event: Event): Event => ({
      ...event,
      parent_tool_use_id: 'tu-9',
    });
    const redactor = new ToolInputEventRedactor();
    const done = { type: 'result', subtype: 'success' };
    const shown = [
      ...[blockStart, piece(INPUT)].map(child),
      done,
      child({ type: 'assistant', message: { content: [] } }),
    ].flatMap((event) => redactor.apply(event));
    expect(shown[2]).toEqual(done);
    expect(streamedInput(shown)).toBe(MASKED);
    const cut = [blockStart, piece(INPUT.slice(0, AT + 10)), done, blockStop];
    const short = cut.flatMap((event) => redactor.apply(event));
    expect(streamedInput(short)).toBe('');
  });

  it("masks other providers' calls and refused calls, and leaves everything that is not an input alone", () => {
    const redactor = new ToolInputEventRedactor();
    const command = `curl -H "Authorization: Bearer ${SECRET}" https://x`;
    const item = (fields: Event): Event => ({
      type: 'codex',
      event: { type: 'item.completed', item: { id: 'i-1', ...fields } },
    });
    for (const event of [
      item({ type: 'command_execution', command }),
      item({ type: 'mcp_tool_call', arguments: { token: 'x' } }),
      {
        type: 'canopy_assistant_patch',
        provider: 'cursor',
        patches: [
          {
            index: 0,
            block: {
              type: 'tool_use',
              toolName: 'Shell',
              input: command,
              display: { toolName: 'Shell', input: command },
            },
          },
        ],
      },
      {
        type: 'result',
        permission_denials: [{ tool_name: 'Bash', tool_input: { command } }],
      },
    ])
      expect(expectMasked(redactor.apply(event))).toContain('<redacted>');
    for (const event of [
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: SECRET }] },
      },
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: SECRET },
      }),
      item({ type: 'command_execution', command: 'ls -la' }),
    ])
      expect(redactor.apply(event)[0]).toBe(event);
  });

  describe('in a result that repeats its input', () => {
    const PATH = '/repo/.env.local';
    const PLAN = `1. Log in with ${SECRET}`;
    const CONTENT = `auth: ${SECRET}\n${PEM_KEY}\n`;
    const NOT_FOUND = `<tool_use_error>String to replace not found in file.\nString: auth: ${SECRET}</tool_use_error>`;
    const ORIGINAL = `token on disk: ${OWN}`;
    const added = (content: string): unknown[] => [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 4,
        lines: content.split('\n').map((line) => `+${line}`),
      },
    ];
    const calls: Array<
      [id: string, name: string, input: Event, said: string, result: unknown]
    > = [
      [
        'tu-w',
        'Write',
        { file_path: PATH, content: CONTENT },
        `File created successfully at: ${PATH}`,
        {
          type: 'create',
          filePath: PATH,
          content: CONTENT,
          structuredPatch: added(CONTENT),
          originalFile: null,
        },
      ],
      [
        'tu-c',
        'Edit',
        { file_path: PATH, old_string: 'a', new_string: `b: ${SECRET}` },
        'The file has been updated successfully.',
        {
          filePath: PATH,
          oldString: 'a',
          newString: `b: ${SECRET}`,
          originalFile: ORIGINAL,
          structuredPatch: added(`b: ${SECRET}`),
        },
      ],
      [
        'tu-e',
        'Edit',
        { file_path: PATH, old_string: `auth: ${SECRET}`, new_string: 'none' },
        NOT_FOUND,
        `Error: ${NOT_FOUND}`,
      ],
      [
        'tu-s',
        'WebSearch',
        { query: `who owns ${SECRET}` },
        `Web search results for query: "who owns ${SECRET}"\n\nNo links.`,
        { query: `who owns ${SECRET}`, results: [] },
      ],
      [
        'tu-p',
        'ExitPlanMode',
        { plan: PLAN },
        `User has approved your plan.\n\n## Approved Plan:\n${PLAN}`,
        { plan: PLAN, isAgent: false },
      ],
      [
        'tu-b',
        'Bash',
        { command: 'cat notes' },
        ORIGINAL,
        { stdout: ORIGINAL, stderr: '', interrupted: false },
      ],
    ];
    const events = (key: 'tool_use_result' | 'toolUseResult'): Event[] =>
      calls.flatMap(([id, name, input, said, returned]) => [
        toolCall(id, name, input),
        {
          type: 'user',
          uuid: `result-${id}`,
          timestamp: '2026-12-11T00:00:01.000Z',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: id, content: said }],
          },
          [key]: returned,
        },
      ]);
    const sdk = events('tool_use_result');
    const log = events('toolUseResult');
    const jsonl = (records: readonly unknown[]): string =>
      records.map((record) => `${JSON.stringify(record)}\n`).join('');
    const expectEchoesMasked = (rows: unknown): void => {
      const all = expectMasked(rows);
      for (const kept of [
        'String: auth: <redacted>',
        'who owns <redacted>',
        '## Approved Plan:',
        ORIGINAL,
      ])
        expect(all).toContain(kept);
    };

    it('masks the live push, the transcript and what a paired device gets, and leaves tool output alone', async () => {
      const chatId = 'chat-tool-result-echo';
      const shown = await throughRouter(chatId, sdk);
      expect(shown).toHaveLength(sdk.length);
      expectEchoesMasked(shown);
      expect(shown[1]).toMatchObject({
        tool_use_result: {
          filePath: PATH,
          content: containing('auth: <redacted>\n'),
        },
      });
      expect(shown[3]).toMatchObject({
        tool_use_result: {
          oldString: 'a',
          newString: 'b: <redacted>',
          originalFile: ORIGINAL,
        },
      });
      expect(shown[11]).toEqual(sdk[11]);
      let state = createEmptyTranscriptReducerState();
      for (const data of shown)
        state = applyClaudeTranscriptEvent(state, data, {
          now: 1,
          createMessageId: () => 'row',
          childToolLiveness: { kind: 'unknown' },
          rootTurnMode: 'canonical-content-only',
        });
      expectEchoesMasked(state.messages);
      expectEchoesMasked(
        shown.map((data) =>
          runtimeChatEventToRemoteControlMessage({
            scope: 'worktree',
            chatId,
            data,
          }),
        ),
      );
      const unseen = sdk[9];
      expect(new ToolInputEventRedactor().apply(unseen)[0]).toBe(unseen);
    });

    it('masks a terminal log synced in pieces, an imported session, and delegate and subagent transcripts, without importing a row twice', async () => {
      const dataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = join(dir, 'data');
      let stored: PersistedChatTab | undefined;
      const daemon = jest
        .spyOn(terminalTranscriptRoute, 'importTerminalTranscriptOnDaemon')
        .mockImplementation((params) => {
          expectMasked(params);
          expect(params).toMatchObject({
            scope: worktree,
            chatId: 'chat-echo-sync',
            persist: false,
          });
          const imported = terminalImportedMessages(
            stored,
            params.messages,
            params,
          );
          return Promise.resolve({
            outcome: 'unchanged',
            imported: imported.map(({ message, kind }) => ({
              id: message.id,
              kind,
            })),
            turnDiff: 'none',
            roots: [],
          });
        });
      try {
        const runtimeDir = join(dir, 'terminal');
        mkdirSync(runtimeDir);
        const transcriptPath = join(runtimeDir, 'session.jsonl');
        const cursorPath = join(runtimeDir, 'transcript-cursor.json');
        const sync = async (): Promise<unknown[]> =>
          (
            await syncClaudeTerminalTranscript({
              ...worktree,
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
        writeFileSync(
          transcriptPath,
          whole.slice(0, jsonl(log.slice(0, 5)).length + 40),
        );
        const first = await sync();
        expect(first).toHaveLength(5);
        writeFileSync(transcriptPath, whole);
        const second = await sync();
        expect(second).toHaveLength(7);
        expectEchoesMasked([...first, ...second]);
        const cursor = z
          .looseObject({ importedEventIds: z.array(z.string()) })
          .parse(JSON.parse(text(cursorPath)));
        expect(cursor.toolNames).toEqual({
          'tu-c': 'Edit',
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
            importedEventIds: cursor.importedEventIds.filter(
              (id) => id !== 'result-tu-e',
            ),
          }),
        );
        const replayed = await sync();
        expect(replayed).toHaveLength(1);
        expectMasked(replayed);

        const { messages } = await projectClaudeTranscriptFile(transcriptPath);
        expectEchoesMasked(messages);
        const unmasked = messages.map((message) => ({
          ...message,
          id: `stored-${message.id}`,
          blocks: message.blocks.map((block) => {
            if (block.type !== 'tool_use' && block.type !== 'tool_result')
              return block;
            const from = calls.find(([id]) => id === block.toolUseId);
            return block.type === 'tool_use'
              ? { ...block, input: JSON.stringify(from?.[2], null, 2) }
              : { ...block, output: from?.[3] ?? '' };
          }),
        }));
        expect(JSON.stringify(unmasked)).toContain(SECRET);
        stored = {
          id: 'chat-echo-sync',
          title: 'Echo',
          createdAt: new Date(clock).toISOString(),
          messages: unmasked,
        };
        rmSync(cursorPath);
        expect(await sync()).toEqual([]);
        expect(
          daemon.mock.calls.map(([params]) => params.messages.length),
        ).toEqual([5, 7, 1, log.length]);
      } finally {
        daemon.mockRestore();
        if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = dataDir;
      }

      const normalizer = new DelegationChildNormalizer('agent-1');
      const recorder = new DelegationTranscriptRecorder();
      const rows: unknown[] = [];
      for (const event of sdk) {
        rows.push(...(await normalizer.claude(event)));
        recorder.claude(event);
      }
      rows.push(...(await normalizer.finish()));
      expectEchoesMasked(rows);
      expectEchoesMasked(recorder.snapshot());
      const parsed = (records: unknown[]): unknown =>
        parseAgentTranscriptLines(
          records.map((record) => JSON.stringify(record)),
          'claude',
        );
      expectEchoesMasked(parsed(log));
      expectEchoesMasked(
        parsed(sdk.map((event) => ({ type: 'agent_loop_event', event }))),
      );
      expect(JSON.stringify(parsed([log[5]]))).toContain(SECRET);
    });

    it('masks the audit records of helpers and pipeline steps for Claude and Codex, keeps every record, and leaves the events alone', async () => {
      const ids = { threadId: 'thread-1', turnId: 'turn-1' };
      const items = (secret: string): Event[] =>
        [
          {
            type: 'commandExecution',
            command: `echo ${secret} | gh auth login --with-token`,
            commandActions: [{ type: 'unknown', command: `echo ${secret}` }],
            aggregatedOutput: ORIGINAL,
            status: 'completed',
            exitCode: 0,
          },
          {
            type: 'fileChange',
            changes: [
              { path: PATH, kind: { type: 'add' }, diff: `+auth: ${secret}\n` },
            ],
            status: 'completed',
          },
          {
            type: 'mcpToolCall',
            server: 'github',
            tool: 'login',
            status: 'completed',
            arguments: { note: `log in with ${secret}` },
            result: null,
            error: { message: `refused: ${OWN}` },
          },
          {
            type: 'dynamicToolCall',
            tool: 'RunTests',
            arguments: { env: [`log in with ${secret}`] },
            status: 'completed',
            contentItems: [{ type: 'inputText', text: OWN }],
            success: true,
          },
          {
            type: 'webSearch',
            query: `who owns ${secret}`,
            action: {
              type: 'search',
              query: null,
              queries: [`who leaked ${secret}`],
            },
            results: [{ title: OWN }],
          },
          {
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: 'thread-1',
            receiverThreadIds: ['thread-2'],
            prompt: `Log in with ${secret}, then list the repositories.`,
            agentsStates: {
              'thread-2': { status: 'completed', message: `found ${OWN}` },
            },
          },
          {
            type: 'imageGeneration',
            status: 'completed',
            revisedPrompt: `A poster that reads ${secret}`,
            savedPath: '/repo/poster.png',
            result: '',
          },
        ].map((item, index) => ({ id: `audit-${index}`, ...item }));
      const helperOnly = (secret: string): CodexRuntimeEvent[] => [
        {
          method: 'item/commandExecution/terminalInteraction',
          params: { ...ids, itemId: 'audit-0', stdin: `${secret}\n` },
        },
        {
          method: 'item/fileChange/patchUpdated',
          params: {
            ...ids,
            itemId: 'audit-1',
            changes: [{ path: PATH, diff: `+auth: ${secret}\n` }],
          },
        },
        {
          method: 'turn/diff/updated',
          params: { ...ids, diff: `+auth: ${secret}\n` },
        },
      ];
      const stepToo = (secret: string): CodexRuntimeEvent[] => [
        ...items(secret).flatMap((item) => [
          { method: 'item/started', params: { ...ids, item } },
          { method: 'item/completed', params: { ...ids, item } },
        ]),
        {
          method: 'turn/completed',
          params: {
            ...ids,
            turn: { id: 'turn-1', status: 'completed', items: items(secret) },
          },
        },
        ...[
          { type: 'futureTool', id: 'audit-future', command: OWN },
          { type: 'constructor', id: 'audit-builtin-name' },
          { type: 'commandExecution', id: 'audit-odd', command: 7 },
          OWN,
          null,
        ].map((item) => ({ method: 'item/started', params: { ...ids, item } })),
        { method: 'turn/completed', params: { ...ids, turn: OWN } },
      ];
      const prompts = stepToo(SECRET)
        .map((event) => projectCodexRuntimeEvent(event))
        .reduce(
          (state, event) =>
            applyCodexTranscriptEvent(state, event, {
              now: 1,
              createMessageId: () => 'm-1',
              childToolLiveness: { kind: 'unknown' },
            }),
          createEmptyTranscriptReducerState(),
        )
        .messages.flatMap(({ blocks }) => blocks);
      expect(prompts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'codex_agent_call',
            prompt: 'Log in with <redacted>, then list the repositories.',
          }),
          expect.objectContaining({
            type: 'image',
            alt: 'A poster that reads <redacted>',
          }),
        ]),
      );

      const dataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = join(dir, 'data');
      try {
        initClaudeModels([{ id: 'sonnet', label: 'Sonnet' }]);
        const service = getObservabilityService();
        const record = (
          key: string,
          whole: unknown[],
          printed: unknown[],
        ): void => {
          for (const taskKey of [`helper:${key}`, `pipeline:${key}/job/step/1`])
            startObservedHelperTask({
              taskKey,
              eventType: 'commit_message_generation',
              label: key,
              model: 'sonnet',
            });
          for (const event of whole)
            service.appendTranscriptRecord(`helper:${key}`, event);
          service.observePipelineOutput({
            executionId: key,
            jobId: 'job',
            stepId: 'step',
            attempt: 1,
            data: jsonl(printed),
          });
        };
        const loop = sdk.map((event) => ({ type: 'agent_loop_event', event }));
        const codex = [...helperOnly(SECRET), ...stepToo(SECRET)];
        record('claude', [...sdk, ...log], loop);
        record('codex', codex, stepToo(SECRET).map(projectCodexRuntimeEvent));
        expect(codex).toEqual([...helperOnly(SECRET), ...stepToo(SECRET)]);
        await service.flush();
        const files = readdirSync(join(dir, 'data'), {
          recursive: true,
          encoding: 'utf8',
        })
          .filter((name) => name.endsWith('.jsonl'))
          .map((name) => text(join(dir, 'data', name)));
        const stored = (holding: string): unknown[][] =>
          files
            .filter((all) => all.includes(holding))
            .map((all) =>
              all
                .trim()
                .split('\n')
                .map((line): unknown => JSON.parse(line)),
            )
            .sort((a, b) => b.length - a.length);
        const kept = stored('"uuid":"call-tu-w"');
        expect(kept.map(({ length }) => length)).toEqual([
          sdk.length * 2,
          loop.length,
        ]);
        for (const records of kept) {
          expectEchoesMasked(records);
          expect(JSON.stringify(records)).toContain('auth: <redacted>\\n');
        }
        expect(stored('audit-0')).toEqual([
          [...helperOnly('<redacted>'), ...stepToo('<redacted>')],
          stepToo('<redacted>').map(projectCodexRuntimeEvent),
        ]);
      } finally {
        if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = dataDir;
      }
    });
  });
});
