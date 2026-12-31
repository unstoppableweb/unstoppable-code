import { createHash } from 'node:crypto';
import {
  CORE_WORKSPACE_ITEM_KINDS,
  type CoreWorkspaceItemKind,
} from '@canopy/protocol/canopy-core';

export interface CoreWorkspaceItemScope {
  readonly workspaceId: string;
  readonly worktreeId: string | null;
}

export type CoreWorkspaceItemKey =
  | { readonly form: 'name'; readonly name: string }
  | { readonly form: 'digest'; readonly digest: string };

export interface CoreWorkspaceItemRef extends CoreWorkspaceItemScope {
  readonly kind: CoreWorkspaceItemKind;
  readonly key: CoreWorkspaceItemKey;
  readonly exactWorkspace?: true;
  readonly generation?: string;
}

export interface CoreWorkspaceItemExactBinding {
  readonly exactWorkspace?: boolean;
  readonly generation?: string;
}

export const CORE_WORKSPACE_ITEM_ID_MAX_LENGTH = 512;
const GENERATION_PATTERN = /^[0-9a-f]{16}$/;
const DIGEST_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isKind(value: string): value is CoreWorkspaceItemKind {
  return CORE_WORKSPACE_ITEM_KINDS.some((kind) => kind === value);
}

export function isWorkspaceItemName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

export function workspaceItemNameDigest(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('base64url');
}

function decodePart(part: string): string | null {
  try {
    const value = decodeURIComponent(part);
    return encodeURIComponent(value) === part ? value : null;
  } catch {
    return null;
  }
}

function scopePrefix(
  kind: CoreWorkspaceItemKind,
  scope: CoreWorkspaceItemScope & CoreWorkspaceItemExactBinding,
): string {
  const ex = scope.exactWorkspace ? '=' : '';
  const suffix = scope.exactWorkspace
    ? `@${scope.generation ?? ''}`
    : scope.worktreeId === null
      ? ''
      : `@${encodeURIComponent(scope.worktreeId)}`;
  return `${kind}:${ex}${encodeURIComponent(scope.workspaceId)}${suffix}:`;
}

type CoreWorkspaceItemIdInput = CoreWorkspaceItemScope &
  CoreWorkspaceItemExactBinding & {
    readonly kind: CoreWorkspaceItemKind;
    readonly name: string;
  };

const badScope = (i: CoreWorkspaceItemIdInput): boolean =>
  !i.workspaceId ||
  i.worktreeId === '' ||
  Boolean(
    i.exactWorkspace &&
    (i.kind !== 'attachment' ||
      i.worktreeId ||
      !GENERATION_PATTERN.test(i.generation ?? '')),
  );

function encodeName(name: string): string | null {
  try {
    return encodeURIComponent(name);
  } catch {
    return null;
  }
}

function digestedId(input: CoreWorkspaceItemIdInput): string | null {
  const digested = `${scopePrefix(input.kind, input)}#${workspaceItemNameDigest(input.name)}`;
  return digested.length <= CORE_WORKSPACE_ITEM_ID_MAX_LENGTH ? digested : null;
}

export function encodeWorkspaceItemId(
  input: CoreWorkspaceItemIdInput,
): string | null {
  if (badScope(input)) return null;
  const encoded = isWorkspaceItemName(input.name)
    ? encodeName(input.name)
    : null;
  if (encoded === null) return null;
  const named = `${scopePrefix(input.kind, input)}${encoded}`;
  if (named.length <= CORE_WORKSPACE_ITEM_ID_MAX_LENGTH) return named;
  return digestedId(input);
}

export function encodeStoredWorkspaceItemId(
  input: CoreWorkspaceItemIdInput,
): string | null {
  if (badScope(input)) return null;
  if (input.name === '' || input.name === '.' || input.name === '..')
    return null;
  return encodeWorkspaceItemId(input) ?? digestedId(input);
}

export function decodeWorkspaceItemId(
  itemId: string,
): CoreWorkspaceItemRef | null {
  if (itemId.length > CORE_WORKSPACE_ITEM_ID_MAX_LENGTH) return null;
  const parts = itemId.split(':');
  if (parts.length !== 3) return null;
  const [kind, scopePart, keyPart] = parts;
  if (!isKind(kind)) return null;
  const scopeParts = scopePart.split('@');
  if (scopeParts.length > 2 || scopeParts.some((part) => part === ''))
    return null;
  const [w0, w1] = scopeParts;
  const ex = (kind === 'attachment' && w0[0] === '=') || undefined;
  const generation = ex ? w1 : undefined;
  if (ex && !GENERATION_PATTERN.test(generation ?? '')) return null;
  const workspaceId = decodePart(ex ? w0.slice(1) : w0);
  const worktreeId = w1 && !ex ? decodePart(w1) : null;
  if (!workspaceId || (scopeParts.length === 2 && !ex && worktreeId === null))
    return null;
  let key: CoreWorkspaceItemKey;
  if (keyPart.startsWith('#')) {
    const digest = keyPart.slice(1);
    if (!DIGEST_PATTERN.test(digest)) return null;
    key = { form: 'digest', digest };
  } else {
    const name = decodePart(keyPart);
    if (name === null || !isWorkspaceItemName(name)) return null;
    const check = {
      kind,
      workspaceId,
      worktreeId,
      name,
      exactWorkspace: ex,
      generation,
    };
    if (encodeWorkspaceItemId(check) !== itemId) return null;
    key = { form: 'name', name };
  }
  const ref = { kind, workspaceId, worktreeId, key };
  return ex ? { ...ref, exactWorkspace: ex, generation } : ref;
}

export function workspaceItemKeyMatches(
  key: CoreWorkspaceItemKey,
  name: string,
): boolean {
  return key.form === 'name'
    ? key.name === name
    : key.digest === workspaceItemNameDigest(name);
}

export function workspaceItemRefMatches(
  ref: CoreWorkspaceItemRef,
  name: string,
): boolean {
  if (!workspaceItemKeyMatches(ref.key, name)) return false;
  const id = encodeStoredWorkspaceItemId({
    kind: ref.kind,
    workspaceId: ref.workspaceId,
    worktreeId: ref.worktreeId,
    name,
    exactWorkspace: ref.exactWorkspace,
    generation: ref.generation,
  });
  if (id === null) return false;
  const digested = id.charAt(scopePrefix(ref.kind, ref).length) === '#';
  return digested === (ref.key.form === 'digest');
}

export function isAddressableWorkspaceItemScope(
  scope: CoreWorkspaceItemScope,
  kind: CoreWorkspaceItemKind,
): boolean {
  return (
    `${scopePrefix(kind, scope)}#${'k'.repeat(43)}`.length <=
    CORE_WORKSPACE_ITEM_ID_MAX_LENGTH
  );
}
