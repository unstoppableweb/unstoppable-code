/**
 * The shared Bot document (CAN-9523): what a Bot share link carries from its
 * creator to the people who add a copy. It is the wire boundary between the
 * desktop and the server, so its invariants are enforced here once rather
 * than per consumer, like `validateSharedAgentDocument`.
 *
 * Only these parts travel: name, description, glyph, instructions, plugin
 * refs and routines. Memory, chats, files, logins, keys, tokens, MCP
 * credentials, project pins, sidebar flags and retention never do; the
 * validator refuses any other field instead of dropping it, so a builder bug
 * cannot ship one silently.
 */
import { AGENT_MODEL_ID_PREFIX, parseAgentRouteModelId } from '../agents';
import type { BotGlyph } from '../bot-glyph';
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotIdSchema,
  BotNameSchema,
  readStoredBotGlyph,
} from '../canopy-core/core/bots/record';
import {
  MAX_SHARED_AUTOMATION_NAME_LENGTH,
  validateEmbeddedSharedAutomationCronTrigger,
  validateEmbeddedSharedAutomationPromptFields,
  type SharedAutomationCronTrigger,
  type SharedAutomationModelConfig,
} from '../automations';
import type { ConfiguredPromptReference } from '../configured-prompt-references';
import { stableStringify } from '../lib/stable-stringify';
import {
  isPipelineContentHash,
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
} from '../pipelines/package';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '../plugins';

export const SHARED_BOT_DOCUMENT_VERSION = 1;
export const SHARED_BOT_MAX_ROUTINES = 20;
/** Longest routine id: the source automation's id (a UUID today). */
export const SHARED_BOT_MAX_ROUTINE_ID_LENGTH = 128;
/**
 * Whole-document bound in UTF-8 bytes: 200,000 characters of instructions
 * (up to 800 KB) plus the routines' prompts and workflows.
 */
export const SHARED_BOT_MAX_BYTES = 2 * PIPELINE_PACKAGE_MAX_FILE_BYTES;

/** Most input names a shared workflow routine carries (CAN-9550). */
export const SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES = 64;
const SHARED_BOT_MAX_INPUT_NAME_LENGTH = 128;
const INPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export const SHARED_BOT_TOO_LARGE_ERROR = `Shared Bot document exceeds ${SHARED_BOT_MAX_BYTES} bytes.`;
// Fixed text: a shape refusal never names the key or value it found.
const WORKFLOW_ACTION_ERROR = 'Routine workflow is invalid.';

/** A chat routine: the Bot gets this prompt on schedule. */
export interface SharedBotChatRoutineAction {
  kind: 'chat';
  prompt: string;
  promptReferences?: ConfiguredPromptReference[];
  modelConfig?: SharedAutomationModelConfig;
  plugins: ShareablePluginRef[];
}

/**
 * A workflow routine (CAN-9550): the workflow's text travels inline with its
 * hash. The values of the inputs the creator set never travel, only their
 * names (sorted, never `bot_id`, which the copy sets to its own id). Whether
 * one can run on a copy is `checkSharedBotWorkflowRoutine`'s call, through
 * `checkSharedBotDocumentInstallable`.
 */
export interface SharedBotWorkflowRoutineAction {
  kind: 'workflow';
  pipeline: {
    source: 'inline';
    rawPipeline: string;
    /** Lowercase hex SHA-256 of `rawPipeline`'s UTF-8 bytes. */
    pipelineContentHash: string;
  };
  inputNames: string[];
}

export interface SharedBotRoutine {
  /** Source automation id, stable across versions of the share. */
  id: string;
  name: string;
  schedule: SharedAutomationCronTrigger;
  action: SharedBotChatRoutineAction | SharedBotWorkflowRoutineAction;
}

export type SharedWorkflowRoutine = SharedBotRoutine & {
  action: SharedBotWorkflowRoutineAction;
};

/** CAN-9550: the one split of a shared Bot's routines, for every dialog. */
export function isSharedWorkflowRoutine(
  routine: SharedBotRoutine,
): routine is SharedWorkflowRoutine {
  return routine.action.kind === 'workflow';
}

