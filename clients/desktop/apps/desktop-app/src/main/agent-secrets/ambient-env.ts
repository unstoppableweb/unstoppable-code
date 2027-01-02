import {
  attachManagedSecrets,
  forgetBinding,
  restartManagedSecrets,
} from './daemon-broker';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { SENTINEL_CHAT_PROJECT_IDS } from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import { appChatSurfaceOf } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ambientSecretDenyRulesFor,
  CLAUDE_AMBIENT_ENV_STUB,
} from '@canopy/core-runtime/node/agent/secrets';
import type {
  AgentSecretsAmbientStatus,
  ApprovalMode,
  ApprovalRule,
} from '@canopy/desktop-shared/types';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { EXECUTION_SECRET_BINDINGS_MAX } from '@canopy/protocol/canopy-core/worker';
import type { HostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getAgentSecretAmbientEnvDir } from '../lib/paths';
import {
  chatSecretBindings,
  getChatSecretStore,
  type ChatSecretScope,
  type ChatSecretSummary,
} from './chat-secret-store';

const RESERVED_AMBIENT_NAMES = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PS4',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'CLAUDE_ENV_FILE',
]);
const RESERVED_AMBIENT_PREFIXES = [
  'CLAUDE_',
  'ANTHROPIC_',
  'CODEX_',
  'OPENAI_',
  'RUST_',
  'CANOPY_',
];

export function ambientSecretDenyRules(): string[] {
  return ambientSecretDenyRulesFor(getAgentSecretAmbientEnvDir());
}

