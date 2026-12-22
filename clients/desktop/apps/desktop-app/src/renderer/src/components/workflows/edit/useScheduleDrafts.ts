import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  AutomationUpdateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED } from '@canopy/protocol/shared-artifacts';
import {
  cancelFieldRequests,
  type UnsavedChangesSaveResult,
} from '@canopy/ui-app/workflows';
import { sharedArtifactAutoUpdateSaveFailureCopy } from '@canopy/ui-app/shared-artifacts';
import type { AutomationDraftSeed } from '@/lib/workflows/edit-target';
import { storedAutomationActivity } from '@/lib/workflows/stored-automation-activity';
import { useAutomationsStore } from '@/stores/automationsStore';
import type { ActivityFormChangeMeta } from '../../automations/form/ActivityFormBody';
import {
  activityToFormState,
  automationDraftFromSeed,
  automationFormSnapshot,
  buildAutomationMutationRequest,
  rebaseAutomationFormEdits,
  type AutomationFormSection,
  type FormState,
} from '../../automations/form/automationFormState';

const TOGGLE_FAILED = "Couldn't save that change. Try again.";
const LATEST_EDITS_UNSAVED =
  "Your latest edits aren't saved yet. Save again to keep them.";

/**
 * Why a schedule's last save or toggle failed. A blocking field names its
 * section and shows there; a refused request (`section: null`) shows above
 * the sections.
 */
export interface ScheduleDraftError {
  readonly message: string;
  readonly section: AutomationFormSection | null;
  /** Set by a failed menu toggle, so a later successful one clears it. */
  readonly fromToggle?: true;
  /**
   * Set by a refused or failed Run now (CAN-8295), so the next Run now
   * clears it without touching a save's error.
   */
  readonly fromRun?: true;
}

/** One schedule the editor holds a draft for. */
export interface ScheduleDraftSource {
  /** Unique in the list: the record's id, or a new row's own key. */
  readonly key: string;
  /** The saved record; null for a new, unsaved row. */
  readonly activity: ScheduledActivity | null;
  /** How a new row starts. */
  readonly seed?: AutomationDraftSeed;
  /** A new row's whole form, such as a copy of another schedule's. */
  readonly initial?: FormState;
  /**
   * Edits a new row got while its create was in flight, carried to the
   * record it became, so they stay unsaved there instead of being lost.
   */
  readonly pending?: FormState;
  /** A save error carried into a newly opened saved editor. */
  readonly initialError?: ScheduleDraftError;
  /**
   * Edit the action main stores (a converted record's
   * `ownedPipeline.storedAction`) instead of the chat action it shows as, so
   * a save sends that `worktree_pipeline` and never regenerates its
   * pipeline.
   */
  readonly stored?: boolean;
}

export interface ScheduleDraft {
  readonly key: string;
  readonly activity: ScheduledActivity | null;
  readonly state: FormState;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly retired: boolean;
  readonly error: ScheduleDraftError | null;
}

interface DraftEntry {
  /** The newest saved record seen from the source or a mutation reply. */
  readonly activity: ScheduledActivity | null;
  /** The source last reconciled, which can lag behind a mutation reply. */
  readonly publishedActivity: ScheduledActivity | null;
  readonly state: FormState;
  /**
   * The clean form. Mount normalizations move it along with the form, so a
   * freshly opened schedule is never dirty.
   */
  readonly baseline: FormState;
  /** A saved record that arrived after local editing began. */
  readonly latestSavedForm?: FormState;
  /**
   * CAN-10514: the stored revision (`updatedAt`) of the record whose form
   * `baseline` holds, which a turn-on names. A newer record parked in
   * `latestSavedForm` doesn't move it: the form doesn't show that one yet.
   */
  readonly reviewedRevision?: string;
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly retired?: true;
  readonly error: ScheduleDraftError | null;
}

type Drafts = ReadonlyMap<string, DraftEntry>;