export interface SharedBotDocument {
  version: typeof SHARED_BOT_DOCUMENT_VERSION;
  /** The creator's Bot id; a copy gets its own. */
  id: string;
  name: string;
  description: string | null;
  glyph: BotGlyph;
  instructions: string;
  /** Each plugin may name the commit the sharer had (CAN-9546). */
  plugins: PinnedShareablePluginRef[];
  routines: SharedBotRoutine[];
}

export type SharedBotValidationResult =
  | { ok: true; document: SharedBotDocument }
  | { ok: false; error: string };

type Part<T> = { ok: true; value: T } | { ok: false; error: string };

const DOCUMENT_KEYS: readonly string[] = [
  'version',
  'id',
  'name',
  'description',
  'glyph',
  'instructions',
  'plugins',
  'routines',
];
const ROUTINE_KEYS: readonly string[] = ['id', 'name', 'schedule', 'action'];
const CHAT_ACTION_KEYS: readonly string[] = [
  'kind',
  'prompt',
  'promptReferences',
  'modelConfig',
  'plugins',
];
const WORKFLOW_ACTION_KEYS: readonly string[] = [
  'kind',
  'pipeline',
  'inputNames',
];
const WORKFLOW_PIPELINE_KEYS: readonly string[] = [
  'source',
  'rawPipeline',
  'pipelineContentHash',
];
const ROUTINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function unexpectedField(
  value: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): string | null {
  const key = Object.keys(value).find(
    (candidate) => !allowed.includes(candidate),
  );
  return key === undefined ? null : `Unexpected field "${key}" in ${context}.`;
}

function validatePlugins(
  value: unknown,
  context: string,
): Part<PinnedShareablePluginRef[]> {
  const error = `${context} plugins must all be shareable plugin refs.`;
  if (!Array.isArray(value)) return { ok: false, error };
  const raw: readonly unknown[] = value;
  const plugins: Array<{ key: string; ref: PinnedShareablePluginRef }> = [];
  const keys = new Set<string>();
  for (const item of raw) {
    let ref: PinnedShareablePluginRef;
    try {
      // Rebuilt through normalization so unknown fields on a structurally
      // valid ref (tokens, local paths) are stripped, not stored. The Bot's
      // own list keeps each plugin's reviewed commit (CAN-9546); a routine's
      // never installs anything, so it carries none.
      ref =
        context === 'Bot'
          ? normalizePinnedShareablePluginRef(item)
          : normalizeShareablePluginRef(item);
    } catch {
      return { ok: false, error };
    }
    const key = getShareablePluginRefKey(ref);
    if (keys.has(key)) {
      return { ok: false, error: `${context} plugins list one plugin twice.` };
    }
    keys.add(key);
    plugins.push({ key, ref });
  }
  // Sorted by key: plugin order means nothing, so it never changes a hash.
  plugins.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, value: plugins.map(({ ref }) => ref) };
}

