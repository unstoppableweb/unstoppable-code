import { createHash } from 'node:crypto';
import type { DesktopInstrumentationContext } from '@canopy/desktop-instrumentation';
import {
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotTriggerSettings,
} from '@canopy/protocol/bots';
import type {
  BotRecord,
  BotSettingsSaveResult,
} from '@canopy/protocol/canopy-core';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createBotUsageEvents,
  type BotUsageDayRead,
  type BotUsageEvent,
  type BotUsageEventsDependencies,
  type BotUsageSettingsFacts,
} from '../../bots/bot-usage-events';

const ORG_ID = '3f2b1c4d-1111-4222-8333-444455556666';
const SECRETS = [
  'Quarterly Plan Bot',
  'Drafts the plan',
  'acme-acquisition-plan',
  '/Users/someone/projects/plan',
  'hand-to-quarterly',
  'boss@example.com',
  'Q4 budget',
];

const LINEAR_AND_GMAIL: BotTriggerSettings = {
  ...EMPTY_BOT_TRIGGER_SETTINGS,
  linear: {
    events: { assigned: true, mentioned: true, labelled: true },
    label: 'hand-to-quarterly',
  },
  gmail: {
    events: { new_mail: true },
    from: ['boss@example.com'],
    subject: ['Q4 budget'],
    label: null,
    since: '2026-12-01T00:00:00.000Z',
  },
};

function botId(n: number): BotId {
  const id = `bot_01jx${String(n).padStart(22, '0')}`;
  if (!isBotId(id)) throw new Error(`Not a Bot id: ${id}`);
  return id;
}

function bot(n: number, patch: Partial<BotRecord> = {}): BotRecord {
  return {
    botId: botId(n),
    kind: 'custom',
    name: 'Quarterly Plan Bot',
    description: 'Drafts the plan',
    glyph: { kind: 'default' },
    pins: [
      { projectId: 'acme-acquisition-plan', pinnedAt: '2026-12-20T10:00:00Z' },
      {
        projectId: '/Users/someone/projects/plan',
        pinnedAt: '2026-12-20T10:00:00Z',
      },
    ],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: 'chat-1',
    primaryRevision: 1,
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-20T10:00:00Z',
    revision: 1,
    deletedAt: null,
    ...patch,
  };
}

