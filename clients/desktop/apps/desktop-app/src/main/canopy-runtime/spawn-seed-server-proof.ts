import {
  COPILOT_VAULT_BUILD,
  WORKFLOW_VAULT_KEY_SEED_SENDER,
} from '../lib/workflow-vault-key-seed-sender';
import { WINDOWS_DEVICE_KEY_SEED_SENDER } from '../remote-control/windows-device-key-seed-sender';

export function asksSpawnServerProof(os: string | null): boolean {
  return os === 'win32'
    ? WINDOWS_DEVICE_KEY_SEED_SENDER
    : WORKFLOW_VAULT_KEY_SEED_SENDER;
}

export function sealsCopilotGrants(os: string | null): boolean {
  return asksSpawnServerProof(os) && (os === 'win32' || COPILOT_VAULT_BUILD);
}
