import { WORKFLOW_VAULT_KEY_SEED_SENDER } from '../lib/workflow-vault-key-seed-sender';
import { WINDOWS_DEVICE_KEY_SEED_SENDER } from '../remote-control/windows-device-key-seed-sender';

/**
 * CAN-5865 L10 / CAN-10549: whether main asks a daemon it spawned for its
 * server proof, which every sealed family seed needs. Windows follows the
 * device key's sender (L10c); macOS and Linux the workflow data keys' own
 * switch. The daemon host's server challenge and the route's sealed
 * workflow-keys entry both read this, so one can't turn on without the other.
 */
export function asksSpawnServerProof(os: string | null): boolean {
  return os === 'win32'
    ? WINDOWS_DEVICE_KEY_SEED_SENDER
    : WORKFLOW_VAULT_KEY_SEED_SENDER;
}
