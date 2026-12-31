import 'server-only';
import {
  isDeviceId,
  isDeviceRelayInstallId,
} from '@canopy/protocol/device-relay';
import { loggerFor } from '@/lib/logger';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import { prisma } from '@/lib/prisma';

const log = loggerFor('device-relay');

const MAX_INSTALLS_PER_USER = 32;

export async function rememberRelayInstall(
  userId: number,
  installId: string,
  relayDeviceId: string,
): Promise<void> {
  if (!isDeviceRelayInstallId(installId)) return;
  const normalized = installId.toLowerCase();
  try {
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
    log.warn('device_relay.install_binding_write_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function resolveRelayDeviceIds(
  userId: number,
  installIds: readonly string[],
): Promise<Map<string, string>> {
  const wanted = [
    ...new Set(
      installIds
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
    const installId = link.stableDeviceIdentity.toLowerCase();
    if (!unmapped.has(installId)) continue;
    resolved.set(installId, link.relayDeviceId);
    unmapped.delete(installId);
  }
  return resolved;
}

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
