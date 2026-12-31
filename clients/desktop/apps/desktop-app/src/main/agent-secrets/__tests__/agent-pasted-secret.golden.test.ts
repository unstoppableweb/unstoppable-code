import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExecutionSecretGrants } from '@canopy/core-runtime/node/execution-secrets';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';

jest.mock('../feature-gate', () => ({
  isRunWithSecretsSupported: jest.fn(() => true),
}));
const mockGetState = jest.fn<
  Promise<{ tabsFile: { tabs: { id: string }[] } }>,
  [{ projectId: string; worktreeId: string }]
>();
jest.mock('../../ipc/chat-state', () => ({
  getChatStateCommandPort: (): null => null,
}));
jest.mock('../../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntimeIfAccepting: (): object => ({
    daemonChatStatePort: { getState: mockGetState },
  }),
}));

import {
  ChatSecretStore,
  chatSecretBindings,
  setChatSecretStoreForTests,
  type ChatSecretScope,
} from '../chat-secret-store';
import { storePastedSecret } from '../pasted-secrets';
import { listChatSecrets } from '../secrets-chip';
import { desktopExecutionSecretReader } from '../../execution-secrets/reader';
import { IPC_PRIVATE_CHANNELS } from '../../ipc/channel-policy';

const CANARY = 'sk_live_canary51Hq8RkLmZx2TfV';
const scope: ChatSecretScope = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

let dir: string;

function fakeEncryption(): {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(ciphertext: Buffer): string;
} {
  return {
    available: (): boolean => true,
    encrypt: (text): Buffer =>
      Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
    decrypt: (ciphertext): string =>
      Buffer.from(ciphertext.map((byte) => byte ^ 0x5a)).toString('utf8'),
  };
}

function everything(): string {
  return readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n');
}

let chats: ChatSecretStore;
const REFUSED = { ok: false, error: "Couldn't keep the secret. Try again." };
const openChats = (
  ...ids: string[]
): { tabsFile: { tabs: { id: string }[] } } => ({
  tabsFile: { tabs: ids.map((id) => ({ id })) },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetState.mockReset();
  mockGetState.mockResolvedValue(openChats('chat-0', scope.chatId));
  dir = mkdtempSync(
    join(process.env.TMPDIR ?? tmpdir(), 'agent-pasted-secret-'),
  );
  chats = new ChatSecretStore({
    filePath: (): string => join(dir, 'chat-secrets.json'),
    auditFilePath: (): string => join(dir, 'audit.jsonl'),
    encryption: fakeEncryption(),
  });
  setChatSecretStoreForTests(chats);
});

afterEach(() => {
  setChatSecretStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('the paste guard store', () => {
  it('keeps a pasted value as a chat secret and never echoes it', async () => {
    const response = await storePastedSecret({
      ...scope,
      name: 'STRIPE_SECRET_KEY',
      value: CANARY,
    });
    expect(response).toEqual({ ok: true });
    expect(mockGetState.mock.calls).toEqual([
      [{ projectId: 'project-1', worktreeId: 'worktree-1' }],
      [{ projectId: 'project-1', worktreeId: 'worktree-1' }],
    ]);
    expect(JSON.stringify(response)).not.toContain(CANARY);
    const grants = new ExecutionSecretGrants({
      reader: desktopExecutionSecretReader,
    });
    const bindings = chatSecretBindings(scope, { K: 'STRIPE_SECRET_KEY' });
    const audience = {
      operation: 'worker.script.execute' as const,
      key: 'run-1',
    };
    grants.stage(audience, bindings);
    expect(
      (
        await grants.redeem(
          { audience, bindings },
          new AbortController().signal,
        )
      ).env,
    ).toEqual({ K: CANARY });
    expect((await listChatSecrets(scope)).secrets).toEqual([
      expect.objectContaining({ name: 'STRIPE_SECRET_KEY', scope: 'chat' }),
    ]);
    const disk = everything();
    expect(disk).not.toContain(CANARY);
    expect(disk).not.toContain(Buffer.from(CANARY).toString('base64'));
  });

  it('refuses bad values', async () => {
    expect(
      await storePastedSecret({ ...scope, name: 'X_KEY', value: '   ' }),
    ).toEqual(REFUSED);
    expect(await chats.listNames(scope)).toEqual([]);
  });

  it('saves nothing for a chat that is closed, or when the open chats cannot be read', async () => {
    const put = jest.spyOn(chats, 'put');
    const paste = { ...scope, name: 'STRIPE_SECRET_KEY', value: CANARY };
    mockGetState.mockResolvedValueOnce(openChats('chat-0'));
    expect(await storePastedSecret(paste)).toEqual(REFUSED);
    mockGetState.mockRejectedValueOnce(new Error('unreachable'));
    expect(await storePastedSecret(paste)).toEqual(REFUSED);
    expect(put).not.toHaveBeenCalled();
    expect(await chats.listNames(scope)).toEqual([]);
  });

  it.each(['closes', 'cannot be read'])(
    'takes back only the pasted value when the chat %s during the save',
    async (change) => {
      const earlier = 'sk_live_earlier51Hq8RkLmZx2TfV';
      await chats.put(scope, { STRIPE_SECRET_KEY: earlier, OTHER_KEY: 'kept' });
      mockGetState.mockResolvedValueOnce(openChats(scope.chatId));
      if (change === 'closes')
        mockGetState.mockResolvedValueOnce(openChats('chat-0'));
      else mockGetState.mockRejectedValueOnce(new Error('unreachable'));
      expect(
        await storePastedSecret({
          ...scope,
          name: 'STRIPE_SECRET_KEY',
          value: CANARY,
        }),
      ).toEqual(REFUSED);
      expect(mockGetState).toHaveBeenCalledTimes(2);
      expect(await chats.listNames(scope)).toEqual([
        'OTHER_KEY',
        'STRIPE_SECRET_KEY',
      ]);
      expect(
        await chats.holdsEncrypted(scope, [
          { name: 'STRIPE_SECRET_KEY', value: earlier },
          { name: 'OTHER_KEY', value: 'kept' },
        ]),
      ).toBe(true);
    },
  );

  it('keeps the channel private and away from remote control', () => {
    expect(IPC_CHANNELS.agentSecretsStorePasted).toBe(
      'agent-secrets:store-pasted',
    );
    expect(IPC_PRIVATE_CHANNELS.has(IPC_CHANNELS.agentSecretsStorePasted)).toBe(
      true,
    );
    expect(IPC_REMOTE_DISPOSITIONS.agentSecretsStorePasted).toBe('blocked');
  });
});
