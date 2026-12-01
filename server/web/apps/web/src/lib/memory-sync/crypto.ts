import { createHash } from 'node:crypto';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
  getActiveKeyVersion,
  keyedHashHex,
  type EncryptionEnv,
  type EncryptSecretResult,
} from '@/lib/crypto/envelope-encryption';

/*
 * Memory sync content at rest (CAN-5183, contract section 6.3). Note bodies,
 * note metadata and document versions use the shared per-row envelope core;
 * each envelope's AAD binds it to its scope and record, so a ciphertext copied
 * to another scope, note or document version fails to decrypt. Digests beside
 * ciphertext are keyed HMACs of the SHA-256 content hash, pinned to the
 * envelope's key version, so a database-only copy cannot dictionary-match a
 * short note.
 */

const AAD_DOMAIN = 'memory-sync';
const CONTENT_DIGEST_CONTEXT = 'memory-sync/content';
const IMPORT_ORIGIN_DIGEST_CONTEXT = 'memory-sync/import-origin';
const COMMIT_REQUEST_DIGEST_CONTEXT = 'memory-sync/commit-request';

function aad(...fields: readonly (string | number)[]): string {
  return [AAD_DOMAIN, ...fields].join(AAD_FIELD_SEPARATOR);
}

export function memoryNoteBodyAad(scopeId: string, noteId: string): string {
  return aad('note-body', scopeId, noteId);
}

export function memoryNoteMetaAad(scopeId: string, noteId: string): string {
  return aad('note-meta', scopeId, noteId);
}

/**
 * Binds a document version to its scope, case-folded path and the revision
 * that added it. Version rows never change after insert, and that triple is
 * unique, so it is known before the row exists.
 */
export function memoryDocumentAad(
  scopeId: string,
  pathIdentity: string,
  revisionAdded: number,
): string {
  return aad('document', scopeId, pathIdentity, revisionAdded);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Keyed digest of a SHA-256 content hash, under the given key version. */
export function memoryContentDigest(
  contentHash: string,
  keyVersion: string,
  env: EncryptionEnv = process.env,
): string {
  return keyedHashHex(contentHash, CONTENT_DIGEST_CONTEXT, env, keyVersion);
}

export function memoryImportOriginDigest(
  originKey: string,
  keyVersion: string,
  env: EncryptionEnv = process.env,
): string {
  return keyedHashHex(originKey, IMPORT_ORIGIN_DIGEST_CONTEXT, env, keyVersion);
}

export interface MemoryRequestDigest {
  readonly digest: string;
  readonly keyVersion: string;
}

/** Keyed digest of a commit's canonical request, for idempotent replays. */
export function memoryCommitRequestDigest(
  canonicalRequest: string,
  env: EncryptionEnv = process.env,
  keyVersion: string = getActiveKeyVersion(env),
): MemoryRequestDigest {
  return {
    digest: keyedHashHex(
      canonicalRequest,
      COMMIT_REQUEST_DIGEST_CONTEXT,
      env,
      keyVersion,
    ),
    keyVersion,
  };
}

export interface SealedMemoryNote {
  readonly body: string;
  readonly meta: string;
  readonly keyVersion: string;
  readonly contentDigest: string;
  readonly importOriginDigest: string | null;
  readonly bodyBytes: number;
}

export interface MemoryNoteSealInput {
  readonly scopeId: string;
  readonly noteId: string;
  readonly body: string;
  readonly meta: string;
  readonly contentHash: string;
  readonly importOriginKey: string | null;
}

export function sealMemoryNote(
  input: MemoryNoteSealInput,
  env: EncryptionEnv = process.env,
): SealedMemoryNote {
  const body = encryptSecret(
    input.body,
    memoryNoteBodyAad(input.scopeId, input.noteId),
    env,
  );
  const meta = encryptSecret(
    input.meta,
    memoryNoteMetaAad(input.scopeId, input.noteId),
    env,
  );
  if (meta.keyVersion !== body.keyVersion) {
    throw new Error('The encryption key version changed while sealing a note');
  }
  return {
    body: body.envelope,
    meta: meta.envelope,
    keyVersion: body.keyVersion,
    contentDigest: memoryContentDigest(input.contentHash, body.keyVersion, env),
    importOriginDigest:
      input.importOriginKey === null
        ? null
        : memoryImportOriginDigest(input.importOriginKey, body.keyVersion, env),
    bodyBytes: utf8Bytes(input.body),
  };
}

export interface MemoryNoteEnvelope {
  readonly scopeId: string;
  readonly noteId: string;
  readonly bodyEncrypted: string;
  readonly metaEncrypted: string;
  readonly keyVersion: string;
}

export interface OpenedMemoryNote {
  readonly body: string;
  readonly meta: string;
}

export function openMemoryNote(
  envelope: MemoryNoteEnvelope,
  env: EncryptionEnv = process.env,
): OpenedMemoryNote {
  return {
    body: decryptSecret(
      envelope.bodyEncrypted,
      envelope.keyVersion,
      memoryNoteBodyAad(envelope.scopeId, envelope.noteId),
      env,
    ),
    meta: decryptSecret(
      envelope.metaEncrypted,
      envelope.keyVersion,
      memoryNoteMetaAad(envelope.scopeId, envelope.noteId),
      env,
    ),
  };
}

export interface SealedMemoryDocument extends EncryptSecretResult {
  readonly contentDigest: string;
  readonly contentBytes: number;
}

export function sealMemoryDocument(
  scopeId: string,
  pathIdentity: string,
  revisionAdded: number,
  content: string,
  env: EncryptionEnv = process.env,
): SealedMemoryDocument {
  const sealed = encryptSecret(
    content,
    memoryDocumentAad(scopeId, pathIdentity, revisionAdded),
    env,
  );
  return {
    ...sealed,
    contentDigest: memoryContentDigest(
      sha256Hex(content),
      sealed.keyVersion,
      env,
    ),
    contentBytes: utf8Bytes(content),
  };
}

export interface MemoryDocumentEnvelope {
  readonly scopeId: string;
  readonly pathIdentity: string;
  readonly revisionAdded: number;
  readonly contentEncrypted: string;
  readonly keyVersion: string;
}

export function openMemoryDocument(
  envelope: MemoryDocumentEnvelope,
  env: EncryptionEnv = process.env,
): string {
  return decryptSecret(
    envelope.contentEncrypted,
    envelope.keyVersion,
    memoryDocumentAad(
      envelope.scopeId,
      envelope.pathIdentity,
      envelope.revisionAdded,
    ),
    env,
  );
}
