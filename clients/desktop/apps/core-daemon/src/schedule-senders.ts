import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readPrivateFile, replacePrivateFile } from '@canopy/core-platform';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import type { AutomationAppSaves } from '@canopy/core-runtime/node/automation/module';
import {
  isSameScheduledMessage,
  savedWorkflowDigest,
  scheduledChatMessage,
  schedulePersonSave,
} from '@canopy/core-runtime/node/automation/person-schedule';
import {
  storedActivities,
  type StoredActivity,
} from '@canopy/core-runtime/node/automation/scheduler';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export const SCHEDULE_SENDERS_FILE = 'schedule-senders.json';
const MAX_BYTES = 4 * 1024 * 1024;
const SAVED_JUST_NOW_MS = 60_000;
const CAPTURE_LIMIT_MS = 3_000;
const READ_RETRIES_MS = [100, 1_000];

interface SavedText {
  readonly saved: string;
  readonly workflow?: string;
}

interface SavedSender extends SavedText {
  readonly recordedAt: string;
  readonly enabled: boolean;
  readonly signIn?: string;
}

export type ScheduleSender =
  | { readonly kind: 'sender'; readonly signIn: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'unread' };

export interface ScheduleSenders extends AutomationAppSaves {
  find(activity: StoredActivity, pipeline: object): Promise<ScheduleSender>;
  settled(): Promise<void>;
}

export interface ScheduleSendersOptions {
  readonly secureDataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  readonly workflow: (pipelineId: string) => object | undefined;
  readonly signInAtSave: (projectId: string) => Promise<string | undefined>;
  readonly onProblem: (reason: string) => void;
  readonly now?: () => number;
  readonly captureLimitMs?: number;
}

function parseSender(value: unknown): SavedSender | undefined {
  if (!isRecord(value)) return undefined;
  const { recordedAt, saved, workflow, enabled, signIn } = value;
  return typeof recordedAt === 'string' &&
    typeof saved === 'string' &&
    typeof workflow === 'string' &&
    typeof enabled === 'boolean' &&
    typeof signIn === 'string'
    ? { recordedAt, saved, workflow, enabled, signIn }
    : undefined;
}

function parseSenders(bytes: Buffer): Map<string, SavedSender> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.senders))
    return undefined;
  return new Map(
    Object.entries(value.senders).flatMap(([id, row]) => {
      const sender = parseSender(row);
      return sender ? [[id, sender] as const] : [];
    }),
  );
}

const sameText = (left: SavedText, right: SavedText): boolean =>
  left.saved === right.saved && left.workflow === right.workflow;

export const savedScheduleText = (
  activity: StoredActivity,
  pipeline: object | undefined,
): SavedText | undefined => {
  const save = schedulePersonSave(activity);
  if (typeof save === 'string') return undefined;
  if (!pipeline) return { saved: save.saved };
  const workflow = savedWorkflowDigest(pipeline);
  return save.workflow === workflow
    ? { saved: save.saved, workflow }
    : undefined;
};

const projectOfRawMessage = ({ action }: StoredActivity): string | undefined =>
  isRecord(action) &&
  action.type === 'worktree_session_prompt' &&
  typeof action.workspaceId === 'string'
    ? action.workspaceId
    : undefined;

