// The `CWF1` record envelope for workflow assistant data (workflow assistant
// history plan, phase 01a): AES-256-GCM under one data key per purpose. Hosts
// own where the keys live; this module only seals and opens records.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Each purpose has its own key, so one key never seals two kinds of record. */
export type WorkflowKeyPurpose = 'transcript' | 'attachment' | 'metadata';

/**
 * Authenticated, unencrypted context. Holds only identifiers a reader knows
 * before it opens the record; `purpose` names the record kind.
 */
export interface WorkflowRecordAad {
  readonly purpose: string;
  readonly [field: string]: string | number;
}

export type WorkflowSealedStorageErrorCode =
  | 'secure_storage_unavailable'
  | 'key_file_invalid'
  /** The daemon's copy hit a seed conflict: its keys can't be trusted (CAN-10549). */
  | 'key_conflict'
  | 'envelope_invalid'
  | 'authentication_failed';

/**
 * Structurally execution-engine's `SecureStorageFailure`, which core-runtime
 * may not import. Never carries secret material.
 */
export interface WorkflowSecureStorageFailure {
  readonly version: 1;
  readonly code:
    | 'SECURE_STORAGE_WRITE_REFUSED'
    | 'SECURE_STORAGE_READ_UNAVAILABLE'
    | 'SECURE_STORAGE_PROBE_FAILED'
    | 'SECURE_STORAGE_ENCRYPT_FAILED'
    | 'SECURE_STORAGE_DECRYPT_FAILED';
  readonly operation: 'read' | 'write' | 'probe';
  readonly state: 'secure' | 'unknown' | 'unavailable' | 'locked';
  readonly backend: string | null;
  readonly retryable: boolean;
}

/**
 * Carries no plaintext and no key material. Readers in other modules match it
 * by `name`, so keep the name stable.
 */
export class WorkflowSealedStorageError extends Error {
  readonly code: WorkflowSealedStorageErrorCode;
  readonly secureStorageFailure: WorkflowSecureStorageFailure | null;

  constructor(
    code: WorkflowSealedStorageErrorCode,
    secureStorageFailure: WorkflowSecureStorageFailure | null = null,
  ) {
    super(`Workflow sealed storage failed: ${code}`);
    this.name = 'WorkflowSealedStorageError';
    this.code = code;
    this.secureStorageFailure = secureStorageFailure;
  }
}

/** The three data keys, each `WORKFLOW_RECORD_KEY_BYTES` long. */
export type WorkflowRecordKeys = Readonly<
  Record<WorkflowKeyPurpose, Uint8Array>
>;

export interface WorkflowRecordSealer {
  seal(
    purpose: WorkflowKeyPurpose,
    aad: WorkflowRecordAad,
    plaintext: Uint8Array | string,
  ): Buffer;
  /** Throws `WorkflowSealedStorageError` for a bad envelope or a failed tag. */
  open(
    purpose: WorkflowKeyPurpose,
    aad: WorkflowRecordAad,
    envelope: Uint8Array,
  ): Buffer;
}

export const WORKFLOW_RECORD_KEY_BYTES = 32;

// `CWF1` plus a NUL, so no text reader mistakes an envelope for a document.
const MAGIC = Buffer.from('CWF1\0', 'latin1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CIPHER = 'aes-256-gcm';
const AAD_VERSION = 1;

/** True when `bytes` starts like a sealed workflow envelope. */
export function isWorkflowSealedEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= MAGIC.byteLength + IV_BYTES + TAG_BYTES &&
    MAGIC.equals(bytes.subarray(0, MAGIC.byteLength))
  );
}

