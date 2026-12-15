import { resolveModelSelectionMetadata } from '@canopy/protocol/models';
import type {
  RemoteControlChatProviderAvailability,
  RemoteControlChatTabPluginSelections,
  SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  getModelCatalogProviderLabel,
  resolveModelCatalogThinkingLevels,
  type AgentExecutionHarness,
  type ModelCatalog,
  type ModelCatalogOption,
  type ModelCatalogProvider,
} from '@canopy/protocol/models';
import {
  clampModelThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  offersThinkingLevelChoice,
  thinkingLevelLabel,
  defaultChatPlaceholder,
  runningTurnPlaceholder,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared/lib';

/**
 * What a composer shows in its model, effort and plugins controls and its
 * placeholder, from the props a host passes it (CAN-3751). `ChatInput`
 * renders from this, and so does the New Task composer's first-screen data
 * region, so the two cannot show different controls for the same data.
 */
export interface ComposerModelViewInput {
  readonly isGuest: boolean;
  readonly availableModels: ModelCatalog | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly capturedHarness: AgentExecutionHarness | undefined;
  /** The level the composer holds: the host's, or its own local one. */
  readonly thinkingLevel: ThinkingLevel;
  readonly thinkingDefaultSelected: boolean;
  /** The host can change the model (`onSelectModel`). */
  readonly canSelectModel: boolean;
  /** The picker explains missing AI gateway models, so it opens even when empty. */
  readonly hasModelNotice?: boolean;
  readonly commandsDisabled: boolean;
  /** Auto is offered and selected. */
  readonly autoSelected: boolean;
  readonly pluginSelections: RemoteControlChatTabPluginSelections | undefined;
}

/**
 * The data a composer's model, effort, plan, fast and plugins controls show,
 * as a host passes it in props. A first-screen data region hands the composer
 * these from the server's reads while the host's own are still on their way
 * (CAN-3751).
 */
export interface ComposerControlsData {
  readonly availableModels: ModelCatalog | undefined;
  readonly providerAvailability:
    | RemoteControlChatProviderAvailability
    | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly thinkingProviderHint: ChatThinkingProviderHint | undefined;
  readonly thinkingLevel: ThinkingLevel;
  readonly pluginSelections: RemoteControlChatTabPluginSelections | undefined;
  readonly planMode: boolean;
  readonly fastMode: boolean | undefined;
  readonly fastModeSupported: boolean | undefined;
}

export interface ComposerModelView {
  readonly model: {
    /** The model picker, rather than the disabled "managed in" chip. */
    readonly live: boolean;
    /** The chip's text. */
    readonly label: string;
    /** The disabled chip's provider logo. */
    readonly provider: ComposerChipProvider;
  };
  readonly effort: {
    readonly visible: boolean;
    readonly levels: readonly ThinkingLevel[];
    /** The level a send transmits and the control shows. */
    readonly level: ThinkingLevel;
    readonly label: string;
  };
  readonly plugins: RemoteControlChatTabPluginSelections;
  /** The guest chip's catalog row, if the catalog names one. */
  readonly guestModel: ModelCatalogOption | undefined;
}

export interface ComposerPlaceholderInput {
  readonly queuedWhileReconnecting: boolean;
  readonly planMode: boolean;
  /**
   * What a send does while a turn runs (steer or queue); undefined while no
   * turn runs.
   */
  readonly runningTurn: SendWhileRunning | undefined;
  readonly placeholderOverride: string | undefined;
  readonly commandsAvailable: boolean;
  readonly fileMentionsAvailable: boolean;
  readonly phone: boolean;
}

export type ComposerControlsViewInput = ComposerModelViewInput &
  ComposerPlaceholderInput;

export interface ComposerControlsView extends ComposerModelView {
  readonly placeholder: string;
}

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};
Object.freeze(EMPTY_SELECTIONS.collectionIds);
Object.freeze(EMPTY_SELECTIONS.skillRefs);
Object.freeze(EMPTY_SELECTIONS.pluginRefs);
Object.freeze(EMPTY_SELECTIONS);

/** The providers the disabled model chip draws a logo for. */
type ComposerChipProvider = 'claude' | 'codex' | 'ollama';

/** `provider` when the chip draws its logo, else `undefined`. */
function chipProviderOf(
  provider: string | undefined,
): ComposerChipProvider | undefined {
  return provider === 'claude' || provider === 'codex' || provider === 'ollama'
    ? provider
    : undefined;
}

export function modelProviderOf(
  providerType: ChatThinkingProviderHint | undefined,
): 'claude' | 'codex' | 'ollama' {
  if (providerType === 'codex' || providerType === 'ollama') {
    return providerType;
  }
  return 'claude';
}

/**
 * Fall back to a provider-derived label when the projected `modelLabel` is
 * missing. Keeps the chip from rendering an empty string. With no provider
 * either (a chat painted from its cache), it names none (CAN-6092).
 */
export function providerLabelFallback(
  providerType: ChatThinkingProviderHint | undefined,
): string {
  if (providerType === undefined) return 'Model';
  if (providerType === 'codex') return 'Codex';
  if (providerType === 'ollama') return 'Ollama';
  return 'Claude';
}

