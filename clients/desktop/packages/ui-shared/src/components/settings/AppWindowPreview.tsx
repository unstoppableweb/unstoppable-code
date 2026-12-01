'use client';

import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import type { ChatDetail } from '@canopy/protocol/chat-detail';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import {
  AppAdvisorIcon,
  BackIcon,
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronRightMediumIcon,
  ChipSimpleIcon,
  CopyIcon,
  CustomizeIcon,
  EditBigIcon,
  FeedIcon,
  FileIcon,
  ForkSplitIcon,
  ForwardIcon,
  Minus,
  MoreHorizontalIcon,
  PencilIcon,
  PersonIcon,
  PlusIcon,
  SearchIcon,
  SidebarIcon,
  StopIcon,
  TerminalIcon,
  WorkflowsIcon,
  X,
} from '../../icons/AppIcons';
import { Button, ControlButton } from '../../primitives/Button';
import { PanelFillChatTabGlyph } from '../panels/PanelTabBar';
import { MacWindowControls } from '../MacWindowControls';
import { ProjectAvatarBadge } from '../ProjectAvatarBadge';
import { SETTINGS_GROUP_SURFACE_CLASS } from './SettingsCard';

/** Whose window controls the preview draws, and on which side. */
export type AppWindowPreviewPlatform = 'mac' | 'windows' | 'linux';

export interface AppWindowPreviewProps {
  /** The operating system the app runs on: it sets the window's controls. */
  readonly platform: AppWindowPreviewPlatform;
  /** The interface scale in percent; the drawn app grows and shrinks with it. */
  readonly scale: number;
  /** How much of an agent's work the drawn chat shows. */
  readonly chatDetail: ChatDetail;
  /**
   * The host's own window, copied live (its real sidebar and page), in
   * place of the built-in drawing. The host supplies the copy; the frame
   * around it, the system's controls and the scaling stay here. Without it
   * the built-in drawing shows.
   */
  readonly mirror?: ReactNode;
  /**
   * Draw the picture twice, its leading half in the light mode and its
   * trailing half in the dark one, for a color mode that follows the system
   * (Daniil, 2026-11-26). The host gives each half the attributes that scope
   * that mode's tokens to it (`data-color-scope`, and its theme's): which
   * themes a host ships is the host's to say.
   */
  readonly split?: {
    readonly scope: (
      mode: AppWindowPreviewMode,
    ) => Readonly<Record<string, string>>;
  };
}

/** A color mode one half of a split preview is drawn in. */
export type AppWindowPreviewMode = 'light' | 'dark';

/** The halves of a split preview, in reading order, and what each shows. */
const SPLIT_HALVES: readonly {
  readonly mode: AppWindowPreviewMode;
  readonly clipPath: string;
}[] = [
  { mode: 'light', clipPath: 'inset(0 50% 0 0)' },
  { mode: 'dark', clipPath: 'inset(0 0 0 50%)' },
];

/**
 * The window is drawn at a real window's size, with the app's own row
 * heights, text sizes and icons, then shown at this share of it, large
 * enough to read. It stands on a panel of its own and runs off the panel's
 * bottom edge, so the picture shows the top of the app: the window's
 * controls, the sidebar and the start of a chat.
 */
const WINDOW_WIDTH_PX = 960;
const WINDOW_HEIGHT_PX = 600;
const PREVIEW_SCALE = 0.6;

/**
 * A mirrored window is laid out at this width at 100% interface scale, and
 * narrower as the scale grows, as a real window fits less at a larger
 * scale.
 */
const MIRROR_WIDTH_PX = 900;
const FRAME_WIDTH_PX = WINDOW_WIDTH_PX * PREVIEW_SCALE;
/**
 * How wide a mirrored window shows. Narrower than the drawing: the whole
 * window shows, down to the composer, so its height is what has to fit the
 * panel.
 */
