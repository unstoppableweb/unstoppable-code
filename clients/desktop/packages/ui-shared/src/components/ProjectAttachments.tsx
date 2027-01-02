'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import {
  ChevronRightIcon,
  CircleXIcon,
  CloseMediumIcon,
  FolderDropIllustration,
  FolderIcon,
  GitIcon,
  MoreHorizontalIcon,
  PlusMediumIcon,
  RetryIcon,
  TrashIcon,
} from '../icons/AppIcons';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
} from '../primitives/ActionMenuItems';
import { Badge } from '../primitives/Badge';
import { Button, ControlButton } from '../primitives/Button';
import { ChoiceField } from '../primitives/Choice';
import { ChoiceList } from '../primitives/ChoiceList';
import { DialogModal } from '../primitives/DialogModal';
import { FieldError } from '../primitives/Field';
import { FORM_FIELD_LABEL_CLASS } from '../primitives/FormField';
import { ListRowFrame, ListRowStatic } from '../primitives/ListRow';
import { Skeleton } from '../primitives/Skeleton';
import { Menu } from '../primitives/Menu';
import { Notice } from '../primitives/Notice';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { ProgressBar } from '../primitives/Progress';
import { SearchEmptyState, SearchField } from '../primitives/SearchField';
import { Inline } from '../primitives/Stack';
import { ErrorState } from '../primitives/StatusBlocks';
import { StatusGlyph } from '../primitives/StatusGlyph';
import { Surface } from '../primitives/Surface';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { TabBar } from '../primitives/TabBar';
import { Tooltip } from '../primitives/Tooltip';
import {
  PagingFooter,
  useLoadMoreFocus,
  type GitHubRepositoryPickerPaging,
} from './RepositoryPaging';
import type { GitHubRepositoryPickerRow } from './GitHubRepositoryPicker';
import { OptionalProjectLabel } from './AddProjectDialog';
import { ProjectBrowseAvatar, repositoryOwner } from './ProjectBrowseAvatar';

export {
  ProjectBrowseAvatar,
  RepositoryImageContext,
  type RepositoryImageProps,
} from './ProjectBrowseAvatar';

export interface ProjectRepository {
  readonly url: string;
  readonly name: string;
  readonly fullName: string;
  readonly github: boolean;
  readonly isPrivate?: boolean;
}

export function projectRepositoryKey(repo: ProjectRepository): string {
  return repo.github
    ? 'github.com/' + repo.fullName.toLowerCase()
    : repo.fullName;
}

export interface ProjectCloneState {
  readonly active?: string;
  readonly failed?: string;
  readonly completed: readonly string[];
  readonly percent?: number;
}
const sourceIconProps = { size: 'md', drawnStrokeWidth: 1.5 } as const;

const sourceTray = 'flex flex-col gap-0.5 rounded-lg bg-depth p-0.5';
const sourceTile = 'rounded-row bg-tertiary shadow-2xs';
const insetControl = {
  presentation: 'search-field-endcap',
  appearance: { nest: 'field-md', tone: 'ghost' },
} as const;

