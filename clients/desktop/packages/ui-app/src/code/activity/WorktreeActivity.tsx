'use client';

import {
  createContext,
  useContext,
  type Ref,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ActivityActionRow,
  ActivityCardItem,
  Tooltip,
  useCopyToClipboard,
} from '@canopy/ui-shared/components';
import {
  BranchIcon,
  CheckIcon,
  CopyIcon,
  FolderIcon,
  LaptopIcon,
  GitBranchLineIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { ActivityCardRow } from './ActivityCardView';
import type { WorktreeTopBarPinnedAction } from '../shell/WorktreeTopBarPins';

interface Workspace {
  readonly worktreeId: string;
  readonly branch: string;
  readonly location: string;
  readonly branches?: readonly {
    repoId: string;
    repoName: string;
    branch: string;
  }[];
  readonly folder?: ReactNode;
  readonly botActivity?: {
    readonly header: ReactNode;
    readonly work?: ActivityCardRow;
  };
  readonly actions?: ReactNode;
  readonly pins?: readonly WorktreeTopBarPinnedAction[];
  readonly projectSettings?: ReactNode;
  readonly branchControl?: ReactNode;
  readonly baseBranch?: {
    readonly label: ReactNode;
    readonly accessory?: ReactNode;
    readonly onClick?: () => void;
    readonly triggerRef?: Ref<HTMLButtonElement>;
    readonly expanded?: boolean;
  };
  readonly pullRequestActions?: ReactNode;
  readonly onViewChanges?: () => void;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function useWorktreeActivity(worktreeId: string): Workspace | null {
  const workspace = useContext(WorkspaceContext);
  return workspace?.worktreeId === worktreeId ? workspace : null;
}

export function WorktreeActivityProvider({
  children,
  ...workspace
}: Workspace & { readonly children: ReactNode }): JSX.Element {
  return (
    <WorkspaceContext.Provider value={workspace}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function WorkingFolder({
  path,
}: {
  readonly path: string;
}): JSX.Element {
  const { copy, copied } = useCopyToClipboard();
  const normalized = path.split('\\').join('/').replace(/\/$/, '');
  const end = normalized.lastIndexOf('/');
  const name = normalized.slice(end + 1) || path;
  const parent = end > 0 ? normalized.slice(0, end) : '';
  return (
    <Tooltip
      className="w-full"
      contentClassName="w-max max-w-56 whitespace-normal wrap-anywhere"
      tone="inverse"
      label={copied ? 'Path copied' : 'Working folder'}
      replayBlock
      description={path}
    >
      <ActivityCardItem
        testId="working-folder"
        icon={copied ? <CheckIcon /> : <FolderIcon />}
        label={
          <span className={REPLAY_BLOCK_CLASS}>
            <span className="sr-only">Copy working folder path, {path}</span>
            <span aria-hidden="true">
              {name}
              {parent && <span className="fg-tertiary"> · {parent}</span>}
            </span>
          </span>
        }
        onClick={(event) => void copy(path, event.currentTarget.ownerDocument)}
      />
    </Tooltip>
  );
}

export function WorkingBranch({
  branch,
  repoName,
  actions,
  testId = 'working-branch',
}: {
  branch: string;
  repoName?: string;
  actions?: ReactNode;
  testId?: string;
}): JSX.Element {
  const { copy, copied } = useCopyToClipboard();
  return (
    <ActivityCardItem
      testId={testId}
      icon={<BranchIcon />}
      label={
        <span className="flex items-center gap-2">
          <span className={`truncate-fade ${REPLAY_MASK_CLASS}`} title={branch}>
            {branch}
            {repoName && <span className="fg-tertiary"> · {repoName}</span>}
          </span>
          <span className="sr-only">, Copy branch name</span>
          <span className="sr-only" role="status">
            {copied && 'Copied'}
          </span>
          {copied ? (
            <CheckIcon size="xs" className="shrink-0 fg-secondary" />
          ) : (
            <CopyIcon
              size="xs"
              className="shrink-0 fg-tertiary opacity-0 transition-opacity group-hover/list-row:opacity-100 group-focus-within/list-row:opacity-100 pointer-coarse:opacity-100"
            />
          )}
        </span>
      }
      onClick={(event) => void copy(branch, event.currentTarget.ownerDocument)}
      actions={actions}
    />
  );
}

export function EnvironmentRows({
  branch,
  branches,
  branchControl,
  baseBranch,
  location,
  folder,
}: Workspace): JSX.Element {
  return (
    <>
      <ActivityCardItem icon={<LaptopIcon />} label={location} />
      {folder}
      {branchControl}
      {branches?.length
        ? branches.map((repo) => (
            <WorkingBranch
              key={repo.repoId}
              branch={repo.branch}
              repoName={repo.repoName}
            />
          ))
        : !branchControl && branch && <WorkingBranch branch={branch} />}
      {baseBranch && (
        <ActivityCardItem
          icon={<GitBranchLineIcon />}
          label={
            <>
              Base branch{' '}
              <span className={`fg-tertiary ${REPLAY_MASK_CLASS}`}>
                · {baseBranch.label}
              </span>
            </>
          }
          onClick={baseBranch.onClick}
          testId="pr-status-bar-base-branch"
          buttonProps={
            baseBranch.onClick
              ? {
                  ref: baseBranch.triggerRef,
                  'aria-haspopup': 'dialog',
                  'aria-expanded': baseBranch.expanded,
                }
              : undefined
          }
          actions={baseBranch.accessory}
        />
      )}
    </>
  );
}

export function WorkspaceActions({ pins, actions }: Workspace): JSX.Element {
  return (
    <>
      {actions}
      {pins?.map((pin) => (
        <ActivityActionRow
          key={pin.id}
          icon={<TerminalIcon />}
          title={pin.shortcut}
          label={
            <span className={REPLAY_MASK_CLASS}>
              {pin.running ? `Show ${pin.label}` : pin.label}
            </span>
          }
          onClick={pin.onRun}
          disabled={pin.pending === true}
        />
      ))}
    </>
  );
}