const MIRROR_FRAME_WIDTH_PX = 440;
/** A mirrored window's height for its width: a small window, 900 by 612. */
const MIRROR_ASPECT = 0.68;
/**
 * The space over a mirrored window. The window stands on the panel's bottom
 * edge with square bottom corners, as if it carried on below it, so the
 * panel's height is this plus the window's (Daniil, 2026-11-26).
 */
const MIRROR_TOP_INSET_PX = 56;

/**
 * The least space between the window and the panel's sides. A panel narrower
 * than the window plus this on both sides shows the window smaller, whole
 * and in proportion, instead of cutting its sides off (Daniil, 2026-11-26).
 */
const PANEL_SIDE_INSET_PX = 24;

/** The window's corner, as each system draws it. */
const WINDOW_CORNER_CLASS: Readonly<Record<AppWindowPreviewPlatform, string>> =
  {
    mac: 'rounded-2xl',
    windows: 'rounded-lg',
    linux: 'rounded-2xl',
  };

/** The same corners for a window that stands on the panel's bottom edge. */
const WINDOW_TOP_CORNER_CLASS: Readonly<
  Record<AppWindowPreviewPlatform, string>
> = {
  mac: 'rounded-t-2xl',
  windows: 'rounded-t-lg',
  linux: 'rounded-t-2xl',
};

/** The sidebar's top rows, with the icons the app gives them. */
const NAV_ROWS: readonly {
  readonly label: string;
  readonly icon: ReactNode;
}[] = [
  { label: 'New task', icon: <EditBigIcon size="md" /> },
  { label: 'Orchestrator', icon: <AppAdvisorIcon size="md" /> },
  { label: 'Workflows', icon: <WorkflowsIcon size="md" /> },
  { label: 'Customize', icon: <CustomizeIcon size="md" /> },
  { label: 'Feed', icon: <FeedIcon size="md" /> },
  { label: 'More', icon: <MoreHorizontalIcon size="md" /> },
];

/** The sidebar's chats: a title and how long ago it was active. */
const CHAT_ROWS = [
  { title: 'Dark mode toggle', age: 'now' },
  { title: 'Fix login redirect', age: '2h' },
  { title: 'Release notes', age: '3d' },
] as const;

/** The sidebar's projects, each with a color from the app's own palette. */
const PROJECT_ROWS = [
  { name: 'Atlas', color: PROJECT_COLORS[0] },
  { name: 'Mobile app', color: PROJECT_COLORS[3] },
] as const;

/**
 * The open worktree's branch and the branch it started from, in the drawn
 * window's top row.
 */
const OPEN_BRANCH = 'dark-mode-toggle';
const OPEN_BASE_BRANCH = 'main';

/** A chat row's idle status dot, in the row's leading slot. */
function StatusDot(): JSX.Element {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center fg-quaternary">
      <svg width="6" height="6" viewBox="0 0 6 6" fill="currentColor">
        <circle cx="3" cy="3" r="3" />
      </svg>
    </span>
  );
}

/** One line of the agent's work in the drawn chat. */
interface WorkRow {
  readonly label: string;
  readonly icon: ReactNode;
}

/** The agent's steps in the drawn chat, newest last. */
const WORK_STEPS: readonly WorkRow[] = [
  { label: 'Read theme.ts', icon: <FileIcon size="md" /> },
  { label: 'Read settings.tsx', icon: <FileIcon size="md" /> },
  { label: 'Edited theme.ts', icon: <PencilIcon size="md" /> },
  { label: 'Ran the tests', icon: <TerminalIcon size="md" /> },
];

/**
 * The steps the drawn chat lists under its "Worked for" line at each level
 * of detail: none, the latest two, or all of them.
 */
function workRows(chatDetail: ChatDetail): readonly WorkRow[] {
  if (chatDetail === 'detailed') return WORK_STEPS;
  if (chatDetail === 'recent') return WORK_STEPS.slice(2);
  return [];
}

/** macOS: close, minimize and zoom, at the window's leading edge. */
function MacControls(): JSX.Element {
  return <MacWindowControls className="shrink-0" />;
}

