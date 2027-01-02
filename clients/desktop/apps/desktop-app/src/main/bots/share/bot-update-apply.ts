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
import type { SharedBotRoutineKey } from '@canopy/core-runtime/node/bots/share/routine-install';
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

function kindOf(entry: CopyRoutine): RoutineKind {
  return entry.fields.action.type === 'app_advisor_prompt'
    ? 'chat'
    : 'workflow';
}

export interface SharedBotWorkflowApplyDependencies {
  clearLeftover: (
    botId: BotId,
    sharedRoutineId: string,
    writtenHashes: readonly string[],
    wantedHash: string | undefined,
  ) => Promise<boolean>;
  install: (
    botId: BotId,
    updateKey: string,
    routine: SharedWorkflowRoutine,
  ) => Promise<boolean>;
  rewrite: (
    botId: BotId,
    id: string,
    request: AutomationCreateRequest,
    routine: SharedWorkflowRoutine,
  ) => Promise<boolean>;
  claim: (botId: BotId, id: string, sharedRoutineId: string) => Promise<void>;
  deleteRoutine: (
    botId: BotId,
    id: string,
    sharedRoutineId: string,
  ) => Promise<boolean>;
}

export interface SharedBotApplyDependencies {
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
  saveInstructions: (
    botId: BotId,
    request: { readonly content: string; readonly revision: string },
  ) => Promise<void>;
  flushInstructions: (botId: BotId) => Promise<void>;
  listRoutines: (botId: BotId) => Promise<readonly CopyRoutine[]>;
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
  deleteRoutine: (botId: BotId, id: string) => Promise<boolean>;
  workflows: SharedBotWorkflowApplyDependencies;
  provenance: typeof provenance;
  verifyReader?: (
    expectedReader: string,
  ) => Promise<'ok' | 'login_required' | 'failed'>;
  now: () => Date;
}

export interface SharedBotUpdateTarget {
  readonly source: SharedBotSource;
  readonly document: SharedBotDocument;
  readonly contentHash: string;
  readonly reader?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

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

export function touchedNames(
  installed: BotInstalledFrom,
  latest: SharedBotDocument,
  previous: BotPendingUpdate | undefined,
): readonly string[] {
  const names = new Set(previous?.touched.names);
  if (renamedByCreator(installed, latest)) names.add(latest.name);
  return [...names].sort();
}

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
      return {
        ...stored,
        dismissedContentHash: null,
        pendingUpdate: { contentHash, touched },
      };
    },
  );
  if (!recorded || touched === undefined) return 'failed';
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
  const present = new Map<string, RoutineKind>();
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
      if (entries.length === 0 && wasAdded && !removedByUpdates.has(routine.id))
        continue;
      const key = { importKey: updateKey, sharedRoutineId: routine.id };
      if (shared !== undefined) {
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
    if (outcome === 'name_conflict') nameAllowed = false;
  }
  return null;
}
