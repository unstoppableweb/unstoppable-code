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
  BottombarHiddenBottomWideIcon,
  BulletListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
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
  SidebarHiddenRightWideIcon,
  SidebarIcon,
  StopIcon,
  TerminalIcon,
  WorkflowsIcon,
  X,
} from '../../icons/AppIcons';
import { PanelFillChatTabGlyph } from '../panels/PanelTabBar';
import { MacWindowControls } from '../MacWindowControls';
import { ProjectAvatarBadge } from '../ProjectAvatarBadge';
import { SETTINGS_GROUP_SURFACE_CLASS } from './SettingsCard';

export type AppWindowPreviewPlatform = 'mac' | 'windows' | 'linux';

export interface AppWindowPreviewProps {
  readonly platform: AppWindowPreviewPlatform;
  readonly scale: number;
  readonly chatDetail: ChatDetail;
  readonly mirror?: ReactNode;
}

const WINDOW_WIDTH_PX = 960;
const WINDOW_HEIGHT_PX = 600;
const PREVIEW_SCALE = 0.6;

const MIRROR_WIDTH_PX = 900;
const FRAME_WIDTH_PX = WINDOW_WIDTH_PX * PREVIEW_SCALE;
const MIRROR_FRAME_WIDTH_PX = 440;
const MIRROR_ASPECT = 0.68;
const MIRROR_TOP_INSET_PX = 32;

const PANEL_SIDE_INSET_PX = 24;

const WINDOW_CORNER_CLASS: Readonly<Record<AppWindowPreviewPlatform, string>> =
  {
    mac: 'rounded-2xl',
    windows: 'rounded-lg',
    linux: 'rounded-2xl',
  };

const WINDOW_TOP_CORNER_CLASS: Readonly<
  Record<AppWindowPreviewPlatform, string>
> = {
  mac: 'rounded-t-2xl',
  windows: 'rounded-t-lg',
  linux: 'rounded-t-2xl',
};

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

const CHAT_ROWS = [
  { title: 'Dark mode toggle', age: 'now' },
  { title: 'Fix login redirect', age: '2h' },
  { title: 'Release notes', age: '3d' },
] as const;

const PROJECT_ROWS = [
  { name: 'Atlas', color: PROJECT_COLORS[0] },
  { name: 'Mobile app', color: PROJECT_COLORS[3] },
] as const;

function StatusDot(): JSX.Element {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center fg-quaternary">
      <svg width="6" height="6" viewBox="0 0 6 6" fill="currentColor">
        <circle cx="3" cy="3" r="3" />
      </svg>
    </span>
  );
}

interface WorkRow {
  readonly label: string;
  readonly icon: ReactNode;
}

const WORK_STEPS: readonly WorkRow[] = [
  { label: 'Read theme.ts', icon: <FileIcon size="md" /> },
  { label: 'Read settings.tsx', icon: <FileIcon size="md" /> },
  { label: 'Edited theme.ts', icon: <PencilIcon size="md" /> },
  { label: 'Ran the tests', icon: <TerminalIcon size="md" /> },
];

function workRows(chatDetail: ChatDetail): readonly WorkRow[] {
  return chatDetail === 'detailed' ? WORK_STEPS : [];
}

function MacControls(): JSX.Element {
  return <MacWindowControls className="shrink-0" />;
}

function WindowsControls(): JSX.Element {
  return (
    <span className="flex items-center gap-6 fg-secondary">
      <Minus size="md" />
      <StopIcon size="sm" />
      <X size="md" />
    </span>
  );
}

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

function WindowApp({
  scale,
  chatDetail,
  platform,
}: Pick<
  AppWindowPreviewProps,
  'scale' | 'chatDetail' | 'platform'
>): JSX.Element {
  const Controls = CONTROLS[platform];
  const zoom: CSSProperties = {
    transformOrigin: 'top left',
    transform: `scale(${scale / 100})`,
    width: `${10000 / scale}%`,
    height: `${10000 / scale}%`,
  };
  return (
    <span className="block min-h-0 flex-1 overflow-hidden">
      <span className="flex text-s font-medium" style={zoom}>
        <span className="flex h-full w-56 shrink-0 flex-col gap-px px-2 pb-2">
          <span className="flex h-11 shrink-0 items-center gap-3 px-2 fg-secondary">
            {platform === 'mac' ? <Controls /> : null}
            <SidebarIcon size="md" />
            <BackIcon size="md" />
            <ForwardIcon size="md" className="fg-quaternary" />
            <ChipSimpleIcon size="md" />
          </span>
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
        <AppWindowChatPane title={CHAT_ROWS[0].title}>
          <span className="flex w-full max-w-170 flex-col gap-4 font-normal">
            <span className="rounded-2xl bg-secondary px-4 py-3 fg-primary ring-1 ring-line-base">
              Add a dark mode toggle to Settings, and make it follow the system
              setting until someone changes it.
            </span>
            <span className="flex flex-col gap-2 px-4">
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
              <span className="flex items-center gap-4 pt-1 fg-tertiary">
                <CopyIcon size="md" />
                <ForkSplitIcon size="md" />
                <MoreHorizontalIcon size="md" />
                <span>Nov 25, 9:00 AM</span>
              </span>
            </span>
          </span>
        </AppWindowChatPane>
      </span>
    </span>
  );
}