/** Windows: minimize, maximize and close glyphs, at the trailing edge. */
function WindowsControls(): JSX.Element {
  return (
    <span className="flex items-center gap-6 fg-secondary">
      <Minus size="md" />
      <StopIcon size="sm" />
      <X size="md" />
    </span>
  );
}

/** Linux (GNOME): round buttons, at the trailing edge. */
function LinuxControls(): JSX.Element {
  const button = (glyph: ReactNode): JSX.Element => (
    <span className="flex size-6 items-center justify-center rounded-full bg-muted fg-secondary">
      {glyph}
    </span>
  );
  return (
    <span className="flex items-center gap-2">
      {button(<Minus size="sm" />)}
      {button(<StopIcon size="xs" />)}
      {button(<X size="sm" />)}
    </span>
  );
}

const CONTROLS: Readonly<Record<AppWindowPreviewPlatform, () => JSX.Element>> =
  {
    mac: MacControls,
    windows: WindowsControls,
    linux: LinuxControls,
  };

/** The app inside the window, in the page's own theme and color mode. */
function WindowApp({
  scale,
  chatDetail,
}: Pick<AppWindowPreviewProps, 'scale' | 'chatDetail'>): JSX.Element {
  // The drawing zooms about its top left corner, like the app's own zoom.
  const zoom: CSSProperties = {
    transformOrigin: 'top left',
    transform: `scale(${scale / 100})`,
    width: `${10000 / scale}%`,
    height: `${10000 / scale}%`,
  };
  return (
    <span className="block min-h-0 flex-1 overflow-hidden">
      <span className="flex pb-2 pr-2 text-s font-medium" style={zoom}>
        {/* Sidebar: the account, the main rows, chats and projects */}
        <span className="flex h-full w-56 shrink-0 flex-col gap-px px-2 pb-2">
          <span className="flex h-9 items-center gap-1.5 px-2 fg-primary">
            <PersonIcon size="md" />
            <span className="truncate text-m font-semibold">Personal</span>
            <ChevronDownIcon size="sm" className="fg-secondary" />
            <span className="ml-auto flex items-center gap-3 fg-secondary">
              <BellIcon size="md" />
              <SearchIcon size="md" />
            </span>
          </span>
          {NAV_ROWS.map((row) => (
            <span
              key={row.label}
              className="flex h-8 items-center gap-2 px-2 fg-secondary"
            >
              {row.icon}
              <span className="truncate">{row.label}</span>
            </span>
          ))}
          <span className="px-2 pb-1 pt-4 fg-tertiary">Chats</span>
          {CHAT_ROWS.map((row, index) => (
            <span
              key={row.title}
              className={`flex h-8 items-center gap-2 rounded-row px-2 ${index === 0 ? 'bg-muted fg-primary' : 'fg-secondary'}`}
            >
              <StatusDot />
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
              <span className="text-xs font-normal fg-quaternary">
                {row.age}
              </span>
            </span>
          ))}
          <span className="px-2 pb-1 pt-4 fg-tertiary">Projects</span>
          {PROJECT_ROWS.map((row) => (
            <span
              key={row.name}
              className="flex h-8 items-center gap-2 px-2 fg-primary"
            >
              <ProjectAvatarBadge kind="single-repo" color={row.color} />
              <span className="truncate">{row.name}</span>
            </span>
          ))}
        </span>
        {/* The chat, in the app's inset card: its tab strip, then the
            conversation on the centered column */}
        <span className="flex min-w-0 flex-1 flex-col rounded-xl bg-base ring-1 ring-line-base">
          <span className="flex h-11 shrink-0 items-center gap-2 border-b border-line-base px-1.5">
            <span className="flex h-8 max-w-64 items-center gap-2 rounded-lg bg-secondary px-3 fg-primary">
              <span className="flex shrink-0 fg-secondary">
                <PanelFillChatTabGlyph busy={false} />
              </span>
              <span className="truncate">{CHAT_ROWS[0].title}</span>
            </span>
            <PlusIcon size="md" className="shrink-0 fg-secondary" />
          </span>
          <span className="flex min-h-0 flex-1 justify-center px-6 pt-3">
            <span className="flex w-full max-w-170 flex-col gap-4 font-normal">
              {/* The person's message: a box the width of the column */}
              <span className="rounded-2xl bg-secondary px-4 py-3 fg-primary ring-1 ring-line-base">
                Add a dark mode toggle to Settings, and make it follow the
                system setting until someone changes it.
              </span>
              <span className="flex flex-col gap-2 px-4">
                {/* What the agent did, folded into one line over a rule */}
                <span className="flex items-center gap-1.5 border-b border-line-base pb-3 fg-secondary">
                  Worked for 42s
                  <ChevronRightIcon size="sm" className="fg-tertiary" />
                </span>
                {workRows(chatDetail).map((row) => (
                  <span
                    key={row.label}
                    className="flex items-center gap-2 fg-tertiary"
                  >
                    {row.icon}
                    <span className="truncate fg-secondary">{row.label}</span>
                  </span>
                ))}
                <span className="pt-1 text-pretty fg-primary">
                  Done. The toggle is in Settings, under Appearance, and it
                  follows the system setting until you change it.
                </span>
                {/* The reply's own actions and its time */}
                <span className="flex items-center gap-4 pt-1 fg-tertiary">
                  <CopyIcon size="md" />
                  <ForkSplitIcon size="md" />
                  <MoreHorizontalIcon size="md" />
                  <span>Nov 25, 9:00 AM</span>
                </span>
              </span>
            </span>
          </span>
        </span>
      </span>
    </span>
  );
}

