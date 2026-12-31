import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type Ref,
} from 'react';
import {
  ActionMenuRowStyle,
  Button,
  MenuItem,
  MenuItemIcon,
  Menu,
  PlanCopyAction,
  PlanOpenImplementationAction,
  planCopyStateFromMarkdown,
} from '@canopy/ui-shared';
import { ChatIcon, PipelineIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  ChevronDownMediumIcon,
  MoreHorizontalIcon,
  SearchIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Tooltip } from '@canopy/ui-shared';
import {
  SHARE_ACTION_LABEL,
  ShareStateGlyph,
  type ShareActionState,
} from '@canopy/ui-shared/components';

const COMPACT_WIDTH = 248;

const SHARE_NOT_SHARED_STATE: ShareActionState = {
  icon: 'lock',
  label: 'Not shared',
};

export interface PlanActionControlsProps {
  onExplore: () => void;
  onImplement: () => void;
  onPipeline: () => void;
  planContent: string;
  exploreDisabled?: boolean;
  showExplore?: boolean;
  onShare?: () => void;
  shareTitle?: string;
  shareDisabled?: boolean;
  shareBusy?: boolean;
  shareState?: ShareActionState;
  shareButtonRef?: Ref<HTMLButtonElement>;
  shareExpanded?: boolean;
  executeDisabled?: boolean;
  executeTitle?: string;
  executeEmphasis?: 'primary' | 'secondary';
  primaryAction?: 'execute' | 'open';
  openVenue?: 'chat' | 'pipeline';
  onOpen?: () => void;
  implementLabel?: string;
  dataTestIdPrefix: string;
}