/** Sorted keys, so the same context always authenticates the same bytes. */
function encodeAad(aad: WorkflowRecordAad): Buffer {
  const fields: Record<string, string | number> = {
    ...aad,
    version: AAD_VERSION,
  };
  const ordered = Object.keys(fields)
    .sort()
    .map((key) => [key, fields[key]]);
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

function copyKey(key: Uint8Array): Buffer {
  if (key.byteLength !== WORKFLOW_RECORD_KEY_BYTES) {
    throw new RangeError(
      `Workflow record keys must be ${WORKFLOW_RECORD_KEY_BYTES} bytes`,
    );
  }
  return Buffer.from(key);
}

/** The key document's version, as `workflow-vault-keys-v1.bin` holds it. */
export const WORKFLOW_RECORD_KEY_DOCUMENT_VERSION = 1;

/** A decoded key document; the holder zero-fills the keys. */
export type WorkflowRecordKeyBuffers = Readonly<
  Record<WorkflowKeyPurpose, Buffer>
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only the canonical base64 of exactly one key. */
function decodeDocumentKey(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const key = Buffer.from(value, 'base64');
  if (
    key.byteLength === WORKFLOW_RECORD_KEY_BYTES &&
    key.toString('base64') === value
  )
    return key;
  key.fill(0);
  return null;
}

/**
 * The key document main's key file and the daemon's vault copy both hold:
 * `version: 1` and three canonical base64 keys. Throws `key_file_invalid`
 * for anything else. One decoder, so both holders agree on one state.
 */
export function decodeWorkflowRecordKeyDocument(
  document: string | Uint8Array,
): WorkflowRecordKeyBuffers {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      typeof document === 'string'
        ? document
        : Buffer.from(
            document.buffer,
            document.byteOffset,
            document.byteLength,
          ).toString('utf8'),
    );
  } catch {
    throw new WorkflowSealedStorageError('key_file_invalid');
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== WORKFLOW_RECORD_KEY_DOCUMENT_VERSION
  )
    throw new WorkflowSealedStorageError('key_file_invalid');
  const transcript = decodeDocumentKey(parsed.transcriptDekBase64);
  const attachment = decodeDocumentKey(parsed.attachmentDekBase64);
  const metadata = decodeDocumentKey(parsed.metadataDekBase64);
  if (!transcript || !attachment || !metadata) {
    for (const key of [transcript, attachment, metadata]) key?.fill(0);
    throw new WorkflowSealedStorageError('key_file_invalid');
  }
  return Object.freeze({ transcript, attachment, metadata });
}

/** The canonical document: the field order and encoding main writes. */
export function encodeWorkflowRecordKeyDocument(
  keys: WorkflowRecordKeys,
): string {
  const encode = (key: Uint8Array): string => {
    if (key.byteLength !== WORKFLOW_RECORD_KEY_BYTES)
      throw new WorkflowSealedStorageError('key_file_invalid');
    // A view, not a copy: no extra key buffer to zero-fill.
    return Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString(
      'base64',
    );
  };
  return JSON.stringify({
    version: WORKFLOW_RECORD_KEY_DOCUMENT_VERSION,
    transcriptDekBase64: encode(keys.transcript),
    attachmentDekBase64: encode(keys.attachment),
    metadataDekBase64: encode(keys.metadata),
  });
}

/** Copies the keys, so a caller reusing its buffers can't change them. */
export function createWorkflowRecordSealer(
  keys: WorkflowRecordKeys,
): WorkflowRecordSealer {
  const keyFor: Readonly<Record<WorkflowKeyPurpose, Buffer>> = Object.freeze({
    transcript: copyKey(keys.transcript),
    attachment: copyKey(keys.attachment),
    metadata: copyKey(keys.metadata),
  });

  const sealer: WorkflowRecordSealer = {
    seal(purpose, aad, plaintext) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(CIPHER, keyFor[purpose], iv, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(encodeAad(aad));
      const ciphertext = Buffer.concat([
        cipher.update(
          typeof plaintext === 'string'
            ? Buffer.from(plaintext, 'utf8')
            : plaintext,
        ),
        cipher.final(),
      ]);
      return Buffer.concat([MAGIC, iv, ciphertext, cipher.getAuthTag()]);
    },

    open(purpose, aad, envelope) {
      if (!isWorkflowSealedEnvelope(envelope)) {
        throw new WorkflowSealedStorageError('envelope_invalid');
      }
      const bytes = Buffer.from(
        envelope.buffer,
        envelope.byteOffset,
        envelope.byteLength,
      );
      const iv = bytes.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_BYTES);
      const tag = bytes.subarray(bytes.byteLength - TAG_BYTES);
      const ciphertext = bytes.subarray(
        MAGIC.byteLength + IV_BYTES,
        bytes.byteLength - TAG_BYTES,
      );
      const decipher = createDecipheriv(CIPHER, keyFor[purpose], iv, {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(encodeAad(aad));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        throw new WorkflowSealedStorageError('authentication_failed');
      }
    },
  };
  return Object.freeze(sealer);
}
