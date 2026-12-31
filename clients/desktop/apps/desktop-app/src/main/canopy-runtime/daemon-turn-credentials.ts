import { randomUUID } from 'node:crypto';
import {
  isDelegateAttemptRef,
  isLoopbackClaudeCloudEnv,
  isLoopbackClaudeEnv,
  isLoopbackClaudeSignInEnv,
  isWorkerHelperProxyLease,
  readCodexOwnKeyConfig,
  WORKER_AGENT_TURN_CREDENTIALS_MAX,
  WorkerAgentTurnCredentialAttestationSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentOpenCodeRouteLease,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentTurnChatRouting,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnRoutingRoute,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { CodexKeyOfChat, CodexKeyRouteLease } from './codex-own-key';
import {
  assertLeasedConnection,
  assertPinnedConnection,
  TurnPinnedConnectionError,
  type PinnedConnectionRefusal,
} from './daemon-turn-pinned-connection';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';

type Provider = NativeTurnBinding['provider'];

export type NativeTurnBinding = WorkerAgentTurnCredentialBinding & {
  readonly provider: 'claude' | 'codex';
};

const isNativeBinding = (
  binding: WorkerAgentTurnCredentialBinding,
): binding is NativeTurnBinding => binding.provider !== 'opencode';
type AttestRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;

export interface TurnCredentialRouteLease {
  readonly envOverride?: Readonly<Record<string, string>>;
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly sdkModel?: string;
  readonly aiCreditsRouted: boolean;
  readonly modelGatewayRouted?: boolean;
  readonly accountProxyRouted?: boolean;
  readonly accountProxyConnectionId?: string;
  readonly payer?: string;
  readonly payerIdentity?: string;
  release(): void;
}

export interface ClaudeFolderPlace {
  readonly path?: string;
  readonly followed: boolean;
}

export interface DaemonTurnCredentialIssuerDeps {
  readonly testProfile: (
    provider: Provider,
  ) => Promise<{ readonly env?: Readonly<Record<string, string>> } | undefined>;
  readonly claudeRouting?: (
    projectId: string,
  ) => Promise<WorkerAgentTurnCredentialAttestation['claudeRouting']>;
  readonly claudeFolder?: (
    workspaceId: string,
  ) => Promise<ClaudeFolderPlace | undefined>;
  readonly promptSuggestions?: () => Promise<boolean>;
  readonly servesBilling?: () => boolean;
  readonly codexProxyWindow?: (
    model: string,
    connectionId: string,
  ) => Promise<number | null | undefined>;
  readonly nativeAuthenticated: (provider: Provider) => Promise<boolean>;
  readonly workOwner: (
    scope: WorkerAgentTurnCredentialBinding['scope'],
    executionContext: string | undefined,
  ) => Promise<TurnWorkOwner>;
  readonly userSuppliedCredential: (
    provider: Provider,
    workspaceId: string,
  ) => Promise<boolean>;
  readonly quotaReached?: (provider: Provider) => Promise<boolean>;
  readonly limitIsOfAnotherLogin?: (workspaceId: string) => Promise<boolean>;
  readonly signInTokenInApp?: (
    provider: Provider,
    workspaceId: string,
    worktreeId: string,
  ) => Promise<boolean>;
  readonly routing: (
    binding: NativeTurnBinding,
    model: string | undefined,
    signal: AbortSignal,
    chat: TurnCredentialChatContext,
  ) => Promise<TurnRoutingAnswer>;
  readonly holdTurn?: (
    binding: NativeTurnBinding,
    signal: AbortSignal,
  ) => Promise<() => void>;
  readonly pinnedRefusal?: PinnedConnectionRefusal;
  readonly leaseOpenCode?: (
    binding: WorkerAgentTurnCredentialBinding,
    model: string,
    workOwner: WorkOwner,
    signal: AbortSignal,
  ) => Promise<WorkerAgentOpenCodeRouteLease & { release(): void }>;
  readonly leaseRoute: (
    binding: NativeTurnBinding,
    model: string | undefined,
    signal: AbortSignal,
    chat: TurnCredentialChatContext,
  ) => Promise<TurnCredentialRouteLease>;
  readonly leaseOwnKey?: (
    binding: NativeTurnBinding,
    signal: AbortSignal,
  ) => Promise<OwnKeyRouteLease | null>;
  readonly leaseSignInToken?: (
    binding: NativeTurnBinding,
    signal: AbortSignal,
  ) => Promise<OwnKeyRouteLease | null>;
  readonly codexKey?: (
    scope: NativeTurnBinding['scope'],
  ) => Promise<CodexKeyOfChat>;
  readonly leaseCodexKey?: (
    key: CodexKeyOfChat,
    signal: AbortSignal,
  ) => Promise<CodexKeyRouteLease | null>;
  readonly namesCodexKeyRefusals?: () => boolean;
  readonly attestedTurn?: (binding: NativeTurnBinding) => void;
}

export interface OwnKeyRouteLease {
  readonly envOverride: Readonly<Record<string, string>>;
  readonly payer: string;
  release(): void;
}

interface TurnRouting {
  readonly accountProxyRouted: boolean;
  readonly modelGatewayRouted: boolean;
}

type TurnRoutingAnswer =
  | TurnRouting
  | { readonly modeCreditsUnavailable: true }
  | null;

export interface TurnWorkOwner {
  readonly owner: WorkOwner | undefined;
  readonly commit: () => boolean;
}

export interface TurnCredentialChatContext {
  readonly chatRouting?: WorkerAgentTurnChatRouting;
  readonly subscriptionBillingOverride?: boolean;
  readonly requiredAccountProxyConnectionId?: string;
  readonly ignoresUsageLimit?: true;
  readonly workOwner: WorkOwner;
}

export type TurnRoutingProbe = (
  request: Extract<
    WorkerAgentHostActionRequest,
    { kind: 'owner.model.routing' }
  >,
  binding: NativeTurnBinding,
  signal: AbortSignal,
  chat: TurnCredentialChatContext & {
    readonly onModeCreditsUnavailable: () => void;
  },
) => Promise<Partial<TurnRouting> | null>;

export function createTurnRouting(
  probe: TurnRoutingProbe,
): DaemonTurnCredentialIssuerDeps['routing'] {
  return async (binding, model, signal, chat): Promise<TurnRoutingAnswer> => {
    const credits = { modeUnavailable: false };
    const routed = await probe(
      {
        kind: 'owner.model.routing',
        provider: binding.provider,
        turnRunId: binding.attemptRef,
        routeSessionId: binding.attemptRef,
        workspaceId: binding.scope.workspaceId,
        worktreeId: binding.scope.worktreeId,
        workOwner: chat.workOwner,
        ...(model !== undefined && { model }),
      },
      binding,
      signal,
      {
        ...chat,
        onModeCreditsUnavailable: (): void => {
          credits.modeUnavailable = true;
        },
      },
    );
    if (!routed && credits.modeUnavailable)
      return { modeCreditsUnavailable: true };
    return (
      routed && {
        accountProxyRouted: routed.accountProxyRouted === true,
        modelGatewayRouted: routed.modelGatewayRouted === true,
      }
    );
  };
}

class TurnUsageLimitError extends Error {
  constructor() {
    super('The provider usage limit is reached for this turn.');
    this.name = 'TurnUsageLimitError';
  }
}

class TurnCreditsRouteError extends Error {
  constructor(readonly reason: 'credits_unavailable' | 'credits_apply') {
    super('The desktop sees a different billing route for this turn.');
    this.name = 'TurnCreditsRouteError';
  }
}

class TurnTokenInAppError extends Error {
  constructor(
    message = 'A sign-in token that stays in the desktop app pays for this turn.',
  ) {
    super(message);
    this.name = 'TurnTokenInAppError';
  }
}

type RefusalReason = Extract<
  WorkerAgentHostResult,
  { status: 'failure' }
>['reason'];

class TurnCodexKeyError extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string,
  ) {
    super(message);
    this.name = 'TurnCodexKeyError';
  }
}

