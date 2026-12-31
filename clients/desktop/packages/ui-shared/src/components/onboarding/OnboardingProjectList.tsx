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

/** One project the person can pick. */
export interface OnboardingProjectItem {
  readonly id: string;
  readonly name: string;
  /** Where it is, from the home folder: `code/storefront`. */
  readonly location: string;
  /** How long ago an agent last worked in it, such as `2d`; empty for none. */
  readonly age: string;
  /** The project's color, as its sidebar badge draws it; none until added. */
  readonly color?: string;
  /**
   * The GitHub owner's avatar of a project on GitHub, at 2x the 36px tile,
   * passed once it has loaded; the tile keeps its color and glyph without
   * one.
   */
  readonly avatarUrl?: string | null;
}

/** Where the search for projects stands. */
export type OnboardingProjectScan = 'scanning' | 'found' | 'none' | 'failed';

export interface OnboardingProjectListProps {
  readonly scan: OnboardingProjectScan;
  readonly projects: readonly OnboardingProjectItem[];
  readonly picked: ReadonlySet<string>;
  /** A folder chosen by hand that is being checked, by its name. */
  readonly adding: string | null;
  /** Projects that turned up a moment ago: they arrive rather than appear. */
  readonly fresh: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
  /** Every project `Select all` covers is picked. */
  readonly allPicked: boolean;
  /**
   * Picks every project, or drops them all when `allPicked`. Absent when
   * Select all would cover none of them, so the mark is left out.
   */
  readonly onToggleAll?: () => void;
  readonly onRetry: () => void;
  readonly onChooseFolder: () => void;
  /**
   * As many folders are chosen as one search checks: choosing another is
   * not offered, and the row says where to add more.
   */
  readonly folderLimitReached?: boolean;
}

/**
 * A row's box: the agents list's row exactly, so steps 2 and 3 read as one
 * list design. `group/choice-row` lets the checkbox take the row's hover.
 */
const ROW_CLASS =
  'group/card group/choice-row focus-ring flex min-h-17 w-full min-w-0 items-center gap-4 rounded-lg px-4 py-3.5 text-left transition-[scale] duration-200 ease-drawer hover:bg-subtle active:scale-99 active:duration-100 motion-reduce:transition-none';
/** The list's grey circle, for the marks that are not a project. */
const CIRCLE_CLASS =
  'relative flex size-9 shrink-0 items-center justify-center rounded-full bg-subtle fg-primary';
/**
 * The project badge is 16px; drawn at 36px it is 2.25 times that, its
 * corner grown the same way, so a tile beside it has the same shape.
 */
const TILE_SCALE = String(36 / 16);
const TILE_RADIUS = `calc((var(--radius-md) - 3px) * ${TILE_SCALE})`;
/**
 * The sidebar's 16px badge at the tile's 36px, with its own hairline off:
 * scaled, that edge would be 2.25 times as thick, so the tile draws it.
 */
const AVATAR_SCALE_STYLE: CSSProperties & Record<`--${string}`, string> = {
  scale: TILE_SCALE,
  '--border-hairline': '0px',
};
const NAME_CLASS = 'min-w-0 text-s font-medium fg-primary';
const LINE_CLASS = 'block pt-0.5 text-xs fg-secondary';
/** The trailing column, as wide as an agent row's ⋯. */
const TRAILING_CLASS = 'flex size-7 shrink-0 items-center justify-center';
/** A row that has just turned up eases in from a little above. */
const ARRIVE_CLASS =
  'transition-[opacity,translate] duration-200 ease-drawer starting:opacity-0 motion-safe:starting:-translate-y-1';
/**
 * The end of a line too long for its row fades out over its last 24px, in
 * place of an ellipsis.
 */
const OVERFLOW_FADE_MASK =
  'linear-gradient(to right, black calc(100% - 24px), transparent)';

/** One line on one line: when it overflows, its end fades out. */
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
      // The full text for the pointer, as a cut line has nowhere else to show it.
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

/** A row's name over its quiet line. */
function RowText({
  name,
  line,
  privateName = false,
  privateLine = false,
}: {
  readonly name: string;
  readonly line: string;
  /**
   * The name is the person's own project or folder: masked in session
   * replay, its tooltip too.
   */
  readonly privateName?: boolean;
  /** The line names the person's folders: kept out of session replay. */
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

/**
 * The project's tile at the list circles' size, in the sidebar badge's shape.
 * A project takes its color when it is added, so one not added yet is the
 * quiet grey; one with a color draws it as its sidebar badge does.
 *
 * A project on GitHub shows its owner's avatar, as its sidebar badge will:
 * the sidebar's own badge (`ProjectAvatarBadge`, 16px) drawn 2.25 times its
 * size, so the avatar has the tile's size and corner exactly. The host passes
 * an avatar only once it has loaded, so it paints at once; one that fails
 * later gives the tile back.
 */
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
        {/* Scaled, the badge's own hairline would be 2.25 times as thick, so
            it is turned off here and drawn once below, at the tile's size. */}
        {/* The avatar's address names the repository's owner, so session
            replay leaves the image out; the rest of the row is recorded. */}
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

/** One project: a press picks it or drops it. */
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
      // Not the project's id: it is a hash of the folder's path, and
      // session recordings keep attributes. Tests find rows by their name.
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

/**
 * Picks every project or drops them all, mixed while only some are picked.
 * It sits in the top row's trailing slot, above the rows' checkboxes; a
 * sibling of that row's button, as a button can't hold another.
 */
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

/** Choosing a folder by hand: a row in a project's shape, at the top. */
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
      {/* Kept for the select-all mark drawn over it, as a project row's. */}
      <span aria-hidden className={TRAILING_CLASS} />
    </button>
  );
}

/**
 * Choosing a folder once as many are chosen as one search checks: the row
 * stays in place, says so, and no longer opens the picker.
 */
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

/** A folder chosen by hand while the app checks it. */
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

/** A failed search under folders chosen by hand: lifted, with Try again. */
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

/**
 * Lengths for the skeleton's bars: never shown as text, they give the bars
 * a project row's shape and lengths that vary as real names do.
 */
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

/** Skeleton rows where projects will be, while the app looks for them. */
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

/**
 * The projects step's list, in the agents list's shape: choosing a folder at
 * the top, so it stays in view; the projects found, each a row that is
 * picked or dropped with a press; and where the search stands. With nothing
 * to list, a centred message fills the section.
 */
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
    // Project and folder names are the person's own: a click on a row is
    // left out of analytics, not only masked in recordings.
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
