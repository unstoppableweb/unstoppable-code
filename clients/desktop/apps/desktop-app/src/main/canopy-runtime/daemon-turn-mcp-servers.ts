import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type {
  CodexRuntimeService,
  CodexStdioMcpLaunchRequest,
  CodexStdioMcpLaunchRoute,
} from '@canopy/execution-engine/node/codex-runtime';
import { turnMcpRouteContentId } from '@canopy/core-runtime/node/mcp-oauth/server-identity';
import {
  WorkerAgentTurnMcpServersSchema,
  type WorkerAgentTurnCapabilitiesRequest,
  type WorkerAgentTurnMcpServer,
} from '@canopy/protocol/canopy-core';
import type { McpHttpProxyService } from '../mcp/http-proxy-service';
import type {
  McpHttpProxyServiceForResolver,
  TurnMcpRoutes,
} from '../plugins/plugin-resolver';

type WorkerAgentTurnMcpLease = NonNullable<
  WorkerAgentTurnCapabilitiesRequest['mcp']
>;

type Proxy = Pick<
  McpHttpProxyService,
  | 'ensureStarted'
  | 'registerRoute'
  | 'unregisterRoute'
  | 'getProxyUrl'
  | 'isSessionProxyUrl'
  | 'unregisterRoutesForSession'
>;
type Broker = Pick<
  CodexRuntimeService,
  'registerStdioMcpRoute' | 'revokeStdioMcpRoute' | 'revokeStdioMcpRoutes'
>;
type ProxyRoute = Parameters<
  McpHttpProxyServiceForResolver['registerRoute']
>[0] & { readonly snapshotKey?: string };

export interface DaemonTurnMcpPorts {
  readonly proxy: () => Proxy;
  readonly broker: () => Broker;
}

const WITHDRAWN = 'The turn no longer waits for its MCP servers.';
const POLICY_KEYS = [
  'enabled_tools',
  'disabled_tools',
  'default_tools_approval_mode',
  'tools',
] as const;

type SharedConnectionWrites = NonNullable<
  TurnMcpRoutes['sharedConnectionWrites']
>;

const writeLimits = (writes: SharedConnectionWrites | undefined): string =>
  JSON.stringify(
    writes
      ? Object.keys(writes)
          .sort()
          .map((connection) => [
            connection,
            [...(writes[connection] ?? [])].sort(),
          ])
      : 'none',
  );

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const routeContentId = (route: ProxyRoute): string =>
  turnMcpRouteContentId({
    serverId: route.serverId,
    configId: route.configId,
    upstreamUrl: route.upstreamUrl,
    headerNames: Object.keys(route.headers),
    authSupplier: route.authSupplier ?? 'oauth',
    oauthEnabled: route.oauthEnabled,
    oauthRequired: route.oauthRequired === true,
    ...(route.snapshotKey !== undefined && { snapshotKey: route.snapshotKey }),
  });

function policyOf(
  server: Record<string, unknown>,
): Pick<WorkerAgentTurnMcpServer, 'policy'> {
  const policy = Object.fromEntries(
    POLICY_KEYS.flatMap((key) =>
      server[key] === undefined ? [] : [[key, server[key]] as const],
    ),
  );
  return Object.keys(policy).length > 0 ? { policy } : {};
}

class DaemonTurnMcpLease {
  private readonly sessionId = `daemon-turn-mcp:${randomUUID()}`;
  private readonly proxyRoutes = new Map<string, string>();
  private readonly launchers = new Map<string, CodexStdioMcpLaunchRoute>();
  private readonly contentIds = new Map<string, string>();
  private readonly proxy: Proxy;
  private broker: Broker | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private ended = false;

  constructor(private readonly ports: DaemonTurnMcpPorts) {
    this.proxy = ports.proxy();
  }

