'use client';

import {
  ModelPickerTriggerControl,
  TRIGGER_ICON_SLOT_PX,
} from './ModelPickerTriggerControl';

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  ModelCatalog,
  ModelCatalogOption,
  ModelCatalogProvider,
  ModelLibraryAccess,
} from '@canopy/protocol/models';
import {
  resolveModelCatalogHarnessChoice,
  formatModelContextWindow,
  getModelCatalogProviderLabel,
  getModelVendorLabel,
} from '@canopy/protocol/models';
import { getWindow } from '../panels';
import { measureTextWidth } from '../lib/measure-text-width';
import { UNAVAILABLE_MODEL_PRESET_REASON } from '../lib/agent-model-selection';
import { MODEL_PRESET_LABEL_PLURAL } from '../lib/model-preset-labels';
import {
  AllModelsIcon,
  AllModelsFilledIcon,
  ArrowUpRightIcon,
  AutoModelIcon,
  CloseMediumIcon,
  DotIcon,
  MoreHorizontalIcon,
  Network as GatewayIcon,
  WarningIcon,
  PeopleIdCardIcon,
  CheckIcon as AppCatalogCheckIcon,
  StarIcon as AppCatalogStarIcon,
  type IconSize,
} from '../icons/AppIcons';
import {
  MenuControl,
  MenuItem,
  type MenuSurfaceShell,
} from '../primitives/MenuItem';
import { COMPOSER_ROW_MENU_GAP, PICKER_GAP, Menu } from '../primitives/Menu';
import { ModelGroupHeader } from './ModelGroupHeader';
import { NestedMenuFlyout } from '../primitives/NestedMenuFlyout';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import {
  PickerList,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  MenuSearchInput,
  menuSearchKeyHandler,
  PickerSampleOption,
  type PickerOptionTrailingSlots,
  type PickerSampleLabelWidth,
} from '../primitives/PickerParts';
import { Button } from '../primitives/Button';
import { Fact, FactList } from '../primitives/FactList';
import { HoverCard } from '../primitives/HoverCard';
import { SearchField } from '../primitives/SearchField';
import { Skeleton } from '../primitives/Skeleton';
import { Stack } from '../primitives/Stack';
import { AI_CREDITS_LABEL } from './aiCreditsLabel';
import { EmptyState } from '../primitives/StatusBlocks';
import { LockedModelRow, type LockedModelRowLock } from './LockedModelRow';
import { Tooltip } from '../primitives/Tooltip';
import { CompactToggleIndicator } from '../primitives/ToggleSwitch';

import { ModelProviderIcon } from '../icons/ModelProviderIcon';
import { isOrgGatewayVendor } from '@canopy/protocol/model-gateway/vendor';

const PICKER_CHROME_SLOT_PX = 36;
const PICKER_CHROME_GAP_PX = 1;
const PICKER_RAIL_GLYPH_SIZE = 18;
const PICKER_ROW_GLYPH_SIZE = 14;
const DEFAULT_WIDTH_ROW_LABEL_MAX_LENGTH = 15;

const PICKER_CHROME_NAV_PAD_PX = 8;
const PICKER_CHROME_DIVIDER_PX = 7;

export function pickerChromeMenuHeightPx({
  railTabCount,
}: {
  readonly railTabCount: number;
}): number {
  const dividerSlots = railTabCount > 1 ? 1 : 0;
  const flexChildCount = railTabCount + dividerSlots;
  const gaps = Math.max(0, flexChildCount - 1);
  return (
    PICKER_CHROME_NAV_PAD_PX +
    railTabCount * PICKER_CHROME_SLOT_PX +
    dividerSlots * PICKER_CHROME_DIVIDER_PX +
    gaps * PICKER_CHROME_GAP_PX
  );
}

export const COMPOSER_MODEL_PICKER_LAYOUT = {
  vendorLabels: { anthropic: 'Claude', openai: 'Codex' },
  tabs: {
    chrome: 'picker',
    allModelsTab: true,
    leadingFavorites: true,
  },
  menu: {
    menuMinHeightPx: pickerChromeMenuHeightPx({ railTabCount: 6 }),
    highlightSelection: true,
    footerGap: 'tight',
  },
} as const;

export type ModelPickerTriggerVariant = 'capsule' | 'compact';

export interface ModelPickerOptionState {
  readonly disabled: boolean;
  readonly unavailableReason?: string;
  readonly locked?: LockedModelRowLock;
  readonly available?: boolean;
}

function activeLock(
  state: ModelPickerOptionState,
): ModelPickerOptionState['locked'] {
  return state.disabled ? undefined : state.locked;
}

export type ModelPickerSelectionDisposition = 'close' | 'dismiss';

export const MODEL_PICKER_AUTO_LABEL = 'Auto';
export const MODEL_PICKER_AUTO_DESCRIPTION = 'Picks the best model for you';
export const MODEL_PICKER_AUTO_DETAIL =
  'Model routing picks the best model for each message.';

export const MODEL_PICKER_AUTO_REASONS = {
  creditsLoading: 'Checking credits…',
  noCredits: 'Runs on credits',
  tooFewCandidates: 'Needs two or more models',
  organizationBlocked: 'Turned off by your organization',
  unsupportedHarness: 'Auto model selection is not available for this harness.',
} as const;

export interface ModelPickerAutoOption {
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly unavailableReason?: string;
  readonly unavailableAction?: () => void;
  readonly hideWhenUnavailable?: boolean;
}

const PICKER_GROUP_SPACING_CLASS = '[[data-picker-gap="3"]+&]:pt-3';

const CONNECT_SECTION_LABEL = 'Bring your subscription';

const SEARCH_ENTRY_ROW_SELECTOR =
  '[data-picker-auto-toggle]:enabled, [data-model-id]:not([hidden]):not([aria-disabled="true"]), [data-connect-harness]:not([hidden]):not([aria-disabled="true"])';

const GATEWAY_PLACEHOLDER_WIDTHS = [
  28, 22, 34,
] as const satisfies readonly PickerSampleLabelWidth[];

const EXTRA_CHARGE_TEXT_CLASS = 'fg-destructive';

const AUTO_ROW_ID = 'auto';

function ModelSettingsSeparator(): JSX.Element {
  return (
    <div role="separator" className="px-2 py-1">
      <div className="h-px bg-line-base" />
    </div>
  );
}

export function managedOpenCodeAutoUnavailableReason(
  current: ModelCatalogOption | undefined,
  candidates: readonly ModelCatalogOption[],
): string | undefined {
  const managed = (option: ModelCatalogOption): boolean =>
    option.harnessChoices?.some(
      (choice) =>
        choice.harness === 'opencode' && choice.funding === 'ai-credits',
    ) === true;
  if (!current || !managed(current))
    return MODEL_PICKER_AUTO_REASONS.unsupportedHarness;
  return candidates.filter(
    (option) =>
      option.kind !== 'agent' &&
      option.available &&
      !!option.description?.trim() &&
      managed(option),
  ).length < 2
    ? MODEL_PICKER_AUTO_REASONS.tooFewCandidates
    : undefined;
}

export interface ModelPickerMenuControls {
  readonly closeMenu: () => void;
  readonly dismissMenu: () => void;
}

export interface ModelPickerUnavailableAction {
  readonly label: string;
  readonly busy?: boolean;
  readonly onSelect: (controls: ModelPickerMenuControls) => void;
}

export interface ModelPickerSelectionContext {
  readonly harness?: string;
  readonly harnessExplicitlyChosen?: boolean;
}

export interface ModelBillingPreference {
  readonly payment: 'subscription' | 'credits';
  readonly fallback: boolean;
}

export interface ModelPickerMenuProps {
  readonly hideBilling?: boolean;
  readonly triggerControlProps?: {
    readonly id: string;
    readonly 'aria-describedby': string | undefined;
    readonly 'aria-invalid': true | undefined;
  };
  readonly catalog: ModelCatalog;
  readonly currentModel?: string;
  readonly currentModelLabel?: string;
  readonly providerType?: string;
  readonly triggerProvider?: string;
  readonly providerAvailability?: Readonly<
    Partial<Record<ModelCatalogProvider, boolean>>
  >;
  readonly onSelect: (
    modelId: string,
    selection?: ModelPickerSelectionContext,
  ) => ModelPickerSelectionDisposition | void;
  readonly getOptionState?: (
    option: ModelCatalogOption,
    selection?: ModelPickerSelectionContext,
  ) => ModelPickerOptionState;
  readonly libraryAccess?: ModelLibraryAccess;
  readonly getOptionPresentation?: (
    option: ModelCatalogOption,
    selection?: ModelPickerSelectionContext,
  ) => ModelCatalogOption;
  readonly vendorLabels?: Readonly<Record<string, string>>;
  readonly triggerTooltip?: string | null;
  readonly currentModelUnavailableReason?: string;
  readonly variant?: ModelPickerTriggerVariant;
  readonly hideLabel?: boolean;
  readonly disabled?: boolean;
  readonly openSignal?: number;
  readonly externalTriggerRef?: RefObject<HTMLElement | null>;
  readonly onRestoreFocus?: () => void;
  readonly onOpenChange?: (open: boolean) => void;
  readonly allowWorkspaceDefault?: boolean;
  readonly workspaceDefaultLabel?: string;
  readonly onSelectWorkspaceDefault?: () => void;
  readonly placeholderLabel?: string;
  readonly agentsPosition?: 'first' | 'last';
  readonly footer?: (controls: ModelPickerMenuControls) => ReactNode;
  readonly footerGap?: 'tight';
  readonly menuId?: string;
  readonly testIdPrefix?: string;
  readonly uniformTestIds?: boolean;
  readonly menuMaxHeightPx?: number;
  readonly menuMinHeightPx?: number;
  readonly triggerLabelClassName?: string;
  readonly allowTriggerShrink?: boolean;
  readonly compactTrigger?: boolean;
  readonly foldTriggerIconWhenTight?: boolean;
  readonly foldTriggerIconOnTruncate?: boolean;
  readonly hideTriggerChevron?: boolean;
  readonly menuAlignOffset?: number;
  readonly menuAlignRef?: RefObject<HTMLElement | null>;
  readonly menuAlignEdge?: 'left' | 'right';
  readonly autoModeOption?: ModelCatalogOption;
  readonly autoOption?: ModelPickerAutoOption;
  readonly legacyLabelIndent?: boolean;
  readonly highlightSelection?: boolean;
  readonly harnessTabs?: {
    readonly allModelsTab?: boolean;
    readonly leadingFavorites?: boolean;
    readonly billing?: {
      readonly modelIds: ReadonlySet<string>;
      readonly includeAuto?: boolean;
      readonly fallback?: boolean;
      readonly getPreference: (
        modelId: string,
        harness: string,
      ) => ModelBillingPreference;
      readonly onChange: (
        modelId: string,
        harness: string,
        preference: ModelBillingPreference,
      ) => void;
    };
    readonly brandIcon: ReactNode;
    readonly brandLabel: string;
    readonly favoritesStorageKey?: string;
    readonly favoriteModelAliases?: ReadonlyMap<string, string>;
    readonly onModelHarnessChange?: (modelId: string, harness: string) => void;
    readonly defaultFavorites?: readonly string[];
    readonly initialTab?: string;
    readonly preferredTab?: string;
    readonly gatewayTabs?: readonly ModelPickerGatewayTab[];
    readonly creditsRoutedModelIds?: ReadonlySet<string>;
    readonly gatewayCatalog?: {
      readonly status: 'loading' | 'failed';
      readonly onRetry?: () => void;
    };
    readonly emptyCatalog?: {
      readonly title: string;
      readonly subtitle?: string;
      readonly action?: {
        readonly label: string;
        readonly onClick: () => void;
        readonly testId?: string;
      };
    };
    readonly credits?: {
      readonly modelIds: ReadonlySet<string>;
      readonly active?: boolean;
      readonly onSelect: ModelPickerMenuProps['onSelect'];
      readonly getOptionState: NonNullable<
        ModelPickerMenuProps['getOptionState']
      >;
    };
    readonly runnableHarnesses?: readonly {
      readonly id:
        | 'claude'
        | 'codex'
        | 'cursor'
        | 'opencode'
        | 'copilot'
        | 'antigravity'
        | 'ollama';
      readonly connected: boolean;
      readonly connectVia?: 'sign-in' | 'settings';
      readonly unavailableReason?: string;
      readonly unavailableAction?: ModelPickerUnavailableAction;
    }[];
    readonly onRecheckHarnesses?: () => void;
    readonly onConnectHarness?: (
      harnessId:
        | 'claude'
        | 'codex'
        | 'cursor'
        | 'opencode'
        | 'copilot'
        | 'antigravity'
        | 'ollama',
    ) => void;
    readonly gatewayLayout?: 'harnesses';
    readonly supportedModelIds?: Readonly<Record<string, readonly string[]>>;
    readonly harnessStatus?: Readonly<
      Partial<
        Record<
          string,
          ReactNode | ((controls: ModelPickerMenuControls) => ReactNode)
        >
      >
    >;
    readonly chrome?: 'picker';
  };
}

export interface ModelPickerGatewayTab {
  readonly id: `gateway:${string}`;
  readonly label: string;
  readonly iconProvider?: string;
  readonly modelIds: readonly string[];
}

export function preferredGatewayTabId({
  gatewayTabs,
  currentModel,
  builtInRunnable,
}: {
  readonly gatewayTabs: readonly ModelPickerGatewayTab[];
  readonly currentModel: string | undefined;
  readonly builtInRunnable: boolean;
}): string | undefined {
  if (builtInRunnable) return undefined;
  return (
    gatewayTabs.find(
      (tab) =>
        currentModel !== undefined && tab.modelIds.includes(currentModel),
    )?.id ?? gatewayTabs[0]?.id
  );
}

type ModelHarnessTab =
  | 'favorites'
  | 'unstoppable'
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'antigravity'
  | 'ollama'
  | 'other';

function modelReasoningLabel(option: ModelCatalogOption): string {
  const levels = option.supportedThinkingLevels ?? option.thinkingLevels;
  if (!levels || levels.length === 0) return 'No reasoning';
  return levels.some((level) => level !== 'off')
    ? 'Allows reasoning'
    : 'No reasoning';
}

function runnableHarnessLabel(harness: string): string | undefined {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'cursor':
    case 'opencode':
    case 'antigravity':
    case 'copilot':
    case 'ollama':
      return getModelCatalogProviderLabel(harness);
    default:
      return undefined;
  }
}

