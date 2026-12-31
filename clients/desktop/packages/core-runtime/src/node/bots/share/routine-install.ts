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

export type SharedBotLocalPromptModelFields<ModelFields extends object> = (
  config: SharedBotChatRoutineAction['modelConfig'],
) => ModelFields;

export interface SharedBotRoutineKey {
  readonly importKey: string;
  readonly sharedRoutineId: string;
  readonly turnOn?: true;
}

export type SharedBotRoutineCreate = 'saved' | 'labs_off' | 'refused';

export interface SharedBotRoutineInstallDependencies<
  ModelFields extends object = object,
> {
  createRoutine: (
    request: SharedBotRoutineCreateRequest<ModelFields>,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  installWorkflowRoutine: (
    routine: SharedBotRoutine & { action: SharedBotWorkflowRoutineAction },
  ) => Promise<boolean>;
  validateCreateRequest: (
    request: SharedBotRoutineCreateRequest<ModelFields>,
  ) => string | null;
  localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>;
}

export class SharedBotRoutinesUnfinishedError extends Error {
  constructor(readonly labsOff: boolean) {
    super('The routines of this Add did not all finish.');
    this.name = 'SharedBotRoutinesUnfinishedError';
  }
}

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

export const SHARED_WORKFLOW_OWNER = serializeWorkspaceContext(
  PERSONAL_WORKSPACE_CONTEXT,
);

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

export interface StoredSharedWorkflow {
  readonly rawContent: string | undefined;
  readonly owner: string | undefined;
}

export interface SharedBotWorkflowRoutineDependencies {
  hasRoutine: (key: SharedBotRoutineKey) => Promise<boolean>;
  readPipeline: (pipelineId: string) => Promise<StoredSharedWorkflow | null>;
  savePipeline: (write: {
    readonly pipelineId: string;
    readonly name: string;
    readonly rawContent: string;
  }) => Promise<void>;
  createRoutine: (
    request: SharedWorkflowRoutineCreateRequest,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  claimPipeline: (
    key: SharedBotRoutineKey,
    pipelineId: string,
  ) => Promise<void>;
  validateCreateRequest: (
    request: SharedWorkflowRoutineCreateRequest,
  ) => string | null;
  passesGate: (action: SharedBotWorkflowRoutineAction) => Promise<boolean>;
}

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
    if (dependencies.validateCreateRequest(request) !== null) return false;
    const { rawPipeline } = routine.action.pipeline;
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

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface RoutineProjectionSchedule {
  readonly kind: string;
  readonly expression?: string;
}

export interface RoutineProjectionAction {
  readonly type: string;
  readonly prompt?: string;
  readonly promptReferences?: unknown;
  readonly model?: unknown;
  readonly modelConfig?: unknown;
}

export interface ProjectedRoutineFields<
  Schedule extends RoutineProjectionSchedule = RoutineProjectionSchedule,
  Action extends RoutineProjectionAction = RoutineProjectionAction,
> {
  readonly name: string;
  readonly schedule: Schedule;
  readonly action: Action;
  readonly workflow?: {
    readonly contentHash: string | null;
    readonly owner: string | undefined;
  };
}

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

export type SharedRoutineAsWrittenRequest<ModelFields extends object> =
  | SharedBotRoutineCreateRequest<ModelFields>
  | SharedWorkflowRoutineCreateRequest;

export interface SharedRoutineRequestPorts<ModelFields extends object> {
  readonly validateCreateRequest: (
    request: SharedRoutineAsWrittenRequest<ModelFields>,
  ) => string | null;
  readonly localPromptModelFields: SharedBotLocalPromptModelFields<ModelFields>;
}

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
    copyBaseline: copyBaseline(botId, loaded.document, ports),
  };
}

export interface LocalBotCopy<
  RoutineFields extends ProjectedRoutineFields = ProjectedRoutineFields,
> {
  readonly name: string;
  readonly otherBotNames: readonly string[];
  readonly description: string | null;
  readonly glyph: BotRecord['glyph'];
  readonly instructions: string;
  readonly routines: Readonly<Record<string, RoutineFields>>;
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
  const localParts = serializeSharedBotParts({
    ...latest,
    description: local.description,
    glyph: local.glyph,
    instructions: local.instructions,
  });
  const baseline = installed.copyBaseline;
  const pending = installed.pendingUpdate?.touched;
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
      (mine === undefined &&
        baseline !== undefined &&
        baseline.routines[routine.id] === undefined);
    if (isNew) {
      (getsNewText ? changed : added).push(routine.name);
      textChanged ||= getsNewText;
      if (isEditedWorkflow(routine.id, mine)) edited.push(mine.name);
      continue;
    }
    if (mine === undefined) {
      if (pending?.removed.includes(routine.id) === true)
        added.push(routine.name);
      continue;
    }
    const latestHash = sha256(latestParts.routines[routine.id] ?? '');
    if (latestHash === before.routines[routine.id]) {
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

export interface SharedBotLocalModelFields {
  readonly model?: string;
  readonly modelConfig?: {
    readonly thinkingLevel?: string;
    readonly speed?: 'standard' | 'fast' | 'ultrafast';
    readonly fastMode?: boolean;
  };
}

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