export function PlanActionControls({
  onExplore,
  onImplement,
  onPipeline,
  planContent,
  exploreDisabled = false,
  showExplore = true,
  onShare,
  shareTitle,
  shareDisabled = false,
  shareBusy = false,
  shareState = SHARE_NOT_SHARED_STATE,
  shareButtonRef,
  shareExpanded = false,
  executeDisabled = false,
  executeTitle,
  executeEmphasis = 'primary',
  primaryAction = 'execute',
  openVenue,
  onOpen,
  implementLabel = 'Implement',
  dataTestIdPrefix,
}: PlanActionControlsProps): JSX.Element {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [compact, setCompact] = useState(false);

  const closeMenu = useCallback((): void => {
    setMenuOpen(false);
    triggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const target = wrapperRef.current?.parentElement;
    if (!target || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries): void => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === 'number') {
        setCompact(width < COMPACT_WIDTH);
      }
    });
    observer.observe(target);
    return (): void => {
      observer.disconnect();
    };
  }, []);

  const handleExplore = useCallback((): void => {
    if (exploreDisabled) {
      return;
    }
    onExplore();
  }, [exploreDisabled, onExplore]);

  const handleToggleMenu = useCallback((): void => {
    setMenuOpen((open) => !open);
  }, []);

  const handlePipeline = useCallback((): void => {
    if (executeDisabled) {
      return;
    }
    closeMenu();
    onPipeline();
  }, [executeDisabled, onPipeline, closeMenu]);

  const handleImplement = useCallback((): void => {
    if (executeDisabled) {
      return;
    }
    closeMenu();
    onImplement();
  }, [executeDisabled, onImplement, closeMenu]);

  const handleShare = useCallback((): void => {
    if (!shareExpanded && (shareDisabled || shareBusy)) {
      return;
    }
    onShare?.();
  }, [onShare, shareBusy, shareDisabled, shareExpanded]);

  const showOpen = primaryAction === 'open' && onOpen && openVenue;

  const executeMenu = (
    <Menu
      key={showOpen ? 'retry' : 'execute'}
      open={menuOpen}
      onOpenChange={setMenuOpen}
      anchorRef={triggerRef}
      placement="bottom-right"
      interaction="menu"
      className="min-w-40"
      data-testid={`${dataTestIdPrefix}-execute-menu`}
    >
      <ActionMenuRowStyle>
        <MenuItem
          onClick={handlePipeline}
          disabled={executeDisabled}
          data-testid={`${dataTestIdPrefix}-execute-pipeline`}
        >
          <MenuItemIcon>
            <PipelineIcon />
          </MenuItemIcon>
          {showOpen ? 'Run again as workflow' : 'Workflow'}
        </MenuItem>
        <MenuItem
          onClick={handleImplement}
          disabled={executeDisabled}
          data-testid={`${dataTestIdPrefix}-execute-implement`}
        >
          <MenuItemIcon>
            <ChatIcon />
          </MenuItemIcon>
          {showOpen ? 'Implement again in chat' : implementLabel}
        </MenuItem>
      </ActionMenuRowStyle>
    </Menu>
  );

  return (
    <div
      ref={wrapperRef}
      className="relative flex flex-wrap items-center gap-2"
    >
      {showExplore && (
        <Tooltip label="Explore" suppressed={!compact}>
          {compact ? (
            <Button
              size="compact"
              variant="secondary"
              iconOnly
              aria-label="Explore"
              onClick={handleExplore}
              disabled={exploreDisabled}
              data-testid={`${dataTestIdPrefix}-explore`}
            >
              <SearchIcon size="sm" />
            </Button>
          ) : (
            <Button
              size="compact"
              variant="secondary"
              onClick={handleExplore}
              disabled={exploreDisabled}
              data-testid={`${dataTestIdPrefix}-explore`}
            >
              <SearchIcon size="sm" />
              Explore
            </Button>
          )}
        </Tooltip>
      )}

      {onShare && (
        <Tooltip label={shareTitle ?? shareState.label}>
          <Button
            ref={shareButtonRef}
            size="compact"
            variant="secondary"
            iconOnly={compact}
            onClick={handleShare}
            disabled={!shareExpanded && (shareDisabled || shareBusy)}
            aria-label={SHARE_ACTION_LABEL}
            aria-description={shareState.label}
            aria-haspopup="dialog"
            aria-expanded={shareExpanded}
            aria-busy={shareBusy}
            data-testid={`${dataTestIdPrefix}-share`}
            data-share-state={shareState.icon}
          >
            <ShareStateGlyph icon={shareState.icon} />
            {!compact && SHARE_ACTION_LABEL}
          </Button>
        </Tooltip>
      )}
      <PlanCopyAction
        state={planCopyStateFromMarkdown(planContent)}
        appearance="control"
        compact={compact}
        dataTestId={`${dataTestIdPrefix}-copy`}
      />

      {showOpen ? (
        <>
          <PlanOpenImplementationAction
            venue={openVenue}
            onOpen={onOpen}
            compact={compact}
            dataTestIdPrefix={dataTestIdPrefix}
          />
          <Tooltip label={executeTitle ?? 'More actions'}>
            <Button
              ref={triggerRef}
              size="compact"
              variant="secondary"
              iconOnly
              aria-label="More actions"
              onClick={handleToggleMenu}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid={`${dataTestIdPrefix}-more`}
            >
              <MoreHorizontalIcon size="md" aria-hidden />
            </Button>
          </Tooltip>
        </>
      ) : (
        <Tooltip label={executeTitle} suppressed={executeTitle === undefined}>
          <Button
            ref={triggerRef}
            size="compact"
            variant={
              executeDisabled || executeEmphasis === 'secondary'
                ? 'secondary'
                : 'primary'
            }
            onClick={handleToggleMenu}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid={`${dataTestIdPrefix}-execute`}
          >
            Execute
            <ChevronDownMediumIcon
              size="sm"
              aria-hidden
              className={`shrink-0 transition-transform ${menuOpen ? 'rotate-180' : ''}`}
            />
          </Button>
        </Tooltip>
      )}

      {executeMenu}
    </div>
  );
}
