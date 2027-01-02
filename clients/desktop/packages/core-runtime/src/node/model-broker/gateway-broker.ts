import { randomBytes } from 'node:crypto';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  gatewayInferenceAdapter,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { CloudAccountAuthority } from '../cloud-account/authority';
import type { ModelGatewayCustody } from '../vault/model-gateway-custody';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CODEX_BROKER_ALLOWED_PATHS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from './broker-routes';
import type { DaemonModelRouteBlocker } from './daemon-broker';
import type {
  CodexGatewayProxyService,
  CodexGatewayRouteLease,
  GatewayDaemonRoutePolicy,
} from './gateway-proxy';
import {
  createModelGatewayAuthorizationPort,
  type ModelGatewayAuthorizationLease,
  type ModelGatewayRouteAuthorization,
  type ModelGatewayRouteFence,
  type ModelGatewayRouteLeaseResult,
} from './model-gateway-authorization';

export type DaemonGatewayRouteGateway =
  | {
      readonly kind: 'account';
      readonly accountId: string;
      readonly organizationId: string;
      readonly gatewayId?: string;
    }
  | { readonly kind: 'device'; readonly organizationId: string };

export interface DaemonGatewayRouteBinding {
  readonly holderId: string;
  readonly owner: string;
  readonly harness: 'claude' | 'codex';
  readonly gateway: DaemonGatewayRouteGateway;
  readonly baseUrl: string;
  readonly credentialVersion: string;
  readonly governedModelId: string;
  readonly requestModels: Readonly<Record<string, string>>;
  readonly policyScope: 'owner' | 'union';
  readonly promptCachePassthrough: boolean;
  readonly gatewayKind?: AiGatewayKind;
  readonly checkpointBeforeRevoke?: (
    blocker: DaemonModelRouteBlocker,
  ) => Promise<void>;
}

export type DaemonGatewayRouteUnavailable =
  | 'gateway-unavailable'
  | 'account-changed'
  | 'opted-out'
  | 'opt-outs-unknown'
  | 'policy'
  | 'endpoint-changed';

export type DaemonGatewayRouteRefusal =
  | DaemonGatewayRouteUnavailable
  | 'closed'
  | 'identity-changed'
  | 'egress-blocked';

export interface DaemonGatewayRouteQuery {
  readonly owner: WorkOwner;
  readonly gateway: DaemonGatewayRouteGateway;
  readonly baseUrl: string;
  readonly policyScope: 'owner' | 'union';
}

export type DaemonGatewayRouteRead =
  | {
      readonly kind: 'routed';
      modelPolicy(
        governedModelId: string,
        mode: 'admission' | 'presentation',
        upstreamModel: string,
      ): 'allowed' | 'blocked';
    }
  | {
      readonly kind: 'refused';
      readonly reason: DaemonGatewayRouteUnavailable;
    };

export interface DaemonGatewayRouteAuthority {
  read(query: DaemonGatewayRouteQuery): Promise<DaemonGatewayRouteRead>;
}

export type DaemonGatewayRouteOpen =
  | {
      readonly kind: 'opened';
      readonly routeId: string;
      readonly child: {
        readonly baseUrl: string;
        readonly authToken: string;
        readonly routeSecret: string;
      };
    }
  | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal };

export interface DaemonGatewayModelBroker {
  openGatewayRoute(
    binding: DaemonGatewayRouteBinding,
  ): Promise<DaemonGatewayRouteOpen>;
  release(input: {
    readonly holderId: string;
    readonly owner: string;
    readonly routeId: string;
  }): boolean;
  releaseHolder(holderId: string): number;
  routeCount(holderId?: string): number;
  shutdown(): Promise<void>;
}

interface Route {
  readonly binding: DaemonGatewayRouteBinding;
  readonly owner: string;
  readonly upstream: AbortController;
  readonly ended: Promise<void>;
  state: 'opening' | 'open' | 'revoking' | 'ended';
  delivered?: true;
  authorization?: ModelGatewayRouteAuthorization;
  proxyRouteId?: string;
  endReason?: DaemonGatewayRouteRefusal;
}

interface BoundRequestModel {
  readonly upstreamModel: string;
  readonly governedModelId: string;
}

interface RouteCheckRequest {
  readonly mode: 'admission' | 'presentation';
  readonly models: readonly BoundRequestModel[];
  readonly lease?: boolean;
  readonly egress?: boolean;
}

