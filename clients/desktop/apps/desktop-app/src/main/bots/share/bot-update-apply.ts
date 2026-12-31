/**
 * Update a shared Bot's copy to the version Review showed (CAN-9529 S7b).
 *
 * - U2: one Update per Bot at a time in this process; a replay of a version
 *   already recorded writes nothing.
 * - U3: a pending record naming every part this Update may write is saved
 *   durably before any part, by a compare-and-set on the stored version.
 * - Rule A: the record means the copy is mid-update; writing it clears any
 *   Not now, so no dismissal outlives the start of an Update.
 * - Rule B: a part is written when the creator changed it, or an unfinished
 *   Update of another version may have written it. What a replay needs about
 *   earlier unfinished Updates (their parts, names and deleted routines) is
 *   carried in the record, unioned over the chain, and read only from the
 *   record this Update wrote.
 * - U4/U5: a routine is found on the copy by its shared id, else created
 *   under a key derived from the Bot and both versions, so no retry makes a
 *   second one.
 * - U6: a rewritten routine gets the creator's fields over the stored ones,
 *   off and held for review again, in one write.
 * - U7/U8: the new provenance replaces the record in one durable write, only
 *   while the record is still this Update's.
 * - U9: the name changes only when the creator renamed the share and the
 *   person kept the copy's name.
 * - CAN-9550: a workflow routine is written through `workflows`. W9: a
 *   workflow an unfinished Update saved without its routine is cleared
 *   first. W11: a routine is matched by id and kind; one that changed kind
 *   is made anew before the old one goes.
 */
import { createHash } from 'node:crypto';
import {
  serializeSharedBotParts,
  type SharedBotDocument,
  type SharedBotRoutine,
  type SharedWorkflowRoutine,
} from '@canopy/protocol/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import type { BotInstalledFrom, BotPendingUpdate } from '../bot-settings';
import {
  routineProjectionHash,
  sharedRoutineAsWritten,
  type ProjectedRoutineFields,
} from './bot-update-diff';
import type { SharedBotRoutineKey } from './bot-routines-install';
import type { provenance } from './import-shared-bot';

export interface CopyIdentity {
  readonly name: string;
  readonly description: BotRecord['description'];
  readonly glyph: BotRecord['glyph'];
  readonly revision: number;
}

export interface CopyRoutine {
  readonly id: string;
  readonly sharedRoutineId: string;
  readonly fields: ProjectedRoutineFields;
}

type RoutineKind = SharedBotRoutine['action']['kind'];

/** W11: a copy routine's kind, from its stored action. */
function kindOf(entry: CopyRoutine): RoutineKind {
  return entry.fields.action.type === 'app_advisor_prompt'
    ? 'chat'
    : 'workflow';
}

/** CAN-9550: the writes of a workflow routine; each false when refused. */
export interface SharedBotWorkflowApplyDependencies {
  /** W9: removes what an unfinished Update saved without its routine. */
  clearLeftover: (
    botId: BotId,
    sharedRoutineId: string,
    writtenHashes: readonly string[],
    wantedHash: string | undefined,
  ) => Promise<boolean>;
  /** Slice 3's install: false when skipped, throws when unfinished. */
  install: (
    botId: BotId,
    updateKey: string,
    routine: SharedWorkflowRoutine,
  ) => Promise<boolean>;
  /** W3–W5: the new text, name and schedule; off and held. */
  rewrite: (
    botId: BotId,
    id: string,
    request: AutomationCreateRequest,
    routine: SharedWorkflowRoutine,
  ) => Promise<boolean>;
  /** The routine owns its workflow, by the one claim rule; throws if not. */
  claim: (botId: BotId, id: string, sharedRoutineId: string) => Promise<void>;
  /** W10: true when the routine is gone, also when it already was. */
  deleteRoutine: (
    botId: BotId,
    id: string,
    sharedRoutineId: string,
  ) => Promise<boolean>;
}

