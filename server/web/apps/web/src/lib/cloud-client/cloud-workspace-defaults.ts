import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  withMcpServerAccount,
  withoutMcpServerRef,
  type McpServerSelectionRef,
} from '@canopy/ui-app/capability';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { readCloudWorkspaceSettings } from '@/lib/cloud-client/cloud-workspace-settings';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import {
  webCoreConnectSettled,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { WORKSPACE_DEFAULTS_CONFLICT_CODES } from '@/lib/cloud/cloud-errors';

export interface CloudWorkspaceDefaults {
  readonly defaultModelDefinitionId?: string | null;
  readonly name: string;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  /** Sent back with a defaults write so a concurrent change is refused. */
  readonly defaultPluginSelectionsRevision: number;
  /** Stored defaults the server couldn't parse, read as null above. */
  readonly defaultPluginSelectionsUnreadable?: true;
}

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A cloud workspace's name, default plugins, and their revision, from a body
 * of its settings route. Null for an unexpected shape.
 */
export function cloudWorkspaceDefaultsOf(
  body: unknown,
): CloudWorkspaceDefaults | null {
  if (!isRecord(body) || !isRecord(body.workspace)) return null;
  const {
    name,
    defaultPluginSelections,
    defaultPluginSelectionsRevision: revision,
    defaultModelDefinitionId,
    defaultPluginSelectionsUnreadable,
  } = body.workspace;
  const unreadable =
    defaultPluginSelectionsUnreadable === true
      ? { defaultPluginSelectionsUnreadable: true as const }
      : {};
  if (
    typeof name !== 'string' ||
    typeof revision !== 'number' ||
    (defaultModelDefinitionId !== undefined &&
      defaultModelDefinitionId !== null &&
      typeof defaultModelDefinitionId !== 'string')
  )
    return null;
  if (defaultPluginSelections === null || defaultPluginSelections === undefined)
    return {
      name,
      defaultModelDefinitionId,
      defaultPluginSelections: null,
      defaultPluginSelectionsRevision: revision,
      ...unreadable,
    };
  const parsed = parsePluginSelectionsInput(defaultPluginSelections);
  return parsed.ok
    ? {
        name,
        defaultModelDefinitionId,
        defaultPluginSelections: parsed.selections,
        defaultPluginSelectionsRevision: revision,
      }
    : null;
}

/**
 * {@link cloudWorkspaceDefaultsOf} read from the settings route, or from the
 * server's first-screen read of it. Null when the read fails.
 */
export async function fetchCloudWorkspaceDefaults(
  workspaceExternalId: string,
  primedSettings?: FirstScreenRead,
  webCore: WebCoreConnection | null = null,
): Promise<CloudWorkspaceDefaults | null> {
  try {
    const response = await readCloudWorkspaceSettings(
      workspaceExternalId,
      primedSettings,
      webCore,
    );
    return response.ok ? cloudWorkspaceDefaultsOf(response.body) : null;
  } catch {
    return null;
  }
}

/** Refusals that changed nothing and clear on a reread (REG-3015). */
const RETRYABLE_CONFLICT_CODES: ReadonlySet<string> = new Set(
  Object.values(WORKSPACE_DEFAULTS_CONFLICT_CODES),
);

/** The first write plus one retry against freshly read defaults. */
const DEFAULTS_WRITE_ATTEMPTS = 2;

/**
 * `webCore` once past its first connect, when online: the panel's reads and
 * writes then go over it (CAN-6924). Null, for REST, without one.
 */
export async function onlineWebCore(
  webCore: WebCoreConnection | null,
): Promise<WebCoreConnection | null> {
  if (webCore === null) return null;
  await webCoreConnectSettled(webCore);
  return webCore.getSnapshot().state === 'online' ? webCore : null;
}

/**
 * The defaults write over `core.workspace.plugins.update`: true once stored,
 * false for a conflict a reread clears (the REST 409's codes, carried in
 * `details.cloudCode`), and throws on any other refusal.
 */
async function setDefaultsOverWebCore(
  webCore: WebCoreConnection,
  workspaceExternalId: string,
  defaultPluginSelections: RemoteControlChatTabPluginSelections,
  expectedDefaultPluginSelectionsRevision: number,
): Promise<boolean> {
  const reply = await webCore.invoker.request('core.workspace.plugins.update', {
    workspaceId: workspaceExternalId,
    change: {
      kind: 'setDefaults',
      defaultPluginSelections,
      expectedDefaultPluginSelectionsRevision,
    },
    _meta: { idempotencyKey: crypto.randomUUID() },
  });
  if (reply.ok) return true;
  const { details } = reply.error;
  const cloudCode = isRecord(details) ? details.cloudCode : undefined;
  if (
    reply.error.kind === 'conflict' &&
    typeof cloudCode === 'string' &&
    RETRYABLE_CONFLICT_CODES.has(cloudCode)
  )
    return false;
  throw new Error("Couldn't save the default plugins.");
}

async function isRetryableConflict(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  try {
    const body: unknown = await response.json();
    return (
      isRecord(body) &&
      typeof body.code === 'string' &&
      RETRYABLE_CONFLICT_CODES.has(body.code)
    );
  } catch {
    return false;
  }
}

/**
 * Read the stored defaults, apply `update`, and write the result on the
 * condition that the defaults are still at the revision just read. A
 * concurrent write refuses this one instead of being overwritten by it; the
 * edit is then reapplied once to the defaults as they now stand. Over
 * `webCore` while it is online, else the REST routes.
 */
async function updateCloudWorkspaceMcpDefaults(
  workspaceExternalId: string,
  update: (
    current: RemoteControlChatTabPluginSelections,
  ) => RemoteControlChatTabPluginSelections,
  webCore: WebCoreConnection | null,
): Promise<void> {
  const live = await onlineWebCore(webCore);
  // Kept open from the read to the write, so leaving the page mid-save keeps it.
  return live?.keepOpen
    ? live.keepOpen(() => saveDefaults(workspaceExternalId, update, live))
    : saveDefaults(workspaceExternalId, update, live);
}

async function saveDefaults(
  workspaceExternalId: string,
  update: (
    current: RemoteControlChatTabPluginSelections,
  ) => RemoteControlChatTabPluginSelections,
  live: WebCoreConnection | null,
): Promise<void> {
  for (let attempt = 1; attempt <= DEFAULTS_WRITE_ATTEMPTS; attempt += 1) {
    const defaults = await fetchCloudWorkspaceDefaults(
      workspaceExternalId,
      undefined,
      live,
    );
    if (defaults === null)
      throw new Error("Couldn't read the default plugins.");
    const current = defaults.defaultPluginSelections ?? EMPTY_SELECTIONS;
    const next = update(current);
    if (next === current) return;
    if (live !== null) {
      if (
        await setDefaultsOverWebCore(
          live,
          workspaceExternalId,
          next,
          defaults.defaultPluginSelectionsRevision,
        )
      )
        return;
      continue;
    }
    const response = await fetchBackendUrl(
      `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}`,
      {
        method: 'PATCH',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultPluginSelections: next,
          expectedDefaultPluginSelectionsRevision:
            defaults.defaultPluginSelectionsRevision,
        }),
      },
    );
    if (response.ok) return;
    if (!(await isRetryableConflict(response))) break;
  }
  throw new Error("Couldn't save the default plugins.");
}

