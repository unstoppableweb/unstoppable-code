import { TextLink } from '../primitives/TextLink';
import {
  CAPABILITY_TILE_CELL_CLASS,
  ROW_TRIGGER_CLASS,
  TRIGGER_CLASS,
} from '../primitives/control-button-shared';
export { CAPABILITY_TILE_CELL_CLASS } from '../primitives/control-button-shared';
import { ControlButton } from '../primitives/Button';
import {
  createContext,
  memo,
  useContext,
  type JSX,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { AgentIcon } from '../icons/AgentIcon';
import { ArrowUpRightIcon, type AppIcon } from '../icons/AppIcons';
import { AutomationsIcon } from '../icons/AutomationsIcon';
import { FolderIcon } from '../icons/FolderIcon';
import { McpServerIcon } from '../icons/McpServerIcon';
import { PipelineIcon } from '../icons/PipelineIcon';
import { PluginsIcon } from '../icons/PluginsIcon';
import { SkillIcon } from '../icons/SkillIcon';
import { HoverCard, type HoverCardTriggerProps } from '../primitives/HoverCard';
import { StatusGlyph } from '../primitives/StatusGlyph';
import { StepRow } from './chat/StepRow';
import {
  capabilityTileStatusText,
  type CapabilityTileIconKind,
  type CapabilityTileModel,
  type CapabilityTileState,
  type CapabilityTileTone,
} from './capability-tile-model';

export type CapabilityTileAction =
  | {
      kind: 'link';
      href: string;
      external?: boolean;
      onNavigate?: (href: string) => void;
    }
  | { kind: 'action'; onActivate: () => void }
  | { kind: 'none'; hint?: string };

export interface CapabilityTileProps {
  model: CapabilityTileModel;
  action: CapabilityTileAction;
  testId: string;
  wrapTrigger?: (trigger: ReactElement<HoverCardTriggerProps>) => ReactNode;
  accessory?: ReactNode;
  statusTooltip?: boolean;
}

const ICONS: Record<CapabilityTileIconKind, AppIcon> = {
  pipeline: PipelineIcon,
  skill: SkillIcon,
  automation: AutomationsIcon,
  agent: AgentIcon,
  plugin: PluginsIcon,
  'mcp-server': McpServerIcon,
  collection: FolderIcon,
};

const TONE_INK: Record<CapabilityTileTone, string> = {
  success: 'fg-success-strong',
  info: 'fg-info',
  warning: 'fg-warning-strong',
  danger: 'fg-destructive-strong',
  muted: 'fg-secondary',
};

export type CapabilityTileLayout = 'tile' | 'row';

const CapabilityTileLayoutContext = createContext<CapabilityTileLayout>('tile');

export function useCapabilityTileLayout(): CapabilityTileLayout {
  return useContext(CapabilityTileLayoutContext);
}

export function CapabilityTileLayoutProvider({
  layout,
  children,
}: {
  readonly layout: CapabilityTileLayout;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <CapabilityTileLayoutContext.Provider value={layout}>
      {children}
    </CapabilityTileLayoutContext.Provider>
  );
}

function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function accessibleName(
  model: CapabilityTileModel,
  hint: string | undefined,
): string {
  return [
    model.name,
    model.kindLabel,
    model.operationLabel,
    model.state ? capabilityTileStatusText(model.state) : undefined,
    model.external ? 'External' : undefined,
    model.removedNote,
    hint,
  ]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(', ');
}

function TileStateGlyph({
  state,
  glyph,
  tooltip,
}: {
  state: CapabilityTileState;
  glyph: NonNullable<CapabilityTileState['glyph']>;
  tooltip: boolean;
}): JSX.Element {
  const statusText = capabilityTileStatusText(state);
  const trigger = (
    <span
      className="inline-flex"
      role="img"
      aria-label={statusText}
      data-testid="capability-tile-state"
    >
      <StatusGlyph state={glyph} size={14} />
    </span>
  );
  return (
    <span className="ml-auto flex h-5 shrink-0 items-center self-start pl-2">
      {tooltip ? (
        <HoverCard
          surfaceClassName="w-max"
          surfacePadding="relaxed"
          content={<div className="text-xs fg-primary">{statusText}</div>}
        >
          {trigger}
        </HoverCard>
      ) : (
        trigger
      )}
    </span>
  );
}

function TileBody({
  model,
  padForAccessory,
  statusTooltip,
}: {
  model: CapabilityTileModel;
  padForAccessory: boolean;
  statusTooltip: boolean;
}): JSX.Element {
  const Icon = ICONS[model.iconKind];
  const detail = [
    model.kindPhrase,
    model.sourceLabel,
    model.changeSummary ?? model.summary,
  ]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(' · ');
  return (
    <>
      <span className="flex min-w-0 gap-2">
        <span
          className="flex h-5 shrink-0 items-center fg-secondary"
          aria-hidden="true"
        >
          <Icon size="sm" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span
            className={`flex min-w-0 items-baseline gap-1${padForAccessory ? ' pr-7' : ''}`}
          >
            <span className="min-w-0 wrap-anywhere text-pretty text-s font-medium fg-primary">
              {model.name}
            </span>
            {model.external ? (
              <span
                className="flex h-5 shrink-0 items-center self-start fg-secondary"
                aria-hidden="true"
              >
                <ArrowUpRightIcon size="sm" />
              </span>
            ) : null}
            {model.state?.glyph ? (
              <TileStateGlyph
                state={model.state}
                glyph={model.state.glyph}
                tooltip={statusTooltip}
              />
            ) : model.state ? (
              <span
                className={`ml-auto shrink-0 pl-2 text-xs ${TONE_INK[model.state.tone]}`}
                data-testid="capability-tile-state"
              >
                {model.state.label}
              </span>
            ) : null}
          </span>
          <span className="block wrap-anywhere text-pretty text-xs fg-tertiary">
            {detail}
          </span>
        </span>
      </span>
      {model.reason || model.removedNote ? (
        <span className="mt-auto flex flex-col gap-2 pt-2.75 pl-5.5 supports-[grid-template-rows:subgrid]:mt-0">
          <span className="block border-t" aria-hidden="true" />
          <span className="flex flex-col gap-0.5">
            {model.reason ? (
              <span className="block wrap-anywhere text-pretty text-xs fg-secondary">
                {model.reason}
              </span>
            ) : null}
            {model.removedNote ? (
              <span className="block wrap-anywhere text-pretty text-xs fg-tertiary">
                {model.removedNote}
              </span>
            ) : null}
          </span>
        </span>
      ) : null}
    </>
  );
}

function RowBody({
  model,
  statusTooltip,
}: {
  model: CapabilityTileModel;
  statusTooltip: boolean;
}): JSX.Element {
  const Icon = ICONS[model.iconKind];
  const detail = [
    model.kindPhrase,
    model.sourceLabel,
    model.changeSummary ?? model.summary,
    model.reason,
    model.removedNote,
  ]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(' · ');
  return (
    <StepRow
      step
      icon={<Icon size="sm" />}
      label={model.name}
      detail={detail === '' ? undefined : `· ${detail}`}
      extent="fill"
      trailing={
        <>
          {model.external ? (
            <span className="flex shrink-0 fg-tertiary" aria-hidden="true">
              <ArrowUpRightIcon size="sm" />
            </span>
          ) : null}
          {model.state?.glyph ? (
            <TileStateGlyph
              state={model.state}
              glyph={model.state.glyph}
              tooltip={statusTooltip}
            />
          ) : model.state ? (
            <span
              className={`ml-auto shrink-0 pl-2 text-xs ${TONE_INK[model.state.tone]}`}
              data-testid="capability-tile-state"
            >
              {model.state.label}
            </span>
          ) : null}
        </>
      }
    />
  );
}

export const CapabilityTile = memo(function CapabilityTile({
  model,
  action: requestedAction,
  testId,
  wrapTrigger,
  accessory,
  statusTooltip = true,
}: CapabilityTileProps): JSX.Element {
  const action: CapabilityTileAction = model.removed
    ? { kind: 'none' }
    : requestedAction;
  const hint = action.kind === 'none' ? action.hint : undefined;
  const label = accessibleName(model, hint);
  const padForAccessory = Boolean(accessory);
  const row = useContext(CapabilityTileLayoutContext) === 'row';
  const body = row ? (
    <RowBody model={model} statusTooltip={statusTooltip} />
  ) : (
    <TileBody
      model={model}
      padForAccessory={padForAccessory}
      statusTooltip={statusTooltip}
    />
  );
  const staticClass = row ? ROW_TRIGGER_CLASS : TRIGGER_CLASS;
  let trigger: ReactElement<HoverCardTriggerProps>;
  if (action.kind === 'link') {
    const { href, onNavigate } = action;
    trigger = (
      <TextLink
        href={href}
        aria-label={label}
        onClick={
          onNavigate && !action.external
            ? (event): void => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                onNavigate(href);
              }
            : undefined
        }
        variant="capability"
        row={row}
        target={undefined}
        rel={undefined}
        data-testid={testId}
        {...(action.external
          ? { target: '_blank', rel: 'noopener noreferrer' }
          : {})}
      >
        {body}
      </TextLink>
    );
  } else if (action.kind === 'action') {
    trigger = (
      <ControlButton
        type="button"
        aria-label={label}
        onClick={action.onActivate}
        onKeyDown={(event): void => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          action.onActivate();
        }}
        presentation="capability-trigger"
        appearance={{ layout: row ? 'row' : 'tile' }}
        data-testid={testId}
      >
        {body}
      </ControlButton>
    );
  } else {
    trigger = (
      <div
        role="group"
        aria-label={label}
        className={`${staticClass}${model.removed ? ' opacity-70' : ''}`}
        data-testid={testId}
        data-unavailable={model.removed ? 'true' : undefined}
      >
        {body}
      </div>
    );
  }
  if (row) {
    return (
      <div
        className="relative flex min-w-0 items-center gap-1"
        data-capability-tile=""
        data-capability-tile-layout="row"
      >
        {wrapTrigger ? wrapTrigger(trigger) : trigger}
        {accessory ? (
          <div className="shrink-0" data-capability-tile-accessory="">
            {accessory}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div
      className={`relative min-w-0 ${CAPABILITY_TILE_CELL_CLASS}`}
      data-capability-tile=""
    >
      {wrapTrigger ? wrapTrigger(trigger) : trigger}
      {accessory ? (
        <div
          className="absolute right-2.5 top-2.5 [&_button]:rounded-full"
          data-capability-tile-accessory=""
        >
          {accessory}
        </div>
      ) : null}
    </div>
  );
});
