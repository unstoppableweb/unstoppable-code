import {
  daemonGuard,
  host as daemonHost,
  openCodexCommandSecrets,
  replaceLease,
  sendAgentSecretCall,
} from '../../__tests__/helpers/secret-request-daemon';
jest.mock('../../canopy-runtime/daemon-agent-secret-route', () =>
  jest.requireActual<object>('../../__tests__/helpers/secret-request-daemon'),
);
const mockSettings = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('../../canopy-runtime/daemon-chat-hosted-turn-settings', () => ({
  ...jest.requireActual<object>(
    '../../canopy-runtime/daemon-chat-hosted-turn-settings',
  ),
  readHostedTurnSettings: (chat: unknown): Promise<unknown> =>
    mockSettings(chat),
}));
interface Tier {
  rules: { behavior: string }[];
  unreadable: boolean;
}
const mockTiers: Record<'project' | 'general', Tier> = {
  project: { rules: [], unreadable: false },
  general: { rules: [], unreadable: false },
};
let mockFeed: ReturnType<typeof GuardFeed.createChatSecretGuardFeed>;
jest.mock('../daemon-guard-feed', () => {
  const actual = jest.requireActual<typeof GuardFeed>('../daemon-guard-feed');
  return {
    ...actual,
    holdDaemonCodexSecrets: (
      ...args: Parameters<typeof actual.holdDaemonCodexSecrets>
    ): Promise<boolean> => mockFeed.holdCodex(...args),
  };
});
let mockDefaultMode: ApprovalMode = 'ask';
jest.mock('../../approvals/approval-rule-sources', () => ({
  ...jest.requireActual<object>('../../approvals/approval-rule-sources'),
  readWorkspaceApprovalRuleTier: (): Promise<Tier> =>
    Promise.resolve(mockTiers.project),
  readGlobalApprovalRuleTier: (): Promise<Tier> =>
    Promise.resolve(mockTiers.general),
  resolvePersistedApprovalMode: (
    _projectId: string,
    _worktreeId: string,
    saved?: ApprovalMode,
  ): Promise<ApprovalMode> => Promise.resolve(saved ?? mockDefaultMode),
}));
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  ApprovalMode,
  ChatTabMetadataPatch,
} from '@canopy/desktop-shared/types';
import type * as GuardFeed from '../daemon-guard-feed';
import type * as AtomicFileModule from '../../lib/atomic-file';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';

let ambientDir = '';
const valuesWrites: Array<{ mode: ApprovalMode; content: string }> = [];
jest.mock('../../lib/atomic-file', () => {
  const actual = jest.requireActual<typeof AtomicFileModule>(
    '../../lib/atomic-file',
  );
  return {
    ...actual,
    writeFileAtomically: (
      ...args: Parameters<typeof actual.writeFileAtomically>
    ): ReturnType<typeof actual.writeFileAtomically> => {
      if (String(args[0]).startsWith(ambientDir))
        valuesWrites.push({ mode, content: String(args[1]) });
      return actual.writeFileAtomically(...args);
    },
  };
});
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<object>('../../lib/paths'),
  getAgentSecretAmbientEnvDir: (): string => ambientDir,
}));

import {
  CHAT_SECRET_TTL_MS,
  ChatSecretStore,
  setChatSecretStoreForTests,
  type ChatSecretScope,
} from '../chat-secret-store';
import {
  RESERVED_AMBIENT_SECRET_NAMES,
  RESERVED_AMBIENT_SECRET_PREFIXES,
  isAmbientSecretName as isDaemonAmbientSecretName,
  readChatSecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  ambientSecretEnvStatus,
  ambientSecretModeChanged,
  holdCodexCommandSecrets,
  isAmbientSecretName,
  openClaudeAmbientSecretEnv,
  openCodexAmbientSecretEnv,
  resetAmbientSecretEnvForTests,
  restartForAmbientSecrets,
  subscribeAmbientSecretEnvStatus,
  sweepStaleAmbientSecretEnv,
} from '../ambient-env';
import {
  listChatSecrets,
  restartChatForSecrets,
  revokeChatSecret,
  startChatSecretNotifications,
} from '../secrets-chip';
import { createChatSecretGuardFeed } from '../daemon-guard-feed';
import { answerDaemonAgentSecrets } from '../../canopy-runtime/daemon-agent-secrets';
import { daemonChatCommitFeed } from '../../canopy-runtime/daemon-chat-commits';
import {
  CODEX_CANOPY_READ_ONLY_PROFILE,
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  codexCanopyPermissionProfiles,
  codexDefaultPermissionsFor,
  codexSandboxDeniedReadPathsFor,
  codexThreadSandboxFields,
  codexThreadSandboxKind,
  codexNeedsSandboxReopen,
  codexTurnSandbox,
} from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CODEX_CONFINED_WORKSPACE_PROFILE,
  agentSecretAmbientEnvDirUnder,
  codexConfinedPermissionProfiles,
  codexSandboxDeniedReadPaths,
  confineCodexThreadSandbox,
  daemonHostSandboxDeniedReadPaths,
} from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import {
  configureCodexRuntimeHostHooks,
  getCodexRuntimeHostHooks,
} from '@canopy/execution-engine/node/codex-runtime';
import { createDaemonAgentHostCodexRuntime } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-runtime';
import {
  acquireDaemonPipelineCodexRuntime,
  shutdownDaemonPipelineCodexRuntime,
} from '@canopy/execution-engine/node/pipelines/daemon-host/codex-runtime';
import { buildCodexDelegationPermissionProfiles } from '../../agents/delegation/codex-sandbox-profile';
import { ambientSecretDenyRules } from '../ambient-env';
import { getBundledCodexBinaryPath } from '@canopy/execution-engine/pipelines/config-paths';
import {
  getCanopyDataDir,
  getCanopySecureDataDir,
} from '@canopy/execution-engine/canopy-paths';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import { IPC_PRIVATE_CHANNELS } from '../../ipc/channel-policy';

const CANARY = 'canary-3b9d71c0-ambient';
const TRICKY = `canary-q'uote $HOME \`id\` "dq" \\ end`;
const scope: ChatSecretScope = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

let dir: string;
let mode: ApprovalMode;
let clock: number;
let store: ChatSecretStore;

function fakeEncryption(): {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(ciphertext: Buffer): string;
} {
  return {
    available: (): boolean => true,
    encrypt: (text): Buffer =>
      Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
    decrypt: (ciphertext): string =>
      Buffer.from(ciphertext.map((byte) => byte ^ 0x5a)).toString('utf8'),
  };
}

function commandSees(stubPath: string, name: string): string {
  return execFileSync(
    '/bin/sh',
    ['-c', `. "$1"; printf '%s' "\${${name}-<unset>}"`, 'sh', stubPath],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
  );
}

async function settle(done: () => boolean = () => false): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
}

const cleanUps: (() => void | Promise<void>)[] = [];

