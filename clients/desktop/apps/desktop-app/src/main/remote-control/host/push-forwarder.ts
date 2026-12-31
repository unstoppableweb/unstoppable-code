import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';

export interface PushForwarder {
  offer(
    channel: string,
    args: ReadonlyArray<unknown>,
    surface?: RemoteSurface,
  ): void;
}

interface RecentPush {
  channel: string;
  args: ReadonlyArray<unknown>;
  covered: Set<RemoteSurface> | 'all';
}

function sameArgs(
  left: ReadonlyArray<unknown>,
  right: ReadonlyArray<unknown>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!Object.is(left[index], right[index])) return false;
  }
  return true;
}

export function createPushForwarder(
  forward: (channel: string, args: unknown[], surface?: RemoteSurface) => void,
  scheduleClear: (callback: () => void) => void = (callback) => {
    setImmediate(callback);
  },
  surfaces: () => ReadonlyArray<RemoteSurface> = () => ['main'],
  onDuplicateDrop: () => void = () => undefined,
): PushForwarder {
  let recent: RecentPush[] = [];
  let clearScheduled = false;
  const remember = (push: RecentPush): void => {
    recent.push(push);
    if (!clearScheduled) {
      clearScheduled = true;
      scheduleClear(() => {
        recent = [];
        clearScheduled = false;
      });
    }
  };
  return {
    offer(
      channel: string,
      args: ReadonlyArray<unknown>,
      surface?: RemoteSurface,
    ): void {
      const seen = recent.find(
        (push) => push.channel === channel && sameArgs(push.args, args),
      );
      if (!seen) {
        remember({
          channel,
          args,
          covered: surface === undefined ? 'all' : new Set([surface]),
        });
        forward(channel, [...args], surface);
        return;
      }
      const covered = seen.covered;
      if (covered === 'all') {
        onDuplicateDrop();
        return;
      }
      if (surface !== undefined) {
        if (covered.has(surface)) {
          onDuplicateDrop();
          return;
        }
        covered.add(surface);
        forward(channel, [...args], surface);
        return;
      }
      let forwarded = false;
      for (const remaining of surfaces()) {
        if (!covered.has(remaining)) {
          forward(channel, [...args], remaining);
          forwarded = true;
        }
      }
      if (!forwarded) onDuplicateDrop();
      seen.covered = 'all';
    },
  };
}
