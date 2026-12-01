// ---------------------------------------------------------------------------
// A person's integration credentials for cloud runs (CAN-6215, plan CP-27).
//
// Desktop keeps the Linear API key in its Integrations settings and hands it
// to every pipeline run as `<BRAND>_LINEAR_API_KEY`. Cloud runs get the same
// from this store: `core.integration.credential.set` with `linear.apiToken`
// saves it, envelope-encrypted with its AAD bound to the person and the kind.
// Personal runs receive it; an organization's runs never receive a member's
// key. Nothing reads it back to a client.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type { Prisma } from '../../../generated/client';

export type CloudIntegrationCredentialKind = 'linear.apiToken';

/** Where credentials are kept, as ciphertext; Postgres outside tests. */
export interface CloudIntegrationCredentialStore {
  read(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
  ): Promise<{
    readonly secretEnc: string;
    readonly keyVersion: string;
  } | null>;
  /** Writes in `tx` when given, so the write commits with its receipt. */
  write(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
    sealed: { readonly secretEnc: string; readonly keyVersion: string },
    tx?: Prisma.TransactionClient,
  ): Promise<void>;
  clear(
    userExternalId: string,
    kind: CloudIntegrationCredentialKind,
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

/** The credential's value, in memory only, or null when none is saved. */
export async function readCloudIntegrationCredential(
  store: CloudIntegrationCredentialStore,
  userExternalId: string,
  kind: CloudIntegrationCredentialKind,
): Promise<string | null> {
  const row = await store.read(userExternalId, kind);
  if (row === null) return null;
  return decryptSecret(
    row.secretEnc,
    row.keyVersion,
    aadOf(userExternalId, kind),
  );
}

const PRISMA_KIND = { 'linear.apiToken': 'LINEAR_API_TOKEN' } as const;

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
    clear: async (userExternalId, kind) => {
      const { prisma } = await import('@/lib/prisma');
      await prisma.cloudIntegrationCredential.deleteMany({
        where: {
          user: { externalId: userExternalId },
          kind: PRISMA_KIND[kind],
        },
      });
    },
  };