export interface AppWindowChatPaneProps {
  /** The open chat's name, on its tab. */
  readonly title: string;
  /**
   * The open worktree's project. The top row shows its badge alone, as the
   * app does: the name is the badge's label.
   */
  readonly projectName: string;
  /**
   * The project's badge color: the one the host's sidebar gives the same
   * project, so the top row and the sidebar show one icon. Defaults to the
   * drawing's first project.
   */
  readonly projectColor?: string;
  /** The open worktree's branch, after the project's badge. */
  readonly branch: string;
  /** The branch it started from, after the chevron. */
  readonly baseBranch: string;
  /** The chat itself: the host's real transcript, on sample messages. */
  readonly children: ReactNode;
  /**
   * The host's real composer, at the foot of the card. Its send button is
   * where the theme's accent shows, so a theme change is seen in the
   * picture.
   */
  readonly composer?: ReactNode;
}

/**
 * The main half of a mirrored window (`AppWindowPreview`'s `mirror`), beside
 * the host's copied sidebar: the open worktree's top row, then the app's
 * inset card with the chat's tab over the chat. The host renders the chat
 * with its own transcript components, so a setting that changes how a chat
 * reads (chat detail) changes the picture.
 *
 * The top row is the worktree's, not the chat's, as the app's is
 * (`PrStatusBar`): the project's badge, the branch, a chevron and the base
 * branch, on that bar's own controls, insets and inks (Daniil, 2026-11-26).
 * The tab's glyph is the app's own, so the tab follows what the app's tabs
 * show. The pane is inert: its controls are drawn, not usable.
 */
