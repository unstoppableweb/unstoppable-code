import {
  CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  CORE_WORKSPACE_GET_SCHEMA_REVISION,
  CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
  CoreWorkspacePluginSelectionsSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  isCapabilityUnavailable,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  CoreCoworkRequestError,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkInvoker,
} from './invoker';

export interface CloudProjectSettings {
  readonly description: string;
  readonly defaultModelDefinitionId: string | null;
  readonly deletionRetentionDays: number | undefined;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts: readonly string[];
  readonly instructions: string;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  readonly defaultPluginSelectionsRevision: number | undefined;
  readonly unavailable: readonly CapabilityUnavailable[];
  readonly revision: number | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function unwrap(reply: CanopyCoreRelayLikeReply): unknown {
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  return reply.value;
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const unreadable = (message: string): CoreCoworkRequestError =>
  new CoreCoworkRequestError({
    kind: 'internal',
    message,
    retry: { kind: 'never' },
  });

function pluginSelectionsOf(
  value: unknown,
): RemoteControlChatTabPluginSelections | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value))
    throw unreadable("This project's default plugins can't be read here.");
  const { bundleIds, ...rest } = value;
  const parsed = CoreWorkspacePluginSelectionsSchema.safeParse({
    ...rest,
    collectionIds: [...listOf(value.collectionIds), ...listOf(bundleIds)],
    skillRefs: listOf(value.skillRefs),
    pluginRefs: listOf(value.pluginRefs),
  });
  if (!parsed.success)
    throw unreadable("This project's default plugins can't be read here.");
  return parsed.data;
}

export async function readCloudProjectSettings(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
): Promise<CloudProjectSettings> {
  const got = unwrap(
    await invoker.request('core.workspace.get', {
      workspaceId,
      revision: CORE_WORKSPACE_GET_SCHEMA_REVISION,
    }),
  );
  const settings = isRecord(got) ? got.cloudSettings : undefined;
  if (!isRecord(settings))
    throw unreadable("The web core didn't answer this project's settings.");
  const revision = settings.defaultPluginSelectionsRevision;
  return {
    hostModeEnabled: settings.hostModeEnabled === true,
    hostPorts: listOf(settings.hostPorts).filter(
      (port): port is number => typeof port === 'number',
    ),
    egressAllowedHosts: listOf(settings.egressAllowedHosts).filter(
      (host): host is string => typeof host === 'string',
    ),
    instructions:
      typeof settings.defaultAgentInstructions === 'string'
        ? settings.defaultAgentInstructions
        : '',
    description:
      typeof settings.description === 'string' ? settings.description : '',
    defaultModelDefinitionId:
      typeof settings.defaultModelDefinitionId === 'string'
        ? settings.defaultModelDefinitionId
        : null,
    deletionRetentionDays:
      typeof settings.deletionRetentionDays === 'number' &&
      Number.isInteger(settings.deletionRetentionDays)
        ? settings.deletionRetentionDays
        : undefined,
    defaultPluginSelections: pluginSelectionsOf(
      settings.defaultPluginSelections,
    ),
    defaultPluginSelectionsRevision:
      typeof revision === 'number' ? revision : undefined,
    unavailable: listOf(settings.defaultPluginSelectionsUnavailable).filter(
      isCapabilityUnavailable,
    ),
    revision:
      isRecord(got) && typeof got.revision === 'number'
        ? got.revision
        : undefined,
  };
}

const warningsOf = (value: unknown): string[] =>
  isRecord(value) && Array.isArray(value.warnings)
    ? value.warnings.filter(
        (warning): warning is string => typeof warning === 'string',
      )
    : [];

const isInvalidArgument = (error: CanopyErrorPayload): boolean =>
  error.kind === 'invalid_argument';

export async function saveCloudProjectInstructions(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
  content: string,
): Promise<readonly string[]> {
  const reply = await invoker.request('core.workspace.instructions.update', {
    workspaceId,
    content,
    revision: CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  });
  if (reply.ok || !isInvalidArgument(reply.error))
    return warningsOf(unwrap(reply));
  return warningsOf(
    unwrap(
      await invoker.request('core.workspace.instructions.update', {
        workspaceId,
        content,
      }),
    ),
  );
}

export async function saveCloudProjectDefaultPlugins(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
  defaultPluginSelections: RemoteControlChatTabPluginSelections | null,
  expectedRevision: number | undefined,
): Promise<readonly string[]> {
  const idempotencyKey = globalThis.crypto.randomUUID();
  return warningsOf(
    unwrap(
      await invoker.request('core.workspace.plugins.update', {
        workspaceId,
        change: {
          kind: 'setDefaults',
          defaultPluginSelections,
          ...(expectedRevision === undefined
            ? {}
            : { expectedDefaultPluginSelectionsRevision: expectedRevision }),
        },
        _meta: { idempotencyKey },
      }),
    ),
  );
}

export interface CloudProjectCoworkEdit {
  readonly description?: string;
  readonly defaultModel?: string | null;
  readonly deletionRetentionDays?: number;
}

export async function saveCloudProjectCoworkSettings(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
  edit: CloudProjectCoworkEdit,
  expectedRevision: number | undefined,
): Promise<readonly string[]> {
  const idempotencyKey = globalThis.crypto.randomUUID();
  return warningsOf(
    unwrap(
      await invoker.request('core.workspace.cowork.update', {
        workspaceId,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(edit.deletionRetentionDays === undefined
          ? {}
          : { revision: CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION }),
        settings: {
          ...(edit.description === undefined
            ? {}
            : { description: edit.description }),
          ...(edit.defaultModel === undefined
            ? {}
            : { defaultModel: edit.defaultModel }),
          ...(edit.deletionRetentionDays === undefined
            ? {}
            : { deletionRetentionDays: edit.deletionRetentionDays }),
        },
        _meta: { idempotencyKey },
      }),
    ),
  );
}

const SANDBOX_ROUTES =
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS['core.workspace.sandboxRoutes.get'];

export interface CloudProjectSandboxRoutes {
  readonly hostModeEnabled: boolean;
  readonly declaredPorts: readonly number[];
  readonly routes: readonly { readonly port: number; readonly url: string }[];
  readonly expiresAtMs: number | null;
  readonly warnings: readonly string[];
}

export async function readCloudProjectSandboxRoutes(
  invoker: CoreCoworkInvoker,
  workspaceId: string,
): Promise<CloudProjectSandboxRoutes> {
  const answer = SANDBOX_ROUTES.result.parse(
    unwrap(
      await invoker.request('core.workspace.sandboxRoutes.get', {
        workspaceId,
      }),
    ),
  );
  return {
    hostModeEnabled: answer.hostModeEnabled,
    declaredPorts: answer.declaredPorts,
    routes: answer.routes,
    expiresAtMs:
      answer.expiresAt === null ? null : Date.parse(answer.expiresAt),
    warnings: answer.warnings ?? [],
  };
}