export interface AppWindowChatPaneProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly composer?: ReactNode;
}

export function AppWindowChatPane({
  title,
  children,
  composer,
}: AppWindowChatPaneProps): JSX.Element {
  return (
    <span
      inert
      className="flex min-w-0 flex-1 flex-col py-1.5 pr-1.5 text-s font-medium"
    >
      <span className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-base ring-1 ring-line-base">
        <span className="flex h-9 shrink-0 items-center gap-2 px-1">
          <span className="flex h-7 min-w-0 max-w-56 flex-1 items-center gap-2 rounded-md bg-secondary px-3 fg-primary">
            <span className="flex shrink-0 fg-secondary">
              <PanelFillChatTabGlyph busy={false} />
            </span>
            <span className="truncate">{title}</span>
          </span>
          <PlusIcon size="md" className="shrink-0 fg-secondary" />
          <span className="ml-auto flex shrink-0 items-center gap-4 px-2 fg-secondary">
            <BulletListIcon size="md" />
            <BottombarHiddenBottomWideIcon size="md" />
            <SidebarHiddenRightWideIcon size="md" />
          </span>
        </span>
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

export function AppWindowPreview({
  platform,
  scale,
  chatDetail,
  mirror,
}: AppWindowPreviewProps): JSX.Element {
  const Controls = CONTROLS[platform];
  const mirrored = mirror !== undefined;
  const width = mirrored ? (MIRROR_WIDTH_PX * 100) / scale : WINDOW_WIDTH_PX;
  const height = mirrored
    ? width * MIRROR_ASPECT
    : (width * WINDOW_HEIGHT_PX) / WINDOW_WIDTH_PX;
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
  const stage: CSSProperties = {
    width: frameWidth,
    height: height * frameScale,
    transform: 'translateX(-50%)',
  };
  const panel: CSSProperties | undefined = mirrored
    ? { height: MIRROR_TOP_INSET_PX + height * frameScale }
    : undefined;
  const window: CSSProperties = {
    width,
    height,
    transformOrigin: 'top left',
    transform: `scale(${frameScale})`,
  };
  const picture = (
    <span
      className={`absolute left-1/2 block ${mirrored ? 'top-8' : 'top-2'}`}
      style={stage}
    >
      <span
        className={`absolute left-0 top-0 flex flex-col overflow-hidden bg-depth shadow-xl ${(mirrored ? WINDOW_TOP_CORNER_CLASS : WINDOW_CORNER_CLASS)[platform]}`}
        style={window}
      >
        {platform !== 'mac' && (
          <span className="flex h-9 shrink-0 items-center justify-end px-3.5">
            <Controls />
          </span>
        )}
        {mirrored ? (
          <>
            {mirror}
            <span
              className={`absolute left-0 flex h-11.5 items-center gap-3.5 px-3.5 fg-secondary ${platform === 'mac' ? 'top-0' : 'top-9'}`}
            >
              {platform === 'mac' ? (
                <span className="pr-3.5">
                  <Controls />
                </span>
              ) : null}
              <SidebarIcon size="md" />
              <BackIcon size="md" />
              <ForwardIcon size="md" className="fg-quaternary" />
            </span>
          </>
        ) : (
          <WindowApp
            platform={platform}
            scale={scale}
            chatDetail={chatDetail}
          />
        )}
      </span>
    </span>
  );
  return (
    <div
      ref={panelRef}
      aria-hidden="true"
      className={`relative overflow-hidden ${mirrored ? '' : 'h-72 '}${SETTINGS_GROUP_SURFACE_CLASS}`}
      style={panel}
      data-testid="settings-window-preview"
      data-platform={platform}
      data-mirrored={mirrored ? '' : undefined}
    >
      {picture}
    </div>
  );
}
