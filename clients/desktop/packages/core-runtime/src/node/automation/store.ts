import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AUTOMATION_STATE_KNOWN_FIELDS,
  AutomationStateCommitSchema,
  AutomationStateResultSchema,
  AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE,
  StoredAutomationRunSchema,
  type AutomationEdit,
  type AutomationRunSettle,
  type AutomationRunSettled,
  type AutomationStateCommit,
  type AutomationStateResult,
  type AutomationRunFind,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import { assertAdmittedWriter } from '../../storage/writer-authority';
import { whenMissing } from '../file-set-backup';
import {
  ensureAutomationBackup,
  type FlushAutomationDirectory,
} from './backup';
import { automationRunArchiveFilePath } from './run-archive';
import { keptRecentRuns, storedActivities } from './scheduler';
import { applyRunEnd } from './settlement';
import {
  AutomationRunArchiveWriter,
  isAutomationRunArchiveRecord,
} from './run-archive-writer';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
async function regular(path: string, directory = false): Promise<void> {
  const info = await lstat(path).catch(whenMissing(undefined));
  if (
    info &&
    !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
  )
    throw new Error('Invalid automation storage entry');
}

/** One instance per owned data root, shared by every desktop connection. */
export class AutomationStore {
  private tail: Promise<void> = Promise.resolve();
  private backedUp = false;
  private readonly archive: AutomationRunArchiveWriter;
  private readonly file: string;
  constructor(
    private readonly root: string,
    private readonly flush: FlushAutomationDirectory,
    private readonly flushRequiresWriteHandle: boolean,
  ) {
    this.file = join(root, 'automations.json');
    this.archive = new AutomationRunArchiveWriter((id) =>
      automationRunArchiveFilePath(root, id),
    );
  }

