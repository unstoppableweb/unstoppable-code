/**
 * Add a shared Bot's chat routines to its new copy (CAN-9833), each off and
 * held for review, so nothing the sharer wrote runs until the person turns
 * it on.
 *
 * - Rule H0: each routine is one record, written once with its hold and this
 *   Add's key (`AutomationsService.createUnbound`). There is no second part,
 *   so no routine is ever half made.
 * - Rule K: a create whose key is already on a record returns it and writes
 *   nothing, so a retry, a restart or a lost reply never makes a second one,
 *   and a routine the person edited or turned on since is left as it is.
 * - Rule A: the step finishes only when every routine has its record. The
 *   one definitive refusal, a request this version can't save, is decided
 *   before any write; anything else (Bots off in Labs, a refused or thrown
 *   create) stops the step unfinished, and the Add's next attempt repeats it.
 *   Nothing is ever deleted.
 * - Rule M (CAN-9527): no plugin catalog is read, so a routine is saved with
 *   no plugin selections; the person picks them on the routine.
 */
import { createHash } from 'node:crypto';
import {
  serializeSharedBotParts,
  type SharedBotChatRoutineAction,
  type SharedBotDocument,
  type SharedBotRoutine,
  type SharedBotWorkflowRoutineAction,
  type SharedWorkflowRoutine,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { SharedBotRoutinesConsent } from '@canopy/protocol/bots/share-desktop';
import { stableStringify } from '@canopy/protocol/plans';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { BotCopyBaseline, BotInstalledFrom } from '../bot-home';
import type { LoadedSharedBot } from './inspect-import';
import { SHARED_BOT_WORKFLOW_ID_PREFIX } from './review-hold';

/**
 * CAN-9910 BS-4: the chat routine request this module builds. Main's
 * `AutomationCreateRequest` accepts it; `ModelFields` is what the injected
 * `localPromptModelFields` returns.
 */
export interface SharedBotRoutineCreateRequest<ModelFields extends object> {
  readonly name: string;
  readonly schedule: {
    readonly kind: 'cron';
    readonly expression: string;
    readonly timezone: 'local';
  };
  readonly action: {
    readonly type: 'app_advisor_prompt';
    readonly botId: BotId;
    readonly prompt: string;
    readonly promptReferences?: SharedBotChatRoutineAction['promptReferences'];
  } & ModelFields;
  readonly enabled: false;
}

/** Main's model-field split, injected (it lives in `@canopy/desktop-shared`). */
export type SharedBotLocalPromptModelFields<ModelFields extends object> = (
  config: SharedBotChatRoutineAction['modelConfig'],
) => ModelFields;

/**
 * The identity a routine an Add wrote carries. CAN-9819: `turnOn` asks the
 * keyed create to save it on and not held; it is never stored.
 */
export interface SharedBotRoutineKey {
  readonly importKey: string;
  readonly sharedRoutineId: string;
  readonly turnOn?: true;
}

/**
 * What one keyed create did: `saved` (written now, or already there under
 * the key), `labs_off` (Bots was off inside the queued write) or `refused`.
 */
export type SharedBotRoutineCreate = 'saved' | 'labs_off' | 'refused';

export interface SharedBotRoutineInstallDependencies<
  ModelFields extends object = object,
> {
  /**
   * Saves one routine off and held under `key`, or finds the one already
   * there. Throws when the outcome is unknown.
   */
  createRoutine: (
    request: SharedBotRoutineCreateRequest<ModelFields>,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  /**
   * CAN-9550 slice 3: adds one workflow routine (`bot-workflow-routine-
   * install.ts`) and returns whether the copy has it from this Add.
   */
  installWorkflowRoutine: (
    routine: SharedBotRoutine & { action: SharedBotWorkflowRoutineAction },
  ) => Promise<boolean>;
  /** Main's create check: null when this version can save `request`. */
  validateCreateRequest: (
    request: SharedBotRoutineCreateRequest<ModelFields>,
  ) => string | null;
  localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>;
}

/** Rule A: the routine step stopped; the Add's next attempt repeats it. */
export class SharedBotRoutinesUnfinishedError extends Error {
  constructor(readonly labsOff: boolean) {
    super('The routines of this Add did not all finish.');
    this.name = 'SharedBotRoutinesUnfinishedError';
  }
}

/**
 * CAN-9819 Rule T: whether the person consented to turning on `routineId`.
 * Only for the share version this Add writes (`contentHash`, computed in
 * main over that document) and only for an id the dialog listed.
 */
export function sharedRoutineConsented(
  consent: SharedBotRoutinesConsent | undefined,
  contentHash: string,
  routineId: string,
): boolean {
  return (
    consent !== undefined &&
    consent.contentHash === contentHash &&
    consent.routineIds.includes(routineId)
  );
}

/** The routine as this computer saves it, for the copy `botId`. */
export function sharedRoutineCreateRequest<ModelFields extends object>(
  botId: BotId,
  routine: SharedBotRoutine & { action: SharedBotChatRoutineAction },
  localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>,
): SharedBotRoutineCreateRequest<ModelFields> {
  const { action } = routine;
  return {
    name: routine.name,
    schedule: {
      kind: 'cron',
      expression: routine.schedule.expression,
      timezone: 'local',
    },
    action: {
      type: 'app_advisor_prompt',
      botId,
      prompt: action.prompt,
      ...(action.promptReferences === undefined
        ? {}
        : { promptReferences: action.promptReferences }),
      ...localPromptModelFields(action.modelConfig),
    },
    enabled: false,
  };
}

/**
 * Adds `routines` to `botId` under the Add's `importKey`, in the share's
 * order. Returns how many the copy has from this Add. Throws
 * {@link SharedBotRoutinesUnfinishedError} at the first routine that has no
 * record, and passes on a create's throw (an unknown outcome).
 *
 * CAN-9819: a routine the person consented to (Rule T, checked here, at the
 * write, against the hash of the document being written) is created on and
 * not held. A key already on a record still returns it unchanged (Rule K),
 * so a retry never turns on a routine an earlier attempt wrote held. Rule F:
 * a consented create the service refuses (an enable check) wrote nothing,
 * so it is sent once more held.
 */
export async function installSharedBotRoutines<ModelFields extends object>(
  botId: BotId,
  importKey: string,
  routines: readonly SharedBotRoutine[],
  dependencies: SharedBotRoutineInstallDependencies<ModelFields>,
  consent?: {
    readonly contentHash: string;
    readonly routines: SharedBotRoutinesConsent | undefined;
  },
): Promise<number> {
  let added = 0;
  for (const routine of routines) {
    if (routine.action.kind === 'workflow') {
      if (
        await dependencies.installWorkflowRoutine({
          ...routine,
          action: routine.action,
        })
      )
        added += 1;
      continue;
    }
    const request = sharedRoutineCreateRequest(
      botId,
      { ...routine, action: routine.action },
      dependencies.localPromptModelFields,
    );
    // The one definitive refusal, decided before any write.
    if (dependencies.validateCreateRequest(request) !== null) continue;
    const key: SharedBotRoutineKey = {
      importKey,
      sharedRoutineId: routine.id,
    };
    const consented =
      consent !== undefined &&
      sharedRoutineConsented(consent.routines, consent.contentHash, routine.id);
    let outcome = await dependencies.createRoutine(
      request,
      consented ? { ...key, turnOn: true } : key,
    );
    if (consented && outcome === 'refused')
      outcome = await dependencies.createRoutine(request, key);
    if (outcome !== 'saved')
      throw new SharedBotRoutinesUnfinishedError(outcome === 'labs_off');
    added += 1;
  }
  return added;
}

/*
 * Add one shared workflow routine to a shared Bot's new copy (CAN-9550
 * slice 3), held for review, as a user pipeline its routine owns. CAN-9910
 * BS-5 moved it here from main (`bot-workflow-routine-install.ts`).
 *
 * - I2: right before the pipeline is written, the one gate runs again on
 *   the exact text being written, and that text is what the store keeps.
 * - I3: the pipeline's id comes from the copy's id and the routine's id
 *   only, and is saved as a caller-chosen id, which the store never
 *   overwrites or replays. So a retry, a restart or a lost reply never
 *   makes a second pipeline.
 * - I4: before any pipeline write the stored pipeline is read by that id
 *   and compared by content hash and owner, never by revision (a revision
 *   is per write). A pipeline that holds other text, or another owner, was
 *   changed since an earlier attempt wrote it: the routine is skipped,
 *   never bound to it and never written over it.
 * - I5: the routine is the Add's keyed create (CAN-9833), found by its key
 *   before anything is written, so it is made once.
 * - I6: once the routine exists it claims its pipeline by the one claim
 *   rule, on every attempt.
 * - I7: the routine is saved off and held; no consent turns it on here.
 * - I9: it runs the pipeline with one input, `bot_id`, the copy's own id,
 *   and both records are Personal.
 * - I11: nothing is deleted. A step that stops leaves what it wrote, and
 *   the Add's next attempt finishes it.
 */

/** I9: the owner of a copy's workflow and of its routine. */
export const SHARED_WORKFLOW_OWNER = serializeWorkspaceContext(
  PERSONAL_WORKSPACE_CONTEXT,
);

/**
 * CAN-9910 BS-5: the workflow routine request this module builds. Main's
 * `AutomationCreateRequest` accepts it.
 */
export interface SharedWorkflowRoutineCreateRequest {
  readonly name: string;
  readonly schedule: {
    readonly kind: 'cron';
    readonly expression: string;
    readonly timezone: 'local';
  };
  readonly action: {
    readonly type: 'worktree_pipeline';
    readonly target: { readonly kind: 'global' };
    readonly pipelineId: string;
    readonly pipelineSource: 'user';
    readonly inputs: { readonly bot_id: BotId };
  };
  readonly enabled: false;
  readonly executionContext: string;
}

/** A stored user pipeline as I4 compares it. */
export interface StoredSharedWorkflow {
  /** The stored text, verbatim. */
  readonly rawContent: string | undefined;
  /** The owner recorded for it. */
  readonly owner: string | undefined;
}

export interface SharedBotWorkflowRoutineDependencies {
  /** I5: whether a routine already carries `key`. Throws when unreadable. */
  hasRoutine: (key: SharedBotRoutineKey) => Promise<boolean>;
  /** I4: the stored user pipeline `pipelineId`, or null when none. */
  readPipeline: (pipelineId: string) => Promise<StoredSharedWorkflow | null>;
  /**
   * I3: saves `rawContent` as the user pipeline `pipelineId` (a new id
   * only), owned by {@link SHARED_WORKFLOW_OWNER}. Its outcome is read back,
   * not returned.
   */
  savePipeline: (write: {
    readonly pipelineId: string;
    readonly name: string;
    readonly rawContent: string;
  }) => Promise<void>;
  /** I5: the Add's keyed create, off and held. */
  createRoutine: (
    request: SharedWorkflowRoutineCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  /** I6: the routine under `key` claims `pipelineId` by the one claim rule. */
  claimPipeline: (
    key: SharedBotRoutineKey,
    pipelineId: string,
  ) => Promise<void>;
  /** Main's create check: null when this version can save `request`. */
  validateCreateRequest: (
    request: SharedWorkflowRoutineCreateRequest,
  ) => string | null;
  /**
   * I2: the one gate (`passesSharedWorkflowGate` in main, over
   * `@canopy/pipeline-interop`), on the exact text a write is about to store.
   */
  passesGate: (action: SharedBotWorkflowRoutineAction) => Promise<boolean>;
}

/**
 * I3: the user pipeline id of `routineId` on the copy `botId`, a UUID
 * (version 8) from stored ids only. Its first block is the one only these
 * ids have (`isSharedBotWorkflowId`), which is how one is held for review.
 */
export function sharedWorkflowPipelineId(
  botId: BotId,
  routineId: string,
): string {
  const hex = createHash('sha256')
    .update(['canopy-shared-bot-workflow', botId, routineId].join('\0'))
    .digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${SHARED_BOT_WORKFLOW_ID_PREFIX}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** I9: the routine as this computer saves it, for the copy `botId`. */
export function sharedWorkflowRoutineCreateRequest(
  botId: BotId,
  routine: SharedWorkflowRoutine,
  pipelineId: string,
): SharedWorkflowRoutineCreateRequest {
  return {
    name: routine.name,
    schedule: {
      kind: 'cron',
      expression: routine.schedule.expression,
      timezone: 'local',
    },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId,
      pipelineSource: 'user',
      inputs: { bot_id: botId },
    },
    enabled: false,
    executionContext: SHARED_WORKFLOW_OWNER,
  };
}

/** I4: the pipeline an earlier attempt of this Add wrote, unchanged since. */
function isWrittenByThisAdd(
  stored: StoredSharedWorkflow,
  action: SharedBotWorkflowRoutineAction,
): boolean {
  return (
    stored.owner === SHARED_WORKFLOW_OWNER &&
    stored.rawContent !== undefined &&
    createHash('sha256').update(stored.rawContent, 'utf8').digest('hex') ===
      action.pipeline.pipelineContentHash
  );
}

/**
 * Adds `routine` to `botId` under the Add's `importKey`. Returns whether the
 * copy has it from this Add: false when it is skipped (a request this
 * version can't save, or a pipeline changed since an earlier attempt).
 * Throws {@link SharedBotRoutinesUnfinishedError} when a step stops, and
 * passes on a dependency's throw (an unknown outcome); the Add's next
 * attempt repeats the routine.
 */
export async function installSharedBotWorkflowRoutine(
  botId: BotId,
  importKey: string,
  routine: SharedWorkflowRoutine,
  dependencies: SharedBotWorkflowRoutineDependencies,
): Promise<boolean> {
  const key: SharedBotRoutineKey = { importKey, sharedRoutineId: routine.id };
  const pipelineId = sharedWorkflowPipelineId(botId, routine.id);
  if (!(await dependencies.hasRoutine(key))) {
    const request = sharedWorkflowRoutineCreateRequest(
      botId,
      routine,
      pipelineId,
    );
    // The one definitive refusal of the request, decided before any write.
    if (dependencies.validateCreateRequest(request) !== null) return false;
    const { rawPipeline } = routine.action.pipeline;
    // I2: the gate `load` ran, again, on the exact text written below.
    if (!(await dependencies.passesGate(routine.action)))
      throw new SharedBotRoutinesUnfinishedError(false);
    let stored = await dependencies.readPipeline(pipelineId);
    if (stored === null) {
      let stopped: Error | null = null;
      try {
        await dependencies.savePipeline({
          pipelineId,
          name: routine.name,
          rawContent: rawPipeline,
        });
      } catch (error) {
        stopped =
          error instanceof Error ? error : new Error('Pipeline save stopped.');
      }
      // I4: whatever the save answered (a lost reply included), the stored
      // pipeline decides; with none, the save's own stop is passed on.
      stored = await dependencies.readPipeline(pipelineId);
      if (stored === null) {
        if (stopped !== null) throw stopped;
        throw new SharedBotRoutinesUnfinishedError(false);
      }
    }
    if (!isWrittenByThisAdd(stored, routine.action)) return false;
    const outcome = await dependencies.createRoutine(request, key);
    if (outcome !== 'saved')
      throw new SharedBotRoutinesUnfinishedError(outcome === 'labs_off');
  }
  await dependencies.claimPipeline(key, pipelineId);
  return true;
}

/*
 * A copy's provenance and the one routine projection (CAN-9529 rule R5).
 * CAN-9910 BS-5 moved them here from main (`bot-update-diff.ts`,
 * `import-shared-bot.ts`).
 */

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The schedule fields the projection reads (main's `AutomationTrigger`). */
export interface RoutineProjectionSchedule {
  readonly kind: string;
  readonly expression?: string;
}

/** The action fields the projection reads (main's `AutomationAction`). */
export interface RoutineProjectionAction {
  readonly type: string;
  readonly prompt?: string;
  readonly promptReferences?: unknown;
  readonly model?: unknown;
  readonly modelConfig?: unknown;
}

/** A routine as requested or as stored: the fields an update overwrites. */
export interface ProjectedRoutineFields<
  Schedule extends RoutineProjectionSchedule = RoutineProjectionSchedule,
  Action extends RoutineProjectionAction = RoutineProjectionAction,
> {
  readonly name: string;
  readonly schedule: Schedule;
  readonly action: Action;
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

/** A shared routine's request as this computer writes it (chat or workflow). */
export type SharedRoutineAsWrittenRequest<ModelFields extends object> =
  | SharedBotRoutineCreateRequest<ModelFields>
  | SharedWorkflowRoutineCreateRequest;

/**
 * CAN-9910 BS-5: main's create check and model-field split, injected (they
 * live in `@canopy/desktop-shared`). No default: the caller passes both.
 */
export interface SharedRoutineRequestPorts<ModelFields extends object> {
  readonly validateCreateRequest: (
    request: SharedRoutineAsWrittenRequest<ModelFields>,
  ) => string | null;
  readonly localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>;
}

/** A shared routine as this computer writes it: the request and its fields. */
export function sharedRoutineAsWritten<ModelFields extends object>(
  botId: BotId,
  routine: SharedBotRoutine,
  localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>,
): {
  readonly request: SharedRoutineAsWrittenRequest<ModelFields>;
  readonly fields: SharedRoutineAsWrittenRequest<ModelFields> &
    Pick<ProjectedRoutineFields, 'workflow'>;
} {
  const { action } = routine;
  if (action.kind === 'chat') {
    const request = sharedRoutineCreateRequest(
      botId,
      { ...routine, action },
      localPromptModelFields,
    );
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
export function copyBaseline<ModelFields extends object>(
  botId: BotId,
  document: SharedBotDocument,
  ports: SharedRoutineRequestPorts<ModelFields>,
): BotCopyBaseline {
  const routines: Record<string, string> = {};
  for (const routine of document.routines) {
    const { request, fields } = sharedRoutineAsWritten(
      botId,
      routine,
      ports.localPromptModelFields,
    );
    if (ports.validateCreateRequest(request) !== null) continue;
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

/** The provenance of `loaded` on `botId`; S7b's Update writes it too (U10). */
export function provenance<ModelFields extends object>(
  botId: BotId,
  loaded: Pick<LoadedSharedBot, 'source' | 'document' | 'contentHash'>,
  installedName: string,
  installedAt: Date,
  ports: SharedRoutineRequestPorts<ModelFields>,
): BotInstalledFrom {
  const parts = serializeSharedBotParts(loaded.document);
  const routines: Record<string, string> = {};
  for (const [routineId, part] of Object.entries(parts.routines))
    routines[routineId] = sha256(part);
  return {
    source: loaded.source,
    installedContentHash: loaded.contentHash,
    installedName,
    partHashes: {
      identity: sha256(parts.identity),
      instructions: sha256(parts.instructions),
      plugins: sha256(parts.plugins),
      routines,
    },
    installedAt: installedAt.toISOString(),
    dismissedContentHash: null,
    // CAN-9529: the copy as written, from the document alone (rule R5).
    copyBaseline: copyBaseline(botId, loaded.document, ports),
  };
}