export function turnCredentialRefusalReason(error: unknown): RefusalReason {
  if (error instanceof TurnCodexKeyError) return error.reason;
  if (error instanceof TurnUsageLimitError) return 'usage_limit';
  if (error instanceof TurnTokenInAppError) return 'app_token';
  if (error instanceof TurnPinnedConnectionError) return error.reason;
  return error instanceof TurnCreditsRouteError ? error.reason : undefined;
}

export function checkedWorkOwner(
  { owner }: Pick<TurnWorkOwner, 'owner'>,
  executionContext: string | undefined,
): WorkOwner {
  const organizationId = executionContext?.startsWith('org:')
    ? executionContext.slice('org:'.length)
    : null;
  if (
    owner === undefined ||
    (organizationId !== null &&
      !(
        owner.kind === 'organization' && owner.organizationId === organizationId
      ))
  )
    throw new Error('The desktop cannot bill this organization for this turn.');
  return owner;
}

function declinedBilling(
  route: WorkerAgentTurnCredentialRoute,
  request: Pick<AttestRequest, 'model' | 'subscriptionBillingOverride'>,
): boolean {
  return (
    request.subscriptionBillingOverride === true &&
    route === 'aiCredits' &&
    !isGatewayOnlyModel(request.model)
  );
}

const LEASED_ROUTING_ROUTE = {
  aiCredits: 'ai_credits',
  accountProxy: 'account_proxy',
  modelGateway: 'model_gateway',
} as const satisfies Partial<
  Record<WorkerAgentTurnCredentialRoute, WorkerAgentTurnRoutingRoute>
