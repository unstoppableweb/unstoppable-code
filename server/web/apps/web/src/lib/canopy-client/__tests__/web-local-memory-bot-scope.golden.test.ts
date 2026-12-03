import type { LocalMemoryScope } from '@canopy/app-core/local-memory';
import { createWebLocalMemoryClient } from '../web-local-memory-client';

const BOT_SCOPE: LocalMemoryScope = {
  scope: 'bot',
  botId: `bot_${'7'.repeat(26)}`,
};
const REFUSAL = 'Bot memory is only on the computer the Bot runs on.';

describe('The web memory client refuses a Bot scope (CAN-8669)', () => {
  it('refuses every read and write of a Bot scope before it builds a request, and watches nothing', async () => {
    const fetchImpl = jest.fn<Promise<Response>, [string, RequestInit]>();
    const client = createWebLocalMemoryClient({ fetchImpl });

    await expect(client.list(BOT_SCOPE)).rejects.toThrow(REFUSAL);
    await expect(client.read(BOT_SCOPE, 'MEMORY.md')).rejects.toThrow(REFUSAL);
    await expect(
      client.updateFile(BOT_SCOPE, {
        fileKey: 'MEMORY.md',
        revision: 'r1',
        body: '# Memory',
      }),
    ).rejects.toThrow(REFUSAL);
    await expect(
      client.deleteFile(BOT_SCOPE, { fileKey: 'MEMORY.md', revision: 'r1' }),
    ).rejects.toThrow(REFUSAL);
    const stop = client.watch(BOT_SCOPE, () => undefined);
    stop();

    // Never the user scope in its place, and no request at all.
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
