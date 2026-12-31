import { ControlButton } from '../primitives/Button';

import type { CSSProperties, JSX, ReactNode, Ref } from 'react';
import {
  ChatComposerOverflowMenu,
  type ChatComposerOverflowMenuProps,
} from './ChatComposerOverflowMenu';
import { FoldReveal } from './FoldReveal';
import { Tooltip } from '../primitives/Tooltip';
import type { ChatComposerToolbarChipActiveTone } from '../primitives/control-button-shared';
export type { ChatComposerToolbarChipActiveTone } from '../primitives/control-button-shared';

export interface ChatComposerToolbarChipConfig {
  buttonRef?: Ref<HTMLButtonElement>;
  variant?: 'chip' | 'capsule';
  icon: ReactNode;
  label?: string;
  labelRef?: Ref<HTMLSpanElement>;
  trailing?: ReactNode;
  active?: boolean;
  activeTone?: ChatComposerToolbarChipActiveTone;
  activeStyle?: CSSProperties;
  disabled?: boolean;
  onClick?: () => void;
  title?: string;
  tooltipDelay?: 'none' | 'long';
  ariaLabel: string;
  ariaPressed?: boolean;
  ariaHasPopup?: boolean | 'menu' | 'listbox' | 'tree' | 'grid' | 'dialog';
  ariaExpanded?: boolean;
  ariaControls?: string;
  labelClassName?: string;
  labelCollapsed?: boolean;
  'aria-describedby'?: string;
  dataTestId?: string;
}

export interface ChatComposerToolbarProps {
  measureInline?: boolean;
  capsuleLayout?: boolean;
  compact?: boolean;
  overflowMenu?: ChatComposerOverflowMenuProps;
  inline?: boolean;
  dataTestId?: string;
  rowRef?: Ref<HTMLDivElement>;
  leftRailRef?: Ref<HTMLDivElement>;
  overflowLeftSlot?: ReactNode;
  overflowRightSlot?: ReactNode;

  leadingSlot?: ReactNode;

  directorySlot?: ReactNode;
  plugins?: ChatComposerToolbarChipConfig;
  pluginsSlot?: ReactNode;
  model?: ChatComposerToolbarChipConfig;
  modelSlot?: ReactNode;
  approvalModeSlot?: ReactNode;
  planMode?: ChatComposerToolbarChipConfig;
  scheduledSendSlot?: ReactNode;
  watchersSlot?: ReactNode;
  fastMode?: ChatComposerToolbarChipConfig;
  thinking?: ChatComposerToolbarChipConfig;
  thinkingSlot?: ReactNode;
  usageSlot?: ReactNode;

  terminalLabelSlot?: ReactNode;
  attachSlot?: ReactNode;
  voiceSlot?: ReactNode;
  commandsSlot?: ReactNode;
  shareSlot?: ReactNode;
  scheduleSlot?: ReactNode;
  interfaceToggleSlot?: ReactNode;
  trailingSlot?: ReactNode;
}

