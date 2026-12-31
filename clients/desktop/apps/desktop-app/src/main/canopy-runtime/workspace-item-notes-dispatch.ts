import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  decodeWorkspaceItemId,
  encodeWorkspaceItemId,
  workspaceItemRefMatches,
} from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import {
  createWorkspaceItemStoreLocks,
  type CoreWorkspaceTextItemKind,
} from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { workspaceTextItemsFolder } from '@canopy/core-runtime/node/workspace/workspace-text-item-paths';
import { CORE_WORKSPACE_ITEM_REPLAY_LIMIT } from '@canopy/core-runtime/node/workspace/workspace-items';
import { createAppError } from '@canopy/protocol/app-errors';
import { IpcAppErrorRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  type CanopyCallerDescriptor,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemListResult,
} from '@canopy/protocol/canopy-core';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type {
  WorkspaceItemOrigin,
  WorkspaceNoteItem,
  WorkspaceNoteReadResponse,
} from '@canopy/desktop-shared/types';
import { getDataDir } from '../lib/paths';
import { assertWritableScope } from '../lib/read-only-scope';
import { validateId } from '../lib/validation';
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
import { desktopWorkspaceItemScopeHost } from './core-workspace-items-adapter';
import {
  admitTextItemWrite,
  runTextItemsCall,
  type TextItemsCall,
} from './core-workspace-note-items-host';
import type { WorkspaceItemsDispatcher } from './workspace-item-attachments-dispatch';

const ID_LABEL: Record<CoreWorkspaceTextItemKind, string> = {
  note: 'noteId',
  prompt: 'promptId',
};

const WRITE_ATTEMPTS = 3;
const serializedWrites = createWorkspaceItemStoreLocks();

const interruptedCreates = new Map<string, string>();

function writeQueue<Result>(
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  return serializedWrites(JSON.stringify([kind, projectId]), operation);
}

function operationError(error: unknown): CanopyOperationError | null {
  return error instanceof CanopyOperationError ? error : null;
}

function hasCode(error: unknown, code: string): boolean {
  return operationError(error)?.payload.code === code;
}

function isRecoverable(error: unknown): boolean {
  const kind = operationError(error)?.payload.kind;
  return (
    kind === 'invalid_argument' ||
    kind === 'internal' ||
    kind === 'resource_exhausted'
  );
}

export function refusal(title: string, text: string): IpcAppErrorRejection {
  return new IpcAppErrorRejection(
    `Error: ${title} ${text}`,
    createAppError('input.not_accepted', {
      copy: { title, description: text },
      detail: { message: 'input.not_accepted' },
    }),
    undefined,
  );
}

function hostError(error: unknown): unknown {
  const runtimeCause = operationError(error)?.runtimeCause;
  return runtimeCause instanceof Error ? runtimeCause : error;
}

function workspaceTextItemId(
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
  name: string,
): string {
  const itemId = encodeWorkspaceItemId({
    kind,
    workspaceId: projectId,
    worktreeId: null,
    name,
  });
  if (itemId === null) throw new Error(`Invalid ${kind} id`);
  return itemId;
}

function readCaller(caller: CanopyCallerDescriptor): CanopyCallerDescriptor {
  return { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.read] };
}

function writeCaller(caller: CanopyCallerDescriptor): CanopyCallerDescriptor {
  return { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] };
}

function isCodeTextScope(projectId: string): boolean {
  try {
    return (
      desktopWorkspaceItemScopeHost.classify({
        workspaceId: projectId,
        worktreeId: null,
      }) === 'code'
    );
  } catch {
    return false;
  }
}

interface CodeItemProjection {
  readonly folder: string;
  storedNames(): Promise<readonly string[]>;
  worktreeNames(): Promise<ReadonlyMap<string, string>>;
}

function once<Value>(read: () => Promise<Value>): () => Promise<Value> {
  let pending: Promise<Value> | null = null;
  return () => (pending ??= read());
}

function codeItemProjection(
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
): CodeItemProjection {
  const folder = workspaceTextItemsFolder(getDataDir(), projectId, kind);
  if (folder === null) throw new Error(`Invalid ${kind} scope`);
  return {
    folder,
    storedNames: once(async () => {
      try {
        return (await readdir(folder))
          .filter((name) => name.endsWith('.md'))
          .map((name) => name.slice(0, -3));
      } catch {
        return [];
      }
    }),
    worktreeNames: once(async () => {
      try {
        const worktrees = await readWorkspaceWorktrees(projectId);
        return new Map(
          worktrees.map((worktree) => [
            worktree.uuid,
            worktreeNameOf(worktree),
          ]),
        );
      } catch {
        return new Map<string, string>();
      }
    }),
  };
}

