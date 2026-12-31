import { createHash } from 'node:crypto';

const CLAUDE_CODE_CREDENTIALS_SERVICE = 'Claude Code-credentials';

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
