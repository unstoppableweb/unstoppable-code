import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  readChatSecretPresence,
  type ChatSecretPresence,
  type ChatSecretPresenceReaders,
  type SecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import type {
  CoreProviderAuthSnapshot,
  WorkerAgentTurnCredentialRoute,
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { HostedClaudeFacts } from './agent-claude-turn-admission';
import type { DaemonChatTurnAttemptFacts } from './chat-turn-launch';
import type { DaemonTurnCredentials } from './chat-turn-credentials';

/*
 * The daemon's turn-start facts (CAN-9909 G0-1, §3.5 gates 5-7): each is
 * read by the daemon itself and bound to the attempt it was asked for.
 * Main's or a peer's assertion is never one of them. Secrets are read from
 * main's files as a presence reader only (M1): main stays their single
 * writer. Every fact fails closed: what can't be read refuses the launch.
 *
 * The one exception is D4-cred (CAN-6995 native_auth option A): main is the
 * credential custodian, so where the daemon has an owner channel the fact is
 * main's single-use attestation for this attempt, bound to the attempt, its
 * admission generation, chat scope, provider and the route the daemon read
 * here, and accepted only on an exact match (`chat-turn-credentials.ts`).
 */

/** The preferences the credential fact reads; the daemon owns them. */
export interface DaemonChatTurnFactPreferences {
  readonly aiCreditsRoutingMode?: string;
  readonly lastChatBillingFramework?: string;
  readonly accountProxyEnabled?: boolean;
  readonly accountProxyConnection?: unknown;
  readonly accountProxyRouteClaude?: boolean;
  readonly accountProxyRouteCodex?: boolean;
}

export interface DaemonChatTurnFactsOptions {
  readonly dataRoot: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  /** The daemon's preference document; absent, no credential is proven. */
  readonly preferences: () =>
    | Promise<DaemonChatTurnFactPreferences>
    | undefined;
  /** The daemon's native provider auth state (#13287). */
  readonly providerAuth: () => CoreProviderAuthSnapshot | undefined;
  readonly readers?: ChatSecretPresenceReaders;
  /**
   * Main's per-attempt credential attestations (native_auth option A).
   * Composed wherever the daemon has an owner channel; there the credential
   * fact is the attestation alone, and no owner refuses the launch. Absent
   * (no owner channel), the daemon's own native-profile read stands.
   */
  readonly credentials?: () => DaemonTurnCredentials | undefined;
}

type Attempt = Parameters<
  NonNullable<DaemonChatTurnAttemptFacts['noSecrets']>
>[0];

/** The provider config folders main's native sessions use by default. */
const PROFILE_OVERRIDES = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
} as const;

type NativeProvider = keyof typeof PROFILE_OVERRIDES;

const isNativeProvider = (value: unknown): value is NativeProvider =>
  value === 'claude' || value === 'codex';

const settled = <T>(
  read: () => Promise<T> | T | undefined,
): Promise<T | undefined> =>
  Promise.resolve()
    .then(read)
    .catch(() => undefined);

type ChatKey = Pick<Attempt, 'scope' | 'chatId'>;

interface ChatTab {
  readonly provider: unknown;
  readonly aiCreditsRouting: boolean;
  readonly executionContext: unknown;
  readonly sdkSessionId: string | null;
  /** The chat's stored model, which a send naming none runs on. */
  readonly model: unknown;
}

/** The chat's provider, owner and billing route, read as the launch builder does. */
async function readTab(
  options: DaemonChatTurnFactsOptions,
  key: ChatKey,
): Promise<ChatTab | undefined> {
  const repository = options.getRepository();
  if (!repository) return undefined;
  const state = await repository.getState(key.scope, {
    chatIds: [key.chatId],
  });
  const tab = state.tabsFile.tabs.find((each) => each.id === key.chatId);
  if (!tab || tab.kind === 'file') return undefined;
  return {
    provider: tab.providerType,
    aiCreditsRouting: tab.aiCreditsRouting?.active === true,
    executionContext: tab.executionContext,
    sdkSessionId: tab.sdkSessionId ?? null,
    model: tab.model,
  };
}

/** No account proxy can route the provider. */
function proxyOff(
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): boolean {
  const routeFlag =
    provider === 'claude'
      ? preferences.accountProxyRouteClaude
      : preferences.accountProxyRouteCodex;
  return !(
    preferences.accountProxyConnection != null &&
    preferences.accountProxyEnabled !== false &&
    routeFlag !== false
  );
}

