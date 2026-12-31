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

const OBJECT_KEY =
  /^artifacts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UPLOAD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATA_KEY_BYTES = 32;

export class SharedArtifactObjectUnreadableError extends Error {
  constructor(readonly reason: 'missing' | 'corrupt') {
    super(`Shared artifact object is ${reason}.`);
    this.name = 'SharedArtifactObjectUnreadableError';
  }
}

export function parseSharedArtifactObjectKey(key: string): string | null {
  return OBJECT_KEY.exec(key)?.[1] ?? null;
}

export function isSharedArtifactObjectKey(key: string): boolean {
  return parseSharedArtifactObjectKey(key) !== null;
}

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

export function createSharedArtifactDataKey(
  objectKey: string,
): SharedArtifactDataKey {
  const dataKey = randomBytes(DATA_KEY_BYTES);
  const wrapped = encryptSecret(dataKey.toString('base64'), aadFor(objectKey));
  return {
    dataKey,
    encryptedDataKey: wrapped.envelope,
    encryptionKeyVersion: wrapped.keyVersion,
  };
}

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

async function artifactStore(objectKey: string): Promise<ObjectStore> {
  if (!isSharedArtifactObjectKey(objectKey))
    throw new Error('Invalid shared artifact object key.');
  return getObjectStore('shared-containers');
}

function* plaintextChunks(plaintext: Buffer): Generator<Buffer> {
  for (
    let offset = 0;
    offset < plaintext.byteLength;
    offset += ARTIFACT_CRYPTO_CHUNK_SIZE_BYTES
  )
    yield plaintext.subarray(offset, offset + ARTIFACT_CRYPTO_CHUNK_SIZE_BYTES);
}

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
  const ciphertext = Buffer.alloc(
    ciphertextLengthFor(input.plaintext.byteLength),
  );
  let written = 0;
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

export async function readSharedArtifactObject(input: {
  readonly objectKey: string;
  readonly encryptedDataKey: string;
  readonly encryptionKeyVersion: string;
  readonly byteLength: number;
  readonly sha256: string;
}): Promise<Buffer<ArrayBuffer>> {
  const dataKey = unwrapSharedArtifactDataKey(input);
  const store = await artifactStore(input.objectKey);
  const plaintext = Buffer.alloc(input.byteLength);
  const hash = createHash('sha256');
  let total = 0;
  let source: Readable | undefined;
  try {
    source = await store.createReadStream(input.objectKey);
    const decrypt = createArtifactDecryptStream(
      dataKey,
      aadFor(input.objectKey),
    );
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
    source?.destroy();
  }
  if (total !== input.byteLength || hash.digest('hex') !== input.sha256) {
    throw new SharedArtifactObjectUnreadableError('corrupt');
  }
  return plaintext;
}

export async function deleteSharedArtifactObject(
  objectKey: string,
): Promise<void> {
  await (await artifactStore(objectKey)).delete(objectKey);
}
