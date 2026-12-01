import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ARTIFACT_CRYPTO_CHUNK_SIZE_BYTES,
  ARTIFACT_CRYPTO_SCHEME,
  ciphertextLengthFor,
  createArtifactDecryptStream,
  createArtifactEncryptStream,
} from '@canopy/artifact-crypto';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { getObjectStore, type ObjectStore } from '@/lib/object-storage';
import { isNotFound, isPreconditionFailure } from '@/lib/object-storage/errors';

/**
 * Shared artifact objects (CAN-8016, docs/web-shared-container-storage.md):
 * one encrypted object per upload in the `shared-containers` object store
 * (docs/web-object-storage.md), on every storage backend, at
 * `artifacts/<uploadExternalId>`, never moved. A revision copies its upload's
 * key and wrapped data key at commit, so commit changes only the database.
 * The key carries no owner, so an audience change moves nothing.
 *
 * The server encrypts on upload and decrypts on read. No client ever
 * receives a signed URL, an object key or a data key. Everything a read
 * needs (the AAD's upload id included) comes from the revision row and its
 * key, never from the upload row, which GC deletes after commit.
 */

const OBJECT_KEY =
  /^artifacts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UPLOAD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATA_KEY_BYTES = 32;

/** The object could not be read: missing, or its ciphertext failed authentication. */
export class SharedArtifactObjectUnreadableError extends Error {
  constructor(readonly reason: 'missing' | 'corrupt') {
    super(`Shared artifact object is ${reason}.`);
    this.name = 'SharedArtifactObjectUnreadableError';
  }
}

/** The upload id an artifact object key names, or null for any other key. */
export function parseSharedArtifactObjectKey(key: string): string | null {
  return OBJECT_KEY.exec(key)?.[1] ?? null;
}

export function isSharedArtifactObjectKey(key: string): boolean {
  return parseSharedArtifactObjectKey(key) !== null;
}

/** The object key for an upload; refuses anything but a lower-case UUID. */
export function sharedArtifactObjectKey(uploadExternalId: string): string {
  if (!UPLOAD_ID.test(uploadExternalId))
    throw new Error('Invalid shared artifact upload id.');
  return `artifacts/${uploadExternalId}`;
}

function aadFor(objectKey: string): string {
  const uploadId = parseSharedArtifactObjectKey(objectKey);
  if (uploadId === null) throw new Error('Invalid shared artifact object key.');
  return ['shared-artifact', ARTIFACT_CRYPTO_SCHEME, uploadId].join(
    AAD_FIELD_SEPARATOR,
  );
}

export interface SharedArtifactDataKey {
  readonly dataKey: Buffer;
  readonly encryptedDataKey: string;
  readonly encryptionKeyVersion: string;
}

/** A fresh 32-byte data key, wrapped for the object's AAD. */
export function createSharedArtifactDataKey(
  objectKey: string,
): SharedArtifactDataKey {
  const dataKey = randomBytes(DATA_KEY_BYTES);
  // The envelope helper is UTF-8 based; base64 round-trips every key.
  const wrapped = encryptSecret(dataKey.toString('base64'), aadFor(objectKey));
  return {
    dataKey,
    encryptedDataKey: wrapped.envelope,
    encryptionKeyVersion: wrapped.keyVersion,
  };
}

/** Unwraps a stored data key; throws when the envelope or AAD does not match. */
export function unwrapSharedArtifactDataKey(input: {
  readonly objectKey: string;
  readonly encryptedDataKey: string;
  readonly encryptionKeyVersion: string;
}): Buffer {
  const encoded = decryptSecret(
    input.encryptedDataKey,
    input.encryptionKeyVersion,
    aadFor(input.objectKey),
  );
  const dataKey = Buffer.from(encoded, 'base64');
  if (
    dataKey.byteLength !== DATA_KEY_BYTES ||
    dataKey.toString('base64') !== encoded
  ) {
    throw new Error('Malformed shared artifact data key.');
  }
  return dataKey;
}

/** The store artifacts live in; refuses any key but `artifacts/<uuid>`. */
async function artifactStore(objectKey: string): Promise<ObjectStore> {
  if (!isSharedArtifactObjectKey(objectKey))
    throw new Error('Invalid shared artifact object key.');
  return getObjectStore('shared-containers');
}

