import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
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
  readonly defaultPluginSelectionsRevision: number;
  readonly defaultPluginSelectionsUnreadable?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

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

const RETRYABLE_CONFLICT_CODES: ReadonlySet<string> = new Set(
  Object.values(WORKSPACE_DEFAULTS_CONFLICT_CODES),
);

export async function onlineWebCore(
  webCore: WebCoreConnection | null,
): Promise<WebCoreConnection | null> {
  if (webCore === null) return null;
  await webCoreConnectSettled(webCore);
  return webCore.getSnapshot().state === 'online' ? webCore : null;
}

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

export async function saveCloudWorkspaceDefaultsAt(
  workspaceExternalId: string,
  defaultPluginSelections: RemoteControlChatTabPluginSelections,
  expectedDefaultPluginSelectionsRevision: number,
  webCore: WebCoreConnection | null = null,
): Promise<void> {
  const live = await onlineWebCore(webCore);
  const save = async (): Promise<void> => {
    if (live !== null) {
      if (
        await setDefaultsOverWebCore(
          live,
          workspaceExternalId,
          defaultPluginSelections,
          expectedDefaultPluginSelectionsRevision,
        )
      )
        return;
      throw new Error('The project changed. Check it and save again.');
    }
    const response = await fetchBackendUrl(
      `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}`,
      {
        method: 'PATCH',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultPluginSelections,
          expectedDefaultPluginSelectionsRevision,
        }),
      },
    );
    if (!response.ok) throw new Error("Couldn't save the default plugins.");
  };
  return live?.keepOpen ? live.keepOpen(save) : save();
}
