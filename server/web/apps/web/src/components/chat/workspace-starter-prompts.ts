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

/**
 * Resolve the New Task suggestion source for one cloud workspace.
 *
 * An array, including `[]`, is authoritative project state. `null` means the
 * caller should use its server-picked generic pool. When the project setting
 * is absent but seed provenance exists, the current Blueprint document fills
 * the middle tier of the project setting, Blueprint, generic precedence.
 */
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

/**
 * `resolveWorkspaceStarterPrompts` for New Task. Its first resolve may be
 * answered by the settings the page arrived with; every later one (another
 * project, or the same one after its settings were saved) reads them again.
 */
export function useWorkspaceStarterPromptsResolver(
  apiNamespace: string | undefined,
  webCore: WebCoreConnection | null = null,
): (
  workspaceLocalId: string,
) => Promise<readonly WorkspaceTemplateStarterPrompt[] | null> {
  const firstScreenRequest = useFirstScreenRequest();
  const { isGuest } = useGuestGate();
  // Read at each resolve, so a connection published after the first render
  // never makes a new resolver, which would rerun New Task's first read.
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
