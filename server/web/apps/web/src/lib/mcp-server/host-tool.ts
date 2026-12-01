import type { z } from 'zod';
import {
  defineTool,
  objectJsonSchema,
  type ToolSpec,
  type ToolServiceOutcome,
} from './define-tool';
import { hostSupportError, resolveHost, type ResolvedHost } from './hosts';
import {
  toolError,
  toolErrorResult,
  type McpToolResult,
  type ToolError,
} from './tool-errors';
import {
  createDirectCallSession,
  directUnsupportedError,
} from './remotes/direct/call-session';
import { directOutcomeAdvice } from './tools/remote/common';
import type { ResolvedRemote } from './remotes/types';
import type {
  ServerAuthorizedToolContext,
  ToolDefinition,
  ToolPrepareResult,
} from './types';

type HostSupport = NonNullable<ToolDefinition['hostSupport']>;
type HostFeatureGates = NonNullable<ToolDefinition['hostFeatureGates']>;
type ToolAuthorizationResult = { ok: true } | { ok: false; error: ToolError };
type HostRouteResolution =
  | { ok: true; host: ResolvedHost }
  | { ok: false; error: ToolError };

/** Typed definition for a tool dispatched to a supported Tasks host route. */
export type HostToolSpec<
  Input extends { host: string } & Record<string, unknown>,
  Output extends Record<string, unknown>,
> = Omit<
  ToolSpec<Input, Output>,
  | 'server'
  | 'group'
  | 'featureGates'
  | 'run'
  | 'hostSupport'
  | 'hostFeatureGates'
  | 'requiredHostCapability'
  | 'prepare'
  | 'reconcile'
  | 'authorizeCollection'
> & {
  hostSupport: HostSupport;
  hostFeatureGates: HostFeatureGates;
  requiredHostCapability: string | null;
  managed?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolServiceOutcome<Output>>;
  connected?: (
    input: Input,
    context: ServerAuthorizedToolContext,
    remote: ResolvedRemote,
  ) => Promise<ToolServiceOutcome<Output>>;
  managedPrepare?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolPrepareResult>;
  connectedPrepare?: (
    input: Input,
    context: ServerAuthorizedToolContext,
    remote: ResolvedRemote,
  ) => Promise<ToolPrepareResult>;
  managedAuthorizeCollection?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolAuthorizationResult>;
  connectedAuthorizeCollection?: (
    input: Input,
    context: ServerAuthorizedToolContext,
    remote: ResolvedRemote,
  ) => Promise<ToolAuthorizationResult>;
  managedReconcile?: (
    input: Input,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult | null>;
  connectedReconcile?: (
    input: Input,
    context: ServerAuthorizedToolContext,
    remote: ResolvedRemote,
  ) => Promise<McpToolResult | null>;
};

type HostInput = { host: string } & Record<string, unknown>;
type HostOutput = Record<string, unknown>;

export type ManagedHostRoute<
  I extends HostInput,
  O extends HostOutput,
> = Required<Pick<HostToolSpec<I, O>, 'managed'>> &
  Pick<
    HostToolSpec<I, O>,
    'managedPrepare' | 'managedReconcile' | 'managedAuthorizeCollection'
  >;

export type ConnectedHostRoute<
  I extends HostInput,
  O extends HostOutput,
> = Required<Pick<HostToolSpec<I, O>, 'connected'>> &
  Pick<
    HostToolSpec<I, O>,
    'connectedPrepare' | 'connectedReconcile' | 'connectedAuthorizeCollection'
  >;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringSchema(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === 'string') return true;
  const alternatives = value.anyOf ?? value.oneOf;
  return (
    Array.isArray(alternatives) &&
    alternatives.length > 0 &&
    alternatives.every(isStringSchema)
  );
}

/** Throws at definition time unless the schema requires `host` as a string. */
export function requireHostArgument(schema: z.ZodType): void {
  const jsonSchema = objectJsonSchema(schema);
  const hostProperty = jsonSchema.properties.host;
  if (
    !jsonSchema.required.includes('host') ||
    hostProperty === undefined ||
    !isStringSchema(hostProperty)
  ) {
    throw new Error('A host tool schema must require host as a string.');
  }
}

