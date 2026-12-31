import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { SerializedFileReference } from '@canopy/ui-rich/types';

export interface McpSignInDraft {
  readonly text: string;
  readonly fileReferences: readonly SerializedFileReference[];
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly modelId?: string;
  readonly modelSelectionMode?: 'auto' | 'manual';
  readonly workspaceLocalId?: string;
}

export const MCP_SIGN_IN_DRAFT_PARAM = 'draft';

const STORAGE_PREFIX = 'portal:mcp-sign-in-draft:';
const STORED_VERSION = 1;
const DRAFT_TTL_MS = 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

function newDraftId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecordArray<K extends string>(
  value: unknown,
  keys: readonly K[],
): value is Record<K, string>[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) && keys.every((key) => typeof entry[key] === 'string'),
    )
  );
}

function parseSelections(
  value: unknown,
): RemoteControlChatTabPluginSelections | null {
  if (!isRecord(value)) return null;
  const { collectionIds, skillRefs, pluginRefs, mcpServerRefs } = value;
  if (
    !Array.isArray(collectionIds) ||
    !collectionIds.every((id) => typeof id === 'string') ||
    !isStringRecordArray(skillRefs, ['sourceId', 'skillName']) ||
    !isStringRecordArray(pluginRefs, ['marketplaceId', 'pluginName']) ||
    (mcpServerRefs !== undefined &&
      !isStringRecordArray(mcpServerRefs, ['serverId', 'configId']))
  )
    return null;
  return {
    collectionIds: [...collectionIds],
    skillRefs: skillRefs.map((ref) => ({
      sourceId: ref.sourceId,
      skillName: ref.skillName,
    })),
    pluginRefs: pluginRefs.map((ref) => ({
      marketplaceId: ref.marketplaceId,
      pluginName: ref.pluginName,
    })),
    ...(mcpServerRefs === undefined
      ? {}
      : {
          mcpServerRefs: mcpServerRefs.map((ref) => ({
            serverId: ref.serverId,
            configId: ref.configId,
          })),
        }),
  };
}

function isFileReference(value: unknown): value is SerializedFileReference {
  return (
    isRecord(value) &&
    typeof value.displayPath === 'string' &&
    typeof value.absolutePath === 'string' &&
    (value.repoName === undefined || typeof value.repoName === 'string') &&
    (value.kind === undefined || typeof value.kind === 'string') &&
    (value.textStart === undefined ||
      (typeof value.textStart === 'number' && Number.isFinite(value.textStart)))
  );
}

function parseStored(raw: string): McpSignInDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== STORED_VERSION) return null;
  if (
    typeof parsed.savedAt !== 'number' ||
    Date.now() - parsed.savedAt > DRAFT_TTL_MS
  )
    return null;
  const { draft } = parsed;
  if (
    !isRecord(draft) ||
    typeof draft.text !== 'string' ||
    !Array.isArray(draft.fileReferences) ||
    !draft.fileReferences.every(isFileReference)
  )
    return null;
  const pluginSelections =
    draft.pluginSelections === undefined
      ? undefined
      : parseSelections(draft.pluginSelections);
  if (pluginSelections === null) return null;
  return {
    text: draft.text,
    fileReferences: draft.fileReferences,
    ...(pluginSelections === undefined ? {} : { pluginSelections }),
    ...(typeof draft.modelId === 'string' && draft.modelId !== ''
      ? { modelId: draft.modelId }
      : {}),
    ...(draft.modelSelectionMode === 'auto' ||
    draft.modelSelectionMode === 'manual'
      ? { modelSelectionMode: draft.modelSelectionMode }
      : {}),
    ...(typeof draft.workspaceLocalId === 'string' &&
    draft.workspaceLocalId !== ''
      ? { workspaceLocalId: draft.workspaceLocalId }
      : {}),
  };
}

export function saveMcpSignInDraft(draft: McpSignInDraft): string | null {
  const id = newDraftId();
  try {
    window.sessionStorage.setItem(
      `${STORAGE_PREFIX}${id}`,
      JSON.stringify({ version: STORED_VERSION, savedAt: Date.now(), draft }),
    );
    return id;
  } catch {
    return null;
  }
}

export function discardMcpSignInDraft(id: string): void {
  try {
    window.sessionStorage.removeItem(`${STORAGE_PREFIX}${id}`);
  } catch {}
}

export function mcpSignInDraftReturnTo(id: string): string {
  return `/chat?${MCP_SIGN_IN_DRAFT_PARAM}=${encodeURIComponent(id)}`;
}

export function mcpSignInDraftReturn(
  draft: McpSignInDraft,
  { attachmentsStaged }: { readonly attachmentsStaged: boolean },
): { readonly returnTo: string; readonly discard: () => void } | null {
  if (attachmentsStaged) return null;
  const id = saveMcpSignInDraft(draft);
  if (id === null) return null;
  return {
    returnTo: mcpSignInDraftReturnTo(id),
    discard: (): void => discardMcpSignInDraft(id),
  };
}

export function takeMcpSignInDraftFromLocation(): McpSignInDraft | null {
  const url = new URL(window.location.href);
  const id = url.searchParams.get(MCP_SIGN_IN_DRAFT_PARAM);
  if (id === null) return null;
  url.searchParams.delete(MCP_SIGN_IN_DRAFT_PARAM);
  window.history.replaceState(window.history.state, '', url);
  if (!ID_PATTERN.test(id)) return null;
  const key = `${STORAGE_PREFIX}${id}`;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
  } catch {
    return null;
  }
  return raw === null ? null : parseStored(raw);
}
