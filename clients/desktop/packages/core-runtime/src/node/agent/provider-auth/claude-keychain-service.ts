import { createHash } from 'node:crypto';

const CLAUDE_CODE_CREDENTIALS_SERVICE = 'Claude Code-credentials';

/**
 * The macOS login Keychain service that holds Claude Code's OAuth login (the
 * account is the OS user). With `CLAUDE_CONFIG_DIR` set, Claude Code adds `-`
 * and the first 8 hex digits of the SHA-256 of that value, NFC-normalized but
 * otherwise as given: no trimming, `realpath` or slash cleanup. It then reads
 * only that service, never the unsuffixed one, so neither does Canopy.
 * Verified against Claude Code 2.1.325 and 2.1.341 (CAN-10794).
 */
export function claudeCodeCredentialsKeychainService(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const configDir = env.CLAUDE_CONFIG_DIR;
  if (!configDir) return CLAUDE_CODE_CREDENTIALS_SERVICE;
  const digest = createHash('sha256')
    .update(configDir.normalize('NFC'))
    .digest('hex');
  return `${CLAUDE_CODE_CREDENTIALS_SERVICE}-${digest.slice(0, 8)}`;
}

/**
 * Claude Code's legacy Windows Credential Manager target: keytar stores
 * generic credentials under `service/account`, unlike macOS Keychain where
 * service and account stay separate. Kept unsuffixed as before; CAN-10794
 * verified the suffix on macOS only.
 */
export function claudeCodeWindowsCredentialTargetName(
  username: string,
): string {
  return `${CLAUDE_CODE_CREDENTIALS_SERVICE}/${username}`;
}