/** A host tool's description with its host-support note. */
export function describedForHosts(
  description: string,
  hostSupport: HostSupport,
): string {
  const suffix =
    hostSupport.managed && !hostSupport.connected
      ? 'Only for linux-managed.'
      : !hostSupport.managed && hostSupport.connected
        ? 'Not for linux-managed.'
        : null;
  if (suffix === null || description.includes(suffix)) return description;
  const trimmed = description.trim();
  return trimmed.length === 0 ? suffix : `${trimmed} ${suffix}`;
}

function missingRouteHookError(): ToolError {
  return toolError('internal_error', 'The tool could not complete the call.');
}

/**
 * Runs one connected route. A direct remote gets the call's session, opened
 * only if the route reaches the computer and always released when it ends.
 */
async function withConnectedRemote<T>(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  run: (remote: ResolvedRemote) => Promise<T>,
): Promise<T> {
  const direct = remote.direct;
  const session = createDirectCallSession({
    userId: context.user.id,
    relayDeviceId: direct.relayDeviceId,
    online: direct.online,
    origin: context.origin,
  });
  try {
    return await run({ ...remote, direct: { ...direct, session } });
  } finally {
    session.release();
  }
}

async function resolveHostRoute<
  Input extends { host: string } & Record<string, unknown>,
  Output extends Record<string, unknown>,
>(
  spec: HostToolSpec<Input, Output>,
  args: Input,
  context: ServerAuthorizedToolContext,
): Promise<HostRouteResolution> {
  const resolved = await resolveHost(context, args.host);
  if (!resolved.ok) return resolved;

  const host = resolved.value;
  const supportError = hostSupportError(spec, host.kind);
  if (supportError !== null) return { ok: false, error: supportError };

  if (
    !spec.hostFeatureGates[host.kind].every((gate) =>
      context.openFeatureGates.has(gate),
    )
  ) {
    return {
      ok: false,
      error: toolError(
        'tool_disabled',
        'This tool is disabled for this connection.',
      ),
    };
  }

  const capability = spec.requiredHostCapability;
  if (
    host.kind === 'connected' &&
    capability !== null &&
    !host.remote.capabilities.includes(capability)
  ) {
    return {
      ok: false,
      // A direct remote lacks the capability because the direct path does
      // not implement it yet, not because the computer is outdated.
      error: directUnsupportedError(spec.hostSupport.action),
    };
  }

  return { ok: true, host };
}

/** Resolve and authorize the call's host, then run its route. */
function routeRunner<
  Input extends { host: string } & Record<string, unknown>,
  Output extends Record<string, unknown>,
>(
  spec: HostToolSpec<Input, Output>,
  {
    managed,
    connected,
  }: Pick<HostToolSpec<Input, Output>, 'managed' | 'connected'>,
): (
  args: Input,
  context: ServerAuthorizedToolContext,
) => Promise<ToolServiceOutcome<Output>> {
  if (spec.hostSupport.managed && managed === undefined) {
    throw new Error('A supported managed route requires a handler.');
  }
  if (spec.hostSupport.connected && connected === undefined) {
    throw new Error('A supported connected route requires a handler.');
  }
  return async (args, context) => {
    const route = await resolveHostRoute(spec, args, context);
    if (!route.ok) return { ok: false, error: route.error };

    if (route.host.kind === 'managed') {
      if (managed === undefined) {
        return { ok: false, error: missingRouteHookError() };
      }
      return managed(args, context);
    }

    if (connected === undefined) {
      return { ok: false, error: missingRouteHookError() };
    }
    // A direct write is never resent, so its unknown outcome says to read
    // the task's state rather than retry the key.
    return withConnectedRemote(context, route.host.remote, async (remote) =>
      directOutcomeAdvice(remote, await connected(args, context, remote)),
    );
  };
}

/**
 * The dispatch of one host tool call: resolve and authorize the host, then
 * run its route. Tools that read several hosts in one call use this per host.
 * It runs only `run`, so it refuses a spec with other route hooks.
 */
export function hostRouteRunner<
  Input extends { host: string } & Record<string, unknown>,
  Output extends Record<string, unknown>,
