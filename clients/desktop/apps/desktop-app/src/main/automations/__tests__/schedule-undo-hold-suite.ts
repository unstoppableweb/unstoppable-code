import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  definitionDigest,
  parseRollbackDisabledEntries,
  pendingDefinitionDigest,
  rollbackHoldsScope,
  runDigest,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
} from '@canopy/core-runtime/node/automation/rollback-holds';
import type {
  AutomationUpdateRequest,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import * as store from '../../lib/daemon-automation-store-route';
import { rollbackHolds } from '../../../../../core-daemon/src/chat-queued-row-sender';
import {
  recordScheduleWrite,
  scheduleInstallWriteRefusal,
} from '../schedule-provenance';
import {
  holdScheduleFailClosed,
  isScheduleHeldFailClosed,
  whenRollbackDisabledLoaded,
} from '../schedule-fail-closed-hold';
import { AutomationsService, type AutomationTrustedUpdate } from '../service';
import {
  installSharedAutomation,
  type SharedAutomationInstaller,
} from '../shared-automation-install';

const ID = 'schedule-1';
const AT = '2026-12-26T09:00:00.000Z';
const DUE = '2026-12-27T09:00:00.000Z';
const INSTALLED_AT = '2026-12-28T09:00:00.000Z';
const HOLDS = 'automation-rollback-holds.json';
const PACKAGE = { version: 1 as const, digest: `pp:v1:${'c'.repeat(43)}` };
const NOT_UNDONE =
  "This schedule is stopped because an update to it or its workflow wasn't fully undone. Edit the updated schedule or install its update again.";
const INSTALLER: SharedAutomationInstaller = {
  provenance: { actor: { kind: 'person' }, via: 'desktop' },
};

interface StoredFile {
  version: 1;
  updatedAt: string;
  activities: ScheduledActivity[];
  recentRuns: { status: string; scheduledFor: string; error?: string }[];
}

interface Seen {
  readonly name: string;
  readonly heldInFile: boolean;
  readonly heldInMemory: boolean;
}

interface Place {
  readonly root: string;
  readonly file: StoredFile;
  readonly service: AutomationsService;
  readonly seen: Seen[];
  readonly onWrite: (run: (next: ScheduledActivity) => Promise<void>) => void;
  readonly refuseUndo: (after?: 'after its first write') => void;
  readonly install: (
    automation?: Partial<InstallSharedAutomationRequest['share']['automation']>,
  ) => Promise<InstallSharedAutomationResponse>;
  readonly held: () => Promise<boolean>;
  readonly raw: () => Promise<string>;
}

const scheduleOf = (
  extra: Partial<ScheduledActivity> = {},
): ScheduledActivity => ({
  version: 1,
  id: ID,
  name: 'Morning report',
  enabled: true,
  schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
  action: {
    type: 'worktree_pipeline',
    target: { kind: 'global' },
    pipelineId: 'code-review-claude',
    pipelineSource: 'bundled',
    inputs: {},
  },
  installedFrom: {
    remoteId: 'share-1',
    contentHash: 'a'.repeat(64),
    installedAt: AT,
  },
  failureCount: 0,
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

const requestOf = (
  automation: Partial<
    InstallSharedAutomationRequest['share']['automation']
  > = {},
): InstallSharedAutomationRequest => ({
  source: 'shared',
  existingAutomationId: ID,
  installedAt: INSTALLED_AT,
  bindings: {
    pipelineResolution: { status: 'resolved', scopes: ['global'] },
  },
  share: {
    id: 'share-1',
    contentHash: 'b'.repeat(64),
    automation: {
      version: 6,
      name: 'Evening report',
      description: '',
      trigger: { kind: 'cron', expression: '0 18 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipeline: { source: 'bundled', pipelineId: 'code-review-codex' },
        inputKeys: [],
      },
      capabilityPackage: PACKAGE,
      hasRunCondition: false,
      ...automation,
    },
  },
});

async function place(
  schedule: ScheduledActivity,
  holds?: readonly unknown[],
): Promise<Place> {
  const root = await mkdtemp(join(tmpdir(), 'schedule-undo-hold-'));
  process.env.CANOPY_DATA_DIR = root;
  if (holds)
    await writeFile(
      join(root, HOLDS),
      JSON.stringify({ version: 1, entries: holds }),
    );
  await whenRollbackDisabledLoaded();
  const file: StoredFile = {
    version: 1,
    updatedAt: AT,
    activities: [schedule],
    recentRuns: [],
  };
  const service = new AutomationsService();
  service.configure({ getMainWindow: () => null } as never);
  const seen: Seen[] = [];
  let written = Date.parse(AT);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline.'));
  jest
    .spyOn(store, 'commitAutomationState')
    .mockResolvedValue({ revision: 'e'.repeat(64), updatedAt: AT });
  let onWrite: (next: ScheduledActivity) => Promise<void> = () =>
    Promise.resolve();
  const held = (): Promise<boolean> =>
    rollbackHolds(root, { nativeAutomationScheduleId: ID });
  Object.assign(service, {
    ensureFile: () => Promise.resolve(file),
    storeRevision: 'd'.repeat(64),
    list: () =>
      Promise.resolve({
        activities: structuredClone(file.activities),
        recentRuns: [],
      }),
  });
  let refusesUndo = false;
  let undoWrites = 0;
  jest
    .spyOn(service, 'update')
    .mockImplementation(
      async (
        { id, ...changes }: AutomationUpdateRequest,
        _authorize,
        _context,
        trusted: AutomationTrustedUpdate = {},
      ) => {
        const index = file.activities.findIndex((entry) => entry.id === id);
        const stored = file.activities[index];
        if (changes.name !== 'Evening report') undoWrites += 1;
        if (!stored) return { ok: false, error: 'Activity not found.' };
        const refusal =
          scheduleInstallWriteRefusal(stored) ??
          (refusesUndo && undoWrites > 0 ? 'The disk is full.' : undefined);
        if (refusal) return { ok: false, error: refusal };
        written += 1_000;
        const next = {
          ...stored,
          ...changes,
          updatedAt: new Date(written).toISOString(),
        } as ScheduledActivity;
        if (changes.targetRequirement === null) delete next.targetRequirement;
        recordScheduleWrite(
          stored,
          next,
          trusted.provenance ?? null,
          (action) => action,
        );
        seen.push({
          name: next.name,
          heldInFile: await held(),
          heldInMemory: isScheduleHeldFailClosed(ID),
        });
        await onWrite(next);
        file.activities[index] = next;
        trusted.onScheduleCommitted?.(next);
        return { ok: true, activity: structuredClone(next) };
      },
    );
  return {
    root,
    file,
    service,
    seen,
    install: (automation) =>
      installSharedAutomation(requestOf(automation), INSTALLER, service),
    held,
    raw: () => readFile(join(root, HOLDS), 'utf8'),
    refuseUndo: (after) => {
      refusesUndo = true;
      if (after) undoWrites = -1;
    },
    onWrite: (run) => {
      onWrite = run;
    },
  };
}

const stops = (
  raw: string,
  activities: readonly ScheduledActivity[],
): boolean =>
  rollbackHoldsScope(parseRollbackDisabledEntries(raw), activities, {
    scheduleIds: [ID],
    pipelineIds: [],
  });

const later = (
  schedule: ScheduledActivity,
  changes: Partial<ScheduledActivity>,
): ScheduledActivity => ({ ...schedule, ...changes, updatedAt: INSTALLED_AT });

async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Expected ${what}`);
}

const UPDATE = { name: 'Evening report', heldInFile: false };
const UNDO = { name: 'Morning report', heldInFile: true, heldInMemory: true };

export function registerScheduleUndoHoldSuite(): void {
  describe('the hold of a schedule while its failed update is undone (CAN-9909)', () => {
    const { CANOPY_DATA_DIR: before } = process.env;
    const places: Place[] = [];
    const at = async (...args: Parameters<typeof place>): Promise<Place> => {
      const made = await place(...args);
      places.push(made);
      return made;
    };

    afterEach(async () => {
      for (const { root, service } of places.splice(0)) {
        await service.dispose();
        await rm(root, { recursive: true, force: true });
      }
      if (before === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = before;
      jest.restoreAllMocks();
    });

    it('is in the file before the first undo write, and gone from it once the undo is done', async () => {
      const { install, seen, held, file } = await at(scheduleOf());
      await expect(install()).resolves.toMatchObject({ ok: false });
      expect(seen).toMatchObject([UPDATE, UNDO]);
      await expect(held()).resolves.toBe(false);
      expect(isScheduleHeldFailClosed(ID)).toBe(false);
      expect(file.activities).toMatchObject([
        { name: 'Morning report', enabled: true },
      ]);
    });

    it('still undoes the update when the hold cannot be saved, held in memory only', async () => {
      const { root, install, seen, file } = await at(scheduleOf());
      await mkdir(join(root, HOLDS, 'in-the-way'), { recursive: true });
      await install();
      expect(seen.at(-1)).toMatchObject({
        name: 'Morning report',
        heldInMemory: true,
      });
      expect(file.activities).toMatchObject([{ name: 'Morning report' }]);
      expect(isScheduleHeldFailClosed(ID)).toBe(false);
    });

    it('tries again until a hold that could not be removed is gone', async () => {
      const { root, install, onWrite, raw, held } = await at(scheduleOf());
      let stale = '';
      onWrite(async ({ name }) => {
        if (name !== 'Morning report') return;
        stale = await raw();
        await rm(join(root, HOLDS));
        await mkdir(join(root, HOLDS, 'in-the-way'), { recursive: true });
      });
      await install();
      expect(isScheduleHeldFailClosed(ID)).toBe(false);
      await rm(join(root, HOLDS), { recursive: true });
      await writeFile(join(root, HOLDS), stale);
      await expect(held()).resolves.toBe(true);
      await until(async () => !(await held()), 'the hold to be removed');
    }, 20_000);

    it('puts back the hold of an earlier update that was not undone', async () => {
      const off = scheduleOf({ enabled: false });
      const { install, onWrite, raw, file } = await at(off, [
        {
          scheduleId: ID,
          updatedAt: off.updatedAt,
          definitionDigest: definitionDigest(off),
          runDigest: runDigest(off),
          pipelineIds: ['pipeline-1'],
        },
      ]);
      const during: unknown[] = [];
      onWrite(async ({ name }) => {
        if (name === 'Morning report')
          during.push(...parseRollbackDisabledEntries(await raw()));
      });
      await install();
      expect(during).toMatchObject([
        { pipelineIds: new Set(['pipeline-1']), pending: true },
      ]);
      expect(file.activities).toMatchObject([
        { name: 'Morning report', enabled: false },
      ]);
      expect(parseRollbackDisabledEntries(await raw())).toMatchObject([
        {
          scheduleId: ID,
          pipelineIds: new Set(['pipeline-1']),
          pending: false,
        },
      ]);
      expect(stops(await raw(), file.activities)).toBe(true);
      expect(
        stops(await raw(), [
          later(file.activities[0] ?? off, { enabled: true }),
        ]),
      ).toBe(false);
    });

    it('stays when the package cannot be put back, and the schedule is turned off', async () => {
      const withPackage = scheduleOf();
      const { install, seen, raw, file } = await at({
        ...withPackage,
        installedFrom: {
          ...withPackage.installedFrom,
          capabilityPackage: PACKAGE,
        } as ScheduledActivity['installedFrom'],
      });
      const answer = await install({ capabilityPackage: undefined });
      expect(answer).toMatchObject({
        rollbackFailures: [{ part: 'schedule' }, { part: 'schedule' }],
      });
      expect(seen.at(-1)).toMatchObject({
        heldInFile: true,
        heldInMemory: true,
      });
      expect(file.activities).toMatchObject([{ enabled: false }]);
      expect(isScheduleHeldFailClosed(ID)).toBe(false);
      expect(parseRollbackDisabledEntries(await raw())).toMatchObject([
        { scheduleId: ID, pending: false },
      ]);
      expect(stops(await raw(), file.activities)).toBe(true);
    }, 30_000);

    describe('when the undo itself reports a failure', () => {
      const stopsWithReason = async ({
        service,
        file,
        held,
      }: Place): Promise<void> => {
        await expect(held()).resolves.toBe(true);
        file.activities = file.activities.map((schedule) => ({
          ...schedule,
          enabled: true,
          nextRunAt: DUE,
        }));
        await service['runDueCheck']();
        expect(file.recentRuns).toMatchObject([
          { status: 'failure', scheduledFor: DUE, error: NOT_UNDONE },
        ]);
        await expect(held()).resolves.toBe(true);
      };
      const failUndo = async (holds?: readonly unknown[]): Promise<Place> => {
        const made = await at(scheduleOf(), holds);
        made.refuseUndo();
        await expect(made.install()).resolves.toMatchObject({
          rollbackFailures: [
            { part: 'schedule', message: 'The disk is full.' },
          ],
        });
        expect(isScheduleHeldFailClosed(ID)).toBe(false);
        return made;
      };

      it('the schedule stays stopped while the app stays open, and says why', async () => {
        await stopsWithReason(await failUndo());
      });

      it('it stays stopped after a restart too, until it is edited', async () => {
        const { file, raw } = await failUndo();
        const [schedule] = file.activities;
        if (!schedule) throw new Error('Expected the schedule');
        const { entries } = JSON.parse(await raw()) as { entries: unknown[] };
        const restarted = await at(schedule, entries);
        await stopsWithReason(restarted);
        restarted.file.activities = [later(schedule, { name: 'My report' })];
        await restarted.service['writeFile'](restarted.file as never);
        await until(
          async () => !(await restarted.held()),
          'the hold to be removed',
        );
      });

      it('it stays stopped when the undo failed after the schedule was written back and left a small difference', async () => {
        const made = await at(scheduleOf());
        made.refuseUndo('after its first write');
        made.onWrite((next) => {
          if (next.name === 'Morning report')
            Object.assign(next, {
              enabled: false,
              targetRequirementCleared: true,
            });
          return Promise.resolve();
        });
        await expect(made.install()).resolves.toMatchObject({
          rollbackFailures: [
            { part: 'schedule', message: 'The disk is full.' },
          ],
        });
        expect(made.file.activities).toMatchObject([
          { name: 'Morning report', targetRequirementCleared: true },
        ]);
        await stopsWithReason(made);
      });

      it('it still holds the workflows of an earlier update that was not undone', async () => {
        const schedule = scheduleOf();
        const { raw } = await failUndo([
          {
            scheduleId: ID,
            updatedAt: schedule.updatedAt,
            definitionDigest: pendingDefinitionDigest(schedule),
            runDigest: runDigest(schedule),
            pipelineIds: ['pipeline-1'],
            pending: true,
          },
        ]);
        expect(parseRollbackDisabledEntries(await raw())).toMatchObject([
          { pipelineIds: new Set(['pipeline-1']), pending: true },
        ]);
      });
    });

    describe('when the app dies during the undo', () => {
      const dieDuringUndo = async (
        extra: Partial<ScheduledActivity> = {},
      ): Promise<{
        readonly left: string;
        readonly half: ScheduledActivity;
        readonly undone: ScheduledActivity;
      }> => {
        const { install, onWrite, raw, file } = await at(scheduleOf(extra));
        let left = '';
        let half: ScheduledActivity | undefined;
        onWrite(async ({ name }) => {
          if (name !== 'Morning report') return;
          left = await raw();
          half = structuredClone(file.activities[0]);
        });
        await install();
        const undone = file.activities[0];
        if (!half || !undone) throw new Error('Expected an undone update');
        return { left, half, undone };
      };
      const entriesOf = (raw: string): readonly unknown[] =>
        (JSON.parse(raw) as { entries: unknown[] }).entries;

      it('the schedule stays stopped before and after its last undo write, until it is edited or deleted', async () => {
        const { left, half, undone } = await dieDuringUndo();
        for (const schedule of [half, undone]) {
          expect(stops(left, [schedule])).toBe(true);
          expect(stops(left, [later(schedule, { enabled: false })])).toBe(true);
          expect(stops(left, [later(schedule, { name: 'My report' })])).toBe(
            false,
          );
        }
        expect(stops(left, [])).toBe(false);
      });

      it.each(['edited', 'deleted'])(
        'its hold leaves the file as soon as the schedule is %s',
        async (how) => {
          const { left, undone } = await dieDuringUndo();
          const { service, file, held } = await at(undone, entriesOf(left));
          await expect(held()).resolves.toBe(true);
          file.activities =
            how === 'edited' ? [later(undone, { name: 'My report' })] : [];
          await service['writeFile'](file as never);
          await until(async () => !(await held()), 'the hold to be removed');
        },
      );

      it('its hold leaves the file once the update is installed again', async () => {
        const { left, undone } = await dieDuringUndo();
        const { install, held } = await at(undone, entriesOf(left));
        await expect(
          install({ capabilityPackage: undefined }),
        ).resolves.toMatchObject({ ok: true });
        await expect(held()).resolves.toBe(false);
      });

      it.each<[string, Partial<ScheduledActivity>]>([
        ['', {}],
        [
          ', also when it was waiting for a usage limit',
          {
            usageLimitWait: {
              provider: 'claude',
              scheduledFor: DUE,
              since: AT,
            },
          },
        ],
        [
          ', also when it was waiting for memory',
          { memoryHold: { scheduledFor: DUE, since: AT } },
        ],
      ])(
        'a run that is due is listed as failed, once, with the reason%s',
        async (_when, waiting) => {
          const { left, undone } = await dieDuringUndo(waiting);
          expect(undone).toMatchObject(waiting);
          const { service, file, held } = await at(
            { ...undone, nextRunAt: DUE },
            entriesOf(left),
          );
          await service['runDueCheck']();
          expect(file.recentRuns).toMatchObject([
            { status: 'failure', scheduledFor: DUE, error: NOT_UNDONE },
          ]);
          expect(file.activities).toMatchObject([
            { lastResult: { status: 'failure', message: NOT_UNDONE } },
          ]);
          expect(stops(left, file.activities)).toBe(true);
          await service['runDueCheck']();
          expect(file.recentRuns).toHaveLength(1);
          expect(stops(left, file.activities)).toBe(true);
          await expect(held()).resolves.toBe(true);
        },
      );

      it('Run now gives the reason too, and another one while an undo is still running', async () => {
        const schedule = scheduleOf({ installedFrom: undefined });
        const { service } = await at(schedule, [
          {
            scheduleId: ID,
            updatedAt: schedule.updatedAt,
            definitionDigest: pendingDefinitionDigest(schedule),
            runDigest: runDigest(schedule),
            pipelineIds: [],
            pending: true,
          },
        ]);
        const runNow = (): Promise<unknown> => service.runNow({ id: ID });
        await expect(runNow()).resolves.toEqual({
          ok: false,
          error: NOT_UNDONE,
        });
        const release = holdScheduleFailClosed(ID);
        await expect(runNow()).resolves.toEqual({
          ok: false,
          error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
        });
        release();
      });

      it.each([
        [
          'while an undo is still running',
          (): (() => void) => holdScheduleFailClosed(ID),
        ],
        ['when the holds cannot be read', undefined],
      ])('a due run only waits %s', async (_when, hold) => {
        const { service, file } = await at(
          scheduleOf({ nextRunAt: DUE }),
          hold ? undefined : [{ unreadable: true }],
        );
        const release = hold?.();
        await service['runDueCheck']();
        expect(file.recentRuns).toEqual([]);
        release?.();
      });
    });
  });
}