export function isAmbientSecretName(name: string): boolean {
  return (
    !RESERVED_AMBIENT_NAMES.has(name) &&
    !RESERVED_AMBIENT_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

export type AmbientSecretEnvStatus = AgentSecretsAmbientStatus;

function chatKey(scope: ChatSecretScope): string {
  return [scope.projectId, scope.worktreeId, scope.chatId].join('\0');
}

function sameScope(a: ChatSecretScope, b: ChatSecretScope): boolean {
  return chatKey(a) === chatKey(b);
}

function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

async function readHeldValues(
  scope: ChatSecretScope,
  names: readonly string[],
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (
    let start = 0;
    start < names.length;
    start += EXECUTION_SECRET_BINDINGS_MAX
  )
    Object.assign(
      values,
      await readHeldValueBatch(
        scope,
        names.slice(start, start + EXECUTION_SECRET_BINDINGS_MAX),
      ),
    );
  return values;
}

async function readHeldValueBatch(
  scope: ChatSecretScope,
  names: readonly string[],
): Promise<Record<string, string>> {
  if (!names.length) return {};
  const bindings = chatSecretBindings(
    scope,
    Object.fromEntries(names.map((name) => [name, name])),
  );
  const audience = {
    operation: 'agent.secret.ambient',
    key: randomUUID(),
  } as const;
  const grants = getDesktopExecutionSecrets();
  const handle = grants.stage(audience, bindings);
  try {
    const redeemed = await grants.redeem(
      { audience, bindings },
      new AbortController().signal,
    );
    return { ...redeemed.env };
  } finally {
    handle.revoke();
  }
}

const AMBIENT_READ_ATTEMPTS = 3;

interface AmbientRead {
  readonly values: Record<string, string>;
  readonly fingerprint: string | null;
}

export async function holdCodexCommandSecrets(
  scope: ChatSecretScope,
  signal: AbortSignal,
  deliver: (
    values: Readonly<Record<string, string>>,
    revision: number,
  ) => Promise<boolean>,
): Promise<boolean> {
  const store = getChatSecretStore();
  const revision = store.valuesRevision(scope);
  const secrets = await eligibleSecrets(scope, { strict: true });
  const values = await readHeldValues(
    scope,
    secrets.map(({ name }) => name),
  );
  if (signal.aborted || revision !== store.valuesRevision(scope)) return false;
  if (
    secrets.some(
      ({ name }) => !Object.prototype.hasOwnProperty.call(values, name),
    )
  )
    return false;
  const env = Object.fromEntries(
    Object.entries(values).filter(([, value]) => !value.includes('\0')),
  );
  const applied = secrets.filter(({ name }) =>
    Object.prototype.hasOwnProperty.call(env, name),
  );
  if (!applied.length) return true;
  const ended = new AbortController();
  const given: HostedTurnValues = {
    fingerprint: ambientFingerprint(secrets),
  };
  const stop = (): void => ended.abort();
  const unsubscribe = store.subscribe((changed, change) => {
    if (change !== 'values' || !sameScope(scope, changed)) return;
    void store.describe(scope).then((held) => {
      if (
        applied.some(
          ({ name, serial }) =>
            !held.some(
              (entry) => entry.name === name && entry.serial === serial,
            ),
        )
      )
        stop();
    }, stop);
  });
  const lifetime = AbortSignal.any([signal, ended.signal]);
  try {
    if (!(await deliver(env, revision))) return false;
    if (!lifetime.aborted) {
      valuesOfRunningHostedTurns.set(chatKey(scope), given);
      notifyStatus(scope);
      await new Promise<void>((resolve) =>
        lifetime.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
    return false;
  } finally {
    unsubscribe();
    forgetValuesOfEndedTurn(scope, given);
  }
}

async function eligibleSecrets(
  scope: ChatSecretScope,
  options: { persistedOnly?: boolean; strict?: boolean },
): Promise<ChatSecretSummary[]> {
  return (await getChatSecretStore().describe(scope, options.strict)).filter(
    (secret) =>
      isAmbientSecretName(secret.name) &&
      (options.persistedOnly !== true || secret.storage === 'encrypted'),
  );
}

function ambientFingerprint(secrets: readonly ChatSecretSummary[]): string {
  return JSON.stringify(secrets.map((secret) => [secret.name, secret.serial]));
}

async function ambientValues(
  scope: ChatSecretScope,
  options: { persistedOnly?: boolean } = {},
): Promise<AmbientRead> {
  const store = getChatSecretStore();
  for (let attempt = 0; attempt < AMBIENT_READ_ATTEMPTS; attempt += 1) {
    const revision = store.valuesRevision(scope);
    const secrets = await eligibleSecrets(scope, options);
    const values = await readHeldValues(
      scope,
      secrets.map((secret) => secret.name),
    );
    if (store.valuesRevision(scope) !== revision) continue;
    return {
      values: Object.fromEntries(
        Object.entries(values).filter(([, value]) => !value.includes('\0')),
      ),
      fingerprint: ambientFingerprint(secrets),
    };
  }
  return { values: {}, fingerprint: null };
}

function wanted(getApprovalMode: () => ApprovalMode): boolean {
  return getApprovalMode() === 'full-access';
}

interface ClaudeLaunch {
  readonly harness: 'claude';
  readonly scope: ChatSecretScope;
  readonly getApprovalMode: () => ApprovalMode;
  live: boolean;
  refresh: () => Promise<void>;
  settled: () => Promise<void>;
  withdrawn: (name: string) => Promise<boolean>;
  withdrawNow: () => Promise<void>;
}

interface CodexLaunch {
  readonly harness: 'codex';
  readonly scope: ChatSecretScope;
  readonly getApprovalMode: () => ApprovalMode;
  readonly appliedFingerprint: string | null;
  readonly appliedNames: readonly string[];
  readonly restart: () => boolean;
  binding: ReturnType<typeof attachManagedSecrets>;
  restartRequested: boolean;
}

type Launch = ClaudeLaunch | CodexLaunch;

interface HostedTurnValues {
  readonly fingerprint: string;
}

const launches = new Map<string, Launch>();
const valuesOfRunningHostedTurns = new Map<string, HostedTurnValues>();
const ownedDirectories = new Set<string>();
const statusListeners = new Set<(scope: ChatSecretScope) => void>();

function notifyStatus(scope: ChatSecretScope): void {
  for (const listener of [...statusListeners]) {
    try {
      listener(scope);
    } catch {
      logMainProcessWarn('[agent-secrets] An ambient status listener failed');
    }
  }
}

function forgetValuesOfEndedTurn(
  scope: ChatSecretScope,
  given: HostedTurnValues,
): void {
  if (valuesOfRunningHostedTurns.get(chatKey(scope)) !== given) return;
  valuesOfRunningHostedTurns.delete(chatKey(scope));
  notifyStatus(scope);
}

export function chatAccessChanged(scope: ChatSecretScope): void {
  notifyStatus(scope);
}

export function subscribeAmbientSecretEnvStatus(
  listener: (scope: ChatSecretScope) => void,
): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export interface ClaudeAmbientSecretEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly valuesPath: string;
  refresh(): Promise<void>;
  dispose(): Promise<void>;
}

export async function openClaudeAmbientSecretEnv(input: {
  scope: ChatSecretScope;
  getApprovalMode: () => ApprovalMode;
  inheritedEnvFile?: string;
  platform?: NodeJS.Platform;
}): Promise<ClaudeAmbientSecretEnv | null> {
  if ((input.platform ?? hostPlatformOperatingSystem()) === 'win32')
    return null;
  if (!wanted(input.getApprovalMode)) return null;
  const scope: ChatSecretScope = {
    projectId: input.scope.projectId,
    worktreeId: input.scope.worktreeId,
    chatId: input.scope.chatId,
  };
  const base = getAgentSecretAmbientEnvDir();
  const dir = join(base, randomUUID());
  const stubPath = join(dir, CLAUDE_AMBIENT_ENV_STUB);
  const valuesPath = join(dir, 'values.sh');
  try {
    await mkdir(base, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    ownedDirectories.add(dir);
    const inherited =
      input.inheritedEnvFile && input.inheritedEnvFile !== stubPath
        ? `if [ -r ${shellQuote(input.inheritedEnvFile)} ]; then . ${shellQuote(input.inheritedEnvFile)}; fi\n`
        : '';
    await writeFileAtomically(
      stubPath,
      `# This chat's Full-access secrets, for its own commands. No values here.\n${inherited}if [ -r ${shellQuote(valuesPath)} ]; then . ${shellQuote(valuesPath)}; fi\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    ownedDirectories.delete(dir);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    logMainProcessWarn(
      "[agent-secrets] Couldn't prepare a chat's ambient secrets",
    );
    return null;
  }

  const launch: ClaudeLaunch = {
    harness: 'claude',
    scope,
    getApprovalMode: input.getApprovalMode,
    live: false,
    refresh: () => Promise.resolve(),
    settled: () => Promise.resolve(),
    withdrawn: () => Promise.resolve(true),
    withdrawNow: () => Promise.resolve(),
  };
  const previous = launches.get(chatKey(scope));
  if (previous?.harness === 'codex')
    void previous.binding.then(forgetBinding).catch(() => undefined);
  launches.set(chatKey(scope), launch);
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();

  const write = async (): Promise<void> => {
    if (disposed) return;
    await rm(valuesPath, { force: true }).catch(() => undefined);
    let values: Record<string, string> = {};
    if (wanted(launch.getApprovalMode)) {
      try {
        ({ values } = await ambientValues(scope, { persistedOnly: true }));
      } catch {
        values = {};
        logMainProcessWarn(
          "[agent-secrets] Couldn't read a chat's secrets for its commands",
        );
      }
    }
    if (disposed) return;
    if (!wanted(launch.getApprovalMode)) values = {};
    const entries = Object.entries(values).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    try {
      if (!entries.length) {
        await rm(valuesPath, { force: true });
      } else {
        await writeFileAtomically(
          valuesPath,
          `${entries.map(([name, value]) => `export ${name}=${shellQuote(value)}`).join('\n')}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      }
    } catch {
      await rm(valuesPath, { force: true }).catch(() => undefined);
      entries.length = 0;
      logMainProcessWarn(
        "[agent-secrets] Couldn't write a chat's secrets for its commands",
      );
    }
    if (disposed) {
      await rm(valuesPath, { force: true }).catch(() => undefined);
      return;
    }
    if (entries.length && !wanted(launch.getApprovalMode)) {
      await rm(valuesPath, { force: true }).catch(() => undefined);
      entries.length = 0;
    }
    const live = entries.length > 0;
    if (live !== launch.live || live) {
      launch.live = live;
      notifyStatus(scope);
    }
  };

  const refresh = (): Promise<void> => {
    const next = queue.then(write, write);
    queue = next.catch(() => undefined);
    return next;
  };

  launch.refresh = refresh;
  launch.settled = (): Promise<void> => queue;
  launch.withdrawNow = async (): Promise<void> => {
    await rm(valuesPath, { force: true }).catch(() => undefined);
    if (launch.live) {
      launch.live = false;
      notifyStatus(scope);
    }
  };
  launch.withdrawn = async (name: string): Promise<boolean> => {
    const exports = async (): Promise<boolean | null> => {
      try {
        const text = await readFile(valuesPath, 'utf8');
        return text
          .split('\n')
          .some((line) => line.startsWith(`export ${name}=`));
      } catch (error) {
        return isMissingFileError(error) ? false : null;
      }
    };
    const first = await exports();
    if (first === false) return true;
    await rm(valuesPath, { force: true }).catch(() => undefined);
    return (await exports()) === false;
  };
  const unsubscribe = getChatSecretStore().subscribe((changed, change) => {
    if (change === 'values' && sameScope(changed, scope)) void refresh();
  });

  await refresh();

  return {
    env: { CLAUDE_ENV_FILE: stubPath },
    valuesPath,
    refresh,
    dispose: async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (launches.get(chatKey(scope)) === launch) {
        launches.delete(chatKey(scope));
        notifyStatus(scope);
      }
      await queue.catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => {
        logMainProcessWarn(
          "[agent-secrets] Couldn't delete a chat's ambient secrets",
        );
      });
      ownedDirectories.delete(dir);
    },
  };
}

function attachRestart(
  scope: ChatSecretScope,
): ReturnType<typeof attachManagedSecrets> {
  const binding = attachManagedSecrets(scope);
  void binding.catch(() => undefined);
  return binding;
}

function codexHoldsWithdrawn(launch: CodexLaunch, held: Set<string>): boolean {
  if (!launch.appliedNames.length) return false;
  if (!wanted(launch.getApprovalMode)) return true;
  return launch.appliedNames.some((name) => !held.has(name));
}

function requestRestart(launch: CodexLaunch): void {
  if (launch.restartRequested) return;
  let requested = false;
  try {
    requested = launch.restart();
  } catch {
    logMainProcessWarn("[agent-secrets] Couldn't restart a chat's session");
  }
  if (!requested) return;
  launch.restartRequested = true;
  notifyStatus(launch.scope);
}

async function recheckCodexLaunch(launch: CodexLaunch): Promise<void> {
  if (launches.get(chatKey(launch.scope)) !== launch) return;
  if (launch.appliedNames.length) {
    let held: Set<string>;
    try {
      held = new Set(await getChatSecretStore().listNames(launch.scope));
    } catch {
      held = new Set();
    }
    if (codexHoldsWithdrawn(launch, held)) {
      requestRestart(launch);
      return;
    }
  }
  notifyStatus(launch.scope);
}

let codexSubscription: (() => void) | null = null;

function ensureCodexSubscription(): void {
  codexSubscription ??= getChatSecretStore().subscribe((scope, change) => {
    if (change !== 'values') return;
    const launch = launches.get(chatKey(scope));
    if (launch?.harness === 'codex') void recheckCodexLaunch(launch);
  });
}

const CODEX_READ_ATTEMPTS = 3;

export interface CodexAmbientSecretEnv {
  readonly env: Readonly<Record<string, string>>;
  attached(): void;
  dispose(): void;
}

export async function openCodexAmbientSecretEnv(input: {
  scope: ChatSecretScope;
  getApprovalMode: () => ApprovalMode;
  restart: () => boolean;
}): Promise<CodexAmbientSecretEnv> {
  ensureCodexSubscription();
  const scope: ChatSecretScope = {
    projectId: input.scope.projectId,
    worktreeId: input.scope.worktreeId,
    chatId: input.scope.chatId,
  };
  const store = getChatSecretStore();
  let env: Record<string, string> = {};
  let appliedFingerprint: string | null = null;
  for (let attempt = 0; attempt < CODEX_READ_ATTEMPTS; attempt += 1) {
    env = {};
    appliedFingerprint = null;
    if (!wanted(input.getApprovalMode)) break;
    const revision = store.valuesRevision(scope);
    let read: AmbientRead;
    try {
      read = await ambientValues(scope);
    } catch {
      logMainProcessWarn(
        "[agent-secrets] Couldn't read a chat's secrets for its commands",
      );
      break;
    }
    if (!wanted(input.getApprovalMode)) break;
    if (store.valuesRevision(scope) === revision) {
      env = read.values;
      appliedFingerprint = read.fingerprint;
      break;
    }
  }
  const launch: CodexLaunch = {
    harness: 'codex',
    scope,
    getApprovalMode: input.getApprovalMode,
    appliedFingerprint,
    appliedNames: Object.keys(env).sort(),
    restart: input.restart,
    binding: attachRestart(scope),
    restartRequested: false,
  };
  const previous = launches.get(chatKey(scope));
  if (previous?.harness === 'codex')
    void previous.binding.then(forgetBinding).catch(() => undefined);
  launches.set(chatKey(scope), launch);
  notifyStatus(scope);
  return {
    env,
    attached: (): void => {
      void recheckCodexLaunch(launch);
    },
    dispose: (): void => {
      if (launches.get(chatKey(scope)) !== launch) return;
      void launch.binding.then(forgetBinding).catch(() => undefined);
      launches.delete(chatKey(scope));
      notifyStatus(scope);
    },
  };
}

export async function ambientSecretModeChanged(
  scope: ChatSecretScope,
): Promise<void> {
  const launch = launches.get(chatKey(scope));
  if (!launch) return;
  if (launch.harness === 'claude') {
    if (!wanted(launch.getApprovalMode)) await launch.withdrawNow();
    void launch.refresh().catch(() => undefined);
    notifyStatus(scope);
  } else void recheckCodexLaunch(launch);
}

export async function settleAmbientSecretEnv(
  scope: ChatSecretScope,
  revokedName?: string,
): Promise<boolean> {
  const launch = launches.get(chatKey(scope));
  if (launch?.harness !== 'claude') return true;
  await launch.settled().catch(() => undefined);
  if (revokedName === undefined) return true;
  return launch.withdrawn(revokedName);
}

export async function restartForAmbientSecrets(
  scope: ChatSecretScope,
): Promise<boolean> {
  const launch = launches.get(chatKey(scope));
  if (launch?.harness !== 'codex' || launch.restartRequested) return false;
  const current = (): boolean => launches.get(chatKey(scope)) === launch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const binding = launch.binding;
    let ordered = false;
    try {
      ordered = await restartManagedSecrets(await binding);
    } catch {
      ordered = false;
    }
    if (!current()) return false;
    if (ordered) {
      launch.binding = attachRestart(scope);
      requestRestart(launch);
      return launch.restartRequested;
    }
    if (launch.binding === binding) launch.binding = attachRestart(scope);
  }
  return false;
}

