import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type {
  WorkspaceNoteItem,
  WorkspaceNoteReadResponse,
} from '@canopy/desktop-shared/types';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import type { CoreWorkspaceItemAdmittedScope } from '@canopy/core-runtime/node/workspace/workspace-items';
import {
  createWorkspaceTextItemProviders,
  workspaceTextItemRevision,
  type CoreWorkspaceTextItemDocument,
  type CoreWorkspaceTextItemEntry,
  type CoreWorkspaceTextItemKind,
  type CoreWorkspaceTextItemProviders,
  type CoreWorkspaceTextItemSave,
  type CoreWorkspaceTextItemsHost,
} from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { isPathInside } from '../lib/path-safety';
import {
  assertCoworkItemWriteAllowed,
  forgetItemDate,
  listNotes as listCoworkNotes,
  listPrompts as listCoworkPrompts,
  readNote as readCoworkNote,
  readPrompt as readCoworkPrompt,
  saveNote as saveCoworkNote,
  savePrompt as saveCoworkPrompt,
} from '../lib/standalone-workspace-files';
import {
  createWorkspaceItemsCallSlot,
  desktopWorkspaceItemScopeHost,
  workEntryHomeDir,
} from './core-workspace-items-adapter';

export interface LegacyTextItemSave {
  readonly kind: CoreWorkspaceTextItemKind;
  readonly workspaceId: string;
  readonly itemId: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly standsIn: boolean;
}

export interface TextItemsCall {
  legacySave?: LegacyTextItemSave;
  listed?: WorkspaceNoteItem[];
  read?: WorkspaceNoteReadResponse;
  readError?: Error;
  saved?: WorkspaceNoteItem;
}

const textItemCalls = createWorkspaceItemsCallSlot<TextItemsCall>();

export function runTextItemsCall<Result>(
  call: TextItemsCall,
  operation: () => Promise<Result>,
): Promise<Result> {
  return textItemCalls.run(call, operation);
}

function folder(kind: CoreWorkspaceTextItemKind): 'notes' | 'prompts' {
  return kind === 'note' ? 'notes' : 'prompts';
}

function isWorkEntry(scope: CoreWorkspaceItemAdmittedScope): boolean {
  return scope.scopeClass === 'workEntry';
}

const CODE_STORE = {
  note: 'workspace_notes',
  prompt: 'workspace_prompts',
} as const satisfies Record<CoreWorkspaceTextItemKind, string>;

export function admitTextItemWrite(
  workspaceId: string,
  kind: CoreWorkspaceTextItemKind,
): void {
  const scopeClass = desktopWorkspaceItemScopeHost.classify({
    workspaceId,
    worktreeId: null,
  });
  if (scopeClass === 'code')
    assertStorageWriteAllowed(
      CODE_STORE[kind],
      'electron_main',
      STORAGE_OWNERSHIP,
    );
  else if (!isBotProjectId(workspaceId)) assertCoworkItemWriteAllowed();
}

function servedByDaemon(kind: CoreWorkspaceTextItemKind): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.workspace.item.kindUnavailable',
    message: `This workspace's ${folder(kind)} are kept by the background service.`,
    retry: { kind: 'never' },
  });
}

function textItemStoreDir(
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
): string {
  if (!isWorkEntry(scope)) throw servedByDaemon(kind);
  return getCoworkManagedSubdir(
    workEntryHomeDir(scope.workspaceId),
    folder(kind),
  );
}

