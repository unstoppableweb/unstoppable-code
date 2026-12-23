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

/**
 * CAN-10600 (G-4a): daemon routes to an organization's, the account's
 * Personal, or this computer's model gateway, beside the Cloud broker and on
 * a proxy of its own. Each upstream attempt leases the gateway's key from the
 * daemon's custody and re-checks the route; a mid-route key rotation of the
 * same gateway is followed, as main follows it. A route opens only at the
 * key generation its launch admitted, and never falls back to AI Credits or a
 * native provider: an unavailable gateway refuses.
 *
 * Whether the gateway still routes the owner's work (the daemon's gateway
 * index, the owner's gateway requirement, this computer's opt-outs) and the
 * governed check of each `<id>@<orgId>` model come from the injected
 * {@link DaemonGatewayRouteAuthority}.
 */

export type DaemonGatewayRouteGateway =
  | {
      readonly kind: 'account';
      /** The signed-in account the route's key belongs to. */
      readonly accountId: string;
      readonly organizationId: string;
      readonly gatewayId?: string;
    }
  /** This computer's gateway, used while the account names no Personal organization. */
  | { readonly kind: 'device'; readonly organizationId: string };

export interface DaemonGatewayRouteBinding {
  /**
   * What the route serves (a pipeline execution, a chat turn); released with
   * it. Never a capability.
   */
  readonly holderId: string;
  /** `personal` or `org:<uuid>`, as the holder's authority recorded it. */
  readonly owner: string;
  readonly harness: 'claude' | 'codex';
  readonly gateway: DaemonGatewayRouteGateway;
  /**
   * The routed https endpoint the key was admitted for, as its record stores
   * it. A device gateway's is matched as stored, never normalized again.
   */
  readonly baseUrl: string;
  /** The key generation (its `updatedAt`) admitted at launch. */
  readonly credentialVersion: string;
  /** The admitted model as `<id>@<orgId>`. */
  readonly governedModelId: string;
  /** Body `model` → `<id>@<orgId>`: the admitted model and its siblings. */
  readonly requestModels: Readonly<Record<string, string>>;
  readonly policyScope: 'owner' | 'union';
  readonly promptCachePassthrough: boolean;
  readonly gatewayKind?: AiGatewayKind;
  /** Checkpoint a running step before revocation can surface as a provider error. */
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
  /** The broker shut down, or the holder was released while the route opened. */
  | 'closed'
  | 'identity-changed'
  | 'egress-blocked';

export interface DaemonGatewayRouteQuery {
  readonly owner: WorkOwner;
  readonly gateway: DaemonGatewayRouteGateway;
  readonly baseUrl: string;
  readonly policyScope: 'owner' | 'union';
}

/** One current snapshot of whether a gateway route may carry the owner's work. */
export type DaemonGatewayRouteRead =
  | {
      readonly kind: 'routed';
      /**
       * The governed check of one `<id>@<orgId>` model, from the same
       * snapshot. `upstreamModel` is the slug the route forwards for it, bound
       * at launch: blocked unless the gateway still maps the id to that slug.
       */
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
      /** Child-only configuration; the route capability must never enter argv. */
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
  /** Releases one route, only if it belongs to this holder and owner. */
  release(input: {
    readonly holderId: string;
    readonly owner: string;
    readonly routeId: string;
  }): boolean;
  /** The holder settled or was cancelled: releases each of its routes. */
  releaseHolder(holderId: string): number;
  /** Route count per holder, for diagnostics and tests; no secrets. */
  routeCount(holderId?: string): number;
  shutdown(): Promise<void>;
}

/**
 * One route, from its open to its end. Only `end` withdraws it; an ended
 * route has left the broker's set and never reopens.
 */
interface Route {
  readonly binding: DaemonGatewayRouteBinding;
  /** The binding's owner, serialized. */
  readonly owner: string;
  readonly upstream: AbortController;
  /** Settles once `end` ran. */
  readonly ended: Promise<void>;
  state: 'opening' | 'open' | 'revoking' | 'ended';
  /** Its open answered `opened`: only then can a step run on it. */
  delivered?: true;
  authorization?: ModelGatewayRouteAuthorization;
  /** Set once the proxy registered the route; `end` unregisters and clears it. */
  proxyRouteId?: string;
  /** What an open that this ended answers. */
  endReason?: DaemonGatewayRouteRefusal;
}

/** A slug the route forwards upstream, and the `<id>@<orgId>` launch bound it to. */
interface BoundRequestModel {
  readonly upstreamModel: string;
  readonly governedModelId: string;
}

interface RouteCheckRequest {
  readonly mode: 'admission' | 'presentation';
  /** In order: the bound model's refusal is route-wide, a sibling's local. */
  readonly models: readonly BoundRequestModel[];
  /** Lease the route's key at the attempt's fence. */
  readonly lease?: boolean;
  /** Check egress after the lease, as the attempt's last await. */
  readonly egress?: boolean;
}

type RouteCheck =
  | {
      readonly kind: 'approved';
      /** Unapplied; null unless the request leased. */
      readonly lease: ModelGatewayAuthorizationLease | null;
    }
  | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal }
  /** The sibling is blocked: refused locally, the route kept. */
  | { readonly kind: 'model-refused' }
  /** Every attempt read across a change. */
  | { readonly kind: 'unsettled' };

