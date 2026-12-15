// ---------------------------------------------------------------------------
// The ONE validator for the projected `ModelCatalog` wire shape
// (CAN-1218 / CAN-2540 §3), shared by every reader of a desktop's projected
// catalog (CAN-8352).
//
// The web's server-side cache projection (`lib/portal/state-projection`) and
// its client-side delta reducer (`components/remote-control/remote-control-types`)
// used to carry two hand-rolled copies of this row validation, which had
// already drifted on the legacy-kind default. Both now call this pure module.
// It must stay free of host imports so browser and renderer code can use it.
// ---------------------------------------------------------------------------

import type {
  ModelCatalog,
  ModelCatalogOption,
  ModelCatalogHarnessChoice,
  ModelCatalogOptionKind,
  ModelCatalogProvider,
  ModelCatalogThinkingLevel,
} from './index';
import { readAgentSelection } from './agent-selection';
import { isThinkingLevel, THINKING_UI_LEVELS } from '../thinking/index';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function readString(
  payload: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readBoolean(
  payload: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = payload[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readNumber(
  payload: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = payload[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readProvider(
  payload: Record<string, unknown>,
): ModelCatalogProvider | undefined {
  const value = readString(payload, 'provider');
  // `cursor` rows are the managed Cursor models the paired desktop has
  // discovered; the picker gates them on `providerAvailability.cursor`.
  return value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'cursor' ||
    value === 'copilot' ||
    value === 'opencode' ||
    value === 'antigravity' ||
    value === 'unknown'
    ? value
    : undefined;
}

function readSource(
  payload: Record<string, unknown>,
): ModelCatalogOption['source'] {
  const value = readString(payload, 'source');
  return value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'cursor' ||
    value === 'copilot' ||
    value === 'opencode' ||
    value === 'antigravity' ||
    value === 'ai-gateway'
    ? value
    : undefined;
}

function readHarness(
  payload: Record<string, unknown>,
): ModelCatalogOption['harness'] {
  const value = readString(payload, 'harness');
  return value === 'claude' ||
    value === 'codex' ||
    value === 'cursor' ||
    value === 'copilot' ||
    value === 'opencode' ||
    value === 'antigravity'
    ? value
    : undefined;
}

function readKind(
  payload: Record<string, unknown>,
): ModelCatalogOptionKind | undefined {
  const value = readString(payload, 'kind');
  return value === 'model' || value === 'agent' ? value : undefined;
}

const THINKING_LEVEL_VALUES = new Set<string>(THINKING_UI_LEVELS);

/**
 * Read the legacy per-model UI thinking efforts. An absent or fully-invalid
 * list reads as `undefined` so the composer falls back to its provider cycle
 * rather than showing an empty picker.
 */
function readLegacyThinkingLevels(
  payload: Record<string, unknown>,
): ModelCatalogThinkingLevel[] | undefined {
  const raw = payload.thinkingLevels;
  if (!Array.isArray(raw)) return undefined;
  const levels = raw.filter(
    (value): value is ModelCatalogThinkingLevel =>
      typeof value === 'string' && THINKING_LEVEL_VALUES.has(value),
  );
  return levels.length > 0 ? levels : undefined;
}

/** Unknown or malformed choices are never offered by a newer browser. */
function readHarnessChoices(value: unknown): ModelCatalogHarnessChoice[] {
  if (!Array.isArray(value) || value.length > 5) return [];
  const choices: ModelCatalogHarnessChoice[] = [];
  for (const candidate of value) {
    const row = asRecord(candidate);
    const harness = readHarness(row);
    const provider = readProvider(row);
    if (
      !harness ||
      !provider ||
      choices.some((choice) => choice.harness === harness)
    )
      return [];
    const choice: ModelCatalogHarnessChoice = { harness, provider };
    if ('supportedThinkingLevels' in row) {
      const levels = row.supportedThinkingLevels;
      choice.supportedThinkingLevels =
        Array.isArray(levels) && levels.every(isThinkingLevel) ? levels : [];
    }
    if ('contextWindow' in row) {
      const context = readNumber(row, 'contextWindow');
      if (
        context === undefined ||
        !Number.isSafeInteger(context) ||
        context < 1
      )
        return [];
      choice.contextWindow = context;
    }
    for (const key of ['supportsImages', 'supportsFastMode'] as const) {
      if (!(key in row)) continue;
      const flag = readBoolean(row, key);
      if (flag === undefined) return [];
      choice[key] = flag;
    }
    if ('funding' in row) {
      if (row.funding !== 'ai-credits' && row.funding !== 'org-gateway')
        return [];
      choice.funding = row.funding;
    }
    // Managed OpenCode choices must carry explicit, bounded runtime capabilities.
    if (
      harness === 'opencode' &&
      (provider !== 'opencode' ||
        !choice.funding ||
        !choice.contextWindow ||
        choice.supportedThinkingLevels?.length !== 0 ||
        typeof choice.supportsImages !== 'boolean' ||
        choice.supportsFastMode !== false)
    )
      return [];
    choices.push(choice);
  }
  return choices;
}

/**
 * Read the projected model catalog (CAN-1218) off `payload.availableModels`:
 * a flat list of the models + custom Agents the connected desktop can offer.
 *
 * Rows missing required fields are skipped so a partially-formed delta never
 * crashes the picker, with two deliberate lenient/strict edges:
 *
 * - A row without a `kind` predates the explicit discriminator; those rows
 *   were provider models, so they read as `kind: 'model'` rather than being
 *   dropped.
 * - A custom Agent row must carry `available` explicitly. A partially-formed
 *   delta (or a desktop/web version skew) that omits it fails SAFE — the
 *   malformed agent row is dropped rather than shown selectable, which would
 *   defeat the stale-Agent gating.
 * - `supportedThinkingLevels` keeps the canonical tri-state (design §9 A2):
 *   an absent field stays absent (legacy fallback), a declared field is kept
 *   verbatim, and a malformed declared value fails SAFE to the explicit empty
 *   "thinking unsupported" set.
 */
export function readModelCatalogPayload(
  payload: Record<string, unknown>,
): ModelCatalog | undefined {
  const raw = payload.availableModels;
  if (!Array.isArray(raw)) return undefined;
  const catalog: ModelCatalogOption[] = [];
  for (const value of raw) {
    const optionPayload = asRecord(value);
    const id = readString(optionPayload, 'id');
    const label = readString(optionPayload, 'label');
    const provider = readProvider(optionPayload);
    // ABSENT kind is a legacy provider-model row and defaults; a PRESENT but
    // unrecognized kind is a row shape this client does not understand and is
    // dropped rather than mis-rendered as a selectable plain model.
    const kind =
      'kind' in optionPayload ? readKind(optionPayload) : ('model' as const);
    const available = readBoolean(optionPayload, 'available');
    if (!id || !label || !provider || !kind) continue;
    if (kind === 'agent' && available === undefined) continue;
    const option: ModelCatalogOption = {
      id,
      label,
      provider,
      kind,
      available: available ?? true,
    };
    if (
      Array.isArray(optionPayload.aliases) &&
      optionPayload.aliases.every(
        (alias): alias is string =>
          typeof alias === 'string' && alias.length > 0,
      )
    ) {
      option.aliases = optionPayload.aliases;
    }
    if (kind === 'agent' && 'agentSelection' in optionPayload) {
      option.agentSelection = readAgentSelection(
        optionPayload.agentSelection,
      ) ?? { supportedModels: [] };
    }
    const canonicalModelId = readString(optionPayload, 'canonicalModelId');
    if (canonicalModelId !== undefined) {
      option.canonicalModelId = canonicalModelId;
    }
    if (
      optionPayload.libraryEligibility === 'available' ||
      optionPayload.libraryEligibility === 'locked'
    ) {
      option.libraryEligibility = optionPayload.libraryEligibility;
    }
    const isDefault = readBoolean(optionPayload, 'isDefault');
    if (isDefault !== undefined) option.isDefault = isDefault;
    if ('supportedThinkingLevels' in optionPayload) {
      const levels = optionPayload.supportedThinkingLevels;
      option.supportedThinkingLevels =
        Array.isArray(levels) && levels.every(isThinkingLevel) ? levels : [];
    }
    if (optionPayload.codexPersistentAvailable === true)
      option.codexPersistentAvailable = true;
    const contextWindow = readNumber(optionPayload, 'contextWindow');
    if (contextWindow !== undefined) option.contextWindow = contextWindow;
    const family = readString(optionPayload, 'family');
    if (family !== undefined) option.family = family;
    const familyLabel = readString(optionPayload, 'familyLabel');
    if (familyLabel !== undefined) option.familyLabel = familyLabel;
    const vendor = readString(optionPayload, 'vendor');
    if (vendor !== undefined) option.vendor = vendor;
    const gatewayPresetId = readString(optionPayload, 'gatewayPresetId');
    if (gatewayPresetId !== undefined) option.gatewayPresetId = gatewayPresetId;
    const aiGatewayId = readString(optionPayload, 'aiGatewayId');
    if (aiGatewayId !== undefined) option.aiGatewayId = aiGatewayId;
    if (optionPayload.defaultAiGateway === false)
      option.defaultAiGateway = false;
    const sortOrder = readNumber(optionPayload, 'sortOrder');
    if (sortOrder !== undefined) option.sortOrder = sortOrder;
    const description = readString(optionPayload, 'description');
    if (description) option.description = description;
    if (readBoolean(optionPayload, 'showMoreOnly')) {
      option.showMoreOnly = true;
    }
    const source = readSource(optionPayload);
    if (source) option.source = source;
    if ('harnessChoices' in optionPayload)
      option.harnessChoices = readHarnessChoices(optionPayload.harnessChoices);
    const harness = readHarness(optionPayload);
    if (harness) option.harness = harness;
    const supportsFastMode = readBoolean(optionPayload, 'supportsFastMode');
    if (supportsFastMode !== undefined) {
      option.supportsFastMode = supportsFastMode;
    }
    const unavailableReason = readString(optionPayload, 'unavailableReason');
    if (unavailableReason === 'base_model_unavailable') {
      option.unavailableReason = unavailableReason;
    }
    if (readBoolean(optionPayload, 'extraChargeOnly')) {
      option.extraChargeOnly = true;
    }
    const extraChargeMessage = readString(optionPayload, 'extraChargeMessage');
    if (extraChargeMessage) option.extraChargeMessage = extraChargeMessage;
    const thinkingLevels = readLegacyThinkingLevels(optionPayload);
    if (thinkingLevels) option.thinkingLevels = thinkingLevels;
    catalog.push(option);
  }
  return catalog;
}
