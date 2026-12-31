'use client';

import {
  useId,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactNode,
} from 'react';
import {
  BackIcon,
  CodeBracketsIcon,
  DocumentIcon,
  GlobeIcon,
  LayoutWindowIcon,
  PluginsIcon,
  RepoIcon,
  SettingsIcon,
  ShareIcon,
  TerminalBorderedIcon,
  TrashIcon,
} from '../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { SegmentedControl } from '../primitives/SegmentedControl';
import { useMediaQuery } from '../primitives/useMediaQuery';
import { WindowPage } from '../primitives/DialogModal';
import { Heading } from '../primitives/Heading';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { Surface } from '../primitives/Surface';
import { SidebarNavRow } from './SidebarNavRow';
import { SidebarPageNavFrame } from './SidebarContentSurfaces';

export interface ProjectSettingsNavItem<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly icon?: ReactNode;
}

function pageIcon(id: string): ReactNode {
  switch (id) {
    case 'instructions':
    case 'claude-md':
      return <DocumentIcon size="sm" />;
    case 'plugins':
      return <PluginsIcon size="sm" />;
    case 'host':
    case 'environment':
      return <CodeBracketsIcon size="sm" />;
    case 'share':
      return <ShareIcon size="sm" />;
    case 'network':
      return <GlobeIcon size="sm" />;
    case 'repository':
    case 'repositories':
      return <RepoIcon size="sm" />;
    case 'start-page':
      return <LayoutWindowIcon size="sm" />;
    case 'scripts':
      return <TerminalBorderedIcon size="sm" />;
    case 'danger':
      return <TrashIcon size="sm" />;
    default:
      return <SettingsIcon size="sm" />;
  }
}

export interface ProjectSettingsWindowProps<T extends string> {
  readonly projectName: ReactNode;
  readonly projectIcon: ReactNode;
  readonly pages: readonly ProjectSettingsNavItem<T>[];
  readonly activePage: T;
  readonly onNavigate: (page: T) => void;
  readonly onClose: () => void;
  readonly titleId?: string;
  readonly dataTestId?: string;
  readonly scrollKey?: string;
  readonly renderSidebar?: (navigation: ReactNode) => ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}

/** One full-window settings surface. A native shell can supply its resizable rail. */
export function ProjectSettingsWindow<T extends string>({
  projectName,
  projectIcon,
  pages,
  activePage,
  onNavigate,
  onClose,
  titleId = 'project-settings-title',
  dataTestId,
  scrollKey = activePage,
  renderSidebar,
  children,
  footer,
}: ProjectSettingsWindowProps<T>): JSX.Element {
  const id = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [scrollKey]);
  const narrow = useMediaQuery('(max-width: 767px)');
  const identity = (
    <div className="flex min-w-0 items-center gap-2.5 px-2 pb-2 pt-3">
      {projectIcon}
      <div className="min-w-0">
        <Heading level={2} variant="title" truncate id={titleId}>
          <span className={REPLAY_MASK_CLASS}>{projectName}</span>
        </Heading>
        {projectIcon && (
          <div className="text-xs fg-tertiary">Project settings</div>
        )}
      </div>
    </div>
  );
  const navigation = (
    <>
      {identity}
      {pages.length > 0 && (
        <div
          role="tablist"
          aria-label="Project settings pages"
          aria-orientation="vertical"
          className="flex flex-col gap-px"
          data-testid="workspace-settings-pages"
        >
          {pages.map((page, index) => (
            <SidebarNavRow
              key={page.id}
              id={id + '-' + page.id}
              role="tab"
              aria-selected={activePage === page.id}
              aria-controls={id + '-panel'}
              tabIndex={activePage === page.id ? 0 : -1}
              onClick={() => onNavigate(page.id)}
              onKeyDown={(event) => {
                const key = event.key;
                const next =
                  key === 'Home'
                    ? 0
                    : key === 'End'
                      ? pages.length - 1
                      : key === 'ArrowUp' || key === 'ArrowLeft'
                        ? (index + pages.length - 1) % pages.length
                        : key === 'ArrowDown' || key === 'ArrowRight'
                          ? (index + 1) % pages.length
                          : -1;
                if (next < 0) return;
                event.preventDefault();
                const target = pages[next];
                event.currentTarget.ownerDocument
                  .getElementById(id + '-' + target.id)
                  ?.focus();
                onNavigate(target.id);
              }}
              data-testid={'project-settings-nav-' + page.id}
              className="text-left"
              selected={activePage === page.id}
              icon={page.icon ?? pageIcon(page.id)}
            >
              {page.label}
            </SidebarNavRow>
          ))}
        </div>
      )}
    </>
  );
  return (
    <WindowPage
      onClose={onClose}
      aria-labelledby={titleId}
      dataTestId={dataTestId}
    >
      <div
        className={`settings-page-overlay flex h-full w-full select-none fg-primary ${renderSidebar ? '' : 'bg-sidebar max-md:flex-col'}`}
        data-open="true"
        data-settings-layout="inset"
        data-testid="project-settings-page"
      >
        {renderSidebar ? (
          <div className="flex h-full shrink-0">
            {renderSidebar(navigation)}
          </div>
        ) : narrow ? (
          <div
            className="flex shrink-0 flex-col gap-2 p-2"
            data-testid="project-settings-sidebar"
          >
            <div className="flex items-center gap-2">
              <div>
                <SidebarNavRow
                  onClick={onClose}
                  data-testid="project-settings-back"
                  tone="secondary"
                  icon={<BackIcon size={16} />}
                >
                  Back
                </SidebarNavRow>
              </div>
              {identity}
            </div>
            {pages.length > 0 && (
              <div className="overflow-x-auto">
                <SegmentedControl
                  semantics="tabs"
                  label="Project settings pages"
                  width="content"
                  value={activePage}
                  options={pages.map((page) => ({
                    value: page.id,
                    label: page.label,
                    id: id + '-' + page.id,
                    controls: id + '-panel',
                  }))}
                  onChange={onNavigate}
                />
              </div>
            )}
          </div>
        ) : (
          <SidebarPageNavFrame
            material={false}
            aria-label="Project settings"
            data-testid="project-settings-sidebar"
            className="w-60"
          >
            <div className="flex h-full flex-col px-2 pt-2">
              <SidebarNavRow
                onClick={onClose}
                data-testid="project-settings-back"
                tone="secondary"
                icon={<BackIcon size={16} />}
              >
                Back
              </SidebarNavRow>
              <OverlayScrollArea
                className="min-h-0 flex-1"
                viewportClassName="h-full"
              >
                {navigation}
              </OverlayScrollArea>
            </div>
          </SidebarPageNavFrame>
        )}
        <div
          className={`flex min-w-0 min-h-0 flex-1 flex-col ${renderSidebar ? '' : 'pr-1.5 pb-1.5 max-md:pl-1.5'}`}
        >
          <div className="electron-drag h-11.5 shrink-0 max-md:hidden" />
          <Surface
            variant={renderSidebar ? 'pane' : 'base'}
            corner={renderSidebar ? undefined : '16'}
            className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
            data-settings-card=""
            data-testid="project-settings-content"
          >
            <div
              ref={scrollRef}
              id={id + '-panel'}
              role={pages.length ? 'tabpanel' : undefined}
              aria-labelledby={pages.length ? id + '-' + activePage : undefined}
              className="page-scroll-gutter flex-1 overflow-auto"
            >
              {children}
            </div>
            {footer}
          </Surface>
        </div>
      </div>
    </WindowPage>
  );
}