function FailedCloneMenu({
  retry,
  remove,
}: {
  retry: () => void;
  remove: () => void;
}): JSX.Element {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <ControlButton
        {...insetControl}
        ref={anchor}
        type="button"
        aria-label="More repository actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontalIcon
          size="md"
          drawnStrokeWidth={1}
          fill="currentColor"
        />
      </ControlButton>
      <Menu
        id={id}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchor}
        returnFocusRef={anchor}
        placement="bottom-right"
        interaction="menu"
        aria-label="Repository actions"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={[
              {
                key: 'retry',
                label: 'Try again',
                icon: <RetryIcon size="md" />,
              },
              {
                key: 'remove',
                label: 'Remove',
                icon: <TrashIcon size="md" />,
                tone: 'destructive',
                separatorBefore: true,
              },
            ]}
            onSelect={({ key }) => {
              setOpen(false);
              if (key === 'retry') retry();
              else remove();
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}

type ProjectClonePhase = 'done' | 'running' | 'failed' | 'queued';

function ProjectCloneStatus({
  progress,
}: {
  readonly progress: ProjectClonePhase;
}): JSX.Element {
  return (
    <StatusGlyph
      state={progress}
      label={
        {
          done: 'Cloned',
          failed: 'Clone failed',
          running: 'Cloning',
          queued: 'Waiting',
        }[progress]
      }
    />
  );
}

function ProjectCloneProgress({
  percent,
}: {
  readonly percent: number;
}): JSX.Element {
  return (
    <ProgressBar
      presentation="row"
      value={percent}
      label="Cloning repository"
      hideLabel
      tone="neutral"
    />
  );
}

function ProjectClonePercent({
  percent,
}: {
  readonly percent: number;
}): JSX.Element {
  return (
    <span className="tabular-nums fg-secondary">{Math.round(percent)}%</span>
  );
}

function AttachmentRow({
  githubOwner,
  name,
  path,
  kind,
  remove,
  retry,
  progress,
  percent,
  disabled,
}: {
  readonly name: string;
  readonly path: string;
  readonly disabled: boolean;
  readonly kind: 'folder' | 'github' | 'git';
  readonly githubOwner?: string | undefined;
  readonly remove?: () => void;
  readonly retry?: () => void;
  readonly progress?: ProjectClonePhase;
  readonly percent?: number;
}): JSX.Element {
  const nameId = useId();
  return (
    <ListRowStatic
      icon={
        progress ? (
          <ProjectCloneStatus progress={progress} />
        ) : kind === 'folder' ? (
          <FolderIcon {...sourceIconProps} />
        ) : kind === 'github' ? (
          <span className={`inline-flex ${REPLAY_BLOCK_CLASS}`}>
            <ProjectBrowseAvatar
              github
              owner={githubOwner}
              name={name}
              size="project"
            />
          </span>
        ) : (
          <GitIcon {...sourceIconProps} />
        )
      }
      trailing={
        progress === 'failed' ? (
          <span className="fg-destructive-strong">Clone failed</span>
        ) : percent !== undefined ? (
          <ProjectClonePercent percent={percent} />
        ) : undefined
      }
      actionsReveal={false}
      actions={
        remove && (
          <span className="inline-flex pr-0.5">
            {retry ? (
              <FailedCloneMenu retry={retry} remove={remove} />
            ) : (
              <ControlButton
                {...insetControl}
                type="button"
                aria-label={
                  kind === 'folder' ? 'Remove folder' : 'Remove repository'
                }
                aria-describedby={nameId}
                disabled={disabled}
                onClick={remove}
              >
                <CloseMediumIcon size="sm" />
              </ControlButton>
            )}
          </span>
        )
      }
    >
      <Tooltip
        label={path}
        replayBlock
        tone="inverse"
        className="max-w-full align-middle"
        showOnTouch
      >
        <span
          id={nameId}
          className={`focus-ring focus-ring-inset truncate pl-2 ${REPLAY_BLOCK_CLASS}`}
          tabIndex={0}
        >
          {name}
        </span>
      </Tooltip>
    </ListRowStatic>
  );
}

export type FolderDropRejection = 'file' | 'multiple';
export type ProjectFolderDrag =
  | 'folder'
  | 'unknown'
  | 'blocked'
  | FolderDropRejection;

const folderDragLabel: Record<ProjectFolderDrag, string> = {
  folder: 'Drop to attach',
  unknown: 'Drop to attach',
  blocked: 'Remove this folder first',
  file: 'Drop a folder instead of a file',
  multiple: 'Drop one folder at a time',
};

export function inspectProjectFolderDrag(
  data: DataTransfer,
): ProjectFolderDrag {
  const items = Array.from(data.items).filter((item) => item.kind === 'file');
  if (items.length > 1) return 'multiple';
  const type = items[0]?.type;
  if (!type) return 'unknown';
  return type === 'inode/directory' || type === 'application/x-directory'
    ? 'folder'
    : 'file';
}

export function ProjectFolderPrompt({
  requiresGit,
  rejection,
  choose,
  disabled,
}: {
  readonly requiresGit?: boolean;
  readonly rejection?: FolderDropRejection;
  readonly choose?: () => void;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <div
      className={`flex h-full flex-col items-center justify-center gap-3 text-xs fg-secondary ${rejection ? 'bg-destructive-subtle/50' : ''} ${choose ? '' : 'pointer-events-none'}`}
    >
      {rejection ? (
        <span
          role="status"
          className="flex select-none flex-col items-center gap-2 text-s font-medium fg-primary"
        >
          <CircleXIcon size={20} className="fg-destructive-strong" />
          {rejection === 'multiple'
            ? 'Drop one folder at a time'
            : 'Drop a folder instead of a file'}
        </span>
      ) : requiresGit ? (
        'Drop a Git repository here'
      ) : (
        'Drop a folder here'
      )}
      {choose && (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled={disabled}
          data-testid="add-workspace-choose-folder"
          onClick={choose}
        >
          Add folder
        </Button>
      )}
    </div>
  );
}

export function ProjectFolderTray({
  drag,
  attached,
  children,
  testId,
}: {
  readonly drag?: ProjectFolderDrag;
  readonly attached: boolean;
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  const active = drag === 'folder' || drag === 'unknown';
  return (
    <div
      data-testid={testId}
      data-drag-active={active || undefined}
      className={`${sourceTray} group/tray data-[drag-active]:p-1.5 motion-safe:transition-[height,padding] duration-250 ease-drawer ${attached ? 'h-10 pointer-coarse:h-12' : 'h-32'}`}
    >
      <div
        className={`${sourceTile} flex min-h-0 flex-1 flex-col justify-center overflow-hidden group-data-[drag-active]/tray:rounded-field-button-md motion-safe:transition-[border-radius] duration-250 ease-drawer`}
      >
        {drag === 'file' || drag === 'multiple' ? (
          <ProjectFolderPrompt rejection={drag} />
        ) : active ? (
          <span
            role="status"
            className="pointer-events-none flex flex-col items-center gap-2 text-xs fg-secondary motion-safe:transition-[opacity,translate] duration-200 ease-drawer motion-safe:starting:translate-y-1 motion-safe:starting:opacity-0"
          >
            <FolderDropIllustration />
            Drop to attach
          </span>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

export function ProjectFolderHeader(): JSX.Element {
  return (
    <span className={FORM_FIELD_LABEL_CLASS}>
      <OptionalProjectLabel>Source folders</OptionalProjectLabel>
    </span>
  );
}

export function ProjectFolderField({
  folders,
  canAddMore,
  requiresGit,
  drag,
  rejection,
  choose,
  remove,
  disabled,
}: {
  readonly folders: readonly { readonly name: string; readonly path: string }[];
  readonly canAddMore: boolean;
  readonly requiresGit?: boolean;
  readonly drag?: ProjectFolderDrag;
  readonly rejection?: FolderDropRejection;
  readonly choose: () => void;
  readonly remove: (path: string) => void;
  readonly disabled: boolean;
}): JSX.Element {
  const attached = folders.length > 0;
  const rejectionId = useId();
  return (
    <div className="flex flex-col gap-2">
      <Inline justify="between">
        <ProjectFolderHeader />
        {attached && drag ? (
          <span role="status" className="text-xs fg-secondary">
            {folderDragLabel[drag]}
          </span>
        ) : (
          attached &&
          canAddMore && (
            <span className="text-xs font-medium">
              <Button
                type="button"
                variant="link"
                touchArea="expanded"
                disabled={disabled}
                aria-describedby={rejection && !drag ? rejectionId : undefined}
                data-testid="add-workspace-choose-folder"
                onClick={choose}
              >
                <span className="inline-flex items-center gap-1">
                  <PlusMediumIcon size="sm" />
                  Add folder
                </span>
              </Button>
            </span>
          )
        )}
      </Inline>
      {attached ? (
        <>
          <Surface
            variant="depth"
            data-drag-active={
              drag === 'folder' || drag === 'unknown' || undefined
            }
            data-testid="add-workspace-folder-drop"
          >
            <ul
              className="flex flex-col gap-0.5 p-0.5"
              aria-label="Source folders"
              aria-live="polite"
            >
              {folders.map((folder) => (
                <ListRowFrame as="li" key={folder.path} layout="grouped">
                  <AttachmentRow
                    disabled={disabled}
                    kind="folder"
                    name={folder.name}
                    path={folder.path}
                    remove={() => remove(folder.path)}
                  />
                </ListRowFrame>
              ))}
            </ul>
          </Surface>
          {!drag && rejection && (
            <FieldError id={rejectionId} announce>
              {rejection === 'multiple'
                ? 'Drop one folder at a time.'
                : 'Drop a folder instead of a file.'}
            </FieldError>
          )}
        </>
      ) : (
        <ProjectFolderTray
          testId="add-workspace-folder-drop"
          drag={disabled ? undefined : drag}
          attached={false}
        >
          <ProjectFolderPrompt
            requiresGit={requiresGit}
            rejection={rejection}
            choose={choose}
            disabled={disabled}
          />
        </ProjectFolderTray>
      )}
    </div>
  );
}

export function ProjectRepositorySummary({
  repositories,
  progress,
  percent,
}: {
  readonly repositories: readonly { owner: string; name: string }[];
  readonly progress?: ProjectClonePhase | undefined;
  readonly percent?: number | null;
}): JSX.Element {
  const multiple = repositories.length > 1;
  const rowPercent = multiple ? undefined : (percent ?? undefined);
  const phase = multiple && progress !== 'done' ? undefined : progress;
  return (
    <>
      <ul className={sourceTray} aria-live="polite">
        {repositories.map(({ owner, name }) => {
          const path = `${owner}/${name}`;
          return (
            <ListRowFrame as="li" key={path} layout="grouped">
              {rowPercent != null && (
                <ProjectCloneProgress percent={rowPercent} />
              )}
              <AttachmentRow
                name={name}
                path={path}
                kind="github"
                disabled
                progress={phase}
                percent={rowPercent}
              />
            </ListRowFrame>
          );
        })}
      </ul>
      {multiple && progress === 'running' && (
        <ProgressBar
          value={percent ?? 0}
          indeterminate={percent == null}
          tone="neutral"
          label="Cloning repositories"
        />
      )}
    </>
  );
}

export function ProjectCloneDestination({
  destination,
  chooseDestination,
  disabled,
  describedBy,
  testId = 'add-workspace-clone-destination',
}: {
  readonly destination: string;
  readonly chooseDestination: () => void;
  readonly describedBy?: string;
  readonly disabled: boolean;
  readonly testId?: string;
}): JSX.Element {
  return (
    <div className="text-xs" data-testid={testId}>
      <Inline gap="tight">
        <span className="shrink-0 fg-tertiary">Clone to</span>
        <Tooltip
          label={destination}
          replayBlock
          tone="inverse"
          whenClipped
          allowShrink
        >
          <ControlButton
            type="button"
            presentation="disclosure-inline"
            appearance={{ extent: 'content' }}
            data-testid={`${testId}-change`}
            aria-haspopup="dialog"
            aria-describedby={describedBy}
            aria-label="Choose clone destination"
            disabled={disabled}
            onClick={chooseDestination}
          >
            <span className={`truncate ${REPLAY_BLOCK_CLASS}`}>
              {destination || 'Choose a folder'}
            </span>
            <ChevronRightIcon size="sm" className="-ml-0.5 shrink-0" />
          </ControlButton>
        </Tooltip>
      </Inline>
    </div>
  );
}

export function ProjectRepositoryRows({
  repositories,
  clone,
  remove,
  retry,
  destination,
  chooseDestination,
  disabled,
}: {
  readonly disabled: boolean;
  readonly repositories: readonly ProjectRepository[];
  readonly clone: ProjectCloneState;
  readonly remove: (url: string) => void;
  readonly retry: () => void;
  readonly destination: string;
  readonly chooseDestination: () => void;
}): JSX.Element | null {
  if (!repositories.length) return null;
  return (
    <>
      <ul className={sourceTray} aria-live="polite">
        {repositories.map((repo) => {
          const active = clone.active === repo.url;
          const percent = active ? clone.percent : undefined;
          const failed = clone.failed === repo.url;
          return (
            <ListRowFrame as="li" key={repo.url} layout="grouped">
              {percent !== undefined && (
                <ProjectCloneProgress percent={percent} />
              )}
              <AttachmentRow
                disabled={disabled}
                name={repo.name}
                path={repo.fullName}
                kind={repo.github ? 'github' : 'git'}
                githubOwner={
                  repo.github ? repositoryOwner(repo.fullName) : undefined
                }
                remove={() => remove(repo.url)}
                retry={failed && !disabled ? retry : undefined}
                progress={
                  failed
                    ? 'failed'
                    : active
                      ? 'running'
                      : clone.completed.includes(repo.url)
                        ? 'done'
                        : clone.active
                          ? 'queued'
                          : undefined
                }
                percent={percent}
              />
            </ListRowFrame>
          );
        })}
      </ul>
      <ProjectCloneDestination
        destination={destination}
        disabled={disabled}
        chooseDestination={chooseDestination}
      />
    </>
  );
}

export function ProjectBrowseName({
  owner,
  name,
  testId,
}: {
  readonly owner: string;
  readonly name: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <Tooltip
      label={`${owner}/${name}`}
      tone="inverse"
      allowShrink
      whenClipped
      replayBlock
    >
      <span className="flex min-w-0">
        <span className={`truncate fg-secondary ${REPLAY_BLOCK_CLASS}`}>
          {owner}/
        </span>
        <span data-testid={testId} className="max-w-full shrink-0 truncate">
          {name}
        </span>
      </span>
    </Tooltip>
  );
}

interface RepositoryPickerBase {
  readonly loading: boolean;
  readonly retry: () => void;
  readonly cancel: () => void;
}

export interface OtherComputersSource {
  readonly body: ReactNode;
  readonly reviewing: boolean;
  readonly busy: boolean;
  readonly onOpen: () => void;
}

interface MultipleRepositories extends RepositoryPickerBase {
  readonly githubAvailable?: boolean;
  readonly otherComputers?: OtherComputersSource | undefined;
  readonly mode?: 'multiple';
  readonly localKeys?: ReadonlySet<string>;
  readonly attached: readonly ProjectRepository[];
  readonly repositories: readonly ProjectRepository[];
  readonly failed: boolean;
  readonly confirm: (next: ProjectRepository[]) => void;
}

interface SingleRepository extends RepositoryPickerBase {
  readonly mode: 'single';
  readonly repositories: readonly GitHubRepositoryPickerRow[];
  readonly selectedId: string | null;
  readonly search: string;
  readonly onSearchChange: (value: string) => void;
  readonly error?: string;
  readonly notice?: string;
  readonly noMatchMessage?: string;
  readonly paging: GitHubRepositoryPickerPaging;
  readonly testId: string;
  readonly confirm: (id: string) => void;
}

interface ProjectBrowseRow {
  readonly id: string;
  readonly name: string;
  readonly owner?: string;
  readonly github?: boolean;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly disabled: boolean;
  readonly checked: boolean;
  readonly choose: () => void;
  readonly testId?: string;
}

export function ProjectBrowseList({
  label,
  searchLabel,
  search,
  onSearchChange,
  searchRef,
  autoFocus = false,
  kind,
  rows,
  rowRefs,
  emptyMessage,
  fallback,
  children,
  testId,
  loading,
  status,
}: {
  readonly label: string;
  readonly searchLabel: string;
  readonly search: string;
  readonly onSearchChange: (value: string) => void;
  readonly searchRef?: Ref<HTMLInputElement>;
  readonly autoFocus?: boolean;
  readonly kind: 'checkbox' | 'radio';
  readonly rows: readonly ProjectBrowseRow[];
  readonly rowRefs?: { current: (HTMLInputElement | null)[] };
  readonly emptyMessage: string;
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
  readonly testId?: string | undefined;
  readonly loading?: boolean;
  readonly status?: ReactNode;
}): JSX.Element {
  return (
    <>
      <div className="shrink-0 px-6 pt-1 pb-3">
        <SearchField
          autoFocus={autoFocus}
          size="md"
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={search}
          ref={searchRef}
          onValueChange={onSearchChange}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
        />
      </div>
      <OverlayScrollArea
        className="flex-1"
        viewportClassName="snap-y snap-proximity overscroll-contain"
        contentClassName="px-6"
        thumbEndInset={0}
        edgeFadeSize={16}
      >
        <div
          className={REPLAY_BLOCK_CLASS}
          data-testid={testId}
          aria-busy={loading || undefined}
        >
          <span role="status" className="sr-only">
            {status}
          </span>
          {fallback ??
            (rows.length ? (
              <ChoiceList aria-label={label} kind={kind}>
                {rows.map((row, index) => (
                  <ChoiceField
                    key={row.id}
                    ref={(node) => {
                      if (rowRefs) rowRefs.current[index] = node;
                    }}
                    data-testid={row.testId}
                    kind={kind}
                    layout="row"
                    markPosition="end"
                    className="snap-start select-none"
                    leading={
                      <ProjectBrowseAvatar
                        owner={row.owner}
                        name={row.name}
                        github={row.github ?? false}
                      />
                    }
                    label={<Inline as="span">{row.label}</Inline>}
                    description={row.description}
                    disabled={row.disabled}
                    focusableWhenDisabled
                    checked={row.checked}
                    onChange={row.choose}
                  />
                ))}
              </ChoiceList>
            ) : (
              <SearchEmptyState title={emptyMessage} />
            ))}
          {children}
        </div>
      </OverlayScrollArea>
    </>
  );
}

const ROWS_WHILE_SLIDING = 12;

export function ProjectRepositoryPicker(
  props: MultipleRepositories | SingleRepository,
): JSX.Element {
  const { retry, cancel } = props;
  const [openedLoading] = useState(props.loading);
  const [opened] = useState(props);
  const [entered, setEntered] = useState(false);
  const markEntered = useCallback((): void => setEntered(true), []);
  const holding = openedLoading && !entered;
  const listed = entered ? props : opened;
  const loading = listed.loading || holding;
  const single = props.mode === 'single' ? props : undefined;
  const other = props.mode === 'single' ? undefined : props.otherComputers;
  const githubAvailable =
    props.mode === 'single' || props.githubAvailable !== false;
  const [source, setSource] = useState<'github' | 'other'>(
    githubAvailable ? 'github' : 'other',
  );
  const hasTabs = other && githubAvailable;
  const showOther =
    other && (!hasTabs || source === 'other' || other.reviewing);
  const tabs = hasTabs && !other.reviewing;
  const openOther = showOther ? other.onOpen : undefined;
  useEffect(() => {
    openOther?.();
  }, [openOther]);
  const panelId = useId();
  const kind = single ? 'radio' : 'checkbox';
  const [pendingId, setPendingId] = useState<string>();
  const pickedId = pendingId ?? single?.selectedId;
  const [selected, setSelected] = useState(() =>
    props.mode === 'single' ? [] : [...props.attached],
  );
  const [localSearch, setLocalSearch] = useState('');
  const search = single?.search ?? localSearch;
  const query = localSearch.trim().toLowerCase();
  const keys = new Set(selected.map(projectRepositoryKey));
  const rows =
    listed.mode === 'single'
      ? listed.repositories.map((repo) => ({
          ...repo,
          name: repo.fullName.slice(repo.fullName.indexOf('/') + 1),
          github: true,
          checked: repo.id === pickedId,
          choose: (): void => setPendingId(repo.id),
        }))
      : listed.repositories
          .filter((repo) => repo.fullName.toLowerCase().includes(query))
          .map((repo) => {
            const id = projectRepositoryKey(repo);
            const checked = keys.has(id);
            return {
              ...repo,
              id,
              checked,
              private: repo.isPrivate,
              archived: false,
              unavailableReason:
                !checked && listed.localKeys?.has(id)
                  ? 'Already added as a local folder'
                  : undefined,
              choose: (): void =>
                setSelected(
                  checked
                    ? selected.filter(
                        (item) => projectRepositoryKey(item) !== id,
                      )
                    : [...selected, repo],
                ),
            };
          });
  const changed =
    props.mode === 'single'
      ? pickedId !== props.selectedId &&
        rows.some((row) => row.checked && !row.unavailableReason)
      : selected.length !== props.attached.length ||
        props.attached.some((repo) => !keys.has(projectRepositoryKey(repo)));
  const failed =
    !holding &&
    (listed.mode === 'single' ? Boolean(listed.error) : listed.failed);
  const paging = single?.paging;
  const searchRef = useRef<HTMLInputElement>(null);
  const { rowRefs, beginLoad } = useLoadMoreFocus<HTMLInputElement>(
    searchRef,
    Boolean(paging?.loadingMore),
    rows.length,
  );
  const settled = !loading && !failed;
  const clipped = !entered && rows.length > ROWS_WHILE_SLIDING;
  const visibleRows = clipped ? rows.slice(0, ROWS_WHILE_SLIDING) : rows;
  const emptyMessage = single?.noMatchMessage ?? 'No repositories found';
  const github = (
    <ProjectBrowseList
      label="GitHub repositories"
      searchLabel="Search repositories"
      autoFocus={!tabs}
      search={search}
      searchRef={searchRef}
      onSearchChange={single?.onSearchChange ?? setLocalSearch}
      kind={kind}
      rowRefs={rowRefs}
      testId={single?.testId}
      loading={loading}
      emptyMessage={emptyMessage}
      rows={visibleRows.map((repo) => {
        const owner = repositoryOwner(repo.fullName);
        return {
          ...repo,
          owner,
          disabled: Boolean(repo.unavailableReason),
          description: repo.unavailableReason,
          label: (
            <>
              <ProjectBrowseName owner={owner} name={repo.name} />
              {repo.private && <Badge>Private</Badge>}
              {repo.archived && <Badge>Archived</Badge>}
            </>
          ),
        };
      })}
      status={
        paging?.loadingMore
          ? 'Loading more repositories'
          : settled
            ? rows.length === 0
              ? emptyMessage
              : rows.length === 1
                ? '1 repository'
                : `${rows.length} repositories`
            : null
      }
      fallback={
        failed ? (
          <ErrorState
            space="panel"
            message={single?.error || 'Couldn’t load repositories from GitHub.'}
            subtitle={single ? undefined : 'Check your connection.'}
            onRetry={retry}
          />
        ) : loading ? (
          <Skeleton
            loading
            label="Loading repositories"
            testId="repository-list-skeleton"
          >
            <ChoiceList aria-label="GitHub repositories" kind={kind}>
              {[
                'design-system',
                'web',
                'mobile-app',
                'api',
                'documentation',
                'cli',
                'web-admin',
                'tools',
              ].map((name) => (
                <ChoiceField
                  key={name}
                  kind={kind}
                  layout="row"
                  markPosition="end"
                  disabled
                  leading={<ProjectBrowseAvatar name={name} />}
                  label={'organization/' + name}
                />
              ))}
            </ChoiceList>
          </Skeleton>
        ) : null
      }
    >
      {settled && !clipped && paging?.hasMore && (
        <PagingFooter
          sheet
          paging={paging}
          testId={single?.testId}
          onLoadMore={() => {
            if (paging.loadingMore) return;
            beginLoad(rows.length);
            paging.onLoadMore();
          }}
        />
      )}
      {!holding && single?.notice && (
        <div className="pt-3">
          <Notice data-testid={`${single.testId}-notice`}>
            {single.notice}
          </Notice>
        </div>
      )}
    </ProjectBrowseList>
  );
  return (
    <DialogModal
      title={
        other?.reviewing
          ? 'Set up project'
          : tabs
            ? 'Browse'
            : showOther
              ? 'Other computers'
              : 'GitHub repositories'
      }
      onClose={cancel}
      closeButtonDisabled={other?.busy === true}
      closeOnBackdrop={!other?.busy}
      headerSpacing={tabs ? 'tight' : 'default'}
      dataTestId="add-workspace-github-repo-list"
      headerBorder={false}
      inset="flush"
      scrollableBody={false}
      maxHeight="min(640px, 100%)"
      maxWidth="md"
      motion="stack-sheet"
      height={!showOther && loading ? 'min(640px, 100%)' : undefined}
      retainContentHeight
      onEntered={markEntered}
      footer={
        showOther ? undefined : (
          <>
            <Button type="button" size="compact" onClick={cancel}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              size="compact"
              disabled={!changed || loading || failed}
              onClick={() => {
                if (props.mode !== 'single') props.confirm(selected);
                else if (pickedId && changed) props.confirm(pickedId);
              }}
            >
              Confirm
            </Button>
          </>
        )
      }
    >
      {tabs && (
        <div className="shrink-0 px-6 pb-3">
          <TabBar<'github' | 'other'>
            label="Source"
            density="compact"
            panelId={panelId}
            items={[
              { id: 'github', label: 'GitHub' },
              { id: 'other', label: 'Other computers' },
            ]}
            value={showOther ? 'other' : 'github'}
            onChange={setSource}
          />
        </div>
      )}
      <div
        id={panelId}
        role={tabs ? 'tabpanel' : undefined}
        aria-label={
          tabs ? (showOther ? 'Other computers' : 'GitHub') : undefined
        }
        className="flex min-h-0 flex-1 flex-col"
      >
        {!showOther && github}
        {other && (
          <div
            className={showOther ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          >
            {other.reviewing ? (
              <OverlayScrollArea
                contentClassName="px-6 pt-1 pb-4"
                className="flex-1"
              >
                {other.body}
              </OverlayScrollArea>
            ) : (
              other.body
            )}
          </div>
        )}
      </div>
    </DialogModal>
  );
}
