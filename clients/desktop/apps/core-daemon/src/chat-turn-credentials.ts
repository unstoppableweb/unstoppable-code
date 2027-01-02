import { isDeepStrictEqual } from 'node:util';
import {
  isLoopbackClaudeCloudEnv,
  isLoopbackClaudeEnv,
  isLoopbackClaudeSignInEnv,
  isWorkerHelperProxyLease,
  readCodexOwnKeyConfig,
  WorkerAgentTurnCredentialAttestationSchema,
  type CoreChatPinnedResumeRefusal,
  type CoreChatTurnBillingChoice,
  type CoreChatTurnRunAudit,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnChatRouting,
  type WorkerAgentOpenCodeRouteLease,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentTurnCredentialLease,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnRoutingRoute,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from './agent-host-worker';
import {
  launchKeepsLeasedConnection,
  leaseNamesConnection,
  pinnedConnectionOf,
  withLeasedConnection,
  type PinnedConnection,
} from './chat-turn-pinned-connection';
import {
  expectedAccountRefusal,
  expectedPayerRefusal,
  type ExpectedAccountRefusal,
  type SignedInAccountReader,
  signedInAccountOf,
} from './chat-turn-expected-account';
import type {
  DaemonClaudeFolder,
  DaemonClaudeFolderRefusal,
  DaemonClaudeFolders,
} from './claude-folder';
import { isDaemonProviderHarness } from './agent-provider-turn-harness';

declare const __CANOPY_E2E__: boolean | undefined;

function e2eBuild(): boolean {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__ === true;
}

export const TURN_CREDENTIAL_BIND_MS = 60_000;
export const TURN_CREDENTIAL_ATTEST_MS = 15_000;
const CONSUMED_MEMORY = 4_096;

export class DaemonTurnAppDisconnectedError extends Error {
  constructor(readonly bindError?: unknown) {
    super(
      "The app lost its connection for a moment, so your message wasn't sent. Send it again.",
    );
    this.name = 'DaemonTurnAppDisconnectedError';
  }
}

export interface DaemonTurnCredentialOwner {
  raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    options?: { deadlineMs?: number },
  ): Promise<WorkerAgentHostResult>;
  onOwnerLost(listener: () => void): () => void;
  readsTurnBilling?(): boolean;
}

export type DaemonCodexKeyRefusal =
  | 'codex_settings_unread'
  | 'organization_key';

export type DaemonTurnCredentialRefusal =
  | 'owner_unavailable'
  | 'owner_refused'
  | 'binding_mismatch'
  | 'replayed'
  | 'lease_invalid'
  | 'route_unsupported'
  | 'run_bound'
  | 'usage_limit'
  | 'credits_unavailable'
  | 'credits_apply'
  | ExpectedAccountRefusal
  | 'app_token'
  | DaemonCodexKeyRefusal
  | DaemonClaudeFolderRefusal
  | CoreChatPinnedResumeRefusal;

export type DaemonTurnCredentialOutcome =
  | {
      readonly ok: true;
      readonly attestationId: string;
      readonly leaseId?: string;
      readonly signedInAs?: string;
      readonly claudeFolder?: string;
      readonly bySelf?: true;
    }
  | {
      readonly ok: false;
      readonly reason: DaemonTurnCredentialRefusal;
      readonly unsure?: 'unanswered' | 'may_clear';
      readonly limitUnread?: true;
      readonly ownSignIn?: true;
    };

export class DaemonStandInLoginRefusedError extends Error {
  constructor() {
    super('The sign-in for this turn no longer holds.');
    this.name = 'DaemonStandInLoginRefusedError';
  }
}

export interface ShownTurnRoute {
  readonly choice: CoreChatTurnBillingChoice | undefined;
  readonly read: WorkerAgentTurnCredentialRoute;
}

export interface DaemonTurnCredentialGrant {
  readonly boundModel?: string;
  readonly binding: WorkerAgentTurnCredentialBinding;
  readonly profile: WorkerAgentTurnCredentialAttestation['profile'];
  readonly claudeRouting?: WorkerAgentTurnCredentialAttestation['claudeRouting'];
  readonly promptSuggestions?: true;
  readonly claudeFolder?: DaemonClaudeFolder;
  readonly delegateClaudeFolder?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly model?: string;
  readonly sdkModel?: string;
  readonly leaseId?: string;
  readonly accountProxyConnectionId?: string;
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly codexProxyWindow?: WorkerAgentTurnCredentialLease['codexProxyWindow'];
  readonly hiddenVariables?: readonly string[];
  readonly openCode?: WorkerAgentOpenCodeRouteLease;
  readonly executionContext?: string;
  readonly insteadOfCredits?: true;
  readonly signInToken?: true;
  readonly accountPinned?: true;
  readonly signIn?: string;
  readonly shownRoute?: ShownTurnRoute;
}

