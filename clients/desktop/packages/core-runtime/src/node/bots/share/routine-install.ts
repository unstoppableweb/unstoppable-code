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
  checkSharedBotDocumentInstallable,
  checkSharedBotWorkflowRoutine,
  parseFiveFieldCron,
} from '../../pipeline/store/shared-bot-interop';
import {
  serializeSharedBotParts,
  type SharedBotChatRoutineAction,
  type SharedBotDocument,
  type SharedBotRoutine,
  type SharedBotWorkflowRoutineAction,
  type SharedWorkflowRoutine,
} from '@canopy/protocol/bots';
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  type BotRecord,
  type BotSharedUpdateDiff,
} from '@canopy/protocol/canopy-core';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import type { SharedBotRoutinesConsent } from '@canopy/protocol/bots/share-desktop';
import { stableStringify } from '@canopy/protocol/plans';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { botNameKey } from '@canopy/protocol/ui-labels';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type {
  BotCopyBaseline,
  BotInstalledFrom,
  BotPendingUpdate,
} from '../bot-home';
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

/*
 * What an update of a shared Bot's copy would change (CAN-9529), pure, and the
 * name line of Review update (S7c). CAN-9910 BS-9 moved them here from main
 * (`bot-update-diff.ts`, `bot-update-name.ts`).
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

/** A shared Bot's copy as it is on this computer now. */
export interface LocalBotCopy<
  RoutineFields extends ProjectedRoutineFields = ProjectedRoutineFields,