function sha(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface Harness {
  readonly captured: Array<{
    event: BotUsageEvent;
    properties: DesktopInstrumentationContext;
  }>;
  readonly reads: { registry: number; settings: number; day: number };
  readonly state: {
    enabled: boolean;
    records: BotRecord[] | null;
    settings: Map<string, BotUsageSettingsFacts>;
    day: BotUsageDayRead;
    failDayWrite: boolean;
    now: number;
    context: WorkspaceContext | undefined;
  };
  readonly deps: BotUsageEventsDependencies;
}

function harness(): Harness {
  const captured: Harness['captured'] = [];
  const reads = { registry: 0, settings: 0, day: 0 };
  const state: Harness['state'] = {
    enabled: true,
    records: [],
    settings: new Map(),
    day: { kind: 'missing' },
    failDayWrite: false,
    now: Date.parse('2026-12-21T12:00:00Z'),
    context: { kind: 'organization', organizationId: ORG_ID },
  };
  const deps: BotUsageEventsDependencies = {
    capture: (event, properties): void => {
      captured.push({ event, properties });
    },
    captureEnabled: (): boolean => state.enabled,
    botsEnabled: (): boolean => true,
    readRegistry: (): Promise<readonly BotRecord[] | null> => {
      reads.registry += 1;
      // A copy per read: later commits never rewrite an earlier read.
      return Promise.resolve(
        state.records === null
          ? null
          : state.records.map((record) => structuredClone(record)),
      );
    },
    readSettings: (id: string): Promise<BotUsageSettingsFacts> => {
      reads.settings += 1;
      const settings = state.settings.get(id);
      return settings === undefined
        ? Promise.reject(new Error('unreadable'))
        : Promise.resolve(settings);
    },
    workspaceContext: (): WorkspaceContext | undefined => state.context,
    dayStore: {
      read: (): Promise<BotUsageDayRead> => {
        reads.day += 1;
        return Promise.resolve(state.day);
      },
      write: (day: string): Promise<void> => {
        if (state.failDayWrite) return Promise.reject(new Error('disk full'));
        state.day = { kind: 'day', day };
        return Promise.resolve();
      },
    },
    now: (): number => state.now,
    appVersion: '1.2.3',
  };
  return { captured, reads, state, deps };
}

function saved(triggers: BotTriggerSettings): Promise<BotSettingsSaveResult> {
  return Promise.resolve({ kind: 'triggers', triggers });
}

export function registerBotUsageEventsSuite(): void {
  describe('anonymous Bot usage events (CAN-10679)', () => {
    it('sends exactly the allow-listed keys per event and nothing that names a Bot, project or trigger', async () => {
      const h = harness();
      h.state.settings.set(botId(1), {
        triggers: LINEAR_AND_GMAIL,
        createdFromTemplate: { id: 'pr-reviewer' },
        installedFrom: {
          source: { kind: 'shared', sharedBotId: 'share_abc123' },
        },
      });
      const events = createBotUsageEvents(h.deps);
      await events.rebaseline();
      h.state.records = [bot(1)];
      await events.reconcile();
      h.state.records = [bot(1, { pins: [], showInSidebar: false })];
      await events.reconcile();
      await events.maybeSendInventory();
      await events.observeTriggerSave(
        botId(1),
        { op: 'remove', source: 'gmail' },
        () => saved({ ...LINEAR_AND_GMAIL, gmail: null }),
      );
      await events.observeTriggerSave(
        botId(1),
        { op: 'setUp', source: 'github' },
        () =>
          saved({
            ...LINEAR_AND_GMAIL,
            gmail: null,
            github: {
              events: {
                ci_failed: true,
                pr_merged: true,
                review_requested: true,
              },
            },
          }),
      );
      h.state.records = [bot(1, { deletedAt: '2026-12-21T12:00:00Z' })];
      await events.reconcile();

      const keys = Object.fromEntries(
        h.captured.map(({ event, properties }) => [
          event,
          Object.keys(properties).sort(),
        ]),
      );
      expect(keys).toEqual({
        'bots:bot_create': [
          'app_version',
          'bot_id',
          'bot_kind',
          'created_timestamp',
          'organization_id',
          'pin_count',
          'pinned_project_id_hashes',
          'scope_kind',
        ],
        'bots:pins_update': [
          'app_version',
          'bot_id',
          'bot_kind',
          'pin_count',
          'pinned_project_id_hashes',
        ],
        'bots:visibility_update': [
          'app_version',
          'bot_id',
          'bot_kind',
          'is_shown',
        ],
        'bots:inventory_send': [
          'app_version',
          'bot_id',
          'bot_kind',
          'created_timestamp',
          'is_from_share',
          'organization_id',
          'pin_count',
          'pinned_project_id_hashes',
          'scope_kind',
          'share_id',
          'template_id',
          'trigger_kinds',
        ],
        'bots:trigger_remove': ['app_version', 'bot_id', 'trigger_kind'],
        'bots:trigger_add': ['app_version', 'bot_id', 'trigger_kind'],
        'bots:bot_delete': ['app_version', 'bot_id', 'bot_kind'],
      });
      expect(h.captured.map(({ event }) => event)).toEqual([
        'bots:bot_create',
        'bots:pins_update',
        'bots:visibility_update',
        'bots:inventory_send',
        'bots:trigger_remove',
        'bots:trigger_add',
        'bots:bot_delete',
      ]);
      const sent = JSON.stringify(h.captured);
      for (const secret of SECRETS) expect(sent).not.toContain(secret);
      expect(h.captured[0].properties).toEqual({
        bot_id: botId(1),
        bot_kind: 'custom',
        scope_kind: 'organization',
        organization_id: ORG_ID,
        pinned_project_id_hashes: [
          sha('/Users/someone/projects/plan'),
          sha('acme-acquisition-plan'),
        ]
          .sort()
          .join(','),
        pin_count: 2,
        created_timestamp: '2026-12-20T10:00:00.000Z',
        app_version: '1.2.3',
      });
      expect(h.captured[3].properties).toMatchObject({
        scope_kind: 'unknown',
        organization_id: null,
        template_id: 'pr-reviewer',
        is_from_share: true,
        share_id: 'share_abc123',
        trigger_kinds: 'gmail,linear',
      });
      expect(h.captured[4].properties.trigger_kind).toBe('gmail');
      expect(h.captured[5].properties.trigger_kind).toBe('github');
    });

    it('reads and sends nothing while Usage analytics is off', async () => {
      const h = harness();
      h.state.enabled = false;
      h.state.settings.set(botId(1), {
        triggers: EMPTY_BOT_TRIGGER_SETTINGS,
        createdFromTemplate: null,
        installedFrom: null,
      });
      const events = createBotUsageEvents(h.deps);
      await events.rebaseline();
      h.state.records = [bot(1)];
      await events.reconcile();
      await events.maybeSendInventory();
      await events.observeTriggerSave(
        botId(1),
        { op: 'setUp', source: 'webhook' },
        () =>
          saved({
            ...EMPTY_BOT_TRIGGER_SETTINGS,
            webhook: { events: { call: true }, webhookId: null },
          }),
      );
      expect(h.captured).toEqual([]);
      expect(h.reads).toEqual({ registry: 0, settings: 0, day: 0 });
      expect(h.state.day).toEqual({ kind: 'missing' });
    });

    it('reports each committed change once, never what happened before the baseline or while off', async () => {
      const h = harness();
      h.state.records = [bot(1)];
      const events = createBotUsageEvents(h.deps);
      await events.rebaseline();
      await events.reconcile();
      // A replayed registry_changed or a retried write changes nothing.
      await events.reconcile();
      expect(h.captured).toEqual([]);

      // An unreadable registry is skipped, never read as every Bot deleted.
      h.state.records = null;
      await events.reconcile();
      h.state.records = [bot(1), bot(2)];
      await events.reconcile();
      await events.reconcile();
      expect(h.captured.map(({ event }) => event)).toEqual(['bots:bot_create']);

      // Capture off then on: changes in between are never reported.
      h.state.enabled = false;
      events.clear();
      h.state.records = [bot(1), bot(2), bot(3)];
      await events.reconcile();
      h.state.enabled = true;
      await events.rebaseline();
      expect(h.captured).toHaveLength(1);

      // Delete, then restore: one delete, no create.
      h.state.records = [
        bot(1),
        bot(2, { deletedAt: '2026-12-21T12:00:00Z' }),
        bot(3),
      ];
      await events.reconcile();
      h.state.records = [bot(1), bot(2), bot(3)];
      await events.reconcile();
      h.state.records = [bot(1), bot(3)];
      await events.reconcile();
      expect(h.captured.map(({ event }) => event)).toEqual([
        'bots:bot_create',
        'bots:bot_delete',
        'bots:bot_delete',
      ]);
      // While capture is off, a change reads and sends nothing.
      h.state.records = [bot(1, { pins: [] }), bot(3)];
      h.state.enabled = false;
      await events.reconcile();
      expect(h.captured).toHaveLength(3);
    });

    // The host's hourly setInterval check calls maybeSendInventory; an app left
    // open past UTC midnight sends the next day's inventory on its next tick.
    it('sends the inventory at most once per UTC day, across restarts and a clock moved back', async () => {
      const h = harness();
      h.state.records = [
        bot(1),
        bot(2, {
          archive: { state: 'archived', since: '2026-12-20T10:00:00Z' },
        }),
        bot(3, { deletedAt: '2026-12-20T10:00:00Z' }),
        bot(4, { kind: 'default' }),
      ];
      // Bot 1's settings are unreadable: its row still goes, without them.
      h.state.failDayWrite = true;
      const first = createBotUsageEvents(h.deps);
      await first.maybeSendInventory();
      expect(h.captured).toEqual([]);

      h.state.failDayWrite = false;
      await first.maybeSendInventory();
      expect(h.captured.map(({ properties }) => properties.bot_id)).toEqual([
        botId(1),
        botId(4),
      ]);
      expect(h.captured[0].properties).toMatchObject({
        template_id: null,
        is_from_share: false,
        share_id: null,
        trigger_kinds: null,
      });
      expect(h.captured[1].properties.bot_kind).toBe('default');
      expect(h.state.day).toEqual({ kind: 'day', day: '2026-12-21' });

      const restarted = createBotUsageEvents(h.deps);
      await restarted.maybeSendInventory();
      h.state.now = Date.parse('2026-12-20T23:00:00Z');
      await restarted.maybeSendInventory();
      expect(h.captured).toHaveLength(2);

      h.state.now = Date.parse('2026-12-22T00:05:00Z');
      await restarted.maybeSendInventory();
      expect(h.captured).toHaveLength(4);
    });

    it('reports a trigger source once per real change, and nothing it cannot judge', async () => {
      const h = harness();
      const github: BotTriggerSettings = {
        ...EMPTY_BOT_TRIGGER_SETTINGS,
        github: {
          events: { ci_failed: true, pr_merged: true, review_requested: true },
        },
      };
      const events = createBotUsageEvents(h.deps);
      // After a restart nothing is known and the stored triggers can't be read.
      await events.observeTriggerSave(
        botId(1),
        { op: 'setUp', source: 'github' },
        () => saved(github),
      );
      expect(h.captured).toEqual([]);
      // A repeat of a source already set up adds nothing.
      await events.observeTriggerSave(
        botId(1),
        { op: 'setUp', source: 'github' },
        () => saved(github),
      );
      await events.observeTriggerSave(
        botId(1),
        { op: 'setEvent', source: 'github', kind: 'ci_failed', on: false },
        () => saved(github),
      );
      expect(h.captured).toEqual([]);

      // Seeded from disk before the save on a Bot not seen this launch.
      h.state.settings.set(botId(2), {
        triggers: EMPTY_BOT_TRIGGER_SETTINGS,
        createdFromTemplate: null,
        installedFrom: null,
      });
      await events.observeTriggerSave(
        botId(2),
        { op: 'setWebhookId', webhookId: 'hook_1' },
        () =>
          saved({
            ...EMPTY_BOT_TRIGGER_SETTINGS,
            webhook: { events: { call: true }, webhookId: 'hook_1' },
          }),
      );
      // A refused save and a lost reply report nothing.
      await events.observeTriggerSave(
        botId(1),
        { op: 'remove', source: 'github' },
        () =>
          Promise.resolve({ kind: 'refused', reason: 'settings_unreadable' }),
      );
      await expect(
        events.observeTriggerSave(
          botId(2),
          { op: 'remove', source: 'webhook' },
          () => Promise.reject(new Error('reply lost')),
        ),
      ).rejects.toThrow('reply lost');
      // Two overlapping saves of one source (a double-click, a second
      // window) report it once.
      h.state.settings.set(botId(3), {
        triggers: EMPTY_BOT_TRIGGER_SETTINGS,
        createdFromTemplate: null,
        installedFrom: null,
      });
      await Promise.all([
        events.observeTriggerSave(
          botId(3),
          { op: 'setUp', source: 'github' },
          () => saved(github),
        ),
        events.observeTriggerSave(
          botId(3),
          { op: 'setUp', source: 'github' },
          () => saved(github),
        ),
      ]);
      expect(
        h.captured.map(({ event, properties }) => [
          event,
          properties.trigger_kind,
        ]),
      ).toEqual([
        ['bots:trigger_add', 'webhook'],
        ['bots:trigger_add', 'github'],
      ]);
    });
  });
}
