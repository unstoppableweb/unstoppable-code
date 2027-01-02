import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
} from 'react';
import { Button } from '../../primitives/Button';
import { ChoiceMark } from '../../primitives/Choice';
import { EmptyState } from '../../primitives/StatusBlocks';
import { Skeleton } from '../../primitives/Skeleton';
import { Tooltip } from '../../primitives/Tooltip';
import { ProjectAvatarBadge } from '../ProjectAvatarBadge';
import { resolveWorkspaceBadgeBackgroundColor } from '../WorkspaceKindBadge';
import { SingleRepoWorkspaceIcon } from '../../icons';
import { FolderIcon, FolderPlusIcon, WarningIcon } from '../../icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { HAIRLINE_INSET_RING_CLASS } from '../../lib/row-chips';
import { LIFTED_CARD_CLASS } from './OnboardingAgentRow';

export interface OnboardingProjectItem {
  readonly id: string;
  readonly name: string;
  readonly location: string;
  readonly age: string;
  readonly color?: string;
  readonly avatarUrl?: string | null;
}

export type OnboardingProjectScan = 'scanning' | 'found' | 'none' | 'failed';

export interface OnboardingProjectListProps {
  readonly scan: OnboardingProjectScan;
  readonly projects: readonly OnboardingProjectItem[];
  readonly picked: ReadonlySet<string>;
  readonly adding: string | null;
  readonly fresh: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
  readonly allPicked: boolean;
  readonly onToggleAll?: () => void;
  readonly onRetry: () => void;
  readonly onChooseFolder: () => void;
  readonly folderLimitReached?: boolean;
}

const ROW_CLASS =
  'group/card group/choice-row focus-ring flex min-h-17 w-full min-w-0 items-center gap-4 rounded-lg px-4 py-3.5 text-left transition-[scale] duration-200 ease-drawer hover:bg-subtle active:scale-99 active:duration-100 motion-reduce:transition-none';
const CIRCLE_CLASS =
  'relative flex size-9 shrink-0 items-center justify-center rounded-full bg-subtle fg-primary';
const TILE_SCALE = String(36 / 16);
const TILE_RADIUS = `calc((var(--radius-md) - 3px) * ${TILE_SCALE})`;
const AVATAR_SCALE_STYLE: CSSProperties & Record<`--${string}`, string> = {
  scale: TILE_SCALE,
  '--border-hairline': '0px',
};
const NAME_CLASS = 'min-w-0 text-s font-medium fg-primary';
const LINE_CLASS = 'block pt-0.5 text-xs fg-secondary';
const TRAILING_CLASS = 'flex size-7 shrink-0 items-center justify-center';
const ARRIVE_CLASS =
  'transition-[opacity,translate] duration-200 ease-drawer starting:opacity-0 motion-safe:starting:-translate-y-1';
const OVERFLOW_FADE_MASK =
  'linear-gradient(to right, black calc(100% - 24px), transparent)';

function FadeLine({
  className,
  children,
}: {
  readonly className: string;
  readonly children: string;
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const measure = (): void =>
      setOverflowing(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return (): void => observer.disconnect();
  }, [children]);
  return (
    <span
      ref={ref}
      title={overflowing ? children : undefined}
      className={`overflow-hidden whitespace-nowrap ${className}`}
      style={
        overflowing
          ? {
              maskImage: OVERFLOW_FADE_MASK,
              WebkitMaskImage: OVERFLOW_FADE_MASK,
            }
          : undefined
      }
    >
      {children}
    </span>
  );
}

function RowText({
  name,
  line,
  privateName = false,
  privateLine = false,
}: {
  readonly name: string;
  readonly line: string;
  readonly privateName?: boolean;
  readonly privateLine?: boolean;
}): JSX.Element {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <FadeLine
        className={`${NAME_CLASS} ${privateName ? REPLAY_MASK_CLASS : ''}`}
      >
        {name}
      </FadeLine>
      <FadeLine
        className={`${LINE_CLASS} ${privateLine ? REPLAY_BLOCK_CLASS : ''}`}
      >
        {line}
      </FadeLine>
    </span>
  );
}