/** The route's key at a fence; unapplied. */
type RouteLease =
  | { readonly kind: 'leased'; readonly lease: ModelGatewayAuthorizationLease }
  | { readonly kind: 'refused'; readonly reason: DaemonGatewayRouteRefusal };

const UNAVAILABLE = 'gateway-unavailable';
/** One fresh read follows a change during the first. */
const CHECK_ATTEMPTS = 2;

const refusedOpen = (
  reason: DaemonGatewayRouteRefusal,
): DaemonGatewayRouteOpen => ({ kind: 'refused', reason });

/** What an open answers once something else ended its route. */
const endedOpen = (route: Route): DaemonGatewayRouteOpen =>
  refusedOpen(route.endReason ?? 'closed');

const ENDED = Symbol('ended');

/**
 * `work`'s answer, or ENDED as soon as the route ends first: no wait outlasts
 * a release, a revocation or a shutdown. What `work` answers after that goes
 * to `late`, to undo.
 */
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
        // Resolved with `work` itself, so its rejection reaches the caller.
        resolve(work);
      },
    );
  });
}

/** Every slug the binding forwards for its admitted model. */
const admittedRequestModels = (
  binding: DaemonGatewayRouteBinding,
): BoundRequestModel[] =>
  Object.entries(binding.requestModels)
    .filter(([, governed]) => governed === binding.governedModelId)
    .map(([upstreamModel, governedModelId]) => ({
      upstreamModel,
      governedModelId,
    }));

