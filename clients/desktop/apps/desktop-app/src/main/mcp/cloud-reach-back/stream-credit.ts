import type { CanopyClientStreamHandle } from '@canopy/core-client';
import type { CanopyStreamCursor } from '@canopy/protocol/canopy-core';

export async function* acknowledgedItems<Item>(
  stream: Pick<
    CanopyClientStreamHandle<Item, unknown>,
    'frames' | 'openResult'
  >,
  ack: (params: {
    subscriptionId: string;
    cursor: CanopyStreamCursor;
  }) => Promise<unknown>,
): AsyncGenerator<Item> {
  for await (const frame of stream.frames) {
    if (frame.kind === 'end') return;
    await ack({
      subscriptionId: stream.openResult.subscriptionId,
      cursor: frame.cursor,
    });
    yield frame.item;
  }
}
