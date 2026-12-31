import { Surface } from '@canopy/ui-shared/components';
import {
  isValidElement,
  useContext,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ActivityActionCardButton,
  ActivityCardActionContext,
  type CollapsedIconColor as SharedCollapsedIconColor,
  Divider,
  HeaderActionButton,
  HeaderActionIconStyleContext,
  type HeaderActionButtonTone,
  PanelSection as SharedPanelSection,
  PanelSectionHeaderActionSlotContext,
  type PanelSectionHeaderProps,
  type SpaceRole,
} from '@canopy/ui-shared/components';
import { useSortableDragHandle } from './sortable-section-context';
import { useActivitySectionChrome } from './section-chrome-context';

export type CollapsedIconColor = SharedCollapsedIconColor;

interface PanelSectionProps {
  icon: JSX.Element;
  title: string;
  subtitle?: ReactNode;
  subtitleGap?: SpaceRole;
  children?: ReactNode;
  headerAction?: ReactNode;
  collapsedIconColor?: CollapsedIconColor;
  defaultCollapsed?: boolean;
  hasExpandableContent?: boolean;
  actionOnlyLabel?: string;
  actionOnlyCard?: boolean;
  showBodyWithActionCard?: boolean;
  actionOnlyCardProps?: ButtonHTMLAttributes<HTMLButtonElement>;
  framelessBody?: 'scroll' | 'flex';
}

interface BodyOnlyHeaderActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly iconOnly?: boolean;
  readonly size?: string;
  readonly tone?: HeaderActionButtonTone;
  readonly tooltipLabel?: ReactNode;
  readonly variant?: string;
}

interface ForwardedBodyOnlyHeaderActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly tone?: HeaderActionButtonTone;
  readonly tooltipLabel?: ReactNode;
}

function getBodyOnlyActionButtonProps(
  headerAction: ReactNode,
): ForwardedBodyOnlyHeaderActionProps | null {
  if (!isValidElement<BodyOnlyHeaderActionProps>(headerAction)) return null;

  const {
    children: _children,
    className: _className,
    iconOnly: _iconOnly,
    size: _size,
    variant: _variant,
    ...buttonProps
  } = headerAction.props;
  void _children;
  void _className;
  void _iconOnly;
  void _size;
  void _variant;
  return buttonProps;
}

