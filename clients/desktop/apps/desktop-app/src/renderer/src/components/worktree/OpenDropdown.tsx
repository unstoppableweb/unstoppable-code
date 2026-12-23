import {
  ActivityActionRow,
  ActivityCardIconAction,
  Button,
  MorphLabel,
  type MorphLabelBreakpoint,
} from '@canopy/ui-shared/components';
import { SplitButton } from '@canopy/ui-shared/primitives';
import {
  type JSX,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  Menu,
  PickerOptionCheck,
  Tooltip,
} from '@canopy/ui-shared';
import {
  CursorIcon,
  ExternalIcon,
  ChevronDownMediumIcon,
  CopyIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { DetectedApp } from '@canopy/desktop-shared/types';
import { copyTextToClipboard } from '@/lib/clipboard';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';
import { useNavigationStore } from '@/stores/navigationStore';
import { selectPreferredOpenApp } from './openInAppSelection';

interface OpenDropdownProps {
  card?: boolean;
  projectId: string;
  worktreeId: string;
  /**
   * The container width below which the label folds to the icon. The
   * default measures a `@container/prbar` ancestor (the Cowork bar); the
   * worktree top bar's trailing cluster sits outside one, so it measures the
   * whole bar (`topbar-640`, where Launch folds too).
   */
  labelBreakpoint?: MorphLabelBreakpoint;
}

function appIcon(app: DetectedApp): JSX.Element | null {
  if (app.id === 'cursor') return <CursorIcon size={16} />;
  return app.icon ? (
    <img src={app.icon} alt="" className="h-4 w-4" draggable={false} />
  ) : null;
}

export function OpenDropdown({
  projectId,
  worktreeId,
  labelBreakpoint = 'prbar-560',
  card = false,
}: OpenDropdownProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [apps, setApps] = useState<DetectedApp[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [lastAppId, setLastAppId] = useState('');
  const [disabledApps, setDisabledApps] = useState<string[]>([]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const openSettings = useNavigationStore((s) => s.openSettings);

  // Load apps and preferences on mount
  useEffect(() => {
    void window.api
      .detectApps()
      .then((detected) => {
        setApps(detected);
      })
      .catch(() => {
        setApps([]);
      })
      .finally(() => {
        setLoaded(true);
      });
    void window.api.loadPreferences().then((prefs) => {
      setLastAppId(prefs.lastOpenApp);
      setDisabledApps(prefs.disabledOpenApps);
    });
  }, []);

  // Refresh preferences each time dropdown opens
  const refreshPreferences = useCallback((): void => {
    void window.api.loadPreferences().then((prefs) => {
      setDisabledApps(prefs.disabledOpenApps);
      setLastAppId(prefs.lastOpenApp);
    });
  }, []);

  const handleOpenApp = useCallback(
    (appId: string): void => {
      setOpen(false);
      setLastAppId(appId);
      void window.api.openInApp({ projectId, worktreeId, appId });
      void window.api.savePreferences({ lastOpenApp: appId });
    },
    [projectId, worktreeId],
  );

  const handleCopyPath = useCallback((): void => {
    setOpen(false);
    void window.api
      .getWorktreePath({ projectId, worktreeId })
      .then((path) => copyTextToClipboard(path));
  }, [projectId, worktreeId]);

  const handleOpenSettings = useCallback((): void => {
    setOpen(false);
    openSettings('applications');
  }, [openSettings]);

  const visibleApps = apps.filter((a) => !disabledApps.includes(a.id));
  // The split button's icon segment: the last-used app, falling back to the
  // first visible app so the control keeps its shape before any use.
  const splitApp = selectPreferredOpenApp(apps, {
    lastOpenApp: lastAppId,
    disabledOpenApps: disabledApps,
  });

  const selectedIcon = splitApp && appIcon(splitApp);

  const toggleMenu = (): void => {
    refreshPreferences();
    setOpen((prev) => !prev);
  };
  const menuProps = {
    ref: triggerRef,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
  };

  return (
    <>
      {card ? (
        <ActivityActionRow
          icon={selectedIcon ?? <ExternalIcon />}
          label={splitApp ? `Open in ${splitApp.name}` : 'Open in…'}
          testId={splitApp ? 'activity-open-editor' : 'worktree-open-trigger'}
          onClick={splitApp ? () => handleOpenApp(splitApp.id) : toggleMenu}
          buttonProps={splitApp ? undefined : menuProps}
          actions={
            splitApp && (
              <ActivityCardIconAction
                buttonProps={menuProps}
                testId="worktree-open-trigger"
                label="Open in…"
                onClick={toggleMenu}
              >
                <ChevronDownMediumIcon />
              </ActivityCardIconAction>
            )
          }
        />
      ) : (
        <div className="electron-no-drag relative flex items-center">
          {splitApp && selectedIcon ? (
            // Icon-only in a narrow bar, so the app name has to live in a
            // tooltip.
            <SplitButton
              ref={triggerRef}
              variant="secondary"
              size="sm"
              foldsLabel
              onClick={() => handleOpenApp(splitApp.id)}
              aria-label={`Open in ${splitApp.name}`}
              tooltip={`Open in ${splitApp.name}`}
              data-testid="worktree-open-app"
              menuLabel="Open in…"
              menuTooltip="Open in…"
              menuOpen={open}
              onMenuToggle={toggleMenu}
              menuId={menuId}
              menuTestId="worktree-open-trigger"
            >
              <MorphLabel at={labelBreakpoint} gap="end">
                Open in
              </MorphLabel>
              {selectedIcon}
            </SplitButton>
          ) : (
            <Tooltip label="Open in…" suppressed={open}>
              <Button
                ref={triggerRef}
                variant="secondary"
                size="sm"
                data-testid="worktree-open-trigger"
                onClick={toggleMenu}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                aria-label="Open in…"
              >
                Open in
                <ChevronDownMediumIcon size={16} className="shrink-0" />
              </Button>
            </Tooltip>
          )}
        </div>
      )}

      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        aria-label="Open project"
        data-testid="worktree-open-menu"
        data-canopy-browser-native-overlay="true"
        className="w-34 max-w-[calc(100vw-16px)]"
      >
        {/* The action-menu rows: small text, tertiary glyphs. App icons are
            product marks and keep their own colors. */}
        <ActionMenuRowStyle>
          {!loaded ? (
            <MenuLabel>{pt(uiText.applications.detecting)}</MenuLabel>
          ) : visibleApps.length === 0 ? (
            <MenuLabel>{pt(uiText.applications.empty)}</MenuLabel>
          ) : (
            visibleApps.map((appItem) => (
              <MenuItem
                key={appItem.id}
                data-testid={`worktree-open-app-${appItem.id}`}
                className="min-w-0"
                onClick={() => handleOpenApp(appItem.id)}
              >
                <MenuItemIcon>{appIcon(appItem)}</MenuItemIcon>
                <span className="min-w-0 flex-1 truncate whitespace-nowrap">
                  {appItem.name}
                </span>
                <PickerOptionCheck selected={appItem.id === splitApp?.id} />
              </MenuItem>
            ))
          )}
          <MenuDivider />
          <MenuItem
            data-testid="worktree-open-copy-path"
            className="min-w-0"
            onClick={handleCopyPath}
          >
            <MenuItemIcon>
              <CopyIcon />
            </MenuItemIcon>
            <span className="min-w-0 flex-1 truncate whitespace-nowrap">
              Copy path
            </span>
          </MenuItem>
          <MenuItem
            data-testid="worktree-open-settings"
            className="min-w-0"
            onClick={handleOpenSettings}
          >
            <MenuItemIcon>
              <SettingsIcon />
            </MenuItemIcon>
            <span className="min-w-0 flex-1 truncate whitespace-nowrap">
              Settings
            </span>
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