type ReadChatSettings = Extract<HostedTurnSettings, { status: 'read' }>;

async function startsWithoutRequests(
  { projectId, worktreeId }: ChatSecretScope,
  savedMode: ApprovalMode | undefined,
  ofChat: readonly Pick<ApprovalRule, 'behavior'>[],
): Promise<boolean> {
  const {
    readGlobalApprovalRuleTier,
    readWorkspaceApprovalRuleTier,
    resolvePersistedApprovalMode,
  } = await import('../approvals/approval-rule-sources');
  const mode = await resolvePersistedApprovalMode(
    projectId,
    worktreeId,
    savedMode,
  );
  if (mode !== 'full-access') return false;
  const tiers = await Promise.all([
    readWorkspaceApprovalRuleTier(projectId),
    readGlobalApprovalRuleTier(),
  ]);
  return (
    !tiers.some(({ unreadable }) => unreadable) &&
    [...ofChat, ...tiers.flatMap(({ rules }) => rules)].every(
      ({ behavior }) => behavior === 'allow',
    )
  );
}

export async function runsCodexInFullAccess(
  scope: ChatSecretScope,
  { stored, answered, unreadable }: ReadChatSettings,
): Promise<boolean> {
  return (
    stored.providerType === 'codex' &&
    !unreadable.includes('providerType') &&
    !unreadable.includes('approvalMode') &&
    stored.planMode !== true &&
    !unreadable.includes('planMode') &&
    answered.includes('sessionApprovalRules') &&
    !unreadable.includes('sessionApprovalRules') &&
    (await startsWithoutRequests(
      scope,
      stored.approvalMode,
      stored.sessionApprovalRules ?? [],
    ).catch(() => false))
  );
}