beforeEach(() => {
  dir = realpathSync.native(
    mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agent-ambient-')),
  );
  ambientDir = join(dir, 'ambient');
  mode = 'full-access';
  clock = Date.now();
  mockSettings.mockReset().mockResolvedValue({ status: 'unread' });
  mockDefaultMode = 'ask';
  mockTiers.project = { rules: [], unreadable: false };
  mockTiers.general = { rules: [], unreadable: false };
  store = new ChatSecretStore({
    filePath: (): string => join(dir, 'chat-secrets.json'),
    auditFilePath: (): string => join(dir, 'audit.jsonl'),
    encryption: fakeEncryption(),
    now: (): number => clock,
  });
  setChatSecretStoreForTests(store);
  resetDesktopExecutionSecretsForTests();
  resetAmbientSecretEnvForTests();
});

afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0).reverse()) await cleanUp();
  setChatSecretStoreForTests(null);
  resetAmbientSecretEnvForTests();
  try {
    await store.ensureLoaded();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const NAME = 'STRIPE_SECRET_KEY';
const getApprovalMode = (): ApprovalMode => mode;
const status = (): ReturnType<typeof ambientSecretEnvStatus> =>
  ambientSecretEnvStatus(scope);
const revoke = (): ReturnType<typeof revokeChatSecret> =>
  revokeChatSecret({ ...scope, name: NAME });
function setMode(next: ApprovalMode): Promise<void> {
  mode = next;
  return ambientSecretModeChanged(scope);
}
function duringNextRead(action: () => Promise<unknown> | void): void {
  const original = store.readForExecution.bind(store);
  jest
    .spyOn(store, 'readForExecution')
    .mockImplementationOnce(async (record, refs) => {
      const values = await original(record, refs);
      await action();
      return values;
    });
}

async function openClaude(
  options: { inheritedEnvFile?: string } = {},
): Promise<{
  stub: string;
  valuesPath: string;
  sees: (name?: string) => string;
  refresh: () => Promise<void>;
  dispose: () => Promise<void>;
}> {
  const ambient = await openClaudeAmbientSecretEnv({
    scope,
    getApprovalMode,
    ...options,
  });
  const stub = ambient?.env.CLAUDE_ENV_FILE;
  if (!ambient || !stub) throw new Error('no ambient env');
  cleanUps.push(() => ambient.dispose());
  return {
    stub,
    valuesPath: ambient.valuesPath,
    sees: (name = NAME) => commandSees(stub, name),
    refresh: async () => {
      await ambient.refresh();
    },
    dispose: () => ambient.dispose(),
  };
}
async function openCodex(
  restart = jest.fn(() => true),
): Promise<Awaited<ReturnType<typeof openCodexAmbientSecretEnv>>> {
  const launch = await openCodexAmbientSecretEnv({
    scope,
    getApprovalMode,
    restart,
  });
  cleanUps.push(() => launch.dispose());
  return launch;
}

describePosix('secrets in a Claude chat’s commands, in Full access', () => {
  it('come from an owner-only file outside the worktree that follows every change', async () => {
    const inheritedEnvFile = join(dir, 'user-env.sh');
    writeFileSync(inheritedEnvFile, 'export FROM_USER=yes\n');
    await store.put(scope, { [NAME]: CANARY });
    const chat = await openClaude({ inheritedEnvFile });
    expect(chat.stub.startsWith(ambientDir)).toBe(true);
    expect(readFileSync(chat.stub, 'utf8')).not.toContain(CANARY);
    expect(statSync(chat.valuesPath).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(chat.stub)).mode & 0o777).toBe(0o700);
    expect([chat.sees(), chat.sees('FROM_USER')]).toEqual([CANARY, 'yes']);
    await expect(status()).resolves.toBe('live');

    await store.put(scope, { DB_PASSWORD: TRICKY });
    await chat.refresh();
    expect(chat.sees('DB_PASSWORD')).toBe(TRICKY);

    expect((await revoke()).ok).toBe(true);
    expect(chat.sees()).toBe('<unset>');
    expect(readFileSync(chat.valuesPath, 'utf8')).not.toContain(CANARY);

    await setMode('ask');
    expect(existsSync(chat.valuesPath)).toBe(false);
    await chat.refresh();
    expect(existsSync(chat.valuesPath)).toBe(false);
    expect(chat.sees('DB_PASSWORD')).toBe('<unset>');
    await expect(status()).resolves.toBe('off');
    await setMode('full-access');
    await chat.refresh();
    expect(chat.sees('DB_PASSWORD')).toBe(TRICKY);

    await chat.dispose();
    expect(existsSync(dirname(chat.stub))).toBe(false);
    await expect(status()).resolves.toBe('none');
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ['the last one is removed', (): Promise<string[]> => store.remove(scope)],
    ['the chat ends', (): Promise<string[]> => store.endChat(scope)],
    [
      'their seven days run out',
      (): void => {
        clock += CHAT_SECRET_TTL_MS + 1;
        store.noticeExpired();
      },
    ],
  ])('leave the disk by themselves when %s', async (_when, end) => {
    await store.put(scope, { [NAME]: CANARY });
    const chat = await openClaude();
    expect(chat.sees()).toBe(CANARY);
    await end();
    await settle(() => !existsSync(chat.valuesPath));
    expect(existsSync(chat.valuesPath)).toBe(false);
    expect(chat.sees()).toBe('<unset>');
  });

  it('never include a session-only value on disk, even one that replaces a saved value mid-read', async () => {
    const session = 'canary-session-only-5a1c';
    await store.put(scope, { [NAME]: CANARY });
    await store.put(scope, { SESSION_TOKEN: session }, { sessionOnly: true });
    const first = await openClaude();
    const onDisk = readFileSync(first.valuesPath, 'utf8');
    expect(onDisk).toContain(`export ${NAME}=`);
    expect(onDisk).not.toMatch(/SESSION_TOKEN|canary-session/);
    expect(first.sees('SESSION_TOKEN')).toBe('<unset>');
    await first.dispose();
    expect((await openCodex()).env['SESSION_TOKEN']).toBe(session);

    const describeSecrets = store.describe.bind(store);
    jest.spyOn(store, 'describe').mockImplementationOnce(async (listed) => {
      const secrets = await describeSecrets(listed);
      await store.put(scope, { [NAME]: session }, { sessionOnly: true });
      return secrets;
    });
    valuesWrites.length = 0;
    const chat = await openClaude();
    await settle();
    expect(valuesWrites.map(({ content }) => content).join()).not.toContain(
      session,
    );
    expect(chat.sees()).toBe('<unset>');
  });

  it('are not written once the chat leaves Full access, even midway through a rewrite', async () => {
    await store.put(scope, { [NAME]: CANARY });
    const chat = await openClaude();
    let left = false;
    duringNextRead(async () => {
      await setMode('ask');
      left = true;
    });
    valuesWrites.length = 0;
    await store.put(scope, { SENTRY_DSN: 'canary-dsn' });
    await settle(() => left);
    await chat.refresh();
    expect(
      valuesWrites.filter((write) => write.mode !== 'full-access'),
    ).toEqual([]);
    expect(existsSync(chat.valuesPath)).toBe(false);
    expect(chat.sees()).toBe('<unset>');
    await expect(status()).resolves.toBe('off');
  });

  it('are reported as still there when a revoke cannot take one out of the file', async () => {
    await store.put(scope, { [NAME]: CANARY });
    const { valuesPath } = await openClaude();
    chmodSync(dirname(valuesPath), 0o500);
    cleanUps.push(() => chmodSync(dirname(valuesPath), 0o700));
    const revoked = await revoke();
    expect(revoked.ok).toBe(false);
    expect(revoked.error).toContain('Stop the chat');
    expect(revoked.error).not.toContain(CANARY);
    expect(revoked.error).not.toContain(NAME);
  });

  it('never set a name that steers the shell or the agent, and then show as off', async () => {
    await store.put(scope, { OPENAI_API_KEY: CANARY, PATH: CANARY });
    await store.put(scope, { SESSION_TOKEN: TRICKY }, { sessionOnly: true });
    const chat = await openClaude();
    expect(existsSync(chat.valuesPath)).toBe(false);
    await expect(status()).resolves.toBe('off');
    await store.put(scope, { [NAME]: CANARY });
    await chat.refresh();
    await expect(status()).resolves.toBe('live');
    expect(readFileSync(chat.valuesPath, 'utf8')).not.toMatch(
      /export (PATH|OPENAI_API_KEY)=/,
    );
  });

  it('are off outside Full access and on Windows, and files a crash left behind are removed', async () => {
    mkdirSync(join(ambientDir, 'stale-launch'), { recursive: true });
    const chat = await openClaude();
    await sweepStaleAmbientSecretEnv();
    expect(readdirSync(ambientDir)).toEqual([basename(dirname(chat.stub))]);
    await expect(
      openClaudeAmbientSecretEnv({ scope, getApprovalMode, platform: 'win32' }),
    ).resolves.toBeNull();
    mode = 'ask';
    await expect(
      openClaudeAmbientSecretEnv({ scope, getApprovalMode }),
    ).resolves.toBeNull();
  });
});

