import type {
  SharedContainerDownloadTarget,
  SharedContainerUploadTarget,
} from '@canopy/protocol/shared-containers';
import {
  ciphertextLengthFor,
  createArtifactDecryptStream,
  createArtifactEncryptStream,
} from '@canopy/artifact-crypto';
import { mapSharedContainerStorageOperations } from '@/lib/gcp/object-storage';
import { getObjectStore } from '@/lib/object-storage';
import { isPreconditionFailure } from '@/lib/object-storage/errors';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { parseSharedContainerObjectKey } from './shared-container-object-key';
import { getSharedContainerSignedUrlTtlSeconds } from './shared-container-storage-config';

const PLAINTEXT_SHA256_METADATA_KEY = 'plaintext-sha256';
const CIPHERTEXT_SHA256_METADATA_KEY = 'ciphertext-sha256';
const ENCRYPTED_DATA_KEY_METADATA_KEY = 'encrypted-data-key';
const ENCRYPTION_KEY_VERSION_METADATA_KEY = 'encryption-key-version';

export class SharedContainerObjectVerificationError extends Error {
  constructor() {
    super('Shared-container artifact verification failed.');
    this.name = 'SharedContainerObjectVerificationError';
  }
}

export { mapSharedContainerStorageOperations };

export async function readSharedContainerArtifact(input: {
  objectKey: string;
  dataKey: Buffer;
  aad: string;
  maxPlaintextBytes: number;
}): Promise<Buffer> {
  if (!parseSharedContainerObjectKey(input.objectKey)) {
    throw new Error('Invalid shared-container object key.');
  }
  const source = await (
    await getObjectStore('shared-containers')
  ).createReadStream(input.objectKey);
  const plaintext: Buffer[] = [];
  let plaintextBytes = 0;
  const decryptStream = createArtifactDecryptStream(input.dataKey, input.aad);
  for await (const chunk of source.pipe(decryptStream)) {
    const bytes = Buffer.from(chunk);
    plaintextBytes += bytes.byteLength;
    if (plaintextBytes > input.maxPlaintextBytes) {
      throw new SharedContainerObjectVerificationError();
    }
    plaintext.push(bytes);
  }
  return Buffer.concat(plaintext);
}

async function verifyStoredObject(input: {
  objectKey: string;
  objectSizeBytes: bigint;
  contentHash: string;
}): Promise<VerifiedSharedContainerObject> {
  const head = await (
    await getObjectStore('shared-containers')
  ).head(input.objectKey);
  // The upload URL signs the plaintext SHA-256 declaration alongside the exact
  // ciphertext length. AEAD chunk tags authenticate stored bytes; recipients
  // decrypt, then verify this publisher declaration against the plaintext.
  if (
    !Number.isSafeInteger(head.sizeBytes) ||
    head.sizeBytes < 0 ||
    BigInt(head.sizeBytes) !== input.objectSizeBytes ||
    head.version.length === 0 ||
    head.metadata[PLAINTEXT_SHA256_METADATA_KEY] !== input.contentHash
  ) {
    throw new SharedContainerObjectVerificationError();
  }
  return { generation: head.version };
}

export interface SharedContainerUploadSigningInput {
  artifactId: string;
  objectKey: string;
  objectSizeBytes: bigint;
  contentHash: string;
}

export async function createSharedContainerUploadTargets(
  inputs: readonly SharedContainerUploadSigningInput[],
): Promise<Array<Omit<SharedContainerUploadTarget, 'key'>>> {
  const signedUrlTtlSeconds = getSharedContainerSignedUrlTtlSeconds();
  const store = await getObjectStore('shared-containers');
  const expiresAt = new Date(Date.now() + signedUrlTtlSeconds * 1000);
  return mapSharedContainerStorageOperations(inputs, async (input) => {
    if (!parseSharedContainerObjectKey(input.objectKey)) {
      throw new Error('Invalid shared-container object key.');
    }
    // Shipped desktops send exactly these two headers, on every backend:
    // `x-goog-meta-plaintext-sha256` stays the wire name off GCS too.
    const target = await store.createUploadTarget(input.objectKey, {
      contentLength: input.objectSizeBytes,
      metadata: { [PLAINTEXT_SHA256_METADATA_KEY]: input.contentHash },
      expiresAt,
    });
    return {
      artifactId: input.artifactId,
      target: {
        url: target.url,
        method: 'PUT' as const,
        headers: {
          'Content-Length': input.objectSizeBytes.toString(),
          'x-goog-meta-plaintext-sha256': input.contentHash,
        },
        expiresAt: expiresAt.toISOString(),
      },
    };
  });
}

export interface VerifiedSharedContainerObject {
  generation: string;
}

export async function verifySharedContainerObject(input: {
  objectKey: string;
  objectSizeBytes: bigint;
  contentHash: string;
}): Promise<VerifiedSharedContainerObject> {
  return verifyStoredObject(input);
}