function ProjectTile({
  color,
  avatarUrl = null,
}: {
  readonly color?: string;
  readonly avatarUrl?: string | null;
}): JSX.Element {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (avatarUrl !== null && failedUrl !== avatarUrl)
    return (
      <span
        className="relative flex size-9 shrink-0 items-center justify-center"
        data-testid="onboarding-project-avatar"
      >
        <span
          className={`flex ${REPLAY_BLOCK_CLASS}`}
          style={AVATAR_SCALE_STYLE}
        >
          <ProjectAvatarBadge
            kind="single-repo"
            color={color}
            avatarUrl={avatarUrl}
            avatarLoaded
            onAvatarError={setFailedUrl}
          />
        </span>
        <span
          aria-hidden
          className={`pointer-events-none absolute inset-0 ${HAIRLINE_INSET_RING_CLASS} ring-line-base`}
          style={{ borderRadius: TILE_RADIUS }}
        />
      </span>
    );
  return (
    <span
      className={`flex size-9 shrink-0 items-center justify-center ${color === undefined ? 'bg-subtle fg-primary' : 'text-white'}`}
      style={{
        ...(color === undefined
          ? {}
          : {
              backgroundColor: resolveWorkspaceBadgeBackgroundColor(
                color,
                false,
              ),
            }),
        borderRadius: TILE_RADIUS,
      }}
    >
      <SingleRepoWorkspaceIcon size={16} exactSize />
    </span>
  );
}

function ProjectRow({
  project,
  picked,
  onToggle,
}: {
  readonly project: OnboardingProjectItem;
  readonly picked: boolean;
  readonly onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={picked}
      data-testid="onboarding-project-row"
      onClick={onToggle}
      className={ROW_CLASS}
    >
      <ProjectTile color={project.color} avatarUrl={project.avatarUrl} />
      <RowText
        name={project.name}
        line={project.location}
        privateName
        privateLine
      />
      {project.age !== '' && (
        <span className="shrink-0 text-xs fg-secondary">{project.age}</span>
      )}
      <span className={TRAILING_CLASS}>
        <ChoiceMark kind="checkbox" checked={picked} />
      </span>
    </button>
  );
}

function SelectAllMark({
  pickedCount,
  allPicked,
  onToggleAll,
}: {
  readonly pickedCount: number;
  readonly allPicked: boolean;
  readonly onToggleAll: () => void;
}): JSX.Element {
  const mixed = !allPicked && pickedCount > 0;
  return (
    <span className="absolute top-1/2 right-4 flex -translate-y-1/2">
      <Tooltip label={allPicked ? 'Select none' : 'Select all'}>
        <button
          type="button"
          role="checkbox"
          aria-checked={mixed ? 'mixed' : allPicked}
          aria-label="Select all projects"
          data-testid="onboarding-project-select-all"
          onClick={onToggleAll}
          className={`group/choice-row focus-ring rounded-md ${TRAILING_CLASS}`}
        >
          <ChoiceMark
            kind="checkbox"
            checked={allPicked}
            indeterminate={mixed}
          />
        </button>
      </Tooltip>
    </span>
  );
}

function ChooseFolderRow({
  onChoose,
}: {
  readonly onChoose: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      data-testid="onboarding-project-choose"
      onClick={onChoose}
      className={ROW_CLASS}
    >
      <span
        className="relative flex size-9 shrink-0 items-center justify-center bg-subtle fg-primary group-hover/card:bg-muted"
        style={{ borderRadius: TILE_RADIUS }}
      >
        <FolderPlusIcon size={16} exactSize aria-hidden="true" />
      </span>
      <RowText name="Choose a folder" line="Add a project that isn’t listed" />
      <span aria-hidden className={TRAILING_CLASS} />
    </button>
  );
}

function FolderLimitRow(): JSX.Element {
  return (
    <div
      role="status"
      data-testid="onboarding-project-choose-limit"
      className="flex min-h-17 w-full min-w-0 items-center gap-4 px-4 py-3.5"
    >
      <span
        className="relative flex size-9 shrink-0 items-center justify-center bg-subtle fg-secondary"
        style={{ borderRadius: TILE_RADIUS }}
      >
        <FolderPlusIcon size={16} exactSize aria-hidden="true" />
      </span>
      <RowText
        name="That’s the most folders for now"
        line="Add more from the sidebar after setup"
      />
      <span aria-hidden className={TRAILING_CLASS} />
    </div>
  );
}