describe('secrets in a Codex chat’s process, in Full access', () => {
  it('are given at launch, and later ones after Restart to apply', async () => {
    await store.put(scope, { [NAME]: CANARY });
    let running = false;
    const restart = jest.fn(() => running);
    const launch = await openCodex(restart);
    expect(launch.env).toEqual({ [NAME]: CANARY });
    await expect(status()).resolves.toBe('live');
    await store.put(scope, { SENTRY_DSN: 'canary-dsn' });
    await expect(listChatSecrets(scope)).resolves.toMatchObject({
      ambient: 'restart',
    });
    expect(restart).not.toHaveBeenCalled();
    expect((await restartChatForSecrets(scope)).ok).toBe(false);
    running = true;
    await expect(restartChatForSecrets(scope)).resolves.toEqual({ ok: true });
    expect(restart).toHaveBeenCalledTimes(2);
    await expect(status()).resolves.toBe('restart-pending');

    launch.dispose();
    const next = await openCodex(restart);
    expect(next.env).toEqual({ [NAME]: CANARY, SENTRY_DSN: 'canary-dsn' });
    await expect(status()).resolves.toBe('live');
    await store.put(scope, { [NAME]: 'canary-rotated' });
    await expect(status()).resolves.toBe('restart');
    replaceLease();
    await expect(restartChatForSecrets(scope)).resolves.toEqual({ ok: true });
    expect(restart).toHaveBeenCalledTimes(3);
  });

  it('restart nothing while the background service is away, or with no process to restart', async () => {
    const restart = jest.fn(() => true);
    const launch = await openCodex(restart);
    daemonHost.online = false;
    try {
      expect((await restartChatForSecrets(scope)).ok).toBe(false);
    } finally {
      daemonHost.online = true;
    }
    expect(restart).not.toHaveBeenCalled();
    launch.dispose();
    await expect(restartForAmbientSecrets(scope)).resolves.toBe(false);
    expect((await restartChatForSecrets(scope)).ok).toBe(false);
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ['is revoked', revoke],
    ['is no longer allowed by the mode', (): Promise<void> => setMode('ask')],
    ['ends with its chat', (): Promise<string[]> => store.endChat(scope)],
    [
      'expires',
      (): void => {
        clock += CHAT_SECRET_TTL_MS + 1;
        store.noticeExpired();
      },
    ],
  ])('restart the process on their own when one %s', async (_what, end) => {
    await store.put(scope, { [NAME]: CANARY });
    const restart = jest.fn(() => true);
    const launch = await openCodex(restart);
    expect(launch.env).toEqual({ [NAME]: CANARY });
    await end();
    await settle(() => restart.mock.calls.length > 0);
    expect(restart).toHaveBeenCalledTimes(1);
    launch.dispose();
    expect((await openCodex()).env).toEqual({});
    await store.sweepExpired();
    await expect(status()).resolves.toBe('off');
  });

  it('restart a process that was still starting when one was revoked', async () => {
    await store.put(scope, { [NAME]: CANARY });
    let running = false;
    const restart = jest.fn(() => running);
    const launch = await openCodex(restart);
    await revoke();
    await settle(() => restart.mock.calls.length > 0);
    await expect(status()).resolves.not.toBe('restart-pending');
    running = true;
    launch.attached();
    await settle(() => restart.mock.calls.length > 1);
    expect(restart).toHaveBeenCalledTimes(2);
    await expect(status()).resolves.toBe('restart-pending');
  });

  it.each<[string, () => Promise<unknown> | void, Record<string, string>]>([
    ['a revoke', revoke, {}],
    [
      'leaving Full access',
      (): void => {
        mode = 'ask';
      },
      {},
    ],
    [
      'a new secret',
      (): Promise<() => Promise<void>> =>
        store.put(scope, { SENTRY_DSN: 'canary-dsn' }),
      { [NAME]: CANARY, SENTRY_DSN: 'canary-dsn' },
    ],
  ])(
    'reflect %s that lands while the launch reads them',
    async (_what, act, env) => {
      await store.put(scope, { [NAME]: CANARY });
      duringNextRead(act);
      expect((await openCodex()).env).toEqual(env);
      await expect(status()).resolves.toBe(NAME in env ? 'live' : 'off');
    },
  );

  it('all arrive, past the 64 one request may carry', async () => {
    const many = Array.from({ length: 70 }, (_, i): [string, string] => [
      `SECRET_${String(i)}`,
      `canary-many-${String(i)}`,
    ]);
    for (let start = 0; start < many.length; start += 20)
      await store.put(scope, Object.fromEntries(many.slice(start, start + 20)));
    expect((await openCodex()).env).toEqual(Object.fromEntries(many));
    await expect(status()).resolves.toBe('live');
  });

  it('never include a name that steers the agent, nor ask for a restart for one', async () => {
    await store.put(scope, { OPENAI_API_KEY: CANARY });
    expect((await openCodex()).env).toEqual({});
    await store.put(scope, { ANTHROPIC_API_KEY: CANARY });
    await expect(status()).resolves.toBe('off');
    await store.put(scope, { [NAME]: CANARY });
    await expect(status()).resolves.toBe('restart');
  });

  it('can be applied by a restart only from this computer’s own window', () => {
    expect(IPC_REMOTE_DISPOSITIONS.agentSecretsRestart).toBe('blocked');
    expect(IPC_PRIVATE_CHANNELS.has(IPC_CHANNELS.agentSecretsRestart)).toBe(
      true,
    );
  });

  it('follow one list of names that steer the shell or the agent, in the app and the background service', () => {
    const reserved = [
      ...RESERVED_AMBIENT_SECRET_NAMES,
      ...RESERVED_AMBIENT_SECRET_PREFIXES.map((prefix) => `${prefix}API_KEY`),
      'PATH',
      'HOME',
      'BASH_ENV',
      'LD_PRELOAD',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'CODEX_HOME',
      'CLAUDE_ENV_FILE',
    ];
    const ordinary = [NAME, 'GITHUB_TOKEN', 'PATHX', 'XPATH', 'HOME_DIR', 'A'];
    for (const isAllowed of [isAmbientSecretName, isDaemonAmbientSecretName]) {
      expect(reserved.filter((name) => isAllowed(name))).toEqual([]);
      expect(ordinary.filter((name) => isAllowed(name))).toEqual(ordinary);
    }
  });
});