async function legacyOrigin(
  origin: CoreWorkspaceItem['origin'],
  projection: CodeItemProjection,
): Promise<WorkspaceItemOrigin | undefined> {
  const { worktreeId, branchName, worktreeExists } = origin;
  if (
    worktreeId === undefined ||
    branchName === undefined ||
    worktreeExists === undefined
  )
    return undefined;
  const worktreeName = worktreeExists
    ? (await projection.worktreeNames()).get(worktreeId)
    : undefined;
  return {
    worktreeId,
    ...(worktreeName !== undefined ? { worktreeName } : {}),
    branchName,
    worktreeExists,
  };
}

async function codeTextItem(
  item: CoreWorkspaceItem,
  projection: CodeItemProjection,
): Promise<WorkspaceNoteItem | null> {
  const ref = decodeWorkspaceItemId(item.itemId);
  if (!ref) return null;
  const name =
    ref.key.form === 'name'
      ? ref.key.name
      : (await projection.storedNames()).find((candidate) =>
          workspaceItemRefMatches(ref, candidate),
        );
  if (name === undefined) return null;
  const origin = await legacyOrigin(item.origin, projection);
  return {
    id: name,
    revision: item.revision,
    title: item.title,
    absolutePath: join(projection.folder, `${name}.md`),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(origin !== undefined ? { origin } : {}),
  };
}

async function listCodeTextItems(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
): Promise<WorkspaceNoteItem[]> {
  const items: CoreWorkspaceItem[] = [];
  let cursor: string | null = null;
  do {
    const page: CoreWorkspaceItemListResult = await dispatcher.query(
      'core.workspace.item.list',
      {
        workspaceId: projectId,
        worktreeId: null,
        kinds: [kind],
        cursor,
        limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
      },
      { caller: readCaller(caller) },
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const projection = codeItemProjection(kind, projectId);
  const listed: WorkspaceNoteItem[] = [];
  for (const item of items) {
    const projected = await codeTextItem(item, projection);
    if (projected) listed.push(projected);
  }
  return listed;
}

export async function listTextItemsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: unknown,
): Promise<WorkspaceNoteItem[]> {
  validateId(projectId, 'projectId');
  if (isCodeTextScope(projectId))
    return listCodeTextItems(dispatcher, caller, kind, projectId);
  const call: TextItemsCall = {};
  try {
    await runTextItemsCall(call, () =>
      dispatcher.query(
        'core.workspace.item.list',
        {
          workspaceId: projectId,
          worktreeId: null,
          kinds: [kind],
          cursor: null,
          limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
        },
        { caller: readCaller(caller) },
      ),
    );
  } catch (error) {
    if (!call.listed || !isRecoverable(error)) throw hostError(error);
  }
  if (!call.listed) throw new Error(`The ${kind} list was not captured.`);
  return call.listed;
}

export async function readTextItemForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: unknown,
  name: unknown,
): Promise<WorkspaceNoteReadResponse> {
  validateId(projectId, 'projectId');
  validateId(name, ID_LABEL[kind]);
  const itemId = workspaceTextItemId(kind, projectId, name);
  if (isCodeTextScope(projectId)) {
    const item = await dispatcher.query(
      'core.workspace.item.get',
      { itemId },
      { caller: readCaller(caller) },
    );
    const meta = await codeTextItem(item, codeItemProjection(kind, projectId));
    if (!meta || item.content === null)
      throw new Error(`The ${kind} read was not captured.`);
    return { meta, content: item.content };
  }
  const call: TextItemsCall = {};
  try {
    await runTextItemsCall(call, () =>
      dispatcher.query(
        'core.workspace.item.get',
        { itemId },
        { caller: readCaller(caller) },
      ),
    );
  } catch (error) {
    if (call.readError) throw call.readError;
    const recovered =
      isRecoverable(error) || hasCode(error, 'core.workspace.item.notFound');
    if (!call.read || !recovered) throw hostError(error);
    call.read.meta.revision = undefined;
  }
  if (!call.read) throw new Error(`The ${kind} read was not captured.`);
  return call.read;
}

async function currentItem(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  itemId: string,
  mustBeRead: boolean,
): Promise<CoreWorkspaceItem | null> {
  try {
    return await dispatcher.query(
      'core.workspace.item.get',
      { itemId },
      { caller: readCaller(caller) },
    );
  } catch (error) {
    if (mustBeRead && !hasCode(error, 'core.workspace.item.notFound'))
      throw error;
    return null;
  }
}

