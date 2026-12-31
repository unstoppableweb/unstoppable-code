import { CanopyClientError } from '@canopy/core-client';
import { commitSuggestionsGate } from '../../lib/suggestions-gate';
import { createSkillShareNudgeClient } from '../skill-share-nudge-state';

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
      expect(names(first)).toEqual(['configure', 'recordUse']);
      expect(first.sent[0]?.params).toEqual({ allowed: true, reset: true });
      first.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
      expect(changed).toEqual([ORIGIN]);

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
      nudges.clear(ORIGIN, live);
      gate(true);
      await settle();

      const second = fakeDaemon();
      current = second;
      hooks.issue?.({}, second);
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(false);
      await nudges.getPending(ORIGIN, 1);
      expect(names(second)).toEqual(['configure', 'clear', 'getPending']);
      expect(second.sent[0]?.params).toEqual({ allowed: true, reset: true });

      second.sent.length = 0;
      second.unconfigured = true;
      await nudges.recordUse(ORIGIN, SKILL, (): boolean => true);
      expect(names(second)).toEqual(['recordUse', 'configure', 'recordUse']);

      second.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
      changed.length = 0;
      second.end();
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(false);
      expect(changed).toEqual([ORIGIN]);
      await nudges.getPending(ORIGIN, 1);
      second.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(nudges.hasPending(ORIGIN)).toBe(true);
    });
  });
}
