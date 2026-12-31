import {
  validateSharedWorkspaceTemplateDocument,
  type WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { useGuestGate } from '@/components/guest-gate';
import { useFirstScreenRequest } from '@/components/first-screen/first-screen';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import { cloudWorkspaceSettingsPath } from '@/lib/first-screen/first-screen-paths';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  readCloudWorkspaceSettings,
  readSeededBlueprint,
} from '@/lib/cloud-client/cloud-workspace-settings';
import {
  settingsWorkspaceOf,
  storedStarterPromptsOf,
} from '@/lib/cloud/workspace-settings-body';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function resolveWorkspaceStarterPrompts(
  workspaceLocalId: string,
  apiNamespace: string,
  primedSettings?: FirstScreenRead,
  webCore: WebCoreConnection | null = null,
): Promise<readonly WorkspaceTemplateStarterPrompt[] | null> {
  if (!workspaceLocalId.startsWith('cloud:ws:')) return null;
  const workspaceExternalId = cloudExternalIdOf(workspaceLocalId);
  const settingsResponse = await readCloudWorkspaceSettings(
    workspaceExternalId,
    primedSettings,
    webCore,
  );
  if (!settingsResponse.ok) return null;
  const workspace = settingsWorkspaceOf(settingsResponse.body);
  if (workspace === null) return null;
  const stored = storedStarterPromptsOf(workspace);
  if (stored !== null) return stored ?? null;

  const seededFrom = workspace.seededFromBlueprintExternalId;
  if (typeof seededFrom !== 'string' || seededFrom.length === 0) return null;
  const blueprintResponse = await readSeededBlueprint(apiNamespace, seededFrom);
  if (!blueprintResponse.ok) return null;
  const blueprintBody = blueprintResponse.body;
  if (!isRecord(blueprintBody)) return null;
  const parsed = validateSharedWorkspaceTemplateDocument(
    blueprintBody.template,
  );
  return parsed.ok ? parsed.document.starterPrompts : null;
}

export function useWorkspaceStarterPromptsResolver(
  apiNamespace: string | undefined,
  webCore: WebCoreConnection | null = null,
): (
  workspaceLocalId: string,
) => Promise<readonly WorkspaceTemplateStarterPrompt[] | null> {
  const firstScreenRequest = useFirstScreenRequest();
  const { isGuest } = useGuestGate();
  const webCoreRef = useRef(webCore);
  useLayoutEffect(() => {
    webCoreRef.current = webCore;
  }, [webCore]);
  return useCallback(
    (workspaceLocalId) =>
      isGuest || apiNamespace === undefined
        ? Promise.resolve(null)
        : (workspaceLocalId.startsWith('cloud:ws:')
            ? firstScreenRequest.take(
                cloudWorkspaceSettingsPath(cloudExternalIdOf(workspaceLocalId)),
              )
            : Promise.resolve(undefined)
          ).then((served) =>
            resolveWorkspaceStarterPrompts(
              workspaceLocalId,
              apiNamespace,
              served,
              webCoreRef.current,
            ),
          ),
    [apiNamespace, firstScreenRequest, isGuest],
  );
}