describe('CAN-9909: a Codex chat whose turns core-daemon runs', () => {
  const runsCodex = (
    stored: object = {},
    chat: object = {},
  ): Record<string, unknown> => ({
    status: 'read',
    stored: { providerType: 'codex', approvalMode: 'full-access', ...stored },
    answered: [
      'providerType',
      'approvalMode',
      'planMode',
      'sessionApprovalRules',
    ],
    unreadable: [],
    personalTurn: true,
    model: 'gpt-5.5',
    ...chat,
  });
  const turns: AbortController[] = [];
  const hostedTurn = (
    deliver: () => Promise<boolean> = (): Promise<boolean> =>
      Promise.resolve(true),
  ): {
    readonly given: Promise<Readonly<Record<string, string>>>;
    readonly over: Promise<boolean>;
    readonly end: () => void;
  } => {
    const turn = new AbortController();
    turns.push(turn);
    const given = Promise.withResolvers<Readonly<Record<string, string>>>();
    const over = holdCodexCommandSecrets(scope, turn.signal, (values) => {
      given.resolve(values);
      return deliver();
    });
    return { given: given.promise, over, end: () => turn.abort() };
  };
  const becomes = async (
    status: Awaited<ReturnType<typeof ambientSecretEnvStatus>>,
  ): Promise<void> => {
    let now = await ambientSecretEnvStatus(scope);
    for (let i = 0; i < 100 && now !== status; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      now = await ambientSecretEnvStatus(scope);
    }
    expect(now).toBe(status);
  };

  beforeEach(() => {
    mockSettings.mockResolvedValue(runsCodex());
  });
  afterEach(() => {
    for (const turn of turns.splice(0)) turn.abort();
  });

  it('says that commands get a new secret from the next message, and offers no restart', async () => {
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    expect(await listChatSecrets(scope)).toMatchObject({
      secrets: [{ name: 'STRIPE_SECRET_KEY' }],
      ambient: 'next-message',
    });
    expect(mockSettings).toHaveBeenCalledWith(scope);
    expect((await restartChatForSecrets(scope)).ok).toBe(false);
    expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
  });

  it('follows the default access of the project in a chat that never saved one', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    mockSettings.mockResolvedValue({
      ...runsCodex(),
      stored: { providerType: 'codex', planMode: false },
    });
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
    mockDefaultMode = 'full-access';
    expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
    mockSettings.mockResolvedValue(runsCodex({ approvalMode: 'ask' }));
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
  });

  it("says live once a turn's commands have the values, never earlier, and tells the window", async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    const seen: string[] = [];
    const stop = subscribeAmbientSecretEnvStatus(({ chatId }) =>
      seen.push(chatId),
    );
    try {
      const refused = hostedTurn(() => Promise.resolve(false));
      await expect(refused.over).resolves.toBe(false);
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      expect(seen).toEqual([]);

      const arrived = Promise.withResolvers<boolean>();
      const turn = hostedTurn(() => arrived.promise);
      expect(await turn.given).toEqual({ STRIPE_SECRET_KEY: CANARY });
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      arrived.resolve(true);
      await becomes('live');
      expect(seen).toEqual([scope.chatId]);
      turn.end();
      await turn.over;
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      expect(seen).toEqual([scope.chatId, scope.chatId]);
    } finally {
      stop();
    }
  });

  describe('with a later turn that core-daemon gives no values', () => {
    let feed: ReturnType<typeof createChatSecretGuardFeed>;
    const asked = jest.fn();
    const commandsOf = (
      startedBy: 'ordinary' | 'outside_event' | 'bot',
    ): ReturnType<typeof openCodexCommandSecrets> => {
      const turn = new AbortController();
      turns.push(turn);
      return openCodexCommandSecrets(
        {
          guard: daemonGuard,
          app: {
            supportsCodexAmbient: (): boolean => true,
            onLost: (): (() => void) => (): void => undefined,
            call: async (chat, call, signal) => {
              asked(call.op);
              if (call.op !== 'ambient.codex')
                throw new Error('Unexpected request.');
              return (await feed.holdCodex(chat, call.launchId, signal))
                ? { outcome: 'done' }
                : { outcome: 'unavailable' };
            },
          },
        },
        scope,
        dir,
        { turnRunId: 'run-1', signal: turn.signal },
        () => Promise.resolve(startedBy),
      );
    };
    beforeEach(async () => {
      asked.mockClear();
      feed = createChatSecretGuardFeed({
        send: sendAgentSecretCall,
        onDaemonReady: (): (() => void) => (): void => undefined,
      });
      store.setGuardGate((state) => feed.tell(state));
      await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
      const first = await commandsOf('ordinary');
      expect(first?.env).toEqual({ STRIPE_SECRET_KEY: CANARY });
      await becomes('live');
      first?.close();
      await becomes('next-message');
    });
    afterEach(() => feed.stop());

    it.each(['outside_event', 'bot'] as const)(
      'never says live for a turn of %s',
      async (startedBy) => {
        await expect(commandsOf(startedBy)).resolves.toBeNull();
        expect(asked).toHaveBeenCalledTimes(1);
        expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      },
    );

    it('never says live when the person goes back to Full access during a reply in Ask', async () => {
      mockSettings.mockResolvedValue(runsCodex({ approvalMode: 'ask' }));
      expect(await ambientSecretEnvStatus(scope)).toBe('none');
      mockSettings.mockResolvedValue(runsCodex());
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      expect((await commandsOf('ordinary'))?.env).toEqual({
        STRIPE_SECRET_KEY: CANARY,
      });
      await becomes('live');
    });
  });

  describe('when core-daemon asks the app for the values of a turn in Full access', () => {
    const commands = (
      chat: ChatSecretScope = scope,
    ): ReturnType<typeof openCodexCommandSecrets> => {
      const turn = new AbortController();
      turns.push(turn);
      return openCodexCommandSecrets(
        {
          guard: daemonGuard,
          app: {
            supportsCodexAmbient: (): boolean => true,
            onLost: (): (() => void) => (): void => undefined,
            call: (of, call, signal) =>
              answerDaemonAgentSecrets(
                { kind: 'owner.agentSecrets', ...of, call },
                signal,
              ),
          },
        },
        chat,
        dir,
        { turnRunId: 'run-1', signal: turn.signal },
        () => Promise.resolve('ordinary'),
      );
    };
    const neverSavedAMode = {
      ...runsCodex(),
      stored: { providerType: 'codex', planMode: false },
    };
    const follow = (next: ChatSecretStore): void => {
      store = next;
      setChatSecretStoreForTests(store);
      mockFeed = createChatSecretGuardFeed({
        send: sendAgentSecretCall,
        onDaemonReady: (): (() => void) => (): void => undefined,
      });
      store.setGuardGate((state) => mockFeed.tell(state));
    };
    beforeEach(async () => {
      follow(store);
      await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
      mockDefaultMode = 'full-access';
      mockSettings.mockResolvedValue(neverSavedAMode);
    });
    afterEach(() => mockFeed.stop());

    it("gives them to a chat on the project's default Full access", async () => {
      expect((await commands())?.env).toEqual({ STRIPE_SECRET_KEY: CANARY });
      await becomes('live');
    });

    it('gives them to a chat that saved Full access in a project whose default is Ask', async () => {
      mockDefaultMode = 'ask';
      mockSettings.mockResolvedValue(runsCodex());
      expect((await commands())?.env).toEqual({ STRIPE_SECRET_KEY: CANARY });
    });

    it.each<[string, () => void]>([
      [
        'the default is Ask',
        (): void => {
          mockDefaultMode = 'ask';
        },
      ],
      [
        'the chat saved Ask and the default is Full access',
        (): void => {
          mockSettings.mockResolvedValue(runsCodex({ approvalMode: 'ask' }));
        },
      ],
      [
        'the saved access cannot be read',
        (): void => {
          mockSettings.mockResolvedValue({
            ...neverSavedAMode,
            unreadable: ['approvalMode'],
          });
        },
      ],
      [
        "the project's settings with the default cannot be read",
        (): void => {
          mockTiers.project = { rules: [], unreadable: true };
        },
      ],
      [
        'the general settings with the default cannot be read',
        (): void => {
          mockTiers.general = { rules: [], unreadable: true };
        },
      ],
      [
        "the chat's own rules cannot be read",
        (): void => {
          mockSettings.mockResolvedValue({
            ...neverSavedAMode,
            unreadable: ['sessionApprovalRules'],
          });
        },
      ],
      [
        'a rule denies something',
        (): void => {
          mockTiers.project = {
            rules: [{ behavior: 'deny' }],
            unreadable: false,
          };
        },
      ],
      [
        'the chat is in Plan mode',
        (): void => {
          mockSettings.mockResolvedValue(runsCodex({ planMode: true }));
        },
      ],
      [
        'Plan mode cannot be read',
        (): void => {
          mockSettings.mockResolvedValue({
            ...neverSavedAMode,
            unreadable: ['planMode'],
          });
        },
      ],
    ])('refuses them when %s', async (_what, given) => {
      given();
      await expect(commands()).rejects.toThrow('Saved secrets are unavailable');
      expect(await ambientSecretEnvStatus(scope)).not.toBe('live');
    });

    it("runs another chat's message while a secret is kept only in memory, which nothing on disk shows", async () => {
      const root = join(dir, 'root');
      follow(
        new ChatSecretStore({
          filePath: (): string => join(root, 'agent-secrets/chat-secrets.json'),
          auditFilePath: (): string => join(root, 'audit.jsonl'),
          encryption: { ...fakeEncryption(), available: (): boolean => false },
        }),
      );
      const other = { ...scope, chatId: 'chat-2' };
      await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
      await expect(
        readChatSecretPresence({ dataRoot: root, scope: other }),
      ).resolves.toEqual({
        current: 'absent',
        currentAmbient: 'absent',
        allChats: 'absent',
        files: 'absent',
        ambient: 'absent',
      });
      await expect(commands(other)).resolves.toBeNull();
    });
  });

  it('still says live for a turn that has the values when Plan mode is chosen for the next one', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    const turn = hostedTurn();
    await becomes('live');
    mockSettings.mockResolvedValue(runsCodex({ planMode: true }));
    expect(await ambientSecretEnvStatus(scope)).toBe('live');
    turn.end();
    await turn.over;
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
  });

  it('never says live for a turn that ended while its values were on the way', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    const arrived = Promise.withResolvers<boolean>();
    const turn = hostedTurn(() => arrived.promise);
    await turn.given;
    turn.end();
    arrived.resolve(true);
    await turn.over;
    expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
  });

  it.each(['added', 'replaced'])(
    'says from the next message again when a secret is %s after a turn got its values',
    async (change) => {
      await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
      const turn = hostedTurn();
      await becomes('live');
      await store.put(
        scope,
        change === 'added'
          ? { SENTRY_DSN: 'canary-dsn-value' }
          : { STRIPE_SECRET_KEY: 'canary-rotated-value' },
      );
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
      turn.end();
      await turn.over;
      const next = hostedTurn();
      expect(Object.keys(await next.given).length).toBe(
        change === 'added' ? 2 : 1,
      );
      await becomes('live');
    },
  );

  it('takes a revoked secret away from the running turn and from the next one, and the state follows', async () => {
    await store.put(scope, {
      STRIPE_SECRET_KEY: CANARY,
      SENTRY_DSN: 'canary-dsn-value',
    });
    const turn = hostedTurn();
    await becomes('live');
    expect(
      await revokeChatSecret({ ...scope, name: 'STRIPE_SECRET_KEY' }),
    ).toEqual({ ok: true });
    await expect(turn.over).resolves.toBe(false);
    await becomes('next-message');
    const next = hostedTurn();
    expect(await next.given).toEqual({ SENTRY_DSN: 'canary-dsn-value' });
    await becomes('live');
    await revokeChatSecret({ ...scope, name: 'SENTRY_DSN' });
    await expect(next.over).resolves.toBe(false);
    expect(await listChatSecrets(scope)).toEqual({
      secrets: [],
      ambient: 'none',
    });
    await expect(hostedTurn().over).resolves.toBe(true);
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
  });

  it.each<[string, object, Partial<ChatSecretScope>?, string?]>([
    ['on another agent', runsCodex({ providerType: 'cursor' })],
    ['in Ask', runsCodex({ approvalMode: 'ask' })],
    ['whose default is Ask', runsCodex({ approvalMode: undefined })],
    [
      'whose access cannot be read',
      runsCodex({}, { unreadable: ['approvalMode'] }),
    ],
    ['in Plan mode', runsCodex({ planMode: true })],
    [
      'whose Plan mode cannot be read',
      runsCodex({}, { unreadable: ['planMode'] }),
    ],
    [
      'with a deny rule of its own',
      runsCodex({ sessionApprovalRules: [{ behavior: 'deny' }] }),
    ],
    [
      'with a rule of an unknown kind',
      runsCodex({ sessionApprovalRules: [{ behavior: 'newer' }] }),
    ],
    [
      'whose own rules cannot be read',
      runsCodex({}, { unreadable: ['sessionApprovalRules'] }),
    ],
    [
      'whose own rules were not answered',
      runsCodex({}, { answered: ['providerType', 'approvalMode'] }),
    ],
    ['whose settings cannot be read', { status: 'unread' }],
    ['for an organization', runsCodex({}, { personalTurn: false })],
    ['on a local model', runsCodex({}, { model: 'ollama-qwen3' })],
    ['of a Bot', runsCodex(), { projectId: 'app-advisor' }],
    [
      'with only a name that commands never get',
      runsCodex(),
      {},
      'OPENAI_API_KEY',
    ],
  ])(
    'promises nothing in a chat %s',
    async (_what, settings, other = {}, name = 'STRIPE_SECRET_KEY') => {
      const chat = { ...scope, ...other };
      mockSettings.mockResolvedValue(settings);
      await store.put(chat, { [name]: CANARY });
      expect(await ambientSecretEnvStatus(chat)).toBe('none');
    },
  );

  it.each<['project' | 'general', string, Tier]>([
    [
      'project',
      'a deny rule',
      {
        rules: [{ behavior: 'allow' }, { behavior: 'deny' }],
        unreadable: false,
      },
    ],
    [
      'general',
      'a deny rule',
      { rules: [{ behavior: 'deny' }], unreadable: false },
    ],
    ['project', 'rules that cannot be read', { rules: [], unreadable: true }],
    ['general', 'rules that cannot be read', { rules: [], unreadable: true }],
  ])(
    'promises nothing in a chat with %s settings that hold %s',
    async (place, _what, tier) => {
      await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
      mockTiers[place] = tier;
      expect(await ambientSecretEnvStatus(scope)).toBe('none');
      mockTiers[place] = { rules: [{ behavior: 'allow' }], unreadable: false };
      expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
    },
  );

  it('tells the window when a setting behind the state is saved, and for no other', () => {
    const told: unknown[] = [];
    startChatSecretNotifications((event) => told.push(event));
    const saved = (patch: ChatTabMetadataPatch): void =>
      daemonChatCommitFeed.commit({
        schemaVersion: 1,
        eventId: 'event-1',
        occurredAt: '2026-12-28T00:00:00.000Z',
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        baseRevision: 1,
        revision: 2,
        changes: [{ type: 'tab.metadata_patched', tabId: scope.chatId, patch }],
      });
    saved({ title: 'Another name', unread: true });
    expect(told).toEqual([]);
    for (const patch of [
      { planMode: true },
      { providerType: 'cursor' as const },
      { model: 'gpt-5.5' as const },
    ]) {
      told.length = 0;
      saved(patch);
      expect(told).toEqual([{ ...scope, valuesChanged: false }]);
    }
  });

  it('stops saying live once the chat leaves Full access', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    const turn = hostedTurn();
    await becomes('live');
    turn.end();
    await turn.over;
    mockSettings.mockResolvedValue(runsCodex({ approvalMode: 'ask' }));
    expect(await ambientSecretEnvStatus(scope)).toBe('none');
  });

  it('keeps the notice and the button for a Codex the app started, also after a turn in core-daemon', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    const turn = hostedTurn();
    await becomes('live');
    turn.end();
    await turn.over;
    const restart = jest.fn(() => true);
    const launch = await openCodexAmbientSecretEnv({
      scope,
      getApprovalMode: () => mode,
      restart,
    });
    expect(await ambientSecretEnvStatus(scope)).toBe('live');
    await store.put(scope, { SENTRY_DSN: 'canary-dsn-value' });
    expect(await ambientSecretEnvStatus(scope)).toBe('restart');
    expect(await restartChatForSecrets(scope)).toEqual({ ok: true });
    expect(restart).toHaveBeenCalledTimes(1);
    launch.dispose();
    expect(await ambientSecretEnvStatus(scope)).toBe('next-message');
  });

  it('believes a Codex that the app starts while the chat is being read', async () => {
    await store.put(scope, { STRIPE_SECRET_KEY: CANARY });
    let launch: Awaited<ReturnType<typeof openCodexAmbientSecretEnv>> | null =
      null;
    mockSettings.mockImplementationOnce(async () => {
      launch = await openCodexAmbientSecretEnv({
        scope,
        getApprovalMode: () => mode,
        restart: () => true,
      });
      return runsCodex();
    });
    expect(await ambientSecretEnvStatus(scope)).toBe('live');
    (launch as { dispose(): void } | null)?.dispose();
  });
});

