import { realpath } from 'node:fs/promises';
import type { ChatSecretValueSource } from '@canopy/core-runtime/node/agent/secrets';
import { ChatSecretStorageBackstop as StorageBackstop } from '@canopy/desktop-shared/node/agent-secrets/storage-redaction';
import { getChatSecretStore, type ChatSecretScope } from './chat-secret-store';

export const chatSecretValues: ChatSecretValueSource = {
  isLoaded: () => getChatSecretStore().isLoaded(),
  valuesToHide: (scope, root) => {
    const store = getChatSecretStore();
    return [
      ...store.redactionGroups(scope, {
        strict: true,
        ...(root !== undefined ? { root } : {}),
      }),
      ...store.viewRedactionGroups({ strict: false }),
    ];
  },
};

export class ChatSecretStorageBackstop extends StorageBackstop {
  constructor(scope: ChatSecretScope, root?: string) {
    super(chatSecretValues, scope, root);
  }

  static async forSession(
    this: void,
    scope: ChatSecretScope,
    cwd: string,
  ): Promise<ChatSecretStorageBackstop> {
    const root = await realpath(cwd).catch(() => cwd);
    return new ChatSecretStorageBackstop(scope, root);
  }
}
