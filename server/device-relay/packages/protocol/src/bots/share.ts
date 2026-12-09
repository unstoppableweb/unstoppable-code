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
import { PIPELINE_PACKAGE_MAX_FILE_BYTES } from '../pipelines/package';
import {
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '../plugins';

export const SHARED_BOT_DOCUMENT_VERSION = 1;
export const SHARED_BOT_MAX_ROUTINES = 20;
/** Longest routine id: the source automation's id (a UUID today). */
export const SHARED_BOT_MAX_ROUTINE_ID_LENGTH = 128;
/**
 * Whole-document bound in UTF-8 bytes: 200,000 characters of instructions
 * (up to 800 KB) plus the routines' prompts.
 */
export const SHARED_BOT_MAX_BYTES = 2 * PIPELINE_PACKAGE_MAX_FILE_BYTES;

/** The refusal for a workflow routine; v1 shares chat routines only. */
export const SHARED_BOT_WORKFLOW_ROUTINE_ERROR =
  "Workflow routines can't be shared yet.";

/** A chat routine: the Bot gets this prompt on schedule. */
export interface SharedBotChatRoutineAction {
  kind: 'chat';
  prompt: string;
  promptReferences?: ConfiguredPromptReference[];
  modelConfig?: SharedAutomationModelConfig;
  plugins: ShareablePluginRef[];
}

export interface SharedBotRoutine {
  /** Source automation id, stable across versions of the share. */
  id: string;
  name: string;
  schedule: SharedAutomationCronTrigger;
  /**
   * Chat routines only in v1. A workflow routine is refused
   * ({@link SHARED_BOT_WORKFLOW_ROUTINE_ERROR}); sharing them is CAN-9550.
   */
  action: SharedBotChatRoutineAction;
}

export interface SharedBotDocument {
  version: typeof SHARED_BOT_DOCUMENT_VERSION;
  /** The creator's Bot id; a copy gets its own. */
  id: string;
  name: string;
  description: string | null;
  glyph: BotGlyph;
  instructions: string;
  plugins: ShareablePluginRef[];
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
): Part<ShareablePluginRef[]> {
  const error = `${context} plugins must all be shareable plugin refs.`;
  if (!Array.isArray(value)) return { ok: false, error };
  const raw: readonly unknown[] = value;
  const plugins: Array<{ key: string; ref: ShareablePluginRef }> = [];
  const keys = new Set<string>();
  for (const item of raw) {
    let ref: ShareablePluginRef;
    try {
      // Rebuilt through normalization so unknown fields on a structurally
      // valid ref (tokens, local paths) are stripped, not stored.
      ref = normalizeShareablePluginRef(item);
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
  if (value.kind === 'workflow') {
    return { ok: false, error: SHARED_BOT_WORKFLOW_ROUTINE_ERROR };
  }
  return { ok: false, error: 'Routine action kind must be "chat".' };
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
      error: `Shared Bot document exceeds ${SHARED_BOT_MAX_BYTES} bytes.`,
    };
  }
  return { ok: true, document };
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