  open<T extends { readonly mcpServers?: Record<string, unknown> }>(
    { cwd, attended, cowork }: WorkerAgentTurnMcpLease,
    chatId: string,
    resolve: (routes: TurnMcpRoutes) => Promise<T>,
    signal: AbortSignal,
    sharedConnectionWrites?: SharedConnectionWrites,
  ): Promise<{
    readonly resolved: T;
    readonly servers?: WorkerAgentTurnMcpServer[];
  }> {
    const limits = attended ? undefined : writeLimits(sharedConnectionWrites);
    const next = this.tail.then(async () => {
      this.requireOpen(signal);
      const usedUrls = new Set<string>();
      const usedLaunchers = new Set<string>();
      const resolved = await resolve({
        chatId,
        ...(cowork && { cowork }),
        sessionId: this.sessionId,
        cwd,
        accountResolution: attended ? 'attended' : 'unattended',
        ...(!attended && sharedConnectionWrites && { sharedConnectionWrites }),
        isRoute: (url) => this.proxy.isSessionProxyUrl(this.sessionId, url),
        proxy: {
          ensureStarted: (port) => this.proxy.ensureStarted(port),
          getProxyUrl: (routeId) => this.proxy.getProxyUrl(routeId),
          unregisterRoute: (routeId) => this.proxy.unregisterRoute(routeId),
          registerRoute: async (route: ProxyRoute): Promise<string> => {
            const routeId = await this.proxyRoute(
              route,
              signal,
              limits,
              cowork !== undefined,
            );
            usedUrls.add(routeId);
            return routeId;
          },
        },
        broker: {
          registerStdioMcpRoute: async (
            request,
          ): Promise<CodexStdioMcpLaunchRoute> => {
            const launch = await this.launcher(request, signal);
            usedLaunchers.add(launch.routeId);
            return launch;
          },
        },
      });
      this.requireOpen(signal);
      if (!resolved.mcpServers) return { resolved };
      await this.dropUnused(usedUrls, usedLaunchers);
      return { resolved, servers: this.serversOf(resolved.mcpServers) };
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  end(): void {
    this.ended = true;
    this.proxy.unregisterRoutesForSession(this.sessionId);
    void this.broker
      ?.revokeStdioMcpRoutes(this.sessionId)
      .catch(() => undefined);
  }

  private currentBroker(): Broker {
    const broker = this.ports.broker();
    if (broker === this.broker) return broker;
    void this.broker
      ?.revokeStdioMcpRoutes(this.sessionId)
      .catch(() => undefined);
    this.launchers.clear();
    this.broker = broker;
    return broker;
  }

  private requireOpen(signal: AbortSignal): void {
    if (this.ended || signal.aborted) throw new Error(WITHDRAWN);
  }

  private async proxyRoute(
    route: ProxyRoute,
    signal: AbortSignal,
    limits: string | undefined,
    pinAccount: boolean,
  ): Promise<string> {
    this.requireOpen(signal);
    const key = digest({ ...route, sessionId: this.sessionId, limits });
    const known = this.proxyRoutes.get(key);
    if (
      known !== undefined &&
      this.proxy.isSessionProxyUrl(
        this.sessionId,
        this.proxy.getProxyUrl(known),
      )
    )
      return known;
    const routeId = await this.proxy.registerRoute({
      ...route,
      sessionId: this.sessionId,
      explainsRefusals: true,
      ...(pinAccount && { pinAccount: true }),
    });
    if (this.ended || signal.aborted) {
      this.proxy.unregisterRoute(routeId);
      throw new Error(WITHDRAWN);
    }
    this.proxyRoutes.set(key, routeId);
    this.contentIds.set(routeId, routeContentId(route));
    return routeId;
  }

  private async launcher(
    request: CodexStdioMcpLaunchRequest,
    signal: AbortSignal,
  ): Promise<CodexStdioMcpLaunchRoute> {
    this.requireOpen(signal);
    const broker = this.currentBroker();
    const launch = await broker.registerStdioMcpRoute(
      { ...request, ownerId: this.sessionId },
      { signal },
    );
    if (this.ended || signal.aborted) {
      await broker.revokeStdioMcpRoute(launch.routeId);
      throw new Error(WITHDRAWN);
    }
    this.launchers.set(launch.routeId, launch);
    return launch;
  }

  private async dropUnused(
    usedProxyRoutes: ReadonlySet<string>,
    usedLaunchers: ReadonlySet<string>,
  ): Promise<void> {
    for (const [key, routeId] of Array.from(this.proxyRoutes)) {
      if (usedProxyRoutes.has(routeId)) continue;
      this.proxyRoutes.delete(key);
      this.contentIds.delete(routeId);
      this.proxy.unregisterRoute(routeId);
    }
    for (const routeId of Array.from(this.launchers.keys())) {
      if (usedLaunchers.has(routeId)) continue;
      this.launchers.delete(routeId);
      await this.broker?.revokeStdioMcpRoute(routeId);
    }
  }

  private serversOf(
    found: Record<string, unknown>,
  ): WorkerAgentTurnMcpServer[] {
    const byUrl = new Map(
      Array.from(this.contentIds, ([routeId, contentId]) => [
        this.proxy.getProxyUrl(routeId),
        contentId,
      ]),
    );
    return WorkerAgentTurnMcpServersSchema.parse(
      Object.entries(found).map(([name, server]) => {
        if (!isRecord(server)) throw new Error('An MCP server is unreadable.');
        const { url, args } = server;
        if (typeof url === 'string') {
          const contentId = byUrl.get(url);
          if (contentId === undefined)
            throw new Error('An MCP server has no route.');
          return { kind: 'route', name, url, contentId, ...policyOf(server) };
        }
        const launch = Array.isArray(args)
          ? this.launchers.get(String(args[args.length - 1]))
          : undefined;
        if (!launch) throw new Error('An MCP server has no launcher.');
        return {
          kind: 'launcher',
          name,
          capabilityId: launch.capabilityId,
          routeId: launch.routeId,
          temporaryFolder: tmpdir(),
          contentId: launch.capabilityId,
          ...policyOf(server),
        };
      }),
    );
  }
}

export class DaemonTurnMcpLeases {
  private readonly leases = new Map<string, DaemonTurnMcpLease>();

  constructor(private readonly ports: DaemonTurnMcpPorts) {}

  async open<T extends { readonly mcpServers?: Record<string, unknown> }>(
    asked: WorkerAgentTurnMcpLease,
    chatId: string,
    resolve: (routes: TurnMcpRoutes) => Promise<T>,
    signal: AbortSignal,
    sharedConnectionWrites?: SharedConnectionWrites,
  ): Promise<{
    readonly resolved: T;
    readonly servers?: WorkerAgentTurnMcpServer[];
  }> {
    const lease =
      this.leases.get(asked.leaseId) ?? new DaemonTurnMcpLease(this.ports);
    this.leases.set(asked.leaseId, lease);
    const opened = await lease
      .open(asked, chatId, resolve, signal, sharedConnectionWrites)
      .catch((error: unknown) => {
        if (asked.cowork && this.leases.get(asked.leaseId) === lease)
          this.release(asked.leaseId);
        throw error;
      });
    if (
      opened.servers?.length === 0 &&
      this.leases.get(asked.leaseId) === lease
    )
      this.release(asked.leaseId);
    return opened;
  }

  release(leaseId: string): void {
    const lease = this.leases.get(leaseId);
    this.leases.delete(leaseId);
    lease?.end();
  }

  releaseAll(): void {
    for (const leaseId of Array.from(this.leases.keys())) this.release(leaseId);
  }
}
