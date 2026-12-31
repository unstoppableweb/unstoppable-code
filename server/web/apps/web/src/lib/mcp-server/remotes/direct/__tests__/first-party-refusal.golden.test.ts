import { HostUnsupportedError } from '@canopy/remote-session';
import { olderComputerRefusal } from '../first-party-refusal';

const OLDER_DESKTOP_ABORT = new Error(
  JSON.stringify([
    {
      code: 'invalid_value',
      values: ['slack'],
      path: ['delegation', 'firstPartyClient'],
      message: 'Invalid option: expected "slack"',
    },
  ]),
);

describe('an older computer refusing a channel it does not know', () => {
  it.each(['telegram', 'discord', 'webhook'] as const)(
    'reads as an update for %s',
    (client) => {
      const mapped = olderComputerRefusal(OLDER_DESKTOP_ABORT, client);
      expect(mapped).toBeInstanceOf(HostUnsupportedError);
    },
  );

  it("leaves Slack's refusals as they were", () => {
    expect(olderComputerRefusal(OLDER_DESKTOP_ABORT, 'slack')).toBe(
      OLDER_DESKTOP_ABORT,
    );
  });

  it('leaves the hosted tools and every other error as they were', () => {
    expect(olderComputerRefusal(OLDER_DESKTOP_ABORT, undefined)).toBe(
      OLDER_DESKTOP_ABORT,
    );
    const offline = new Error('The other computer did not answer.');
    expect(olderComputerRefusal(offline, 'telegram')).toBe(offline);
    const unsupported = new HostUnsupportedError(['protocolVersion']);
    expect(olderComputerRefusal(unsupported, 'telegram')).toBe(unsupported);
  });
});