function coworkItem(
  meta: { id: string; title: string; createdAt: string; updatedAt: string },
  dir: string,
): WorkspaceNoteItem {
  return {
    id: meta.id,
    title: meta.title,
    absolutePath: join(dir, `${meta.id}.md`),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function legacyList(
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
): Promise<WorkspaceNoteItem[]> {
  const { workspaceId } = scope;
  const dir = textItemStoreDir(scope, kind);
  const metas =
    kind === 'note'
      ? await listCoworkNotes(workspaceId)
      : await listCoworkPrompts(workspaceId);
  return metas.map((meta) => coworkItem(meta, dir));
}

async function legacyRead(
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
  name: string,
): Promise<WorkspaceNoteReadResponse> {
  const { workspaceId } = scope;
  const dir = textItemStoreDir(scope, kind);
  const { meta, content } =
    kind === 'note'
      ? await readCoworkNote(workspaceId, name)
      : await readCoworkPrompt(workspaceId, name);
  return { meta: coworkItem(meta, dir), content };
}

async function fileVersion(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return null;
  }
}

async function isStoredName(dir: string, name: string): Promise<boolean> {
  try {
    return (await readdir(dir)).includes(`${name}.md`);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

const READ_ATTEMPTS = 3;

async function storedFile(
  kind: CoreWorkspaceTextItemKind,
  item: WorkspaceNoteItem,
): Promise<CoreWorkspaceTextItemEntry> {
  const [raw, info] = await Promise.all([
    readFile(item.absolutePath),
    stat(item.absolutePath),
  ]);
  item.revision = workspaceTextItemRevision(kind, item.title, raw);
  return {
    name: item.id,
    title: item.title,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    fileCreatedAt: info.birthtime.toISOString(),
    fileUpdatedAt: info.mtime.toISOString(),
    origin: {},
    raw,
  };
}

interface TextItemWrite {
  readonly itemId: string | undefined;
  readonly title: string;
  readonly content: string;
}

async function saveCoworkItem(
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
  { itemId, title, content }: TextItemWrite,
): Promise<WorkspaceNoteItem> {
  const { workspaceId } = scope;
  const meta =
    kind === 'note'
      ? await saveCoworkNote(workspaceId, title, content, itemId)
      : await saveCoworkPrompt(workspaceId, title, content, itemId);
  return coworkItem(meta, textItemStoreDir(scope, kind));
}

function claimLegacySave(
  call: TextItemsCall | undefined,
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
  input: CoreWorkspaceTextItemSave,
): LegacyTextItemSave | null {
  const legacy = call?.legacySave;
  if (
    !call ||
    !legacy ||
    legacy.kind !== kind ||
    legacy.workspaceId !== scope.workspaceId ||
    scope.worktreeId !== null ||
    (input.name !== null && input.name !== legacy.itemId)
  )
    return null;
  call.legacySave = undefined;
  return legacy;
}

export const desktopWorkspaceTextItemsHost: CoreWorkspaceTextItemsHost = {
  storeKey: textItemStoreDir,
  async list(scope, kind) {
    const listed = await legacyList(scope, kind);
    const call = textItemCalls.current();
    if (call) call.listed = listed;
    const entries = await Promise.all(
      listed.map((item) => storedFile(kind, item).catch(() => null)),
    );
    return entries.filter(
      (entry): entry is CoreWorkspaceTextItemEntry => entry !== null,
    );
  },
  async read(scope, kind, name): Promise<CoreWorkspaceTextItemDocument | null> {
    const call = textItemCalls.current();
    const dir = textItemStoreDir(scope, kind);
    if (isWorkEntry(scope)) await guardBotEntry(scope.workspaceId, [dir]);
    const file = join(dir, `${name}.md`);
    const guarded = isPathInside(dir, file);
    for (let attempt = 1; ; attempt += 1) {
      const before = guarded ? await fileVersion(file) : null;
      let response: WorkspaceNoteReadResponse;
      try {
        response = await legacyRead(scope, kind, name);
      } catch (error) {
        if (call && error instanceof Error) call.readError = error;
        if (isMissing(error)) return null;
        throw error;
      }
      if (call) call.read = response;
      let document: CoreWorkspaceTextItemDocument;
      try {
        document = {
          ...(await storedFile(kind, response.meta)),
          content: response.content,
        };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      if (before !== null && before === (await fileVersion(file)))
        return (await isStoredName(dir, name)) ? document : null;
      if (attempt === READ_ATTEMPTS)
        throw new Error(`The ${kind} changed while it was read.`);
    }
  },
  async save(scope, kind, input) {
    const call = textItemCalls.current();
    const legacy = claimLegacySave(call, scope, kind, input);
    const unclaimed = call?.legacySave;
    if (
      !legacy &&
      unclaimed?.standsIn &&
      unclaimed.kind === kind &&
      unclaimed.workspaceId === scope.workspaceId
    )
      throw new Error(`The ${kind} save did not match its request.`);
    const request: TextItemWrite = legacy
      ? {
          itemId: legacy.itemId,
          title: legacy.title,
          content: legacy.content,
        }
      : {
          itemId: input.name ?? undefined,
          title: input.title,
          content: input.content,
        };
    const saved = await saveCoworkItem(scope, kind, request);
    if (call && legacy) call.saved = saved;
    return saved.id;
  },
  admitWrite(scope, kind) {
    admitTextItemWrite(scope.workspaceId, kind);
  },
  async delete(scope, kind, name) {
    const dir = textItemStoreDir(scope, kind);
    const target = join(dir, `${name}.md`);
    if (!isPathInside(dir, target)) throw new Error(`Invalid ${kind} id`);
    await guardBotEntry(scope.workspaceId, [dir, target]);
    await rm(target, { force: true });
    await forgetItemDate(dir, name);
  },
};

export function createDesktopWorkspaceTextItemProviders(): CoreWorkspaceTextItemProviders {
  return createWorkspaceTextItemProviders(desktopWorkspaceTextItemsHost);
}