type RouteCheck =
  | {
      readonly kind: 'approved';
      readonly lease: ModelGatewayAuthorizationLease | null;
    }
  | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal }
  | { readonly kind: 'model-refused' }
  | { readonly kind: 'unsettled' };

type RouteLease =
  | { readonly kind: 'leased'; readonly lease: ModelGatewayAuthorizationLease }
  | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal };

const UNAVAILABLE = 'gateway-unavailable';
const CHECK_ATTEMPTS = 2;

const refusedOpen = (
  reason: DaemonGatewayRouteRefusal,
): DaemonGatewayRouteOpen => ({ kind: 'refused', reason });

const endedOpen = (route: Route): DaemonGatewayRouteOpen =>
  refusedOpen(route.endReason ?? 'closed');

const ENDED = Symbol('ended');

function untilEnded<T>(
  route: Route,
  work: Promise<T>,
  late?: (value: T) => void,
): Promise<T | typeof ENDED> {
  const { signal } = route.upstream;
  return new Promise((resolve) => {
    let answered = false;
    const onEnd = (): void => {
      answered = true;
      resolve(ENDED);
    };
    if (signal.aborted) onEnd();
    else signal.addEventListener('abort', onEnd, { once: true });
    void work.then(
      (value) => {
        signal.removeEventListener('abort', onEnd);
        if (answered) late?.(value);
        else {
          answered = true;
          resolve(value);
        }
      },
      () => {
        signal.removeEventListener('abort', onEnd);
        if (answered) return;
        answered = true;
        resolve(work);
      },
    );
  });
}

const admittedRequestModels = (
  binding: DaemonGatewayRouteBinding,
): BoundRequestModel[] =>
  Object.entries(binding.requestModels)
    .filter(([, governed]) => governed === binding.governedModelId)
    .map(([upstreamModel, governedModelId]) => ({
      upstreamModel,
      governedModelId,
    }));

const blockerFor = (
  reason: DaemonGatewayRouteRefusal,
): DaemonModelRouteBlocker => (reason === 'policy' ? 'policy' : 'gateway');

const leaseRefusal = (
  kind: Exclude<ModelGatewayRouteLeaseResult['kind'], 'available'>,
): DaemonGatewayRouteRefusal =>
  kind === 'closed'
    ? 'closed'
    : kind === 'accountChanged'
      ? 'account-changed'
      : UNAVAILABLE;