export interface SharedBotApplyDependencies {
  /** `updateInstalledFrom` (bot-settings.ts). */
  updateInstalledFrom: (
    botId: BotId,
    expectedInstalledContentHash: string,
    change: (stored: BotInstalledFrom) => BotInstalledFrom | 'unchanged' | null,
  ) => Promise<boolean>;
  readIdentity: (botId: BotId) => Promise<CopyIdentity>;
  updateIdentity: (
    botId: BotId,
    revision: number,
    patch: Partial<Pick<CopyIdentity, 'name' | 'description' | 'glyph'>>,
  ) => Promise<'ok' | 'name_conflict' | 'revision_conflict'>;
  readInstructions: (
    botId: BotId,
  ) => Promise<{ readonly content: string; readonly revision: string }>;
  /** Revision-checked; throws on a conflict. */
  saveInstructions: (
    botId: BotId,
    request: { readonly content: string; readonly revision: string },
  ) => Promise<void>;
  flushInstructions: (botId: BotId) => Promise<void>;
  /** The copy's routines an Add or Update wrote (U5's one filter). */
  listRoutines: (botId: BotId) => Promise<readonly CopyRoutine[]>;
  /** Each answers false when its write was refused (U6′). */
  createRoutine: (
    botId: BotId,
    request: AutomationCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<boolean>;
  rewriteRoutine: (
    botId: BotId,
    id: string,
    request: AutomationCreateRequest,
  ) => Promise<boolean>;
  /** True when the routine is gone, also when it already was. */
  deleteRoutine: (botId: BotId, id: string) => Promise<boolean>;
  /** CAN-9550: the writes of workflow routines. */
  workflows: SharedBotWorkflowApplyDependencies;
  /**
   * `provenance` (import-shared-bot.ts), passed in by main: this module is
   * built into main's shared-Bot update leaf (CAN-10050), which must not
   * bundle the importer and the cloud client it imports.
   */
  provenance: typeof provenance;
  /**
   * Re-checks that the signed-in account still matches the reader that fetched
   * a scoped share before queued mutations commit (Sec I3, CAN-9910).
   */
  verifyReader?: (
    expectedReader: string,
  ) => Promise<'ok' | 'login_required' | 'failed'>;
  now: () => Date;
}

/** The gated latest version, read for this Update. */
export interface SharedBotUpdateTarget {
  readonly source: SharedBotSource;
  readonly document: SharedBotDocument;
  readonly contentHash: string;
  /**
   * The reader that fetched the share (`'public'` for public links, or the
   * signed-in account string for scoped shares). Re-verified inside the
   * per-Bot write queue before mutations commit.
   */
  readonly reader?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Rule B (pure): every part this Update may write and every routine it
 * may delete, unioned with an earlier unfinished Update's record.
 */
export function touchedParts(
  botId: BotId,
  installed: BotInstalledFrom,
  latest: SharedBotDocument,
  previous: BotPendingUpdate | undefined,
): BotPendingUpdate['touched'] {
  const parts = serializeSharedBotParts(latest);
  const before = installed.partHashes;
  const routines = new Set(previous?.touched.routines);
  const removed = new Set(previous?.touched.removed);
  for (const [id, part] of Object.entries(parts.routines))
    if (sha256(part) !== before.routines[id]) routines.add(id);
  for (const id of Object.keys(before.routines))
    if (parts.routines[id] === undefined) {
      routines.add(id);
      removed.add(id);
    }
  const workflowHashes = new Set(previous?.touched.workflowHashes);
  for (const routine of latest.routines)
    if (routine.action.kind === 'workflow' && routines.has(routine.id)) {
      // W9 compares the text, Review the whole routine (W6).
      const { fields } = sharedRoutineAsWritten(botId, routine);
      workflowHashes.add(routine.action.pipeline.pipelineContentHash);
      workflowHashes.add(routineProjectionHash(fields));
    }
  return {
    identity:
      previous?.touched.identity === true ||
      sha256(parts.identity) !== before.identity,
    instructions:
      previous?.touched.instructions === true ||
      sha256(parts.instructions) !== before.instructions,
    routines: [...routines].sort(),
    names: touchedNames(installed, latest, previous),
    removed: [...removed].sort(),
    workflowHashes: [...workflowHashes].sort(),
  };
}

/** Rule B for names: each one any unfinished Update may have written. */
export function touchedNames(
  installed: BotInstalledFrom,
  latest: SharedBotDocument,
  previous: BotPendingUpdate | undefined,
): readonly string[] {
  const names = new Set(previous?.touched.names);
  if (renamedByCreator(installed, latest)) names.add(latest.name);
  return [...names].sort();
}

/** U9: a copy added before S7b has no shared name, so its name is kept. */
export function renamedByCreator(
  installed: BotInstalledFrom,
  latest: SharedBotDocument,
): boolean {
  const sharedName = installed.copyBaseline?.name;
  return sharedName !== undefined && latest.name !== sharedName;
}

function sameTouched(
  a: BotPendingUpdate['touched'],
  b: BotPendingUpdate['touched'],
): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** U2: one Update per Bot at a time in this process. */
const running = new Map<string, Promise<unknown>>();
function serialized<T>(botId: BotId, run: () => Promise<T>): Promise<T> {
  const next = (running.get(botId) ?? Promise.resolve()).then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  running.set(botId, settled);
  void settled.then(() => {
    if (running.get(botId) === settled) running.delete(botId);
  });
  return next;
}

/**
 * Writes `target` to `botId`, read as `installed` before the share was
 * fetched. `applied` once the new version is recorded; `failed` when it
 * stopped part way or could write nothing (the record stays, so the update
 * is still offered and a replay finishes it).
 */
export function applySharedBotUpdate(
  botId: BotId,
  installed: BotInstalledFrom,
  target: SharedBotUpdateTarget,
  dependencies: SharedBotApplyDependencies,
  options?: { readonly signal?: AbortSignal },
): Promise<'applied' | 'login_required' | 'failed'> {
  return serialized(botId, async () => {
    try {
      return await applyNow(botId, installed, target, dependencies, options);
    } catch {
      return 'failed';
    }
  });
}

async function applyNow(
  botId: BotId,
  installed: BotInstalledFrom,
  target: SharedBotUpdateTarget,
  dependencies: SharedBotApplyDependencies,
  options?: { readonly signal?: AbortSignal },
): Promise<'applied' | 'login_required' | 'failed'> {
  const admitted = async (): Promise<'ok' | 'login_required' | 'failed'> => {
    if (options?.signal?.aborted) return 'failed';
    if (
      target.source.kind === 'shared' &&
      target.reader !== undefined &&
      target.reader !== 'public' &&
      dependencies.verifyReader !== undefined
    ) {
      return dependencies.verifyReader(target.reader);
    }
    return 'ok';
  };
  const initialGate = await admitted();
  if (initialGate !== 'ok') return initialGate;
  const { document: latest, contentHash } = target;
  const from = installed.installedContentHash;
  let touched: BotPendingUpdate['touched'] | undefined;
  // U3: the record, before any part.
  const recorded = await dependencies.updateInstalledFrom(
    botId,
    from,
    (stored) => {
      const previous = stored.pendingUpdate;
      touched = touchedParts(botId, stored, latest, previous);
      if (
        previous?.contentHash === contentHash &&
        sameTouched(previous.touched, touched) &&
        stored.dismissedContentHash === null
      )
        return 'unchanged';
      // Rule A: once an Update starts, no earlier Not now outlives it.
      return {
        ...stored,
        dismissedContentHash: null,
        pendingUpdate: { contentHash, touched },
      };
    },
  );
  if (!recorded || touched === undefined) return 'failed';
  // Rule B: a routine any unfinished Update may have deleted comes back.
  const removedByUpdates = new Set(touched.removed);

  const identityGate = await admitted();
  if (identityGate !== 'ok') return identityGate;
  const installedName = await writeIdentity(
    botId,
    installed,
    latest,
    touched,
    dependencies,
  );
  if (installedName === null) return 'failed';

  if (touched.instructions) {
    const instructionsGate = await admitted();
    if (instructionsGate !== 'ok') return instructionsGate;
    const current = await dependencies.readInstructions(botId);
    if (current.content !== latest.instructions)
      await dependencies.saveInstructions(botId, {
        content: latest.instructions,
        revision: current.revision,
      });
  }

  const routinesGate = await admitted();
  if (routinesGate !== 'ok') return routinesGate;
  const updateKey = sha256(`${botId}\u0000${from}\u0000${contentHash}`);
  const copy = await dependencies.listRoutines(botId);
  const touchedRoutines = new Set(touched.routines);
  const baseline = installed.copyBaseline;
  const { workflows } = dependencies;
  if (!(await clearLeftovers(botId, latest, touched, copy, workflows)))
    return 'failed';
  /** W11: each routine the copy has now, as the kind it is in `latest`. */
  const present = new Map<string, RoutineKind>();
  /** Skipped routines, each with whether the copy keeps its old one. */
  const skipped = new Map<string, boolean>();
  for (const routine of latest.routines) {
    const { action } = routine;
    const shared =
      action.kind === 'workflow' ? { ...routine, action } : undefined;
    const { request, fields } = sharedRoutineAsWritten(botId, routine);
    if (validateAutomationCreateRequest(request) !== null) continue;
    const entries = copy.filter(
      (entry) => entry.sharedRoutineId === routine.id,
    );
    const mine = entries.filter((entry) => kindOf(entry) === action.kind);
    if (mine.length === 0) {
      const wasAdded =
        installed.partHashes.routines[routine.id] !== undefined &&
        (baseline === undefined || baseline.routines[routine.id] !== undefined);
      // The person deleted it: it stays deleted.
      if (entries.length === 0 && wasAdded && !removedByUpdates.has(routine.id))
        continue;
      const key = { importKey: updateKey, sharedRoutineId: routine.id };
      if (shared !== undefined) {
        // The person's own workflow has its id: left, and offered again.
        if (!(await workflows.install(botId, updateKey, shared))) {
          skipped.set(routine.id, entries.length > 0);
          continue;
        }
      } else if (!(await dependencies.createRoutine(botId, request, key)))
        return 'failed';
      present.set(routine.id, action.kind);
      continue;
    }
    present.set(routine.id, action.kind);
    if (!touchedRoutines.has(routine.id)) continue;
    const wanted = routineProjectionHash(fields);
    for (const entry of mine) {
      if (routineProjectionHash(entry.fields) !== wanted) {
        const rewritten =
          shared !== undefined
            ? await workflows.rewrite(botId, entry.id, request, shared)
            : await dependencies.rewriteRoutine(botId, entry.id, request);
        if (!rewritten) return 'failed';
      }
      if (shared !== undefined)
        await workflows.claim(botId, entry.id, routine.id);
    }
  }
  const latestIds = new Set(latest.routines.map((routine) => routine.id));
  for (const entry of copy) {
    const { id, sharedRoutineId } = entry;
    const kind = kindOf(entry);
    // W11: the other kind goes only once the copy has the new one.
    if (
      latestIds.has(sharedRoutineId) &&
      (present.get(sharedRoutineId) ?? kind) === kind
    )
      continue;
    const deleted =
      kind === 'workflow'
        ? await workflows.deleteRoutine(botId, id, sharedRoutineId)
        : await dependencies.deleteRoutine(botId, id);
    if (!deleted) return 'failed';
  }

  const commitGate = await admitted();
  if (commitGate !== 'ok') return commitGate;
  if (touched.instructions) await dependencies.flushInstructions(botId);
  // U7/U8: the new version replaces the record, while it is still this one.
  const next = withSkipped(
    dependencies.provenance(botId, target, installedName, dependencies.now()),
    installed,
    skipped,
  );
  const committed = await dependencies.updateInstalledFrom(
    botId,
    from,
    (stored) =>
      stored.pendingUpdate?.contentHash === contentHash ? next : null,
  );
  return committed ? 'applied' : 'failed';
}

/**
 * W9: before any routine, clears each workflow an unfinished Update may have
 * saved for a routine the copy doesn't have.
 */
async function clearLeftovers(
  botId: BotId,
  latest: SharedBotDocument,
  touched: BotPendingUpdate['touched'],
  copy: readonly CopyRoutine[],
  workflows: SharedBotWorkflowApplyDependencies,
): Promise<boolean> {
  const wanted = new Map<string, string>();
  for (const { id, action } of latest.routines)
    if (action.kind === 'workflow')
      wanted.set(id, action.pipeline.pipelineContentHash);
  const has = new Set(
    copy
      .filter((entry) => kindOf(entry) === 'workflow')
      .map((entry) => entry.sharedRoutineId),
  );
  for (const id of touched.routines)
    if (
      !has.has(id) &&
      !(await workflows.clearLeftover(
        botId,
        id,
        touched.workflowHashes,
        wanted.get(id),
      ))
    )
      return false;
  return true;
}

/**
 * W9: a routine Update skipped isn't recorded as this version's: it stays
 * as it was recorded while the copy keeps its old one, and goes otherwise,
 * so the next version offers it as new.
 */
function withSkipped(
  next: BotInstalledFrom,
  before: BotInstalledFrom,
  skipped: ReadonlyMap<string, boolean>,
): BotInstalledFrom {
  if (skipped.size === 0) return next;
  const settle = (
    recorded: Readonly<Record<string, string>>,
    earlier: Readonly<Record<string, string>> | undefined,
  ): Record<string, string> => {
    const routines: Record<string, string> = {};
    for (const [id, hash] of Object.entries(recorded)) {
      const kept = skipped.get(id);
      const settled = kept === true ? earlier?.[id] : hash;
      if (kept !== false && settled !== undefined) routines[id] = settled;
    }
    return routines;
  };
  const { copyBaseline, partHashes } = next;
  return {
    ...next,
    partHashes: {
      ...partHashes,
      routines: settle(partHashes.routines, before.partHashes.routines),
    },
    ...(copyBaseline === undefined
      ? {}
      : {
          copyBaseline: {
            ...copyBaseline,
            routines: settle(
              copyBaseline.routines,
              before.copyBaseline?.routines,
            ),
          },
        }),
  };
}

/**
 * U9: writes the identity parts the creator changed, from a registry read
 * right before the write. The copy takes the creator's name only while it
 * has a name a share gave it: the one its Add wrote when the creator renamed
 * the share, or one an unfinished Update may have written. Answers the
 * copy's `installedName` from now on, or null when the write failed.
 */
async function writeIdentity(
  botId: BotId,
  installed: BotInstalledFrom,
  latest: SharedBotDocument,
  touched: BotPendingUpdate['touched'],
  dependencies: SharedBotApplyDependencies,
): Promise<string | null> {
  const given = new Set(touched.names);
  if (renamedByCreator(installed, latest)) given.add(installed.installedName);
  let nameAllowed = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await dependencies.readIdentity(botId);
    const named = current.name === latest.name;
    const takesName = !named && nameAllowed && given.has(current.name);
    const patch: Partial<Pick<CopyIdentity, 'name' | 'description' | 'glyph'>> =
      {
        ...(takesName ? { name: latest.name } : {}),
        ...(touched.identity && current.description !== latest.description
          ? { description: latest.description }
          : {}),
        ...(touched.identity &&
        stableStringify(current.glyph) !== stableStringify(latest.glyph)
          ? { glyph: latest.glyph }
          : {}),
      };
    const nameAfter =
      named || takesName ? latest.name : installed.installedName;
    if (Object.keys(patch).length === 0) return nameAfter;
    const outcome = await dependencies.updateIdentity(
      botId,
      current.revision,
      patch,
    );
    if (outcome === 'ok') return nameAfter;
    // Another Bot has the name: the copy keeps its own.
    if (outcome === 'name_conflict') nameAllowed = false;
  }
  return null;
}