type DaemonTurnCredentialRefused = Extract<
  DaemonTurnCredentialOutcome,
  { readonly ok: false }
>;

export type DaemonDelegateCredentialOutcome =
  | {
      readonly ok: true;
      readonly grant: DaemonTurnCredentialGrant;
      readonly hold: DaemonTurnLeaseHold;
    }
  | DaemonTurnCredentialRefused;

export interface DaemonTurnLeaseHold {
  release(): void;
  onLost(listener: () => void): void;
}

export const ATTESTED_ROUTING_ROUTE = {
  native: 'native_subscription',
  apiKey: 'native_subscription',
  aiCredits: 'ai_credits',
  accountProxy: 'account_proxy',
  modelGateway: 'model_gateway',
} as const satisfies Record<
  WorkerAgentTurnCredentialRoute,
  WorkerAgentTurnRoutingRoute
>;

export function attestedRoutingRoute(
  route: WorkerAgentTurnCredentialRoute,
): WorkerAgentTurnRoutingRoute {
  return ATTESTED_ROUTING_ROUTE[route];
}

const isOrganizationWork = (context: string | null | undefined): boolean =>
  context != null && context !== 'personal';

function withLeasedRouting(
  params: WorkerAgentTurnRunParams,
  { binding }: WorkerAgentTurnCredentialAttestation,
  executionContext: string | undefined,
): WorkerAgentTurnRunParams {
  const { launch } = params;
  const context = launch?.executionContext ?? null;
  const userCredential = binding.route === 'apiKey';
  if (
    params.providerId !== binding.provider ||
    (userCredential &&
      (binding.provider !== 'codex' ||
        isOrganizationWork(context) ||
        isOrganizationWork(executionContext))) ||
    launch?.routing ||
    (context !== null && context !== 'personal' && context !== executionContext)
  )
    throw new Error('Invalid turn routing binding.');
  const route = attestedRoutingRoute(binding.route);
  if (route === 'native_subscription' && !userCredential) return params;
  if (!launch) throw new Error('This billed turn names no route.');
  return {
    ...params,
    launch: {
      ...launch,
      routing: {
        route,
        quota: 'clear',
        userCredential,
        nativeAccountChangedAtMs: null,
        modAdmission: false,
        modSurface: false,
      },
    },
  };
}

function withRouting(
  params: WorkerAgentTurnRunParams,
  attestation: WorkerAgentTurnCredentialAttestation,
  executionContext: string | undefined,
): WorkerAgentTurnRunParams {
  const { binding, claudeRouting } = attestation;
  if (binding.provider !== 'claude')
    return withLeasedRouting(params, attestation, executionContext);
  const route = attestedRoutingRoute(binding.route);
  if (!claudeRouting) {
    if (binding.route !== 'native')
      throw new Error('This billed turn names no route.');
    return params;
  }
  if (
    params.providerId !== 'claude' ||
    !params.launch ||
    params.launch.claude ||
    params.launch.routing ||
    claudeRouting.route !== route ||
    claudeRouting.userCredential !== (binding.route === 'apiKey') ||
    (binding.route !== 'native' && claudeRouting.quota !== 'clear')
  )
    throw new Error('Invalid turn routing binding.');
  return {
    ...params,
    launch: {
      ...params.launch,
      routing: withLeasedConnection(claudeRouting, attestation.lease),
    },
  };
}

export interface DaemonTurnCredentialGrantRef {
  readonly attestationId: string;
  readonly scope: WorkerAgentTurnCredentialBinding['scope'];
  readonly route: WorkerAgentTurnCredentialRoute;
}

