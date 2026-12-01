import { prisma, type RootPrismaClient } from '@/lib/prisma';
import { generateHostCode, isHostCode } from './host-code';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import type { ServerAuthorizedToolContext } from '../types';

/**
 * Remote identities for the hosted MCP tools: the stable `remoteId` and host
 * code each paired computer has, minted per install and never reused.
 */

type RemoteDb = OAuthDb | RootPrismaClient;

type RemoteIdentity = {
  id: number;
  externalId: string;
  stableDeviceIdentity: string;
  hostCode: string | null;
};

export type CodedRemoteIdentity = RemoteIdentity & { hostCode: string };

const REMOTE_IDENTITY_SELECT = {
  id: true,
  externalId: true,
  stableDeviceIdentity: true,
  hostCode: true,
} as const;
const HOST_CODE_MINT_ATTEMPTS = 3;

export function safeBoundedText(value: string, maxCodeUnits: number): string {
  const sanitized = value.replace(/\p{Cc}/gu, '').trim();
  const output: string[] = [];
  let codeUnits = 0;
  for (const codePoint of sanitized) {
    if (codeUnits + codePoint.length > maxCodeUnits) break;
    output.push(codePoint);
    codeUnits += codePoint.length;
  }
  return output.join('');
}

// Host-code writes skip a taken code instead of raising a unique violation,
// which would abort a caller's PostgreSQL transaction. A skipped write leaves
// the row uncoded, so the loop retries with a fresh code. shortcut: two
// in-flight writes of the same 50-bit code can still raise; add a savepoint
// retry if that ever shows up.
export async function ensureIdentityHostCode(
  db: RemoteDb,
  identity: RemoteIdentity,
): Promise<CodedRemoteIdentity> {
  if (identity.hostCode !== null)
    return { ...identity, hostCode: identity.hostCode };

  for (let attempt = 0; attempt < HOST_CODE_MINT_ATTEMPTS; attempt++) {
    const hostCode = generateHostCode();
    // A losing concurrent reader must never overwrite the winner's code.
    await db.$executeRaw`
      UPDATE agent_remote_identities SET host_code = ${hostCode}
      WHERE id = ${identity.id} AND host_code IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM agent_remote_identities WHERE host_code = ${hostCode}
        )`;
    const current = await db.agentRemoteIdentity.findUnique({
      where: { id: identity.id },
      select: REMOTE_IDENTITY_SELECT,
    });
    if (current === null) break;
    if (current.hostCode !== null)
      return { ...current, hostCode: current.hostCode };
  }
  throw new Error(
    'Unable to assign a unique remote host code after 3 attempts.',
  );
}

/** One read on the normal heartbeat path, minting only for a new device. */
export async function ensureRemoteIdentityForDevice(
  userId: number,
  stableDeviceIdentity: string,
): Promise<CodedRemoteIdentity> {
  const existing = await prisma.agentRemoteIdentity.findUnique({
    where: { userId_stableDeviceIdentity: { userId, stableDeviceIdentity } },
    select: REMOTE_IDENTITY_SELECT,
  });
  if (existing !== null) return ensureIdentityHostCode(prisma, existing);
  const minted = await mintRemoteIdentities(prisma, userId, [
    stableDeviceIdentity,
  ]);
  const identity = minted.get(stableDeviceIdentity);
  if (identity === undefined) {
    throw new Error('Unable to mint a remote identity for this device.');
  }
  return identity;
}

async function mintRemoteIdentities(
  db: RemoteDb,
  userId: number,
  stableDeviceIdentities: readonly string[],
): Promise<ReadonlyMap<string, CodedRemoteIdentity>> {
  let pending = [...new Set(stableDeviceIdentities)];
  const identitiesByDevice = new Map<string, CodedRemoteIdentity>();
  for (
    let attempt = 0;
    pending.length > 0 && attempt < HOST_CODE_MINT_ATTEMPTS;
    attempt++
  ) {
    await db.agentRemoteIdentity.createMany({
      data: pending.map((stableDeviceIdentity) => ({
        userId,
        stableDeviceIdentity,
        hostCode: generateHostCode(),
      })),
      skipDuplicates: true,
    });
    // skipDuplicates covers *all* unique indexes. A skipped device uniqueness
    // conflict has a readable row; a skipped host-code collision does not.
    // Read back by device and retry only the missing devices with fresh codes.
    const identities = await db.agentRemoteIdentity.findMany({
      where: { userId, stableDeviceIdentity: { in: pending } },
      select: REMOTE_IDENTITY_SELECT,
    });
    for (const identity of identities) {
      identitiesByDevice.set(
        identity.stableDeviceIdentity,
        await ensureIdentityHostCode(db, identity),
      );
    }
    pending = pending.filter((device) => !identitiesByDevice.has(device));
  }
  if (pending.length > 0) {
    throw new Error(
      'Unable to mint unique remote host codes after 3 attempts.',
    );
  }
  return identitiesByDevice;
}

export function selectedByPolicy(
  context: ServerAuthorizedToolContext,
  remoteId: string,
): boolean {
  return (
    context.policy.hosts.connected.mode === 'all' ||
    context.policy.hosts.connected.remoteIds.includes(remoteId)
  );
}

/** Project saved selections without requiring a current session or minting codes. */
export async function hostCodesForRemoteIds(
  context: ServerAuthorizedToolContext,
  remoteIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (remoteIds.length === 0) return new Map();
  const identities = await (context.db ?? prisma).agentRemoteIdentity.findMany({
    where: {
      userId: context.user.id,
      externalId: { in: [...new Set(remoteIds)] },
    },
    select: { externalId: true, hostCode: true },
  });
  const codes = new Map<string, string>();
  for (const identity of identities) {
    if (isHostCode(identity.hostCode))
      codes.set(identity.externalId, identity.hostCode);
  }
  return codes;
}