function ModelRowDetail({
  option,
  usesAiCredits = false,
  hideBilling = false,
  harness,
  showsHarness = false,
  lockHint,
}: {
  readonly lockHint?: string;
  readonly option: ModelCatalogOption;
  readonly usesAiCredits?: boolean;
  readonly hideBilling?: boolean;
  readonly harness?: string;
  readonly showsHarness?: boolean;
}): JSX.Element {
  const vendor = option.vendor?.trim();
  const familyLabel = option.familyLabel?.trim();
  const gatewayRow =
    isOrgGatewayVendor(vendor) || option.funding === 'org-gateway';
  const provider =
    gatewayRow && familyLabel
      ? familyLabel
      : vendor
        ? getModelVendorLabel(vendor)
        : familyLabel
          ? familyLabel
          : getModelCatalogProviderLabel(option.provider);
  const context = formatModelContextWindow(option.contextWindow);
  const glyphProvider = vendor && vendor.length > 0 ? vendor : option.provider;
  const rows: { label: string; value: string; glyph?: string }[] = [
    { label: 'Provider', value: provider, glyph: glyphProvider },
  ];
  const harnessLabel =
    (option.source === 'ai-gateway' || showsHarness) &&
    harness &&
    harness !== option.source
      ? runnableHarnessLabel(harness)
      : undefined;
  if (harness && harnessLabel) {
    rows.push({ label: 'Harness', value: harnessLabel, glyph: harness });
  }
  if (!hideBilling && option.funding)
    rows.push({
      label: 'Billing',
      value:
        option.funding === 'org-gateway'
          ? 'AI gateway'
          : option.funding === 'provider-key'
            ? 'Your API key'
            : 'AI Credits',
    });
  else if (!hideBilling && usesAiCredits)
    rows.push({ label: 'Billing', value: 'AI Credits' });
  rows.push({
    label: 'Reasoning',
    value: modelReasoningLabel(option),
  });
  if (context) {
    rows.push({ label: 'Context', value: context });
  }
  return (
    <div className="flex min-w-40 flex-col gap-1.5">
      <div>
        <p className="text-xs font-medium">{option.label}</p>
        {lockHint ? (
          <p className="mt-0.5 w-0 min-w-full text-2xs leading-snug">
            {lockHint}
          </p>
        ) : null}
      </div>
      <div role="separator" className="h-px bg-current/10" />
      <FactList
        layout="spread"
        size="2xs"
        rowGap="0.5"
        labelTone="inherit"
        valueTone="inherit"
      >
        {rows.map((row) => (
          <Fact key={row.label} label={row.label} fit="row">
            {row.glyph ? (
              <span
                aria-hidden="true"
                className="inline-flex h-3 w-3 shrink-0 items-center justify-center"
              >
                <ModelProviderIcon provider={row.glyph} size="xs" />
              </span>
            ) : null}
            {row.value}
          </Fact>
        ))}
      </FactList>
      {!usesAiCredits &&
      option.extraChargeOnly &&
      (option.source === 'claude' ||
        (!option.source && option.provider === 'claude')) ? (
        <>
          <div role="separator" className="h-px bg-current/10" />
          <p className="w-0 min-w-full text-2xs leading-snug opacity-70">
            Depending on your Claude plan, this model may require extra usage
            credits.
          </p>
        </>
      ) : null}
    </div>
  );
}

function modelHarnessTab(
  option: ModelCatalogOption,
): Exclude<ModelHarnessTab, 'favorites'> {
  if (option.source === 'ai-gateway') return 'unstoppable';
  if (option.source) return option.source;
  return option.provider === 'unknown' ? 'other' : option.provider;
}

function fuzzyModelScore(option: ModelCatalogOption, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return 0;
  const haystack =
    `${option.label} ${option.id} ${option.vendor ?? ''}`.toLowerCase();
  const contiguous = haystack.indexOf(query);
  if (contiguous >= 0) return contiguous;
  let cursor = 0;
  let gapScore = 0;
  for (const character of query) {
    const match = haystack.indexOf(character, cursor);
    if (match < 0) return Number.POSITIVE_INFINITY;
    gapScore += match - cursor;
    cursor = match + 1;
  }
  return 100 + gapScore;
}

interface CatalogSection {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly options: readonly ModelCatalogOption[];
  readonly sortOrder: number;
}

function harnessIconId(value: string | undefined): string | undefined {
  return value === 'claude' ||
    value === 'codex' ||
    value === 'cursor' ||
    value === 'antigravity' ||
    value === 'copilot' ||
    value === 'opencode'
    ? value
    : undefined;
}

function sharedSectionHarness(section: CatalogSection): string | undefined {
  const harnesses = new Set(
    section.options.map((option) => option.source ?? option.provider),
  );
  return harnesses.size === 1 ? Array.from(harnesses)[0] : undefined;
}

const UNCLAIMED_VENDOR_KEY = 'vendor:unclaimed';

function normalizedVendor(option: ModelCatalogOption): string | undefined {
  const vendor = option.vendor?.trim().toLowerCase();
  return vendor ? vendor : undefined;
}

export function selectedModelIconColor(option: ModelCatalogOption): string {
  const vendor = normalizedVendor(option) ?? option.provider;
  switch (vendor) {
    case 'anthropic':
    case 'claude':
      return '#D97757';
    case 'deepseek':
      return '#5786FE';
    case 'moonshot':
    case 'kimi':
      return '#007CFF';
    case 'minimax':
      return '#FF6452';
    default:
      return 'var(--fg-primary)';
  }
}

function normalizedFamily(option: ModelCatalogOption): string | undefined {
  const family = option.family?.trim().toLowerCase();
  return family ? family : undefined;
}

function sectionProvider(
  option: ModelCatalogOption,
): ModelCatalogProvider | undefined {
  const vendor = normalizedVendor(option);
  if (vendor === 'cursor') return 'cursor';
  if (vendor) return undefined;
  if (option.id === 'cursor-default') return 'cursor';
  if (
    option.provider === 'cursor' ||
    option.provider === 'copilot' ||
    option.provider === 'opencode' ||
    option.provider === 'ollama'
  )
    return option.provider;
  return undefined;
}

function sectionKeyFor(option: ModelCatalogOption): string {
  const provider = sectionProvider(option);
  if (provider) return `provider:${provider}`;
  const vendor = normalizedVendor(option);
  if (vendor && option.aiGatewayId && option.defaultAiGateway === false)
    return `${vendor}:gateway=${option.aiGatewayId}`;
  if (vendor) return vendor;
  return UNCLAIMED_VENDOR_KEY;
}

function isOwnFunded(funding: ModelCatalogOption['funding']): boolean {
  return funding === 'org-gateway' || funding === 'provider-key';
}

function sectionIconProvider(option: ModelCatalogOption): string {
  if (option.funding === 'org-gateway' && option.gatewayPresetId) {
    return option.gatewayPresetId;
  }
  if (option.funding === 'provider-key') return option.provider;
  const provider = sectionProvider(option);
  if (provider) return provider;
  const vendor = normalizedVendor(option);
  if (vendor) return vendor;
  return 'other';
}

function fitContainerSpareWidth(container: HTMLElement): number {
  const items = Array.from(container.children);
  const gap = Number.parseFloat(getComputedStyle(container).columnGap) || 0;
  const used =
    items.reduce(
      (total, item) => total + item.getBoundingClientRect().width,
      0,
    ) +
    gap * Math.max(0, items.length - 1);
  return Math.max(0, container.clientWidth - used);
}

function sectionHeadingLabel(option: ModelCatalogOption): string {
  const provider = sectionProvider(option);
  if (provider) return getModelCatalogProviderLabel(provider);
  const vendor = normalizedVendor(option);
  if (vendor) return getModelVendorLabel(vendor);
  return 'Other models';
}

function coerceProvider(
  provider: string | undefined,
): ModelCatalogProvider | undefined {
  if (
    provider === 'claude' ||
    provider === 'codex' ||
    provider === 'ollama' ||
    provider === 'cursor' ||
    provider === 'antigravity' ||
    provider === 'copilot' ||
    provider === 'opencode'
  ) {
    return provider;
  }
  return undefined;
}

