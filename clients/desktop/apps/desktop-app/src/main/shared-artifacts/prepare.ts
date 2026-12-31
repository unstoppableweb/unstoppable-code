import { createHash } from 'node:crypto';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  isSharedArtifactMediaTypeForKind,
  type SharedArtifactKind,
} from '@canopy/protocol/shared-artifacts';
import { SHARED_ARTIFACT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { AGENT_VISUAL_STRIPPED_HTTP_EQUIV } from '@canopy/ui-shared/lib/agent-visual-html';
import { stripHttpEquivMetaTags } from '@canopy/ui-shared/lib/strip-http-equiv-meta';
import { validateId, validateMessageAnchorId } from '../lib/validation';
import {
  findSharedArtifactVisual,
  readSharedArtifactVisual,
} from './chat-visuals';
import { sharedArtifactFailure } from './hosted-client';

/**
 * Chat visual shared artifact preparation and source-index helpers in main
 * (CAN-8018, CAN-9907). Workspace file and site folder resolution, preparation,
 * and `<title>` reads run in `core-daemon` via `worker.sharedArtifact.source.*`;
 * this module retains only `chatVisual` preparation (backed by
 * `core.chat.visual.read`), title clamping, and source-index key decoding.
 *
 * Preparation is for correctness and defense in depth (`http-equiv` meta
 * stripping), not a trust boundary: the server stores what it is sent and the
 * viewer's sandbox is what keeps HTML inert.
 */

/** Where an entry for this source lives in the source index. */
export interface ResolvedSharedArtifactSource {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly sourceKey: string;
  /** The kind the source would publish as, known before reading it. */
  readonly kind: SharedArtifactKind;
}

export interface PreparedSharedArtifact {
  readonly kind: SharedArtifactKind;
  /** Bare lower-case type, accepted for `kind`. */
  readonly mediaType: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  /**
   * A site's entry page as prepared, for its poster (CAN-8231). Never sent:
   * the poster is captured from it in main.
   */
  readonly posterHtml?: string;
}

const unsupported = (): Error =>
  sharedArtifactFailure(
    'invalid_argument',
    SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
  );
const tooLarge = (): Error =>
  sharedArtifactFailure(
    'failed_precondition',
    SHARED_ARTIFACT_ERROR_CODES.tooLarge,
  );

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function finish(
  kind: SharedArtifactKind,
  mediaType: string,
  bytes: Buffer,
): PreparedSharedArtifact {
  if (bytes.byteLength < 1) throw unsupported();
  if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
  if (!isSharedArtifactMediaTypeForKind(kind, mediaType)) throw unsupported();
  return { kind, mediaType, bytes, sha256: sha256(bytes) };
}

function stripMeta(html: string): Buffer {
  return Buffer.from(
    stripHttpEquivMetaTags(html, AGENT_VISUAL_STRIPPED_HTTP_EQUIV),
    'utf8',
  );
}

/** A title within the protocol's bound, or undefined when nothing is left. */
export function sharedArtifactDefaultTitle(name: string): string | undefined {
  const bounded = name.trim().slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH);
  // The bound counts UTF-16 units; never keep half of a surrogate pair.
  const trimmed = bounded.replace(/[\uD800-\uDBFF]$/u, '').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------- chat visual

type ChatVisualSource = Extract<SharedArtifactSource, { type: 'chatVisual' }>;

/** Runs the shared id validators, refusing as `invalid_argument`. */
function validated(check: () => void): void {
  try {
    check();
  } catch {
    throw sharedArtifactFailure('invalid_argument');
  }
}

function validateChatVisualSource(source: ChatVisualSource): void {
  validated(() => {
    validateId(source.projectId, 'projectId');
    validateId(source.worktreeId, 'worktreeId');
    validateId(source.chatId, 'chatId');
    validateMessageAnchorId(source.messageId, 'messageId');
    validateMessageAnchorId(source.toolUseId, 'toolUseId');
  });
  // Another person's shared folder is not this person's to publish.
  if (source.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw unsupported();
}

/** Raw bytes per read; the visual read port takes at most 1 MiB at a time. */
const VISUAL_READ_CHUNK = 1024 * 1024;

async function prepareChatVisual(
  source: ChatVisualSource,
): Promise<PreparedSharedArtifact> {
  const scope = { projectId: source.projectId, worktreeId: source.worktreeId };
  const found = await findSharedArtifactVisual(scope, source.chatId, {
    messageId: source.messageId,
    toolUseId: source.toolUseId,
  });
  if (!found) throw sharedArtifactFailure('not_found');
  const { reference } = found;
  // Stripping only shrinks the document, so refuse before reading it.
  if (reference.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < reference.byteLength) {
    let read: Buffer;
    try {
      read = await readSharedArtifactVisual({
        scope,
        chatId: source.chatId,
        visual: found,
        offset,
        limit: Math.min(VISUAL_READ_CHUNK, reference.byteLength - offset),
      });
    } catch {
      throw sharedArtifactFailure('unavailable');
    }
    if (read.byteLength < 1) throw sharedArtifactFailure('unavailable');
    chunks.push(read);
    offset += read.byteLength;
  }
  const stored = Buffer.concat(chunks, offset);
  if (sha256(stored) !== reference.sha256)
    throw sharedArtifactFailure('unavailable');
  const html = decodeUtf8(stored);
  if (html === undefined) throw unsupported();
  // Images were inlined when the visual was shown (at most 4 MiB).
  return finish('html', 'text/html', stripMeta(html));
}

// ---------------------------------------------------------------------- entry

/**
 * Validates and resolves a chat visual locator without reading its content:
 * the source index key and the kind it publishes as. Throws a typed failure.
 */
export function resolveSharedArtifactSource(
  source: ChatVisualSource,
): Promise<ResolvedSharedArtifactSource> {
  return Promise.resolve().then(() => {
    validateChatVisualSource(source);
    return {
      scope: { projectId: source.projectId, worktreeId: source.worktreeId },
      sourceKey: JSON.stringify([
        'chatVisual',
        source.chatId,
        source.messageId,
        source.toolUseId,
      ]),
      kind: 'html',
    };
  });
}

/**
 * The locator a source index key was made from (CAN-8227): the inverse of
 * `resolveSharedArtifactSource`'s `sourceKey`, with the key's root as the
 * file root hint. Null for a key it doesn't recognize. The locator is
 * resolved and checked again when it is published, like any other.
 */
export function sharedArtifactSourceFromIndexKey(
  scope: { readonly projectId: string; readonly worktreeId: string },
  sourceKey: string,
): SharedArtifactSource | null {
  let parts: unknown;
  try {
    parts = JSON.parse(sourceKey);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parts) ||
    !parts.every((part): part is string => typeof part === 'string')
  )
    return null;
  const { projectId, worktreeId } = scope;
  const [type, ...rest] = parts;
  if (type === 'chatVisual' && rest.length === 3) {
    const [chatId = '', messageId = '', toolUseId = ''] = rest;
    return {
      type: 'chatVisual',
      projectId,
      worktreeId,
      chatId,
      messageId,
      toolUseId,
    };
  }
  if (
    (type === 'workspaceFile' || type === 'workspaceFolder') &&
    rest.length === 2
  ) {
    const [repoId = '', relativePath = ''] = rest;
    return { type, projectId, worktreeId, repoId, relativePath };
  }
  return null;
}

/** Reads a chat visual source once and prepares it for upload. Throws a typed failure. */
export async function prepareSharedArtifactSource(
  source: ChatVisualSource,
): Promise<PreparedSharedArtifact> {
  validateChatVisualSource(source);
  return prepareChatVisual(source);
}