async function currentCodeItem(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  itemId: string,
): Promise<CoreWorkspaceItem | null> {
  try {
    return await dispatcher.query(
      'core.workspace.item.get',
      { itemId },
      { caller: readCaller(caller) },
    );
  } catch (error) {
    if (hasCode(error, 'core.workspace.item.notFound')) return null;
    throw error;
  }
}

export interface TextItemSaveRequest {
  projectId: string;
  itemId?: string;
  expectedRevision?: number;
  title: string;
  content: string;
  originWorktreeId?: string;
}

function assertStillOpened(
  kind: CoreWorkspaceTextItemKind,
  current: CoreWorkspaceItem | null,
  request: TextItemSaveRequest,
): void {
  const { expectedRevision = current?.revision, title, content } = request;
  if (!current || current.revision === expectedRevision) return;
  if (current.content === content && current.title === title) return;
  throw refusal(
    `Couldn't save the ${kind} because it changed after you opened it.`,
    `Copy your text, then open the ${kind} again.`,
  );
}

const TITLE_MAX = 512;
const CONTENT_MAX = 2_000_000;

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function canonicalTitle(
  title: unknown,
  itemId: string | undefined,
  kind: CoreWorkspaceTextItemKind,
): string {
  return clamp(
    typeof title === 'string' && title !== '' ? title : (itemId ?? kind),
    TITLE_MAX,
  );
}

function canonicalContent(content: unknown): string {
  return typeof content === 'string' ? clamp(content, CONTENT_MAX) : '';
}

export async function saveTextItemForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  request: TextItemSaveRequest,
): Promise<WorkspaceNoteItem> {
  const { projectId, itemId: requestedId } = request;
  validateId(projectId, 'projectId');
  assertWritableScope(projectId);
  if (requestedId !== undefined) validateId(requestedId, ID_LABEL[kind]);
  if (request.originWorktreeId !== undefined)
    validateId(request.originWorktreeId, 'originWorktreeId');
  if (isCodeTextScope(projectId))
    return saveCodeTextItem(dispatcher, caller, kind, request);
  admitTextItemWrite(projectId, kind);
  const title = canonicalTitle(request.title, requestedId, kind);
  const content = canonicalContent(request.content);
  const saveOnce = async (): Promise<WorkspaceNoteItem> => {
    const current =
      requestedId === undefined
        ? null
        : await currentItem(
            dispatcher,
            caller,
            workspaceTextItemId(kind, projectId, requestedId),
            request.expectedRevision !== undefined,
          );
    assertStillOpened(kind, current, request);
    const call: TextItemsCall = {
      legacySave: {
        kind,
        workspaceId: projectId,
        itemId: requestedId,
        title: request.title,
        content: request.content,
        standsIn: title !== request.title || content !== request.content,
      },
    };
    try {
      await runTextItemsCall(call, () =>
        dispatcher.instruction(
          'core.workspace.item.upsert',
          {
            itemId: current?.itemId ?? null,
            workspaceId: projectId,
            worktreeId: null,
            kind,
            title,
            content,
            artifactId: null,
            expectedRevision: current?.revision ?? null,
            originWorktreeId: request.originWorktreeId ?? null,
          },
          {
            caller: writeCaller(caller),
            metadata: { idempotencyKey: randomUUID() },
          },
        ),
      );
    } catch (error) {
      if (!call.saved || !isRecoverable(error)) throw error;
    }
    if (!call.saved) throw new Error(`The ${kind} save was not captured.`);
    return call.saved;
  };
  return writeQueue(kind, projectId, async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await saveOnce();
      } catch (error) {
        const lost =
          hasCode(error, 'core.workspace.item.revisionConflict') ||
          hasCode(error, 'core.workspace.item.notFound');
        if (!lost || attempt === WRITE_ATTEMPTS) throw hostError(error);
      }
    }
  });
}