async function nextMessageGetsValues(scope: ChatSecretScope): Promise<boolean> {
  const { projectId, worktreeId, chatId } = scope;
  if (
    isBotProjectId(projectId) ||
    SENTINEL_CHAT_PROJECT_IDS.has(projectId) ||
    appChatSurfaceOf({ workspaceId: projectId, worktreeId }) !== null
  )
    return false;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const saved = await readHostedTurnSettings(
    { projectId, worktreeId, chatId },
    { askOnce: true },
  );
  return (
    saved.status === 'read' &&
    saved.personalTurn === true &&
    !isOllamaModel(saved.model) &&
    (await runsCodexInFullAccess(scope, saved))
  );
}

export async function ambientSecretEnvStatus(
  scope: ChatSecretScope,
): Promise<AmbientSecretEnvStatus> {
  if (launches.has(chatKey(scope))) return launchStatus(scope);
  if (!(await eligibleSecrets(scope, {})).length) return launchStatus(scope);
  const promised = await nextMessageGetsValues(scope);
  const secrets = await eligibleSecrets(scope, {});
  if (launches.has(chatKey(scope)) || !secrets.length)
    return launchStatus(scope);
  if (
    valuesOfRunningHostedTurns.get(chatKey(scope))?.fingerprint ===
    ambientFingerprint(secrets)
  )
    return 'live';
  return promised ? 'next-message' : 'none';
}

