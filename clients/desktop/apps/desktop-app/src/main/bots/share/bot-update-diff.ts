/**
 * What an update of a shared Bot's copy would change (CAN-9529), pure.
 *
 * - `changed`: the latest version's part hash differs from the version
 *   added (`installedFrom.partHashes`).
 * - `locallyEdited` (rule R4), a heuristic over the projected fields only:
 *   the copy's part, projected as the Add wrote it, differs from the
 *   baseline. Identity and instructions are written as shared, so their
 *   baseline is `partHashes` itself; routines use `copyBaseline` (rule R5).
 *   A missing baseline reads as edited, never as unedited. Identity or
 *   instructions that already are the latest version's (an unfinished
 *   Update wrote them, say) don't: nothing of the person's is replaced.
 * - Workflow routines (CAN-9550) are listed apart from chat routines: added
 *   and changed by the new version's kind, removed by the copy's. One is
 *   changed only when Update rewrites it, so what Review says of a changed
 *   one (turned off, held again) is true.
 * - Plugins are listed only: an update never changes the copy's own plugin
 *   picks (Rule M), so they are never "replaced".
 */
import { createHash } from 'node:crypto';
import {
  serializeSharedBotParts,
  type SharedBotDocument,
  type SharedBotRoutine,
} from '@canopy/protocol/bots';
import { BOT_INSTRUCTIONS_MAX_LENGTH } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type {
  BotRecord,
  BotSharedUpdateDiff,
} from '@canopy/protocol/canopy-core';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type {
  AutomationAction,
  AutomationCreateRequest,
  AutomationTrigger,
} from '@canopy/desktop-shared/types';
import type { BotCopyBaseline, BotInstalledFrom } from '../bot-settings';
import { sharedRoutineCreateRequest } from './bot-routines-install';
import {
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
  sharedWorkflowRoutineCreateRequest,
} from './bot-workflow-routine-install';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A routine as requested or as stored: the fields an update overwrites. */
export interface ProjectedRoutineFields {
  readonly name: string;
  readonly schedule: AutomationTrigger;
  readonly action: AutomationAction;
  /** CAN-9550: a workflow routine's stored pipeline (null: none stored). */
  readonly workflow?: {
    readonly contentHash: string | null;
    readonly owner: string | undefined;
  };
}

/**
 * The one routine projection (rule R5), for the Add's baseline and the
 * copy's routine alike. The name is trimmed as the store saves it; on/off
 * and the review hold are not part of it. A workflow routine's is its
 * workflow text (CAN-9550 W6); an update keeps its inputs and its owner.
 */
export function routineProjectionHash(routine: ProjectedRoutineFields): string {
  const { schedule, action } = routine;
  return sha256(
    stableStringify({
      name: routine.name.trim(),
      schedule: {
        kind: schedule.kind,
        expression: schedule.kind === 'cron' ? schedule.expression : null,
      },
      action:
        action.type === 'app_advisor_prompt'
          ? {
              type: action.type,
              prompt: action.prompt,
              promptReferences: action.promptReferences ?? null,
              model: action.model ?? null,
              modelConfig: action.modelConfig ?? null,
            }
          : {
              type: action.type,
              ...(routine.workflow === undefined
                ? {}
                : { workflow: routine.workflow.contentHash }),
            },
    }),
  );
}

/** A shared routine as this computer writes it: the request and its fields. */
export function sharedRoutineAsWritten(
  botId: BotId,
  routine: SharedBotRoutine,
): {
  readonly request: AutomationCreateRequest;
  readonly fields: ProjectedRoutineFields;
} {
  const { action } = routine;
  if (action.kind === 'chat') {
    const request = sharedRoutineCreateRequest(botId, { ...routine, action });
    return { request, fields: request };
  }
  const request = sharedWorkflowRoutineCreateRequest(
    botId,
    { ...routine, action },
    sharedWorkflowPipelineId(botId, routine.id),
  );
  const contentHash = action.pipeline.pipelineContentHash;
  const workflow = { contentHash, owner: SHARED_WORKFLOW_OWNER };
  return { request, fields: { ...request, workflow } };
}

function pluginLabel(ref: ShareablePluginRef): string {
  return ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
}

/**
 * Rule R5: the copy as the Add writes it, from the shared document alone.
 * A routine the Add skips (one this version can't save) is left out, as
 * the routine step leaves it out.
 */
