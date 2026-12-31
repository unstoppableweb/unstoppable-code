import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type {
  CloudIntegrationCredentialKind as StoredCredentialKind,
  Prisma,
} from '../../../generated/client';

export type CloudIntegrationCredentialKind =
  | 'linear.apiToken'
  | 'jira.apiToken';

export interface SealedCloudIntegrationCredential {
  readonly secretEnc: string;
  readonly keyVersion: string;
}

export interface CloudIntegrationCredentialStore {
  read(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
  ): Promise<SealedCloudIntegrationCredential | null>;
  write(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
    sealed: SealedCloudIntegrationCredential,
    tx?: Prisma.TransactionClient,
  ): Promise<void>;
  clear(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
    tx?: Prisma.TransactionClient,
  ): Promise<void>;
}

function aadOf(
  userExternalId: string,
  kind: CloudIntegrationCredentialKind,
): string {
  if (userExternalId.includes(AAD_FIELD_SEPARATOR))
    throw new Error('invalid_scope');
  return [
    'cloud-integration-credential',
    userExternalId.toLowerCase(),
    kind,
  ].join(AAD_FIELD_SEPARATOR);
}

export async function saveCloudIntegrationCredential(
  store: CloudIntegrationCredentialStore,
  userExternalId: string,
  kind: CloudIntegrationCredentialKind,
  secret: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const { envelope, keyVersion } = encryptSecret(
    secret,
    aadOf(userExternalId, kind),
  );
  await store.write(
    userExternalId,
    kind,
    { secretEnc: envelope, keyVersion },
    tx,
  );
}

export async function readCloudIntegrationCredential(
  store: CloudIntegrationCredentialStore,
  userExternalId: string,
  kind: CloudIntegrationCredentialKind,
): Promise<string | null> {
  const sealed = await store.read(userExternalId, kind);
  return sealed === null
    ? null
    : openCloudIntegrationCredential(sealed, userExternalId, kind);
}

export function openCloudIntegrationCredential(
  sealed: SealedCloudIntegrationCredential,
  userExternalId: string,
  kind: CloudIntegrationCredentialKind,
): string {
  return decryptSecret(
    sealed.secretEnc,
    sealed.keyVersion,
    aadOf(userExternalId, kind),
  );
}

const PRISMA_KIND: Readonly<
  Record<CloudIntegrationCredentialKind, StoredCredentialKind>
> = {
  'linear.apiToken': 'LINEAR_API_TOKEN',
  'jira.apiToken': 'JIRA_API_TOKEN',
};

export const PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE: CloudIntegrationCredentialStore =
  {
    read: async (userExternalId, kind) => {
      const { prisma } = await import('@/lib/prisma');
      return prisma.cloudIntegrationCredential.findFirst({
        where: {
          user: { externalId: userExternalId },
          kind: PRISMA_KIND[kind],
        },
        select: { secretEnc: true, keyVersion: true },
      });
    },
    write: async (userExternalId, kind, sealed, tx) => {
      const db = tx ?? (await import('@/lib/prisma')).prisma;
      const user = await db.user.findUniqueOrThrow({
        where: { externalId: userExternalId },
        select: { id: true },
      });
      await db.cloudIntegrationCredential.upsert({
        where: { userId_kind: { userId: user.id, kind: PRISMA_KIND[kind] } },
        create: { userId: user.id, kind: PRISMA_KIND[kind], ...sealed },
        update: sealed,
      });
    },
    clear: async (userExternalId, kind, tx) => {
      const db = tx ?? (await import('@/lib/prisma')).prisma;
      await db.cloudIntegrationCredential.deleteMany({
        where: {
          user: { externalId: userExternalId },
          kind: PRISMA_KIND[kind],
        },
      });
    },
  };
