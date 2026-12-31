import { CanopyClientError } from '@canopy/core-client';
import { createSkillSuggestionClient } from '../daemon-client';

/*
 * CAN-9911: Electron main's skill suggestion client over a fake core-daemon
 * session. Core-daemon is the single writer of the suggestion state; main
 * sends each write as a typed instruction carrying the gate epoch its work
 * started under. Every call first brings the daemon to main's gate, epoch
 * and memberships (the first with a reset), and a restarted daemon that
 * refuses as unconfigured gets them again. While suggestions are off, reads
 * fail closed in process and a turn matched before a gate change is never
 * sent. An opt-out or workspace purge made during an outage is kept and sent
 * first once the daemon answers. An ended events stream empties the
 * read-only mirror and tells the windows. Folded into this golden (jest budget full): the same
 * fail-closed-on-outage contract.
 */

const ORIGIN = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
const PREFIX = 'core.catalog.skillSuggestion.';
type Sent = { name: string; params: Record<string, unknown> };
type Frame = { kind: 'item'; item: unknown };

interface FakeDaemon {
  sent: Sent[];
  /** While set, queries wait for it: a reply held in flight. */
  hold: Promise<void> | null;
  failing: boolean;
  unconfigured: boolean;
  push(item: unknown): void;
  end(): void;
  instruction(name: string, params: Record<string, unknown>): Promise<object>;
  query(name: string, params: Record<string, unknown>): Promise<object>;
  openStream(): Promise<object>;
}

const RESULTS: Record<string, object> = {
  purgeMissingWorkspaces: { purgedWorkspaceIds: ['p7'] },
  purgeWorkspace: { suggestionsRemoved: 0, matchesRemoved: 0 },
  resolve: { resolved: true, action: { action: 'shown', occurrenceCount: 4 } },
  commitScan: { applied: true, confirmed: 1 },
  markScanned: { applied: true },
  getPending: { pending: null },
  list: { suggestions: [] },
};