export function PanelSection({
  icon,
  title,
  subtitle,
  subtitleGap,
  children,
  headerAction,
  collapsedIconColor = 'muted',
  defaultCollapsed = false,
  hasExpandableContent = true,
  actionOnlyLabel,
  actionOnlyCard = false,
  showBodyWithActionCard = false,
  actionOnlyCardProps,
  framelessBody = 'scroll',
}: PanelSectionProps): JSX.Element {
  const chrome = useActivitySectionChrome();
  const dragHandle = useSortableDragHandle();
  const headerActionSlot = useContext(PanelSectionHeaderActionSlotContext);
  const inActivityCard = useContext(ActivityCardActionContext) !== null;

  if (chrome === 'body-only') {
    const actionOnly = !hasExpandableContent;
    const forwardedActionProps = getBodyOnlyActionButtonProps(headerAction);
    if (
      actionOnly &&
      actionOnlyCard &&
      actionOnlyLabel !== undefined &&
      forwardedActionProps !== null
    ) {
      const {
        tone: _tone,
        tooltipLabel: _tooltipLabel,
        ...actionButtonProps
      } = forwardedActionProps;
      void _tone;
      void _tooltipLabel;
      if (inActivityCard) {
        return (
          <>
            <ActivityActionCardButton
              {...actionButtonProps}
              {...actionOnlyCardProps}
              icon={icon}
              label={actionOnlyLabel}
            />
            <div data-testid="action-card-body" className="hidden">
              {children}
            </div>
          </>
        );
      }
      return (
        <Surface
          variant={showBodyWithActionCard ? 'elevated' : 'section'}
          className={showBodyWithActionCard ? 'overflow-hidden' : undefined}
          data-testid="action-card-container"
        >
          <div
            className={
              showBodyWithActionCard ? 'w-full focus-rings-inset' : 'w-full'
            }
            data-testid="body-only-section-action-card"
          >
            <ActivityActionCardButton
              {...actionButtonProps}
              {...actionOnlyCardProps}
              icon={icon}
              label={actionOnlyLabel}
              attached={showBodyWithActionCard}
            />
          </div>
          {showBodyWithActionCard && (
            <Divider aria-hidden data-testid="action-card-divider" />
          )}
          <div
            data-testid="action-card-body"
            className={showBodyWithActionCard ? 'p-3' : 'hidden'}
          >
            {children}
          </div>
        </Surface>
      );
    }
    let resolvedHeaderAction = headerAction;
    if (
      actionOnly &&
      actionOnlyLabel !== undefined &&
      forwardedActionProps !== null
    ) {
      resolvedHeaderAction = (
        <HeaderActionButton {...forwardedActionProps}>
          {actionOnlyLabel}
        </HeaderActionButton>
      );
    }
    if (inActivityCard) {
      return (
        <>
          {!actionOnly && children}
          <HeaderActionIconStyleContext.Provider value="row">
            {resolvedHeaderAction}
          </HeaderActionIconStyleContext.Provider>
        </>
      );
    }
    const stopPropagation = (event: { stopPropagation: () => void }): void => {
      event.stopPropagation();
    };
    let liftedHeaderAction: ReactNode = null;
    if (resolvedHeaderAction != null && headerActionSlot !== null) {
      liftedHeaderAction = createPortal(
        <div
          data-testid="body-only-section-header-action"
          className="flex items-center"
          onClick={stopPropagation}
          onKeyDown={stopPropagation}
          onPointerDown={stopPropagation}
          role="presentation"
        >
          {resolvedHeaderAction}
        </div>,
        headerActionSlot,
      );
    } else if (resolvedHeaderAction != null) {
      liftedHeaderAction = (
        <div
          data-testid="body-only-section-header-action"
          className="absolute right-3 top-2 z-10 flex items-center"
        >
          {resolvedHeaderAction}
        </div>
      );
    }
    return (
      <>
        {liftedHeaderAction}
        {!actionOnly && children}
      </>
    );
  }

  if (chrome === 'frameless') {
    const showHeader = subtitle != null || headerAction != null;
    const bodyBase =
      framelessBody === 'flex'
        ? 'flex min-h-0 flex-1 flex-col px-3 pb-3'
        : 'min-h-0 flex-1 overflow-y-auto px-3 pb-3';
    return (
      <section
        data-activity-chrome="frameless"
        className="flex h-full min-h-0 flex-col"
      >
        {showHeader && (
          <div
            data-testid="frameless-section-header"
            className="flex shrink-0 items-center justify-between gap-2 px-3 pb-2 pt-3"
          >
            <div className="min-w-0 flex-1 text-2xs fg-secondary">
              {subtitle}
            </div>
            {headerAction != null && (
              <div className="shrink-0">{headerAction}</div>
            )}
          </div>
        )}
        <div
          data-testid="frameless-section-body"
          className={showHeader ? bodyBase : `${bodyBase} pt-3`}
        >
          {children}
        </div>
      </section>
    );
  }
  const headerProps: PanelSectionHeaderProps | undefined = dragHandle
    ? { ...dragHandle.attributes, ...dragHandle.listeners }
    : undefined;
  return (
    <SharedPanelSection
      icon={icon}
      title={title}
      subtitle={subtitle}
      subtitleGap={subtitleGap}
      headerAction={headerAction}
      collapsedIconColor={collapsedIconColor}
      defaultCollapsed={defaultCollapsed}
      headerProps={headerProps}
    >
      {children}
    </SharedPanelSection>
  );
}