>(
  spec: HostToolSpec<Input, Output>,
): (
  args: Input,
  context: ServerAuthorizedToolContext,
) => Promise<ToolServiceOutcome<Output>> {
  if (
    spec.managedPrepare !== undefined ||
    spec.connectedPrepare !== undefined ||
    spec.managedAuthorizeCollection !== undefined ||
    spec.connectedAuthorizeCollection !== undefined ||
    spec.managedReconcile !== undefined ||
    spec.connectedReconcile !== undefined
  ) {
    throw new Error(
      'hostRouteRunner runs only run; use defineHostTool for tools with prepare, authorizeCollection or reconcile hooks.',
    );
  }
  return routeRunner(spec, spec);
}

/** Builds a Tasks tool whose host is resolved and authorized before dispatch. */
export function defineHostTool<
  Input extends { host: string } & Record<string, unknown>,
  Output extends Record<string, unknown>,
>(spec: HostToolSpec<Input, Output>): ToolDefinition {
  requireHostArgument(spec.input);
  const {
    input,
    output,
    managed,
    connected,
    managedPrepare,
    connectedPrepare,
    managedAuthorizeCollection,
    connectedAuthorizeCollection,
    managedReconcile,
    connectedReconcile,
    ...metadata
  } = spec;

  const resolveRoute = (
    args: Input,
    context: ServerAuthorizedToolContext,
  ): Promise<HostRouteResolution> => resolveHostRoute(spec, args, context);
  const runRoute = routeRunner(spec, { managed, connected });

  const hasPrepare =
    managedPrepare !== undefined || connectedPrepare !== undefined;
  const hasAuthorizeCollection =
    managedAuthorizeCollection !== undefined ||
    connectedAuthorizeCollection !== undefined;
  const hasReconcile =
    managedReconcile !== undefined || connectedReconcile !== undefined;

  return defineTool({
    ...metadata,
    server: 'tasks',
    group: 'tasks',
    featureGates: [],
    description: describedForHosts(spec.description, spec.hostSupport),
    input,
    output,
    ...(hasPrepare
      ? {
          prepare: async (
            args: Input,
            context: ServerAuthorizedToolContext,
          ): Promise<ToolPrepareResult> => {
            const route = await resolveRoute(args, context);
            if (!route.ok) return { ok: false, error: route.error };
            if (route.host.kind === 'managed') {
              if (managedPrepare === undefined) {
                return { ok: false, error: missingRouteHookError() };
              }
              return managedPrepare(args, context);
            }
            if (connectedPrepare === undefined) {
              return { ok: false, error: missingRouteHookError() };
            }
            return withConnectedRemote(context, route.host.remote, (remote) =>
              connectedPrepare(args, context, remote),
            );
          },
        }
      : {}),
    ...(hasAuthorizeCollection
      ? {
          authorizeCollection: async (
            args: Input,
            context: ServerAuthorizedToolContext,
          ): Promise<ToolAuthorizationResult> => {
            const route = await resolveRoute(args, context);
            if (!route.ok) return { ok: false, error: route.error };
            if (route.host.kind === 'managed') {
              if (managedAuthorizeCollection === undefined) {
                return { ok: false, error: missingRouteHookError() };
              }
              return managedAuthorizeCollection(args, context);
            }
            if (connectedAuthorizeCollection === undefined) {
              return { ok: false, error: missingRouteHookError() };
            }
            return withConnectedRemote(context, route.host.remote, (remote) =>
              connectedAuthorizeCollection(args, context, remote),
            );
          },
        }
      : {}),
    ...(hasReconcile
      ? {
          reconcile: async (
            args: Input,
            context: ServerAuthorizedToolContext,
          ): Promise<McpToolResult | null> => {
            const route = await resolveRoute(args, context);
            if (!route.ok) return toolErrorResult(route.error);
            if (route.host.kind === 'managed') {
              if (managedReconcile === undefined) {
                return toolErrorResult(missingRouteHookError());
              }
              return managedReconcile(args, context);
            }
            if (connectedReconcile === undefined) {
              return toolErrorResult(missingRouteHookError());
            }
            return withConnectedRemote(context, route.host.remote, (remote) =>
              connectedReconcile(args, context, remote),
            );
          },
        }
      : {}),
    run: runRoute,
  });
}