async function launchStatus(
  scope: ChatSecretScope,
): Promise<AmbientSecretEnvStatus> {
  const launch = launches.get(chatKey(scope));
  if (!launch) return 'none';
  if (launch.harness === 'claude') {
    if (!wanted(launch.getApprovalMode)) return 'off';
    return launch.live ? 'live' : 'off';
  }
  if (launch.restartRequested) return 'restart-pending';
  if (!wanted(launch.getApprovalMode)) return 'off';
  const current = ambientFingerprint(await eligibleSecrets(scope, {}));
  if (
    !launch.appliedNames.length &&
    (current === ambientFingerprint([]) ||
      launch.appliedFingerprint === current)
  )
    return 'off';
  return launch.appliedFingerprint === current ? 'live' : 'restart';
}

export async function sweepStaleAmbientSecretEnv(): Promise<void> {
  const base = getAgentSecretAmbientEnvDir();
  let entries: string[];
  try {
    entries = await readdir(base);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .map((entry) => join(base, entry))
      .filter((dir) => !ownedDirectories.has(dir))
      .map((dir) =>
        rm(dir, { recursive: true, force: true }).catch(() => {
          logMainProcessWarn(
            "[agent-secrets] Couldn't delete stale ambient secrets",
          );
        }),
      ),
  );
}

export function resetAmbientSecretEnvForTests(): void {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Only tests may reset ambient secrets.');
  launches.clear();
  valuesOfRunningHostedTurns.clear();
  ownedDirectories.clear();
  statusListeners.clear();
  codexSubscription?.();
  codexSubscription = null;
}
