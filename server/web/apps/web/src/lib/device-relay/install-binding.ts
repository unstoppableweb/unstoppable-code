import 'server-only';
import {
  isDeviceId,
  isDeviceRelayInstallId,
} from '@canopy/protocol/device-relay';
import { loggerFor } from '@/lib/logger';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import { prisma } from '@/lib/prisma';

/**
 * Joins a desktop's install ID (the catalog's `WorkspaceInstance.deviceId`) to
 * the relay device ID it last minted a relay token as, so the catalog can read
 * relay presence (CAN-7214). Rows are scoped to the authenticated account, so
 * a forged value can only mislabel that account's own computers.
 */

const log = loggerFor('device-relay');

/** Most install rows kept per account; bounds writes from random IDs. */
const MAX_INSTALLS_PER_USER = 32;

/**
 * Records `installId → relayDeviceId` for the account. Never throws: losing
 * presence is better than failing a relay token mint. Logs carry neither ID.
 */
export async function rememberRelayInstall(
  userId: number,
  installId: string,
  relayDeviceId: string,
): Promise<void> {
  if (!isDeviceRelayInstallId(installId)) return;
  const normalized = installId.toLowerCase();
  try {
    // An update with an unchanged relay device still advances `updatedAt`,
    // which the prune below relies on to keep live installs.
    await prisma.deviceRelayInstall.upsert({
      where: { userId_installId: { userId, installId: normalized } },
      create: { userId, installId: normalized, relayDeviceId },
      update: { relayDeviceId, updatedAt: new Date() },
      select: { id: true },
    });
    const stale = await prisma.deviceRelayInstall.findMany({
      where: { userId },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: MAX_INSTALLS_PER_USER,
      select: { id: true },
    });
    if (stale.length > 0)
      await prisma.deviceRelayInstall.deleteMany({
        where: { userId, id: { in: stale.map((row) => row.id) } },
      });
  } catch (error) {
    // Includes the unique-constraint race two concurrent mints can raise.
    log.warn('device_relay.install_binding_write_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Relay device IDs for the account's install IDs, keyed by lowercased install
 * ID. Rows recorded at token mint win; computers paired with hosted agents by
 * a desktop that predates the mint-time record fall back to their hosted
 * pairing link. Throws when the database read fails.
 */
export async function resolveRelayDeviceIds(
  userId: number,
  installIds: readonly string[],
): Promise<Map<string, string>> {
  const wanted = [
    ...new Set(
      installIds
        // A non-UUID value in an `in` filter on a uuid column fails the query.
        .filter((id) => isDeviceRelayInstallId(id))
        .map((id) => id.toLowerCase()),
    ),
  ];
  const resolved = new Map<string, string>();
  if (wanted.length === 0) return resolved;
  const rows = await prisma.deviceRelayInstall.findMany({
    where: { userId, installId: { in: wanted } },
    select: { installId: true, relayDeviceId: true },
  });
  for (const row of rows)
    resolved.set(row.installId.toLowerCase(), row.relayDeviceId);
  const unmapped = new Set(wanted.filter((id) => !resolved.has(id)));
  if (unmapped.size === 0) return resolved;
  for (const link of await listHostedPairingLinks(userId)) {
    if (link.removalPending) continue;
    // `stableDeviceIdentity` is a VarChar that may hold another case.
    const installId = link.stableDeviceIdentity.toLowerCase();
    if (!unmapped.has(installId)) continue;
    resolved.set(installId, link.relayDeviceId);
    unmapped.delete(installId);
  }
  return resolved;
}

/**
 * The account's install IDs (lowercased, as recorded) that last minted a
 * relay token as `relayDeviceId`, most recently recorded first (CAN-7441).
 * Lets a browser that only knows the selected computer's relay device read
 * that computer's synced inventory, which is keyed by install ID.
 *
 * Reads only the mint-time records: unlike {@link resolveRelayDeviceIds}, it
 * never falls back to hosted pairing links. `[]` for a malformed relay
 * device ID, or one with no record under this account (so a relay device of
 * another account reads like an unknown one). Throws when the database read
 * fails.
 */
export async function resolveInstallIdsForRelayDevice(
  userId: number,
  relayDeviceId: string,
): Promise<string[]> {
  if (!isDeviceId(relayDeviceId)) return [];
  const rows = await prisma.deviceRelayInstall.findMany({
    where: { userId, relayDeviceId },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    select: { installId: true },
  });
  return rows.map((row) => row.installId);
}