/**
 * Adds one MCP server to a cloud workspace's default plugins. Defaults are
 * live: new chats start with it, and every existing chat that has not turned
 * it off picks it up from its next turn. Reads the stored defaults first and
 * writes nothing when the server is already one of them. A concurrent change
 * to the defaults is reread and the add retried once, never overwritten.
 * Rejects when a request fails.
 */
export function enableMcpServerInCloudWorkspace(
  workspaceExternalId: string,
  ref: McpServerSelectionRef,
  /**
   * The person's other accounts of the connector, by configuration: an
   * account added to a project replaces them there (CAN-6229).
   */
  otherAccountConfigIds: readonly string[] = [],
  webCore: WebCoreConnection | null = null,
): Promise<void> {
  return updateCloudWorkspaceMcpDefaults(
    workspaceExternalId,
    (current) => withMcpServerAccount(current, ref, otherAccountConfigIds),
    webCore,
  );
}

/**
 * Removes one MCP server from a cloud workspace's default plugins. Existing
 * chats that only inherited it drop it from their next turn; a chat that
 * turned it on itself keeps it. Writes nothing when the server is not one of
 * them. Retries a concurrent change like the add. Rejects when a request
 * fails.
 */
export function disableMcpServerInCloudWorkspace(
  workspaceExternalId: string,
  ref: McpServerSelectionRef,
  webCore: WebCoreConnection | null = null,
): Promise<void> {
  return updateCloudWorkspaceMcpDefaults(
    workspaceExternalId,
    (current) => withoutMcpServerRef(current, ref),
    webCore,
  );
}