export function ModelPickerMenu({
  hideBilling = false,
  triggerControlProps,
  catalog,
  currentModel,
  currentModelLabel,
  providerType,
  triggerProvider,
  providerAvailability,
  onSelect,
  getOptionState,
  getOptionPresentation,
  vendorLabels,
  triggerTooltip: triggerTooltipProp = 'Model for this chat',
  currentModelUnavailableReason,
  variant = 'capsule',
  hideLabel = false,
  disabled = false,
  openSignal,
  externalTriggerRef,
  onRestoreFocus,
  onOpenChange,
  allowWorkspaceDefault = false,
  workspaceDefaultLabel = 'Project default',
  onSelectWorkspaceDefault,
  placeholderLabel,
  agentsPosition = 'first',
  footer,
  footerGap,
  menuId,
  testIdPrefix = 'model',
  uniformTestIds = false,
  menuMaxHeightPx,
  menuMinHeightPx,
  autoModeOption: autoModeOptionProp,
  autoOption,
  legacyLabelIndent = false,
  highlightSelection = false,
  triggerLabelClassName,
  allowTriggerShrink = false,
  compactTrigger = false,
  harnessTabs,
  foldTriggerIconWhenTight = false,
  foldTriggerIconOnTruncate = false,
  hideTriggerChevron = false,
  menuAlignOffset,
  menuAlignRef,
  menuAlignEdge = 'right',
}: ModelPickerMenuProps): JSX.Element {
  const generatedMenuId = useId();
  const resolvedMenuId = menuId ?? generatedMenuId;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);
  const [hoveredOptionId, setHoveredOptionId] = useState<string | null>(null);
  const [focusedOptionId, setFocusedOptionId] = useState<string | null>(null);
  const [selectedHarnessTab, setActiveHarnessTab] = useState(
    harnessTabs?.initialTab ?? (harnessTabs?.allModelsTab ? 'all' : 'claude'),
  );
  const initialHarnessTab = harnessTabs?.initialTab;
  const initialHarnessTabRef = useRef(initialHarnessTab);
  initialHarnessTabRef.current = initialHarnessTab;
  const preferredHarnessTabRef = useRef(harnessTabs?.preferredTab);
  preferredHarnessTabRef.current = harnessTabs?.preferredTab;
  const harnessTabStorageKey = harnessTabs
    ? `${harnessTabs.favoritesStorageKey ?? 'canopy:model-picker-favorites'}:last-tab`
    : undefined;
  const selectionTabStorageKey = harnessTabs
    ? `${harnessTabs.favoritesStorageKey ?? 'canopy:model-picker-favorites'}:selection-tab`
    : undefined;
  const rememberSelectionTab = (modelId: string, tab: string): void => {
    if (!selectionTabStorageKey) return;
    try {
      window.localStorage.setItem(
        selectionTabStorageKey,
        JSON.stringify({ modelId, tab }),
      );
    } catch {}
  };
  useLayoutEffect(() => {
    if (!open) return;
    const openingTab = initialHarnessTabRef.current;
    if (openingTab) {
      setActiveHarnessTab(openingTab);
      return;
    }
    const preferredHarnessTab = preferredHarnessTabRef.current;
    if (preferredHarnessTab) {
      setActiveHarnessTab(preferredHarnessTab);
      return;
    }
    if (!harnessTabStorageKey) return;
    try {
      const selection: unknown = JSON.parse(
        (selectionTabStorageKey &&
          window.localStorage.getItem(selectionTabStorageKey)) ||
          'null',
      );
      if (
        typeof selection === 'object' &&
        selection !== null &&
        'modelId' in selection &&
        'tab' in selection &&
        selection.modelId === currentModel &&
        typeof selection.tab === 'string'
      ) {
        setActiveHarnessTab(selection.tab);
        return;
      }
      const savedTab = window.localStorage.getItem(harnessTabStorageKey);
      if (savedTab) setActiveHarnessTab(savedTab);
    } catch {}
  }, [open, harnessTabStorageKey, selectionTabStorageKey, currentModel]);
  const autoSelected = autoOption?.selected === true;
  const autoRowVisible =
    autoOption !== undefined &&
    (autoOption.unavailableReason === undefined ||
      autoSelected ||
      autoOption.hideWhenUnavailable !== true);
  const autoUnavailable =
    autoOption?.unavailableReason !== undefined && !autoSelected;
  const autoActionable =
    autoUnavailable && autoOption?.unavailableAction !== undefined;
  const hasHarnessTabs = harnessTabs !== undefined;
  const autoModeOption = useMemo<ModelCatalogOption | undefined>(
    () =>
      autoModeOptionProp ??
      (autoOption && autoRowVisible && hasHarnessTabs
        ? {
            id: AUTO_ROW_ID,
            label: MODEL_PICKER_AUTO_LABEL,
            provider: 'claude',
            kind: 'model',
            available: true,
          }
        : undefined),
    [autoModeOptionProp, autoOption, autoRowVisible, hasHarnessTabs],
  );
  const [allHarnessChoices, setAllHarnessChoices] = useState<
    Record<string, string>
  >({});
  const [modelSearch, setModelSearch] = useState('');
  const [billingMenuKey, setBillingMenuKey] = useState<string | null>(null);
  const [suppressRowHover, setSuppressRowHover] = useState(false);
  const pointerScrollTopRef = useRef<number | null>(null);
  const [favoriteModelIds, setFavoriteModelIds] = useState<readonly string[]>(
    [],
  );
  const detailOptionId = hoveredOptionId ?? focusedOptionId;
  const detailInput = hoveredOptionId === null ? 'keyboard' : 'hover';

  const [triggerLabelClipped, setTriggerLabelClipped] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pickerChromeAnchorRef = useRef<HTMLSpanElement>(null);
  const triggerLabelRef = useRef<HTMLSpanElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const clearModelSearch = (): void => {
    setModelSearch('');
    searchRef.current?.focus();
  };
  const [triggerLabelElement, setTriggerLabelElement] =
    useState<HTMLSpanElement | null>(null);
  const attachTriggerLabel = useCallback(
    (node: HTMLSpanElement | null): void => {
      triggerLabelRef.current = node;
      setTriggerLabelElement(node);
    },
    [],
  );
  const foldIconWhenTight =
    foldTriggerIconWhenTight && variant === 'capsule' && !hideLabel;
  const chevronless = hideTriggerChevron && variant === 'capsule';
  const [triggerIconFolded, setTriggerIconFolded] = useState(false);
  const restoreScheduledRef = useRef(false);
  const lastOpenSignalRef = useRef(openSignal);

  useEffect((): void => {
    if (openSignal === undefined || openSignal === lastOpenSignalRef.current) {
      return;
    }
    lastOpenSignalRef.current = openSignal;
    if (!disabled) setOpen(true);
  }, [disabled, openSignal]);

  useEffect((): void => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect((): void => {
    if (open) return;
    setHoveredOptionId(null);
    setFocusedOptionId(null);
    setModelSearch('');
  }, [open]);

  const favoritesStorageKey = harnessTabs?.favoritesStorageKey;
  const defaultFavorites = harnessTabs?.defaultFavorites;
  useEffect((): void => {
    if (!hasHarnessTabs) return;
    const storageKey = favoritesStorageKey ?? 'canopy:model-picker-favorites';
    try {
      const stored = getWindow(triggerRef.current).localStorage.getItem(
        storageKey,
      );
      if (stored === null) {
        if (defaultFavorites) setFavoriteModelIds(defaultFavorites);
        return;
      }
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.length > 0) {
        setFavoriteModelIds(
          parsed
            .filter((value): value is string => typeof value === 'string')
            .map((value) => {
              if (value.includes('::')) return value;
              const model = catalog.find((option) => option.id === value);
              return `${model?.harness ?? (model?.provider === 'codex' ? 'codex' : 'claude')}::${value}`;
            }),
        );
      }
    } catch {}
  }, [catalog, defaultFavorites, favoritesStorageKey, hasHarnessTabs]);

  const keyboardIntentRef = useRef(false);

  const setOptionDetail = useCallback(
    (optionId: string, source: 'hover' | 'focus', next: boolean): void => {
      const apply = (previous: string | null): string | null => {
        if (next) return optionId;
        return previous === optionId ? null : previous;
      };
      if (source === 'hover') {
        setHoveredOptionId(apply);
        return;
      }
      if (next && !keyboardIntentRef.current) return;
      setFocusedOptionId(apply);
      if (next) setHoveredOptionId(null);
    },
    [],
  );

  const closeMenu = useCallback((): void => {
    setOpen(false);
    if (restoreScheduledRef.current) return;
    restoreScheduledRef.current = true;
    queueMicrotask((): void => {
      restoreScheduledRef.current = false;
      if (onRestoreFocus) {
        onRestoreFocus();
        return;
      }
      const trigger = externalTriggerRef?.current ?? triggerRef.current;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }, [externalTriggerRef, onRestoreFocus]);

  const dismissMenu = useCallback((): void => {
    setOpen(false);
  }, []);

  const catalogFamilyLabels = useMemo<ReadonlyMap<string, string>>(() => {
    const labels = new Map<string, string>();
    for (const option of catalog) {
      const vendor = normalizedVendor(option);
      const family = normalizedFamily(option);
      const label = option.familyLabel?.trim();
      if (!vendor || family !== vendor || !label || labels.has(family)) {
        continue;
      }
      labels.set(family, label);
    }
    return labels;
  }, [catalog]);

  const sections = useMemo<readonly CatalogSection[]>(() => {
    const vendorSections = new Map<string, CatalogSection>();
    for (const option of catalog) {
      if (option.kind !== 'model') continue;
      const key = sectionKeyFor(option);
      const existing = vendorSections.get(key);
      const sortOrder = option.sortOrder ?? Number.MAX_SAFE_INTEGER;
      if (existing) {
        vendorSections.set(key, {
          ...existing,
          options: [...existing.options, option],
          sortOrder: Math.min(existing.sortOrder, sortOrder),
        });
      } else {
        vendorSections.set(key, {
          key,
          label:
            (vendorLabels &&
            Object.prototype.hasOwnProperty.call(vendorLabels, key)
              ? vendorLabels[key]
              : undefined) ??
            (key.includes(':gateway=')
              ? option.familyLabel?.trim() || undefined
              : undefined) ??
            catalogFamilyLabels.get(key) ??
            sectionHeadingLabel(option),
          icon: (
            <ModelProviderIcon
              provider={sectionIconProvider(option)}
              size="xs"
            />
          ),
          options: [option],
          sortOrder,
        });
      }
    }
    const lockRank = (option: ModelCatalogOption): number => {
      const lock = getOptionState
        ? activeLock(getOptionState(option))
        : undefined;
      return lock && lock.keepsOrder !== true ? 1 : 0;
    };
    const models = [...vendorSections.values()]
      .map((section) => ({
        ...section,
        options: [...section.options].sort(
          (first, second) =>
            lockRank(first) - lockRank(second) ||
            (first.sortOrder ?? Number.MAX_SAFE_INTEGER) -
              (second.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
            first.label.localeCompare(second.label),
        ),
      }))
      .sort(
        (first, second) =>
          first.sortOrder - second.sortOrder ||
          first.label.localeCompare(second.label),
      );
    const agents: CatalogSection = {
      key: 'agents',
      label: MODEL_PRESET_LABEL_PLURAL,
      icon: <PeopleIdCardIcon size="sm" />,
      options: catalog.filter((option) => option.kind === 'agent'),
      sortOrder: -1,
    };
    if (agents.options.length === 0) return models;
    return agentsPosition === 'first'
      ? [agents, ...models]
      : [...models, agents];
  }, [
    agentsPosition,
    catalog,
    catalogFamilyLabels,
    getOptionState,
    vendorLabels,
  ]);

  const rows = useMemo<readonly ModelCatalogOption[]>(
    () => sections.flatMap((section) => section.options),
    [sections],
  );
  const extraHarnessTabs = useMemo(
    () =>
      (
        [
          'cursor',
          'copilot',
          'antigravity',
          'opencode',
          'ollama',
          'other',
        ] as const
      ).filter(
        (harness) =>
          rows.some((option) => modelHarnessTab(option) === harness) ||
          Boolean(harnessTabs?.supportedModelIds?.[harness]?.length),
      ),
    [harnessTabs?.supportedModelIds, rows],
  );
  const gatewayTabs = useMemo(
    () => (harnessTabs?.allModelsTab ? (harnessTabs.gatewayTabs ?? []) : []),
    [harnessTabs?.allModelsTab, harnessTabs?.gatewayTabs],
  );
  const railTabIds = new Set<string>([
    'favorites',
    ...(harnessTabs?.allModelsTab ? ['all'] : []),
    'claude',
    'codex',
    ...extraHarnessTabs,
    ...(harnessTabs?.runnableHarnesses ?? []).map((harness) => harness.id),
    ...gatewayTabs.map((tab) => tab.id),
  ]);
  const activeHarnessTab = railTabIds.has(selectedHarnessTab)
    ? selectedHarnessTab
    : 'favorites';
  const activeGatewayTab = gatewayTabs.find(
    (tab) => tab.id === activeHarnessTab,
  );
  const allLayoutActive =
    activeHarnessTab === 'all' || activeGatewayTab !== undefined;
  const allLayoutSections = useMemo(
    () =>
      activeGatewayTab
        ? sections
            .map((section) => ({
              ...section,
              options: section.options.filter((option) =>
                activeGatewayTab.modelIds.includes(option.id),
              ),
            }))
            .filter((section) => section.options.length > 0)
        : sections,
    [activeGatewayTab, sections],
  );
  useEffect(() => {
    setBillingMenuKey(null);
  }, [activeHarnessTab, modelSearch, open]);
  const activeRunnableHarness = harnessTabs?.runnableHarnesses?.find(
    (harness) => harness.id === activeHarnessTab,
  );
  const showConnectPrompt = activeRunnableHarness?.connected === false;
  const connectableHarnesses = harnessTabs?.onConnectHarness
    ? (harnessTabs.runnableHarnesses ?? []).filter(
        (harness) => !harness.connected && !harness.unavailableReason,
      )
    : [];
  const connectQuery = modelSearch.trim().toLowerCase();
  const searchConnectableHarnesses = connectQuery
    ? connectableHarnesses.filter(
        (harness) =>
          harness.id.includes(connectQuery) ||
          getModelCatalogProviderLabel(harness.id)
            .toLowerCase()
            .includes(connectQuery),
      )
    : [];
  const harnessLeadsWithAuto =
    !modelSearch &&
    autoModeOption !== undefined &&
    (activeHarnessTab === 'all' ||
      (harnessTabs?.leadingFavorites === true &&
        activeHarnessTab === 'favorites') ||
      (harnessTabs?.allModelsTab !== true && activeHarnessTab !== 'favorites'));
  const connectHarnessLabel = activeRunnableHarness
    ? getModelCatalogProviderLabel(activeRunnableHarness.id)
    : '';
  const optionBelongsToHarness = useCallback(
    (option: ModelCatalogOption, harness: string): boolean =>
      (option.source ?? option.provider) === harness ||
      modelHarnessTab(option) === harness ||
      harnessTabs?.supportedModelIds?.[
        harness === 'unknown' ? 'other' : harness
      ]?.includes(option.id) === true,
    [harnessTabs?.supportedModelIds],
  );
  const harnessPanelIds: readonly string[] = harnessTabs?.runnableHarnesses
    ? [
        ...harnessTabs.runnableHarnesses.map((harness) => harness.id),
        ...extraHarnessTabs.filter(
          (id) =>
            !harnessTabs.runnableHarnesses?.some(
              (harness) => harness.id === id,
            ),
        ),
      ]
    : ['claude', 'codex', ...extraHarnessTabs];
  const sectionsForHarness = (harness: string): CatalogSection[] => {
    const filtered = sections
      .map((section) => ({
        ...section,
        options: section.options.filter((option) =>
          optionBelongsToHarness(option, harness),
        ),
      }))
      .filter((section) => section.options.length > 0);
    if (harnessTabs?.leadingFavorites) {
      const ownsNative = (section: CatalogSection): boolean =>
        section.options.some(
          (option) => (option.source ?? option.provider) === harness,
        );
      return [
        ...filtered.filter(ownsNative),
        ...filtered.filter((section) => !ownsNative(section)),
      ].map((section) =>
        section.key === 'openai' ? { ...section, label: 'OpenAI' } : section,
      );
    }
    const native = filtered
      .map((section) => ({
        ...section,
        options: section.options.filter(
          (option) => (option.source ?? option.provider) === harness,
        ),
      }))
      .filter((section) => section.options.length > 0);
    const other = filtered
      .flatMap((section) => section.options)
      .filter((option) => (option.source ?? option.provider) !== harness);
    return other.length
      ? [
          ...native,
          {
            key: 'supported-models',
            label: 'Other supported models',
            icon: null,
            options: other,
            sortOrder: 999,
          },
        ]
      : native;
  };
  const selectableRows = useMemo(
    () => (autoModeOption ? [autoModeOption, ...rows] : rows),
    [autoModeOption, rows],
  );
  const favoriteModelAliases = harnessTabs?.favoriteModelAliases;
  const resolveFavoriteKey = useCallback(
    (key: string): string => {
      const split = key.indexOf('::');
      if (split < 0) return key;
      const harness = key.slice(0, split);
      const modelId = key.slice(split + 2);
      const canonical = favoriteModelAliases?.get(modelId);
      if (canonical && selectableRows.some((row) => row.id === canonical)) {
        return `${harness}::${canonical}`;
      }
      if (selectableRows.some((row) => row.id === modelId)) return key;
      const routes = selectableRows.filter(
        (row) =>
          favoriteModelAliases?.get(row.id) === modelId &&
          (row.source ?? row.provider) === harness,
      );
      return routes.length === 1 ? `${harness}::${routes[0].id}` : key;
    },
    [favoriteModelAliases, selectableRows],
  );
  const resolvedFavoriteModelIds = useMemo(
    () => [...new Set(favoriteModelIds.map(resolveFavoriteKey))],
    [favoriteModelIds, resolveFavoriteKey],
  );
  const { favoriteModels, favoriteKeyByRow } = useMemo(() => {
    const keys = new WeakMap<ModelCatalogOption, string>();
    const models = resolvedFavoriteModelIds.flatMap<ModelCatalogOption>(
      (key) => {
        const split = key.indexOf('::');
        const harness = split >= 0 ? key.slice(0, split) : undefined;
        const modelId = harness ? key.slice(split + 2) : key;
        const option = selectableRows.find(
          (candidate) => candidate.id === modelId,
        );
        if (!option) return [];
        const row: ModelCatalogOption =
          harness === 'claude' ||
          harness === 'codex' ||
          harness === 'cursor' ||
          harness === 'antigravity' ||
          harness === 'copilot' ||
          harness === 'opencode'
            ? { ...option, harness }
            : { ...option };
        keys.set(row, key);
        return [row];
      },
    );
    return { favoriteModels: models, favoriteKeyByRow: keys };
  }, [resolvedFavoriteModelIds, selectableRows]);
  const searchedModels = useMemo(
    () =>
      selectableRows
        .filter((option) => option.id !== autoModeOption?.id)
        .map((option) => ({
          option,
          score: fuzzyModelScore(option, modelSearch),
        }))
        .filter(({ score }) => Number.isFinite(score))
        .sort(
          (left, right) =>
            left.score - right.score ||
            left.option.label.localeCompare(right.option.label),
        )
        .map(({ option }) => option),
    [modelSearch, selectableRows, autoModeOption?.id],
  );
  const searchHarnessGroups = [
    ...(
      harnessTabs?.runnableHarnesses ?? [
        { id: 'claude', connected: true },
        { id: 'codex', connected: true },
      ]
    ).filter((harness) => harness.connected),
    ...extraHarnessTabs
      .filter(
        (id) =>
          !harnessTabs?.runnableHarnesses?.some((harness) => harness.id === id),
      )
      .map((id) => ({
        id: id === 'other' ? ('unknown' as const) : id,
        connected: true,
      })),
  ]
    .map((harness) => ({
      ...harness,
      models: searchedModels
        .filter((option) => optionBelongsToHarness(option, harness.id))
        .sort((left, right) =>
          modelSearch
            ? 0
            : Number((right.source ?? right.provider) === harness.id) -
              Number((left.source ?? left.provider) === harness.id),
        ),
    }))
    .filter((harness) => harness.models.length > 0);
  const harnessListRef = useRef<HTMLDivElement | null>(null);
  const scrollToSelectionRef = useRef(false);
  useLayoutEffect(() => {
    if (open) scrollToSelectionRef.current = true;
  }, [open]);
  useLayoutEffect(() => {
    pointerScrollTopRef.current = null;
  }, [open, activeHarnessTab, modelSearch]);
  useEffect(() => {
    const list = harnessListRef.current;
    if (!open || !list || !scrollToSelectionRef.current) return undefined;
    const view = list.ownerDocument.defaultView ?? window;
    const frame = view.requestAnimationFrame(() => {
      scrollToSelectionRef.current = false;
      const row = Array.from(
        list.querySelectorAll<HTMLElement>(
          '[data-model-id][aria-checked="true"], [data-contains-selection="true"]',
        ),
      ).find((node) => node.closest('[hidden]') === null);
      if (!row) return;
      const listRect = list.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      if (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom)
        return;
      list.scrollTop +=
        rowRect.top - listRect.top - (list.clientHeight - rowRect.height) / 2;
    });
    return (): void => view.cancelAnimationFrame(frame);
  }, [open, activeHarnessTab]);
  const harnessStatusFor = (harness: string | undefined): ReactNode => {
    if (harness === undefined) return null;
    const status = harnessTabs?.harnessStatus?.[harness];
    return typeof status === 'function'
      ? status({ closeMenu, dismissMenu })
      : (status ?? null);
  };
  const sectionStatusFor = (section: CatalogSection): ReactNode => {
    const harness = sharedSectionHarness(section);
    return sections.find(
      (candidate) => sharedSectionHarness(candidate) === harness,
    ) === section
      ? harnessStatusFor(harness)
      : null;
  };
  const selectedOption = useMemo(
    () =>
      selectableRows.find((option) => option.id === currentModel) ??
      (!allowWorkspaceDefault && currentModel === undefined
        ? selectableRows.find((option) => option.isDefault === true)
        : undefined),
    [allowWorkspaceDefault, currentModel, selectableRows],
  );
  const legacyHoldsSelection = (
    options: readonly ModelCatalogOption[],
  ): boolean =>
    !autoSelected &&
    options.some(
      (option) =>
        option.showMoreOnly === true && option.id === selectedOption?.id,
    );
  const hintProvider = coerceProvider(providerType);
  const explicitTriggerProvider = coerceProvider(triggerProvider);
  const resolvedTriggerProvider =
    explicitTriggerProvider ?? selectedOption?.provider ?? hintProvider;
  const selectedGateway =
    selectedOption?.funding === 'org-gateway'
      ? { presetId: selectedOption.gatewayPresetId }
      : undefined;
  const triggerLabel = autoSelected
    ? MODEL_PICKER_AUTO_LABEL
    : (selectedOption?.label ??
      currentModelLabel ??
      placeholderLabel ??
      (allowWorkspaceDefault
        ? workspaceDefaultLabel
        : hintProvider
          ? getModelCatalogProviderLabel(hintProvider)
          : 'Model'));

  const resolveOptionState = useCallback(
    (
      option: ModelCatalogOption,
      selection?: ModelPickerSelectionContext,
      credits = false,
    ): ModelPickerOptionState => {
      if (option.id === AUTO_ROW_ID) {
        return autoUnavailable && !autoActionable
          ? { disabled: true, unavailableReason: autoOption?.unavailableReason }
          : { disabled: false };
      }
      const harness = selection?.harness;
      if (
        (harness === 'cursor' ||
          harness === 'antigravity' ||
          harness === 'copilot' ||
          harness === 'opencode') &&
        !optionBelongsToHarness(option, harness)
      ) {
        return {
          disabled: true,
          unavailableReason: `This model is unavailable through ${getModelCatalogProviderLabel(harness)}. Choose another account or model.`,
        };
      }
      const routeState = credits
        ? (harnessTabs?.credits?.getOptionState ?? getOptionState)
        : getOptionState;
      if (routeState) return routeState(option, selection);
      const providerDisabled =
        providerAvailability?.[option.provider] === false;
      const agentDisabled = option.kind === 'agent' && !option.available;
      if (agentDisabled) {
        return {
          disabled: true,
          unavailableReason: UNAVAILABLE_MODEL_PRESET_REASON,
        };
      }
      if (providerDisabled) {
        return {
          disabled: true,
          unavailableReason: `${getModelCatalogProviderLabel(option.provider)} is not signed in on the desktop app.`,
        };
      }
      return { disabled: false };
    },
    [
      autoActionable,
      autoOption,
      autoUnavailable,
      getOptionState,
      harnessTabs?.credits,
      optionBelongsToHarness,
      providerAvailability,
    ],
  );

  const selectOption = useCallback(
    (
      option: ModelCatalogOption,
      credits = false,
      selection?: ModelPickerSelectionContext,
    ): ModelPickerSelectionDisposition | void => {
      if (autoOption && option.id === AUTO_ROW_ID) {
        if (autoActionable) {
          autoOption.unavailableAction?.();
          closeMenu();
          return;
        }
        if (autoUnavailable) return;
        autoOption.onSelect();
        closeMenu();
        return;
      }
      const route = credits ? harnessTabs?.credits : undefined;
      const optionState = resolveOptionState(option, selection, credits);
      if (optionState.disabled) return;
      const lock = activeLock(optionState);
      if (lock) {
        lock.onActivate();
        dismissMenu();
        return 'dismiss';
      }
      const select = route?.onSelect ?? onSelect;
      const disposition = selection
        ? select(option.id, selection)
        : select(option.id);
      if (disposition === 'dismiss') {
        dismissMenu();
        return disposition;
      }
      closeMenu();
      return disposition;
    },
    [
      autoActionable,
      autoOption,
      autoUnavailable,
      closeMenu,
      dismissMenu,
      onSelect,
      resolveOptionState,
      harnessTabs,
    ],
  );

  const updateFavorites = useCallback(
    (update: (previous: readonly string[]) => readonly string[]): void => {
      setFavoriteModelIds((previous) => {
        const next = update([...new Set(previous.map(resolveFavoriteKey))]);
        if (harnessTabs) {
          const storageKey =
            harnessTabs.favoritesStorageKey ?? 'canopy:model-picker-favorites';
          try {
            getWindow(triggerRef.current).localStorage.setItem(
              storageKey,
              JSON.stringify(next),
            );
          } catch {}
        }
        return next;
      });
    },
    [harnessTabs, resolveFavoriteKey],
  );
  const toggleFavorite = useCallback(
    (modelId: string): void =>
      updateFavorites((previous) =>
        previous.includes(modelId)
          ? previous.filter((candidate) => candidate !== modelId)
          : [...previous, modelId],
      ),
    [updateFavorites],
  );
  const moveFavorite = useCallback(
    (from: string, to: string): void =>
      updateFavorites((previous) =>
        previous.includes(to)
          ? previous.filter((candidate) => candidate !== from)
          : previous.map((candidate) => (candidate === from ? to : candidate)),
      ),
    [updateFavorites],
  );

  useLayoutEffect((): (() => void) | void => {
    const label = triggerLabelElement;
    if (!label) {
      setTriggerLabelClipped(false);
      return;
    }
    const measure = (): void => {
      setTriggerLabelClipped(label.scrollWidth > label.clientWidth + 1);
      if (!foldIconWhenTight) return;
      const minimum = foldTriggerIconOnTruncate
        ? label.scrollWidth
        : Math.min(
            label.scrollWidth,
            measureTextWidth(label, `${triggerLabel.slice(0, 3)}\u2026`),
          );
      const width = label.clientWidth;
      const container = label.closest<HTMLElement>('[data-fit-container]');
      const spare = container ? fitContainerSpareWidth(container) : 0;
      setTriggerIconFolded((folded) =>
        folded
          ? Math.min(label.scrollWidth, width + spare - TRIGGER_ICON_SLOT_PX) <
            minimum
          : width + 0.5 < minimum,
      );
    };
    const view = getWindow(label);
    if (!('ResizeObserver' in view)) {
      measure();
      return;
    }
    const observer = new view.ResizeObserver(measure);
    observer.observe(label);
    const container = foldIconWhenTight
      ? label.closest<HTMLElement>('[data-fit-container]')
      : null;
    if (container) observer.observe(container);
    return (): void => observer.disconnect();
  }, [
    foldIconWhenTight,
    foldTriggerIconOnTruncate,
    hideLabel,
    triggerLabelElement,
    triggerLabel,
    triggerLabelClassName,
    variant,
  ]);

  const triggerLabelObscured = hideLabel || triggerLabelClipped;
  const currentModelUnavailable =
    !autoSelected && currentModelUnavailableReason !== undefined;
  const triggerTooltip = currentModelUnavailable
    ? currentModelUnavailableReason
    : triggerTooltipProp;
  const triggerTooltipLabel = triggerLabelObscured ? (
    triggerTooltip === null ? (
      triggerLabel
    ) : (
      <span className="flex flex-col gap-0.5 text-left">
        <span className="fg-primary">{triggerLabel}</span>
        <span className="sr-only">: </span>
        <span className="fg-secondary">{triggerTooltip}</span>
      </span>
    )
  ) : (
    triggerTooltip
  );

  const foldTriggerIcon = foldIconWhenTight;
  const triggerIconClassName =
    !foldTriggerIcon && variant === 'capsule'
      ? 'mr-0.5 shrink-0 fg-secondary'
      : 'shrink-0 fg-secondary';
  const triggerIcon = currentModelUnavailable ? (
    <WarningIcon
      size="sm"
      className={
        foldTriggerIcon
          ? 'shrink-0 fg-warning-strong'
          : variant === 'capsule'
            ? 'mr-0.5 shrink-0 fg-warning-strong'
            : 'shrink-0 fg-warning-strong'
      }
      data-testid={`${testIdPrefix}-picker-unavailable-icon`}
    />
  ) : autoSelected ? (
    <AutoModelIcon
      size="sm"
      className={triggerIconClassName}
      data-testid={`${testIdPrefix}-picker-provider-icon`}
      data-selection-mode="auto"
    />
  ) : selectedGateway?.presetId ? (
    <ModelProviderIcon
      provider={selectedGateway.presetId}
      central={variant === 'capsule'}
      size={variant === 'capsule' ? 'md' : 'sm'}
      className={triggerIconClassName}
      data-testid={`${testIdPrefix}-picker-provider-icon`}
      data-provider={selectedGateway.presetId}
    />
  ) : selectedGateway ? (
    <GatewayIcon
      size={variant === 'capsule' ? 'md' : 'sm'}
      exactSize
      className={triggerIconClassName}
      data-testid={`${testIdPrefix}-picker-provider-icon`}
      data-provider="gateway"
    />
  ) : resolvedTriggerProvider ? (
    <ModelProviderIcon
      provider={resolvedTriggerProvider}
      central={variant === 'capsule'}
      size={variant === 'capsule' ? 'md' : 'sm'}
      className={triggerIconClassName}
      data-testid={`${testIdPrefix}-picker-provider-icon`}
      data-provider={resolvedTriggerProvider}
    />
  ) : (
    <DotIcon
      size="sm"
      className={triggerIconClassName}
      data-testid={`${testIdPrefix}-picker-provider-icon`}
    />
  );

  const triggerControl = (
    <ModelPickerTriggerControl
      {...triggerControlProps}
      ref={triggerRef}
      type="button"
      data-testid={`${testIdPrefix}-picker`}
      data-icon-folded={foldTriggerIcon ? triggerIconFolded : undefined}
      unavailable={currentModelUnavailable}
      disabled={disabled}
      onClick={(): void => setOpen((previous) => !previous)}
      onKeyDown={(event): void => {
        if (
          harnessTabs?.chrome !== 'picker' ||
          open ||
          (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')
        ) {
          return;
        }
        event.preventDefault();
        setOpen(true);
      }}
      aria-label={`Select model, current model ${triggerLabel}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? resolvedMenuId : undefined}
      icon={triggerIcon}
      label={triggerLabel}
      labelRef={attachTriggerLabel}
      // eslint-disable-next-line shadcn/require-static-classes -- Preserve the caller-supplied label width when forwarding to the extracted trigger.
      labelClassName={triggerLabelClassName}
      variant={variant}
      compact={compactTrigger}
      hideLabel={hideLabel}
      hideChevron={chevronless}
      foldIcon={foldTriggerIcon}
      iconFolded={triggerIconFolded}
    />
  );

  const trigger = (
    <Tooltip
      label={triggerTooltipLabel}
      delay="long"
      disabled={triggerTooltipLabel === null}
      suppressed={open}
      allowShrink={allowTriggerShrink}
      className={allowTriggerShrink ? 'max-w-full' : undefined}
    >
      {triggerControl}
    </Tooltip>
  );

  const autoRow =
    autoOption && autoRowVisible ? (
      <div role="group" className="pb-0.5">
        <Tooltip
          className="w-full"
          allowShrink
          label={
            <span className="block w-64 whitespace-normal text-left">
              {autoOption.unavailableReason ?? MODEL_PICKER_AUTO_DETAIL}
            </span>
          }
        >
          <PickerOption
            role={autoActionable ? 'menuitem' : 'menuitemradio'}
            {...(autoActionable ? {} : { 'aria-checked': autoSelected })}
            selected={autoSelected}
            disabled={autoUnavailable && !autoActionable}
            data-testid={`${testIdPrefix}-option-auto`}
            onMouseDown={(event): void => event.preventDefault()}
            onClick={(): void => {
              if (autoActionable) {
                autoOption.unavailableAction?.();
                closeMenu();
                return;
              }
              if (autoUnavailable) return;
              autoOption.onSelect();
              closeMenu();
            }}
          >
            <PickerOptionLeading tone={autoSelected ? 'accent' : 'tertiary'}>
              <AutoModelIcon
                size="sm"
                data-testid={`${testIdPrefix}-option-auto-icon`}
              />
            </PickerOptionLeading>
            <PickerOptionContent>
              <PickerOptionLabel>{MODEL_PICKER_AUTO_LABEL}</PickerOptionLabel>
              <PickerOptionDescription>
                {autoOption.unavailableReason ?? MODEL_PICKER_AUTO_DESCRIPTION}
              </PickerOptionDescription>
            </PickerOptionContent>
            {autoActionable ? (
              <ArrowUpRightIcon
                size="sm"
                className="mt-0.5 shrink-0 fg-tertiary"
                data-testid={`${testIdPrefix}-option-auto-action-icon`}
              />
            ) : null}
          </PickerOption>
        </Tooltip>
      </div>
    ) : null;

  const workspaceDefaultOption =
    allowWorkspaceDefault && onSelectWorkspaceDefault ? (
      <div role="group" className="pb-0.5">
        <PickerOption
          role="menuitemradio"
          aria-checked={currentModel === undefined}
          selected={currentModel === undefined}
          onMouseDown={(event): void => event.preventDefault()}
          onClick={(): void => {
            onSelectWorkspaceDefault();
            closeMenu();
          }}
        >
          <PickerOptionLeading>
            {currentModel === undefined ? (
              <CheckMark className="fg-accent" />
            ) : null}
          </PickerOptionLeading>
          <PickerOptionContent>
            <PickerOptionLabel>{workspaceDefaultLabel}</PickerOptionLabel>
          </PickerOptionContent>
        </PickerOption>
      </div>
    ) : null;

  const renderConnectSection = (
    harnesses: typeof connectableHarnesses,
    divided: boolean,
  ): JSX.Element => (
    <div
      role="group"
      aria-label={CONNECT_SECTION_LABEL}
      data-picker-gap="3"
      data-testid={`${testIdPrefix}-connect-section`}
      className={
        divided
          ? `relative pt-4 before:pointer-events-none before:absolute before:inset-x-0 before:top-2 before:h-[var(--border-hairline)] before:bg-line-base ${modelSearch ? '-mx-1 px-1' : '-mr-1 pr-1'}`
          : PICKER_GROUP_SPACING_CLASS
      }
    >
      <ModelGroupHeader label={CONNECT_SECTION_LABEL} variant="picker" />
      {harnesses.map((harness) => {
        const label = getModelCatalogProviderLabel(harness.id);
        const signIn = harness.connectVia === 'sign-in';
        return (
          <PickerOption
            key={harness.id}
            role="menuitem"
            tone="secondary"
            aria-label={signIn ? `Log in to ${label}` : `Connect ${label}`}
            data-testid={`${testIdPrefix}-connect-row-${harness.id}`}
            data-connect-harness={harness.id}
            onMouseDown={(event): void => event.preventDefault()}
            onClick={(event): void => {
              event.preventDefault();
              dismissMenu();
              harnessTabs?.onConnectHarness?.(harness.id);
            }}
          >
            <PickerOptionLeading tone="secondary">
              <ModelProviderIcon provider={harness.id} central size="md" />
            </PickerOptionLeading>
            <PickerOptionContent>
              <PickerOptionLabel>{label}</PickerOptionLabel>
            </PickerOptionContent>
            <span className="shrink-0 text-xs fg-accent">
              {signIn ? 'Log in' : 'Connect'}
            </span>
          </PickerOption>
        );
      })}
    </div>
  );

  const renderGatewayCatalogStatus = (catalogStatus: {
    readonly status: 'loading' | 'failed';
    readonly onRetry?: () => void;
  }): JSX.Element => (
    <div
      role="group"
      aria-label="More models"
      className={PICKER_GROUP_SPACING_CLASS}
      data-testid={`${testIdPrefix}-gateway-catalog-${catalogStatus.status}`}
    >
      <ModelGroupHeader label="More models" variant="picker" />
      {catalogStatus.status === 'loading' ? (
        <Skeleton loading label="Loading more models">
          {GATEWAY_PLACEHOLDER_WIDTHS.map((width) => (
            <PickerSampleOption key={width} labelWidth={width} />
          ))}
        </Skeleton>
      ) : (
        <div className="flex h-8 items-center justify-between gap-2 pl-2">
          <span className="min-w-0 truncate text-s fg-tertiary">
            Couldn’t load
          </span>
          {catalogStatus.onRetry ? (
            <Button
              type="button"
              role="menuitem"
              size="sm"
              variant="ghost"
              data-testid={`${testIdPrefix}-gateway-catalog-retry`}
              onClick={(event): void => {
                event.preventDefault();
                catalogStatus.onRetry?.();
              }}
            >
              Try again
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );

  const renderSectionHeader = (
    section: CatalogSection,
    hidden = false,
    pickerChrome = false,
  ): JSX.Element => (
    <ModelGroupHeader
      label={section.label}
      variant={pickerChrome ? 'picker' : 'default'}
      icon={
        pickerChrome ? (
          harnessTabs?.leadingFavorites &&
          section.icon &&
          section.options[0] ? (
            <ModelProviderIcon
              provider={sectionIconProvider(section.options[0])}
              central
              size="xs"
              exactSize
            />
          ) : undefined
        ) : (
          section.icon
        )
      }
      containerTestId={uniformTestIds ? `${testIdPrefix}-provider` : undefined}
      iconTestId={
        uniformTestIds ? undefined : `${testIdPrefix}-group-icon-${section.key}`
      }
      labelTestId={
        uniformTestIds
          ? `${testIdPrefix}-provider-label`
          : `${testIdPrefix}-group-label-${section.key}`
      }
    />
  );

  const harnessIconFor = (option: ModelCatalogOption): ReactNode => {
    const central = harnessTabs?.chrome === 'picker';
    const harness = modelHarnessTab(option);
    if (harness === 'other')
      return <DotIcon size="sm" exactSize aria-hidden="true" />;
    return harness === 'unstoppable' ? (
      harnessTabs?.brandIcon
    ) : (
      <ModelProviderIcon
        provider={harness}
        central={central}
        size="sm"
        exactSize
        aria-hidden="true"
      />
    );
  };
  const moveListFocus = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (
      event.defaultPrevented ||
      (event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End')
    ) {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemradio"]',
      ),
    ).filter(
      (item) =>
        item.closest('[hidden], [aria-hidden="true"]') === null &&
        item.getAttribute('aria-disabled') !== 'true' &&
        !item.matches(':disabled'),
    );
    const index = items.findIndex(
      (item) => item === item.ownerDocument.activeElement,
    );
    if (index === -1) return;
    const target =
      event.key === 'Home'
        ? items[0]
        : event.key === 'End'
          ? items[items.length - 1]
          : event.key === 'ArrowDown'
            ? items[Math.min(index + 1, items.length - 1)]
            : index === 0
              ? searchRef.current
              : items[index - 1];
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.scrollIntoView?.({ block: 'nearest' });
  };

  const availableHarnessesFor = (
    option: ModelCatalogOption,
  ): readonly ModelCatalogProvider[] =>
    option.id !== autoModeOption?.id
      ? (
          harnessTabs?.runnableHarnesses ??
          (
            [
              'claude',
              'codex',
              'cursor',
              'copilot',
              'opencode',
              'ollama',
            ] as const
          )
            .filter((id) => harnessPanelIds.includes(id))
            .map((id) => ({ id, connected: true }))
        )
          .filter(
            (harness) =>
              harness.connected && optionBelongsToHarness(option, harness.id),
          )
          .map((harness) => harness.id)
      : [];

  const renderHarnessOption = (
    option: ModelCatalogOption,
    hidden = false,
    credits = false,
    inFlyout = false,
    resultHarness?: string,
  ): JSX.Element => {
    const inAll = harnessTabs?.allModelsTab && allLayoutActive && !modelSearch;
    const chosenHarness = inAll ? allHarnessChoices[option.id] : undefined;
    const availableHarnesses = availableHarnessesFor(option);
    resultHarness = chosenHarness ?? resultHarness;
    const inHarnessTab =
      harnessTabs?.leadingFavorites === true &&
      !modelSearch &&
      !hidden &&
      option.id !== autoModeOption?.id &&
      harnessPanelIds.includes(activeHarnessTab);
    const inFavorites =
      activeHarnessTab === 'favorites' && !modelSearch && !hidden;
    const viewHarness =
      resultHarness ??
      (activeHarnessTab === 'favorites' ? option.harness : activeHarnessTab);
    const ownHarness =
      inAll && (option.source === 'claude' || option.source === 'codex')
        ? option.source
        : undefined;
    const ownHarnessOnly = ownHarness !== undefined;
    const runsOnSeveralHarnesses =
      Boolean(option.harnessChoices?.length) ||
      option.source === 'ai-gateway' ||
      harnessPanelIds.some(
        (harness) =>
          harness !== modelHarnessTab(option) &&
          optionBelongsToHarness(option, harness),
      );
    const favoriteHarness =
      runsOnSeveralHarnesses && !ownHarnessOnly
        ? viewHarness === 'unknown'
          ? 'other'
          : viewHarness
        : modelHarnessTab(option);
    const favoriteKey =
      (activeHarnessTab === 'favorites'
        ? favoriteKeyByRow.get(option)
        : undefined) ?? `${favoriteHarness}::${option.id}`;
    const billingHarness =
      ownHarness ??
      resultHarness ??
      (inAll && option.harnessChoices?.length
        ? (option.harness ?? modelHarnessTab(option))
        : undefined) ??
      (activeHarnessTab === 'favorites' ? option.harness : activeHarnessTab) ??
      modelHarnessTab(option);
    const selectionHarness =
      inFavorites &&
      option.harness &&
      option.harness !== modelHarnessTab(option)
        ? option.harness
        : runsOnSeveralHarnesses &&
            (harnessTabs?.runnableHarnesses?.some(
              (harness) => harness.id === billingHarness,
            ) ??
              harnessPanelIds.includes(billingHarness))
          ? billingHarness
          : undefined;
    const billing = (
      option.id === AUTO_ROW_ID
        ? harnessTabs?.billing?.includeAuto === true
        : option.id !== autoModeOption?.id &&
          billingHarness !== 'opencode' &&
          harnessTabs?.billing?.modelIds.has(option.id) === true
    )
      ? harnessTabs?.billing
      : undefined;
    const selectedChoice = option.harnessChoices?.find(
      (choice) => choice.harness === billingHarness,
    );
    const displayOption = resolveModelCatalogHarnessChoice(
      option,
      billingHarness,
    );
    const preference = billing?.getPreference(option.id, billingHarness);
    const funding = selectedChoice?.funding ?? option.funding;
    credits = isOwnFunded(funding)
      ? false
      : credits ||
        preference?.payment === 'credits' ||
        selectedChoice?.funding === 'ai-credits';
    const stateSelection: ModelPickerSelectionContext | undefined =
      selectionHarness
        ? {
            harness: selectionHarness,
            ...(inHarnessTab || (modelSearch && resultHarness)
              ? { harnessExplicitlyChosen: true }
              : {}),
          }
        : undefined;
    const state = resolveOptionState(option, stateSelection, credits);
    const presentation =
      getOptionPresentation?.(option, stateSelection) ?? displayOption;
    const managedAccount =
      presentation.source === 'cursor' ||
      presentation.source === 'copilot' ||
      presentation.source === 'opencode';
    const vendor = normalizedVendor(option);
    const leadingIcon =
      harnessTabs?.chrome === 'picker' && vendor ? (
        <ModelProviderIcon
          provider={vendor}
          central
          size="md"
          aria-hidden="true"
        />
      ) : credits ? (
        harnessTabs?.brandIcon
      ) : (
        harnessIconFor(option)
      );
    return (
      <ModelPickerOption
        key={`${option.id}:${resultHarness ?? option.harness ?? modelHarnessTab(option)}`}
        option={
          presentation === option
            ? option
            : { ...presentation, id: option.id, label: option.label }
        }
        selected={
          option.id === AUTO_ROW_ID
            ? autoSelected
            : !autoSelected && option.id === selectedOption?.id
        }
        state={state}
        leadingFavorite={
          harnessTabs?.leadingFavorites && option.id !== autoModeOption?.id
        }
        hideBilling={hideBilling}
        usesAiCredits={
          !hideBilling &&
          !isOwnFunded(funding) &&
          !managedAccount &&
          (credits ||
            presentation.source === 'ai-gateway' ||
            harnessTabs?.creditsRoutedModelIds?.has(option.id) === true)
        }
        settingsHarnesses={
          ((inAll && option.source === 'ai-gateway') || inFavorites) &&
          availableHarnesses.length > 1
            ? availableHarnesses
            : undefined
        }
        showHarnessControl={
          inAll &&
          option.source === 'ai-gateway' &&
          availableHarnesses.length > 1
        }
        currentHarness={billingHarness}
        onSettingsHarness={(harness): void => {
          if (inFavorites) {
            moveFavorite(favoriteKey, `${harness}::${option.id}`);
            setBillingMenuKey(null);
            return;
          }
          setAllHarnessChoices((current) => ({
            ...current,
            [option.id]: harness,
          }));
          if (!inAll) {
            setActiveHarnessTab(harness);
            setModelSearch('');
          }
          rememberSelectionTab(option.id, inAll ? 'all' : harness);
          harnessTabs?.onModelHarnessChange?.(option.id, harness);
          setBillingMenuKey(null);
          selectOption(
            option,
            credits,
            option.source === 'ai-gateway' ? { harness } : undefined,
          );
        }}
        onSelect={(selected): ModelPickerSelectionDisposition | void => {
          if (inAll && resultHarness) {
            setAllHarnessChoices((current) => ({
              ...current,
              [option.id]: resultHarness,
            }));
          }
          if (resultHarness && !inAll) {
            setActiveHarnessTab(resultHarness);
            setModelSearch('');
          }
          rememberSelectionTab(
            option.id,
            resultHarness && !inAll
              ? resultHarness === 'unknown'
                ? 'other'
                : resultHarness
              : activeHarnessTab,
          );
          return selectOption(selected, credits, stateSelection);
        }}
        detailOpen={detailOptionId === option.id ? detailInput : false}
        onDetailChange={setOptionDetail}
        inFlyout={inFlyout}
        testIdPrefix={testIdPrefix}
        uniformTestIds={uniformTestIds}
        hidden={hidden}
        isAutoMode={option.id === autoModeOption?.id}
        autoState={
          option.id === AUTO_ROW_ID && autoOption
            ? {
                reason: autoUnavailable
                  ? autoOption.unavailableReason
                  : undefined,
                actionable: autoActionable,
              }
            : undefined
        }
        suppressPointerHover={suppressRowHover}
        leadingIcon={
          option.id === autoModeOption?.id ? (
            <AutoModelIcon
              size={PICKER_ROW_GLYPH_SIZE}
              exactSize
              data-testid={`${testIdPrefix}-option-auto-icon`}
            />
          ) : (
            leadingIcon
          )
        }
        favorite={resolvedFavoriteModelIds.includes(favoriteKey)}
        onToggleFavorite={
          option.id === autoModeOption?.id
            ? undefined
            : (): void => toggleFavorite(favoriteKey)
        }
        billingHarnessLabel={
          billingHarness === 'claude'
            ? 'Claude'
            : billingHarness === 'codex'
              ? 'Codex'
              : getModelCatalogProviderLabel(option.provider)
        }
        trailingHarness={
          inFavorites
            ? option.harness
            : inAll
              ? option.source === 'ai-gateway'
                ? availableHarnesses.length > 1
                  ? undefined
                  : (option.harness ?? option.provider)
                : (harnessIconId(option.source) ?? option.harness)
              : inHarnessTab
                ? activeHarnessTab
                : modelSearch
                  ? (harnessIconId(resultHarness) ?? option.harness)
                  : option.harness
        }
        billingPreference={preference}
        billingFallback={billing?.fallback !== false}
        onBillingChange={
          billing
            ? (next): void => billing.onChange(option.id, billingHarness, next)
            : undefined
        }
        billingOpen={billingMenuKey === favoriteKey}
        onBillingOpenChange={(next): void =>
          setBillingMenuKey(next ? favoriteKey : null)
        }
        billingMenuActive={billingMenuKey !== null}
        highlightSelection={highlightSelection}
        pickerChrome={harnessTabs?.chrome === 'picker'}
      />
    );
  };

  const renderAutoModeBlock = (option: ModelCatalogOption): JSX.Element => (
    <div className="pb-2">
      <Stack gap="tight">
        {renderHarnessOption(option)}
        <div
          className="-mx-1 border-b"
          data-testid={`${testIdPrefix}-auto-divider`}
        />
      </Stack>
    </div>
  );

  const pickerChrome = harnessTabs?.chrome === 'picker';
  const autoInList = harnessLeadsWithAuto && !pickerChrome;
  const autoReason = autoUnavailable
    ? autoOption?.unavailableReason
    : undefined;
  const autoLabel = autoReason
    ? `${MODEL_PICKER_AUTO_LABEL}: ${autoReason}`
    : MODEL_PICKER_AUTO_LABEL;
  const autoPressed =
    autoModeOption?.id === AUTO_ROW_ID
      ? autoSelected
      : !autoSelected && autoModeOption?.id === selectedOption?.id;
  const autoToggle =
    pickerChrome && autoModeOption && !modelSearch ? (
      <Tooltip
        label={
          autoReason
            ? autoLabel
            : `${MODEL_PICKER_AUTO_LABEL}: ${MODEL_PICKER_AUTO_DESCRIPTION.toLowerCase()}`
        }
        delay="long"
      >
        <Button
          variant="ghost"
          size="compact"
          iconShape="nested"
          stateFill="accent"
          data-picker-auto-toggle=""
          role={autoActionable ? 'menuitem' : 'menuitemradio'}
          aria-checked={autoActionable ? undefined : autoPressed}
          aria-label={autoLabel}
          disabled={autoUnavailable && !autoActionable}
          onClick={(): void => {
            if (autoPressed) return;
            selectOption(autoModeOption);
          }}
          data-testid={`${testIdPrefix}-option-${autoModeOption.id}`}
        >
          <AutoModelIcon
            size={PICKER_ROW_GLYPH_SIZE}
            exactSize
            data-testid={`${testIdPrefix}-option-auto-icon`}
          />
          <span aria-hidden="true">{MODEL_PICKER_AUTO_LABEL}</span>
          {autoActionable ? (
            <ArrowUpRightIcon size="sm" aria-hidden="true" />
          ) : null}
        </Button>
      </Tooltip>
    ) : null;
  const railIconSize = PICKER_RAIL_GLYPH_SIZE;
  const railTabsInOrder: {
    id: string;
    label: string;
    icon: ReactNode;
    connected: boolean;
  }[] = harnessTabs
    ? [
        {
          id: 'favorites',
          label: 'Favorites',
          icon: (
            <FavoriteStar filled={activeHarnessTab === 'favorites'} size="lg" />
          ),
          connected: true,
        },
        ...(harnessTabs.allModelsTab
          ? [
              {
                id: 'all',
                label: 'All models',
                icon:
                  activeHarnessTab === 'all' ? (
                    <AllModelsFilledIcon size={railIconSize} exactSize />
                  ) : (
                    <AllModelsIcon size={railIconSize} exactSize />
                  ),
                connected: true,
              },
            ]
          : []),
        ...(
          harnessTabs.runnableHarnesses ?? [
            { id: 'claude' as const, connected: true },
            { id: 'codex' as const, connected: true },
          ]
        ).map((harness) => ({
          id: harness.id,
          label: getModelCatalogProviderLabel(harness.id),
          icon: (
            <ModelProviderIcon
              provider={harness.id}
              central={pickerChrome}
              size="lg"
              exactSize
            />
          ),
          connected: harness.connected,
        })),
        ...gatewayTabs.map((tab) => ({
          id: tab.id,
          label: tab.label,
          icon: tab.iconProvider ? (
            <ModelProviderIcon
              provider={tab.iconProvider}
              central={pickerChrome}
              size="lg"
              exactSize
            />
          ) : (
            <GatewayIcon size={railIconSize} exactSize />
          ),
          connected: true,
        })),
        ...extraHarnessTabs
          .filter(
            (id) =>
              id === 'other' ||
              harnessTabs.runnableHarnesses?.some(
                (harness) => harness.id === id,
              ) !== true,
          )
          .map((id) => ({
            id,
            label:
              id === 'other'
                ? 'Other models'
                : getModelCatalogProviderLabel(id),
            icon:
              id === 'other' ? (
                <DotIcon size="lg" exactSize />
              ) : (
                <ModelProviderIcon
                  provider={id}
                  central={pickerChrome}
                  size="lg"
                  exactSize
                />
              ),
            connected: true,
          })),
      ]
    : [];
  const railTabs = [
    ...railTabsInOrder.filter((tab) => tab.connected),
    ...railTabsInOrder.filter((tab) => !tab.connected),
  ];
  const pickerChromeHeightPx = pickerChrome
    ? pickerChromeMenuHeightPx({
        railTabCount: railTabs.length,
      })
    : undefined;
  const menuSurfaceShell: MenuSurfaceShell = harnessTabs
    ? pickerChrome
      ? highlightSelection
        ? 'model-picker-highlight'
        : 'model-picker'
      : 'model-browser'
    : 'menu';
  const hasRowCueLabel = useMemo(
    () =>
      catalog.some((option) => {
        const state = getOptionState?.(option);
        return (
          state !== undefined &&
          !state.disabled &&
          (activeLock(state)?.lock.label.trim().length ?? 0) >
            DEFAULT_WIDTH_ROW_LABEL_MAX_LENGTH
        );
      }),
    [catalog, getOptionState],
  );
  const rowCueWidth = hasRowCueLabel ? '28rem' : '19rem';
  const menuSurfaceStyle:
    | (CSSProperties & {
        '--canopy-picker-minimum-width': string;
        '--canopy-picker-maximum-width': string;
        height?: number;
      })
    | undefined =
    pickerChrome || (harnessTabs !== undefined && hasRowCueLabel)
      ? {
          '--canopy-picker-minimum-width': rowCueWidth,
          '--canopy-picker-maximum-width': rowCueWidth,
          ...(pickerChromeHeightPx === undefined
            ? {}
            : {
                height: Math.max(
                  menuMinHeightPx ?? 0,
                  menuMaxHeightPx === undefined
                    ? pickerChromeHeightPx
                    : Math.min(pickerChromeHeightPx, menuMaxHeightPx),
                ),
              }),
        }
      : undefined;
  const renderMenuSurface = (children: ReactNode): JSX.Element => {
    return (
      <Menu
        id={resolvedMenuId}
        open={open}
        onOpenChange={(next): void => {
          if (next) setOpen(true);
          else if (onRestoreFocus) closeMenu();
          else dismissMenu();
        }}
        returnFocusRef={externalTriggerRef ?? triggerRef}
        anchorRef={
          externalTriggerRef ??
          (harnessTabs?.chrome === 'picker'
            ? pickerChromeAnchorRef
            : triggerRef)
        }
        {...(menuAlignRef
          ? { alignRef: menuAlignRef }
          : menuAlignOffset !== undefined
            ? { alignOffset: menuAlignOffset }
            : {})}
        placement={
          menuAlignRef && menuAlignEdge === 'right' ? 'top-right' : 'top-left'
        }
        initialFocusRef={harnessTabs ? searchRef : undefined}
        interaction={harnessTabs ? 'manual' : undefined}
        gap={menuAlignRef ? COMPOSER_ROW_MENU_GAP : PICKER_GAP}
        motion="none"
        data-canopy-browser-native-overlay="true"
        data-testid={`${testIdPrefix}-menu`}
        aria-label="Model options"
        shell={menuSurfaceShell}
        className={
          harnessTabs
            ? 'overscroll-contain'
            : hasRowCueLabel
              ? 'w-112 max-w-[calc(100vw-16px)] overscroll-contain'
              : 'w-64 overscroll-contain'
        }
        style={menuSurfaceStyle}
      >
        {children}
      </Menu>
    );
  };

  return (
    <div
      className={`relative ${allowTriggerShrink ? 'min-w-0' : 'shrink-0'}`}
      onKeyDownCapture={(): void => {
        keyboardIntentRef.current = true;
      }}
      onPointerDownCapture={(): void => {
        keyboardIntentRef.current = false;
      }}
      onPointerMoveCapture={(): void => {
        keyboardIntentRef.current = false;
      }}
    >
      {!externalTriggerRef && trigger}
      {!externalTriggerRef && harnessTabs?.chrome === 'picker' ? (
        <span
          ref={pickerChromeAnchorRef}
          aria-hidden="true"
          data-testid={`${testIdPrefix}-menu-anchor`}
          className="pointer-events-none absolute inset-y-0 -left-2 w-0"
        />
      ) : null}
      {renderMenuSurface(
        !open ? null : harnessTabs ? (
          <div
            className={`flex min-h-0 w-full ${pickerChrome ? 'flex-1' : 'h-full'}`}
          >
            <nav
              aria-label="Model harnesses"
              hidden={pickerChrome ? Boolean(modelSearch) : undefined}
              className={`flex min-h-0 shrink-0 flex-col border-r overflow-hidden transition-opacity duration-150 ${pickerChrome ? '-ml-1 w-[calc(2.75rem+var(--border-hairline))] self-stretch bg-card [.dark_&]:bg-secondary' : 'h-full w-12'} ${modelSearch ? 'pointer-events-none opacity-0' : 'opacity-100'}`}
            >
              <OverlayScrollArea
                className="min-h-0 flex-1"
                railClassName="hidden"
                contentClassName={`flex flex-col py-1 ${pickerChrome ? 'gap-px' : ''}`}
                edgeFadeSize={8}
              >
                {railTabs.map((tab, index): JSX.Element => {
                  const active = activeHarnessTab === tab.id;
                  const indicator =
                    active && !pickerChrome ? (
                      <span className="pointer-events-none absolute right-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-l bg-accent" />
                    ) : null;
                  const tabButton = (
                    <MenuControl
                      key={pickerChrome ? undefined : tab.id}
                      type="button"
                      aria-label={
                        tab.connected
                          ? tab.label
                          : `${tab.label}. Connect to use its models.`
                      }
                      choice={{ type: 'radio', checked: active }}
                      hidden={pickerChrome ? undefined : Boolean(modelSearch)}
                      data-testid={`${testIdPrefix}-harness-tab-${tab.id}`}
                      onMouseDown={(event): void => event.preventDefault()}
                      onClick={(event): void => {
                        event.preventDefault();
                        setActiveHarnessTab(tab.id);
                        if (harnessTabStorageKey && !initialHarnessTab) {
                          try {
                            window.localStorage.setItem(
                              harnessTabStorageKey,
                              tab.id,
                            );
                          } catch {}
                        }
                      }}
                      presentation="model-harness-tab"
                      appearance={{
                        pickerChrome: !!pickerChrome,
                        active,
                        connected: tab.connected,
                        favorite: tab.id === 'favorites',
                      }}
                    >
                      {tab.icon}
                      {pickerChrome ? null : indicator}
                    </MenuControl>
                  );
                  const labelledTabButton = (
                    <Tooltip
                      key={pickerChrome ? undefined : tab.id}
                      label={tab.label}
                      placement="right"
                      tone="inverse"
                      className="w-full"
                    >
                      {tabButton}
                    </Tooltip>
                  );
                  if (!pickerChrome) return labelledTabButton;
                  return (
                    <Fragment key={tab.id}>
                      <div
                        hidden={Boolean(modelSearch)}
                        className="relative flex h-9 shrink-0 px-1"
                      >
                        {labelledTabButton}
                        {indicator}
                      </div>
                      {index === 0 ? (
                        <div
                          hidden={Boolean(modelSearch)}
                          data-testid={`${testIdPrefix}-favorites-divider`}
                          className="flex h-1.75 shrink-0 items-center px-3"
                        >
                          <div className="w-full border-b" />
                        </div>
                      ) : null}
                    </Fragment>
                  );
                })}
              </OverlayScrollArea>
            </nav>
            <div
              className={`flex min-h-0 min-w-0 flex-1 flex-col ${pickerChrome ? 'pt-1' : ''}`}
              onKeyDown={moveListFocus}
            >
              {pickerChrome ? (
                <div
                  className={`${modelSearch ? '-mx-1' : '-mr-1'} flex shrink-0 flex-col border-b pb-1`}
                >
                  <div
                    className={`relative flex h-9 shrink-0 items-center ${autoToggle ? 'gap-1 pr-2' : modelSearch ? 'pr-8' : ''} pl-1`}
                  >
                    <MenuSearchInput
                      ref={searchRef}
                      type="search"
                      value={modelSearch}
                      onChange={(event): void =>
                        setModelSearch(event.target.value)
                      }
                      itemSelector={SEARCH_ENTRY_ROW_SELECTOR}
                      placeholder="Search models"
                      aria-label="Search models"
                      data-testid={`${testIdPrefix}-search`}
                    />
                    {modelSearch ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        aria-label="Clear search"
                        data-testid={`${testIdPrefix}-clear-search`}
                        onMouseDown={(event): void => event.preventDefault()}
                        onClick={(event): void => {
                          event.preventDefault();
                          clearModelSearch();
                        }}
                        className={
                          autoToggle
                            ? undefined
                            : 'absolute right-1.5 top-1/2 -translate-y-1/2'
                        }
                      >
                        <CloseMediumIcon size="sm" />
                      </Button>
                    ) : null}
                    {autoToggle}
                  </div>
                  {autoToggle && autoReason ? (
                    <p className="px-3 pb-1 text-xs fg-secondary">
                      {autoReason}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="shrink-0 px-3">
                  <div className="border-b">
                    <SearchField
                      ref={searchRef}
                      size="lg"
                      className="-ml-3"
                      aria-label="Search models"
                      value={modelSearch}
                      onValueChange={setModelSearch}
                      clearOnEscape={false}
                      onKeyDown={menuSearchKeyHandler(
                        SEARCH_ENTRY_ROW_SELECTOR,
                      )}
                      placeholder="Search models"
                      data-testid={`${testIdPrefix}-search`}
                    />
                  </div>
                </div>
              )}
              {harnessTabs.emptyCatalog &&
              catalog.every((option) => resolveOptionState(option).disabled) &&
              !modelSearch ? (
                <div
                  className="flex min-h-0 w-full flex-1 flex-col items-center justify-center px-6 pb-5 text-balance"
                  data-testid={`${testIdPrefix}-catalog-empty`}
                >
                  <EmptyState
                    spacing="relaxed"
                    inset="none"
                    titleWeight="normal"
                    title={harnessTabs.emptyCatalog.title}
                    subtitle={harnessTabs.emptyCatalog.subtitle}
                    action={
                      harnessTabs.emptyCatalog.action ? (
                        <Button
                          type="button"
                          size="sm"
                          data-testid={
                            harnessTabs.emptyCatalog.action.testId ??
                            `${testIdPrefix}-catalog-empty-action`
                          }
                          onMouseDown={(event): void => event.preventDefault()}
                          onClick={(event): void => {
                            event.preventDefault();
                            const action = harnessTabs.emptyCatalog?.action;
                            dismissMenu();
                            action?.onClick();
                          }}
                        >
                          {harnessTabs.emptyCatalog.action.label}
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : showConnectPrompt &&
                activeRunnableHarness &&
                !modelSearch &&
                activeHarnessTab !== 'favorites' ? (
                <div
                  className="flex min-h-0 w-full flex-1 flex-col items-center justify-center-safe overflow-y-auto px-1 pb-5"
                  data-testid={`${testIdPrefix}-connect-prompt`}
                >
                  <EmptyState
                    spacing="relaxed"
                    inset="none"
                    titleWeight="normal"
                    icon={
                      <ModelProviderIcon
                        provider={activeRunnableHarness.id}
                        central={pickerChrome}
                        size="2xl"
                      />
                    }
                    title={
                      activeRunnableHarness.unavailableReason ??
                      (activeRunnableHarness.connectVia === 'sign-in'
                        ? `Log in to ${connectHarnessLabel}`
                        : `Connect ${connectHarnessLabel} in Settings`)
                    }
                    action={
                      activeRunnableHarness.unavailableReason &&
                      activeRunnableHarness.unavailableAction ? (
                        <Button
                          type="button"
                          size="sm"
                          data-testid={`${testIdPrefix}-unavailable-action`}
                          loading={
                            activeRunnableHarness.unavailableAction.busy ??
                            false
                          }
                          onMouseDown={(event): void => event.preventDefault()}
                          onClick={(event): void => {
                            event.preventDefault();
                            activeRunnableHarness.unavailableAction?.onSelect({
                              closeMenu,
                              dismissMenu,
                            });
                          }}
                        >
                          {activeRunnableHarness.unavailableAction.label}
                        </Button>
                      ) : activeRunnableHarness.unavailableReason &&
                        activeRunnableHarness.connectVia !== 'settings' ? (
                        harnessTabs?.onRecheckHarnesses ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            data-testid={`${testIdPrefix}-recheck-harnesses`}
                            onMouseDown={(event): void =>
                              event.preventDefault()
                            }
                            onClick={(event): void => {
                              event.preventDefault();
                              harnessTabs.onRecheckHarnesses?.();
                            }}
                          >
                            Check again
                          </Button>
                        ) : undefined
                      ) : harnessTabs?.onConnectHarness ? (
                        <Button
                          type="button"
                          size="sm"
                          data-testid={`${testIdPrefix}-connect-harness`}
                          onMouseDown={(event): void => event.preventDefault()}
                          onClick={(event): void => {
                            event.preventDefault();
                            dismissMenu();
                            harnessTabs.onConnectHarness?.(
                              activeRunnableHarness.id,
                            );
                          }}
                        >
                          {activeRunnableHarness.connectVia === 'sign-in'
                            ? 'Log in'
                            : 'Open settings'}
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : activeHarnessTab === 'favorites' &&
                !modelSearch &&
                favoriteModels.length === 0 ? (
                <>
                  {autoInList && autoModeOption ? (
                    <div className="-mr-1 shrink-0 px-1 pt-1">
                      {renderAutoModeBlock(autoModeOption)}
                    </div>
                  ) : null}
                  <div
                    className="flex min-h-0 w-full flex-1 flex-col items-center justify-center px-1 pb-3"
                    data-testid={`${testIdPrefix}-favorites-empty`}
                  >
                    <p className="text-s fg-tertiary">
                      Star models for quick access
                    </p>
                  </div>
                </>
              ) : modelSearch &&
                searchHarnessGroups.length === 0 &&
                searchConnectableHarnesses.length === 0 ? (
                <div
                  className="flex min-h-0 w-full flex-1 flex-col items-center justify-center px-1 pb-3"
                  data-testid={`${testIdPrefix}-search-empty`}
                >
                  <p className="text-s fg-tertiary">No models match</p>
                </div>
              ) : (
                <PickerList
                  ref={harnessListRef}
                  edgeFadeSize={8}
                  role="presentation"
                  edges={pickerChrome && !modelSearch ? 'right' : 'both'}
                  clearRail={
                    !pickerChrome ||
                    catalog.some(
                      (option) =>
                        harnessTabs.billing?.modelIds.has(option.id) ||
                        ((option.source === 'ai-gateway' ||
                          activeHarnessTab === 'favorites') &&
                          availableHarnessesFor(option).length > 1),
                    )
                  }
                  onScrollCapture={(event): void => {
                    if (
                      event.target === event.currentTarget &&
                      event.currentTarget.scrollTop ===
                        pointerScrollTopRef.current
                    )
                      return;
                    setSuppressRowHover(true);
                  }}
                  onPointerMoveCapture={(event): void => {
                    if (event.movementX !== 0 || event.movementY !== 0) {
                      pointerScrollTopRef.current =
                        event.currentTarget.scrollTop;
                      setSuppressRowHover(false);
                    }
                  }}
                >
                  {workspaceDefaultOption}
                  {workspaceDefaultOption === null &&
                  (modelSearch ||
                    (!autoInList &&
                      !showConnectPrompt &&
                      activeHarnessTab !== 'favorites')) ? (
                    <div
                      aria-hidden="true"
                      className="h-1 shrink-0"
                      data-testid={`${testIdPrefix}-leading-label-space`}
                    />
                  ) : null}
                  {autoInList && autoModeOption
                    ? renderAutoModeBlock(autoModeOption)
                    : null}
                  {!modelSearch && harnessTabs.allModelsTab && allLayoutActive
                    ? allLayoutSections.map((section) => {
                        const label =
                          section.key === 'openai' ? 'OpenAI' : section.label;
                        return (
                          <div
                            key={section.key}
                            role="group"
                            aria-label={label}
                            data-picker-gap="3"
                            className={PICKER_GROUP_SPACING_CLASS}
                          >
                            {renderSectionHeader(
                              { ...section, label },
                              false,
                              pickerChrome,
                            )}
                            {sectionStatusFor(section)}
                            {section.options
                              .filter((option) => option.showMoreOnly !== true)
                              .map((option) =>
                                renderHarnessOption(
                                  option,
                                  false,
                                  option.source === 'ai-gateway',
                                  false,
                                  option.harness ?? option.provider,
                                ),
                              )}
                            {section.options.some(
                              (option) => option.showMoreOnly === true,
                            ) ? (
                              <NestedMenuFlyout
                                label="Legacy models"
                                appearance="disclosure"
                                keepLeadingSlot={legacyLabelIndent}
                                triggerTestId={`${testIdPrefix}-more-${section.key}`}
                                menuTestId={`${testIdPrefix}-more-group-${section.key}`}
                                containsSelection={
                                  highlightSelection &&
                                  legacyHoldsSelection(section.options)
                                }
                                leading={
                                  !highlightSelection &&
                                  legacyHoldsSelection(section.options) ? (
                                    <CheckMark />
                                  ) : null
                                }
                                leadingTone="accent"
                                menuWidth="parent"
                              >
                                {section.options
                                  .filter(
                                    (option) => option.showMoreOnly === true,
                                  )
                                  .map((option) =>
                                    renderHarnessOption(
                                      option,
                                      false,
                                      option.source === 'ai-gateway',
                                      true,
                                      option.harness ?? option.provider,
                                    ),
                                  )}
                              </NestedMenuFlyout>
                            ) : null}
                          </div>
                        );
                      })
                    : null}
                  {!modelSearch &&
                  harnessTabs.allModelsTab &&
                  activeHarnessTab === 'all' &&
                  harnessTabs.gatewayCatalog
                    ? renderGatewayCatalogStatus(harnessTabs.gatewayCatalog)
                    : null}
                  {!modelSearch &&
                  harnessTabs.allModelsTab &&
                  activeHarnessTab === 'all' &&
                  connectableHarnesses.length > 0
                    ? renderConnectSection(
                        connectableHarnesses,
                        sections.length > 0 ||
                          Boolean(harnessTabs.gatewayCatalog),
                      )
                    : null}
                  {modelSearch
                    ? searchHarnessGroups.map((harness) => (
                        <div
                          key={harness.id}
                          role="group"
                          aria-label={getModelCatalogProviderLabel(harness.id)}
                          data-picker-gap="3"
                          className={PICKER_GROUP_SPACING_CLASS}
                        >
                          <ModelGroupHeader
                            label={getModelCatalogProviderLabel(harness.id)}
                            variant="picker"
                            icon={
                              <ModelProviderIcon
                                provider={harness.id}
                                central
                                size="xs"
                              />
                            }
                            iconTestId={`${testIdPrefix}-search-group-icon-${harness.id}`}
                          />
                          {harnessStatusFor(harness.id)}
                          {harness.models.map((option) =>
                            renderHarnessOption(
                              option,
                              false,
                              option.source === 'ai-gateway' ||
                                (harnessTabs.credits?.active === true &&
                                  harnessTabs.credits.modelIds.has(option.id) &&
                                  (option.source ?? option.provider) ===
                                    harness.id),
                              false,
                              harness.id,
                            ),
                          )}
                        </div>
                      ))
                    : activeHarnessTab === 'favorites'
                      ? favoriteModels.map((option) =>
                          renderHarnessOption(option),
                        )
                      : null}
                  {modelSearch && searchConnectableHarnesses.length > 0
                    ? renderConnectSection(
                        searchConnectableHarnesses,
                        searchHarnessGroups.length > 0,
                      )
                    : null}
                  {!modelSearch &&
                  !showConnectPrompt &&
                  !(harnessTabs.allModelsTab && allLayoutActive)
                    ? harnessPanelIds.map((harness) => (
                        <div
                          key={harness}
                          className={PICKER_GROUP_SPACING_CLASS}
                          hidden={activeHarnessTab !== harness}
                          aria-hidden={activeHarnessTab !== harness}
                        >
                          {harnessStatusFor(harness)}
                          {sectionsForHarness(harness).map((section, index) => (
                            <div
                              key={section.key}
                              role="group"
                              aria-label={section.label}
                              data-picker-gap={
                                harnessTabs.leadingFavorites ? '3' : undefined
                              }
                              className={
                                harnessTabs.leadingFavorites
                                  ? PICKER_GROUP_SPACING_CLASS
                                  : section.key === 'supported-models'
                                    ? 'relative pt-4 before:pointer-events-none before:absolute before:inset-x-0 before:top-2 before:h-[var(--border-hairline)] before:bg-line-base'
                                    : index === 0
                                      ? undefined
                                      : pickerChrome
                                        ? 'pt-4'
                                        : 'pt-1'
                              }
                            >
                              {renderSectionHeader(
                                section,
                                activeHarnessTab !== harness,
                                pickerChrome,
                              )}
                              {section.options
                                .filter(
                                  (option) => option.showMoreOnly !== true,
                                )
                                .map((option) =>
                                  renderHarnessOption(
                                    option,
                                    activeHarnessTab !== harness,
                                    harnessTabs.credits?.active === true &&
                                      harnessTabs.credits.modelIds.has(
                                        option.id,
                                      ) &&
                                      (option.source ?? option.provider) ===
                                        harness,
                                  ),
                                )}
                              {section.options.some(
                                (option) => option.showMoreOnly === true,
                              ) ? (
                                <NestedMenuFlyout
                                  label="Legacy models"
                                  appearance="disclosure"
                                  keepLeadingSlot={legacyLabelIndent}
                                  triggerTestId={`${testIdPrefix}-more-${section.key}`}
                                  menuTestId={`${testIdPrefix}-more-group-${section.key}`}
                                  containsSelection={
                                    highlightSelection &&
                                    legacyHoldsSelection(section.options)
                                  }
                                  leading={
                                    !highlightSelection &&
                                    legacyHoldsSelection(section.options) ? (
                                      <CheckMark />
                                    ) : null
                                  }
                                  leadingTone="accent"
                                  menuWidth="parent"
                                >
                                  {section.options
                                    .filter(
                                      (option) => option.showMoreOnly === true,
                                    )
                                    .map((option) =>
                                      renderHarnessOption(
                                        option,
                                        activeHarnessTab !== harness,
                                        harnessTabs.credits?.active === true &&
                                          harnessTabs.credits.modelIds.has(
                                            option.id,
                                          ) &&
                                          (option.source ?? option.provider) ===
                                            harness,
                                        true,
                                      ),
                                    )}
                                </NestedMenuFlyout>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ))
                    : null}
                </PickerList>
              )}
              <ModelPickerFooter gap={footerGap}>
                {footer?.({ closeMenu, dismissMenu })}
              </ModelPickerFooter>
            </div>
          </div>
        ) : (
          <>
            {autoRow ? (
              <div className="relative pb-1.5 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-1 after:h-[var(--border-hairline)] after:bg-line-base">
                {autoRow}
              </div>
            ) : null}
            {workspaceDefaultOption}
            {sections.map((section, index) => (
              <div
                key={section.key}
                role="group"
                aria-label={section.label}
                className={
                  index === 0
                    ? undefined
                    : 'relative pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:top-1 before:h-[var(--border-hairline)] before:bg-line-base'
                }
              >
                {renderSectionHeader(section)}
                <div>
                  {section.options
                    .filter((option) => option.showMoreOnly !== true)
                    .map((option) => {
                      const state = resolveOptionState(option);
                      return (
                        <ModelPickerOption
                          extraChargeMarker
                          key={option.id}
                          option={option}
                          selected={
                            !autoSelected && option.id === selectedOption?.id
                          }
                          state={state}
                          onSelect={selectOption}
                          detailOpen={
                            detailOptionId === option.id ? detailInput : false
                          }
                          onDetailChange={setOptionDetail}
                          testIdPrefix={testIdPrefix}
                          uniformTestIds={uniformTestIds}
                        />
                      );
                    })}
                  {section.options.some(
                    (option) => option.showMoreOnly === true,
                  ) ? (
                    <NestedMenuFlyout
                      label="Legacy models"
                      appearance="disclosure"
                      keepLeadingSlot={legacyLabelIndent}
                      triggerTestId={`${testIdPrefix}-more-${section.key}`}
                      menuTestId={`${testIdPrefix}-more-group-${section.key}`}
                      containsSelection={
                        highlightSelection &&
                        legacyHoldsSelection(section.options)
                      }
                      leading={
                        !highlightSelection &&
                        legacyHoldsSelection(section.options) ? (
                          <CheckMark />
                        ) : null
                      }
                      leadingTone="accent"
                      menuWidth="parent"
                    >
                      {section.options
                        .filter((option) => option.showMoreOnly === true)
                        .map((option) => {
                          const state = resolveOptionState(option);
                          return (
                            <ModelPickerOption
                              extraChargeMarker
                              key={option.id}
                              option={option}
                              selected={
                                !autoSelected &&
                                option.id === selectedOption?.id
                              }
                              state={state}
                              onSelect={selectOption}
                              detailOpen={
                                detailOptionId === option.id
                                  ? detailInput
                                  : false
                              }
                              onDetailChange={setOptionDetail}
                              inFlyout
                              testIdPrefix={testIdPrefix}
                              uniformTestIds={uniformTestIds}
                            />
                          );
                        })}
                    </NestedMenuFlyout>
                  ) : null}
                </div>
              </div>
            ))}
            <ModelPickerFooter gap={footerGap}>
              {footer?.({ closeMenu, dismissMenu })}
            </ModelPickerFooter>
          </>
        ),
      )}
    </div>
  );
}

function ModelPickerFooter({
  gap,
  children,
}: {
  readonly gap?: 'tight';
  readonly children?: ReactNode;
}): JSX.Element | null {
  if (children == null || typeof children === 'boolean') return null;
  return gap === 'tight' ? (
    <div className="pt-1 empty:pt-0">{children}</div>
  ) : (
    <>{children}</>
  );
}

function CheckMark({
  className,
}: {
  readonly className?: string;
}): JSX.Element {
  return (
    <AppCatalogCheckIcon size="sm" className={className} aria-hidden="true" />
  );
}

function FavoriteStar({
  filled = false,
  size = 'sm',
}: {
  readonly filled?: boolean;
  readonly size?: IconSize;
}): JSX.Element {
  return (
    <AppCatalogStarIcon
      size={size}
      exactSize
      fill={filled ? 'currentColor' : 'none'}
      aria-hidden="true"
    />
  );
}

function ModelPickerOption({
  option,
  selected,
  state,
  onSelect,
  detailOpen,
  onDetailChange,
  inFlyout = false,
  testIdPrefix,
  uniformTestIds,
  leadingIcon,
  favorite,
  onToggleFavorite,
  hidden = false,
  isAutoMode = false,
  autoState,
  suppressPointerHover = false,
  pickerChrome = false,
  highlightSelection = false,
  leadingFavorite = false,
  usesAiCredits = option.source === 'ai-gateway' &&
    !isOwnFunded(option.funding),
  hideBilling = false,
  extraChargeMarker = false,
  billingPreference,
  billingFallback = true,
  billingHarnessLabel,
  trailingHarness,
  onBillingChange,
  billingOpen = false,
  onBillingOpenChange,
  billingMenuActive = false,
  settingsHarnesses,
  showHarnessControl = false,
  currentHarness,
  onSettingsHarness,
}: {
  readonly showHarnessControl?: boolean;
  readonly settingsHarnesses?: readonly ModelCatalogProvider[];
  readonly currentHarness?: string;
  readonly onSettingsHarness?: (harness: string) => void;
  readonly leadingFavorite?: boolean;
  readonly billingHarnessLabel?: string;
  readonly trailingHarness?: string;
  readonly billingPreference?: ModelBillingPreference;
  readonly billingFallback?: boolean;
  readonly onBillingChange?: (next: ModelBillingPreference) => void;
  readonly billingOpen?: boolean;
  readonly onBillingOpenChange?: (open: boolean) => void;
  readonly billingMenuActive?: boolean;
  readonly usesAiCredits?: boolean;
  readonly hideBilling?: boolean;
  readonly extraChargeMarker?: boolean;
  readonly option: ModelCatalogOption;
  readonly selected: boolean;
  readonly state: ModelPickerOptionState;
  readonly onSelect: (
    option: ModelCatalogOption,
  ) => ModelPickerSelectionDisposition | void;
  readonly detailOpen: false | 'hover' | 'keyboard';
  readonly onDetailChange: (
    optionId: string,
    source: 'hover' | 'focus',
    next: boolean,
    inFlyout?: boolean,
  ) => void;
  readonly inFlyout?: boolean;
  readonly testIdPrefix: string;
  readonly uniformTestIds: boolean;
  readonly leadingIcon?: ReactNode;
  readonly favorite?: boolean;
  readonly onToggleFavorite?: () => void;
  readonly hidden?: boolean;
  readonly pickerChrome?: boolean;
  readonly isAutoMode?: boolean;
  readonly autoState?: {
    readonly reason?: string;
    readonly actionable: boolean;
  };
  readonly suppressPointerHover?: boolean;
  readonly highlightSelection?: boolean;
}): JSX.Element {
  const hasSettings = Boolean(onBillingChange || settingsHarnesses?.length);
  const harnessTrigger =
    showHarnessControl ||
    Boolean(trailingHarness && hasSettings && !state.disabled);
  const staticHarness = harnessTrigger ? undefined : trailingHarness;
  const shownHarness = trailingHarness ?? currentHarness;
  const offersBilling = Boolean(billingPreference && onBillingChange);
  const trailingHarnessSlot = harnessTrigger || Boolean(staticHarness);
  const billingTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [focusBillingOnOpen, setFocusBillingOnOpen] = useState(false);
  const tooltipId = useId();
  const reasonId = `${tooltipId}-reason`;
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const [reasonRevealed, setReasonRevealed] = useState(false);
  const lock = activeLock(state)?.lock;
  const lockLabel = lock?.label.trim() || undefined;
  const available =
    state.available === true && !state.disabled && !lock && !isAutoMode;
  const visibleDetail = hidden ? false : detailOpen;
  const handleDetailOpenChange = useCallback(
    (next: boolean): void => {
      if (!next && visibleDetail === 'keyboard')
        onDetailChange(option.id, 'focus', false, inFlyout);
    },
    [visibleDetail, inFlyout, onDetailChange, option.id],
  );
  const showsCreditsTag =
    usesAiCredits &&
    !isAutoMode &&
    !extraChargeMarker &&
    !lockLabel &&
    !available;
  const [creditsHovered, setCreditsHovered] = useState(false);
  const [creditsFocused, setCreditsFocused] = useState(false);
  const creditsTooltipActive =
    showsCreditsTag && (creditsHovered || creditsFocused);
  const hasExtraCharge = option.extraChargeOnly === true;
  const hasDescription = Boolean(option.description);
  const lockHintId = `${tooltipId}-unlock`;
  const showReasonInTooltip =
    state.unavailableReason !== undefined && !reasonRevealed;
  const contextWindowLabel = formatModelContextWindow(option.contextWindow);
  const hasTooltipContent =
    hasExtraCharge ||
    hasDescription ||
    showReasonInTooltip ||
    lock !== undefined ||
    contextWindowLabel !== undefined;
  const tooltipVisible =
    hasTooltipContent &&
    visibleDetail &&
    !creditsTooltipActive &&
    !billingMenuActive;

  useEffect((): void => {
    setReasonRevealed(false);
  }, [state.disabled, state.unavailableReason]);
  const trailingSlots: PickerOptionTrailingSlots = leadingFavorite
    ? trailingHarnessSlot
      ? 'one'
      : hasSettings && !state.disabled
        ? billingOpen || selected
          ? 'one'
          : 'one-on-row-hover'
        : 'none'
    : trailingHarnessSlot
      ? 'two'
      : hasSettings && !state.disabled
        ? billingOpen || selected
          ? 'two'
          : 'two-on-row-hover'
        : onToggleFavorite
          ? 'one'
          : 'none';
  const describedBy = state.disabled
    ? tooltipVisible
      ? `${reasonId} ${tooltipId}`
      : reasonId
    : tooltipVisible
      ? tooltipId
      : undefined;
  const activate = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    const disposition = onSelect(option);
    if (disposition === 'dismiss') event.preventDefault();
  };
  const rowProps = {
    hidden,
    'data-available': available ? 'true' : undefined,
    'aria-disabled': state.disabled ? true : uniformTestIds ? false : undefined,
    'aria-describedby': describedBy,
    selected,
    'data-testid': uniformTestIds
      ? isAutoMode
        ? `${testIdPrefix}-option-auto`
        : `${testIdPrefix}-option`
      : `${testIdPrefix}-option-${option.id}`,
    'data-model-id': option.id === AUTO_ROW_ID ? undefined : option.id,
    onFocus: (): void => onDetailChange(option.id, 'focus', true, inFlyout),
    onBlur: (): void => onDetailChange(option.id, 'focus', false, inFlyout),
    onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>): void =>
      event.preventDefault(),
    unavailable: state.disabled,
    trailingSlots,
    rowHoverSurface: Boolean(onToggleFavorite) && !state.disabled,
  };
  const rowContent = (
    <>
      {leadingFavorite ? (
        <span aria-hidden="true" className="size-4 shrink-0" />
      ) : selected && pickerChrome && !highlightSelection ? (
        <PickerOptionLeading tone="accent">
          <PickerOptionCheck selected />
        </PickerOptionLeading>
      ) : (
        <PickerOptionLeading
          tone={selected && !pickerChrome ? 'accent' : 'tertiary'}
          style={
            highlightSelection && selected && pickerChrome
              ? {
                  color: isAutoMode
                    ? 'var(--fg-accent)'
                    : selectedModelIconColor(option),
                }
              : undefined
          }
        >
          {leadingIcon ??
            (selected && !highlightSelection ? <CheckMark /> : null)}
        </PickerOptionLeading>
      )}
      <PickerOptionContent
        className={reasonRevealed ? '!overflow-visible' : ''}
      >
        <PickerOptionLabel
          data-testid={
            uniformTestIds
              ? `${testIdPrefix}-option-label`
              : `${testIdPrefix}-option-label-${option.id}`
          }
          tone={!state.disabled && !pickerChrome ? 'quiet' : 'inherit'}
        >
          {isAutoMode ? (
            <span className="flex w-full min-w-0 items-baseline justify-between gap-2">
              <span className="shrink-0">{option.label}</span>{' '}
              <span
                className="min-w-0 truncate text-right text-2xs fg-tertiary"
                data-testid="model-picker-auto-subtitle"
              >
                {autoState?.reason ?? MODEL_PICKER_AUTO_DESCRIPTION}
              </span>
            </span>
          ) : option.provider === 'cursor' && option.id === 'cursor-default' ? (
            'Default'
          ) : (
            option.label
          )}
        </PickerOptionLabel>
        {state.disabled ? (
          <span
            id={reasonId}
            data-testid={
              uniformTestIds
                ? undefined
                : `${testIdPrefix}-option-locked-${option.provider}`
            }
            className={
              reasonRevealed
                ? 'mt-0.5 block whitespace-normal text-3xs leading-snug fg-secondary'
                : 'sr-only'
            }
          >
            {state.unavailableReason ?? 'unavailable'}
          </span>
        ) : null}
      </PickerOptionContent>
      {autoState?.actionable ? (
        <ArrowUpRightIcon
          size="sm"
          className="mt-0.5 shrink-0 fg-tertiary"
          data-testid={`${testIdPrefix}-option-auto-action-icon`}
        />
      ) : null}
      {showsCreditsTag ? (
        <span
          className="-mx-2 -my-2 inline-flex shrink-0 items-center self-stretch px-2 py-2"
          data-testid={`${testIdPrefix}-credits-area-${option.id}`}
          onMouseEnter={(): void => setCreditsHovered(true)}
          onMouseLeave={(): void => setCreditsHovered(false)}
          onFocusCapture={(): void => setCreditsFocused(true)}
          onBlurCapture={(): void => setCreditsFocused(false)}
        >
          <span
            className="shrink-0 text-2xs fg-secondary"
            data-testid={`${testIdPrefix}-row-credits-${option.id}`}
          >
            {AI_CREDITS_LABEL}
          </span>
        </span>
      ) : null}
    </>
  );
  const extraCharge =
    extraChargeMarker && hasExtraCharge ? (
      <span
        data-testid={
          uniformTestIds
            ? `${testIdPrefix}-option-extra-charge`
            : `${testIdPrefix}-option-extra-charge-${option.id}`
        }
        className={`${EXTRA_CHARGE_TEXT_CLASS} shrink-0 font-mono text-2xs font-semibold leading-none`}
        aria-label="AI Credits only"
      >
        $
      </span>
    ) : null;

  return (
    <>
      <HoverCard
        id={tooltipId}
        open={
          visibleDetail === 'keyboard'
            ? true
            : visibleDetail
              ? undefined
              : false
        }
        onOpenChange={handleDetailOpenChange}
        openDelay={200}
        suppressed={billingMenuActive}
        suppressPointerHover={suppressPointerHover}
        content={
          creditsTooltipActive || isAutoMode ? (
            <span className="block w-40 text-xs font-normal">
              {creditsTooltipActive
                ? 'This model uses your AI Credits balance.'
                : (autoState?.reason ??
                  'Auto picks the best model for each message')}
            </span>
          ) : (
            <ModelRowDetail
              option={option}
              usesAiCredits={usesAiCredits}
              hideBilling={hideBilling}
              harness={staticHarness ?? currentHarness}
              showsHarness={trailingHarnessSlot}
              lockHint={lock?.hint}
            />
          )
        }
        dataTestId={
          creditsTooltipActive
            ? `${testIdPrefix}-credits-detail-${option.id}`
            : uniformTestIds
              ? `${testIdPrefix}-option-detail`
              : `${testIdPrefix}-option-detail-${option.id}`
        }
        tone="inverse"
        preferRightPlacement
        disabled={!pickerChrome || state.disabled || hidden === true}
        triggerWrapperClassName={highlightSelection ? 'mb-px w-full' : 'w-full'}
        surfaceClassName="w-max min-w-44 max-w-56"
        surfacePadding="relaxed"
      >
        <div
          className={`group/model-row relative w-full rounded-md ${highlightSelection && selected ? 'bg-subtle' : ''}`}
          onMouseEnter={(): void => onDetailChange(option.id, 'hover', true)}
          onMouseMove={
            detailOpen
              ? undefined
              : (): void => onDetailChange(option.id, 'hover', true)
          }
          onMouseLeave={(): void => onDetailChange(option.id, 'hover', false)}
        >
          {lock ? (
            <LockedModelRow
              ref={rowRef}
              {...rowProps}
              lock={lock}
              hintId={lockHintId}
              cueTestId={
                uniformTestIds
                  ? `${testIdPrefix}-option-lock-label`
                  : `${testIdPrefix}-option-lock-label-${option.id}`
              }
              onActivate={activate}
              trailing={extraCharge}
            >
              {rowContent}
            </LockedModelRow>
          ) : (
            <PickerOption
              ref={rowRef}
              {...rowProps}
              role={autoState?.actionable ? 'menuitem' : 'menuitemradio'}
              aria-checked={autoState?.actionable ? undefined : selected}
              onClick={(event): void => {
                if (state.disabled) {
                  event.preventDefault();
                  setReasonRevealed(true);
                  return;
                }
                activate(event);
              }}
            >
              {rowContent}
              {extraCharge}
            </PickerOption>
          )}
          {state.disabled ? (
            <span aria-live="polite" className="sr-only">
              {reasonRevealed ? (state.unavailableReason ?? 'unavailable') : ''}
            </span>
          ) : null}
          {staticHarness ? (
            <span
              role="img"
              hidden={hidden}
              aria-label={`Runs on ${runnableHarnessLabel(staticHarness) ?? staticHarness}`}
              data-testid={`${testIdPrefix}-harness-icon-${option.id}`}
              data-harness={staticHarness}
              className={`absolute ${leadingFavorite ? 'right-0.5' : 'right-7.5'} top-1/2 flex size-7 -translate-y-1/2 items-center justify-center fg-tertiary`}
            >
              <ModelProviderIcon
                provider={staticHarness}
                central
                size="sm"
                exactSize
              />
            </span>
          ) : null}
          {harnessTrigger ? (
            <Button
              ref={billingTriggerRef}
              variant="ghost"
              size="sm"
              iconOnly
              touchArea="contained"
              hidden={hidden}
              aria-label={
                settingsHarnesses?.length
                  ? `Harness for ${option.label}: ${shownHarness}`
                  : `Billing for ${option.label}`
              }
              aria-haspopup="menu"
              aria-expanded={billingOpen}
              data-testid={`${testIdPrefix}-harness-control-${option.id}`}
              data-harness={shownHarness}
              data-billing-menu={offersBilling ? 'true' : undefined}
              onMouseDown={(event): void => event.preventDefault()}
              onClick={(event): void => {
                event.stopPropagation();
                setFocusBillingOnOpen(event.detail === 0);
                onBillingOpenChange?.(!billingOpen);
              }}
              className={`absolute z-1 ${leadingFavorite ? 'right-0.5' : 'right-7.5'} top-1/2 -translate-y-1/2`}
            >
              <span
                className={
                  billingOpen
                    ? 'hidden'
                    : 'group-hover/model-row:hidden group-focus-within/model-row:hidden [@media(hover:none)]:hidden'
                }
              >
                <ModelProviderIcon
                  provider={shownHarness ?? option.provider}
                  central
                  size="sm"
                  exactSize
                />
              </span>
              <span
                className={
                  billingOpen
                    ? 'inline-flex'
                    : 'hidden group-hover/model-row:inline-flex group-focus-within/model-row:inline-flex [@media(hover:none)]:inline-flex'
                }
              >
                <MoreHorizontalIcon size="sm" exactSize />
              </span>
            </Button>
          ) : null}
          {hasSettings && !harnessTrigger && !state.disabled ? (
            <span
              className={`absolute z-1 ${leadingFavorite && !harnessTrigger ? 'right-0.5' : 'right-7.5'} top-1/2 flex -translate-y-1/2 group-hover/model-row:opacity-100 group-focus-within/model-row:opacity-100 [@media(hover:none)]:opacity-100 ${billingOpen || selected ? 'opacity-100' : 'opacity-0'}`}
            >
              <Button
                ref={billingTriggerRef}
                variant="ghost"
                size="sm"
                iconOnly
                touchArea="contained"
                aria-label={`${settingsHarnesses?.length ? 'Settings' : 'Billing'} for ${option.label}`}
                aria-haspopup="menu"
                aria-expanded={billingOpen}
                hidden={hidden}
                data-testid={`${testIdPrefix}-billing-${option.id}`}
                data-billing-menu={offersBilling ? 'true' : undefined}
                onMouseDown={(event): void => event.preventDefault()}
                onClick={(event): void => {
                  event.preventDefault();
                  event.stopPropagation();
                  setFocusBillingOnOpen(event.detail === 0);
                  onBillingOpenChange?.(!billingOpen);
                }}
              >
                <MoreHorizontalIcon size="sm" exactSize />
              </Button>
            </span>
          ) : null}
          {onToggleFavorite ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              iconShape="nested-menu"
              stateFill={false}
              touchArea="contained"
              aria-label={`${favorite ? 'Remove' : 'Add'} ${option.label} ${favorite ? 'from' : 'to'} favorites`}
              hidden={hidden}
              role="menuitemcheckbox"
              aria-checked={favorite === true}
              data-testid={`${testIdPrefix}-favorite-${option.id}`}
              onMouseDown={(event): void => event.preventDefault()}
              onClick={(event): void => {
                event.preventDefault();
                event.stopPropagation();
                onToggleFavorite();
              }}
              className={`absolute ${leadingFavorite ? 'left-0.5' : 'right-0.5'} top-1/2 -translate-y-1/2`}
            >
              <FavoriteStar filled={favorite === true} />
            </Button>
          ) : null}
        </div>
      </HoverCard>
      {billingOpen && hasSettings && !hidden ? (
        <Menu
          open
          nested
          anchorRef={billingTriggerRef}
          focusOnOpen={focusBillingOnOpen}
          placement="bottom-right"
          onOpenChange={(next): void => onBillingOpenChange?.(next)}
          closeOnSelect={false}
          aria-label={`${settingsHarnesses?.length ? 'Settings' : 'Billing'} for ${option.label}`}
          data-testid={`${testIdPrefix}-billing-menu-${option.id}`}
          className={
            billingPreference && onBillingChange && billingFallback
              ? 'w-56'
              : 'w-46'
          }
        >
          {settingsHarnesses?.length ? (
            <>
              <p className="px-2 py-1 text-xs fg-tertiary">Harness</p>
              {settingsHarnesses.map((harness) => (
                <MenuItem
                  key={harness}
                  role="menuitemradio"
                  aria-checked={currentHarness === harness}
                  data-testid={`${testIdPrefix}-settings-harness-${harness}-${option.id}`}
                  onClick={(): void => onSettingsHarness?.(harness)}
                  className="flex items-center justify-between"
                >
                  <span
                    aria-hidden="true"
                    className="flex size-4 shrink-0 items-center justify-center fg-tertiary"
                  >
                    <ModelProviderIcon provider={harness} central size="md" />
                  </span>
                  <span className="min-w-0 flex-1">
                    {harness === 'claude'
                      ? 'Claude'
                      : getModelCatalogProviderLabel(harness)}
                  </span>
                  {currentHarness === harness ? (
                    <PickerOptionCheck selected />
                  ) : null}
                </MenuItem>
              ))}
              {billingPreference && onBillingChange ? (
                <ModelSettingsSeparator />
              ) : null}
            </>
          ) : null}
          {billingPreference && onBillingChange ? (
            <>
              <p className="px-2 py-1 text-xs fg-tertiary">Usage billing</p>
              {(['subscription', 'credits'] as const).map((payment) => (
                <MenuItem
                  key={payment}
                  role="menuitemradio"
                  aria-checked={billingPreference.payment === payment}
                  data-testid={`${testIdPrefix}-billing-${payment}-${option.id}`}
                  onClick={(): void =>
                    onBillingChange({ ...billingPreference, payment })
                  }
                  className="flex items-center justify-between"
                >
                  {payment === 'subscription'
                    ? isAutoMode
                      ? 'Subscription'
                      : `${billingHarnessLabel ?? getModelCatalogProviderLabel(option.provider)} subscription`
                    : 'AI Credits'}
                  {billingPreference.payment === payment ? (
                    <PickerOptionCheck selected />
                  ) : null}
                </MenuItem>
              ))}
              {billingFallback &&
              billingPreference.payment === 'subscription' ? (
                <>
                  <ModelSettingsSeparator />
                  <MenuItem
                    role="menuitemcheckbox"
                    aria-checked={billingPreference.fallback}
                    data-testid={`${testIdPrefix}-billing-fallback-${option.id}`}
                    onClick={(): void =>
                      onBillingChange({
                        ...billingPreference,
                        fallback: !billingPreference.fallback,
                      })
                    }
                    multiline
                    className="group"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-6 whitespace-normal">
                      <span className="min-w-0 flex-1 text-pretty text-xs leading-snug">
                        Use AI Credits when limits are reached
                      </span>
                      <CompactToggleIndicator
                        checked={billingPreference.fallback}
                      />
                    </span>
                  </MenuItem>
                </>
              ) : null}
            </>
          ) : null}
        </Menu>
      ) : null}
      {tooltipVisible && !pickerChrome && rowRef.current ? (
        <HoverCard
          open
          anchorRef={rowRef}
          placement="beside-menu"
          id={tooltipId}
          role="tooltip"
          dataTestId={`${testIdPrefix}-option-detail`}
          tone="inverse"
          surfacePadding="relaxed"
          surfaceClassName="w-64 whitespace-normal"
          content={
            <Stack gap="tight">
              {lock || hasExtraCharge || hasDescription ? (
                <Stack gap="tight">
                  {lock ? (
                    <div aria-hidden="true" className="text-xs leading-snug">
                      {lock.hint}
                    </div>
                  ) : null}
                  {hasExtraCharge ? (
                    <div className="text-xs leading-snug">
                      <div>Extra charge only</div>
                      {option.extraChargeMessage ? (
                        <div className="mt-0.5 opacity-70">
                          {option.extraChargeMessage}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {hasDescription ? (
                    <div
                      data-testid={
                        uniformTestIds
                          ? `${testIdPrefix}-option-tooltip-description`
                          : `${testIdPrefix}-option-tooltip-description-${option.id}`
                      }
                      className={`text-xs leading-snug${hasExtraCharge || lock ? ' opacity-70' : ''}`}
                    >
                      {option.description}
                    </div>
                  ) : null}
                </Stack>
              ) : null}
              {contextWindowLabel ? (
                <div
                  className="text-xs leading-snug opacity-70"
                  data-testid={`${testIdPrefix}-option-context-window`}
                >
                  {contextWindowLabel} context
                </div>
              ) : null}
              {showReasonInTooltip ? (
                <div
                  className="text-xs leading-snug opacity-70"
                  data-testid={
                    uniformTestIds
                      ? undefined
                      : `${testIdPrefix}-unavailable-tooltip`
                  }
                >
                  {state.unavailableReason}
                </div>
              ) : null}
            </Stack>
          }
        />
      ) : null}
    </>
  );
}