>;

interface Held {
  readonly binding: WorkerAgentTurnCredentialBinding;
  readonly release: () => void;
  readonly turnOver?: () => void;
  readonly payerIdentity: string | undefined;
  over: boolean;
}

type LeaseCrossing = Pick<
  NonNullable<WorkerAgentTurnCredentialAttestation['lease']>,
  'leaseId' | 'envOverride' | 'codexConfig' | 'hiddenVariables'
>;

interface SharedLease {
  readonly key: string;
  readonly payer: string | undefined;
  readonly crossing: LeaseCrossing;
  readonly release: () => void;
  holders: number;
}

export interface DaemonTurnCredentialIssuer {
  answer(
    request: WorkerAgentHostActionRequest & {
      kind: 'owner.turnCredential.attest' | 'owner.turnCredential.release';
    },
    signal: AbortSignal,
  ): Promise<{
    result: WorkerAgentHostResult;
    forget?: () => void;
  }>;
  releaseAll(): void;
  size(): number;
}

export function mainRoute(
  routed: TurnRouting | null,
  userSupplied: boolean,
): WorkerAgentTurnCredentialRoute {
  if (routed?.accountProxyRouted) return 'accountProxy';
  if (routed?.modelGatewayRouted) return 'modelGateway';
  if (routed) return 'aiCredits';
  return userSupplied ? 'apiKey' : 'native';
}