export function createDaemonGatewayModelBroker(options: {
  readonly proxy: CodexGatewayProxyService;
  readonly custody: Pick<
    ModelGatewayCustody,
    'authorize' | 'lease' | 'reject' | 'onChange'
  >;
  readonly cloudAccount?: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  >;
  readonly onDeviceUseChange?: (listener: () => void) => () => void;
  readonly routes: DaemonGatewayRouteAuthority;
  readonly blockedByEgress: (baseUrl: string) => boolean | Promise<boolean>;
  readonly bobUserAgent: string;
  readonly requestOrigin?: string;
}): DaemonGatewayModelBroker {
  const routes = new Set<Route>();
  const port = createModelGatewayAuthorizationPort({
    custody: options.custody,
    ...(options.cloudAccount ? { cloudAccount: options.cloudAccount } : {}),
    ...(options.onDeviceUseChange
      ? { onDeviceUseChange: options.onDeviceUseChange }
      : {}),
  });
  let closed = false;

  function end(
    route: Route,
    reason: DaemonGatewayRouteRefusal = 'closed',
  ): boolean {
    if (route.state === 'ended') return false;
    route.state = 'ended';
    route.endReason = reason;
    routes.delete(route);
    route.upstream.abort();
    route.authorization?.dispose();
    if (route.proxyRouteId !== undefined) {
      options.proxy.unregisterRoute(route.proxyRouteId);
      delete route.proxyRouteId;
    }
    return true;
  }

  function revoke(
    route: Route,
    blocker: DaemonModelRouteBlocker = 'gateway',
  ): Promise<void> {
    if (route.state === 'revoking') return route.ended;
    const checkpoint = route.binding.checkpointBeforeRevoke;
    if (route.state !== 'open' || !route.delivered || !checkpoint) {
      end(route, UNAVAILABLE);
      return route.ended;
    }
    route.state = 'revoking';
    void Promise.resolve()
      .then(() => checkpoint(blocker))
      .catch(() => undefined)
      .then(() => {
        end(route, UNAVAILABLE);
      });
    return route.ended;
  }

  const unsubscribe = options.cloudAccount?.onCustodyInvalidated?.(() => {
    for (const route of [...routes])
      if (route.binding.gateway.kind === 'account') void revoke(route);
  });

  async function readRoute(
    query: DaemonGatewayRouteQuery,
  ): Promise<DaemonGatewayRouteRead> {
    try {
      return await options.routes.read(query);
    } catch {
      return { kind: 'refused', reason: UNAVAILABLE };
    }
  }

  async function egressBlocked(baseUrl: string): Promise<boolean> {
    try {
      return await options.blockedByEgress(baseUrl);
    } catch {
      return true;
    }
  }

  async function openRoute(
    route: Route,
    owner: WorkOwner,
    baseUrl: string,
  ): Promise<DaemonGatewayRouteOpen> {
    const { binding } = route;
    const admittedModels = admittedRequestModels(binding);
    const blocked = await untilEnded(route, egressBlocked(baseUrl));
    if (blocked === ENDED || route.state !== 'opening') return endedOpen(route);
    if (blocked) return refusedOpen('egress-blocked');

    const bound = await untilEnded(
      route,
      port.bind({
        variant: binding.gateway.kind,
        ...(binding.gateway.kind === 'account'
          ? {
              expectedAccountId: binding.gateway.accountId,
              ...(binding.gateway.gatewayId === undefined
                ? {}
                : { gatewayId: binding.gateway.gatewayId }),
            }
          : {}),
        organizationId: binding.gateway.organizationId,
        baseUrl,
      }),
      (late) => late.dispose(),
    );
    if (bound === ENDED) return endedOpen(route);
    const authorization = bound;
    if (route.state !== 'opening') {
      authorization.dispose();
      return endedOpen(route);
    }
    route.authorization = authorization;
    const query: DaemonGatewayRouteQuery = {
      owner,
      gateway:
        binding.gateway.kind === 'account' && authorization.gatewayId !== null
          ? { ...binding.gateway, gatewayId: authorization.gatewayId }
          : binding.gateway,
      baseUrl,
      policyScope: binding.policyScope,
    };

    let endpoint: string | undefined;
    const leaseAt = async (at: ModelGatewayRouteFence): Promise<RouteLease> => {
      const leased = await untilEnded(
        route,
        authorization.lease(at),
        (late) => {
          if (late.kind === 'available') late.lease.release();
        },
      );
      if (leased === ENDED) return { kind: 'refused', reason: 'closed' };
      if (leased.kind !== 'available')
        return { kind: 'refused', reason: leaseRefusal(leased.kind) };
      if (endpoint !== undefined && leased.lease.endpoint !== endpoint) {
        leased.lease.release();
        return { kind: 'refused', reason: 'endpoint-changed' };
      }
      return { kind: 'leased', lease: leased.lease };
    };
    const checkAt = async (
      at: ModelGatewayRouteFence,
      request: RouteCheckRequest,
    ): Promise<RouteCheck> => {
      const read = await untilEnded(route, readRoute(query));
      if (read === ENDED) return { kind: 'refused', reason: 'closed' };
      if (read.kind === 'refused')
        return { kind: 'refused', reason: read.reason };
      const blockedModel = request.models.find(
        (model) =>
          read.modelPolicy(
            model.governedModelId,
            request.mode,
            model.upstreamModel,
          ) !== 'allowed',
      );
      if (blockedModel !== undefined)
        return blockedModel.governedModelId === binding.governedModelId
          ? { kind: 'refused', reason: 'policy' }
          : { kind: 'model-refused' };
      if (!request.lease) return { kind: 'approved', lease: null };
      const leased = await leaseAt(at);
      if (leased.kind === 'refused') return leased;
      const blocked = request.egress
        ? await untilEnded(route, egressBlocked(baseUrl))
        : false;
      if (blocked === false) return { kind: 'approved', lease: leased.lease };
      leased.lease.release();
      return {
        kind: 'refused',
        reason: blocked === ENDED ? 'closed' : 'egress-blocked',
      };
    };
    const settleAt = async <A, T>(
      read: (at: ModelGatewayRouteFence) => Promise<A>,
      discard: (answer: A) => void,
      settle: (answer: A | null) => T | Promise<T>,
    ): Promise<T> => {
      for (let attempt = 0; attempt < CHECK_ATTEMPTS; attempt++) {
        if (route.state === 'ended') break;
        const at = authorization.fence();
        const answer = await read(at);
        if (authorization.current(at)) return settle(answer);
        discard(answer);
      }
      return settle(null);
    };
    const check = <T>(
      request: RouteCheckRequest,
      settle: (answer: RouteCheck) => T | Promise<T>,
    ): Promise<T> =>
      settleAt(
        (at) => checkAt(at, request),
        (answer) => {
          if (answer.kind === 'approved') answer.lease?.release();
        },
        (answer) => settle(answer ?? { kind: 'unsettled' }),
      );
    const admit = (
      egress: boolean,
      opens: boolean,
    ): Promise<DaemonGatewayRouteOpen | { readonly endpoint: string }> =>
      check(
        {
          mode: 'admission',
          models: admittedModels,
          lease: true,
          egress,
        },
        (answer): DaemonGatewayRouteOpen | { readonly endpoint: string } => {
          const lease = answer.kind === 'approved' ? answer.lease : null;
          lease?.release();
          if (route.state !== 'opening') return endedOpen(route);
          if (!lease || lease.credentialVersion !== binding.credentialVersion) {
            end(
              route,
              answer.kind === 'refused'
                ? answer.reason
                : lease
                  ? 'identity-changed'
                  : UNAVAILABLE,
            );
            return endedOpen(route);
          }
          endpoint ??= lease.endpoint;
          if (opens) route.state = 'open';
          return { endpoint };
        },
      );

    const admitted = await admit(false, false);
    if ('kind' in admitted) return admitted;
    if (route.state !== 'opening') return endedOpen(route);

    const claude = binding.harness === 'claude';
    const bob =
      gatewayInferenceAdapter(admitted.endpoint, binding.gatewayKind) ===
      'ibm-bob';
    const routeSecret = randomBytes(32).toString('hex');
    const requestModels = new Map(Object.entries(binding.requestModels));
    const withdrawn = (): Promise<void> =>
      route.state === 'revoking' ? route.ended : Promise.resolve();

    const daemon: GatewayDaemonRoutePolicy = {
      clientSecret: routeSecret,
      preflight: async (): Promise<boolean> => {
        if (route.state !== 'open') {
          await withdrawn();
          return false;
        }
        const blocked = await untilEnded(route, egressBlocked(baseUrl));
        if (blocked === ENDED) return false;
        if (blocked) {
          await (route.state === 'open' ? revoke(route) : withdrawn());
          return false;
        }
        return check(
          { mode: 'presentation', models: admittedModels },
          async (answer): Promise<boolean> => {
            if (route.state !== 'open') {
              await withdrawn();
              return false;
            }
            if (answer.kind !== 'refused') return true;
            await revoke(route, blockerFor(answer.reason));
            return false;
          },
        );
      },
      admitModel: async (model): Promise<boolean> => {
        const governed = requestModels.get(model);
        if (governed === undefined) return false;
        if (governed === binding.governedModelId) return true;
        return check(
          {
            mode: 'presentation',
            models: [{ upstreamModel: model, governedModelId: governed }],
          },
          (answer) => answer.kind !== 'model-refused',
        );
      },
      prepare: async (model) => {
        if (route.state !== 'open') {
          await withdrawn();
          return null;
        }
        const governed = requestModels.get(model);
        if (governed === undefined) return 'model-refused';
        return check(
          {
            mode: 'presentation',
            models:
              governed === binding.governedModelId
                ? admittedModels
                : [
                    ...admittedModels,
                    { upstreamModel: model, governedModelId: governed },
                  ],
            lease: true,
            egress: true,
          },
          async (answer) => {
            if (route.state !== 'open') {
              if (answer.kind === 'approved') answer.lease?.release();
              await withdrawn();
              return null;
            }
            if (answer.kind === 'approved' && answer.lease) return answer.lease;
            if (answer.kind === 'model-refused') return 'model-refused';
            await revoke(
              route,
              answer.kind === 'refused' ? blockerFor(answer.reason) : 'gateway',
            );
            return null;
          },
        );
      },
      current: (): boolean => route.state === 'open',
      settled: (): Promise<void> =>
        route.state === 'open' ? revoke(route) : withdrawn(),
      onPolicyRefusal: (): Promise<void> => Promise.resolve(),
      withdrawalCutsRefusals: true,
      onCredentialRejected: async (_status, credentialVersion) => {
        if (
          (route.state !== 'open' && route.state !== 'revoking') ||
          credentialVersion === undefined
        )
          return;
        const marked = await untilEnded(
          route,
          authorization.reject(credentialVersion).catch(() => undefined),
        );
        if (marked === ENDED) return;
        const releaseLeased = (read: RouteLease): void => {
          if (read.kind === 'leased') read.lease.release();
        };
        await settleAt(leaseAt, releaseLeased, (read) => {
          if (read) releaseLeased(read);
          return read?.kind === 'leased' &&
            read.lease.credentialVersion !== credentialVersion
            ? undefined
            : revoke(route, 'gateway');
        });
      },
    };

    let registered: CodexGatewayRouteLease | typeof ENDED;
    try {
      registered = await untilEnded(
        route,
        options.proxy.registerRoute({
          daemon,
          sessionId: `daemon-gateway:${binding.holderId}`,
          upstreamUrl: claude
            ? (options.requestOrigin ?? admitted.endpoint)
            : `${options.requestOrigin ?? admitted.endpoint}/v1`,
          allowedPaths: claude
            ? CLAUDE_BROKER_ALLOWED_PATHS
            : CODEX_BROKER_ALLOWED_PATHS,
          ...(claude
            ? {
                allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
                forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
              }
            : {}),
          stripCacheControl: !binding.promptCachePassthrough,
          scrubPresentedKey: true,
          forwardCanopyHeaders: !bob,
          extraHeaders: {},
          ...(bob
            ? {
                inferenceAdapter: {
                  kind: 'ibm-bob',
                  userAgent: options.bobUserAgent,
                },
              }
            : {}),
          upstreamSignal: () => route.upstream.signal,
        }),
        (late) => options.proxy.unregisterRoute(late.routeId),
      );
    } catch {
      if (route.state === 'opening') end(route, UNAVAILABLE);
      return endedOpen(route);
    }
    if (registered === ENDED) return endedOpen(route);
    const lease = registered;
    if (route.state !== 'opening') {
      options.proxy.unregisterRoute(lease.routeId);
      return endedOpen(route);
    }
    route.proxyRouteId = lease.routeId;
    const late = await admit(true, true);
    if ('kind' in late) return late;
    return {
      kind: 'opened',
      routeId: lease.routeId,
      child: {
        baseUrl: lease.baseUrl,
        authToken: LOOPBACK_BROKER_AUTH_TOKEN,
        routeSecret,
      },
    };
  }

  return {
    openGatewayRoute: async (binding): Promise<DaemonGatewayRouteOpen> => {
      if (closed) return refusedOpen('closed');
      const owner = parseWorkspaceContext(binding.owner);
      const normalized = normalizeModelGatewayBaseUrl(binding.baseUrl);
      if (
        !owner ||
        normalized === null ||
        admittedRequestModels(binding).length === 0 ||
        (owner.kind === 'organization' &&
          normalizeUuid(owner.organizationId) !==
            normalizeUuid(binding.gateway.organizationId))
      )
        return refusedOpen(UNAVAILABLE);
      const upstream = new AbortController();
      const route: Route = {
        binding,
        owner: serializeWorkspaceContext(owner),
        upstream,
        ended: new Promise((resolve) => {
          upstream.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        }),
        state: 'opening',
      };
      routes.add(route);
      try {
        const opened = await openRoute(route, owner, normalized);
        if (opened.kind !== 'opened') return opened;
        if (route.state !== 'open') return endedOpen(route);
        route.delivered = true;
        return opened;
      } finally {
        if (route.state === 'opening') end(route);
      }
    },
    release: ({ holderId, owner, routeId }): boolean => {
      const parsed = parseWorkspaceContext(owner);
      if (!parsed) return false;
      const ownerKey = serializeWorkspaceContext(parsed);
      for (const route of routes)
        if (route.proxyRouteId === routeId && route.state !== 'opening')
          return (
            route.binding.holderId === holderId &&
            route.owner === ownerKey &&
            end(route)
          );
      return false;
    },
    releaseHolder: (holderId): number => {
      let released = 0;
      for (const route of [...routes])
        if (route.binding.holderId === holderId && end(route)) released += 1;
      return released;
    },
    routeCount: (holderId): number =>
      [...routes].filter(
        (route) =>
          (route.state === 'open' || route.state === 'revoking') &&
          (holderId === undefined || route.binding.holderId === holderId),
      ).length,
    shutdown: async (): Promise<void> => {
      closed = true;
      unsubscribe?.();
      port.dispose();
      for (const route of [...routes]) end(route);
      await options.proxy.shutdown({ closeActiveConnections: true });
    },
  };
}