export interface DaemonTurnCredentials {
  servesBilling?(): boolean;
  attest(
    binding: WorkerAgentTurnCredentialBinding,
    options?: DaemonTurnCredentialAttestOptions,
  ): Promise<DaemonTurnCredentialOutcome>;
  attestDelegate?(
    binding: WorkerAgentTurnCredentialBinding,
    options?: DaemonTurnCredentialAttestOptions,
  ): Promise<DaemonDelegateCredentialOutcome>;
  discardUnbound(attemptRef: string, attestationId: string): void;
  unbound(attemptRef: string): DaemonTurnCredentialGrantRef | undefined;
  forRun(turnRunId: string): DaemonTurnCredentialGrant | undefined;
  holdLease?(turnRunId: string): DaemonTurnLeaseHold | undefined;
  wrap(worker: DaemonAgentWorker): DaemonAgentWorker;
  size(): number;
  close(): void;
}

export interface DaemonTurnCredentialAttestOptions extends PinnedConnection {
  readonly model?: string;
  readonly chatRouting?: WorkerAgentTurnChatRouting;
  readonly subscriptionBillingOverride?: boolean;
  readonly executionContext?: string;
  readonly insteadOfCredits?: true;
  readonly signInToken?: true;
  readonly signIn?: string;
  readonly shownRoute?: ShownTurnRoute;
  readonly signal?: AbortSignal;
}

export function turnRunIsBilled(
  credentials: Pick<DaemonTurnCredentials, 'forRun'> | undefined,
  turnRunId: string,
): boolean {
  const route = credentials?.forRun(turnRunId)?.binding.route ?? 'native';
  return route !== 'native';
}

export function attemptPayer(
  credentials: Pick<DaemonTurnCredentials, 'unbound'> | undefined,
  attemptRef: string,
): CoreChatTurnRunAudit['payer'] {
  const route = credentials?.unbound(attemptRef)?.route ?? 'native';
  const payer = attestedRoutingRoute(route);
  return payer === 'native_subscription' ? undefined : payer;
}

interface Entry {
  readonly attestation: WorkerAgentTurnCredentialAttestation;
  readonly claudeFolder?: DaemonClaudeFolder;
  readonly model?: string;
  readonly executionContext?: string;
  readonly insteadOfCredits?: true;
  readonly signInToken?: true;
  readonly accountPinned?: true;
  readonly signIn?: string;
  readonly shownRoute?: ShownTurnRoute;
  readonly epoch: number;
  timer?: ReturnType<typeof setTimeout>;
  turnRunId?: string;
  boundModel?: string;
  stop?: () => void;
  lost?: boolean;
  disconnected?: boolean;
  ended?: boolean;
  readonly holds: Set<LeaseHold>;
}

interface LeaseHold {
  lost?: () => void;
}

const OPENCODE_FUNDING: Readonly<
  Partial<
    Record<
      WorkerAgentTurnCredentialRoute,
      WorkerAgentOpenCodeRouteLease['funding']
    >
  >
> = { aiCredits: 'ai-credits', modelGateway: 'org-gateway' };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TEST_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
]);