function fakeDaemon(): FakeDaemon {
  let wake: (() => void) | null = null;
  const queue: Array<Frame | null> = [];
  const enqueue = (frame: Frame | null): void => {
    queue.push(frame);
    wake?.();
  };
  const answer = (name: string): object =>
    RESULTS[name.replace(PREFIX, '')] ?? {};
  const daemon: FakeDaemon = {
    sent: [],
    hold: null,
    failing: false,
    unconfigured: false,
    push: (item) => enqueue({ kind: 'item', item }),
    end: () => enqueue(null),
    instruction(name, params) {
      daemon.sent.push({ name, params });
      if (daemon.failing) return Promise.reject(new Error('unreachable'));
      if (name === `${PREFIX}configure`) daemon.unconfigured = false;
      else if (daemon.unconfigured)
        return Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.catalog.skillSuggestion.unconfigured',
            message: 'Skill suggestions are not configured yet.',
            retry: { kind: 'never' },
          }),
        );
      return Promise.resolve(answer(name));
    },
    async query(name, params) {
      daemon.sent.push({ name, params });
      if (daemon.failing) throw new Error('unreachable');
      // The reply is evaluated when the query arrives, then held in flight.
      const reply = answer(name);
      if (daemon.hold) await daemon.hold;
      return reply;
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
  daemon.sent.map(({ name }) => name.replace(PREFIX, ''));

const TURN = {
  origin: ORIGIN,
  partition: 'personal',
  turnId: 't1',
  chainId: 'c1#chain',
  shape: { tokens: ['deploy', 'release', 'staging'], tools: [] },
  chain: null,
};

export function registerSkillSuggestionClientSuite(): void {
  describe("Electron main's skill suggestion client (CAN-9911)", () => {
    it('sends every write as a typed instruction under the gate epoch it observed', async () => {
      let enabled = true;
      const listeners = {
        gate: (): void => undefined,
        organizations: (): void => undefined,
      };
      let organizations = new Map([['o1', 'Acme']]);
      const first = fakeDaemon();
      let current = first;
      const hooks: { issue?: (lease: unknown, client: object) => void } = {};
      const client = createSkillSuggestionClient({
        open: () =>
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
        isLatched: () => false,
        isEnabled: () => enabled,
        subscribeGate: (listener) => {
          listeners.gate = listener;
          return (): void => undefined;
        },
        organizations: () => organizations,
        subscribeOrganizations: (listener) => {
          listeners.organizations = listener;
          return (): void => undefined;
        },
      });
      const changed: unknown[] = [];
      client.subscribe((event) => changed.push(event));

      const epoch = client.epoch();
      await client.matchTurn(epoch, TURN);
      // The first configure resets an earlier main's banners, before any turn.
      expect(names(first)).toEqual(['configure', 'matchTurn']);
      expect(first.sent[0]?.params).toEqual({
        enabled: true,
        epoch,
        organizations: [{ id: 'o1', name: 'Acme' }],
        reset: true,
        purgedWorkspaceIds: [],
      });
      expect(first.sent[1]?.params).toMatchObject({ epoch, turn: TURN });

      // Scan and backfill writes carry the epoch; results pass through.
      await expect(client.commitScan(epoch, 'personal', [])).resolves.toEqual({
        applied: true,
        confirmed: 1,
      });
      await expect(client.markScanned(epoch, 'personal', 5)).resolves.toBe(
        true,
      );
      await expect(
        client.resolve(
          {
            source: 'suggestions_modal',
            suggestionId: 's1',
            resolution: 'dismissed',
          },
          1,
        ),
      ).resolves.toEqual(RESULTS.resolve);
      expect(names(first).slice(2)).toEqual([
        'commitScan',
        'markScanned',
        'resolve',
      ]);
      expect(first.sent[2]?.params).toMatchObject({ epoch });

      // The mirror follows the events and the windows are told.
      first.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      expect(changed.at(-1)).toEqual({ origin: ORIGIN });

      // A membership change reaches the daemon without waiting for a call,
      // the windows refetch, and a reply the daemon evaluated before it
      // shows nothing of the organization left.
      first.sent.length = 0;
      changed.length = 0;
      organizations = new Map();
      listeners.organizations();
      await settle();
      expect(names(first)).toEqual(['configure']);
      expect(changed).toEqual([{ origin: ORIGIN }, {}]);
      // Replies the daemon evaluated while the person was still a member,
      // held in flight across the departure, show nothing of it.
      organizations = new Map([['o1', 'Acme']]);
      listeners.organizations();
      await settle();
      const orgSuggestion = {
        id: 's1',
        owner: { kind: 'organization', organizationId: 'o1' },
      };
      RESULTS.list = { suggestions: [orgSuggestion] };
      RESULTS.getPending = {
        pending: { id: 'p', suggestion: orgSuggestion, state: 'pending' },
      };
      let release = (): void => undefined;
      first.hold = new Promise<void>((resolve) => (release = resolve));
      const listed = client.list();
      const pending = client.getPending(ORIGIN, 1);
      await settle();
      organizations = new Map();
      listeners.organizations();
      release();
      first.hold = null;
      await expect(listed).resolves.toEqual([]);
      await expect(pending).resolves.toBeNull();
      RESULTS.list = { suggestions: [] };
      RESULTS.getPending = { pending: null };
      expect(first.sent[0]?.params).toMatchObject({
        organizations: [],
        reset: false,
      });

      // The gate closes: the epoch moves, the mirror empties at once, the
      // daemon is told, and a turn observed before it is never sent.
      first.sent.length = 0;
      enabled = false;
      listeners.gate();
      expect(client.pendingOrigins()).toEqual([]);
      expect(client.epoch()).toBe(epoch + 1);
      await settle();
      expect(names(first)).toEqual(['configure']);
      expect(first.sent[0]?.params).toMatchObject({
        enabled: false,
        epoch: epoch + 1,
      });
      first.sent.length = 0;
      await client.matchTurn(epoch, TURN);
      await expect(client.getPending(ORIGIN, 1)).resolves.toBeNull();
      await expect(client.list()).resolves.toEqual([]);
      expect(first.sent).toEqual([]);

      // A restarted daemon refuses as unconfigured: main passes the gate
      // again and the write is sent once more.
      enabled = true;
      listeners.gate();
      await settle();
      const banner = {
        ...ORIGIN,
        source: 'banner',
        pendingId: 'banner-1',
        suggestionId: 's1',
      } as const;
      RESULTS.getPending = {
        daemonId: 'first',
        pending: {
          id: banner.pendingId,
          suggestion: { id: 's1', owner: { kind: 'personal' } },
          state: 'pending',
        },
      };
      await client.getPending(ORIGIN, 1);
      await client.getPending(ORIGIN, 2);
      RESULTS.getPending = { pending: null };
      await client.resolve({ ...banner, resolution: 'shown' }, 1);
      const dismiss = { ...banner, resolution: 'dismissed' } as const;
      first.failing = true;
      await expect(client.resolve(dismiss, 1)).rejects.toThrow('unreachable');
      const second = fakeDaemon();
      current = second;
      hooks.issue?.({}, second);
      second.unconfigured = true;
      await client.backfillComplete(client.epoch());
      expect(names(second)).toEqual([
        'backfillComplete',
        'configure',
        'backfillComplete',
      ]);

      // Only a decision from the showing window and original chat can
      // recover a delivered ticket. Successful decisions consume it.
      await client.resolve(dismiss, 2);
      expect(second.sent.at(-1)?.params).not.toHaveProperty('recovery');
      await client.resolve({ ...dismiss, chatId: 'other' }, 1);
      expect(second.sent.at(-1)?.params).not.toHaveProperty('recovery');
      await client.resolve(dismiss, 1);
      expect(second.sent.at(-1)?.params.recovery).toEqual({
        daemonId: 'first',
        epoch: client.epoch(),
      });
      await client.resolve(dismiss, 1);
      expect(second.sent.at(-1)?.params).not.toHaveProperty('recovery');

      // An ended stream empties the mirror and tells the chat's windows.
      second.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      changed.length = 0;
      second.end();
      await settle();
      expect(client.pendingOrigins()).toEqual([]);
      expect(changed).toEqual([{ origin: ORIGIN }, {}]);

      // An unreachable daemon shows no banner and fails the list.
      second.failing = true;
      await expect(client.getPending(ORIGIN, 1)).resolves.toBeNull();
      await expect(client.list()).rejects.toThrow('unreachable');

      // An opt-out and a workspace deletion during the outage are kept and
      // reach the daemon, in order, before the next call.
      await expect(client.resetForPreferenceOff()).rejects.toThrow(
        'unreachable',
      );
      await expect(client.purgeWorkspace('p9')).rejects.toThrow('unreachable');
      second.failing = false;
      second.sent.length = 0;
      await client.getPending(ORIGIN, 1);
      expect(names(second)).toEqual([
        'resetForPreferenceOff',
        'purgeWorkspace',
        'getPending',
      ]);
      expect(second.sent[1]?.params).toEqual({ workspaceId: 'p9' });
      second.sent.length = 0;
      await client.getPending(ORIGIN, 1);
      expect(names(second)).toEqual(['getPending']);

      // An opt-out that failed in an outage reaches the daemon once it
      // answers, even with the gate closed and no further call made.
      enabled = false;
      second.failing = true;
      listeners.gate();
      await expect(client.resetForPreferenceOff()).rejects.toThrow(
        'unreachable',
      );
      second.failing = false;
      second.sent.length = 0;
      listeners.gate();
      await settle();
      await settle();
      expect(names(second)).toEqual(['configure', 'resetForPreferenceOff']);

      // A daemon that restarted before acknowledging a queued opt-out refuses
      // it as unconfigured; the reconnect configures it and sends the reset.
      second.failing = true;
      await expect(client.resetForPreferenceOff()).rejects.toThrow(
        'unreachable',
      );
      const third = fakeDaemon();
      third.unconfigured = true;
      current = third;
      hooks.issue?.({}, third);
      await settle();
      await settle();
      expect(names(third)).toEqual([
        'resetForPreferenceOff',
        'configure',
        'resetForPreferenceOff',
      ]);
    });

    it('sends the deletion catch-up first and tells a restarted daemon what it purged', async () => {
      const daemon = fakeDaemon();
      const client = createSkillSuggestionClient({
        open: () =>
          Promise.resolve({
            client: daemon,
            signal: new AbortController().signal,
            lease: { register: (): void => undefined },
          } as never),
        isLatched: () => false,
        isEnabled: () => true,
        subscribeGate: () => (): void => undefined,
        organizations: () => new Map(),
        subscribeOrganizations: () => (): void => undefined,
        // A slow root read, so the second read arrives mid catch-up.
        existingWorkspaces: () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(new Set(['p1'])), 20),
          ),
      });
      // Two reads at once: neither overtakes the catch-up in flight.
      await Promise.all([client.list(), client.list()]);
      // Nothing is read before deletions missed in an outage are caught up.
      expect(names(daemon)).toEqual([
        'configure',
        'purgeMissingWorkspaces',
        'list',
        'list',
      ]);
      expect(daemon.sent[1]?.params).toEqual({ liveWorkspaceIds: ['p1'] });
      await client.purgeWorkspace('gone');
      // The daemon restarted: its configure carries this run's purges.
      daemon.sent.length = 0;
      daemon.unconfigured = true;
      await client.markScanned(client.epoch(), 'personal', 1);
      expect(names(daemon)).toEqual([
        'markScanned',
        'configure',
        'markScanned',
      ]);
      expect(daemon.sent[1]?.params).toMatchObject({
        reset: false,
        purgedWorkspaceIds: ['p7', 'gone'],
      });
    });

    it('retries a queued opt-out on its own when nothing else calls', async () => {
      const daemon = fakeDaemon();
      const client = createSkillSuggestionClient({
        open: () =>
          Promise.resolve({
            client: daemon,
            signal: new AbortController().signal,
            // A resumed lease replays no registration.
            lease: { register: (): void => undefined },
          } as never),
        isLatched: () => false,
        isEnabled: () => false,
        subscribeGate: () => (): void => undefined,
        organizations: () => new Map(),
        subscribeOrganizations: () => (): void => undefined,
        purgeRetryMs: 5,
      });
      daemon.failing = true;
      await expect(client.resetForPreferenceOff()).rejects.toThrow(
        'unreachable',
      );
      daemon.failing = false;
      daemon.sent.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(names(daemon)).toEqual(['configure', 'resetForPreferenceOff']);
    });

    it('reopens an ended events stream on its own after a resumed lease', async () => {
      const daemon = fakeDaemon();
      let opens = 0;
      const client = createSkillSuggestionClient({
        open: () =>
          Promise.resolve({
            client: {
              instruction: (name: string, params: Record<string, unknown>) =>
                daemon.instruction(name, params),
              query: (name: string, params: Record<string, unknown>) =>
                daemon.query(name, params),
              openStream: (): Promise<object> => {
                opens += 1;
                return daemon.openStream();
              },
            },
            signal: new AbortController().signal,
            // A resumed lease replays no registration.
            lease: { register: (): void => undefined },
          } as never),
        isLatched: () => false,
        isEnabled: () => true,
        subscribeGate: () => (): void => undefined,
        organizations: () => new Map(),
        subscribeOrganizations: () => (): void => undefined,
        purgeRetryMs: 5,
      });
      await client.getPending(ORIGIN, 1);
      expect(opens).toBe(1);
      daemon.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      daemon.end();
      await settle();
      expect(client.pendingOrigins()).toEqual([]);
      // No further call: the backoff reopens it and the mirror follows again.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(opens).toBe(2);
      daemon.push({ pendingOrigins: [ORIGIN], changed: ORIGIN });
      await settle();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
    });

    it('never loops a refused events stream through the windows refetching', async () => {
      const daemon = fakeDaemon();
      let opens = 0;
      const client = createSkillSuggestionClient({
        open: () =>
          Promise.resolve({
            client: {
              instruction: (name: string, params: Record<string, unknown>) =>
                daemon.instruction(name, params),
              query: (name: string, params: Record<string, unknown>) =>
                daemon.query(name, params),
              openStream: (): Promise<object> => {
                opens += 1;
                return Promise.reject(new Error('refused'));
              },
            },
            signal: new AbortController().signal,
            lease: { register: (): void => undefined },
          } as never),
        isLatched: () => false,
        isEnabled: () => true,
        subscribeGate: () => (): void => undefined,
        organizations: () => new Map(),
        subscribeOrganizations: () => (): void => undefined,
        purgeRetryMs: 1_000,
      });
      // Like the renderer: every change refetches the list.
      client.subscribe(() => void client.list().catch(() => undefined));
      await client.list();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // One open, then only the backoff reopens it.
      expect(opens).toBe(1);
    });
  });
}