function validateRoutineAction(
  value: unknown,
): Part<SharedBotRoutine['action']> {
  if (!isRecord(value)) {
    return { ok: false, error: 'Routine action must be an object.' };
  }
  if (value.kind === 'chat') {
    const unexpected = unexpectedField(
      value,
      CHAT_ACTION_KEYS,
      'a routine action',
    );
    if (unexpected) return { ok: false, error: unexpected };
    const plugins = validatePlugins(value.plugins, 'Routine');
    if (!plugins.ok) return plugins;
    const fields = validateEmbeddedSharedAutomationPromptFields({
      prompt: value.prompt,
      promptReferences: value.promptReferences,
      modelConfig: value.modelConfig,
      plugins: plugins.value,
    });
    if (!fields.ok) return fields;
    // Rule A: a routine runs on a fresh copy with only what the document
    // carries. Adding a Bot has no binding step, so each reference the
    // shared-automation installer binds on the recipient's computer is
    // refused here instead.
    const references = fields.value.promptReferences ?? [];
    // Files never travel: a workspace or repository file mention would name
    // a file the copy does not have.
    if (references.some((ref) => ref.kind === 'file')) {
      return {
        ok: false,
        error:
          'Routine prompt references a file, which cannot be shared with a Bot.',
      };
    }
    // A mention resolves only to a plugin; a skill mention fails at run time.
    // Skills stay allowed in the routine's plugins.
    if (
      references.some(
        (ref) =>
          ref.kind === 'plugin' &&
          ref.plugin.kind === 'portable' &&
          ref.plugin.ref.type === 'skill',
      )
    ) {
      return {
        ok: false,
        error:
          "Routine prompt mentions a skill, which a routine can't load. Remove the mention; the skill can stay in the routine's plugins.",
      };
    }
    // An Agent route needs a local Agent the installer would bind, and the
    // share does not carry the Agent. The run path trims the model before it
    // reads a route (`namedAutomationModel`), so the same trimmed value is
    // checked here: a route (`parseAgentRouteModelId`) or a bare Agent model
    // id both run through an Agent.
    const model = fields.value.modelConfig?.model?.trim();
    if (
      fields.value.modelConfig?.agent !== undefined ||
      (model !== undefined &&
        (parseAgentRouteModelId(model) !== null ||
          model.startsWith(AGENT_MODEL_ID_PREFIX)))
    ) {
      return {
        ok: false,
        error:
          'Routine model uses a shared Agent, which a shared Bot does not carry. Choose a model instead.',
      };
    }
    const action: SharedBotChatRoutineAction = {
      kind: 'chat',
      prompt: fields.value.prompt,
      plugins: fields.value.plugins,
    };
    if (fields.value.promptReferences !== undefined) {
      action.promptReferences = fields.value.promptReferences;
    }
    if (fields.value.modelConfig !== undefined) {
      action.modelConfig = fields.value.modelConfig;
    }
    return { ok: true, value: action };
  }
  if (value.kind === 'workflow') return validateWorkflowAction(value);
  return {
    ok: false,
    error: 'Routine action kind must be "chat" or "workflow".',
  };
}

/** The closed shape of a workflow routine's action; bounds before work. */
function validateWorkflowAction(
  value: Record<string, unknown>,
): Part<SharedBotWorkflowRoutineAction> {
  const invalid = { ok: false, error: WORKFLOW_ACTION_ERROR } as const;
  const { pipeline, inputNames } = value;
  if (
    unexpectedField(value, WORKFLOW_ACTION_KEYS, '') !== null ||
    !isRecord(pipeline) ||
    unexpectedField(pipeline, WORKFLOW_PIPELINE_KEYS, '') !== null ||
    pipeline.source !== 'inline' ||
    typeof pipeline.rawPipeline !== 'string' ||
    utf8ByteLength(pipeline.rawPipeline) > PIPELINE_PACKAGE_MAX_FILE_BYTES ||
    !isPipelineContentHash(pipeline.pipelineContentHash) ||
    !Array.isArray(inputNames)
  )
    return invalid;
  const names: readonly unknown[] = inputNames;
  if (names.length > SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES) return invalid;
  const checked: string[] = [];
  let previous: string | null = null;
  for (const name of names) {
    if (
      typeof name !== 'string' ||
      name.length > SHARED_BOT_MAX_INPUT_NAME_LENGTH ||
      !INPUT_NAME_PATTERN.test(name) ||
      // Sorted and distinct, so one set of names has one form and hash.
      (previous !== null && name <= previous)
    )
      return invalid;
    checked.push(name);
    previous = name;
  }
  return {
    ok: true,
    value: {
      kind: 'workflow',
      pipeline: {
        source: 'inline',
        rawPipeline: pipeline.rawPipeline,
        pipelineContentHash: pipeline.pipelineContentHash,
      },
      inputNames: checked,
    },
  };
}

function validateRoutine(value: unknown): Part<SharedBotRoutine> {
  if (!isRecord(value)) {
    return { ok: false, error: 'Each routine must be an object.' };
  }
  const unexpected = unexpectedField(value, ROUTINE_KEYS, 'a routine');
  if (unexpected) return { ok: false, error: unexpected };
  if (
    typeof value.id !== 'string' ||
    value.id.length > SHARED_BOT_MAX_ROUTINE_ID_LENGTH ||
    !ROUTINE_ID_PATTERN.test(value.id)
  ) {
    return { ok: false, error: 'Routine id is invalid.' };
  }
  if (typeof value.name !== 'string' || value.name.trim().length === 0) {
    return { ok: false, error: 'Routine name is required.' };
  }
  if (value.name.length > MAX_SHARED_AUTOMATION_NAME_LENGTH) {
    return {
      ok: false,
      error: `Routine name exceeds ${MAX_SHARED_AUTOMATION_NAME_LENGTH} characters.`,
    };
  }
  const schedule = validateEmbeddedSharedAutomationCronTrigger(value.schedule);
  if (!schedule.ok) return schedule;
  const action = validateRoutineAction(value.action);
  if (!action.ok) return action;
  return {
    ok: true,
    value: {
      id: value.id,
      name: value.name,
      schedule: schedule.value,
      action: action.value,
    },
  };
}