/**
 * The route the daemon reads for the chat, from its own preferences, the
 * chat's tab and its auth state. Main vouches only when its own view is the
 * same route (a model gateway the daemon can't see refuses there).
 */
function readRoute(
  options: DaemonChatTurnFactsOptions,
  tab: ChatTab,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): WorkerAgentTurnCredentialRoute {
  if (
    tab.aiCreditsRouting ||
    preferences.lastChatBillingFramework === 'ai-credits'
  )
    return 'aiCredits';
  if (!proxyOff(preferences, provider)) return 'accountProxy';
  if (preferences.aiCreditsRoutingMode === 'on') return 'aiCredits';
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return status?.userSuppliedCredential === true ? 'apiKey' : 'native';
}

/** D4-cred: the default profile, signed in natively, on the native route only. */
async function readCredential(
  options: DaemonChatTurnFactsOptions,
  key: ChatKey,
): Promise<{
  readonly tab: ChatTab | undefined;
  readonly preferences: DaemonChatTurnFactPreferences | undefined;
  readonly defaultProfile: boolean;
  readonly equivalentCredentials: boolean;
}> {
  const tab = await settled(() => readTab(options, key));
  const preferences = await settled(() => options.preferences());
  const provider = tab?.provider;
  if (!tab || !preferences || !isNativeProvider(provider))
    return {
      tab,
      preferences,
      defaultProfile: false,
      equivalentCredentials: false,
    };
  const override = options.environment()[PROFILE_OVERRIDES[provider]];
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return {
    tab,
    preferences,
    defaultProfile: override === undefined || override.trim() === '',
    equivalentCredentials:
      status?.authenticated === true &&
      status.accountKind === 'subscription' &&
      status.userSuppliedCredential !== true &&
      status.probeFailed !== true &&
      !tab.aiCreditsRouting &&
      nativeRouteOnly(preferences, provider),
  };
}

/** No account proxy, AI Credits or picker-chosen credits lane can route it. */
function nativeRouteOnly(
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): boolean {
  return (
    proxyOff(preferences, provider) &&
    preferences.aiCreditsRoutingMode === 'off' &&
    preferences.lastChatBillingFramework !== 'ai-credits'
  );
}

export function createDaemonChatTurnFacts(
  options: DaemonChatTurnFactsOptions,
): Required<DaemonChatTurnAttemptFacts> {
  const presence = (attempt: Attempt): Promise<ChatSecretPresence> =>
    readChatSecretPresence({
      dataRoot: options.dataRoot,
      scope: { ...attempt.scope, chatId: attempt.chatId },
      ...(options.readers && { readers: options.readers }),
    });

  return {
    noSecrets: async (attempt) => {
      const read = await presence(attempt);
      return {
        attemptRef: attempt.attemptRef,
        current: read.current,
        allChats: read.allChats,
        files: read.files,
        ambient: read.ambient,
      };
    },

    // Full access exports a chat's held names ambiently in main; the daemon
    // composes no ambient env, so such a turn is never admitted.
    ambient: async (attempt, intent) => {
      if (intent.approval.mode !== 'full-access')
        return { attemptRef: attempt.attemptRef, ambientTurn: 'no' };
      const read = await presence(attempt);
      const states: readonly SecretPresence[] = [
        read.currentAmbient,
        read.ambient,
      ];
      return {
        attemptRef: attempt.attemptRef,
        ambientTurn: states.includes('unknown')
          ? 'unknown'
          : states.includes('present')
            ? 'yes'
            : 'no',
      };
    },

    // D4-cred. With an owner channel: main's attestation for this attempt
    // (option A), nothing the daemon reads of its own profile. Without one:
    // the default profile, signed in natively (no user-supplied key), and no
    // route but the native one.
    credential: async (attempt, intent) => {
      const read = await readCredential(options, attempt);
      const credentials = options.credentials?.();
      if (!options.credentials)
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: read.defaultProfile,
          equivalentCredentials: read.equivalentCredentials,
        };
      const { tab, preferences } = read;
      const provider = tab?.provider;
      if (!credentials || !tab || !preferences || !isNativeProvider(provider))
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: false,
          equivalentCredentials: false,
        };
      // The model the launch's model policy resolves (the send's, else the
      // chat's stored one), so main routes and leases what will run.
      const raw = intent.model.selectedModelId ?? tab.model ?? null;
      const resolved = typeof raw === 'string' ? raw.trim() : '';
      const model = resolved === '' ? null : resolved;
      const vouched = await credentials.attest(
        {
          attemptRef: attempt.attemptRef,
          admissionGeneration: attempt.admissionGeneration,
          scope: {
            workspaceId: attempt.scope.projectId,
            worktreeId: attempt.scope.worktreeId,
            chatId: attempt.chatId,
          },
          provider,
          route: readRoute(options, tab, preferences, provider),
        },
        model !== null ? { model } : {},
      );
      return {
        attemptRef: attempt.attemptRef,
        defaultProfile: vouched.ok,
        equivalentCredentials: vouched.ok,
      };
    },
  };
}