export async function promoteSharedContainerObject(input: {
  stagedObjectKey: string;
  revisionObjectKey: string;
  generation: string;
  objectSizeBytes: bigint;
  contentHash: string;
}): Promise<void> {
  const store = await getObjectStore('shared-containers');
  try {
    await store.copyTo(input.stagedObjectKey, {
      toKey: input.revisionObjectKey,
      sourceVersion: input.generation,
      ifAbsent: true,
    });
  } catch (error) {
    if (!isPreconditionFailure(error)) throw error;
    // A prior ambiguous attempt may already have completed the copy. Accept it
    // only after verifying that the destination contains the expected bytes.
    await verifyStoredObject({
      objectKey: input.revisionObjectKey,
      objectSizeBytes: input.objectSizeBytes,
      contentHash: input.contentHash,
    });
  }
}

export async function writeSharedContainerManifest(input: {
  objectKey: string;
  manifest: unknown;
  dataKey: Buffer;
  aad: string;
  encryptedDataKey: string;
  encryptionKeyVersion: string;
}): Promise<{
  hash: string;
  objectSizeBytes: bigint;
  plaintextHash: string;
  plaintextSizeBytes: bigint;
  encryptedDataKey: string;
  encryptionKeyVersion: string;
}> {
  const contents = Buffer.from(JSON.stringify(input.manifest));
  const plaintextHash = `sha256:${createHash('sha256')
    .update(contents)
    .digest('hex')}`;
  const encryptStream = createArtifactEncryptStream(
    input.dataKey,
    input.aad,
    contents.byteLength,
  );
  const encryptedChunks: Buffer[] = [];
  for await (const chunk of Readable.from([contents]).pipe(encryptStream)) {
    encryptedChunks.push(Buffer.from(chunk));
  }
  const ciphertext = Buffer.concat(encryptedChunks);
  const metadata = {
    hash: `sha256:${createHash('sha256').update(ciphertext).digest('hex')}`,
    objectSizeBytes: BigInt(ciphertext.byteLength),
    plaintextHash,
    plaintextSizeBytes: BigInt(contents.byteLength),
    encryptedDataKey: input.encryptedDataKey,
    encryptionKeyVersion: input.encryptionKeyVersion,
  };
  const store = await getObjectStore('shared-containers');
  try {
    await store.put(input.objectKey, ciphertext, {
      contentType: 'application/octet-stream',
      metadata: {
        [PLAINTEXT_SHA256_METADATA_KEY]: plaintextHash,
        [CIPHERTEXT_SHA256_METADATA_KEY]: metadata.hash,
        [ENCRYPTED_DATA_KEY_METADATA_KEY]: input.encryptedDataKey,
        [ENCRYPTION_KEY_VERSION_METADATA_KEY]: input.encryptionKeyVersion,
      },
      ifAbsent: true,
    });
  } catch (error) {
    if (!isPreconditionFailure(error)) throw error;
    const existing = await store.head(input.objectKey);
    const customMetadata = existing.metadata;
    const expectedSize = ciphertextLengthFor(BigInt(contents.byteLength));
    if (
      !Number.isSafeInteger(existing.sizeBytes) ||
      existing.sizeBytes < 0 ||
      BigInt(existing.sizeBytes) !== expectedSize ||
      customMetadata[PLAINTEXT_SHA256_METADATA_KEY] !== plaintextHash ||
      typeof customMetadata[CIPHERTEXT_SHA256_METADATA_KEY] !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(
        customMetadata[CIPHERTEXT_SHA256_METADATA_KEY],
      ) ||
      typeof customMetadata[ENCRYPTED_DATA_KEY_METADATA_KEY] !== 'string' ||
      customMetadata[ENCRYPTED_DATA_KEY_METADATA_KEY].length === 0 ||
      typeof customMetadata[ENCRYPTION_KEY_VERSION_METADATA_KEY] !== 'string' ||
      customMetadata[ENCRYPTION_KEY_VERSION_METADATA_KEY].length === 0
    ) {
      throw new SharedContainerObjectVerificationError();
    }
    return {
      hash: customMetadata[CIPHERTEXT_SHA256_METADATA_KEY],
      objectSizeBytes: expectedSize,
      plaintextHash,
      plaintextSizeBytes: BigInt(contents.byteLength),
      encryptedDataKey: customMetadata[ENCRYPTED_DATA_KEY_METADATA_KEY],
      encryptionKeyVersion: customMetadata[ENCRYPTION_KEY_VERSION_METADATA_KEY],
    };
  }
  return metadata;
}

export async function createSharedContainerDownloadTargets(
  inputs: readonly { artifactId: string; objectKey: string }[],
): Promise<Array<Omit<SharedContainerDownloadTarget, 'key'>>> {
  const signedUrlTtlSeconds = getSharedContainerSignedUrlTtlSeconds();
  const store = await getObjectStore('shared-containers');
  const expiresAt = new Date(Date.now() + signedUrlTtlSeconds * 1000);
  return mapSharedContainerStorageOperations(inputs, async (input) => {
    if (!parseSharedContainerObjectKey(input.objectKey)) {
      throw new Error('Invalid shared-container object key.');
    }
    const { url } = await store.createDownloadTarget(input.objectKey, {
      expiresAt,
      disposition: 'attachment',
    });
    return {
      artifactId: input.artifactId,
      target: { url, expiresAt: expiresAt.toISOString() },
    };
  });
}

export async function deleteSharedContainerObject(
  objectKey: string,
): Promise<void> {
  if (!parseSharedContainerObjectKey(objectKey)) {
    throw new Error('Invalid shared-container object key.');
  }
  await (await getObjectStore('shared-containers')).delete(objectKey);
}
