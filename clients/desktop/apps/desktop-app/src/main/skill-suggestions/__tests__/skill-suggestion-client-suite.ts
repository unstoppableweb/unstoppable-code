import { standIn } from '@canopy/core-runtime/platform/testing';
import { CanopyClientError } from '@canopy/core-client';
import { createSkillSuggestionClient } from '../daemon-client';

const ORIGIN = { projectId: 'p1', worktreeId: 'w1', chatId: 'c1' };
const PREFIX = 'core.catalog.skillSuggestion.';
const TURN = {
  origin: ORIGIN,
  partition: 'personal',
  turnId: 't1',
  chainId: 'c1#chain',
  shape: { tokens: ['deploy', 'release', 'staging'], tools: [] },
  chain: null,
};
type Params = Record<string, unknown>;
type Item = { kind: 'item'; item: unknown };

const after = (ms = 0): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

class FakeDaemon {
  sent: { name: string; params: Params }[] = [];
  hold: Promise<void> | null = null;
  failing = false;
  unconfigured = false;
  refusesEvents = false;
  opens = 0;
  results: Record<string, object> = {
    purgeMissingWorkspaces: { purgedWorkspaceIds: ['p7'] },
    purgeWorkspace: { suggestionsRemoved: 0, matchesRemoved: 0 },
    resolve: {
      resolved: true,
      action: { action: 'shown', occurrenceCount: 4 },
    },
    commitScan: { applied: true, confirmed: 1 },
    markScanned: { applied: true },
    getPending: { pending: null },
    list: { suggestions: [] },
  };
  private queue: Array<Item | null> = [];
  private wake = (): void => undefined;

  private emit(frame: Item | null): Promise<void> {
    this.queue.push(frame);
    this.wake();
    return after();
  }
  showPending = (): Promise<void> =>
    this.emit({
      kind: 'item',
      item: { pendingOrigins: [ORIGIN], changed: ORIGIN },
    });
  endEvents = (): Promise<void> => this.emit(null);

  taken(): string[] {
    return this.sent.splice(0).map(({ name }) => name);
  }

  request = async (operation: string, params: Params): Promise<object> => {
    const name = operation.replace(PREFIX, '');
    this.sent.push({ name, params });
    if (this.failing) throw new Error('unreachable');
    if (name === 'configure') this.unconfigured = false;
    else if (this.unconfigured)
      throw new CanopyClientError({
        kind: 'failed_precondition',
        code: `${PREFIX}unconfigured`,
        message: 'Skill suggestions are not configured yet.',
        retry: { kind: 'never' },
      });
    const result = this.results[name] ?? {};
    if (this.hold) await this.hold;
    return result;
  };

  openStream = (): Promise<object> => {
    this.opens += 1;
    if (this.refusesEvents) return Promise.reject(new Error('refused'));
    const next = async (): Promise<Item | null | undefined> => {
      while (this.queue.length === 0)
        await new Promise<void>((resolve) => (this.wake = resolve));
      return this.queue.shift();
    };
    return Promise.resolve({
      close: (): void => undefined,
      frames: (async function* (): AsyncGenerator<Item> {
        for (let frame = await next(); frame; frame = await next()) yield frame;
      })(),
    });
  };
}

interface App {
  client: ReturnType<typeof createSkillSuggestionClient>;
  daemon: FakeDaemon;
  turn: (enabled: boolean) => Promise<void>;
  belongTo: (...organizations: string[]) => Promise<void>;
  reconnect: (next: FakeDaemon) => Promise<void>;
}

function startApp(
  options: {
    enabled?: boolean;
    purgeRetryMs?: number;
    workspaces?: string[];
  } = {},
): App {
  let { enabled = true } = options;
  const { workspaces, purgeRetryMs } = options;
  let organizations = new Map<string, string>();
  let gateChanged = (): void => undefined;
  let organizationsChanged = (): void => undefined;
  let connected: (lease: object, client: object) => void = () => undefined;
  const daemon = new FakeDaemon();
  let current = daemon;
  const client = createSkillSuggestionClient({
    open: () =>
      Promise.resolve(
        standIn({
          client: {
            instruction: (name: string, params: Params) =>
              current.request(name, params),
            query: (name: string, params: Params) =>
              current.request(name, params),
            openStream: () => current.openStream(),
          },
          signal: new AbortController().signal,
          lease: {
            register: (_key: string, issue: typeof connected): void => {
              connected = issue;
            },
          },
        }),
      ),
    isLatched: () => false,
    isEnabled: () => enabled,
    subscribeGate: (listener) => {
      gateChanged = listener;
      return (): void => undefined;
    },
    organizations: () => organizations,
    subscribeOrganizations: (listener) => {
      organizationsChanged = listener;
      return (): void => undefined;
    },
    ...(purgeRetryMs === undefined ? {} : { purgeRetryMs }),
    ...(workspaces
      ? {
          existingWorkspaces: async (): Promise<ReadonlySet<string>> => {
            await after(20);
            return new Set(workspaces);
          },
        }
      : {}),
  });
  return {
    client,
    daemon,
    turn: (next) => {
      enabled = next;
      gateChanged();
      return after(5);
    },
    belongTo: (...names) => {
      organizations = new Map(names.map((name) => [name, `Team ${name}`]));
      organizationsChanged();
      return after(5);
    },
    reconnect: (next) => {
      current = next;
      connected({}, next);
      return after(5);
    },
  };
}