> {
  readonly name: string;
  /** Every other Bot the registry keeps, archived ones too. */
  readonly otherBotNames: readonly string[];
  readonly description: string | null;
  readonly glyph: BotRecord['glyph'];
  readonly instructions: string;
  /** This copy's routines an Add wrote, by shared routine id. */
  readonly routines: Readonly<Record<string, RoutineFields>>;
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

export function computeSharedBotUpdateDiff<ModelFields extends object>(
  botId: BotId,
  installed: BotInstalledFrom,
  local: LocalBotCopy,
  latest: SharedBotDocument,
  localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>,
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
        routineProjectionHash(
          sharedRoutineAsWritten(botId, routine, localPromptModelFields).fields,
        )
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

/**
 * CAN-9910 BS-9: the U9 / Rule B name helpers (`bot-update-apply.ts`),
 * injected until BS-10a moves them into core-runtime. No default: callers pass
 * both.
 */
export interface ReviewedNamePorts {
  readonly renamedByCreator: (
    installed: BotInstalledFrom,
    latest: SharedBotDocument,
  ) => boolean;
  readonly touchedNames: (
    installed: BotInstalledFrom,
    latest: SharedBotDocument,
    previous: BotPendingUpdate | undefined,
  ) => readonly string[];
}

/**
 * The name line of Review update (CAN-9529 S7c), pure.
 *
 * Says what Update would do with the copy's name, read in the order U9
 * (`writeIdentity`, `bot-update-apply.ts`) decides it: the copy takes the
 * creator's name only while it has a name a share gave it, and then only
 * when no other Bot has it. Update decides again at its write, so a rename
 * after Review still wins.
 *
 * Undefined when Update has nothing to do or say about the name.
 */
export function reviewedName(
  installed: BotInstalledFrom,
  local: { readonly name: string; readonly otherBotNames: readonly string[] },
  latest: SharedBotDocument,
  ports: ReviewedNamePorts,
): BotSharedUpdateDiff['name'] {
  const renamed = ports.renamedByCreator(installed, latest);
  const given = new Set(
    ports.touchedNames(installed, latest, installed.pendingUpdate),
  );
  if (renamed) given.add(installed.installedName);
  const named = local.name === latest.name;
  const takesName = !named && given.has(local.name);
  if (!renamed && !takesName) return undefined;
  const line = { before: local.name, after: latest.name };
  if (named) return { ...line, result: 'replaced' };
  if (!takesName) return { ...line, result: 'kept' };
  // As the registry compares names (botNameKey).
  const wanted = botNameKey(latest.name);
  const taken = local.otherBotNames.some((name) => botNameKey(name) === wanted);
  return { ...line, result: taken ? 'in_use' : 'replaced' };
}

export { checkSharedBotDocumentInstallable };

export async function passesSharedBotWorkflowGate(
  action: SharedBotWorkflowRoutineAction,
): Promise<boolean> {
  return (
    await checkSharedBotWorkflowRoutine({
      rawPipeline: action.pipeline.rawPipeline,
      pipelineContentHash: action.pipeline.pipelineContentHash,
      inputNames: action.inputNames,
    })
  ).ok;
}

/** Local model fields produced for a shared Bot chat routine (no Agent binding). */
export interface SharedBotLocalModelFields {
  readonly model?: string;
  readonly modelConfig?: {
    readonly thinkingLevel?: string;
    readonly speed?: 'standard' | 'fast' | 'ultrafast';
    readonly fastMode?: boolean;
  };
}

/**
 * Pure core-runtime equivalent of `@canopy/desktop-shared`'s
 * `localPromptModelFields` (CAN-9833 / CAN-9910): splits portable shared
 * routine model config into local `model` and `modelConfig` fields without
 * importing `@canopy/desktop-shared`.
 */
export function localSharedBotPromptModelFields(
  config: SharedBotChatRoutineAction['modelConfig'],
): SharedBotLocalModelFields {
  if (!config) return {};
  const modelConfig: {
    thinkingLevel?: string;
    speed?: 'standard' | 'fast' | 'ultrafast';
    fastMode?: boolean;
  } = {
    ...(config.thinkingLevel !== undefined
      ? { thinkingLevel: config.thinkingLevel }
      : {}),
    ...(config.speed !== undefined
      ? { speed: config.speed, fastMode: config.speed === 'fast' }
      : config.fastMode !== undefined
        ? { fastMode: config.fastMode }
        : {}),
  };
  return {
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(Object.keys(modelConfig).length > 0 ? { modelConfig } : {}),
  };
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/**
 * Pure core-runtime validation for shared-Bot routine create requests
 * (`SharedBotRoutineCreateRequest` and `SharedWorkflowRoutineCreateRequest`),
 * matching `validateAutomationCreateRequest` for both shapes.
 */
export function validateSharedBotRoutineCreateRequest(
  request: SharedRoutineAsWrittenRequest<SharedBotLocalModelFields>,
): string | null {
  if (typeof request.name !== 'string' || request.name.trim().length === 0) {
    return 'Automation name must be a non-empty string.';
  }
  if (typeof request.enabled !== 'boolean') {
    return 'Automation enabled, when provided, must be a boolean.';
  }
  const cron = parseFiveFieldCron(request.schedule.expression);
  if ('error' in cron) return cron.error;
  const { action } = request;
  if (action.type === 'app_advisor_prompt') {
    if (
      typeof action.prompt !== 'string' ||
      action.prompt.trim().length === 0
    ) {
      return 'Prompt must be a non-empty string.';
    }
    if (!isBotId(action.botId)) {
      return 'Bot prompt action requires a valid botId.';
    }
    if (
      action.model !== undefined &&
      (typeof action.model !== 'string' || action.model.trim().length === 0)
    ) {
      return 'Prompt model, when provided, must be a non-empty string.';
    }
    if (action.modelConfig !== undefined) {
      const { thinkingLevel, fastMode, speed } = action.modelConfig;
      if (
        thinkingLevel !== undefined &&
        !VALID_THINKING_LEVELS.has(thinkingLevel)
      ) {
        return 'Prompt modelConfig.thinkingLevel must be a valid thinking level.';
      }
      if (fastMode !== undefined && typeof fastMode !== 'boolean') {
        return 'Prompt modelConfig.fastMode must be a boolean.';
      }
      if (speed !== undefined) {
        if (speed !== 'standard' && speed !== 'fast' && speed !== 'ultrafast') {
          return 'Prompt modelConfig.speed must be standard, fast, or ultrafast.';
        }
        if (fastMode !== undefined && fastMode !== (speed === 'fast')) {
          return 'Prompt modelConfig.fastMode must match its speed.';
        }
      }
    }
    return null;
  }
  if (
    typeof action.pipelineId !== 'string' ||
    action.pipelineId.trim().length === 0
  ) {
    return 'Worktree pipeline action requires a pipelineId.';
  }
  if (!isBotId(action.inputs.bot_id)) {
    return 'Worktree pipeline action requires a valid bot_id.';
  }
  if (
    'executionContext' in request &&
    request.executionContext !== undefined &&
    typeof request.executionContext !== 'string'
  ) {
    return 'Automation executionContext, when provided, must be a string.';
  }
  return null;
}
