import 'server-only';
import {
  revokeDesktopKeyAndRelayDevice,
  type DeviceRelayDbClient,
} from '@/lib/device-relay/revocations';
import { prisma } from '@/lib/prisma';

/**
 * Revokes the desktop's own OAuth key (`UserApiKey` has no soft-revoke
 * column, so revoking deletes it). With `relayDeviceId`, that computer's
 * relay device is revoked in the same step (CAN-7468).
 */
export async function revokeCurrentOAuthDesktopApiKey(input: {
  apiKeyId: number;
  userId: number;
  relayDeviceId?: string;
}): Promise<void> {
  const deleteKey = (client: DeviceRelayDbClient) =>
    client.userApiKey.deleteMany({
      where: {
        id: input.apiKeyId,
        userId: input.userId,
        source: 'OAUTH_DESKTOP',
      },
    });
  if (input.relayDeviceId === undefined) {
    await deleteKey(prisma);
    return;
  }
  await revokeDesktopKeyAndRelayDevice(
    input.userId,
    input.apiKeyId,
    input.relayDeviceId,
    deleteKey,
  );
}