/** A refusal that withdraws a running route pauses it on this blocker. */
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
  /** This broker's own proxy; its shutdown closes it. */
  readonly proxy: CodexGatewayProxyService;
  readonly custody: Pick<
    ModelGatewayCustody,
    'authorize' | 'lease' | 'reject' | 'onChange'
  >;
  readonly cloudAccount?: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  >;
  /** This computer's gateway opt-outs changed. */
  readonly onDeviceUseChange?: (listener: () => void) => () => void;
  readonly routes: DaemonGatewayRouteAuthority;
  /** The local-only egress check: at open, in preflight and after each attempt's lease. */
  readonly blockedByEgress: (baseUrl: string) => boolean | Promise<boolean>;
  /** The client identity an IBM Bob gateway admits. */
  readonly bobUserAgent: string;
  /**
   * E2E builds only (CAN-10602): the deterministic local provider the
   * upstream is sent to instead of the routed endpoint, as main's
   * `getMockLlmOrigin`. Every check still runs on the routed endpoint.
   */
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

  /** The only destructive path. Idempotent: false once the route ended. */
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

  /** Settles once the route ended: a release or shutdown may end it first. */
  function revoke(
    route: Route,
    blocker: DaemonModelRouteBlocker = 'gateway',
  ): Promise<void> {
    if (route.state === 'revoking') return route.ended;
    const checkpoint = route.binding.checkpointBeforeRevoke;
    // A route its holder hasn't received runs no step: nothing to checkpoint.
    if (route.state !== 'open' || !route.delivered || !checkpoint) {
      end(route, UNAVAILABLE);
      return route.ended;
    }
    // Fence new attempts now; abort a running stream only once the step
    // recorded its pause. A failed checkpoint still withdraws the route.
    route.state = 'revoking';
    void Promise.resolve()
      .then(() => checkpoint(blocker))
      .catch(() => undefined)
      .then(() => {
        end(route, UNAVAILABLE);
      });
    return route.ended;
  }

  // A Cloud custody clear or reset withdraws the account's gateway keys too,
  // from routes still opening as well.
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
    // Every await below answers at once if something else ends the route,
    // and an open whose route ended answers with that end.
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
    // Checked as the gateway the route is pinned to, as its key is read.
    const query: DaemonGatewayRouteQuery = {
      owner,
      gateway:
        binding.gateway.kind === 'account' && authorization.gatewayId !== null
          ? { ...binding.gateway, gatewayId: authorization.gatewayId }
          : binding.gateway,
      baseUrl,
      policyScope: binding.policyScope,
    };

    /**
     * The endpoint custody saved the launch's key for, from the first
     * admission's current lease: the upstream is built on it, and a key saved
     * for another never goes.
     */
    let endpoint: string | undefined;
    /**
     * The route's key at `at`: a version it may still present, from the
     * gateway and endpoint the route is pinned to. Unapplied.
     */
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
      // The attempt's last await before the proxy's send: preflight ran
      // before the body was read.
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
    /**
     * `read` at one fence. An answer read across anything that retired
     * leases (an opt-out or opt-in, an account or custody change, a key save)
     * is discarded and read again. `settle` acts on the answer in the step
     * that finds its fence current, or on null once none did, so nothing acts
     * on a superseded one.
     */
    const settleAt = async <A, T>(
      read: (at: ModelGatewayRouteFence) => Promise<A>,
      discard: (answer: A) => void,
      settle: (answer: A | null) => T | Promise<T>,
    ): Promise<T> => {
      for (let attempt = 0; attempt < CHECK_ATTEMPTS; attempt++) {
        // An ended route's fence is never current: nothing to read again.
        if (route.state === 'ended') break;
        const at = authorization.fence();
        const answer = await read(at);
        if (authorization.current(at)) return settle(answer);
        discard(answer);
      }
      return settle(null);
    };
    /**
     * The one admission check: the route's routing and models, then its key
     * and egress, all at one fence.
     */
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
    /**
     * At open: the route and the key generation the launch admitted, and
     * with `egress`, the gateway host too. A refusal ends the route and is
     * answered; an admission answers the endpoint its key was saved for,
     * having opened the route if `opens`.
     */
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
    /** A route revoked meanwhile: settles once it ended. */
    const withdrawn = (): Promise<void> =>
      route.state === 'revoking' ? route.ended : Promise.resolve();

    const daemon: GatewayDaemonRoutePolicy = {
      clientSecret: routeSecret,
      preflight: async (): Promise<boolean> => {
        if (route.state !== 'open') {
          await withdrawn();
          return false;
        }
        // Egress reads a file; checked once, before the route.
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
            // Reads that never settled are the attempt's to decide.
            if (answer.kind !== 'refused') return true;
            await revoke(route, blockerFor(answer.reason));
            return false;
          },
        );
      },
      admitModel: async (model): Promise<boolean> => {
        const governed = requestModels.get(model);
        if (governed === undefined) return false;
        // The bound model's refusals are route-wide: preflight and the
        // attempt checkpoint them, so only the sibling is checked here.
        if (governed === binding.governedModelId) return true;
        // A route-wide refusal, or reads that never settled, are the
        // attempt's to decide.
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
            // The admitted model's slugs include this one when it is that model.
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
      // A gateway's 403 is its own answer: relayed, nothing paused or marked.
      onPolicyRefusal: (): Promise<void> => Promise.resolve(),
      // Its release still ends a 401 or 403 relay, as it does a stream.
      withdrawalCutsRefusals: true,
      onCredentialRejected: async (_status, credentialVersion) => {
        if (
          (route.state !== 'open' && route.state !== 'revoking') ||
          credentialVersion === undefined
        )
          return;
        // Fences the version at once; a mark custody fails to record (or
        // throws on) still withdraws the route below.
        const marked = await untilEnded(
          route,
          authorization.reject(credentialVersion).catch(() => undefined),
        );
        if (marked === ENDED) return;
        // Kept only for a key an attempt could lease: a key saved since the
        // rejected one, which never leases again here, on the pinned endpoint.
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
          // On the endpoint the key was saved for, as main builds it: a stored
          // device URL may itself end in `/v1`.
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
          // A gateway key never reaches the child, even echoed in a reply.
          scrubPresentedKey: true,
          // As main: a gateway gets the child's attribution labels; an
          // adapted one gets none of its headers at all.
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
      // A proxy that can't listen is an unavailable gateway, refused like
      // any other; an end that came first keeps its own reason.
      if (route.state === 'opening') end(route, UNAVAILABLE);
      return endedOpen(route);
    }
    if (registered === ENDED) return endedOpen(route);
    const lease = registered;
    if (route.state !== 'opening') {
      // Ended before `end` could see this registration.
      options.proxy.unregisterRoute(lease.routeId);
      return endedOpen(route);
    }
    route.proxyRouteId = lease.routeId;
    // Anything that moved during the registration, egress included, refuses
    // the route it would open; ending it withdraws the registration. The
    // route opens in the step that finds its admission's fence current.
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
        // No slug to govern the admitted model by: nothing may check it.
        admittedRequestModels(binding).length === 0 ||
        // Main's owner check: organization work runs only on that
        // organization's gateway. Personal work is the route authority's.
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
      // Held from the start, so a release or custody clear reaches it.
      routes.add(route);
      try {
        // A device URL was normalized once, when written, and names its
        // stored endpoint as is (CAN-10670); an account's is normalized as
        // main reads it.
        const opened = await openRoute(
          route,
          owner,
          binding.gateway.kind === 'device' ? binding.baseUrl : normalized,
        );
        if (opened.kind !== 'opened') return opened;
        // Ended while the open returned: a release, a revocation, a shutdown.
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