function coerceProvider(
  provider: string | undefined,
): ModelCatalogProvider | undefined {
  return provider === 'claude' ||
    provider === 'codex' ||
    provider === 'ollama' ||
    provider === 'cursor' ||
    provider === 'copilot' ||
    provider === 'antigravity'
    ? provider
    : undefined;
}

/** The model picker's trigger text, as `ModelPickerMenu` names it. */
function pickerTriggerLabel(
  catalog: ModelCatalog,
  model: string | undefined,
  modelLabel: string | undefined,
  providerType: ChatThinkingProviderHint | undefined,
  autoSelected: boolean,
): string {
  if (autoSelected) return 'Auto';
  const selected = resolveModelSelectionMetadata({
    catalog,
    selection: model,
  }).metadataRow;
  const hint = coerceProvider(providerType);
  return (
    selected?.label ??
    modelLabel ??
    (hint ? getModelCatalogProviderLabel(hint) : 'Model')
  );
}

/** The thinking levels a model offers, as the send paths resolve them. */
export function composerThinkingLevels(
  availableModels: ModelCatalog | undefined,
  model: string | undefined,
  thinkingProviderHint: ChatThinkingProviderHint | undefined,
  providerType: ChatThinkingProviderHint | undefined,
  capturedHarness: AgentExecutionHarness | undefined,
): readonly ThinkingLevel[] {
  return resolveModelCatalogThinkingLevels(
    availableModels,
    model,
    capturedHarness ?? thinkingProviderHint ?? providerType,
  );
}

/**
 * Resolve against the selected model's canonical capabilities. Legacy host
 * fallbacks contain no Low tier and retain their historical UI behavior.
 */
export function composerThinkingLevel(
  level: ThinkingLevel,
  levels: readonly ThinkingLevel[],
): ThinkingLevel {
  return level === 'persistent'
    ? level
    : clampModelThinkingLevel(level, levels);
}

export function resolveComposerModelView(
  input: ComposerModelViewInput,
  levels: readonly ThinkingLevel[] = composerThinkingLevels(
    input.availableModels,
    input.model,
    input.thinkingProviderHint,
    input.providerType,
    input.capturedHarness,
  ),
): ComposerModelView {
  const {
    isGuest,
    availableModels,
    model,
    modelLabel,
    providerType,
    thinkingLevel,
    thinkingDefaultSelected,
  } = input;
  const guestModel = isGuest
    ? availableModels?.find((option) =>
        model === undefined ? option.isDefault : option.id === model,
      )
    : undefined;
  const resolvedLabel = modelLabel ?? providerLabelFallback(providerType);
  // The model chip becomes a live picker (CAN-1218) when the host wires a
  // select handler, the catalog is non-empty, and the session is active.
  // Otherwise it stays the disabled "managed in {brand}" chip: an inactive,
  // ended or pending-relay chat can deliver no setter, and the standalone
  // (cowork) scope has no persistent model setter in the transport yet.
  // A guest gets the same picker: the rows it cannot run are locked there,
  // each with its own way to unlock, instead of the whole chip asking for a
  // sign-in.
  const live =
    input.canSelectModel &&
    ((availableModels?.length ?? 0) > 0 || input.hasModelNotice === true) &&
    !input.commandsDisabled;
  if (input.autoSelected || isGuest) {
    levels = levels.filter((effort) => effort !== 'persistent');
  }
  const level = composerThinkingLevel(thinkingLevel, levels);
  return {
    model: {
      live,
      label:
        live && availableModels
          ? pickerTriggerLabel(
              availableModels,
              model,
              modelLabel,
              providerType,
              input.autoSelected,
            )
          : isGuest
            ? (modelLabel ?? guestModel?.label ?? resolvedLabel)
            : resolvedLabel,
      provider:
        chipProviderOf(guestModel?.provider) ?? modelProviderOf(providerType),
    },
    effort: {
      visible: offersThinkingLevelChoice(levels),
      levels,
      level,
      label: thinkingDefaultSelected
        ? 'Default'
        : thinkingLevelLabel(level, levels.includes('low')),
    },
    plugins: input.pluginSelections ?? EMPTY_SELECTIONS,
    guestModel,
  };
}

/**
 * The idle placeholder sits below the state placeholders: a host's copy must
 * never mask "your message will queue", the plan-mode prompt or what a send
 * does while a turn runs, which all describe what the next Enter actually
 * does.
 */
export function resolveComposerPlaceholder(
  input: ComposerPlaceholderInput,
): string {
  return input.queuedWhileReconnecting
    ? 'Reconnecting — your message will queue'
    : input.planMode
      ? 'Plan mode: describe what you want planned'
      : input.runningTurn !== undefined
        ? runningTurnPlaceholder(input.runningTurn, input.phone)
        : (input.placeholderOverride ??
          defaultChatPlaceholder(
            input.commandsAvailable,
            input.fileMentionsAvailable,
            input.phone,
          ));
}

export function resolveComposerControlsView(
  input: ComposerControlsViewInput,
): ComposerControlsView {
  return {
    ...resolveComposerModelView(input),
    placeholder: resolveComposerPlaceholder(input),
  };
}
