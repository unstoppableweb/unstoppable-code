import { CanopyClientError } from '@canopy/core-client';
import { commitSuggestionsGate } from '../../lib/suggestions-gate';
import { createSkillShareNudgeClient } from '../skill-share-nudge-state';

/*
 * CAN-9911: Electron main's skill share nudge client over a fake core-daemon
 * session. While share suggestions are off it fails closed in process, before
 * the daemon acknowledges the gate. Every call first brings the daemon to
 * main's gate revision with a reset, so a nudge from before an opt-out the
 * daemon missed never survives it, and a restarted daemon that refuses as
 * unconfigured gets the gate again. An ended events stream empties the
 * read-only mirror. Folded into this golden (jest budget full): the same
 * fail-closed-on-outage contract.
 */

const ORIGIN = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
const SKILL = { kind: 'skill', sourceId: 'local', name: 'deploy' } as const;
const CONFIGURE = 'core.catalog.skillShareNudge.configure';
type Sent = { name: string; params: Record<string, unknown> };
type Frame = { kind: 'item'; item: unknown };

function gate(enabled: boolean): void {
  commitSuggestionsGate({
    suggestions: { enabled, dismissed: {} },
    skillSuggestionsEnabled: true,
  });
}

interface FakeDaemon {
  sent: Sent[];
  failing: boolean;
  unconfigured: boolean;
  push(item: unknown): void;
  end(): void;
  instruction(name: string, params: Record<string, unknown>): Promise<object>;
  query(name: string, params: Record<string, unknown>): Promise<object>;
  openStream(): Promise<object>;
}

function fakeDaemon(): FakeDaemon {
  let wake: (() => void) | null = null;
  const queue: Array<Frame | null> = [];
  const enqueue = (frame: Frame | null): void => {
    queue.push(frame);
    wake?.();
  };
  const daemon: FakeDaemon = {
    sent: [],
    failing: false,
    unconfigured: false,
    push: (item) => enqueue({ kind: 'item', item }),
    end: () => enqueue(null),
    instruction(name, params) {
      daemon.sent.push({ name, params });
      if (daemon.failing) return Promise.reject(new Error('unreachable'));
      if (name === CONFIGURE) daemon.unconfigured = false;
      else if (daemon.unconfigured)
        return Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.catalog.skillShareNudge.unconfigured',
            message: 'Share suggestions are not configured yet.',
            retry: { kind: 'never' },
          }),
        );
      return Promise.resolve(
        name.endsWith('resolve') ? { resolved: true } : {},
      );
    },
    query(name, params) {
      daemon.sent.push({ name, params });
      return Promise.resolve({ pending: null });
    },
    openStream: () =>
      Promise.resolve({
        close: (): void => undefined,
        frames: (async function* (): AsyncGenerator<Frame> {
          for (;;) {
            while (queue.length === 0)
              await new Promise<void>((resolve) => (wake = resolve));
            const frame = queue.shift();
            if (!frame) return;
            yield frame;
          }
        })(),
      }),
  };
  return daemon;
}

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));
const names = (daemon: FakeDaemon): string[] =>
  daemon.sent.map(({ name }) =>
    name.replace('core.catalog.skillShareNudge.', ''),
  );

export function registerSkillShareNudgeClientSuite(): void {
  describe("Electron main's skill share nudge client (CAN-9911)", () => {
    it('fails closed while off and resets a daemon that missed a gate change', async () => {
      gate(true);
      const first = fakeDaemon();
      // The session's client follows the adopted connection, like main's.
      let current = first;
      const hooks: { issue?: (lease: unknown, client: object) => void } = {};
      const nudges = createSkillShareNudgeClient(
        () =>
          Promise.resolve({
            client: {
              instruction: (
                name: string,
                params: Record<string, unknown>,
              ): Promise<object> => current.instruction(name, params),
              query: (
                name: string,
                params: Record<string, unknown>,
              ): Promise<object> => current.query(name, params),
              openStream: (): Promise<object> => current.openStream(),
            },
            signal: new AbortController().signal,
            lease: {
              register: (
                _key: string,
                issue: (lease: unknown, client: object) => void,
              ): void => {
                hooks.issue = issue;
                issue({}, first);
              },
            },
          } as never),
        () => false,
      );
      const changed: unknown[] = [];
      nudges.subscribe((origin) => changed.push(origin));
      const live = (): boolean => true;
      await nudges.recordUse(ORIGIN, SKILL, live);
      // The first configure resets an earlier main's nudges, before any use.
      expect(names(first)).toEqual(['configure', 'recordUse']);
      expect(first.sent[0]?.params).toEqual({ allowed: true, reset: true });
      first.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
      expect(changed).toEqual([ORIGIN]);

      // Off and on again while the daemon is unreachable: nothing shows and
      // nothing is sent while off.
      first.failing = true;
      gate(false);
      await settle();
      const sentWhileOff = first.sent.length;
      expect(nudges.hasPending(ORIGIN)).toBe(false);
      await expect(nudges.getPending(ORIGIN, 1)).resolves.toBeNull();
      await expect(
        nudges.resolve(
          { ...ORIGIN, pendingId: 'x', target: SKILL, resolution: 'shown' },
          1,
        ),
      ).resolves.toBe(false);
      await nudges.recordUse(ORIGIN, SKILL, live);
      expect(first.sent.length).toBe(sentWhileOff);
      // The session ends while the daemon is unreachable: the clear waits.
      nudges.clear(ORIGIN, live);
      gate(true);
      await settle();

      // A new connection never saw the opt-out: the mirror is not trusted,
      // and the next call resets the daemon before it reads.
      const second = fakeDaemon();
      current = second;
      hooks.issue?.({}, second);
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(false);
      await nudges.getPending(ORIGIN, 1);
      expect(names(second)).toEqual(['configure', 'clear', 'getPending']);
      expect(second.sent[0]?.params).toEqual({ allowed: true, reset: true });

      // A restarted daemon refuses as unconfigured: main passes the gate
      // again and the use is sent once more.
      second.sent.length = 0;
      second.unconfigured = true;
      await nudges.recordUse(ORIGIN, SKILL, (): boolean => true);
      expect(names(second)).toEqual(['recordUse', 'configure', 'recordUse']);

      // An ended stream empties the mirror and tells the chat's windows.
      second.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
      changed.length = 0;
      second.end();
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(false);
      expect(changed).toEqual([ORIGIN]);
      // The next call reopens it, and the mirror follows the daemon again.
      await nudges.getPending(ORIGIN, 1);
      second.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
    });
  });
}
