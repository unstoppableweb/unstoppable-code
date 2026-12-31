import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertDaemonStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';

export const COPILOT_VAULT_EVIDENCE_PATH = [
  'agent-observability',
  'diagnostics',
  'copilot-vault.jsonl',
] as const;
const RESET_AT_BYTES = 256 * 1024;

export type CopilotVaultEvidence = (line: string) => void;

export function createCopilotVaultEvidence(
  dataRoot: string,
): CopilotVaultEvidence {
  let target: string | undefined;
  let refused = false;
  return (line): void => {
    if (refused) return;
    try {
      let flag = 'a';
      if (target === undefined) {
        try {
          assertDaemonStorageWriteAllowed(
            'daemon_copilot_vault_evidence',
            STORAGE_OWNERSHIP,
          );
        } catch {
          refused = true;
          return;
        }
        const path = join(dataRoot, ...COPILOT_VAULT_EVIDENCE_PATH);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
        if (size > RESET_AT_BYTES) flag = 'w';
        target = path;
      }
      appendFileSync(target, line, { mode: 0o600, flag });
    } catch {}
  };
}
