import { createHash } from 'node:crypto';

export function spaceNotificationProducerId(clientDeviceId: string): string {
  return createHash('sha256')
    .update('space-notifications-producer\0')
    .update(clientDeviceId)
    .digest('hex');
}