export interface UseScheduleDraftsOptions {
  /** Memoize it: a new list reconciles the drafts. */
  readonly sources: readonly ScheduleDraftSource[];
  /**
   * Runs first in a save, inside its single flight. A result stops the save
   * with it, for checks only the caller can make.
   */
  readonly beforeSave?: (key: string) => UnsavedChangesSaveResult | null;
  /** A field in this section blocks the save: show it. */
  readonly onBlockedSection?: (section: AutomationFormSection) => void;
  /**
   * A new row saved as this record. `pending` is the row's form when it was
   * edited again while the create was in flight. A publishing refusal may
   * need to follow the record if the caller replaces the draft editor.
   */
  readonly onCreated?: (
    key: string,
    activity: ScheduledActivity,
    pending: FormState | undefined,
    refusal?: ScheduleDraftError,
  ) => void;
  /**
   * Retire the draft row when its new record was deleted before the reply.
   * Without a row handoff, keep the form available for an explicit retry.
   */
  readonly onCreateDeleted?: (
    key: string,
    pending: FormState | undefined,
  ) => void;
  /**
   * CAN-10697: the checksum of the workflow text the page shows
   * (`PipelineInfo.textChecksum`), sent with every turn-on of its schedules.
   */
  readonly reviewedWorkflowText?: string;
}

export interface ScheduleDraftsApi {
  /** In `sources` order. */
  readonly drafts: readonly ScheduleDraft[];
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly change: (
    key: string,
    next: FormState,
    meta: ActivityFormChangeMeta,
  ) => void;
  readonly save: (key: string) => Promise<UnsavedChangesSaveResult>;
  /** Resets every draft to its saved form. */
  readonly discard: () => void;
  /** The exact saved form that Discard would restore for this schedule. */
  readonly readSaved: () => ReadonlyMap<
    string,
    { activity: ScheduledActivity; form: FormState }
  >;
  readonly toggle: (key: string, enabled: boolean) => void;
  /** Every draft as it is now, including edits not rendered yet. */
  readonly current: () => ScheduleDraft[];
  /** Captures the draft states before an asynchronous discard reload. */
  readonly captureDiscardCheck: () => () => boolean;
  /** The draft's latest form, including edits not rendered yet. */
  readonly latest: (key: string) => FormState | undefined;
  /** Sets only the draft's name on its latest form. */
  readonly setName: (key: string, name: string) => void;
  /**
   * Deletes the record; throws with the refusal. `keepPipeline` keeps a
   * workflow page whose last schedule this is (CAN-5782).
   */
  readonly remove: (
    key: string,
    options?: { keepPipeline?: boolean },
  ) => Promise<void>;
  readonly setError: (
    key: string,
    update:
      | ScheduleDraftError
      | null
      | ((current: ScheduleDraftError | null) => ScheduleDraftError | null),
  ) => void;
}

/**
 * The form a stored-action draft opens with. It leaves
 * `pipelineDependencies` undefined, so a save never sends `dependencies`:
 * the stored action is not a prompt, and an edit that loaded the list would
 * otherwise send `dependencies: null` and delete the converted prompt's
 * pipeline dependencies, which sharing, duplication and the dispatcher read.
 */
function storedActionFormState(activity: ScheduledActivity): FormState {
  return {
    ...activityToFormState(storedAutomationActivity(activity)),
    pipelineDependencies: undefined,
  };
}

function sourceFormState(source: ScheduleDraftSource): FormState {
  if (source.activity === null)
    return source.initial ?? automationDraftFromSeed(source.seed);
  return source.stored
    ? storedActionFormState(source.activity)
    : activityToFormState(source.activity);
}

/** Edits carried to a record: its identity, and the rest as typed. */
function carriedState(pending: FormState, baseline: FormState): FormState {
  return {
    ...pending,
    mode: baseline.mode,
    id: baseline.id,
    installed: baseline.installed,
    executionContext: baseline.executionContext,
  };
}

function newEntry(source: ScheduleDraftSource): DraftEntry {
  const baseline = sourceFormState(source);
  const state = source.pending
    ? carriedState(source.pending, baseline)
    : baseline;
  return {
    activity: source.activity,
    publishedActivity: source.activity,
    state,
    baseline,
    reviewedRevision: source.activity?.updatedAt,
    saving: false,
    deleting: false,
    error: source.initialError ?? null,
  };
}

function toDraft(source: ScheduleDraftSource, entries: Drafts): ScheduleDraft {
  const entry = entries.get(source.key) ?? newEntry(source);
  return {
    key: source.key,
    activity: entry.activity,
    state: entry.state,
    dirty: isDirty(entry),
    saving: entry.saving,
    deleting: entry.deleting,
    retired: entry.retired === true,
    error: entry.error,
  };
}

/**
 * CAN-10514: a turn-on names the revision the form shows, so main can refuse
 * it when the routine was held and has changed since. CAN-10697: and, on a
 * workflow's page, the workflow text the page shows.
 */