export function AppWindowChatPane({
  title,
  projectName,
  projectColor = PROJECT_ROWS[0].color,
  branch,
  baseBranch,
  children,
  composer,
}: AppWindowChatPaneProps): JSX.Element {
  return (
    <span
      inert
      className="flex min-w-0 flex-1 flex-col pb-2 pr-2 text-s font-medium"
    >
      <span className="flex h-11.5 shrink-0 items-center gap-2 pl-1 pr-2.25 fg-secondary">
        <span className="mr-auto flex min-w-0 items-center gap-1.5 font-normal fg-primary">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={projectName}
          >
            <ProjectAvatarBadge kind="single-repo" color={projectColor} />
          </Button>
          <span className="-ml-1.5 inline-flex min-w-0 items-center">
            <ControlButton
              type="button"
              presentation="branch-picker"
              appearance={false}
            >
              <span className="min-w-0 truncate">{branch}</span>
            </ControlButton>
          </span>
          <span className="inline-flex min-w-18 items-center gap-1.5">
            <span className="-mx-1.75 shrink-0 fg-quaternary">
              <ChevronRightMediumIcon size={16} />
            </span>
            <span className="inline-flex min-w-14">
              <ControlButton type="button" presentation="base-branch-picker">
                <span className="min-w-0 truncate">{baseBranch}</span>
              </ControlButton>
            </span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-4">
          <span className="flex h-7 items-center gap-1.5 rounded-full bg-secondary px-3 fg-primary ring-1 ring-line-base">
            Open in
            <ChevronDownIcon size="sm" className="fg-secondary" />
          </span>
          <MoreHorizontalIcon size="md" />
        </span>
      </span>
      <span className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-base ring-1 ring-line-base">
        <span className="flex h-11 shrink-0 items-center gap-2 border-b border-line-base px-1.5">
          <span className="flex h-8 max-w-64 items-center gap-2 rounded-lg bg-secondary px-3 fg-primary">
            <span className="flex shrink-0 fg-secondary">
              <PanelFillChatTabGlyph busy={false} />
            </span>
            <span className="truncate">{title}</span>
          </span>
          <PlusIcon size="md" className="shrink-0 fg-secondary" />
        </span>
        {/* The transcript's reading column, centered in the card */}
        <span className="block min-h-0 flex-1 overflow-hidden px-6 pt-4 font-normal">
          <span className="mx-auto flex w-full max-w-170 flex-col gap-2">
            {children}
          </span>
        </span>
        {composer === undefined ? null : (
          <span className="block shrink-0 px-6 pb-2 font-normal">
            <span className="mx-auto block w-full max-w-170">{composer}</span>
          </span>
        )}
      </span>
    </span>
  );
}

/**
 * The app in a window, for Settings → Appearance: its sidebar and a chat at
 * the app's own sizes, in the page's own theme tokens, so color mode and
 * theme change it as they change the app, and `scale` and `chatDetail`
 * change the drawing. The window carries the controls of the system the app
 * runs on, on that system's side, and stands on a settings box that crops
 * its lower part. A host that can copy its own window passes the copy as
 * `mirror`, and the picture is then the real app. Decorative: the settings
 * rows under it say everything it shows.
 */