export function registerSkillSuggestionClientSuite(): void {
  describe('skill suggestions kept by the background service', () => {
    it('saves what a chat teaches while the feature is on, and nothing once it is off', async () => {
      const { client, daemon, turn, belongTo } = startApp();
      await belongTo('o1');
      const epoch = client.epoch();
      await client.matchTurn(epoch, TURN);
      expect(await client.commitScan(epoch, 'personal', [])).toEqual({
        applied: true,
        confirmed: 1,
      });
      expect(await client.markScanned(epoch, 'personal', 5)).toBe(true);
      expect(daemon.sent).toEqual([
        {
          name: 'configure',
          params: {
            enabled: true,
            epoch,
            organizations: [{ id: 'o1', name: 'Team o1' }],
            reset: true,
            purgedWorkspaceIds: [],
          },
        },
        { name: 'matchTurn', params: { epoch, turn: TURN } },
        {
          name: 'commitScan',
          params: { epoch, partition: 'personal', suggestions: [] },
        },
        {
          name: 'markScanned',
          params: { epoch, partition: 'personal', at: 5 },
        },
      ]);
      await daemon.showPending();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      daemon.taken();

      await turn(false);
      expect(client.pendingOrigins()).toEqual([]);
      expect(client.epoch()).toBe(epoch + 1);
      expect(daemon.sent).toMatchObject([
        {
          name: 'configure',
          params: { enabled: false, epoch: epoch + 1, reset: false },
        },
      ]);
      daemon.taken();
      await client.matchTurn(epoch, TURN);
      await client.matchTurn(client.epoch(), TURN);
      expect(await client.getPending(ORIGIN, 1)).toBeNull();
      expect(await client.list()).toEqual([]);
      expect(daemon.taken()).toEqual([]);
      await turn(true);
      daemon.taken();
      await client.matchTurn(epoch, TURN);
      expect(daemon.taken()).toEqual([]);
    });

    it('hides the suggestions of an organization the person leaves, even ones already loading', async () => {
      const { client, daemon, belongTo } = startApp();
      await belongTo('o1');
      const suggestion = {
        id: 's1',
        owner: { kind: 'organization', organizationId: 'o1' },
      };
      const pending = { id: 'p', suggestion, state: 'pending' };
      daemon.results.list = { suggestions: [suggestion] };
      daemon.results.getPending = { pending };
      expect(await client.list()).toEqual([suggestion]);
      expect(await client.getPending(ORIGIN, 1)).toEqual(pending);
      await daemon.showPending();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      const changed: unknown[] = [];
      client.subscribe((event) => changed.push(event));

      let release = (): void => undefined;
      daemon.hold = new Promise((resolve) => (release = resolve));
      const listed = client.list();
      const shown = client.getPending(ORIGIN, 1);
      await after();
      daemon.taken();
      const left = belongTo();
      daemon.hold = null;
      release();
      expect(await listed).toEqual([]);
      expect(await shown).toBeNull();
      await left;
      expect(changed).toEqual([{ origin: ORIGIN }, {}]);
      expect(daemon.sent).toMatchObject([
        { name: 'configure', params: { organizations: [], reset: false } },
      ]);
    });

    it('answers a banner shown before the service restarted, once and only from the window that showed it', async () => {
      const { client, daemon, reconnect } = startApp();
      const banner = {
        ...ORIGIN,
        source: 'banner',
        pendingId: 'banner-1',
        suggestionId: 's1',
      } as const;
      const dismiss = { ...banner, resolution: 'dismissed' } as const;
      daemon.results.getPending = {
        daemonId: 'first',
        pending: {
          id: banner.pendingId,
          suggestion: { id: 's1', owner: { kind: 'personal' } },
          state: 'pending',
        },
      };
      await client.getPending(ORIGIN, 1);
      await client.getPending(ORIGIN, 2);
      expect(
        await client.resolve({ ...banner, resolution: 'shown' }, 1),
      ).toEqual(daemon.results.resolve);
      daemon.failing = true;
      await expect(client.resolve(dismiss, 1)).rejects.toThrow('unreachable');

      const restarted = new FakeDaemon();
      restarted.unconfigured = true;
      await reconnect(restarted);
      await restarted.showPending();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      await client.backfillComplete(client.epoch());
      expect(restarted.taken()).toEqual([
        'backfillComplete',
        'configure',
        'backfillComplete',
      ]);
      await client.resolve(dismiss, 2);
      await client.resolve({ ...dismiss, chatId: 'other' }, 1);
      await client.resolve(dismiss, 1);
      await client.resolve(dismiss, 1);
      expect(restarted.sent.map(({ params }) => params.recovery)).toEqual([
        undefined,
        undefined,
        { daemonId: 'first', epoch: client.epoch() },
        undefined,
      ]);
    });

    it('shows nothing waiting while its updates are cut off, and reconnects them by itself', async () => {
      const { client, daemon } = startApp({ purgeRetryMs: 5 });
      const changed: unknown[] = [];
      client.subscribe((event) => changed.push(event));
      await client.getPending(ORIGIN, 1);
      await daemon.showPending();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);
      await daemon.endEvents();
      expect(client.pendingOrigins()).toEqual([]);
      expect(changed).toEqual([{ origin: ORIGIN }, { origin: ORIGIN }, {}]);
      await after(40);
      expect(daemon.opens).toBe(2);
      await daemon.showPending();
      expect(client.pendingOrigins()).toEqual([ORIGIN]);

      daemon.failing = true;
      expect(await client.getPending(ORIGIN, 1)).toBeNull();
      await expect(client.list()).rejects.toThrow('unreachable');
    });

    it('does not reconnect in a loop when windows reload after refused updates', async () => {
      const { client, daemon } = startApp({ purgeRetryMs: 1_000 });
      daemon.refusesEvents = true;
      const reloads: Promise<unknown>[] = [];
      client.subscribe(() => reloads.push(client.list()));
      await client.list();
      await after(50);
      await Promise.all(reloads);
      expect(daemon.opens).toBe(1);
    });

    it('still deletes everything it was asked to delete while the service was unreachable', async () => {
      const { client, daemon, turn, reconnect } = startApp();
      await client.list();
      const failToReset = async (on: FakeDaemon): Promise<void> => {
        on.failing = true;
        await expect(client.resetForPreferenceOff()).rejects.toThrow(
          'unreachable',
        );
      };
      await failToReset(daemon);
      await expect(client.purgeWorkspace('p9')).rejects.toThrow('unreachable');
      daemon.failing = false;
      daemon.taken();
      await client.getPending(ORIGIN, 1);
      expect(daemon.sent[1]?.params).toEqual({ workspaceId: 'p9' });
      await client.getPending(ORIGIN, 1);
      expect(daemon.taken()).toEqual([
        'resetForPreferenceOff',
        'purgeWorkspace',
        'getPending',
        'getPending',
      ]);

      await failToReset(daemon);
      daemon.failing = false;
      daemon.taken();
      await turn(false);
      expect(daemon.taken()).toEqual(['configure', 'resetForPreferenceOff']);

      await failToReset(daemon);
      const restarted = new FakeDaemon();
      restarted.unconfigured = true;
      await reconnect(restarted);
      expect(restarted.taken()).toEqual([
        'resetForPreferenceOff',
        'configure',
        'resetForPreferenceOff',
      ]);
    });

    it('retries an opt-out by itself', async () => {
      const { client, daemon } = startApp({ enabled: false, purgeRetryMs: 5 });
      daemon.failing = true;
      await expect(client.resetForPreferenceOff()).rejects.toThrow(
        'unreachable',
      );
      daemon.failing = false;
      daemon.taken();
      await after(40);
      expect(daemon.taken()).toEqual(['configure', 'resetForPreferenceOff']);
    });

    it('forgets deleted workspaces before anything is read, and tells a restarted service', async () => {
      const { client, daemon } = startApp({ workspaces: ['p1'] });
      await Promise.all([client.list(), client.list()]);
      expect(daemon.sent[1]?.params).toEqual({ liveWorkspaceIds: ['p1'] });
      expect(daemon.taken()).toEqual([
        'configure',
        'purgeMissingWorkspaces',
        'list',
        'list',
      ]);
      await client.purgeWorkspace('gone');
      daemon.taken();
      daemon.unconfigured = true;
      await client.markScanned(client.epoch(), 'personal', 1);
      expect(daemon.sent[1]?.params).toMatchObject({
        reset: false,
        purgedWorkspaceIds: ['p7', 'gone'],
      });
      expect(daemon.taken()).toEqual([
        'markScanned',
        'configure',
        'markScanned',
      ]);
    });
  });
}