export function copyBaseline(
  botId: BotId,
  document: SharedBotDocument,
): BotCopyBaseline {
  const routines: Record<string, string> = {};
  for (const routine of document.routines) {
    const { request, fields } = sharedRoutineAsWritten(botId, routine);
    if (validateAutomationCreateRequest(request) !== null) continue;
    routines[routine.id] = routineProjectionHash(fields);
  }
  return {
    name: document.name,
    routines,
    plugins: document.plugins.map((ref) => ({
      key: getShareablePluginRefKey(ref),
      label: pluginLabel(ref),
    })),
  };
}

/** A shared Bot's copy as it is on this computer now. */
export interface LocalBotCopy {
  readonly name: string;
  /** Every other Bot the registry keeps, archived ones too. */
  readonly otherBotNames: readonly string[];
  readonly description: string | null;
  readonly glyph: BotRecord['glyph'];
  readonly instructions: string;
  /** This copy's routines an Add wrote, by shared routine id. */
  readonly routines: Readonly<Record<string, ProjectedRoutineFields>>;
  /**
   * Shared routine ids the copy has both as a chat and as a workflow
   * routine: an Update that stopped before it deleted the old kind (W11).
   */
  readonly bothKinds: ReadonlySet<string>;
}

function names(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

interface RoutineNames {
  readonly added: string[];
  readonly changed: string[];
  readonly removed: string[];
}

function noRoutineNames(): RoutineNames {
  return { added: [], changed: [], removed: [] };
}

export function computeSharedBotUpdateDiff(
  botId: BotId,
  installed: BotInstalledFrom,
  local: LocalBotCopy,
  latest: SharedBotDocument,
): Omit<BotSharedUpdateDiff, 'name'> {
  const before = installed.partHashes;
  const latestParts = serializeSharedBotParts(latest);
  // The copy's identity and instructions through the shared serializer.
  const localParts = serializeSharedBotParts({
    ...latest,
    description: local.description,
    glyph: local.glyph,
    instructions: local.instructions,
  });
  const baseline = installed.copyBaseline;
  // Rule B: an unfinished Update's facts, read from its record. Update
  // rewrites every part it may have written, so Review lists those too.
  const pending = installed.pendingUpdate?.touched;
  /** W6: not as added, nor as an unfinished Update wrote it. */
  const isLocallyEdited = (
    id: string,
    mine: ProjectedRoutineFields,
  ): boolean => {
    const { workflow } = mine;
    if (workflow !== undefined && workflow.owner !== SHARED_WORKFLOW_OWNER)
      return true;
    const hash = routineProjectionHash(mine);
    return (
      baseline?.routines[id] !== hash &&
      pending?.workflowHashes.includes(hash) !== true
    );
  };
  /** A workflow's text is the person's work: marked wherever it is lost. */
  const isEditedWorkflow = (
    id: string,
    mine: ProjectedRoutineFields | undefined,
  ): mine is ProjectedRoutineFields =>
    mine?.workflow !== undefined && isLocallyEdited(id, mine);

  const latestPlugins = latest.plugins.map((ref) => ({
    key: getShareablePluginRefKey(ref),
    label: pluginLabel(ref),
  }));
  const pluginsChanged = sha256(latestParts.plugins) !== before.plugins;
  const beforeKeys = new Set(baseline?.plugins.map((plugin) => plugin.key));
  const latestKeys = new Set(latestPlugins.map((plugin) => plugin.key));

  const chats = noRoutineNames();
  const workflows = noRoutineNames();
  // Whether Update writes a workflow the copy has already with new text,
  // which turns off and holds every schedule of it (W3).
  let textChanged = false;
  const edited: string[] = [];
  for (const routine of latest.routines) {
    const mine = local.routines[routine.id];
    const { action } = routine;
    const { added, changed } = action.kind === 'workflow' ? workflows : chats;
    const getsNewText =
      action.kind === 'workflow' &&
      mine?.workflow !== undefined &&
      mine.workflow.contentHash !== action.pipeline.pipelineContentHash;
    const isNew =
      before.routines[routine.id] === undefined ||
      // The Add skipped it: not on the copy and not in the baseline.
      (mine === undefined &&
        baseline !== undefined &&
        baseline.routines[routine.id] === undefined);
    if (isNew) {
      // One a stopped Update added is here already, maybe with the person's
      // own schedules: new text for it is a change, as for any other.
      (getsNewText ? changed : added).push(routine.name);
      textChanged ||= getsNewText;
      if (isEditedWorkflow(routine.id, mine)) edited.push(mine.name);
      continue;
    }
    if (mine === undefined) {
      // One an unfinished Update may have deleted comes back; one the
      // person deleted stays deleted.
      if (pending?.removed.includes(routine.id) === true)
        added.push(routine.name);
      continue;
    }
    const latestHash = sha256(latestParts.routines[routine.id] ?? '');
    if (latestHash === before.routines[routine.id]) {
      // The creator's routine is as added: the copy differs from it only if
      // an unfinished Update wrote it (or the person edited it).
      if (
        pending?.routines.includes(routine.id) === true &&
        baseline?.routines[routine.id] !== routineProjectionHash(mine)
      ) {
        changed.push(routine.name);
        textChanged ||= getsNewText;
        if (isEditedWorkflow(routine.id, mine)) edited.push(mine.name);
      }
      continue;
    }
    // Update's own test: it leaves a workflow routine that already is as
    // this version writes it (only its input names changed, say), unless the
    // old chat routine it replaces is still to be deleted.
    if (
      action.kind === 'workflow' &&
      mine.workflow !== undefined &&
      !local.bothKinds.has(routine.id) &&
      routineProjectionHash(mine) ===
        routineProjectionHash(sharedRoutineAsWritten(botId, routine).fields)
    )
      continue;
    changed.push(routine.name);
    textChanged ||= getsNewText;
    if (isLocallyEdited(routine.id, mine)) edited.push(mine.name);
  }
  const instructionsChanged =
    sha256(latestParts.instructions) !== before.instructions ||
    (pending?.instructions === true &&
      local.instructions !== latest.instructions);
  // Both texts only while they fit what one alone may hold, so the reply
  // stays as bounded as with the new text alone.
  const bothFit =
    local.instructions.length + latest.instructions.length <=
    BOT_INSTRUCTIONS_MAX_LENGTH;
  const removedOf = ({ workflow }: ProjectedRoutineFields): string[] =>
    (workflow === undefined ? chats : workflows).removed;
  const latestIds = new Set(latest.routines.map((routine) => routine.id));
  for (const routineId of Object.keys(before.routines)) {
    const mine = local.routines[routineId];
    if (latestIds.has(routineId) || mine === undefined) continue;
    removedOf(mine).push(mine.name);
    if (isLocallyEdited(routineId, mine)) edited.push(mine.name);
  }
  // One an unfinished Update added that this version doesn't have.
  if (pending !== undefined)
    for (const [routineId, mine] of Object.entries(local.routines))
      if (
        !latestIds.has(routineId) &&
        before.routines[routineId] === undefined
      ) {
        removedOf(mine).push(mine.name);
        if (isEditedWorkflow(routineId, mine)) edited.push(mine.name);
      }
  return {
    identity: {
      changed:
        sha256(latestParts.identity) !== before.identity ||
        (pending?.identity === true &&
          localParts.identity !== latestParts.identity),
      locallyEdited:
        localParts.identity !== latestParts.identity &&
        sha256(localParts.identity) !== before.identity,
    },
    instructions: {
      changed: instructionsChanged,
      locallyEdited:
        local.instructions !== latest.instructions &&
        sha256(localParts.instructions) !== before.instructions,
      // The copy's text now, and the one its chats follow after Update.
      ...(instructionsChanged && bothFit ? { before: local.instructions } : {}),
      ...(instructionsChanged ? { after: latest.instructions } : {}),
    },
    plugins: {
      changed: pluginsChanged,
      known: baseline !== undefined,
      added: names(
        latestPlugins
          .filter((plugin) => !beforeKeys.has(plugin.key))
          .map((plugin) => plugin.label),
      ),
      removed: names(
        (baseline?.plugins ?? [])
          .filter((plugin) => !latestKeys.has(plugin.key))
          .map((plugin) => plugin.label),
      ),
    },
    routines: {
      ...chats,
      locallyEdited: names(edited),
      workflows: { ...workflows, textChanged },
    },
  };
}