function toml(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .map(([key, child]) => `${JSON.stringify(key)}=${toml(child)}`)
      .join(',')}}`;
  throw new Error('unsupported TOML value');
}

function bundledCodexBinary(): string {
  const previous = process.env.CANOPY_ENV;
  process.env.CANOPY_ENV = 'development';
  try {
    return getBundledCodexBinaryPath();
  } finally {
    if (previous === undefined) delete process.env.CANOPY_ENV;
    else process.env.CANOPY_ENV = previous;
  }
}

function codexSandboxCat(options: {
  readonly codex: string;
  readonly codexHome: string;
  readonly cwd: string;
  readonly profiles: object;
  readonly profileName: string;
  readonly path: string;
}): { status: number; output: string } {
  const definitions = Object.entries(options.profiles).flatMap(
    ([name, profile]) => ['-c', `permissions.${name}=${toml(profile)}`],
  );
  try {
    const output = execFileSync(
      options.codex,
      [
        'sandbox',
        '-P',
        options.profileName,
        ...definitions,
        '--',
        'cat',
        options.path,
      ],
      {
        cwd: options.cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? options.cwd,
          CODEX_HOME: options.codexHome,
        },
        timeout: 60_000,
      },
    );
    return { status: 0, output };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    return { status: failed.status ?? -1, output: failed.stdout ?? '' };
  }
}

type Run = { status: number; output: string };
const OK: Run = { status: 0, output: 'ok' };
const expectDenied = (run: Run): void => {
  expect(run.status).not.toBe(0);
  expect(run.output).not.toContain(CANARY);
};
function useDaemonCodex(dataRoot: string): void {
  const before = getCodexRuntimeHostHooks();
  cleanUps.push(async () => {
    await shutdownDaemonPipelineCodexRuntime();
    configureCodexRuntimeHostHooks(before);
  });
  acquireDaemonPipelineCodexRuntime({
    dataRoot,
    mcpLauncher: { command: process.execPath, args: [] },
    onProcess: () => undefined,
  });
}

function useDaemonChatCodex(dataRoot: string): void {
  const before = getCodexRuntimeHostHooks();
  const host = createDaemonAgentHostCodexRuntime({ dataRoot });
  cleanUps.push(async () => {
    await host.shutdown();
    configureCodexRuntimeHostHooks(before);
  });
  host.acquire();
}

describePosix('a chat’s secrets stay out of reach of other agents', () => {
  it('a sandboxed Codex in another chat cannot read them', async () => {
    ambientDir = join(dir, 'ambient [1]');
    await store.put(scope, { [NAME]: CANARY });
    const { valuesPath } = await openClaude();
    expect(readFileSync(valuesPath, 'utf8')).toContain(CANARY);
    const cwd = mkdtempSync(join(dir, 'chat-b-'));
    const readable = join(cwd, 'notes.txt');
    writeFileSync(readable, 'ok');
    const profiles = codexCanopyPermissionProfiles('linux');
    if (!profiles) throw new Error('no profiles');
    const codex = bundledCodexBinary();
    const codexHome = mkdtempSync(join(dir, 'codex-home-'));
    const cat = (path: string, profileName: string): Run =>
      codexSandboxCat({ codex, codexHome, cwd, profiles, profileName, path });
    expect(cat(readable, CODEX_DANGER_FULL_ACCESS_PROFILE)).toEqual(OK);
    for (const profile of [
      CODEX_CANOPY_READ_ONLY_PROFILE,
      CODEX_CONFINED_WORKSPACE_PROFILE,
    ]) {
      expect(cat(readable, profile)).toEqual(OK);
      expectDenied(cat(valuesPath, profile));
    }
  }, 120_000);

  it('a Codex chat outside Full access runs in that sandbox, and is reopened when its thread is not', () => {
    const readOnly = {
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    };
    expect(codexThreadSandboxFields('ask', 'linux')).toEqual({
      permissions: CODEX_CANOPY_READ_ONLY_PROFILE,
    });
    expect(codexThreadSandboxFields('full-access', 'linux')).toEqual({
      sandbox: 'danger-full-access',
    });
    let threadKind = codexThreadSandboxKind('ask', 'linux');
    for (const [turnMode, fields, kind] of [
      ['ask', {}, 'profile'],
      [
        'full-access',
        { sandboxPolicy: { type: 'dangerFullAccess' } },
        'legacy',
      ],
      ['ask', readOnly, 'legacy'],
    ] as const) {
      const turn = codexTurnSandbox(turnMode, dir, threadKind, 'linux');
      expect(turn).toEqual({ fields, threadKind: kind });
      threadKind = turn.threadKind;
    }
    expect([
      codexNeedsSandboxReopen('legacy', 'ask', 'linux'),
      codexNeedsSandboxReopen('profile', 'ask', 'linux'),
      codexNeedsSandboxReopen('legacy', 'full-access', 'linux'),
      codexNeedsSandboxReopen(null, 'ask', 'linux'),
      codexNeedsSandboxReopen('legacy', 'ask', 'win32'),
    ]).toEqual([true, false, false, false, false]);
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const sandboxed = platform !== 'win32';
      expect([
        codexDefaultPermissionsFor('full-access', platform),
        codexDefaultPermissionsFor('ask', platform),
        codexCanopyPermissionProfiles(platform) !== null,
        codexThreadSandboxKind('ask', platform),
        codexThreadSandboxKind('full-access', platform),
      ]).toEqual([
        sandboxed ? CODEX_DANGER_FULL_ACCESS_PROFILE : null,
        sandboxed ? CODEX_CANOPY_READ_ONLY_PROFILE : null,
        sandboxed,
        sandboxed ? 'profile' : 'legacy',
        'legacy',
      ]);
    }
  });

  it('helper, pipeline, delegated and Claude agents are denied the folder too', () => {
    const denied = codexSandboxDeniedReadPathsFor('linux');
    expect(denied).toEqual([
      ambientDir,
      agentSecretAmbientEnvDirUnder(getCanopyDataDir()),
      join(getCanopyDataDir(), 'runtime'),
    ]);
    expect(codexSandboxDeniedReadPathsFor('win32')).toEqual([]);
    for (const [sandbox, profile] of [
      ['read-only', CODEX_CANOPY_READ_ONLY_PROFILE],
      ['workspace-write', CODEX_CONFINED_WORKSPACE_PROFILE],
    ] as const) {
      const confined = confineCodexThreadSandbox(
        { cwd: dir, sandbox, config: { model: 'm' } },
        denied,
      );
      expect(confined).toMatchObject({
        sandbox: null,
        permissions: profile,
        config: { model: 'm', default_permissions: profile },
      });
      expect(JSON.stringify(confined.config)).toContain(ambientDir);
    }
    for (const [thread, paths] of [
      [{ cwd: dir, sandbox: 'danger-full-access' as const }, denied],
      [{ cwd: dir, permissions: 'own_profile' }, denied],
      [{ cwd: dir, sandbox: 'read-only' as const }, []],
    ] as const)
      expect(confineCodexThreadSandbox(thread, paths)).toBe(thread);
    const delegated = buildCodexDelegationPermissionProfiles({ cwd: dir });
    for (const profile of Object.values(delegated))
      expect(profile?.filesystem[ambientDir]).toBe('deny');
    expect(ambientSecretDenyRules()).toEqual([
      `Read(/${ambientDir}/**)`,
      `Edit(/${ambientDir}/**)`,
    ]);
    const root = mkdtempSync(join(dir, 'app-root-'));
    symlinkSync(root, join(dir, 'linked-app-root'));
    ambientDir = agentSecretAmbientEnvDirUnder(join(dir, 'linked-app-root'));
    const linkedList = codexSandboxDeniedReadPathsFor('linux');
    expect(linkedList).toContain(agentSecretAmbientEnvDirUnder(root));
    expect(linkedList).not.toContain(ambientDir);
  });

  it('pipeline steps and chats in the background service are denied the folder and the runtime folder under its data', async () => {
    for (const use of [useDaemonCodex, useDaemonChatCodex]) {
      const dataRoot = mkdtempSync(join(dir, 'daemon-root-'));
      use(dataRoot);
      expect(codexSandboxDeniedReadPaths()).toEqual([
        agentSecretAmbientEnvDirUnder(dataRoot),
        join(dataRoot, 'runtime'),
      ]);
      const confined = confineCodexThreadSandbox({
        cwd: dir,
        sandbox: 'read-only',
      });
      expect(confined).toMatchObject({
        sandbox: null,
        permissions: 'canopy_read_only',
      });
      expect(JSON.stringify(confined)).toContain(join(dataRoot, 'runtime'));
      await cleanUps.pop()?.();
    }
  });

  (process.platform === 'linux' ? it : it.skip)(
    "an agent in the bundled Codex's sandbox can't read the runtime folder, and its other commands run with or without that folder",
    () => {
      const dataRoot = mkdtempSync(join(dir, 'daemon-root-'));
      const linkedRoot = join(dir, 'linked-root');
      symlinkSync(dataRoot, linkedRoot);
      const readable = join(dir, 'notes.txt');
      writeFileSync(readable, 'ok');
      const file = join('runtime', 'core.token');
      const codex = bundledCodexBinary();
      const codexHome = mkdtempSync(join(dir, 'codex-home-'));
      const cat = (root: string, profileName: string, path: string): Run => {
        const profiles = codexConfinedPermissionProfiles(
          daemonHostSandboxDeniedReadPaths(root, {
            secureDataRoot: join(root, 'secure-storage'),
            platform: 'linux',
          }),
        );
        if (!profiles) throw new Error('no profiles');
        return codexSandboxCat({
          codex,
          codexHome,
          cwd: dir,
          profiles,
          profileName,
          path,
        });
      };
      const confined = [
        CODEX_CANOPY_READ_ONLY_PROFILE,
        CODEX_CONFINED_WORKSPACE_PROFILE,
      ];
      for (const profile of confined)
        expect(cat(dataRoot, profile, readable)).toEqual(OK);
      mkdirSync(join(dataRoot, 'runtime'), { mode: 0o700 });
      writeFileSync(join(dataRoot, file), CANARY, { mode: 0o600 });
      expect(cat(dataRoot, ':read-only', join(dataRoot, file))).toEqual({
        status: 0,
        output: CANARY,
      });
      for (const profile of confined)
        for (const root of [dataRoot, linkedRoot]) {
          expect(cat(root, profile, readable)).toEqual(OK);
          for (const path of [join(dataRoot, file), join(linkedRoot, file)])
            expectDenied(cat(root, profile, path));
        }
    },
    180_000,
  );

  (process.platform === 'linux' ? it : it.skip)(
    "a daemon host's pipeline step can't read the vault key folder in the bundled Codex's sandbox",
    async () => {
      const dataRoot = mkdtempSync(join(dir, 'daemon-root-'));
      const secureDataRoot = join(`${dataRoot}/data [1] `, 'secure-storage');
      const key = join(secureDataRoot, 'vault-key', 'synthetic.key');
      const readable = join(secureDataRoot, 'readable.txt');
      const ambientValues = join(
        agentSecretAmbientEnvDirUnder(dataRoot),
        'launch',
        'values',
      );
      mkdirSync(dirname(key), { recursive: true, mode: 0o700 });
      writeFileSync(key, CANARY, { mode: 0o600 });
      writeFileSync(readable, 'ok');
      mkdirSync(dirname(ambientValues), { recursive: true, mode: 0o700 });
      writeFileSync(ambientValues, CANARY, { mode: 0o600 });
      expect(readFileSync(key, 'utf8')).toBe(CANARY);
      const before = getCodexRuntimeHostHooks();
      try {
        acquireDaemonPipelineCodexRuntime({
          dataRoot,
          secureDataRoot,
          mcpLauncher: { command: process.execPath, args: [] },
          onProcess: () => undefined,
        });
        const step: Parameters<typeof confineCodexThreadSandbox>[0] = {
          sandbox: 'read-only',
        };
        const confined = confineCodexThreadSandbox(step);
        const profileName = confined.permissions;
        const profiles = confined.config?.permissions;
        if (
          !profileName ||
          !profiles ||
          typeof profiles !== 'object' ||
          Array.isArray(profiles)
        )
          throw new Error('no confined profile');
        const codex = bundledCodexBinary();
        const run = (
          path: string,
          name: string = profileName,
        ): { status: number; output: string } =>
          codexSandboxCat({
            codex,
            codexHome: mkdtempSync(join(dir, 'codex-home-')),
            cwd: dir,
            profiles,
            profileName: name,
            path,
          });
        expect(run(readable)).toEqual({ status: 0, output: 'ok' });
        expect(run(key, ':read-only')).toEqual({ status: 0, output: CANARY });
        const denied = run(key);
        expect(denied.status).not.toBe(0);
        expect(denied.output).not.toContain(CANARY);
        expect(run(ambientValues, ':read-only')).toEqual({
          status: 0,
          output: CANARY,
        });
        const deniedAmbient = run(ambientValues);
        expect(deniedAmbient.status).not.toBe(0);
        expect(deniedAmbient.output).not.toContain(CANARY);
      } finally {
        await shutdownDaemonPipelineCodexRuntime();
        configureCodexRuntimeHostHooks(before);
      }
    },
    120_000,
  );

  it.each([
    [
      'app',
      (): Promise<void> =>
        jest.isolateModulesAsync(async () => {
          await import('../../lifecycle/build-storage-startup');
        }),
    ],
    [
      'background service',
      async (): Promise<void> => {
        const { daemonDataFolder } =
          await import('../../../../../core-daemon/src/data-folder');
        daemonDataFolder(getCanopyDataDir(), {
          brandId: 'canopy',
          build: 'dev',
        });
      },
    ],
  ])(
    'the %s keeps its first data folders on the list when their link changes',
    async (_name, start) => {
      const first = mkdtempSync(join(dir, 'first-root-'));
      const second = mkdtempSync(join(dir, 'second-root-'));
      const link = join(dir, 'changing-root');
      const point = (target: string): void => {
        rmSync(link, { force: true });
        symlinkSync(target, link);
      };
      const names = ['CANOPY_DATA_DIR', 'CANOPY_SECURE_DATA_DIR'] as const;
      const before = names.map((name) => process.env[name]);
      const set = (values: readonly (string | undefined)[]): void =>
        names.forEach((name, index) => {
          const value = values[index];
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        });
      const list = (): string[] =>
        daemonHostSandboxDeniedReadPaths(getCanopyDataDir(), {
          secureDataRoot: getCanopySecureDataDir(),
          platform: 'linux',
        });
      try {
        for (const values of [
          [link, undefined],
          [first, join(link, 'secure-storage')],
        ]) {
          point(first);
          set(values);
          await start();
          const denied = list();
          expect(denied).toEqual(
            expect.arrayContaining([
              agentSecretAmbientEnvDirUnder(first),
              join(first, 'runtime'),
              join(first, 'secure-storage', 'vault-key'),
            ]),
          );
          point(second);
          expect(list()).toEqual(denied);
        }
      } finally {
        set(before);
      }
    },
  );
});
