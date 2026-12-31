import { Buffer } from 'node:buffer';
import { createHmac, randomBytes } from 'node:crypto';
import type {
  LegacySecretState,
  UserEnvironmentInjectorPort,
  VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import {
  settingsOnlyInOldFile,
  type UserEnvironmentFolders,
} from '@canopy/core-runtime/node/user-environment';
import {
  CODEX_HOME_REFUSAL,
  isCodexHomeVariable,
  isCodexSignInVariable,
  TURN_VARIABLES_UNREADABLE,
  turnWithholdsVariable,
  type TurnVariablesAgent,
} from '@canopy/core-runtime/user-environment';
import {
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { DaemonAgentTurnRefusedError } from './agent-host-in-process';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { applyDaemonGuardedChildEnv } from './egress-policy';
import { appendLoopbackNoProxy } from './loopback-no-proxy';
import type { DaemonTurnSettingsSecrets } from './agent-turn-settings-secrets';
import { movedClaudeHome } from '@canopy/core-platform/claude-place';
import type { DaemonTurnShell } from './turn-shell-environment';
import { openCodeTurnWithholds } from '@canopy/core-runtime/node/agent/host-requests';

type Variables = Readonly<Record<string, string>>;

export interface DaemonTurnEnvironment {
  readonly variables: Variables;
  readonly githubToken?: string;
  readonly shell?: Variables;
  readonly shellForMcpServers?: Variables;
  readonly shellForOwnServers?: Variables;
  readonly unread?: readonly DaemonTurnEnvironmentSource[];
}

export type DaemonTurnEnvironmentReader = (
  params: Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId'>,
  signal: AbortSignal,
  request?: { readonly includeGitHubToken: boolean },
) => Promise<DaemonTurnEnvironment>;

export type DaemonTurnEnvironmentSource = 'environment' | 'github-token';

const UNREAD_SOURCES: Readonly<Record<DaemonTurnEnvironmentSource, string>> = {
  environment:
    "the variables in your Settings couldn't be read, and your shell's values could point to another account",
  'github-token':
    "your saved GitHub token couldn't be read, and your shell's token could belong to another account",
};

export const turnSourceUnread = (source: DaemonTurnEnvironmentSource): string =>
  `This message wasn't sent, because ${UNREAD_SOURCES[source]}. Send it again.`;

export const turnSourceLost = (source: DaemonTurnEnvironmentSource): string =>
  `This turn stopped, because ${UNREAD_SOURCES[source]}. Send your message again.`;

const PROXY_VARIABLE = /^(?:HTTPS?|ALL|NO)_PROXY$/i;

export function placeOfVariable(name: string, windows: boolean): string {
  return windows || PROXY_VARIABLE.test(name) ? name.toUpperCase() : name;
}

export function sourceShellWouldReplace(
  shellNames: readonly string[],
  unread: readonly DaemonTurnEnvironmentSource[],
  windows: boolean,
): DaemonTurnEnvironmentSource | undefined {
  if (shellNames.length === 0) return undefined;
  if (unread.includes('environment')) return 'environment';
  return unread.includes('github-token') &&
    shellNames.some((name) =>
      ['GH_TOKEN', 'GITHUB_TOKEN'].includes(placeOfVariable(name, windows)),
    )
    ? 'github-token'
    : undefined;
}

function given(variables: Variables, agent: TurnVariablesAgent): Variables {
  return Object.fromEntries(
    Object.entries(variables).filter(
      ([name]) => !turnWithholdsVariable(agent, name),
    ),
  );
}

async function readGitHubToken(
  authority: Pick<VaultFamilyAuthority, 'resolve'> | undefined,
  savedInApp: (() => Promise<LegacySecretState>) | undefined,
): Promise<string | undefined> {
  const resolved = await authority?.resolve('execution-secret');
  if (
    resolved?.kind === 'blocked' ||
    (resolved?.kind === 'absent' &&
      (resolved.reason === 'stale' ||
        ['needs_app_once', 'unchecked'].includes(
          (await savedInApp?.()) ?? 'none',
        )))
  )
    throw new Error('The token is unreadable.');
  if (resolved?.kind !== 'available') return undefined;
  try {
    return Buffer.from(resolved.material).toString('utf8').trim() || undefined;
  } finally {
    resolved.material.fill(0);
  }
}

const homeVariables = (variables: Variables): Variables =>
  Object.fromEntries(
    Object.entries(variables).filter(([name]) =>
      ['HOME', 'USERPROFILE'].includes(name.toUpperCase()),
    ),
  );

export class TurnVariablesUnreadableError extends AgentTurnNotStartedError {
  constructor() {
    super(TURN_VARIABLES_UNREADABLE);
  }
}

export function createDaemonTurnEnvironmentReader(
  options: DaemonTurnShellSource & {
    readonly folders: UserEnvironmentFolders;
    readonly injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>;
    readonly githubToken: () =>
      | Pick<VaultFamilyAuthority, 'resolve'>
      | undefined;
    readonly githubTokenInApp?: () => Promise<LegacySecretState>;
    readonly secrets?: Pick<
      DaemonTurnSettingsSecrets,
      'variablesGiven' | 'tokenGiven'
    >;
    readonly onUnreadable: (source: DaemonTurnEnvironmentSource) => void;
  },
): DaemonTurnEnvironmentReader {
  return async ({ scope, turnRunId }, signal, request) => {
    if (isDaemonScopedRun(turnRunId)) return { variables: {} };
    const unread: DaemonTurnEnvironmentSource[] = [];
    const variablesOf = async (): Promise<Variables> => {
      if (await settingsOnlyInOldFile(options.folders))
        throw new Error('The variables are only in the old file.');
      await options.injector.prime(signal);
      const variables = options.injector.inject({
        runtime: 'agent',
        workspaceId: scope.workspaceId,
      });
      options.secrets?.variablesGiven(scope.workspaceId);
      return variables;
    };
    const [variables, githubToken] = await Promise.all([
      variablesOf().catch((): Variables => {
        signal.throwIfAborted();
        options.onUnreadable('environment');
        unread.push('environment');
        return {};
      }),
      request?.includeGitHubToken === false
        ? undefined
        : readGitHubToken(
            options.githubToken(),
            options.githubTokenInApp,
          ).catch((): undefined => {
            signal.throwIfAborted();
            options.onUnreadable('github-token');
            unread.push('github-token');
          }),
    ]);
    signal.throwIfAborted();
    if (githubToken !== undefined) options.secrets?.tokenGiven(githubToken);
    const environment = withShellOf(
      {
        variables,
        ...(githubToken !== undefined && { githubToken }),
        ...(unread.length > 0 && { unread }),
      },
      turnRunId,
      options,
    );
    if (unread.includes('environment'))
      throw new TurnVariablesUnreadableError();
    return environment;
  };
}

export interface DaemonTurnShellSource {
  readonly shell?: DaemonTurnShell['of'];
  readonly windows?: boolean;
}

function withShellOf(
  own: DaemonTurnEnvironment,
  turnRunId: string,
  { shell, windows = process.platform === 'win32' }: DaemonTurnShellSource,
): DaemonTurnEnvironment {
  const fromShell = shell?.(turnRunId);
  if (!fromShell) return own;
  const replaced = sourceShellWouldReplace(
    Object.keys({
      ...fromShell.variables,
      ...fromShell.forMcpServers,
      ...fromShell.forOwnServers,
    }),
    own.unread ?? [],
    windows,
  );
  if (replaced !== undefined)
    throw new DaemonAgentTurnRefusedError(turnSourceLost(replaced));
  return {
    ...own,
    shell: fromShell.variables,
    shellForMcpServers: fromShell.forMcpServers,
    ...(fromShell.forOwnServers && {
      shellForOwnServers: fromShell.forOwnServers,
    }),
  };
}

export interface DaemonTurnEnvironments {
  readonly read: DaemonTurnEnvironmentReader;
  prepare(
    params: Pick<
      WorkerAgentTurnRunParams,
      'scope' | 'turnRunId' | 'providerId'
    >,
    signal: AbortSignal,
  ): Promise<void>;
  forget(turnRunId: string): void;
}

export function createDaemonTurnEnvironments(
  read: DaemonTurnEnvironmentReader,
  shell: DaemonTurnShellSource = {},
): DaemonTurnEnvironments {
  const prepared = new Map<string, DaemonTurnEnvironment>();
  return {
    read: async (params, signal, request) => {
      const readBeforeShell = prepared.get(params.turnRunId);
      return readBeforeShell
        ? withShellOf(readBeforeShell, params.turnRunId, shell)
        : read(params, signal, request);
    },
    prepare: async (params, signal) => {
      if (params.providerId === 'claude' || params.providerId === 'codex')
        prepared.set(params.turnRunId, await read(params, signal));
    },
    forget: (turnRunId) => void prepared.delete(turnRunId),
  };
}

export function claudeProjectEnvironment(
  { variables, githubToken, shell = {} }: DaemonTurnEnvironment,
  windows = process.platform === 'win32',
): Variables {
  const moved = movedClaudeHome(variables, undefined, windows) !== undefined;
  const own: Variables = {
    ...given(variables, 'claude'),
    ...(moved && homeVariables(variables)),
    ...(githubToken !== undefined && { GH_TOKEN: githubToken }),
  };
  const placeOf = (name: string): string => placeOfVariable(name, windows);
  const taken = new Set(Object.keys(own).map(placeOf));
  return {
    ...Object.fromEntries(
      Object.entries(shell).filter(([name]) => !taken.has(placeOf(name))),
    ),
    ...own,
  };
}

function notSetByCanopy(
  environment: DaemonTurnEnvironment,
  fromShell: Variables | undefined,
  windows: boolean,
): Variables {
  const taken = new Set(
    Object.keys(claudeProjectEnvironment(environment, windows)).map((name) =>
      placeOfVariable(name, windows),
    ),
  );
  return Object.fromEntries(
    Object.entries(fromShell ?? {}).filter(
      ([name]) => !taken.has(placeOfVariable(name, windows)),
    ),
  );
}

export const claudeMcpVariables = (
  environment: DaemonTurnEnvironment,
  windows = process.platform === 'win32',
): Variables =>
  notSetByCanopy(environment, environment.shellForMcpServers, windows);

export const claudeOwnServerVariables = (
  environment: DaemonTurnEnvironment,
  windows = process.platform === 'win32',
): Variables =>
  notSetByCanopy(environment, environment.shellForOwnServers, windows);

const digestKey = randomBytes(32);

export function projectEnvironmentDigest(project: Variables): string {
  const named = Object.entries(project).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return createHmac('sha256', digestKey)
    .update(JSON.stringify(named))
    .digest('hex');
}

export function codexProjectEnvironment(
  { variables, githubToken }: DaemonTurnEnvironment,
  accountPinned = false,
  hidden?: readonly string[],
): Record<string, string> {
  const withheld = new Set(hidden?.map((name) => name.toUpperCase()));
  if (accountPinned && Object.keys(variables).some(isCodexSignInVariable))
    throw new AgentTurnNotStartedError(
      CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
    );
  if (Object.keys(variables).some(isCodexHomeVariable))
    throw new AgentTurnNotStartedError(CODEX_HOME_REFUSAL);
  return {
    ...(githubToken !== undefined && { GH_TOKEN: githubToken }),
    ...Object.fromEntries(
      Object.entries(variables).filter(
        ([name]) =>
          !hidden ||
          !(isCodexSignInVariable(name) || withheld.has(name.toUpperCase())),
      ),
    ),
  };
}

export function openCodeProjectEnvironment(
  { variables }: Pick<DaemonTurnEnvironment, 'variables'>,
  settings: Readonly<Record<string, unknown>>,
  signIn: Variables = {},
): Variables {
  const withheld = openCodeTurnWithholds(settings, Object.keys(signIn));
  return Object.fromEntries(
    Object.entries(variables).filter(([name]) => !withheld(name)),
  );
}

const NETWORK_NAMES: ReadonlySet<string> = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

export function withOwnNetwork(
  own: Readonly<Record<string, string | undefined>>,
  project: Variables | undefined,
): Variables {
  const set = new Set(
    Object.keys(project ?? {}).map((name) => name.toUpperCase()),
  );
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(own)) {
    const upper = name.toUpperCase();
    if (value && NETWORK_NAMES.has(upper) && !set.has(upper))
      kept[name] = value;
  }
  return { ...kept, ...project };
}

const PROXY_ADDRESS = /^(?:HTTPS?|ALL)_PROXY$/i;
const SCHEME_AND_SIGN_IN = /^([a-z][a-z\d+.-]*:\/\/)?.*@/is;

export function proxiesWithoutSignIn(
  env: Readonly<Record<string, string | undefined>>,
): Variables {
  const changed: Record<string, string> = {};
  for (const [name, address] of Object.entries(env))
    if (address?.includes('@') && PROXY_ADDRESS.test(name))
      changed[name] = address.replace(SCHEME_AND_SIGN_IN, '$1');
  return changed;
}

export function proxiesWithoutSignInOf(
  lowestFirst: readonly Variables[],
): Variables {
  const used = lowestFirst.reduce<Variables>(
    (lower, higher) => ({ ...lower, ...higher }),
    {},
  );
  const withoutSignIn = { ...used, ...proxiesWithoutSignIn(used) };
  const names = lowestFirst.flatMap((each) =>
    Object.keys(proxiesWithoutSignIn(each)),
  );
  return Object.fromEntries(
    names.map((name): [string, string] => [name, withoutSignIn[name] ?? '']),
  );
}

export function withProjectEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  project: Variables | undefined,
  windows: boolean,
): Record<string, string | undefined> {
  const merged = { ...env };
  if (!project || Object.keys(project).length === 0) return merged;
  const namesOf = (name: string): string[] =>
    windows
      ? Object.keys(merged).filter(
          (each) => each.toUpperCase() === name.toUpperCase(),
        )
      : [name];
  for (const [name, value] of Object.entries(project)) {
    const taken = namesOf(name);
    if (
      name.toUpperCase().startsWith('CLAUDE_') &&
      taken.some((each) => merged[each] !== undefined)
    )
      continue;
    for (const each of taken) delete merged[each];
    merged[name] = value;
  }
  const noProxyNames = new Set([
    ...namesOf('NO_PROXY'),
    ...namesOf('no_proxy'),
  ]);
  const noProxy = appendLoopbackNoProxy(
    [...noProxyNames].flatMap((name) => merged[name] ?? []).join(','),
  );
  for (const name of noProxyNames) delete merged[name];
  merged.NO_PROXY = noProxy;
  if (!windows) merged.no_proxy = noProxy;
  return applyDaemonGuardedChildEnv(merged);
}