function turnOnRequest(
  request: AutomationUpdateRequest,
  { reviewedRevision }: DraftEntry,
  reviewedWorkflowText: string | undefined,
): AutomationUpdateRequest {
  if (request.enabled !== true) return request;
  return {
    ...request,
    ...(reviewedRevision === undefined ? {} : { reviewedRevision }),
    ...(reviewedWorkflowText === undefined ? {} : { reviewedWorkflowText }),
  };
}

function isDirty(entry: DraftEntry): boolean {
  return (
    entry.retired !== true &&
    automationFormSnapshot(entry.state) !==
      automationFormSnapshot(entry.baseline)
  );
}

function cloudRevisionDifference(
  left: ScheduledActivity,
  right: ScheduledActivity,
): number | undefined {
  const leftCloud = left.cloudRecord;
  const rightCloud = right.cloudRecord;
  return leftCloud &&
    rightCloud &&
    leftCloud.scheduleId === rightCloud.scheduleId
    ? leftCloud.revision - rightCloud.revision
    : undefined;
}

export function savedScheduleOrder(
  left: ScheduledActivity,
  right: ScheduledActivity,
): number {
  return (
    cloudRevisionDifference(left, right) ||
    Date.parse(left.updatedAt) - Date.parse(right.updatedAt)
  );
}

function savedScheduleAfterWrite(
  before: ScheduledActivity | null,
  published: ScheduledActivity | null,
  receipt: ScheduledActivity | undefined,
): ScheduledActivity | undefined {
  if (published === null || published === before) return receipt;
  if (receipt === undefined) return published;
  return savedScheduleOrder(published, receipt) >= 0 ? published : receipt;
}

/**
 * Drafts for the new and changed sources, without the removed ones. Another
 * surface changed a saved record (the side panel's toggle, another window,
 * sync): a clean draft follows it; local edits win.
 */
function reconcile(
  current: Drafts,
  sources: readonly ScheduleDraftSource[],
): Drafts {
  let changed = current.size !== sources.length;
  const next = new Map<string, DraftEntry>();
  for (const source of sources) {
    const entry = current.get(source.key);
    if (entry === undefined) {
      next.set(source.key, newEntry(source));
      changed = true;
    } else if (
      source.activity === null ||
      entry.publishedActivity === source.activity
    ) {
      next.set(source.key, entry);
    } else {
      changed = true;
      if (
        entry.activity !== null &&
        ((cloudRevisionDifference(source.activity, entry.activity) ?? 0) < 0 ||
          (entry.activity !== entry.publishedActivity &&
            savedScheduleOrder(source.activity, entry.activity) < 0))
      ) {
        next.set(source.key, {
          ...entry,
          publishedActivity: source.activity,
        });
        continue;
      }
      const savedForm = sourceFormState(source);
      next.set(source.key, {
        ...entry,
        activity: source.activity,
        publishedActivity: source.activity,
        ...(entry.saving || isDirty(entry)
          ? {
              state: withSavedArtifactBinding(entry.state, savedForm),
              baseline: withSavedArtifactBinding(entry.baseline, savedForm),
              latestSavedForm: savedForm,
            }
          : {
              state: savedForm,
              baseline: savedForm,
              latestSavedForm: undefined,
              reviewedRevision: source.activity.updatedAt,
            }),
      });
    }
  }
  return changed ? next : current;
}

/**
 * The schedule drafts an automation or workflow editor holds: one per record,
 * plus new unsaved rows. Each has its own single-flight save, header toggle
 * and error; the editor decides which sections show them.
 */