/**
 * The hosted Claude gate's facts for one turn run (CAN-9909 G0-3b), read by
 * the daemon when the worker admits the run and bound to that run, its chat
 * and the root its resolved launch names. Nothing the run carries is taken
 * as a fact: owner, route and credential come from the chat's own tab, the
 * daemon's preferences and auth state; secrets from main's files. What
 * can't be read fails closed in the gate.
 *
 * `turnRunId`, `scope` and `cwdRootId` are echoed from the run and its
 * resolved launch, so the gate's match on them is a binding check (these
 * facts were read for this run), not an independent proof of scope. The
 * substantive facts are keyed reads of that same chat.
 */
export function createDaemonHostedClaudeFacts(
  options: DaemonChatTurnFactsOptions & {
    /** Whether a model is one of the daemon's own native Claude pins. */
    readonly nativeModel: (model: string) => boolean;
  },
): (
  params: WorkerAgentTurnRunParams,
  launch: Pick<WorkerAgentTurnLaunch, 'cwdRootId'>,
) => Promise<HostedClaudeFacts> {
  return async (params, launch) => {
    const { workspaceId, worktreeId, chatId } = params.scope;
    const key: ChatKey = {
      scope: { projectId: workspaceId, worktreeId },
      chatId,
    };
    const secrets = await settled(() =>
      readChatSecretPresence({
        dataRoot: options.dataRoot,
        scope: { ...key.scope, chatId },
        ...(options.readers && { readers: options.readers }),
      }),
    );
    const credential = await readCredential(options, key);
    const { tab, preferences } = credential;
    const context = tab?.executionContext;
    const owner = !tab
      ? 'unknown'
      : context === undefined || context === null || context === 'personal'
        ? 'personal'
        : 'organization';
    const claude = tab?.provider === 'claude';
    // Option A: the credential is the attestation bound to this run, for a
    // Claude turn in this chat; nothing of the daemon's own profile counts.
    const grant = options.credentials
      ? options.credentials()?.forRun(params.turnRunId)
      : undefined;
    const vouched =
      grant !== undefined &&
      grant.binding.provider === 'claude' &&
      grant.binding.scope.workspaceId === workspaceId &&
      grant.binding.scope.worktreeId === worktreeId &&
      grant.binding.scope.chatId === chatId;
    return {
      // Echoed from the run and its launch, not read: the gate's scope check
      // only binds these facts to the run they were read for. The reads
      // below are what prove anything, from the chat this scope names.
      turnRunId: params.turnRunId,
      scope: params.scope,
      cwdRootId: launch.cwdRootId,
      owner,
      nativeBilling:
        claude &&
        preferences !== undefined &&
        !tab.aiCreditsRouting &&
        nativeRouteOnly(preferences, 'claude'),
      proxyDisabled:
        claude && preferences !== undefined && proxyOff(preferences, 'claude'),
      // A native pin, for a personal owner: no org policy can bar it.
      modelPermitted:
        owner === 'personal' &&
        params.model !== null &&
        options.nativeModel(params.model),
      // `current`: this chat was read; its own secrets count as any chat's.
      ...(secrets && {
        secrets: {
          current: secrets.current !== 'unknown',
          allChats:
            secrets.current === 'present' ? 'present' : secrets.allChats,
          files: secrets.files,
          ambient: secrets.ambient,
        },
      }),
      defaultProfile: options.credentials ? vouched : credential.defaultProfile,
      equivalentCredentials: options.credentials
        ? vouched
        : credential.equivalentCredentials,
      // The chat's stored session, which a resume or fork must name. An
      // unread tab names none (and its owner and route refuse the turn).
      ...(tab?.sdkSessionId != null && {
        providerSessionId: tab.sdkSessionId,
      }),
    };
  };
}