function AddingRow({ name }: { readonly name: string }): JSX.Element {
  return (
    <div
      role="status"
      data-testid="onboarding-project-adding"
      className={`flex min-h-17 items-center gap-4 px-4 py-3.5 ${ARRIVE_CLASS}`}
    >
      <span className={`${CIRCLE_CLASS} fg-secondary`}>
        <FolderIcon size={16} exactSize aria-hidden="true" />
        <span
          aria-hidden
          className="pointer-events-none absolute -inset-1 animate-spin motion-reduce:animate-none"
        >
          <svg viewBox="0 0 44 44" fill="none" className="size-full">
            <circle
              cx="22"
              cy="22"
              r="21"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray="33 99"
            />
          </svg>
        </span>
      </span>
      <RowText name={name} line="Checking the folder…" privateName />
    </div>
  );
}

function ScanFailedRow({
  onRetry,
}: {
  readonly onRetry: () => void;
}): JSX.Element {
  return (
    <div aria-live="polite" className={`relative ${LIFTED_CARD_CLASS}`}>
      <div className="flex min-h-17 items-center gap-4 px-4 py-3.5">
        <span className={`${CIRCLE_CLASS} fg-warning`}>
          <WarningIcon size="md" aria-hidden="true" />
        </span>
        <RowText
          name="Couldn’t look for projects"
          line="You can still choose a folder"
        />
        <Button size="compact" variant="primary" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

const SKELETON_ROWS = [
  {
    id: 'skeleton-1',
    name: 'storefront-web',
    line: 'code/storefront-web',
    age: '2h',
  },
  { id: 'skeleton-2', name: 'api', line: 'work/platform/api', age: '2d' },
  {
    id: 'skeleton-3',
    name: 'design-tokens',
    line: 'code/design-tokens',
    age: '1w',
  },
] as const;

function ScanSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Looking for projects">
      <div className="grid grid-cols-1 gap-1">
        {SKELETON_ROWS.map((row) => (
          <div
            key={row.id}
            className="flex min-h-17 w-full min-w-0 items-center gap-4 px-4 py-3.5"
          >
            <ProjectTile />
            <RowText name={row.name} line={row.line} />
            <span className="shrink-0 text-xs fg-secondary">{row.age}</span>
            <span className={TRAILING_CLASS}>
              <ChoiceMark kind="checkbox" checked={false} />
            </span>
          </div>
        ))}
      </div>
    </Skeleton>
  );
}

export function OnboardingProjectList({
  scan,
  projects,
  picked,
  adding,
  fresh,
  onToggle,
  allPicked,
  onToggleAll,
  onRetry,
  onChooseFolder,
  folderLimitReached = false,
}: OnboardingProjectListProps): JSX.Element {
  const empty =
    (scan === 'none' || scan === 'failed') &&
    adding === null &&
    projects.length === 0;
  return (
    <div
      role="group"
      aria-label="Projects"
      className={`-mx-4 -mt-4 gap-1 ${AUTOCAPTURE_IGNORE_CLASS} ${empty ? 'flex flex-1 flex-col' : 'grid shrink-0 grid-cols-1'}`}
    >
      <div className="relative">
        {folderLimitReached ? (
          <FolderLimitRow />
        ) : (
          <ChooseFolderRow onChoose={onChooseFolder} />
        )}
        {projects.length > 1 && onToggleAll !== undefined && (
          <SelectAllMark
            pickedCount={projects.filter(({ id }) => picked.has(id)).length}
            allPicked={allPicked}
            onToggleAll={onToggleAll}
          />
        )}
      </div>
      {adding !== null && <AddingRow name={adding} />}
      {projects.map((project) => (
        <div
          key={project.id}
          className={fresh.has(project.id) ? ARRIVE_CLASS : undefined}
        >
          <ProjectRow
            project={project}
            picked={picked.has(project.id)}
            onToggle={(): void => onToggle(project.id)}
          />
        </div>
      ))}
      {scan === 'scanning' && <ScanSkeleton />}
      {scan === 'failed' && !empty && <ScanFailedRow onRetry={onRetry} />}
      {empty && (
        <div
          role={scan === 'failed' ? 'alert' : undefined}
          className="flex flex-1 items-center justify-center pb-8"
        >
          {scan === 'failed' ? (
            <EmptyState
              inset="none"
              art={WarningIcon}
              title="Couldn’t look for projects"
              subtitle="Try again, or choose a folder yourself."
              action={
                <Button size="compact" variant="secondary" onClick={onRetry}>
                  Try again
                </Button>
              }
            />
          ) : (
            <EmptyState
              inset="none"
              art={FolderIcon}
              title="No projects found"
              subtitle="Choose a folder, or add one later from the sidebar."
            />
          )}
        </div>
      )}
    </div>
  );
}