export function AppWindowPreview({
  platform,
  scale,
  chatDetail,
  mirror,
  split,
}: AppWindowPreviewProps): JSX.Element {
  const Controls = CONTROLS[platform];
  const mirrored = mirror !== undefined;
  const width = mirrored ? (MIRROR_WIDTH_PX * 100) / scale : WINDOW_WIDTH_PX;
  const height = mirrored
    ? width * MIRROR_ASPECT
    : (width * WINDOW_HEIGHT_PX) / WINDOW_WIDTH_PX;
  // The panel's own width, so a narrow one shows the window smaller.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node) return undefined;
    const read = (): void => setPanelWidth(node.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return (): void => observer.disconnect();
  }, []);
  const fullFrameWidth = mirrored ? MIRROR_FRAME_WIDTH_PX : FRAME_WIDTH_PX;
  const frameWidth =
    panelWidth === null
      ? fullFrameWidth
      : Math.min(
          fullFrameWidth,
          Math.max(0, panelWidth - 2 * PANEL_SIDE_INSET_PX),
        );
  const frameScale = frameWidth / width;
  // The stage is the window's shown size. It sits in the middle of the
  // panel at any panel width, flat and square on: no tilt, turn or blur
  // (Daniil, 2026-11-26).
  const stage: CSSProperties = {
    width: frameWidth,
    height: height * frameScale,
    // Centered across the panel. A mirrored window shows whole, standing on
    // the panel's bottom edge; the drawing hangs from the top and runs off
    // that edge.
    transform: 'translateX(-50%)',
  };
  const panel: CSSProperties | undefined = mirrored
    ? { height: MIRROR_TOP_INSET_PX + height * frameScale }
    : undefined;
  // Drawn full size and scaled down into the stage.
  const window: CSSProperties = {
    width,
    height,
    transformOrigin: 'top left',
    transform: `scale(${frameScale})`,
  };
  const picture = (
    <span
      className={`absolute left-1/2 block ${mirrored ? 'top-14' : 'top-2'}`}
      style={stage}
    >
      <span
        className={`absolute left-0 top-0 flex flex-col overflow-hidden bg-depth shadow-xl ${(mirrored ? WINDOW_TOP_CORNER_CLASS : WINDOW_CORNER_CLASS)[platform]}`}
        style={window}
      >
        {mirrored ? (
          <>
            {mirror}
            {/* What a copy of the page cannot carry, drawn over its title
                bar: the system's controls, which the system draws outside
                the page, and the sidebar toggle and history arrows, which
                the app takes down while Settings covers it. */}
            <span className="absolute left-0 top-0 flex h-11.5 items-center gap-3.5 px-3.5 fg-secondary">
              {platform === 'mac' ? (
                <span className="pr-3.5">
                  <Controls />
                </span>
              ) : null}
              <SidebarIcon size="md" />
              <BackIcon size="md" />
              <ForwardIcon size="md" className="fg-quaternary" />
            </span>
            {platform === 'mac' ? null : (
              <span className="absolute right-0 top-0 flex h-11.5 items-center px-3.5">
                <Controls />
              </span>
            )}
          </>
        ) : (
          <>
            {/* The window's top row: the system's controls on its own side,
                and the app's sidebar toggle and history arrows at the
                leading edge */}
            <span className="flex h-11 shrink-0 items-center gap-4 px-4 text-s font-medium fg-secondary">
              {platform === 'mac' ? <Controls /> : null}
              <SidebarIcon size="md" />
              <span className="flex items-center gap-3">
                <BackIcon size="md" />
                <ForwardIcon size="md" className="fg-quaternary" />
              </span>
              <ChipSimpleIcon size="md" />
              {/* The open worktree: its project's badge, its branch and the
                  branch it started from. Then the window's own actions */}
              <span className="flex items-center gap-2 pl-2 font-normal fg-primary">
                <ProjectAvatarBadge
                  kind="single-repo"
                  color={PROJECT_ROWS[0].color}
                />
                {OPEN_BRANCH}
                <ChevronRightMediumIcon size={16} className="fg-quaternary" />
                <span className="fg-secondary">{OPEN_BASE_BRANCH}</span>
              </span>
              <span className="ml-auto flex items-center gap-4">
                <span className="flex h-7 items-center gap-1.5 rounded-full bg-secondary px-3 fg-primary ring-1 ring-line-base">
                  Open in
                  <ChevronDownIcon size="sm" className="fg-secondary" />
                </span>
                <MoreHorizontalIcon size="md" />
                {platform === 'mac' ? null : <Controls />}
              </span>
            </span>
            <WindowApp scale={scale} chatDetail={chatDetail} />
          </>
        )}
      </span>
    </span>
  );
  return (
    <div
      ref={panelRef}
      aria-hidden="true"
      // A mirrored window shows whole, so its panel is as tall as the window
      // and the space over it.
      className={`relative overflow-hidden ${mirrored ? '' : 'h-72 '}${SETTINGS_GROUP_SURFACE_CLASS}`}
      style={panel}
      data-testid="settings-window-preview"
      data-platform={platform}
      data-mirrored={mirrored ? '' : undefined}
      data-split={split ? '' : undefined}
    >
      {split
        ? // Each half is the whole picture in its own color mode, cut to its
          // side of the panel: the card behind the window changes with it.
          SPLIT_HALVES.map(({ mode, clipPath }) => (
            <span
              key={mode}
              {...split.scope(mode)}
              className="absolute inset-0 block bg-secondary fg-primary"
              style={{ clipPath, colorScheme: mode }}
              data-preview-mode={mode}
            >
              {picture}
            </span>
          ))
        : picture}
    </div>
  );
}