function isTestLease(
  lease: NonNullable<WorkerAgentTurnCredentialAttestation['lease']>,
): boolean {
  if (lease.codexConfig !== undefined || !lease.envOverride) return false;
  const env = lease.envOverride;
  if (Object.keys(env).some((key) => !TEST_ENV_KEYS.has(key))) return false;
  const base = env.ANTHROPIC_BASE_URL;
  if (base === undefined) return false;
  try {
    const url = new URL(base);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function isRouteLease(
  attestation: WorkerAgentTurnCredentialAttestation,
): boolean {
  const { lease, binding, claudeRouting } = attestation;
  if (!lease) return false;
  const { route, provider } = binding;
  if (route === 'native') return false;
  if (route === 'apiKey' && provider === 'codex')
    return (
      lease.openCode === undefined &&
      lease.envOverride === undefined &&
      lease.sdkModel === undefined &&
      lease.hiddenVariables !== undefined &&
      readCodexOwnKeyConfig(lease.codexConfig) !== undefined
    );
  if (route === 'apiKey')
    return (
      provider === 'claude' &&
      claudeRouting?.userCredential === true &&
      lease.openCode === undefined &&
      lease.codexConfig === undefined &&
      lease.sdkModel === undefined &&
      (isLoopbackClaudeEnv(lease.envOverride) ||
        isLoopbackClaudeSignInEnv(lease.envOverride) ||
        isLoopbackClaudeCloudEnv(lease.envOverride))
    );
  if (provider === 'opencode')
    return (
      lease.openCode !== undefined &&
      lease.openCode.funding === OPENCODE_FUNDING[route] &&
      lease.envOverride === undefined &&
      lease.codexConfig === undefined
    );
  if (lease.openCode !== undefined) return false;
  const model = lease.codexConfig?.model;
  return isWorkerHelperProxyLease({
    leaseId: lease.leaseId,
    harness: provider,
    providerType: provider,
    source: 'turn',
    aiCreditsRouted: route !== 'accountProxy',
    ...(route === 'modelGateway' && { modelGatewayRouted: true }),
    ...(route === 'accountProxy' && { accountProxyRouted: true }),
    ...(typeof model === 'string' && { sdkModel: model }),
    ...(lease.envOverride && { envOverride: lease.envOverride }),
    ...(lease.codexConfig && { codexConfig: lease.codexConfig }),
  });
}

function leaseFits(
  attestation: WorkerAgentTurnCredentialAttestation,
  testProfiles: boolean,
): boolean {
  const { lease, profile, binding } = attestation;
  if (profile === 'test')
    return (
      testProfiles &&
      binding.route === 'native' &&
      (!lease || isTestLease(lease))
    );
  if (binding.route === 'native')
    return lease === undefined && binding.provider !== 'opencode';
  return isRouteLease(attestation);
}

function bindingFits(
  { admissionGeneration, scope }: WorkerAgentTurnCredentialBinding,
  params: WorkerAgentTurnRunParams,
  generation: number,
): boolean {
  return (
    admissionGeneration === generation &&
    scope.workspaceId === params.scope.workspaceId &&
    scope.worktreeId === params.scope.worktreeId &&
    scope.chatId === params.scope.chatId
  );
}

export function createDaemonTurnCredentials(options: {
  readonly owner: DaemonTurnCredentialOwner;
  readonly signedInAccount?: SignedInAccountReader;
  readonly claudeFolders?: Pick<DaemonClaudeFolders, 'open'>;
  readonly daemonCustody?: boolean;
  readonly bindMs?: number;
  readonly attestMs?: number;
  readonly testProfiles?: boolean;
}): DaemonTurnCredentials {
  const testProfiles = options.testProfiles ?? e2eBuild();
  const bindMs = options.bindMs ?? TURN_CREDENTIAL_BIND_MS;
  const attestMs = options.attestMs ?? TURN_CREDENTIAL_ATTEST_MS;
  const live = new Map<string, Entry>();
  const runs = new Map<string, Entry>();
  const held = new Set<Entry>();
  const consumed = new Set<string>();
  const cutOff = new Map<string, WorkerAgentTurnCredentialBinding>();
  let epoch = 0;
  let closed = false;

  const consume = (attestationId: string): boolean => {
    if (consumed.has(attestationId)) return false;
    consumed.add(attestationId);
    for (const id of consumed) {
      if (consumed.size <= CONSUMED_MEMORY) break;
      consumed.delete(id);
    }
    return true;
  };

  const releaseOnOwner = (attestationId: string, keepLease = false): void => {
    void options.owner
      .raise(
        {
          kind: 'owner.turnCredential.release',
          attestationId,
          ...(keepLease && { keepLease: true as const }),
        },
        AbortSignal.timeout(attestMs),
        { deadlineMs: attestMs },
      )
      .catch(() => undefined);
  };

  const drop = (entry: Entry, notifyOwner: boolean): void => {
    clearTimeout(entry.timer);
    const { attemptRef } = entry.attestation.binding;
    if (live.get(attemptRef) === entry) live.delete(attemptRef);
    if (entry.turnRunId !== undefined && runs.get(entry.turnRunId) === entry)
      runs.delete(entry.turnRunId);
    held.delete(entry);
    if (notifyOwner && entry.epoch === epoch)
      releaseOnOwner(entry.attestation.attestationId);
  };

  const runEnded = (entry: Entry): void => {
    if (entry.holds.size === 0 || entry.lost || closed)
      return drop(entry, true);
    drop(entry, false);
    entry.ended = true;
    held.add(entry);
    if (entry.epoch === epoch)
      releaseOnOwner(entry.attestation.attestationId, true);
  };

  const loseAll = (): void => {
    const entries = [...new Set([...live.values(), ...runs.values(), ...held])];
    live.clear();
    runs.clear();
    held.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.lost = true;
      if (!entry.ended) entry.stop?.();
      const holds = [...entry.holds];
      entry.holds.clear();
      for (const hold of holds)
        try {
          hold.lost?.();
        } catch {}
    }
  };

  const noteDisconnected = (): void => {
    for (const entry of [...live.values(), ...runs.values()])
      entry.disconnected = true;
    for (const [attemptRef, { attestation, turnRunId }] of live)
      if (turnRunId === undefined) cutOff.set(attemptRef, attestation.binding);
    for (const attemptRef of cutOff.keys()) {
      if (cutOff.size <= CONSUMED_MEMORY) break;
      cutOff.delete(attemptRef);
    }
  };

  const stopWatching = options.owner.onOwnerLost(() => {
    epoch += 1;
    noteDisconnected();
    loseAll();
  });

  const refused = (
    reason: DaemonTurnCredentialRefusal,
  ): DaemonTurnCredentialRefused => ({ ok: false, reason });

  const servesBilling = (): boolean =>
    !closed && options.owner.readsTurnBilling?.() === true;
  const routeServed = ({
    provider,
    route,
  }: Pick<WorkerAgentTurnCredentialBinding, 'provider' | 'route'>): boolean =>
    provider === 'claude' ||
    (provider === 'codex' && route === 'native') ||
    ((route !== 'apiKey' || provider === 'codex') && servesBilling());

  const holdOf = (entry: Entry): DaemonTurnLeaseHold => {
    const hold: LeaseHold = {};
    entry.holds.add(hold);
    return {
      release: (): void => {
        if (!entry.holds.delete(hold)) return;
        if (entry.ended && entry.holds.size === 0) drop(entry, true);
      },
      onLost: (listener): void => {
        if (entry.lost) listener();
        else hold.lost = listener;
      },
    };
  };

  const grantOf = (entry: Entry): DaemonTurnCredentialGrant => {
    const { binding, profile, lease } = entry.attestation;
    return {
      binding,
      profile,
      ...(entry.boundModel && { boundModel: entry.boundModel }),
      ...(entry.attestation.claudeRouting && {
        claudeRouting: withLeasedConnection(
          entry.attestation.claudeRouting,
          lease,
        ),
      }),
      ...(entry.attestation.promptSuggestions === true && {
        promptSuggestions: true,
      }),
      ...(entry.claudeFolder && { claudeFolder: entry.claudeFolder }),
      ...(binding.provider === 'codex' &&
        entry.attestation.claudeFolder !== undefined && {
          delegateClaudeFolder: entry.attestation.claudeFolder,
        }),
      ...(lease?.envOverride && { env: { ...lease.envOverride } }),
      ...(lease?.sdkModel !== undefined && { sdkModel: lease.sdkModel }),
      ...(lease && binding.route !== 'native' && { leaseId: lease.leaseId }),
      ...(lease?.accountProxyConnectionId !== undefined && {
        accountProxyConnectionId: lease.accountProxyConnectionId,
      }),
      ...(lease?.codexConfig && {
        codexConfig: structuredClone(lease.codexConfig),
      }),
      ...(lease?.codexProxyWindow && {
        codexProxyWindow: { ...lease.codexProxyWindow },
      }),
      ...(lease?.hiddenVariables && {
        hiddenVariables: [...lease.hiddenVariables],
      }),
      ...(lease?.openCode && { openCode: structuredClone(lease.openCode) }),
      ...(entry.model !== undefined && { model: entry.model }),
      ...(entry.executionContext !== undefined && {
        executionContext: entry.executionContext,
      }),
      ...(entry.insteadOfCredits && { insteadOfCredits: true }),
      ...(entry.signInToken && { signInToken: true }),
      ...(entry.accountPinned && { accountPinned: true }),
      ...(entry.signIn !== undefined && { signIn: entry.signIn }),
      ...(entry.shownRoute && { shownRoute: entry.shownRoute }),
    };
  };

  const credentials: DaemonTurnCredentials = {
    servesBilling,

    async attest(binding, attestOptions = {}) {
      if (closed) return refused('owner_unavailable');
      const otherPayer = expectedPayerRefusal(attestOptions, binding.route);
      if (otherPayer) return refused(otherPayer);
      if (!routeServed(binding)) return refused('route_unsupported');
      const bound = (): boolean =>
        live.get(binding.attemptRef)?.turnRunId !== undefined;
      if (bound()) return refused('run_bound');
      const raisedEpoch = epoch;
      let result: WorkerAgentHostResult;
      try {
        const signal = attestOptions.signal
          ? AbortSignal.any([
              attestOptions.signal,
              AbortSignal.timeout(attestMs),
            ])
          : AbortSignal.timeout(attestMs);
        result = await options.owner.raise(
          {
            kind: 'owner.turnCredential.attest',
            binding,
            ...(attestOptions.model !== undefined && {
              model: attestOptions.model,
            }),
            ...(attestOptions.chatRouting && {
              chatRouting: attestOptions.chatRouting,
            }),
            ...(attestOptions.subscriptionBillingOverride === true && {
              subscriptionBillingOverride: true,
            }),
            ...(attestOptions.executionContext !== undefined && {
              executionContext: attestOptions.executionContext,
            }),
            ...pinnedConnectionOf({
              requiredAccountProxyConnectionId:
                attestOptions.requiredAccountProxyConnectionId,
            }),
          },
          signal,
          { deadlineMs: attestMs },
        );
      } catch {
        return refused('owner_unavailable');
      }
      if (result.status === 'failure')
        return refused(result.reason ?? 'owner_refused');
      if (result.status !== 'turnCredential.attested')
        return refused('binding_mismatch');
      const parsed = WorkerAgentTurnCredentialAttestationSchema.safeParse(
        result.attestation,
      );
      if (!parsed.success) return refused('binding_mismatch');
      const attestation = parsed.data;
      const claudeFolder =
        attestation.claudeFolder === undefined || binding.provider === 'codex'
          ? undefined
          : binding.provider === 'claude' && options.claudeFolders
            ? await options.claudeFolders.open(
                attestation.claudeFolder,
                binding.route === 'native',
                AbortSignal.timeout(attestMs),
              )
            : ('folder_unread' as const);
      const inFolder =
        typeof claudeFolder === 'object' ? claudeFolder : undefined;
      const otherAccount =
        binding.provider === 'opencode'
          ? undefined
          : await expectedAccountRefusal(
              attestOptions,
              binding.provider,
              inFolder
                ? (provider): Promise<string | undefined> =>
                    Promise.resolve(
                      signedInAccountOf(provider, inFolder.status),
                    )
                : options.signedInAccount,
            );
      if (!consume(attestation.attestationId)) return refused('replayed');
      if (closed || raisedEpoch !== epoch) {
        if (!closed) releaseOnOwner(attestation.attestationId);
        return refused('owner_unavailable');
      }
      if (!isDeepStrictEqual(attestation.binding, binding)) {
        releaseOnOwner(attestation.attestationId);
        return refused('binding_mismatch');
      }
      if (
        (attestation.lease?.codexProxyWindow !== undefined &&
          (binding.provider !== 'codex' ||
            binding.route !== 'accountProxy' ||
            attestation.lease.codexProxyWindow.model !==
              attestOptions.model)) ||
        !leaseFits(attestation, testProfiles) ||
        !leaseNamesConnection(attestation, attestOptions)
      ) {
        releaseOnOwner(attestation.attestationId);
        return refused('lease_invalid');
      }
      if (typeof claudeFolder === 'string') {
        releaseOnOwner(attestation.attestationId);
        return refused(claudeFolder);
      }
      if (otherAccount !== undefined) {
        releaseOnOwner(attestation.attestationId);
        return refused(otherAccount);
      }
      if (
        binding.route === 'native' &&
        attestation.claudeRouting?.quota === 'reached'
      ) {
        releaseOnOwner(attestation.attestationId);
        return { ok: false, reason: 'usage_limit', ownSignIn: true };
      }
      const previous = live.get(binding.attemptRef);
      if (previous && previous.turnRunId === undefined) drop(previous, true);
      else if (previous) {
        releaseOnOwner(attestation.attestationId);
        return refused('run_bound');
      }
      const entry: Entry = {
        attestation,
        ...(inFolder && { claudeFolder: inFolder }),
        epoch,
        holds: new Set(),
        ...(attestOptions.model !== undefined && {
          model: attestOptions.model,
        }),
        ...(attestOptions.executionContext !== undefined && {
          executionContext: attestOptions.executionContext,
        }),
        ...(attestOptions.insteadOfCredits && { insteadOfCredits: true }),
        ...(attestOptions.signInToken && { signInToken: true }),
        ...(attestOptions.expectedAccount !== undefined && {
          accountPinned: true,
        }),
        ...(attestOptions.signIn !== undefined && {
          signIn: attestOptions.signIn,
        }),
        ...(attestOptions.shownRoute && {
          shownRoute: attestOptions.shownRoute,
        }),
      };
      entry.timer = setTimeout(() => drop(entry, true), bindMs);
      entry.timer.unref?.();
      live.set(binding.attemptRef, entry);
      cutOff.delete(binding.attemptRef);
      return {
        ok: true,
        attestationId: attestation.attestationId,
        ...(attestation.lease &&
          binding.route !== 'native' && {
            leaseId: attestation.lease.leaseId,
          }),
        ...(inFolder && { claudeFolder: inFolder.path }),
        ...(attestOptions.expectedAccount !== undefined && {
          signedInAs: attestOptions.expectedAccount,
        }),
      };
    },

    async attestDelegate(binding, attestOptions = {}) {
      const outcome = await credentials.attest(binding, attestOptions);
      if (!outcome.ok) return outcome;
      const entry = live.get(binding.attemptRef);
      if (
        !entry ||
        entry.lost ||
        entry.attestation.attestationId !== outcome.attestationId
      )
        return refused('owner_unavailable');
      clearTimeout(entry.timer);
      live.delete(binding.attemptRef);
      entry.ended = true;
      held.add(entry);
      return { ok: true, grant: grantOf(entry), hold: holdOf(entry) };
    },

    discardUnbound(attemptRef, attestationId) {
      const entry = live.get(attemptRef);
      if (
        entry?.attestation.attestationId === attestationId &&
        entry.turnRunId === undefined
      )
        drop(entry, true);
    },

    unbound(attemptRef) {
      const entry = live.get(attemptRef);
      return entry && entry.turnRunId === undefined
        ? {
            attestationId: entry.attestation.attestationId,
            scope: entry.attestation.binding.scope,
            route: entry.attestation.binding.route,
          }
        : undefined;
    },

    forRun(turnRunId) {
      const entry = runs.get(turnRunId);
      if (!entry || entry.lost || entry.epoch !== epoch) return undefined;
      return grantOf(entry);
    },

    holdLease(turnRunId) {
      const entry = runs.get(turnRunId);
      if (
        !entry ||
        entry.lost ||
        entry.epoch !== epoch ||
        !entry.attestation.lease ||
        entry.attestation.binding.route === 'native'
      )
        return undefined;
      return holdOf(entry);
    },

    wrap(worker) {
      return {
        ...worker,
        bindTurn: async (params, attempt, signal, sink) => {
          const entry = live.get(attempt.attemptRef);
          const cut = cutOff.get(attempt.attemptRef);
          if (!entry && cut && bindingFits(cut, params, attempt.generation)) {
            cutOff.delete(attempt.attemptRef);
            throw new DaemonTurnAppDisconnectedError();
          }
          if (!entry && !cut && isDaemonProviderHarness(params.providerId))
            return worker.bindTurn(params, attempt, signal, sink);
          if (
            !entry ||
            entry.lost ||
            entry.epoch !== epoch ||
            entry.turnRunId !== undefined ||
            runs.has(params.turnRunId) ||
            !bindingFits(
              entry.attestation.binding,
              params,
              attempt.generation,
            ) ||
            !launchKeepsLeasedConnection(params.launch, entry.attestation.lease)
          )
            throw new Error(
              'This turn has no credential its owner vouched for.',
            );
          clearTimeout(entry.timer);
          entry.turnRunId = params.turnRunId;
          runs.set(params.turnRunId, entry);
          let bound: Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>;
          try {
            bound = await worker.bindTurn(
              withRouting(params, entry.attestation, entry.executionContext),
              attempt,
              signal,
              sink,
            );
          } catch (error) {
            drop(entry, true);
            throw entry.disconnected
              ? new DaemonTurnAppDisconnectedError(error)
              : error;
          }
          if (
            options.daemonCustody &&
            params.providerId === 'claude' &&
            params.model
          )
            entry.boundModel = params.model;
          entry.stop = (): void => {
            bound.revoke('sign_in_lost');
          };
          void bound.result
            .catch(() => undefined)
            .finally(() => runEnded(entry));
          if (entry.lost) entry.stop();
          return {
            ...bound,
            ownerLost: () => entry.lost === true,
            appDisconnected: () => entry.disconnected === true,
          };
        },
      };
    },

    size: () => new Set([...live.values(), ...runs.values(), ...held]).size,

    close() {
      closed = true;
      stopWatching();
      loseAll();
    },
  };
  return credentials;
}