/** Views of `plaintext` one crypto chunk long, copying nothing. */
function* plaintextChunks(plaintext: Buffer): Generator<Buffer> {
  for (
    let offset = 0;
    offset < plaintext.byteLength;
    offset += ARTIFACT_CRYPTO_CHUNK_SIZE_BYTES
  )
    yield plaintext.subarray(offset, offset + ARTIFACT_CRYPTO_CHUNK_SIZE_BYTES);
}

/**
 * Encrypts `plaintext` and writes it create-only. An existing object means
 * another request already wrote the same verified plaintext under the same
 * claimed key, so it counts as written.
 */
export async function writeSharedArtifactObject(input: {
  readonly objectKey: string;
  readonly plaintext: Buffer;
  readonly dataKey: Buffer;
}): Promise<void> {
  const encrypt = createArtifactEncryptStream(
    input.dataKey,
    aadFor(input.objectKey),
    input.plaintext.byteLength,
  );
  // One buffer of the known ciphertext length, filled in place: an upload
  // holds its plaintext and ciphertext once each, never a chunk list and a
  // joined copy as well.
  const ciphertext = Buffer.alloc(
    ciphertextLengthFor(input.plaintext.byteLength),
  );
  let written = 0;
  // Fed one crypto chunk at a time: a single whole-plaintext chunk makes the
  // cipher push every encrypted chunk before the copy below drains any, a
  // second ciphertext's worth of memory (CAN-8014).
  for await (const chunk of Readable.from(
    plaintextChunks(input.plaintext),
  ).pipe(encrypt)) {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (written + bytes.byteLength > ciphertext.byteLength)
      throw new Error('Shared artifact ciphertext exceeds its length.');
    bytes.copy(ciphertext, written);
    written += bytes.byteLength;
  }
  if (written !== ciphertext.byteLength)
    throw new Error('Shared artifact ciphertext is shorter than its length.');
  const store = await artifactStore(input.objectKey);
  try {
    await store.put(input.objectKey, ciphertext, {
      contentType: 'application/octet-stream',
      ifAbsent: true,
    });
  } catch (error) {
    if (!isPreconditionFailure(error)) throw error;
  }
}

/**
 * Reads and fully decrypts a revision's object, verifying every chunk and the
 * authenticated length before returning, so no unauthenticated plaintext ever
 * leaves. `byteLength` is the revision's length and the plaintext cap.
 */
export async function readSharedArtifactObject(input: {
  readonly objectKey: string;
  readonly encryptedDataKey: string;
  readonly encryptionKeyVersion: string;
  readonly byteLength: number;
  readonly sha256: string;
}): Promise<Buffer<ArrayBuffer>> {
  const dataKey = unwrapSharedArtifactDataKey(input);
  const store = await artifactStore(input.objectKey);
  // One buffer of the revision's length, filled in place and hashed as it
  // fills: the plaintext is held once, not once per chunk and again joined.
  const plaintext = Buffer.alloc(input.byteLength);
  const hash = createHash('sha256');
  let total = 0;
  let source: Readable | undefined;
  try {
    // A missing object rejects here on `local` and `s3`, and errors the
    // stream on `gcs`.
    source = await store.createReadStream(input.objectKey);
    // Created once the source is open, so nothing is left unconsumed when
    // the open rejects.
    const decrypt = createArtifactDecryptStream(
      dataKey,
      aadFor(input.objectKey),
    );
    // `pipe` does not forward a source error, so a missing object would leave
    // the read waiting forever; hand it to the decrypt stream instead.
    source.on('error', (error) => decrypt.destroy(error));
    for await (const chunk of source.pipe(decrypt)) {
      const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + bytes.byteLength > input.byteLength)
        throw new SharedArtifactObjectUnreadableError('corrupt');
      bytes.copy(plaintext, total);
      hash.update(bytes);
      total += bytes.byteLength;
    }
  } catch (error) {
    if (error instanceof SharedArtifactObjectUnreadableError) throw error;
    if (isNotFound(error))
      throw new SharedArtifactObjectUnreadableError('missing');
    throw error;
  } finally {
    // `pipe` never closes the source when the read stops early, which would
    // leave the storage response open until its socket times out.
    source?.destroy();
  }
  if (total !== input.byteLength || hash.digest('hex') !== input.sha256) {
    throw new SharedArtifactObjectUnreadableError('corrupt');
  }
  return plaintext;
}

/** Deletes an artifact object; a missing object is already deleted. */
export async function deleteSharedArtifactObject(
  objectKey: string,
): Promise<void> {
  await (await artifactStore(objectKey)).delete(objectKey);
}