function validateRoutines(value: unknown): Part<SharedBotRoutine[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'Bot routines must be a list.' };
  }
  const raw: readonly unknown[] = value;
  if (raw.length > SHARED_BOT_MAX_ROUTINES) {
    return {
      ok: false,
      error: `A shared Bot has at most ${SHARED_BOT_MAX_ROUTINES} routines.`,
    };
  }
  const routines: SharedBotRoutine[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const routine = validateRoutine(item);
    if (!routine.ok) return routine;
    if (ids.has(routine.value.id)) {
      return { ok: false, error: 'Two routines share one id.' };
    }
    ids.add(routine.value.id);
    routines.push(routine.value);
  }
  return { ok: true, value: routines };
}

/**
 * Validates an untrusted value as a {@link SharedBotDocument} and rebuilds it
 * from the checked fields. Returns a result rather than throwing so routes
 * and the import flow can show the reason.
 *
 * This is the shape check only, for synchronous callers such as a preview.
 * It is not the install gate: accepting or installing a document goes
 * through `checkSharedBotDocumentInstallable` in `@canopy/pipeline-interop`.
 */
export function validateSharedBotDocument(
  value: unknown,
): SharedBotValidationResult {
  if (!isRecord(value)) {
    return { ok: false, error: 'Bot document must be an object.' };
  }
  const unexpected = unexpectedField(value, DOCUMENT_KEYS, 'the shared Bot');
  if (unexpected) return { ok: false, error: unexpected };
  if (value.version !== SHARED_BOT_DOCUMENT_VERSION) {
    return {
      ok: false,
      error: `Unsupported shared Bot version; expected ${SHARED_BOT_DOCUMENT_VERSION}.`,
    };
  }
  const id = BotIdSchema.safeParse(value.id);
  if (!id.success || id.data === 'app_advisor') {
    return { ok: false, error: 'Bot id must be a custom Bot id.' };
  }
  const name = BotNameSchema.safeParse(value.name);
  if (!name.success) {
    return { ok: false, error: 'Bot name must be 1 to 40 characters.' };
  }
  let description: string | null = null;
  if (value.description !== null) {
    const parsed = BotDescriptionSchema.safeParse(value.description);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'Bot description must be one line of at most 200 characters.',
      };
    }
    description = parsed.data.length === 0 ? null : parsed.data;
  }
  const glyph = BotGlyphSchema.safeParse(value.glyph);
  if (!glyph.success) {
    return { ok: false, error: 'Bot glyph is invalid.' };
  }
  if (typeof value.instructions !== 'string') {
    return { ok: false, error: 'Bot instructions must be a string.' };
  }
  if (value.instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
    return {
      ok: false,
      error: `Bot instructions exceed ${BOT_INSTRUCTIONS_MAX_LENGTH} characters.`,
    };
  }
  const plugins = validatePlugins(value.plugins, 'Bot');
  if (!plugins.ok) return plugins;
  const routines = validateRoutines(value.routines);
  if (!routines.ok) return routines;

  const document: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: id.data,
    name: name.data,
    description,
    glyph: glyph.data,
    instructions: value.instructions,
    plugins: plugins.value,
    routines: routines.value,
  };
  if (utf8ByteLength(JSON.stringify(document)) > SHARED_BOT_MAX_BYTES) {
    return {
      ok: false,
      error: SHARED_BOT_TOO_LARGE_ERROR,
    };
  }
  return { ok: true, document };
}