export function createScheduleSenders(
  options: ScheduleSendersOptions,
): ScheduleSenders {
  const { secureDataRoot, secureFiles, onProblem } = options;
  const now = options.now ?? Date.now;
  const path = join(secureDataRoot, SCHEDULE_SENDERS_FILE);
  let loading: Promise<ReadonlyMap<string, SavedSender>> | undefined;
  let writing: Promise<void> = Promise.resolve();
  let unwritten = false;
  let kept: ReadonlySet<string> | undefined;
  const fresh = new Map<string, SavedSender | undefined>();
  const capturing = new Map<string, Promise<void>>();

  const read = async (): Promise<ReadonlyMap<string, SavedSender>> => {
    const file = await readPrivateFile(path, MAX_BYTES, secureFiles);
    if (file.kind === 'absent') return new Map();
    if (file.kind !== 'read')
      throw new Error('The saved senders cannot be read.');
    const senders = parseSenders(file.bytes);
    if (!senders) onProblem('unreadable');
    return senders ?? new Map();
  };
  const load = (): Promise<ReadonlyMap<string, SavedSender>> => {
    const current = (loading ??= read());
    current.catch(() => {
      if (loading === current) loading = undefined;
    });
    return current;
  };
  const loadForSave = async (): Promise<ReadonlyMap<string, SavedSender>> => {
    for (const delayMs of READ_RETRIES_MS)
      try {
        return await load();
      } catch {
        await delay(delayMs);
      }
    return load();
  };
  const senderOf = async (id: string): Promise<SavedSender | undefined> => {
    const saved = await load();
    return fresh.has(id) ? fresh.get(id) : saved.get(id);
  };

  const write = (): Promise<void> => {
    writing = writing.then(async () => {
      unwritten = true;
      let saved: ReadonlyMap<string, SavedSender>;
      try {
        saved = await loadForSave();
      } catch {
        onProblem('unread');
        return;
      }
      unwritten = false;
      const complete = [
        ...new Map<string, SavedSender | undefined>([...saved, ...fresh]),
      ].filter(
        ([id, sender]) =>
          sender?.signIn !== undefined &&
          sender.workflow !== undefined &&
          kept?.has(id) !== false,
      );
      try {
        await mkdir(secureDataRoot, { recursive: true, mode: 0o700 });
        const { kind } = await replacePrivateFile(
          path,
          Buffer.from(
            JSON.stringify({
              version: 1,
              senders: Object.fromEntries(complete),
            }),
          ),
          secureFiles,
        );
        if (kind !== 'replaced') onProblem(`save_${kind}`);
      } catch {
        onProblem('save_failed');
      }
    });
    return writing;
  };

  const workflowOf = ({ action }: StoredActivity): object | undefined => {
    const id = isRecord(action) ? action.pipelineId : undefined;
    if (typeof id !== 'string') return undefined;
    try {
      return options.workflow(id);
    } catch {
      return undefined;
    }
  };

  const savedJustNow = (activity: StoredActivity, at: number): boolean => {
    const save = schedulePersonSave(activity);
    return (
      typeof save !== 'string' &&
      Math.abs(at - Date.parse(save.recordedAt)) <= SAVED_JUST_NOW_MS
    );
  };

  const recordedAtOf = (activity: StoredActivity | undefined): unknown =>
    isRecord(activity?.personAuthor)
      ? activity.personAuthor.recordedAt
      : undefined;

  const note = async (
    before: ReadonlyMap<string, StoredActivity>,
    after: StoredActivity,
    signIn: Promise<string | undefined> | undefined,
  ): Promise<void> => {
    const save = schedulePersonSave(after);
    if (typeof save === 'string') return;
    const pipeline = workflowOf(after);
    const message = pipeline && scheduledChatMessage(after, pipeline);
    const text = savedScheduleText(after, pipeline);
    const { recordedAt } = save;
    if (signIn === undefined) {
      const held = await senderOf(after.id);
      const prior = before.get(after.id);
      const priorText = prior && savedScheduleText(prior, workflowOf(prior));
      if (
        held?.recordedAt === recordedAt &&
        held.workflow === undefined &&
        prior &&
        priorText &&
        sameText(held, priorText) &&
        message &&
        text?.workflow !== undefined &&
        isSameScheduledMessage(prior, after, message)
      ) {
        fresh.set(after.id, { ...held, ...text });
        if (held.signIn !== undefined) await write();
      }
      return;
    }
    fresh.set(after.id, undefined);
    if (!text || (pipeline && !message)) return;
    fresh.set(after.id, {
      ...text,
      recordedAt,
      enabled: after.enabled === true,
    });
    const found = await signIn;
    const held = fresh.get(after.id);
    if (held?.recordedAt !== recordedAt) return;
    if (found === undefined) {
      fresh.set(after.id, undefined);
      return;
    }
    fresh.set(after.id, { ...held, signIn: found });
    await write();
  };

  const capture = (id: string, work: Promise<void>): Promise<void> => {
    const tracked: Promise<void> = Promise.all([capturing.get(id), work])
      .then(() => undefined)
      .catch(() => onProblem('save_failed'))
      .finally(() => {
        if (capturing.get(id) === tracked) capturing.delete(id);
      });
    capturing.set(id, tracked);
    return tracked;
  };
  const withinLimit = async (work: Promise<unknown>): Promise<void> => {
    const over = new AbortController();
    await Promise.race([
      work,
      delay(options.captureLimitMs ?? CAPTURE_LIMIT_MS, undefined, {
        signal: over.signal,
      }).catch(() => undefined),
    ]);
    over.abort();
  };

  return {
    async commit(saved, read, commit) {
      const at = now();
      const rows: readonly StoredActivity[] = saved.activities;
      const activities = rows.filter((row) => savedJustNow(row, at));
      if (activities.length === 0) return commit();
      const { revision, state } = await read();
      const before = new Map(
        (state ? storedActivities(state) : []).map((row) => [row.id, row]),
      );
      const saves = activities.map((after) => {
        const isNewSave =
          recordedAtOf(before.get(after.id)) !== recordedAtOf(after);
        if (!isNewSave) return { after, signIn: undefined };
        const pipeline = workflowOf(after);
        const projectId =
          projectOfRawMessage(after) ??
          (pipeline && scheduledChatMessage(after, pipeline)?.projectId);
        return {
          after,
          signIn:
            projectId === undefined
              ? Promise.resolve(undefined)
              : options.signInAtSave(projectId).catch(() => undefined),
        };
      });
      const result = await commit();
      if (revision !== saved.expectedRevision) return result;
      kept = new Set(rows.map(({ id }) => id));
      await withinLimit(
        Promise.all(
          saves.map(({ after, signIn }) =>
            capture(after.id, note(before, after, signIn)),
          ),
        ),
      );
      return result;
    },

    async find(activity, pipeline) {
      const save = schedulePersonSave(activity);
      if (save === 'none') return { kind: 'missing' };
      if (save === 'changed') return { kind: 'changed' };
      await capturing.get(activity.id);
      let held: SavedSender | undefined;
      try {
        held = await senderOf(activity.id);
      } catch {
        return { kind: 'unread' };
      }
      if (unwritten) void write();
      if (
        held?.recordedAt !== save.recordedAt ||
        held.signIn === undefined ||
        held.workflow === undefined
      )
        return { kind: 'missing' };
      const text = savedScheduleText(activity, pipeline);
      return text && sameText(held, text) && held.enabled
        ? { kind: 'sender', signIn: held.signIn }
        : { kind: 'changed' };
    },

    async settled() {
      while (capturing.size > 0) await Promise.all(capturing.values());
      await writing;
    },
  };
}
