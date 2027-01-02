import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import {
  isMcpOAuthBrowserScope,
  isRemotePreviewBrowserScope,
} from '@canopy/execution-engine/types/browser';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import {
  Surface,
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  Menu,
  HeaderActionButton,
  NestedMenuFlyout,
  TextInput,
  FieldError,
  ErrorBanner,
  Notice,
} from '@canopy/ui-shared/components';
import {
  BackIcon,
  CameraIcon,
  CheckIcon,
  CodeBracketsIcon,
  ExternalIcon,
  ForwardIcon,
  GlobeIcon,
  MoonIcon,
  MoreHorizontalIcon,
  PickIcon,
  RecordIcon,
  RefreshIcon,
  StopIcon,
  SunIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { browserAddressSummary } from '@/lib/browserUrl';
import { browserProfileDisplayName } from '@/lib/browserProfileNames';
import { BrowserProfileBadge, Button } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { AUTOCAPTURE_IGNORE_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BrowserDownloadsButton } from './BrowserDownloadsButton';
import { BrowserShareButton } from './BrowserShareButton';
import { BrowserProfileMenuItems } from './BrowserProfileMenuItems';
import { useBrowserBarActions } from './useBrowserBarActions';
import { useBrowserProfileSwitch } from './useBrowserProfileSwitch';

interface BrowserAddressBarProps {
  browserId: string;
  snapshot: BrowserSessionSnapshot;
  inspectorOpen: boolean;
  errorCount: number;
  onToggleInspector: () => void;
}

export function BrowserAddressBar({
  browserId,
  snapshot,
  inspectorOpen,
  errorCount,
  onToggleInspector,
}: BrowserAddressBarProps): JSX.Element {
  const actions = useBrowserBarActions(browserId, snapshot);
  const errorId = useId();
  const profileLabelId = useId();
  const [focused, setFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileSwitch = useBrowserProfileSwitch(snapshot);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const profileBadgeRef = useRef<HTMLButtonElement | null>(null);
  const onSharedProfile =
    snapshot.profile?.selection.kind === 'named' &&
    !isBotProjectId(snapshot.projectId);
  const switchedFromBadge = useRef(false);
  useEffect(() => {
    if (onSharedProfile) return;
    setProfileOpen(false);
    if (!switchedFromBadge.current) return;
    switchedFromBadge.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) moreRef.current?.focus();
  }, [onSharedProfile]);
  const fullTools =
    !isMcpOAuthBrowserScope(snapshot.projectId, snapshot.worktreeId) &&
    !isRemotePreviewBrowserScope(snapshot.projectId);
  const externalOpen = !isRemotePreviewBrowserScope(snapshot.projectId);

  const editing =
    focused || actions.urlError !== null || actions.urlDraft !== snapshot.url;
  const summary = browserAddressSummary(snapshot.url);
  const profileName = browserProfileDisplayName(snapshot);
  const pickLabel = snapshot.pickMode
    ? 'Stop picking'
    : `Pick element for ${CHAT_UNIT_LABEL}`;
  const closeMenu = (): void => setMenuOpen(false);

  return (
    <Surface variant="section" boundary="bottom" className="shrink-0">
      <div
        data-testid="browser-bar"
        data-variant="address-bar"
        className="flex shrink-0 flex-col"
      >
        <div className="canopy-panel-toolbar flex h-11 min-w-0 items-center gap-1 px-1">
          <HeaderActionButton
            stateStyle="toolbar"
            iconOnly
            tone="neutral"
            aria-label="Back"
            data-testid="browser-back"
            disabled={!snapshot.canGoBack}
            onClick={actions.back}
          >
            <BackIcon size={16} aria-hidden="true" />
          </HeaderActionButton>
          <HeaderActionButton
            stateStyle="toolbar"
            iconOnly
            tone="neutral"
            aria-label="Forward"
            data-testid="browser-forward"
            disabled={!snapshot.canGoForward}
            onClick={actions.forward}
          >
            <ForwardIcon size={16} aria-hidden="true" />
          </HeaderActionButton>
          {actions.isLoading ? (
            <HeaderActionButton
              stateStyle="toolbar"
              iconOnly
              tone="neutral"
              aria-label="Stop loading"
              data-testid="browser-stop"
              onClick={actions.stop}
            >
              <StopIcon size={16} aria-hidden="true" />
            </HeaderActionButton>
          ) : (
            <HeaderActionButton
              stateStyle="toolbar"
              iconOnly
              tone="neutral"
              aria-label="Reload"
              data-testid="browser-refresh"
              onClick={actions.refresh}
            >
              <RefreshIcon size={16} aria-hidden="true" />
            </HeaderActionButton>
          )}

          {fullTools && onSharedProfile ? (
            <div role="none" className={`contents ${AUTOCAPTURE_IGNORE_CLASS}`}>
              <Button
                ref={profileBadgeRef}
                variant="ghost"
                size="sm"
                aria-labelledby={profileLabelId}
                aria-expanded={profileOpen}
                aria-haspopup="menu"
                data-testid="browser-profile-badge"
                onClick={(): void => setProfileOpen((current) => !current)}
                className="min-w-0 shrink"
              >
                <span
                  id={profileLabelId}
                  className={`min-w-0 ${POSTHOG_REPLAY_MASK_CLASS}`}
                >
                  <span className="sr-only">Browser profile: </span>
                  <BrowserProfileBadge
                    name={profileName}
                    color={snapshot.profileInfo?.color}
                    className="max-w-28"
                  />
                </span>
              </Button>
              <Menu
                open={profileOpen}
                onOpenChange={setProfileOpen}
                anchorRef={profileBadgeRef}
                placement="bottom-left"
                aria-label="Browser profile"
                data-testid="browser-profile-menu"
              >
                <ActionMenuRowStyle>
                  <BrowserProfileMenuItems
                    snapshot={snapshot}
                    switching={profileSwitch.switching}
                    onLateDefaultFailure={profileSwitch.setDefaultFailure}
                    onSwitch={(selection): void => {
                      switchedFromBadge.current = true;
                      profileSwitch.switchTo(selection);
                    }}
                    onDone={(): void => setProfileOpen(false)}
                  />
                </ActionMenuRowStyle>
              </Menu>
            </div>
          ) : null}
          <div className="flex min-w-0 flex-1 px-1">
            <TextInput
              ref={actions.urlInputRef}
              density="compact"
              align={editing ? 'start' : 'center'}
              data-testid="browser-url-input"
              value={editing ? actions.urlDraft : summary}
              spellCheck={false}
              placeholder={actions.urlPlaceholder}
              onFocus={(event): void => {
                setFocused(true);
                const input = event.currentTarget;
                requestAnimationFrame(() => input.select());
              }}
              onBlur={(): void => setFocused(false)}
              onChange={(event): void =>
                actions.setUrlDraft(event.target.value)
              }
              onKeyDown={actions.handleKeyDown}
              aria-label="Browser URL"
              aria-invalid={actions.urlError !== null}
              aria-describedby={actions.urlError !== null ? errorId : undefined}
              className="min-w-0"
            />
          </div>

          {fullTools && snapshot.recording ? (
            <HeaderActionButton
              stateStyle="toolbar"
              iconOnly
              tone="destructive"
              aria-label="Stop recording"
              data-testid="browser-stop-recording"
              onClick={actions.toggleRecording}
            >
              <RecordIcon size={16} aria-hidden="true" />
            </HeaderActionButton>
          ) : null}
          {fullTools ? (
            <HeaderActionButton
              stateStyle="toolbar"
              iconOnly
              tone="neutral"
              aria-label={pickLabel}
              aria-pressed={snapshot.pickMode}
              data-testid="browser-pick"
              onClick={actions.togglePick}
            >
              <PickIcon size={16} aria-hidden="true" />
            </HeaderActionButton>
          ) : null}
          {fullTools ? <BrowserDownloadsButton browserId={browserId} /> : null}
          {fullTools ? <BrowserShareButton snapshot={snapshot} /> : null}

          <span className="relative inline-flex">
            <HeaderActionButton
              stateStyle="toolbar"
              ref={moreRef}
              iconOnly
              tone="neutral"
              aria-label="More browser actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid="browser-more"
              onClick={(): void => setMenuOpen((current) => !current)}
            >
              <MoreHorizontalIcon size={16} aria-hidden="true" />
            </HeaderActionButton>
            {fullTools && errorCount > 0 && !inspectorOpen ? (
              <Dot
                tone="danger"
                data-testid="browser-more-error-dot"
                className="pointer-events-none absolute right-1 top-1"
              />
            ) : null}
          </span>
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            anchorRef={moreRef}
            placement="bottom-right"
            aria-label="More browser actions"
            data-testid="browser-more-menu"
            className="w-max min-w-45 max-w-[calc(100vw-16px)]"
          >
            <ActionMenuRowStyle>
              {fullTools ? (
                <div
                  role="none"
                  className={`contents ${AUTOCAPTURE_IGNORE_CLASS}`}
                >
                  <NestedMenuFlyout
                    label="Browser profile"
                    leading={<GlobeIcon />}
                    trailing={
                      <span
                        className={`block max-w-28 truncate ${POSTHOG_REPLAY_MASK_CLASS}`}
                      >
                        {profileName}
                      </span>
                    }
                    triggerTestId="browser-more-profile"
                    menuTestId="browser-profile-submenu"
                  >
                    <BrowserProfileMenuItems
                      snapshot={snapshot}
                      switching={profileSwitch.switching}
                      onLateDefaultFailure={profileSwitch.setDefaultFailure}
                      onSwitch={profileSwitch.switchTo}
                      onDone={closeMenu}
                    />
                  </NestedMenuFlyout>
                </div>
              ) : null}
              {externalOpen ? (
                <>
                  <MenuItem
                    data-testid="browser-more-open-external"
                    disabled={!actions.canOpenExternally}
                    onClick={(): void => {
                      closeMenu();
                      actions.openExternally();
                    }}
                  >
                    <MenuItemIcon>
                      <ExternalIcon />
                    </MenuItemIcon>
                    <span className="min-w-0 flex-1 truncate">
                      Open in external browser
                    </span>
                  </MenuItem>
                  <MenuDivider />
                </>
              ) : null}
              <NestedMenuFlyout
                label="Appearance"
                leading={
                  snapshot.themeMode === 'dark' ? (
                    <MoonIcon size={16} />
                  ) : (
                    <SunIcon size={16} />
                  )
                }
                triggerTestId="browser-more-appearance"
                menuTestId="browser-appearance-submenu"
              >
                {(
                  [
                    ['system', 'System'],
                    ['light', 'Light'],
                    ['dark', 'Dark'],
                  ] as const
                ).map(([mode, label]) => (
                  <MenuItem
                    key={mode}
                    role="menuitemradio"
                    aria-checked={snapshot.themeMode === mode}
                    data-testid={`browser-theme-${mode}`}
                    onClick={(): void => {
                      closeMenu();
                      actions.setTheme(mode);
                    }}
                  >
                    <MenuItemIcon tone="secondary">
                      {snapshot.themeMode === mode ? (
                        <CheckIcon size={16} />
                      ) : null}
                    </MenuItemIcon>
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                  </MenuItem>
                ))}
              </NestedMenuFlyout>
              {fullTools ? (
                <>
                  <MenuDivider />
                  <MenuItem
                    data-testid="browser-more-record"
                    onClick={(): void => {
                      closeMenu();
                      actions.toggleRecording();
                    }}
                  >
                    <MenuItemIcon
                      tone={snapshot.recording ? 'destructive' : undefined}
                    >
                      <RecordIcon />
                    </MenuItemIcon>
                    <span className="min-w-0 flex-1 truncate">
                      {snapshot.recording ? 'Stop recording' : 'Record actions'}
                    </span>
                  </MenuItem>
                  <MenuItem
                    data-testid="browser-more-screenshot"
                    onClick={(): void => {
                      closeMenu();
                      actions.screenshot();
                    }}
                  >
                    <MenuItemIcon>
                      <CameraIcon />
                    </MenuItemIcon>
                    <span className="min-w-0 flex-1 truncate">
                      Take screenshot
                    </span>
                  </MenuItem>
                  <MenuDivider />
                  <MenuItem
                    data-testid="browser-more-details"
                    onClick={(): void => {
                      closeMenu();
                      onToggleInspector();
                    }}
                  >
                    <MenuItemIcon>
                      <CodeBracketsIcon />
                    </MenuItemIcon>
                    <span className="min-w-0 flex-1 truncate">
                      {inspectorOpen
                        ? 'Hide console and network'
                        : 'Console and network'}
                    </span>
                    {errorCount > 0 ? (
                      <div className="pl-3 empty:hidden">
                        <MenuItemTrailing tone="destructive">
                          {errorCount > 99 ? '99+' : errorCount}{' '}
                          {errorCount === 1 ? 'error' : 'errors'}
                        </MenuItemTrailing>
                      </div>
                    ) : null}
                  </MenuItem>
                </>
              ) : null}
            </ActionMenuRowStyle>
          </Menu>
        </div>
        {actions.urlError !== null && (
          <div className="px-3 pb-1.5">
            <FieldError id={errorId}>{actions.urlError}</FieldError>
          </div>
        )}
        {profileSwitch.outcome?.kind === 'notice' && (
          <div className="px-3 pb-1.5">
            <Notice
              intent="neutral"
              data-testid="browser-profile-switch-notice"
              onDismiss={profileSwitch.dismissOutcome}
            >
              {profileSwitch.outcome.message}
            </Notice>
          </div>
        )}
        {profileSwitch.outcome?.kind === 'failure' && (
          <div className="px-3 pb-1.5">
            <ErrorBanner
              errorSource="browser-profile-switch"
              className=""
              testId="browser-profile-switch-error"
              error={profileSwitch.outcome.failure.error}
              details={profileSwitch.outcome.failure.details}
              onDismiss={profileSwitch.dismissOutcome}
            />
          </div>
        )}
        {profileSwitch.defaultFailure !== null && (
          <div className="px-3 pb-1.5">
            <ErrorBanner
              errorSource="browser-profile-default"
              className=""
              testId="browser-profile-default-error"
              error={profileSwitch.defaultFailure.error}
              details={profileSwitch.defaultFailure.details}
              onDismiss={(): void => profileSwitch.setDefaultFailure(null)}
            />
          </div>
        )}
        {actions.externalOpenFailure !== null && (
          <div className="px-3 pb-1.5">
            <ErrorBanner
              errorSource="browser-open-external"
              className=""
              testId="browser-open-external-error"
              error={actions.externalOpenFailure.error}
              details={actions.externalOpenFailure.details}
              onDismiss={actions.dismissExternalOpenFailure}
            />
          </div>
        )}
      </div>
    </Surface>
  );
}
