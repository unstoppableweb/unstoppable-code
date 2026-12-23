import {
  resolveGatewayPipelineModel,
  type WorkerPipelineHostRequest,
  type WorkerPipelineNativeRouteEvidence,
  type WorkerPipelineOwnerResult,
  type WorkerPipelineOwnerValues,
  type WorkerPipelineSurvivalAssessment,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import { projectCloudAccountAccess } from '../../cloud-account/access';
import { hasCloudAccountCredential } from '../../cloud-account/record';
import type {
  DaemonGatewayModelBroker,
  DaemonGatewayRouteAuthority,
  DaemonGatewayRouteBinding,
  DaemonGatewayRouteGateway,
  DaemonGatewayRouteRead,
  DaemonGatewayRouteRefusal,
} from '../../model-broker/gateway-broker';
import {
  daemonGatewayClaudeChildValues,
  daemonGatewayCodexChildValues,
  daemonGatewayRouteModels,
  type DaemonGatewayClaudeSideModelEnv,
} from '../../model-broker/gateway-child-env';
import {
  daemonGatewayRequirementForOwner,
  daemonLocalModelGatewayProjection,
  daemonModelGatewayAccount,
  listDaemonGatewayModels,
  resolveDaemonGatewayModel,
  resolveDaemonModelGatewayIndex,
  type DaemonGatewayModel,
  type DaemonModelGatewayDeviceOptOuts,
  type DaemonModelGatewayIndex,
} from '../../model-broker/gateway-index';
import {
  governsDeviceRoute,
  type DaemonGatewayDeviceUseReader,
} from '../../model-broker/gateway-route-authority';
import type { ModelGatewayCustody } from '../../vault/model-gateway-custody';
import type { PipelineOwnerSettlement } from '../execution/host-requests';
import { samePipelineOwnerRunIdentity } from './native-owner';
import type {
  PipelineOwnerRunAuthority,
  PipelineOwnerRunIdentity,
} from './supervisor';

/**
 * CAN-10602 (G-4b-1): AI gateway survival of a closed workflow launch.
 *
 * A launch whose evidence records `gateway: 'required'` is admitted only from
 * daemon-held state: custody serves the gateway's key, the daemon's own
 * gateway index names the same organization and gateway for each model, one
 * read of the route authority routes it (owner, requirement, opt-outs and
 * the governed check), and a key and egress are available for its endpoint.
 * Main's evidence carries no URL, key, generation or account id; anything
 * missing or different declines, and the run pauses on `gateway`.
 *
 * Inert until G-3: custody is `notServed` while either vault row is
 * reserved, so admission refuses, as before this slice.
 *
 * Each step's route is opened on the gateway broker at its first invocation,
 * at custody's current key version, with the account pinned to admission;
 * the broker re-checks the route, key and egress on every request.
 */

type Blocker = WorkerPipelineSurvivalAssessment['blockers'][number]['code'];
type Route = WorkerPipelineNativeRouteEvidence['routes'][number];
type OwnerValues = Omit<WorkerPipelineOwnerValues, 'requestId'>;

export interface GatewayPipelineOwnerPorts {
  readonly custody: Pick<
    ModelGatewayCustody,
    'served' | 'lease' | 'readDevice'
  >;
  /** Absent while the daemon holds no Cloud account: device routes only. */
  readonly cloudAccount?: Pick<CloudAccountAuthority, 'read'>;
  /** This computer's opt-outs; absent where device-use isn't composed. */
  readonly deviceUse?: DaemonGatewayDeviceUseReader;
  readonly routes: DaemonGatewayRouteAuthority;
  readonly broker: DaemonGatewayModelBroker;
  readonly blockedByEgress: (baseUrl: string) => boolean | Promise<boolean>;
  /** Older launch evidence records no scope: union is the conservative one. */
  readonly policyScope: 'owner' | 'union';
}

/** One admitted gateway route: everything its opens need, from daemon state. */
interface AdmittedGatewayRoute {
  readonly route: Route;
  readonly bound: DaemonGatewayModel;
  readonly gateway: DaemonGatewayRouteGateway;
  readonly baseUrl: string;
  readonly requestModels: Readonly<Record<string, string>>;
  readonly claudeSideModels?: DaemonGatewayClaudeSideModelEnv;
  /** The key version custody leased at admission, for the survival epochs. */
  readonly admittedCredentialVersion: string;
}

export type GatewayPipelineOwnerPreparation =
  | {
      readonly kind: 'gateway-model-answers';
      readonly authority: PipelineOwnerRunAuthority & {
        readonly answersFirst: (request: WorkerPipelineHostRequest) => boolean;
      };
      /** The key versions admission leased, one per gateway; never a key. */
      readonly credentialVersions: readonly string[];
    }
  | { readonly kind: 'pauses'; readonly blockers: readonly Blocker[] };

const pauses = (
  ...blockers: Blocker[]
): Extract<GatewayPipelineOwnerPreparation, { kind: 'pauses' }> => ({
  kind: 'pauses',
  blockers,
});

function settled(
  value: WorkerPipelineOwnerResult,
  values?: OwnerValues,
  requestId?: string,
): PipelineOwnerSettlement {
  return values && requestId
    ? { result: { status: 'owner', value }, values: { ...values, requestId } }
    : { result: { status: 'owner', value } };
}

function refused(message: string): PipelineOwnerSettlement {
  return {
    result: { status: 'failure', failureReason: null, message, outputs: {} },
  };
}

/**
 * A refused gateway open: a connected app routes the step, otherwise the run
 * checkpoints on the gateway, or on policy when the governed check refused.
 */
function gatewayDeclined(
  reason: DaemonGatewayRouteRefusal | 'unavailable',
): PipelineOwnerSettlement {
  return {
    ...refused('The AI gateway for this workflow step is unavailable.'),
    checkpoint: reason === 'policy' ? 'policy' : 'gateway',
  };
}

/** The daemon's gateway index from one read of its account and device state. */
interface IndexSnapshot {
  readonly index: DaemonModelGatewayIndex;
  /** The signed-in account's id; null while signed out or without one. */
  readonly accountId: string | null;
  /** `expectedAccountIdentity`'s counterpart; null while signed out. */
  readonly routeIdentity: string | null;
}

async function readIndexSnapshot(
  ports: GatewayPipelineOwnerPorts,
): Promise<IndexSnapshot | undefined> {
  // No Cloud account composed reads as signed out: device routes only.
  const cloud = ports.cloudAccount ? await ports.cloudAccount.read() : null;
  if (cloud?.kind === 'unavailable') return undefined;
  // The index reads the record as the route authority does, an expired
  // session included, so a Personal organization still retires the device
  // gateway; only an account route needs the session live.
  const record =
    cloud?.kind === 'ok' && hasCloudAccountCredential(cloud.record)
      ? cloud.record
      : null;
  const signedIn =
    record !== null && cloud?.kind === 'ok' && !cloud.sessionExpired;
  const account = record === null ? null : daemonModelGatewayAccount(record);
  let local: ReturnType<typeof daemonLocalModelGatewayProjection> = null;
  if (normalizeUuid(account?.personalOrganizationId) === null) {
    // A missing record reads `ok` with no gateway; any failure is unknown
    // custody, never "no device gateway", or a native step could bypass it.
    const device = await ports.custody.readDevice();
    if (device.kind !== 'ok') return undefined;
    local = daemonLocalModelGatewayProjection(
      device.gateway,
      device.gatewayKind,
    );
  }
  let optOuts: DaemonModelGatewayDeviceOptOuts | undefined;
  try {
    optOuts = await ports.deviceUse?.read();
  } catch {
    // The route authority refuses an unknown opt-out itself.
    optOuts = undefined;
  }
  const access = cloud?.kind === 'ok' ? projectCloudAccountAccess(cloud) : null;
  return {
    index: resolveDaemonModelGatewayIndex(account, local, optOuts),
    accountId: account?.accountId ?? null,
    routeIdentity:
      access?.kind === 'ok' && signedIn ? access.routeIdentity : null,
  };
}

async function egressBlocked(
  ports: GatewayPipelineOwnerPorts,
  baseUrl: string,
): Promise<boolean> {
  try {
    return await ports.blockedByEgress(baseUrl);
  } catch {
    return true;
  }
}

async function readRoute(
  ports: GatewayPipelineOwnerPorts,
  query: Parameters<DaemonGatewayRouteAuthority['read']>[0],
): Promise<DaemonGatewayRouteRead> {
  try {
    return await ports.routes.read(query);
  } catch {
    return { kind: 'refused', reason: 'gateway-unavailable' };
  }
}

/** Custody's current key version for the route, released at once. */
async function leaseVersion(
  ports: GatewayPipelineOwnerPorts,
  gateway: DaemonGatewayRouteGateway,
  baseUrl: string,
): Promise<string | undefined> {
  try {
    const leased = await ports.custody.lease({
      ...(gateway.kind === 'account'
        ? { expectedAccountId: gateway.accountId }
        : {}),
      organizationId: gateway.organizationId,
      ...(gateway.kind === 'account' && gateway.gatewayId !== undefined
        ? { gatewayId: gateway.gatewayId }
        : {}),
      baseUrl,
    });
    // Only proves a key exists: the value is dropped here, never kept.
    return leased.kind === 'available' ? leased.credentialVersion : undefined;
  } catch {
    return undefined;
  }
}

/** The child's configuration on its opened route; the gateway key stays here. */
function childValues(
  entry: AdmittedGatewayRoute,
  child: Parameters<typeof daemonGatewayClaudeChildValues>[0]['child'],
): OwnerValues {
  if (entry.route.harness === 'codex')
    return daemonGatewayCodexChildValues({ child, bound: entry.bound });
  // Admission refuses a Claude route without its side models.
  return daemonGatewayClaudeChildValues({
    child,
    bound: entry.bound,
    sideModels: entry.claudeSideModels ?? {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: entry.route.runtimeModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: entry.route.runtimeModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: entry.route.runtimeModel,
      ANTHROPIC_SMALL_FAST_MODEL: entry.route.runtimeModel,
    },
  });
}

/** Whether a launch's route names this gateway route: a selection or its model. */
function routeMatches(
  route: Route,
  harness: string,
  model: string | undefined,
): boolean {
  return (
    route.harness === harness &&
    model !== undefined &&
    (route.requestModel === model ||
      // The executor may still name a gateway model by its bare id.
      (route.effectiveRoute === 'gateway' && route.selection === model))
  );
}

/** Whether this launch's evidence asks for gateway survival at all. */
export function isGatewayPipelineEvidence(
  evidence: WorkerPipelineNativeRouteEvidence,
): boolean {
  return evidence.gateway === 'required';
}

/**
 * Admits one gateway route from daemon state, or names why it pauses.
 * `account` routes need the daemon's account to be the launch's.
 */
async function admitGatewayRoute(
  route: Route,
  input: {
    readonly owner: WorkOwner;
    readonly snapshot: IndexSnapshot;
    readonly evidence: WorkerPipelineNativeRouteEvidence;
    readonly modelCatalog: Readonly<Record<string, string | undefined>>;
    readonly policyScope: 'owner' | 'union';
    readonly ports: GatewayPipelineOwnerPorts;
  },
): Promise<AdmittedGatewayRoute | Blocker> {
  const { snapshot, ports } = input;
  const observed = route.gateway;
  const organizationId = normalizeUuid(observed?.organizationId);
  if (
    observed === undefined ||
    organizationId === null ||
    route.source !== 'ai-gateway'
  )
    return 'gateway';
  const launch = resolveGatewayPipelineModel(
    route.requestModel,
    input.modelCatalog,
  );
  if (
    !launch ||
    launch.requestModel !== route.requestModel ||
    launch.runtimeModel !== route.runtimeModel ||
    launch.organizationId !== organizationId
  )
    return 'gateway';
  // The daemon's own index must name the same model on the same gateway.
  const bound = resolveDaemonGatewayModel(snapshot.index, route.requestModel);
  if (
    bound === undefined ||
    bound.modelId !== route.requestModel ||
    bound.organizationId !== organizationId ||
    bound.model.gatewayId !== route.runtimeModel ||
    bound.model.harness !== route.harness ||
    bound.route.gatewayId !== observed.gatewayId
  )
    return 'gateway';
  let gateway: DaemonGatewayRouteGateway;
  if (observed.variant === 'account') {
    if (
      snapshot.accountId === null ||
      snapshot.routeIdentity === null ||
      snapshot.routeIdentity !== input.evidence.expectedAccountIdentity
    )
      return 'policy';
    gateway = {
      kind: 'account',
      accountId: snapshot.accountId,
      organizationId,
      ...(bound.route.gatewayId === undefined
        ? {}
        : { gatewayId: bound.route.gatewayId }),
    };
  } else {
    gateway = { kind: 'device', organizationId };
  }
  const baseUrl = bound.route.baseUrl;
  const read = await readRoute(ports, {
    owner: input.owner,
    gateway,
    baseUrl,
    policyScope: input.policyScope,
  });
  if (read.kind !== 'routed')
    return read.reason === 'policy' ? 'policy' : 'gateway';
  if (
    read.modelPolicy(bound.modelId, 'admission', bound.model.gatewayId) !==
    'allowed'
  )
    return 'policy';
  const slugs = new Map(
    listDaemonGatewayModels(snapshot.index).map((model) => [
      model.modelId,
      model.model.gatewayId,
    ]),
  );
  const models = daemonGatewayRouteModels({
    index: snapshot.index,
    bound,
    allowed: (governedModelId) => {
      const slug = slugs.get(governedModelId);
      return (
        slug !== undefined &&
        read.modelPolicy(governedModelId, 'admission', slug) === 'allowed'
      );
    },
  });
  if (route.harness === 'claude' && !models.claudeSideModels) return 'gateway';
  const credentialVersion = await leaseVersion(ports, gateway, baseUrl);
  if (credentialVersion === undefined || (await egressBlocked(ports, baseUrl)))
    return 'gateway';
  return {
    route,
    bound,
    gateway,
    baseUrl,
    requestModels: models.requestModels,
    ...(models.claudeSideModels
      ? { claudeSideModels: models.claudeSideModels }
      : {}),
    admittedCredentialVersion: credentialVersion,
  };
}

export async function prepareGatewayPipelineOwnerRun(
  identity: PipelineOwnerRunIdentity,
  evidence: WorkerPipelineNativeRouteEvidence,
  modelCatalog: Readonly<Record<string, string | undefined>>,
  ports: GatewayPipelineOwnerPorts,
  options: {
    readonly isConfigurationCurrent: (epoch: string) => boolean;
    readonly signal?: AbortSignal;
  },
): Promise<GatewayPipelineOwnerPreparation> {
  if (!samePipelineOwnerRunIdentity(identity, evidence.identity))
    return pauses('unknown');
  const parsedOwner = parseWorkspaceContext(identity.owner);
  if (!parsedOwner) return pauses('unknown');
  const owner: WorkOwner = parsedOwner;
  if (!ports.custody.served) return pauses('gateway');
  const blockers = new Set<Blocker>();
  if (evidence.gateway !== 'required') blockers.add('gateway');
  if (evidence.accountProxy !== 'absent') blockers.add('account-proxy');
  if (evidence.futureSelections !== 'closed') blockers.add('dynamic-selection');
  // A run that mixes AI Credits and a gateway pauses, as without the daemon.
  if (evidence.aiCredits !== 'absent') blockers.add('ai-credits');
  if (evidence.policy === 'unknown') blockers.add('policy');
  const gatewayRoutes = evidence.routes.filter(
    (route) => route.effectiveRoute === 'gateway',
  );
  if (gatewayRoutes.length === 0) blockers.add('gateway');
  for (const route of evidence.routes)
    if (route.effectiveRoute === 'native') {
      // Native steps beside a gateway only where no policy governs them.
      if (evidence.policy !== 'account-independent-personal')
        blockers.add('policy');
      if (route.authentication === 'unknown')
        blockers.add('native-auth-unknown');
    } else if (route.effectiveRoute !== 'gateway')
      blockers.add('unsupported-route');
  if (blockers.size > 0) return pauses(...blockers);

  let snapshot: IndexSnapshot | undefined;
  try {
    snapshot = await readIndexSnapshot(ports);
  } catch {
    snapshot = undefined;
  }
  if (!snapshot || options.signal?.aborted) return pauses('gateway');
  // A native step must not bypass a gateway the owner is held to.
  if (
    evidence.routes.some((route) => route.effectiveRoute === 'native') &&
    daemonGatewayRequirementForOwner(snapshot.index, owner).kind !==
      'unrestricted'
  )
    return pauses('gateway');
  const policyScope = evidence.policyScope ?? ports.policyScope;
  const admittedRoutes: AdmittedGatewayRoute[] = [];
  for (const route of gatewayRoutes) {
    const admitted = await admitGatewayRoute(route, {
      owner,
      snapshot,
      evidence,
      modelCatalog,
      policyScope,
      ports,
    });
    if (options.signal?.aborted) return pauses('unknown');
    if (typeof admitted === 'string') blockers.add(admitted);
    else admittedRoutes.push(admitted);
  }
  if (blockers.size > 0) return pauses(...blockers);
  return {
    kind: 'gateway-model-answers',
    credentialVersions: [
      ...new Set(
        admittedRoutes.map((route) => route.admittedCredentialVersion),
      ),
    ],
    authority: gatewayAuthority(identity, evidence, owner, policyScope, {
      ports,
      admittedRoutes,
      isConfigurationCurrent: options.isConfigurationCurrent,
    }),
  };
}

function gatewayAuthority(
  identity: PipelineOwnerRunIdentity,
  evidence: WorkerPipelineNativeRouteEvidence,
  owner: WorkOwner,
  policyScope: 'owner' | 'union',
  input: {
    readonly ports: GatewayPipelineOwnerPorts;
    readonly admittedRoutes: readonly AdmittedGatewayRoute[];
    readonly isConfigurationCurrent: (epoch: string) => boolean;
  },
): Extract<
  GatewayPipelineOwnerPreparation,
  { kind: 'gateway-model-answers' }
>['authority'] {
  const { ports } = input;
  const admitted = Object.freeze({ ...identity });
  const routes: readonly Route[] = Object.freeze(
    evidence.routes.map((route) => Object.freeze({ ...route })),
  );
  const routeKey = (route: Pick<Route, 'harness' | 'requestModel'>): string =>
    `${route.harness}\0${route.requestModel}`;
  const gatewayRoutes = new Map(
    input.admittedRoutes.map((entry) => [routeKey(entry.route), entry]),
  );
  const sessionPrefix = `pipeline:${admitted.executionId}:`;
  /** routeSessionId → broker route id. */
  const sessions = new Map<string, string>();
  let closed = false;
  let retired = false;
  let checkpoint:
    | Parameters<NonNullable<PipelineOwnerRunAuthority['bindCheckpoint']>>[0]
    | undefined;
  let checkpointing: Promise<void> | undefined;

  const routeFor = (
    harness: string,
    model: string | undefined,
  ):
    | {
        readonly route: Route;
        readonly entry: AdmittedGatewayRoute | undefined;
      }
    | undefined => {
    const route = routes.find((candidate) =>
      routeMatches(candidate, harness, model),
    );
    if (!route) return undefined;
    return { route, entry: gatewayRoutes.get(routeKey(route)) };
  };

  function releaseSession(routeSessionId: string): void {
    const routeId = sessions.get(routeSessionId);
    sessions.delete(routeSessionId);
    if (routeId !== undefined)
      ports.broker.release({
        holderId: admitted.executionId,
        owner: admitted.owner,
        routeId,
      });
  }

  const claims = (request: WorkerPipelineHostRequest): boolean => {
    if (
      request.executionId !== admitted.executionId ||
      request.owner !== admitted.owner ||
      request.childExecutionId !== null
    )
      return false;
    const action = request.request;
    switch (action.action) {
      case 'owner.model.invocation':
      case 'owner.model.routing': {
        const harness =
          action.action === 'owner.model.invocation'
            ? action.harness
            : action.provider;
        // Native steps keep the app's launch configuration while it is here.
        return (
          routeFor(harness, action.model)?.route.effectiveRoute !== 'native'
        );
      }
      case 'owner.model.release':
        return sessions.has(action.routeSessionId);
      default:
        return false;
    }
  };

  /** A native step beside a gateway: only while no gateway holds the owner. */
  async function nativeAllowed(): Promise<boolean> {
    const snapshot = await readIndexSnapshot(ports).catch(() => undefined);
    return (
      snapshot !== undefined &&
      daemonGatewayRequirementForOwner(snapshot.index, owner).kind ===
        'unrestricted'
    );
  }

  async function openRoute(
    entry: AdmittedGatewayRoute,
    routeSessionId: string,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'opened'; readonly values: OwnerValues }
    | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal }
    | null
  > {
    // The key version custody holds now: rotation continues across steps.
    const credentialVersion = await leaseVersion(
      ports,
      entry.gateway,
      entry.baseUrl,
    );
    if (retired || closed || signal.aborted) return null;
    if (credentialVersion === undefined)
      return { kind: 'refused', reason: 'gateway-unavailable' };
    const binding: DaemonGatewayRouteBinding = {
      holderId: admitted.executionId,
      owner: admitted.owner,
      harness: entry.route.harness,
      gateway: entry.gateway,
      baseUrl: entry.baseUrl,
      credentialVersion,
      governedModelId: entry.bound.modelId,
      requestModels: entry.requestModels,
      policyScope,
      promptCachePassthrough: entry.bound.promptCachePassthrough,
      ...(entry.bound.route.gatewayKind
        ? { gatewayKind: entry.bound.route.gatewayKind }
        : {}),
      checkpointBeforeRevoke: (blocker): Promise<void> =>
        (checkpointing ??=
          checkpoint?.({
            code: blocker === 'policy' ? 'policy' : 'gateway',
            explanation:
              'The AI gateway, its key or its policy is no longer available for this step.',
          }) ?? Promise.resolve()),
    };
    const opened = await ports.broker.openGatewayRoute(binding);
    if (opened.kind !== 'opened') return opened;
    if (closed || retired || signal.aborted) {
      ports.broker.release({
        holderId: admitted.executionId,
        owner: admitted.owner,
        routeId: opened.routeId,
      });
      return null;
    }
    const previous = sessions.get(routeSessionId);
    if (previous !== undefined)
      ports.broker.release({
        holderId: admitted.executionId,
        owner: admitted.owner,
        routeId: previous,
      });
    sessions.set(routeSessionId, opened.routeId);
    return { kind: 'opened', values: childValues(entry, opened.child) };
  }

  /** The governed check of one of this run's gateway models, read now. */
  async function gatewayModelBlocked(
    entry: AdmittedGatewayRoute,
  ): Promise<boolean | undefined> {
    const read = await readRoute(ports, {
      owner,
      gateway: entry.gateway,
      baseUrl: entry.baseUrl,
      policyScope,
    });
    if (read.kind !== 'routed') return undefined;
    return (
      read.modelPolicy(
        entry.bound.modelId,
        'presentation',
        entry.bound.model.gatewayId,
      ) !== 'allowed'
    );
  }

  /**
   * Whether an organization's model policy is active for this run, read now,
   * as the managed owner answers it: a required policy stays active, and
   * otherwise the account's own answer, which needs a live session and, on
   * an account route, the admitted account. A device-only run the route
   * authority judges by no policy (signed out, or a guest without one) has
   * none active.
   */
  async function policyActive(): Promise<boolean | undefined> {
    const cloud = ports.cloudAccount
      ? await ports.cloudAccount.read().catch(() => undefined)
      : null;
    if (cloud === undefined || cloud?.kind === 'unavailable') return undefined;
    const record =
      cloud?.kind === 'ok' && hasCloudAccountCredential(cloud.record)
        ? cloud.record
        : null;
    const accountRoutes = input.admittedRoutes.some(
      (entry) => entry.gateway.kind === 'account',
    );
    if (!accountRoutes && (record === null || !governsDeviceRoute(record)))
      return evidence.policy === 'required';
    if (cloud?.kind !== 'ok' || record === null) return undefined;
    const access = projectCloudAccountAccess(cloud);
    if (
      access.kind !== 'ok' ||
      access.sessionExpired ||
      (accountRoutes &&
        access.routeIdentity !== evidence.expectedAccountIdentity)
    )
      return undefined;
    const active = access.modelPolicyActive(owner, policyScope);
    if (active === null) return undefined;
    return evidence.policy === 'required' || active;
  }

  const answer = async (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement | undefined> => {
    const action = request.request;
    if (
      closed ||
      signal.aborted ||
      request.executionId !== admitted.executionId ||
      request.owner !== admitted.owner ||
      request.childExecutionId !== null
    )
      return undefined;
    if (retired && action.action !== 'owner.model.release') return undefined;
    switch (action.action) {
      case 'owner.model.invocation':
      case 'owner.model.routing': {
        if (!input.isConfigurationCurrent(evidence.configurationEpoch))
          return undefined;
        if (action.requiredAccountProxyConnectionId !== undefined)
          return refused('This model selection still needs the app.');
        const harness =
          action.action === 'owner.model.invocation'
            ? action.harness
            : action.provider;
        const found = routeFor(harness, action.model);
        if (!found) return undefined;
        const routeSessionId = action.routeSessionId;
        if (
          routeSessionId !== undefined &&
          !routeSessionId.startsWith(sessionPrefix)
        )
          return refused('This model selection still needs the app.');
        const { route, entry } = found;
        if (route.effectiveRoute === 'native') {
          if (!(await nativeAllowed())) return gatewayDeclined('unavailable');
          if (action.action === 'owner.model.routing')
            return settled({ kind: 'model.routing', override: null });
          return settled({
            kind: 'model.invocation',
            source: route.source,
            harness,
            runtimeModel: route.runtimeModel,
            aiCreditsRouted: false,
            modelGatewayRouted: false,
            accountProxyRouted: false,
          });
        }
        if (!entry) return undefined;
        if (routeSessionId === undefined || sessions.size >= 1024)
          return undefined;
        const opened = await openRoute(entry, routeSessionId, signal);
        if (opened === null) return undefined;
        if (opened.kind === 'refused') return gatewayDeclined(opened.reason);
        if (signal.aborted) {
          releaseSession(routeSessionId);
          return undefined;
        }
        if (action.action === 'owner.model.routing')
          return settled(
            {
              kind: 'model.routing',
              override: {
                provider: route.harness,
                model: route.runtimeModel,
                modelGatewayRouted: true,
                accountProxyRouted: false,
              },
            },
            opened.values,
            request.requestId,
          );
        // The executor applies route values only for a brokered answer, so
        // a gateway route is AI Credits routed too (correction 1).
        return settled(
          {
            kind: 'model.invocation',
            source: route.source,
            harness,
            runtimeModel: route.runtimeModel,
            aiCreditsRouted: true,
            modelGatewayRouted: true,
            accountProxyRouted: false,
          },
          opened.values,
          request.requestId,
        );
      }
      case 'owner.model.release': {
        if (!action.routeSessionId.startsWith(sessionPrefix))
          return refused('This model selection still needs the app.');
        releaseSession(action.routeSessionId);
        return settled({ kind: 'model.release' });
      }
      case 'owner.model.policy': {
        if (action.check === 'active') {
          const active = await policyActive();
          return active === undefined
            ? undefined
            : settled({ kind: 'model.policy', answer: active });
        }
        const modelId = action.modelId;
        const found =
          modelId === undefined
            ? undefined
            : routes.find((route) =>
                routeMatches(route, route.harness, modelId),
              );
        if (!found) return undefined;
        if (found.effectiveRoute === 'native')
          // Admitted only where no policy governs it.
          return settled({ kind: 'model.policy', answer: false });
        const entry = gatewayRoutes.get(routeKey(found));
        if (!entry) return undefined;
        const blocked = await gatewayModelBlocked(entry);
        if (blocked === undefined) return undefined;
        return {
          ...settled({ kind: 'model.policy', answer: blocked }),
          ...(blocked && { checkpoint: 'policy' as const }),
        };
      }
      case 'owner.model.policyRefusal':
        return settled({ kind: 'model.policyRefusal' });
      default:
        return undefined;
    }
  };

  return {
    answer,
    bindCheckpoint: (handler): void => {
      checkpoint = handler;
    },
    answersFirst: (request): boolean =>
      !closed &&
      (!retired || request.request.action === 'owner.model.release') &&
      claims(request),
    retire: (): void => {
      retired = true;
    },
    discardAnswer: (request): void => {
      const action = request.request;
      if (
        (action.action === 'owner.model.invocation' ||
          action.action === 'owner.model.routing') &&
        action.routeSessionId !== undefined
      )
        releaseSession(action.routeSessionId);
    },
    dispose: (): void => {
      closed = true;
      sessions.clear();
      // Settlement, cancellation or revocation: this run's routes only.
      ports.broker.releaseHolder(admitted.executionId);
    },
  };
}
