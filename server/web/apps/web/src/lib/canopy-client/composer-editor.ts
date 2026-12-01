import type {
  RemoteControlEditorFileMentionOption,
  RemoteControlEditorInvocableOption,
  RemoteControlEditorSlashCommandOption,
  SubmitBrowserRemoteControlCommandRequest,
} from '@canopy/protocol/remote-control/shell';
import type {
  FileMentionOption,
  SlashCommandOption,
} from '@canopy/ui-rich/types';
import {
  readClaudeModsSkippedMods,
  type ClaudeModsSkippedMod,
} from '@canopy/ui-shared/components';

/**
 * Typeahead rows for the shared chat editor, read from a computer's editor
 * results (slash commands, file mentions, invocable inventory), whichever
 * client serves the composer.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArray<T>(
  value: unknown,
  guard: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

function isSlashCommandRow(
  value: unknown,
): value is RemoteControlEditorSlashCommandOption {
  return isRecord(value) && typeof value.name === 'string';
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalIdentity(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && value.trim().length > 0)
  );
}

function isInvocableRow(
  value: unknown,
): value is RemoteControlEditorInvocableOption {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    (value.section === 'discovered' || value.section === 'available') &&
    isOptionalString(value.description) &&
    isOptionalString(value.displayName) &&
    isOptionalString(value.insertText) &&
    isOptionalString(value.category) &&
    isOptionalIdentity(value.pluginName) &&
    isOptionalIdentity(value.memberName) &&
    (value.entryId === undefined ||
      (typeof value.entryId === 'string' && value.entryId.length > 0)) &&
    (value.requiresResolution === undefined ||
      value.requiresResolution === true)
  );
}

function isFileMentionRow(
  value: unknown,
): value is RemoteControlEditorFileMentionOption {
  return (
    isRecord(value) &&
    typeof value.repoId === 'string' &&
    typeof value.repoName === 'string' &&
    typeof value.relativePath === 'string' &&
    typeof value.filename === 'string' &&
    typeof value.referenceId === 'string' &&
    value.referenceId.length > 0 &&
    (value.kind === undefined ||
      value.kind === 'file' ||
      value.kind === 'directory')
  );
}

/** `/` rows from a `portal.editor.list_slash_commands` result. */
export function slashCommandOptionsFromResult(
  result: Record<string, unknown> | undefined,
): SlashCommandOption[] {
  if (!result) return [];
  const commands = result.commands;
  if (!isArray(commands, isSlashCommandRow)) return [];
  return commands.map((cmd) => ({
    name: cmd.name,
    ...(cmd.description ? { description: cmd.description } : {}),
    ...(cmd.displayName ? { displayName: cmd.displayName } : {}),
    ...(cmd.insertText ? { insertText: cmd.insertText } : {}),
    ...(cmd.category ? { category: cmd.category } : {}),
  }));
}

/** `@` rows from a `portal.editor.list_file_mentions` result. */
export function fileMentionOptionsFromResult(
  result: Record<string, unknown> | undefined,
): FileMentionOption[] {
  if (!result) return [];
  const files = result.files;
  if (!isArray(files, isFileMentionRow)) return [];
  return files.map((file) => ({
    repoId: file.repoId,
    repoName: file.repoName,
    relativePath: file.relativePath,
    filename: file.filename,
    absolutePath: file.referenceId,
    ...(file.kind !== undefined ? { kind: file.kind } : {}),
    ...(file.isAttachment ? { isAttachment: true } : {}),
  }));
}

/**
 * Inventory-backed `/` rows from a `portal.editor.list_invocables` result,
 * or null when it is malformed.
 */