/**
 * The shared Bot reader version a client reads (CAN-9947). A reader sends
 * it in {@link SHARED_BOT_READER_VERSION_HEADER}; a read without it is
 * version 1, which is every client before CAN-9947.
 * - 1: no image glyphs. Its parse is strict, so an image would refuse the
 *   whole share.
 * - 2: image glyphs that pass `isValidBotImageGlyph`.
 * - 3: plugin refs pinned to a commit (CAN-9546). An older reader strips
 *   the field, so it is served the document without it, with that hash.
 *
 * Any change to which glyphs a reader accepts, a tighter image check
 * included, needs a new version, and the server must then keep serving
 * older versions by the check they read with.
 */
export const SHARED_BOT_READER_VERSION = 3;
export const SHARED_BOT_READER_VERSION_HEADER = 'X-Shared-Bot-Reader-Version';

/**
 * The reader version a request asked for: a plain decimal integer of at
 * least 1, capped at this build's version. Anything else is version 1.
 */
export function parseSharedBotReaderVersion(value: string | null): number {
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return 1;
  return Math.min(Number(value), SHARED_BOT_READER_VERSION);
}

export type SharedBotReadResult =
  | { ok: true; document: SharedBotDocument; projected: boolean }
  | { ok: false; error: string };

/**
 * A stored document as a reader of `readerVersion` may read it (CAN-9947).
 * An image glyph is the default mark for a version 1 reader, and for any
 * reader once it no longer passes the image check (read soft, like a stored
 * local image). `projected` is true when the glyph was replaced, so the
 * stored document's hash no longer applies to the result.
 *
 * A workflow routine (CAN-9550) is never left out for an older reader: each
 * app that can't add one refuses the whole Bot with its own words before
 * any write, while it shows any refusal by the server as "Try again".
 */
export function readSharedBotDocumentFor(
  value: unknown,
  readerVersion: number,
): SharedBotReadResult {
  let candidate = value;
  let projected = false;
  if (
    isRecord(value) &&
    isRecord(value.glyph) &&
    value.glyph.kind === 'image'
  ) {
    const glyph: BotGlyph | null =
      readerVersion >= 2 ? readStoredBotGlyph(value.glyph) : null;
    if (glyph?.kind !== 'image') {
      candidate = { ...value, glyph: { kind: 'default' } };
      projected = true;
    }
  }
  if (readerVersion < 3 && hasPinnedPlugin(candidate)) {
    candidate = { ...candidate, plugins: candidate.plugins.map(unpinned) };
    projected = true;
  }
  const result = validateSharedBotDocument(candidate);
  return result.ok ? { ...result, projected } : result;
}

/** Whether a stored Bot names a plugin at a commit (CAN-9546). */
export function hasPinnedPlugin(
  value: unknown,
): value is Record<string, unknown> & { plugins: unknown[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.plugins) &&
    value.plugins.some((ref) => isRecord(ref) && 'revision' in ref)
  );
}

function unpinned(ref: unknown): unknown {
  if (!isRecord(ref) || !('revision' in ref)) return ref;
  return Object.fromEntries(
    Object.entries(ref).filter(([key]) => key !== 'revision'),
  );
}

/** Non-throwing type guard for {@link SharedBotDocument}. */
export function isSharedBotDocument(
  value: unknown,
): value is SharedBotDocument {
  return validateSharedBotDocument(value).ok;
}

/**
 * Canonical bytes of the whole document (sorted keys), hashed by the server
 * to detect a newer version. Pass a validated document.
 */
export function serializeSharedBotForHash(doc: SharedBotDocument): string {
  return stableStringify(doc);
}

/**
 * Canonical bytes of each part an installed copy tracks, hashed by callers
 * to tell which parts changed upstream or were edited locally. `identity`
 * is the description and glyph; the name is left out so a local rename is
 * never an edit of identity. `routines` is keyed by routine id.
 */
export interface SharedBotPartKeys {
  identity: string;
  instructions: string;
  plugins: string;
  routines: Record<string, string>;
}

/** See {@link SharedBotPartKeys}. Pass a validated document. */
export function serializeSharedBotParts(
  doc: SharedBotDocument,
): SharedBotPartKeys {
  const routines: Record<string, string> = {};
  for (const routine of doc.routines) {
    routines[routine.id] = stableStringify(routine);
  }
  return {
    identity: stableStringify({
      description: doc.description,
      glyph: doc.glyph,
    }),
    instructions: stableStringify(doc.instructions),
    plugins: stableStringify(doc.plugins),
    routines,
  };
}
