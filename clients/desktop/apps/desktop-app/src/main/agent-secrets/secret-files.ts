import { secretFileReadRedirectFor } from '@canopy/core-runtime/node/agent/secrets';
import { getChatSecretStore } from './chat-secret-store';

export function secretFileReadRedirect(
  filePath: unknown,
  cwd: string | undefined,
): Promise<string | null> {
  return secretFileReadRedirectFor(
    async (path) => {
      const store = getChatSecretStore();
      await store.ensureLoaded();
      return store.isSecretFile(path);
    },
    filePath,
    cwd,
  );
}
