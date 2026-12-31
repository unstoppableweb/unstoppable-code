/** @jest-environment jsdom */
import type { RemoteControlQueuedMessage } from '@canopy/protocol/remote-control/shell';
import { memoryHeldStartRow } from '../remote-control-chat-view';

const row = (
  id: string,
  extra: Partial<RemoteControlQueuedMessage> = {},
): RemoteControlQueuedMessage => ({
  id,
  text: id,
  origin: 'portal',
  enqueuedAtMs: 1,
  canSteer: true,
  ...extra,
});

describe('Start now on a send held for memory in web Remote Control', () => {
  const second = row('held-2', { waitingReason: 'memory' });
  const rows = [
    row('ready'),
    row('held-1', { waitingReason: 'memory' }),
    second,
  ];

  it('offers the oldest held send while the computer takes commands', () => {
    expect(memoryHeldStartRow(rows, false)?.id).toBe('held-1');
  });

  it('offers nothing while the computer is not taking commands', () => {
    expect(memoryHeldStartRow(rows, true)).toBeUndefined();
  });

  it('offers nothing when the oldest held send is locked', () => {
    expect(
      memoryHeldStartRow(
        [row('held-1', { waitingReason: 'memory', editLocked: true }), second],
        false,
      ),
    ).toBeUndefined();
  });
});