export function ChatComposerToolbar({
  measureInline = false,
  capsuleLayout = false,
  compact = false,
  inline = false,
  overflowMenu,
  dataTestId,
  rowRef,
  leftRailRef,
  overflowLeftSlot,
  overflowRightSlot,
  leadingSlot,
  directorySlot,
  plugins,
  pluginsSlot,
  model,
  modelSlot,
  approvalModeSlot,
  planMode,
  scheduledSendSlot,
  watchersSlot,
  fastMode,
  thinking,
  thinkingSlot,
  usageSlot,
  terminalLabelSlot,
  attachSlot,
  voiceSlot,
  commandsSlot,
  shareSlot,
  scheduleSlot,
  interfaceToggleSlot,
  trailingSlot,
}: ChatComposerToolbarProps): JSX.Element {
  const railContents = (
    <>
      {directorySlot}
      {pluginsSlot !== undefined ? (
        pluginsSlot
      ) : plugins ? (
        <ChatComposerToolbarChip {...plugins} />
      ) : null}
      {modelSlot !== undefined ? (
        modelSlot
      ) : model ? (
        <ChatComposerToolbarChip {...model} />
      ) : null}
      {approvalModeSlot}
      {planMode ? <ChatComposerToolbarChip {...planMode} /> : null}
      {scheduledSendSlot}
      {watchersSlot}
      {fastMode ? <ChatComposerToolbarChip {...fastMode} /> : null}
      {thinkingSlot !== undefined ? (
        thinkingSlot
      ) : thinking ? (
        <ChatComposerToolbarChip {...thinking} />
      ) : null}
      {capsuleLayout && !compact && usageSlot ? (
        <div className="shrink-0 pl-1">{usageSlot}</div>
      ) : !capsuleLayout ? (
        usageSlot
      ) : null}
    </>
  );

  const innerRailClassName = inline
    ? 'scrollbar-hide order-2 flex shrink-0 items-center gap-2 empty:hidden'
    : capsuleLayout
      ? 'scrollbar-hide -m-1 flex min-w-0 flex-1 flex-wrap items-center overflow-hidden p-1 gap-2'
      : `scrollbar-hide -m-1 flex min-w-0 flex-1 items-center overflow-x-auto p-1 ${
          compact ? 'basis-full gap-1 sm:basis-0' : 'gap-3'
        }`;

  const leftRail =
    leftRailRef || overflowLeftSlot || overflowRightSlot ? (
      <div className="relative flex min-w-0 flex-1 items-center">
        {overflowLeftSlot}
        <div
          ref={leftRailRef}
          data-composer-toolbar-rail
          data-composer-inline-rail={measureInline || undefined}
          className={innerRailClassName}
        >
          {railContents}
        </div>
        {overflowRightSlot}
      </div>
    ) : (
      <div
        data-composer-toolbar-rail
        data-composer-inline-rail={measureInline || undefined}
        className={innerRailClassName}
      >
        {railContents}
      </div>
    );

  const outerRowClassName = inline
    ? 'contents'
    : overflowMenu
      ? 'flex items-center justify-between pb-2.5 flex-nowrap gap-1 px-2'
      : capsuleLayout
        ? 'flex items-end justify-between gap-2 p-2 flex-nowrap'
        : `flex items-center justify-between pb-2.5 ${
            compact ? 'flex-wrap gap-1 px-2' : 'gap-2 px-3'
          }`;
  const rightClusterClassName = inline
    ? 'order-4 flex shrink-0 items-center gap-2'
    : overflowMenu
      ? 'flex shrink-0 items-center gap-1 ml-auto'
      : capsuleLayout
        ? 'flex shrink-0 items-center gap-2'
        : `flex shrink-0 items-center gap-1.5 ${compact ? 'ml-auto' : ''}`;

  return (
    <div ref={rowRef} data-testid={dataTestId} className={outerRowClassName}>
      {leadingSlot}
      {leftRail}
      {overflowMenu ? <ChatComposerOverflowMenu {...overflowMenu} /> : null}
      <div
        data-composer-inline-fixed={measureInline || undefined}
        className={rightClusterClassName}
      >
        {terminalLabelSlot}
        {attachSlot}
        {voiceSlot}
        {commandsSlot}
        {shareSlot}
        {scheduleSlot}
        {interfaceToggleSlot}
        {trailingSlot}
      </div>
    </div>
  );
}

export { CAPSULE_TOUCH_FLOOR_CLASS } from '../primitives/control-button-shared';

export function ChatComposerToolbarChip({
  buttonRef,
  variant = 'chip',
  icon,
  label,
  labelRef,
  trailing,
  active = false,
  activeTone = 'default',
  activeStyle,
  disabled = false,
  onClick,
  title,
  tooltipDelay,
  ariaLabel,
  ariaPressed,
  ariaHasPopup,
  ariaExpanded,
  ariaControls,
  labelClassName,
  labelCollapsed,
  'aria-describedby': ariaDescribedBy,
  dataTestId,
}: ChatComposerToolbarChipConfig): JSX.Element {
  const foldable = variant === 'capsule' && labelCollapsed !== undefined;

  const button = (
    <ControlButton
      ref={buttonRef}
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      aria-haspopup={ariaHasPopup}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      aria-describedby={ariaDescribedBy}
      data-testid={dataTestId}
      style={active ? activeStyle : undefined}
      presentation="composer-toolbar-chip"
      appearance={{
        variant,
        foldable,
        labelled: !!(label || trailing),
        active: !!active,
        activeTone,
      }}
    >
      {icon}
      {label && foldable ? (
        <FoldReveal open={!labelCollapsed}>
          <span
            ref={labelRef}
            className={`block pl-1.5 pr-0.5 ${labelClassName ?? ''}`}
          >
            {label}
          </span>
        </FoldReveal>
      ) : (
        label && (
          <span ref={labelRef} className={labelClassName}>
            {label}
          </span>
        )
      )}
      {trailing}
    </ControlButton>
  );

  if (!title) {
    return button;
  }
  return (
    <Tooltip label={title} delay={tooltipDelay}>
      {button}
    </Tooltip>
  );
}