  private enqueue<T>(
    signal: AbortSignal,
    write: boolean,
    work: () => Promise<T>,
  ): Promise<T> {
    const result = this.tail.then(async () => {
      signal.throwIfAborted();
      try {
        await regular(this.file);
        await regular(join(this.root, 'automation-runs'), true);
        if (write) {
          assertAdmittedWriter(
            'automations',
            'daemon',
            'packages/core-runtime/src/node/automation/store.ts',
            STORAGE_OWNERSHIP,
          );
          assertAdmittedWriter(
            'automation_runs',
            'daemon',
            'packages/core-runtime/src/node/automation/run-archive-writer.ts',
            STORAGE_OWNERSHIP,
          );
          if (!this.backedUp) {
            await ensureAutomationBackup(
              this.root,
              this.flush,
              this.flushRequiresWriteHandle,
            );
            this.backedUp = true;
          }
        }
        signal.throwIfAborted();
        return await work();
      } catch (error) {
        if (error instanceof CanopyOperationError || signal.aborted)
          throw error;
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            code: 'core.automation.unreadable',
            message: 'Automation storage is unavailable.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async load(): Promise<AutomationStateResult> {
    const raw = await readFile(this.file, 'utf8').catch(whenMissing(null));
    if (raw === null) return { revision: null, state: null };
    const parsed: unknown = JSON.parse(raw);
    return AutomationStateResultSchema.parse({
      revision: digest(raw),
      state: parsed,
    });
  }

  get(signal: AbortSignal): Promise<AutomationStateResult> {
    return this.enqueue(signal, false, () => this.load());
  }

  commit(
    input: AutomationStateCommit,
    signal: AbortSignal,
    edit?: AutomationEdit,
  ): Promise<{ revision: string; updatedAt: string }> {
    return this.enqueue(signal, true, async () =>
      this.save(await this.load(), input, signal, edit),
    );
  }

  private async save(
    current: AutomationStateResult,
    input: AutomationStateCommit,
    signal: AbortSignal,
    edit?: AutomationEdit,
  ): Promise<{ revision: string; updatedAt: string }> {
    {
      if (current.revision !== input.expectedRevision)
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'core.automation.revisionChanged',
          message: 'The saved workflows changed. Reload before saving.',
          retry: { kind: 'never' },
        });
      const {
        activities,
        recentRuns,
        removedScheduleHistory,
        pendingGrantRevocations,
      } = input;
      if (new Set(activities.map((row) => row.id)).size !== activities.length)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Duplicate automation id.',
          retry: { kind: 'never' },
        });
      // Additional records may change during an install handoff. No other
      // schedule may appear or disappear in a targeted transaction.
      if (edit) {
        const ids = new Set<string>();
        for (const row of current.state?.activities ?? []) {
          if (
            row &&
            typeof row === 'object' &&
            'id' in row &&
            typeof row.id === 'string'
          )
            ids.add(row.id);
        }
        const exists = ids.has(edit.activityId);
        if (edit.kind === 'delete') ids.delete(edit.activityId);
        if (edit.kind === 'create') ids.add(edit.activityId);
        if (
          exists === (edit.kind === 'create') ||
          ids.size !== activities.length ||
          activities.some((row) => !ids.has(row.id)) ||
          (edit.kind === 'delete' &&
            recentRuns.some((run) => run.activityId === edit.activityId))
        ) {
          throw new CanopyOperationError({
            kind: 'conflict',
            code: 'core.automation.revisionChanged',
            message: 'The workflow edit does not match the saved schedules.',
            retry: { kind: 'never' },
          });
        }
      }
      const updatedAt = new Date().toISOString();
      // Fields a newer desktop wrote survive a save by this one.
      const known: ReadonlySet<string> = new Set(AUTOMATION_STATE_KNOWN_FIELDS);
      const unknownFields = Object.fromEntries(
        Object.entries(current.state ?? {}).filter(([key]) => !known.has(key)),
      );
      const saved = {
        ...unknownFields,
        version: 1,
        updatedAt,
        activities,
        recentRuns,
        removedScheduleHistory,
        pendingGrantRevocations,
      };
      // Never save a file this store's own load would refuse (for example
      // an activity over the per-record size bound): it would block every
      // later read and edit.
      if (
        !AutomationStateResultSchema.shape.state.safeParse(
          JSON.parse(JSON.stringify(saved)),
        ).success
      )
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'The workflow change is too large to save.',
          retry: { kind: 'never' },
        });
      const text = JSON.stringify(saved, null, 2) + '\n';
      const stage = join(this.root, '.automations-' + randomUUID() + '.tmp');
      let renamed = false;
      try {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only automations.json, never the automation-runs archive.
        await writeFile(stage, text, { flag: 'wx', mode: 0o600, flush: true });
        signal.throwIfAborted();
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only automations.json, never the automation-runs archive.
        await rename(stage, this.file);
        renamed = true;
        await this.flush(this.root);
      } catch (error) {
        // CAN-9910 A1: `core.automation.unreadable` means nothing was
        // saved. Once the rename landed the outcome is unknown, so the
        // error carries no code and the desktop reloads instead.
        if (!renamed) throw error;
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'Could not confirm the automation change.',
            retry: { kind: 'never' },
          },
          error,
        );
      } finally {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only automations.json, never the automation-runs archive.
        await unlink(stage).catch(whenMissing(undefined));
      }
      return { revision: digest(text), updatedAt };
    }
  }

  /**
   * CAN-9910 A2-core: ends a running run with main's decisions in one
   * commit: its history record first, then its row and its routine's result.
   * The first end wins: a run that already ended (in the row, or in history
   * after a save that failed) keeps that end, and a replay changes nothing.
   */
  settle(
    { run, review }: AutomationRunSettle,
    signal: AbortSignal,
  ): Promise<AutomationRunSettled> {
    return this.enqueue(signal, true, async () => {
      await this.checkArchive(run.activityId);
      const current = await this.load();
      const state = current.state;
      const rows = state?.recentRuns ?? [];
      const index = rows.findIndex(
        (row) =>
          (row as { id?: unknown } | null)?.id === run.id &&
          (row as { activityId?: unknown }).activityId === run.activityId,
      );
      const hot =
        index === -1
          ? undefined
          : StoredAutomationRunSchema.safeParse(rows[index]).data;
      const archived = await this.archive.findRun(run.activityId, run.id);
      const activities = state ? storedActivities(state) : [];
      const before = activities.find((row) => row.id === run.activityId);
      const unchanged = (
        ended: CoreAutomationRunRecord,
      ): AutomationRunSettled => ({
        settled: false,
        run: StoredAutomationRunSchema.parse(ended),
        activity: (before as AutomationRunSettled['activity']) ?? null,
        previousRevision: current.revision,
        revision: current.revision,
      });
      if (hot && hot.status !== 'running') return unchanged(hot);
      const first =
        archived && archived.status !== 'running' ? archived : undefined;
      if (!hot && !archived)
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'core.automation.revisionChanged',
          message: 'The run is no longer saved.',
          retry: { kind: 'never' },
        });
      if (!hot && first) return unchanged(first);
      const ended = first ?? run;
      if (!isAutomationRunArchiveRecord(ended))
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid automation run.',
          retry: { kind: 'never' },
        });
      if (!first) await this.archive.appendRun(ended);
      if (!state) return { ...unchanged(ended), settled: true };
      const after =
        before && applyRunEnd(before, ended, first ? undefined : review);
      const parsed = AutomationStateCommitSchema.safeParse({
        expectedRevision: current.revision,
        activities: state.activities.map((row) =>
          row === before ? after : row,
        ),
        recentRuns: keptRecentRuns(
          rows
            .map((row, at) => (at === index ? ended : row))
            .filter(
              (row): row is CoreAutomationRunRecord =>
                StoredAutomationRunSchema.safeParse(row).success,
            ),
        ),
        removedScheduleHistory: state.removedScheduleHistory,
        pendingGrantRevocations: state.pendingGrantRevocations,
      });
      if (!parsed.success)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'The run end is not committable.',
          retry: { kind: 'never' },
        });
      const { revision } = await this.save(current, parsed.data, signal);
      return {
        settled: true,
        run: StoredAutomationRunSchema.parse(ended),
        activity: (after as AutomationRunSettled['activity']) ?? null,
        previousRevision: current.revision,
        revision,
      };
    });
  }

  private async checkArchive(activityId: string): Promise<void> {
    await regular(automationRunArchiveFilePath(this.root, activityId));
  }

  // The scheduler needs ordering and the failure streak even when the
  // separate, caller-facing run history projection is unavailable.
  settlement(
    activityId: string,
    startedAt: string,
    signal: AbortSignal,
  ): Promise<{ newer: boolean; failures: number }> {
    return this.enqueue(signal, false, async () => {
      await this.checkArchive(activityId);
      const runs = await this.archive.readRunRecords(activityId, {
        statuses: ['success', 'failure', 'skipped', 'canceled'],
        limit: AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE,
      });
      const time = Date.parse(startedAt);
      let failures = 0;
      for (const { status } of runs) {
        if (status === 'success') break;
        if (status === 'failure') failures += 1;
      }
      return {
        newer: runs.some((row) => Date.parse(row.startedAt) > time),
        failures,
      };
    });
  }

  find(
    { activityId, by }: AutomationRunFind,
    signal: AbortSignal,
  ): Promise<{ run: CoreAutomationRunRecord | null }> {
    return this.enqueue(signal, false, async () => {
      await this.checkArchive(activityId);
      const run =
        by.kind === 'run'
          ? await this.archive.findRun(activityId, by.id)
          : await this.archive.findRunByPipelineExecution(activityId, by.id);
      return { run: run && StoredAutomationRunSchema.parse(run) };
    });
  }

  append(run: CoreAutomationRunRecord, signal: AbortSignal): Promise<void> {
    return this.enqueue(signal, true, async () => {
      await this.checkArchive(run.activityId);
      if (!isAutomationRunArchiveRecord(run))
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid automation run.',
          retry: { kind: 'never' },
        });
      await this.archive.appendRun(run);
    });
  }

  delete(activityId: string, signal: AbortSignal): Promise<void> {
    return this.enqueue(signal, true, async () => {
      await this.checkArchive(activityId);
      await this.archive.deleteActivityArchive(activityId);
    });
  }

  prune(retentionDays: number, signal: AbortSignal): Promise<void> {
    return this.enqueue(signal, true, () =>
      this.archive.pruneAll(retentionDays),
    );
  }

  migrate(signal: AbortSignal): Promise<void> {
    return this.enqueue(signal, true, async () => {
      const { state } = await this.load();
      for (const run of state?.recentRuns ?? []) {
        if (!isAutomationRunArchiveRecord(run)) continue;
        await this.checkArchive(run.activityId);
        if (!(await this.archive.findRun(run.activityId, run.id)))
          await this.archive.appendRun(run);
      }
    });
  }
}