export function createDaemonTurnCredentialIssuer(
  deps: DaemonTurnCredentialIssuerDeps,
): DaemonTurnCredentialIssuer {
  const held = new Map<string, Held>();
  const leases = new Set<SharedLease>();

  const sharedLease = (
    binding: NativeTurnBinding,
    crossing: LeaseCrossing,
    fresh: Pick<TurnCredentialRouteLease, 'payer' | 'release'>,
  ): { readonly crossing: LeaseCrossing; readonly release: () => void } => {
    const { scope, provider, route } = binding;
    const key = JSON.stringify([
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
      provider,
      route,
    ]);
    const standing =
      fresh.payer === undefined
        ? undefined
        : [...leases].find(
            (each) => each.key === key && each.payer === fresh.payer,
          );
    if (standing) fresh.release();
    const lease: SharedLease = standing ?? {
      key,
      payer: fresh.payer,
      crossing,
      release: () => fresh.release(),
      holders: 0,
    };
    lease.holders += 1;
    leases.add(lease);
    let released = false;
    return {
      crossing: lease.crossing,
      release: (): void => {
        if (released) return;
        released = true;
        lease.holders -= 1;
        if (lease.holders > 0) return;
        leases.delete(lease);
        lease.release();
      },
    };
  };

  const paidAsItsTurn = (
    { scope }: WorkerAgentTurnCredentialBinding,
    payerIdentity: string | undefined,
  ): boolean => {
    const turns = [...held.values()].filter(
      ({ binding, over }) =>
        !over &&
        !isDelegateAttemptRef(binding.attemptRef) &&
        binding.scope.workspaceId === scope.workspaceId &&
        binding.scope.worktreeId === scope.worktreeId &&
        binding.scope.chatId === scope.chatId,
    );
    return (
      payerIdentity !== undefined &&
      turns.length > 0 &&
      turns.every((turn) => turn.payerIdentity === payerIdentity)
    );
  };

  const releaseOne = (attestationId: string): void => {
    const entry = held.get(attestationId);
    held.delete(attestationId);
    entry?.release();
  };

  type Attested = WorkerAgentTurnCredentialAttestation & {
    release: () => void;
    payerIdentity?: string;
  };

  const attestOpenCode = async (
    {
      binding,
      model,
      executionContext,
      requiredAccountProxyConnectionId,
    }: AttestRequest,
    signal: AbortSignal,
  ): Promise<Attested> => {
    if (requiredAccountProxyConnectionId !== undefined)
      throw new TurnPinnedConnectionError('billing_pinned_connection_unserved');
    if (
      !deps.leaseOpenCode ||
      deps.servesBilling?.() !== true ||
      model === undefined ||
      isDelegateAttemptRef(binding.attemptRef) ||
      (binding.route !== 'aiCredits' && binding.route !== 'modelGateway')
    )
      throw new Error('This OpenCode turn has no route the app can vouch for.');
    const work = await deps.workOwner(binding.scope, executionContext);
    const lease = await deps.leaseOpenCode(
      binding,
      model,
      checkedWorkOwner(work, executionContext),
      signal,
    );
    const { funding, route } = lease;
    const release = (): void => lease.release();
    try {
      if ((funding === 'org-gateway') !== (binding.route === 'modelGateway'))
        throw new Error(
          'The desktop sees a different billing route for this turn.',
        );
      if (!work.commit())
        throw new Error("This chat's work changed owner. Send it again.");
    } catch (error) {
      release();
      throw error;
    }
    return {
      attestationId: randomUUID(),
      binding,
      profile: 'default',
      lease: { leaseId: randomUUID(), openCode: { funding, route } },
      release,
    };
  };

  const attest = async (
    request: AttestRequest,
    signal: AbortSignal,
  ): Promise<Attested> => {
    const { binding } = request;
    if (!isNativeBinding(binding)) return attestOpenCode(request, signal);
    const { workspaceId } = binding.scope;
    const place = await deps.claudeFolder?.(workspaceId);
    if (binding.provider === 'claude' && place && !place.followed)
      throw new TurnTokenInAppError(
        'This app uses a Claude folder that the background service does not.',
      );
    const attested = await attestPayer(binding, request, signal, place);
    if ((await deps.claudeFolder?.(workspaceId))?.path !== place?.path) {
      attested.release();
      throw new Error('The Claude folder changed. Send the message again.');
    }
    return place?.path === undefined
      ? attested
      : { ...attested, claudeFolder: place.path };
  };

  const codexKeyFor = async (
    { provider, scope }: NativeTurnBinding,
    { kind: owner }: WorkOwner,
  ): Promise<CodexKeyOfChat | undefined> => {
    if (provider !== 'codex' || !deps.codexKey) return undefined;
    const names = deps.namesCodexKeyRefusals?.() === true;
    const key = await deps.codexKey(scope).catch((): never => {
      throw new TurnCodexKeyError(
        names ? 'codex_settings_unread' : undefined,
        'The Codex settings could not be read.',
      );
    });
    const { kind } = key.read;
    if (kind === 'none') return undefined;
    if (owner === 'personal') return kind === 'native' ? undefined : key;
    throw new TurnCodexKeyError(
      names ? 'organization_key' : 'app_token',
      "A person's own key never pays for an organization's chat.",
    );
  };

  const attestPayer = async (
    binding: NativeTurnBinding,
    request: AttestRequest,
    signal: AbortSignal,
    place: ClaudeFolderPlace | undefined,
  ): Promise<Attested> => {
    const { model } = request;
    const attestationId = randomUUID();
    const otherLogin =
      binding.provider === 'claude' &&
      (await deps.limitIsOfAnotherLogin?.(binding.scope.workspaceId)) === true;
    const claudeRouting = async (): Promise<
      WorkerAgentTurnCredentialAttestation['claudeRouting']
    > => {
      const facts = await deps.claudeRouting?.(binding.scope.workspaceId);
      return facts && otherLogin ? { ...facts, quota: 'clear' } : facts;
    };
    const nativeFacts = async (): Promise<
      Pick<
        WorkerAgentTurnCredentialAttestation,
        'claudeRouting' | 'promptSuggestions'
      >
    > => {
      const suggests =
        (await deps.promptSuggestions?.().catch(() => false)) === true;
      return {
        ...(binding.provider === 'claude' &&
          deps.claudeRouting && {
            claudeRouting: await claudeRouting(),
          }),
        ...(suggests && { promptSuggestions: true }),
      };
    };
    if (
      binding.provider === 'codex' &&
      binding.route !== 'native' &&
      deps.servesBilling?.() !== true
    )
      throw new Error(
        'A Codex turn runs on its native route only on the background service.',
      );
    const work = await deps.workOwner(binding.scope, request.executionContext);
    const chat: TurnCredentialChatContext = {
      ...(request.subscriptionBillingOverride === true && {
        subscriptionBillingOverride: true,
      }),
      ...(request.chatRouting && { chatRouting: request.chatRouting }),
      ...(request.requiredAccountProxyConnectionId !== undefined && {
        requiredAccountProxyConnectionId:
          request.requiredAccountProxyConnectionId,
      }),
      ...(otherLogin &&
        binding.route === 'native' && { ignoresUsageLimit: true }),
      workOwner: checkedWorkOwner(work, request.executionContext),
    };
    const bindOwner = (): void => {
      if (!work.commit())
        throw new Error("This chat's work changed owner. Send it again.");
    };
    await assertPinnedConnection(deps.pinnedRefusal, binding, model, chat);
    const userSupplied = await deps.userSuppliedCredential(
      binding.provider,
      binding.scope.workspaceId,
    );
    const routing = await deps.routing(binding, model, signal, chat);
    const unpaid = routing !== null && 'modeCreditsUnavailable' in routing;
    const ownRoute = mainRoute(
      unpaid ? null : routing,
      binding.provider === 'claude' && userSupplied,
    );
    const onSignInToken =
      binding.provider === 'claude' &&
      binding.route === 'apiKey' &&
      ownRoute === 'native' &&
      deps.leaseSignInToken !== undefined &&
      (await deps.signInTokenInApp?.(
        binding.provider,
        binding.scope.workspaceId,
        binding.scope.worktreeId,
      )) === true;
    const codexKey =
      ownRoute === 'native'
        ? await codexKeyFor(binding, chat.workOwner)
        : undefined;
    const onCodexKey = binding.route === 'apiKey' && codexKey !== undefined;
    const route = onSignInToken || onCodexKey ? 'apiKey' : ownRoute;
    if (
      binding.route === 'native' &&
      route === 'aiCredits' &&
      !otherLogin &&
      (await deps.quotaReached?.(binding.provider)) === true
    )
      throw new TurnUsageLimitError();
    const choiceUnpaid = routing === null && chat.chatRouting?.active === true;
    if (binding.route === 'aiCredits' && (unpaid || choiceUnpaid))
      throw new TurnCreditsRouteError('credits_unavailable');
    if (binding.route === 'native' && route === 'aiCredits')
      throw new TurnCreditsRouteError('credits_apply');
    if (binding.route === 'native' && route === 'apiKey')
      throw new TurnTokenInAppError(
        "The desktop sees a different billing route for this turn: the person's own account pays, so ask for its lease.",
      );
    if (route !== binding.route)
      throw new Error(
        'The desktop sees a different billing route for this turn.',
      );
    if (declinedBilling(route, request))
      throw new Error('This chat is set to the subscription, not to credits.');
    if (codexKey) {
      const lease =
        onCodexKey && deps.servesBilling?.() === true
          ? await deps.leaseCodexKey?.(codexKey, signal)
          : undefined;
      if (!lease) throw new TurnTokenInAppError();
      if (!readCodexOwnKeyConfig(lease.codexConfig)) {
        lease.release();
        throw new Error('This key cannot be leased to the background service.');
      }
      const shared = sharedLease(
        binding,
        {
          leaseId: randomUUID(),
          codexConfig: lease.codexConfig,
          hiddenVariables: [...lease.hiddenVariables],
        },
        lease,
      );
      try {
        const facts = await nativeFacts();
        bindOwner();
        return {
          attestationId,
          binding,
          profile: 'default',
          ...facts,
          lease: shared.crossing,
          release: shared.release,
        };
      } catch (error) {
        shared.release();
        throw error;
      }
    }
    if (route === 'apiKey') {
      const lease =
        binding.provider === 'claude' && deps.servesBilling?.() === true
          ? await (onSignInToken
              ? deps.leaseSignInToken?.(binding, signal)
              : deps.leaseOwnKey?.(binding, signal))
          : undefined;
      if (!lease)
        throw new Error(
          'A user-supplied provider key stays in the desktop app.',
        );
      const staysOnLoopback = onSignInToken
        ? isLoopbackClaudeSignInEnv(lease.envOverride)
        : isLoopbackClaudeEnv(lease.envOverride) ||
          isLoopbackClaudeCloudEnv(lease.envOverride);
      if (!staysOnLoopback) {
        lease.release();
        throw new Error('This key cannot be leased to the background service.');
      }
      const shared = sharedLease(
        binding,
        { leaseId: randomUUID(), envOverride: { ...lease.envOverride } },
        lease,
      );
      try {
        const { claudeRouting, ...others } = await nativeFacts();
        if (!claudeRouting || claudeRouting.userCredential === onSignInToken)
          throw new Error('The provider key changed. Send the message again.');
        bindOwner();
        return {
          attestationId,
          binding,
          profile: 'default',
          ...others,
          claudeRouting: {
            ...claudeRouting,
            quota: 'clear',
            userCredential: true,
          },
          lease: shared.crossing,
          release: shared.release,
        };
      } catch (error) {
        shared.release();
        throw error;
      }
    }
    if (route === 'native') {
      if (
        await deps.signInTokenInApp?.(
          binding.provider,
          binding.scope.workspaceId,
          binding.scope.worktreeId,
        )
      )
        throw new TurnTokenInAppError();
      const checkedInFolder =
        binding.provider === 'claude' && place?.followed === true;
      if (
        !checkedInFolder &&
        !(await deps.nativeAuthenticated(binding.provider))
      )
        throw new Error('The provider is not signed in on this desktop.');
      const facts = await nativeFacts();
      const test = await deps.testProfile(binding.provider);
      bindOwner();
      return {
        attestationId,
        binding,
        profile: test ? 'test' : 'default',
        ...facts,
        ...(test?.env && {
          lease: { leaseId: randomUUID(), envOverride: { ...test.env } },
        }),
        release: () => undefined,
      };
    }
    const servesBilling = deps.servesBilling?.() === true;
    const lease = await deps.leaseRoute(binding, model, signal, chat);
    assertLeasedConnection(lease, chat);
    const crossing: LeaseCrossing = {
      leaseId: randomUUID(),
      ...(lease.envOverride && { envOverride: { ...lease.envOverride } }),
      ...(lease.codexConfig && {
        codexConfig: JSON.parse(JSON.stringify(lease.codexConfig)) as Record<
          string,
          never
        >,
      }),
    };
    const fits =
      (route === 'accountProxy') === (lease.accountProxyRouted === true) &&
      (route === 'modelGateway') === (lease.modelGatewayRouted === true) &&
      (route !== 'accountProxy') === lease.aiCreditsRouted &&
      isWorkerHelperProxyLease({
        ...crossing,
        harness: binding.provider,
        providerType: binding.provider,
        source: 'turn',
        aiCreditsRouted: lease.aiCreditsRouted,
        ...(lease.modelGatewayRouted && { modelGatewayRouted: true }),
        ...(lease.accountProxyRouted && { accountProxyRouted: true }),
        ...(lease.sdkModel !== undefined && { sdkModel: lease.sdkModel }),
      });
    if (!fits) {
      lease.release();
      throw new Error('This route cannot be leased to the background service.');
    }
    if (
      isDelegateAttemptRef(binding.attemptRef) &&
      !paidAsItsTurn(binding, lease.payerIdentity)
    ) {
      lease.release();
      throw new Error('This delegate would not be paid for as its turn is.');
    }
    const shared = sharedLease(binding, crossing, lease);
    try {
      const read: Awaited<ReturnType<typeof nativeFacts>> = servesBilling
        ? await nativeFacts()
        : {};
      const { claudeRouting: facts, ...others } = read;
      const maxTokens =
        binding.provider === 'codex' &&
        route === 'accountProxy' &&
        model !== undefined &&
        lease.accountProxyConnectionId !== undefined
          ? await deps.codexProxyWindow?.(model, lease.accountProxyConnectionId)
          : undefined;
      bindOwner();
      return {
        attestationId,
        binding,
        profile: 'default',
        ...others,
        lease: {
          ...shared.crossing,
          ...(model !== undefined &&
            maxTokens !== undefined && {
              codexProxyWindow: { model, maxTokens },
            }),
          ...(servesBilling &&
            lease.sdkModel !== undefined && { sdkModel: lease.sdkModel }),
          ...(chat.requiredAccountProxyConnectionId !== undefined && {
            accountProxyConnectionId: chat.requiredAccountProxyConnectionId,
          }),
        },
        ...(facts && {
          claudeRouting: {
            ...facts,
            route: LEASED_ROUTING_ROUTE[route],
            quota: 'clear' as const,
            userCredential: false,
          },
        }),
        ...(lease.payerIdentity !== undefined && {
          payerIdentity: lease.payerIdentity,
        }),
        release: shared.release,
      };
    } catch (error) {
      shared.release();
      throw error;
    }
  };

  return {
    async answer(request, signal) {
      if (request.kind === 'owner.turnCredential.release') {
        const entry = held.get(request.attestationId);
        if (request.keepLease && entry) {
          entry.over = true;
          entry.turnOver?.();
        } else releaseOne(request.attestationId);
        return { result: { status: 'turnCredential.released' } };
      }
      for (const [id, entry] of held)
        if (
          entry.binding.attemptRef === request.binding.attemptRef &&
          entry.binding.admissionGeneration ===
            request.binding.admissionGeneration
        )
          releaseOne(id);
      if (held.size >= WORKER_AGENT_TURN_CREDENTIALS_MAX)
        throw new Error('Too many background chat turns hold a credential.');
      const native = isNativeBinding(request.binding)
        ? request.binding
        : undefined;
      const turnOver = native && (await deps.holdTurn?.(native, signal));
      const {
        release: releaseRoute,
        payerIdentity,
        ...attestation
      } = await attest(request, signal).catch((error: unknown) => {
        turnOver?.();
        throw error;
      });
      const release = (): void => {
        releaseRoute();
        turnOver?.();
      };
      const parsed =
        WorkerAgentTurnCredentialAttestationSchema.safeParse(attestation);
      if (!parsed.success || signal.aborted) {
        release();
        throw new Error('The desktop could not vouch for this turn.');
      }
      held.set(attestation.attestationId, {
        binding: attestation.binding,
        release,
        payerIdentity,
        over: false,
        ...(turnOver && { turnOver }),
      });
      if (native) deps.attestedTurn?.(native);
      return {
        result: { status: 'turnCredential.attested', attestation },
        forget: () => releaseOne(attestation.attestationId),
      };
    },
    releaseAll() {
      const entries = [...held.values()];
      held.clear();
      for (const entry of entries) entry.release();
    },
    size: () => held.size,
  };
}