export function invocableOptionsFromResult(
  result: Record<string, unknown> | undefined,
): SlashCommandOption[] | null {
  const commands = result?.commands;
  if (!isArray(commands, isInvocableRow)) return null;
  return commands.map((cmd) => ({
    name: cmd.name,
    ...(cmd.pluginName ? { namespace: cmd.pluginName } : {}),
    ...(cmd.memberName ? { memberName: cmd.memberName } : {}),
    ...(cmd.description ? { description: cmd.description } : {}),
    ...(cmd.displayName ? { displayName: cmd.displayName } : {}),
    ...(cmd.insertText ? { insertText: cmd.insertText } : {}),
    ...(cmd.category ? { category: cmd.category } : {}),
    ...(cmd.section === 'available' ? { section: 'available' as const } : {}),
    ...(cmd.section === 'available' || cmd.requiresResolution
      ? { requiresResolution: true }
      : {}),
    ...(cmd.entryId ? { data: { portalInvocableEntryId: cmd.entryId } } : {}),
  }));
}

/**
 * The Mods an `editor.invocables` result says the chat's next launch would
 * skip. A host that predates the field, or a malformed entry, gives none.
 */
export function skippedModsFromResult(
  result: Record<string, unknown> | undefined,
): ClaudeModsSkippedMod[] {
  return readClaudeModsSkippedMods({ mods: result?.skippedMods });
}

/** The insert text of a `portal.editor.resolve_invocable` result, or null. */
export function insertTextFromResult(
  result: Record<string, unknown> | undefined,
): { insertText: string } | null {
  const insertText = result?.insertText;
  return typeof insertText === 'string' && insertText.trim().length > 0
    ? { insertText }
    : null;
}

/** Opaque selection payload for an inventory row. */
interface RemoteControlInvocableCommandData {
  portalInvocableEntryId: string;
}

export function isRemoteControlInvocableCommandData(
  value: unknown,
): value is RemoteControlInvocableCommandData {
  return (
    isRecord(value) &&
    typeof value.portalInvocableEntryId === 'string' &&
    value.portalInvocableEntryId.length > 0
  );
}

/**
 * Embedded chat scopes, such as App Advisor, that the desktop refuses as
 * invocable inventory targets; their `/` menu keeps the discovery listing.
 */
const EMBEDDED_CHAT_WORKSPACE_IDS: ReadonlySet<string> = new Set([
  'app-advisor',
  'pipeline-editor',
]);

export function isRemoteControlInvocableWorkspace(
  workspaceLocalId: string,
): boolean {
  return !EMBEDDED_CHAT_WORKSPACE_IDS.has(workspaceLocalId);
}

/**
 * Asks the host's computer to confirm one file as a chat reference, through
 * the host's own command transport, and returns the reference it confirmed.
 */
export async function selectRemoteControlFileMention(request: {
  workspaceLocalId: string;
  worktreeLocalId: string;
  selector: {
    repoId: string;
    relativePath: string;
    kind: 'file' | 'directory';
  };
  sendCommand: (
    command: SubmitBrowserRemoteControlCommandRequest & {
      target: Record<string, string>;
    },
  ) => Promise<{
    result?: Record<string, unknown>;
    error?: string;
  }>;
}): Promise<RemoteControlEditorFileMentionOption> {
  const response = await request.sendCommand({
    type: 'portal.editor.list_file_mentions',
    target: {
      workspaceLocalId: request.workspaceLocalId,
      worktreeLocalId: request.worktreeLocalId,
    },
    payload: {
      projectId: request.workspaceLocalId,
      worktreeId: request.worktreeLocalId,
      selector: request.selector,
    },
  });
  if (response.error) throw new Error(response.error);
  const files = response.result?.files;
  if (!isArray(files, isFileMentionRow) || files.length !== 1) {
    throw new Error(
      'The desktop has not confirmed this file reference. Try selecting it again.',
    );
  }
  const file = files[0];
  if (
    !file ||
    file.repoId !== request.selector.repoId ||
    file.relativePath !== request.selector.relativePath ||
    file.kind !== request.selector.kind
  ) {
    throw new Error(
      'The desktop returned a different file reference. Try selecting it again.',
    );
  }
  return {
    repoId: file.repoId,
    repoName: file.repoName,
    relativePath: file.relativePath,
    filename: file.filename,
    referenceId: file.referenceId,
    kind: file.kind,
    ...(file.isAttachment ? { isAttachment: true } : {}),
  };
}