async function saveCodeTextItem(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  request: TextItemSaveRequest,
): Promise<WorkspaceNoteItem> {
  const { projectId, itemId: requestedId } = request;
  const title =
    typeof request.title === 'string' && request.title !== ''
      ? clamp(request.title, TITLE_MAX)
      : clamp((requestedId ?? kind).replace(/-/g, ' '), TITLE_MAX);
  const content = typeof request.content === 'string' ? request.content : '';
  if (content.length > CONTENT_MAX) {
    throw refusal(
      `Couldn't save the ${kind}.`,
      `Shorten the content to ${CONTENT_MAX.toLocaleString('en-US')} characters or fewer.`,
    );
  }
  const projection = codeItemProjection(kind, projectId);
  return writeQueue(kind, projectId, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const current =
        requestedId === undefined
          ? null
          : await currentCodeItem(
              dispatcher,
              caller,
              workspaceTextItemId(kind, projectId, requestedId),
            );
      assertStillOpened(kind, current, request);
      const draft =
        current === null
          ? createHash('sha256')
              .update(
                JSON.stringify([
                  caller.authorityId,
                  caller.principalId,
                  caller.clientInstanceId,
                  projectId,
                  kind,
                  requestedId,
                  title,
                  content,
                  request.originWorktreeId,
                ]),
              )
              .digest('hex')
          : null;
      const idempotencyKey =
        draft === null
          ? randomUUID()
          : (interruptedCreates.get(draft) ?? randomUUID());
      let saved: CoreWorkspaceItem;
      try {
        saved = await dispatcher.instruction(
          'core.workspace.item.upsert',
          {
            itemId: current?.itemId ?? null,
            workspaceId: projectId,
            worktreeId: null,
            kind,
            title,
            content,
            artifactId: null,
            expectedRevision: current?.revision ?? null,
            originWorktreeId: request.originWorktreeId ?? null,
          },
          {
            caller: writeCaller(caller),
            metadata: { idempotencyKey },
          },
        );
      } catch (error) {
        if (draft !== null) {
          interruptedCreates.set(draft, idempotencyKey);
          if (interruptedCreates.size > CORE_WORKSPACE_ITEM_REPLAY_LIMIT) {
            const oldest = interruptedCreates.keys().next();
            if (!oldest.done) interruptedCreates.delete(oldest.value);
          }
        }
        const lost =
          hasCode(error, 'core.workspace.item.revisionConflict') ||
          hasCode(error, 'core.workspace.item.notFound');
        if (!lost || attempt === WRITE_ATTEMPTS) throw error;
        continue;
      }
      const item = await codeTextItem(saved, projection);
      if (!item) throw new Error(`The ${kind} save was not captured.`);
      if (draft !== null) interruptedCreates.delete(draft);
      return item;
    }
  });
}

async function listedRevision(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
  itemId: string,
): Promise<number | null> {
  let cursor: string | null = null;
  do {
    const page: CoreWorkspaceItemListResult = await dispatcher.query(
      'core.workspace.item.list',
      {
        workspaceId: projectId,
        worktreeId: null,
        kinds: [kind],
        cursor,
        limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
      },
      { caller: readCaller(caller) },
    );
    const found = page.items.find((item) => item.itemId === itemId);
    if (found) return found.revision;
    cursor = page.nextCursor;
  } while (cursor !== null);
  return null;
}

async function revisionForDelete(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: string,
  itemId: string,
): Promise<number | null> {
  try {
    const item = await dispatcher.query(
      'core.workspace.item.get',
      { itemId },
      { caller: readCaller(caller) },
    );
    return item.revision;
  } catch (error) {
    if (hasCode(error, 'core.workspace.item.notFound')) return null;
    if (operationError(error)?.payload.kind !== 'resource_exhausted')
      throw hostError(error);
  }
  try {
    return await listedRevision(dispatcher, caller, kind, projectId, itemId);
  } catch (error) {
    throw hostError(error);
  }
}

export async function deleteTextItemForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  kind: CoreWorkspaceTextItemKind,
  projectId: unknown,
  name: unknown,
  assertCanRemove?: () => void,
  shownRevision?: number,
): Promise<void> {
  validateId(projectId, 'projectId');
  assertWritableScope(projectId);
  validateId(name, ID_LABEL[kind]);
  if (!isCodeTextScope(projectId)) admitTextItemWrite(projectId, kind);
  const itemId = workspaceTextItemId(kind, projectId, name);
  await writeQueue(kind, projectId, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const expectedRevision = await revisionForDelete(
        dispatcher,
        caller,
        kind,
        projectId,
        itemId,
      );
      if (expectedRevision === null) return;
      if ((shownRevision ?? expectedRevision) !== expectedRevision)
        throw refusal(
          `Couldn't delete the ${kind} because it changed after the list was loaded.`,
          `Open the ${kind} to check it, then delete it again.`,
        );
      assertCanRemove?.();
      try {
        await dispatcher.instruction(
          'core.workspace.item.delete',
          { itemId, expectedRevision },
          {
            caller: writeCaller(caller),
            metadata: { idempotencyKey: randomUUID() },
          },
        );
        return;
      } catch (error) {
        if (hasCode(error, 'core.workspace.item.notFound')) return;
        if (
          attempt < WRITE_ATTEMPTS &&
          hasCode(error, 'core.workspace.item.revisionConflict')
        )
          continue;
        throw hostError(error);
      }
    }
  });
}