export function useScheduleDrafts(
  options: UseScheduleDraftsOptions,
): ScheduleDraftsApi {
  const { sources } = options;
  const createActivity = useAutomationsStore((s) => s.createActivity);
  const updateActivity = useAutomationsStore((s) => s.updateActivity);
  const deleteActivity = useAutomationsStore((s) => s.deleteActivity);

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const sourcesRef = useRef(sources);
  const editRevisionRef = useRef(0);
  sourcesRef.current = sources;

  const [entries, setEntries] = useState<Drafts>(() =>
    reconcile(new Map(), sources),
  );
  // Every write moves the ref first, so a save, toggle or second
  // normalization in the same commit reads the latest drafts.
  const entriesRef = useRef(entries);
  const commit = useCallback((update: (current: Drafts) => Drafts): void => {
    const next = update(entriesRef.current);
    if (next === entriesRef.current) return;
    entriesRef.current = next;
    setEntries(next);
  }, []);

  // New rows already created: until their source goes, they read as
  // gone, so a save pass that runs before the list re-renders never
  // creates them again.
  const createdKeysRef = useRef(new Set<string>());
  useEffect(() => {
    commit((current) => reconcile(current, sources));
    for (const key of createdKeysRef.current)
      if (!sources.some((source) => source.key === key))
        createdKeysRef.current.delete(key);
  }, [commit, sources]);

  const read = useCallback((key: string): DraftEntry | undefined => {
    const entry = entriesRef.current.get(key);
    if (entry !== undefined) return entry;
    const source = sourcesRef.current.find((item) => item.key === key);
    return source ? newEntry(source) : undefined;
  }, []);

  const patch = useCallback(
    (key: string, update: (entry: DraftEntry) => DraftEntry): void => {
      commit((current) => {
        const entry = current.get(key) ?? read(key);
        if (entry === undefined) return current;
        return new Map(current).set(key, update(entry));
      });
    },
    [commit, read],
  );

  const setError = useCallback<ScheduleDraftsApi['setError']>(
    (key, update) => {
      patch(key, (entry) => {
        const error =
          typeof update === 'function' ? update(entry.error) : update;
        return error === entry.error ? entry : { ...entry, error };
      });
    },
    [patch],
  );

  const change = useCallback(
    (key: string, next: FormState, meta: ActivityFormChangeMeta): void => {
      if (meta.origin === 'user') editRevisionRef.current += 1;
      patch(key, (entry) => {
        const draft = { ...entry, state: next };
        const saved = entry.latestSavedForm;
        if (!entry.saving && saved !== undefined && !isDirty(draft))
          return {
            ...draft,
            state: saved,
            baseline: saved,
            latestSavedForm: undefined,
            reviewedRevision: entry.activity?.updatedAt,
          };
        return meta.origin === 'mount' && !entry.saving && !isDirty(entry)
          ? { ...draft, baseline: next }
          : draft;
      });
    },
    [patch],
  );

  // The header toggle's write per record while it is in flight, resolving
  // to its error if it failed (it never rejects); a Save waits for it.
  const togglesRef = useRef(new Map<string, Promise<string | null>>());

  const runSave = useCallback(
    async (key: string): Promise<UnsavedChangesSaveResult> => {
      // A generated cron or If command still being written is dropped, not
      // applied after the form is saved: the save keeps what was typed.
      cancelFieldRequests();
      const blocked = optionsRef.current.beforeSave?.(key) ?? null;
      if (blocked !== null) return blocked;
      // A Save started while the toggle is writing `enabled` sends the
      // toggled value instead of reverting it.
      const toggling = togglesRef.current.get(key);
      const toggleError = toggling === undefined ? null : await toggling;
      const entry = read(key);
      if (entry === undefined) return { ok: false };
      const built = buildAutomationMutationRequest(entry.state);
      if (!built.ok) {
        setError(key, { message: built.error, section: built.section });
        optionsRef.current.onBlockedSection?.(built.section);
        return { ok: false, message: built.error };
      }
      const choice = entry.state.artifactRepublish;
      // Consume a reselection when sent. A failed reply can follow a partial
      // write, and any new choice made during the save belongs to the next one.
      const current =
        built.mode === 'update' && choice?.reselected === true
          ? {
              ...entry.state,
              artifactRepublish: { artifactId: choice.artifactId },
            }
          : entry.state;
      // A toggle that failed while this save waited keeps its error.
      patch(key, (latest) => ({
        ...latest,
        state: current,
        error:
          toggleError === null
            ? null
            : { message: toggleError, section: null, fromToggle: true },
      }));
      const response =
        built.mode === 'create'
          ? await createActivity(built.request)
          : await updateActivity(
              turnOnRequest(
                built.request,
                entry,
                optionsRef.current.reviewedWorkflowText,
              ),
            );
      if (!response.ok) {
        setError(key, { message: response.error, section: null });
        return { ok: false, message: response.error };
      }
      const saved = response.activity;
      const grantFailure = response.artifactRepublishFailure;
      const superseded =
        grantFailure?.code === SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED;
      if (
        built.mode === 'create' &&
        response.created === true &&
        saved === undefined &&
        superseded
      ) {
        const message = 'This schedule was deleted while it was being saved.';
        const onCreateDeleted = optionsRef.current.onCreateDeleted;
        if (onCreateDeleted === undefined) {
          patch(key, (latest) => ({
            ...latest,
            state: {
              ...latest.state,
              artifactRepublish:
                latest.state.artifactRepublish === choice
                  ? undefined
                  : latest.state.artifactRepublish,
              artifactRepublishStored: undefined,
            },
            error: { message, section: null },
          }));
          return { ok: false, message };
        }
        const latest = read(key);
        const pending =
          latest !== undefined && isDirty({ ...latest, baseline: current })
            ? {
                ...latest.state,
                artifactRepublish:
                  latest.state.artifactRepublish === choice
                    ? undefined
                    : latest.state.artifactRepublish,
              }
            : undefined;
        createdKeysRef.current.add(key);
        patch(key, (latest) => ({
          ...latest,
          retired: true,
          error: { message, section: null },
        }));
        onCreateDeleted(key, pending);
        return { ok: false, message };
      }
      const stored =
        sourcesRef.current.find((item) => item.key === key)?.stored === true;
      patch(key, (latest) => {
        if (built.mode === 'update') {
          const persisted = savedScheduleAfterWrite(
            entry.activity,
            latest.activity,
            saved,
          );
          const baseline = persisted
            ? sourceFormState({ key, activity: persisted, stored })
            : current;
          const draft =
            latest.state === latest.baseline ? current : latest.state;
          const state = rebaseAutomationFormEdits(baseline, current, draft);
          if (
            draft.artifactRepublish !== current.artifactRepublish ||
            (grantFailure !== undefined &&
              !superseded &&
              built.request.artifactRepublish !== undefined &&
              current.artifactRepublishStored?.grantId ===
                baseline.artifactRepublishStored?.grantId)
          )
            state.artifactRepublish = draft.artifactRepublish;
          return {
            ...latest,
            activity: persisted ?? latest.activity,
            state,
            baseline,
            latestSavedForm: undefined,
            reviewedRevision: persisted?.updatedAt ?? latest.reviewedRevision,
          };
        }
        // A new row keeps its draft identity until it is replaced by the record.
        const baseline =
          superseded || (grantFailure !== undefined && saved)
            ? withSavedArtifactRepublish(current, saved)
            : current;
        const state = superseded
          ? {
              ...latest.state,
              artifactRepublishStored: baseline.artifactRepublishStored,
              artifactRepublish:
                latest.state.artifactRepublish === current.artifactRepublish
                  ? baseline.artifactRepublish
                  : latest.state.artifactRepublish,
            }
          : latest.state;
        return {
          ...latest,
          latestSavedForm: undefined,
          state,
          baseline,
        };
      });
      let message: string | undefined;
      if (grantFailure !== undefined) {
        const binding = saved?.artifactRepublish;
        message = sharedArtifactAutoUpdateSaveFailureCopy(
          grantFailure,
          binding !== undefined &&
            binding.artifactId === choice?.artifactId &&
            (binding.refusedAt !== undefined || choice.reselected === true),
        );
        setError(key, { message, section: 'definition' });
        if (built.mode === 'update') return { ok: false, message };
      }
      if (built.mode === 'create' && saved) {
        createdKeysRef.current.add(key);
        const after = read(key);
        const pending =
          after !== undefined && isDirty(after) ? after.state : undefined;
        // The record may already be listed (its broadcast can land before
        // the reply): transfer edits and refusals to the saved draft now.
        // Otherwise its source carries them when it arrives.
        const listed = read(saved.id);
        const createRefusal: ScheduleDraftError | undefined =
          message !== undefined && superseded
            ? { message, section: 'trigger' }
            : undefined;
        if (
          listed !== undefined &&
          (isDirty(listed) ||
            pending !== undefined ||
            createRefusal !== undefined)
        ) {
          const stored = sourcesRef.current.find(
            (source) => source.key === saved.id,
          )?.stored;
          patch(saved.id, (entry) => {
            const activity =
              savedScheduleAfterWrite(null, entry.activity, saved) ?? saved;
            const baseline = sourceFormState({
              key: saved.id,
              activity,
              stored,
            });
            const submitted = after?.baseline ?? current;
            const carried =
              pending === undefined
                ? baseline
                : rebaseAutomationFormEdits(baseline, submitted, pending);
            const state = rebaseAutomationFormEdits(
              carried,
              entry.baseline,
              entry.state,
            );
            if (
              entry.state.artifactRepublish !== entry.baseline.artifactRepublish
            )
              state.artifactRepublish = entry.state.artifactRepublish;
            else if (
              pending !== undefined &&
              pending.artifactRepublish !== submitted.artifactRepublish
            )
              state.artifactRepublish = pending.artifactRepublish;
            return {
              ...entry,
              activity,
              baseline,
              state,
              latestSavedForm: undefined,
              error: createRefusal ?? entry.error,
            };
          });
        }
        optionsRef.current.onCreated?.(key, saved, pending, createRefusal);
      }
      if (superseded && message !== undefined) return { ok: false, message };
      return { ok: true };
    },
    [createActivity, patch, read, setError, updateActivity],
  );

  // One save at a time per schedule. A second request while one is in
  // flight (the unsaved-changes prompt's Save, ⌘S) joins it, so a new row is
  // never created twice.
  const pendingSavesRef = useRef(
    new Map<string, Promise<UnsavedChangesSaveResult>>(),
  );
  const save = useCallback(
    (key: string): Promise<UnsavedChangesSaveResult> => {
      const inFlight = pendingSavesRef.current.get(key);
      if (inFlight !== undefined) {
        // The joined save wrote the form as it was when it started. On a
        // saved record, edits made since are still unsaved, so a caller
        // about to leave must not. (A new row remounts as its saved record
        // instead.)
        return inFlight.then((result) => {
          const entry = read(key);
          return result.ok && entry !== undefined && isDirty(entry)
            ? { ok: false, message: LATEST_EDITS_UNSAVED }
            : result;
        });
      }
      if (createdKeysRef.current.has(key)) return Promise.resolve({ ok: true });
      patch(key, (entry) => ({ ...entry, saving: true }));
      const pending = runSave(key).finally(() => {
        pendingSavesRef.current.delete(key);
        patch(key, (entry) => {
          const saved = entry.latestSavedForm;
          return saved !== undefined && !isDirty(entry)
            ? {
                ...entry,
                saving: false,
                state: saved,
                baseline: saved,
                latestSavedForm: undefined,
              }
            : { ...entry, saving: false };
        });
      });
      pendingSavesRef.current.set(key, pending);
      return pending;
    },
    [patch, read, runSave],
  );

  const latest = useCallback(
    (key: string): FormState | undefined => read(key)?.state,
    [read],
  );
  const setName = useCallback(
    (key: string, name: string): void => {
      patch(key, (entry) =>
        entry.state.name === name
          ? entry
          : { ...entry, state: { ...entry.state, name } },
      );
    },
    [patch],
  );

  const discard = useCallback((): void => {
    editRevisionRef.current += 1;
    commit((current) => {
      const next = new Map<string, DraftEntry>();
      for (const [key, entry] of reconcile(current, sourcesRef.current)) {
        const baseline = entry.latestSavedForm ?? entry.baseline;
        next.set(key, {
          ...entry,
          state: baseline,
          baseline,
          latestSavedForm: undefined,
          reviewedRevision:
            entry.latestSavedForm === undefined
              ? entry.reviewedRevision
              : entry.activity?.updatedAt,
          error: null,
        });
      }
      return next;
    });
  }, [commit]);

  const toggle = useCallback(
    (key: string, next: boolean): void => {
      const entry = read(key);
      if (entry === undefined) return;
      const { activity } = entry;
      if (activity === null) {
        editRevisionRef.current += 1;
        patch(key, (latest) => ({
          ...latest,
          state: { ...latest.state, enabled: next },
        }));
        return;
      }
      // Only `enabled` is written: other unsaved edits stay unsaved, and the
      // next Save keeps this toggle because the baseline moves with it.
      if (togglesRef.current.has(key)) return;
      const stored =
        sourcesRef.current.find((item) => item.key === key)?.stored === true;
      const pending = updateActivity(
        turnOnRequest(
          { id: activity.id, enabled: next },
          entry,
          optionsRef.current.reviewedWorkflowText,
        ),
      )
        .then((response): string | null => {
          if (!response.ok) {
            setError(key, {
              message: response.error,
              section: null,
              fromToggle: true,
            });
            return response.error;
          }
          // The ref moves now, so a Save waiting on this write reads it.
          patch(key, (latest) => {
            const persisted = savedScheduleAfterWrite(
              activity,
              latest.activity,
              response.activity,
            );
            const enabled = persisted?.enabled ?? next;
            const savedForm = persisted
              ? sourceFormState({ key, activity: persisted, stored })
              : latest.latestSavedForm;
            const baseline = { ...latest.baseline, enabled };
            const followSavedForm = savedForm !== undefined && !isDirty(latest);
            return {
              ...latest,
              activity: persisted ?? latest.activity,
              error: latest.error?.fromToggle ? null : latest.error,
              state: followSavedForm ? savedForm : { ...latest.state, enabled },
              baseline: followSavedForm ? savedForm : baseline,
              latestSavedForm:
                followSavedForm || savedForm === undefined
                  ? undefined
                  : { ...savedForm, enabled },
              reviewedRevision: followSavedForm
                ? (persisted ?? latest.activity)?.updatedAt
                : latest.reviewedRevision,
            };
          });
          return null;
        })
        .catch((error: unknown): string => {
          // A write that never answered fails like a refused one.
          reportClientAppError(error);
          setError(key, {
            message: TOGGLE_FAILED,
            section: null,
            fromToggle: true,
          });
          return TOGGLE_FAILED;
        })
        .finally(() => {
          togglesRef.current.delete(key);
        });
      togglesRef.current.set(key, pending);
    },
    [patch, read, setError, updateActivity],
  );

  const remove = useCallback(
    async (
      key: string,
      options?: { keepPipeline?: boolean },
    ): Promise<void> => {
      const activity = read(key)?.activity;
      if (!activity) return;
      patch(key, (latest) => ({ ...latest, deleting: true }));
      try {
        const response = await deleteActivity(activity.id, options);
        if (!response.ok) throw new Error(response.error);
        // Nothing is left to save, so leaving never asks.
        patch(key, (latest) => ({ ...latest, baseline: latest.state }));
      } finally {
        patch(key, (latest) => ({ ...latest, deleting: false }));
      }
    },
    [deleteActivity, patch, read],
  );

  const drafts = useMemo(
    () => sources.map((source) => toDraft(source, entries)),
    [entries, sources],
  );
  const current = useCallback(
    (): ScheduleDraft[] =>
      sourcesRef.current
        .filter((source) => !createdKeysRef.current.has(source.key))
        .map((source) => toDraft(source, entriesRef.current)),
    [],
  );
  const captureDiscardCheck = useCallback((): (() => boolean) => {
    const revision = editRevisionRef.current;
    return (): boolean => editRevisionRef.current === revision;
  }, []);
  const readSaved = useCallback<ScheduleDraftsApi['readSaved']>(() => {
    const saved = new Map<
      string,
      { activity: ScheduledActivity; form: FormState }
    >();
    for (const [key, entry] of reconcile(
      entriesRef.current,
      sourcesRef.current,
    )) {
      if (entry.activity)
        saved.set(key, {
          activity: entry.activity,
          form: entry.latestSavedForm ?? entry.baseline,
        });
    }
    return saved;
  }, []);

  return {
    drafts,
    dirty: drafts.some((draft) => draft.dirty),
    saving: drafts.some((draft) => draft.saving),
    deleting: drafts.some((draft) => draft.deleting),
    change,
    save,
    discard,
    readSaved,
    toggle,
    current,
    captureDiscardCheck,
    latest,
    setName,
    remove,
    setError,
  };
}

function withSavedArtifactBinding(
  state: FormState,
  saved: FormState,
): FormState {
  const binding = saved.artifactRepublishStored;
  // Keep the draft's choice and its reference binding together when another
  // writer changes the artifact. Mixing them would submit a new grant choice.
  if (
    binding === undefined ||
    state.artifactRepublishStored?.artifactId !== binding.artifactId ||
    state.artifactRepublishStored === binding
  )
    return state;
  return { ...state, artifactRepublishStored: binding };
}

/** A form state with the binding as main saved it (CAN-8019). */
function withSavedArtifactRepublish(
  state: FormState,
  saved: ScheduledActivity | undefined,
): FormState {
  const next: FormState = { ...state };
  delete next.artifactRepublish;
  delete next.artifactRepublishStored;
  const binding = saved?.artifactRepublish;
  if (binding) {
    next.artifactRepublish = { artifactId: binding.artifactId };
    next.artifactRepublishStored = binding;
  }
  return next;
}
