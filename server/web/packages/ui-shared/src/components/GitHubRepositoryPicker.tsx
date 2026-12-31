'use client';

import { Badge } from '../primitives/Badge';
import { Stack } from '../primitives/Stack';
import { useId, useRef, type JSX } from 'react';
import { ListRow } from '../primitives/ListRow';
import { TextInput } from '../primitives/Field';
import { FormField } from '../primitives/FormField';
import { Notice } from '../primitives/Notice';
import { PickerOptionCheck } from '../primitives/PickerParts';
import { ErrorState } from '../primitives/StatusBlocks';
import {
  PagingFooter,
  useLoadMoreFocus,
  type GitHubRepositoryPickerPaging,
} from './RepositoryPaging';
import { ProjectBrowseAvatar, repositoryOwner } from './ProjectBrowseAvatar';

export type { GitHubRepositoryPickerPaging } from './RepositoryPaging';

export interface GitHubRepositoryPickerRow {
  readonly id: string;
  readonly fullName: string;
  readonly description: string | null;
  readonly private: boolean;
  readonly archived: boolean;
  readonly unavailableReason?: string;
}

export interface GitHubRepositoryPickerProps {
  readonly repositories: readonly GitHubRepositoryPickerRow[];
  readonly totalCount: number;
  readonly loading: boolean;
  readonly error: string;
  readonly search: string;
  readonly onSearchChange: (value: string) => void;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onRetry: () => void;
  readonly testId?: string;
  readonly paging?: GitHubRepositoryPickerPaging;
  readonly label?: string;
  readonly searchPlaceholder?: string;
  readonly emptyMessage?: string;
  readonly noMatchMessage?: string;
  readonly notice?: string;
}

interface RepositoryRowProps {
  readonly repository: GitHubRepositoryPickerRow;
  readonly selected: boolean;
  readonly reasonId: string;
  readonly onSelect: (id: string) => void;
  readonly buttonRef: (element: HTMLButtonElement | null) => void;
}

function RepositoryRow({
  repository,
  selected,
  reasonId,
  onSelect,
  buttonRef,
}: RepositoryRowProps): JSX.Element {
  const reason =
    repository.unavailableReason === undefined ||
    repository.unavailableReason === ''
      ? null
      : repository.unavailableReason;
  const unavailable = reason !== null;
  return (
    <li>
      <ListRow
        ref={buttonRef}
        shape="square"
        size="lg"
        selected={selected}
        aria-pressed={selected}
        aria-disabled={unavailable || undefined}
        aria-describedby={unavailable ? reasonId : undefined}
        onClick={() => onSelect(repository.id)}
        icon={
          <ProjectBrowseAvatar
            github
            owner={repositoryOwner(repository.fullName)}
            name={repository.fullName}
            size="sm"
          />
        }
        trailing={<PickerOptionCheck selected={selected} reserveSpace />}
        description={
          repository.description || unavailable ? (
            <>
              {repository.description && (
                <span className="block truncate" title={repository.description}>
                  {repository.description}
                </span>
              )}
              {unavailable && (
                <span
                  id={reasonId}
                  className="block whitespace-normal fg-secondary"
                >
                  {reason}
                </span>
              )}
            </>
          ) : undefined
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{repository.fullName}</span>
          {repository.private && <Badge>Private</Badge>}
          {repository.archived && <Badge>Archived</Badge>}
        </span>
      </ListRow>
    </li>
  );
}

export function GitHubRepositoryPicker({
  repositories,
  totalCount,
  loading,
  error,
  search,
  onSearchChange,
  selectedId,
  onSelect,
  onRetry,
  testId,
  paging,
  label = 'Repository',
  searchPlaceholder = 'Search your repositories',
  emptyMessage = 'No repositories returned from GitHub.',
  noMatchMessage,
  notice,
}: GitHubRepositoryPickerProps): JSX.Element {
  const reasonIdPrefix = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const loadingMore = paging?.loadingMore === true;
  const rowCount = repositories.length;
  const { rowRefs, beginLoad } = useLoadMoreFocus<HTMLButtonElement>(
    searchRef,
    loadingMore,
    rowCount,
  );

  const requestMore = (): void => {
    if (paging === undefined || paging.loadingMore) return;
    beginLoad(rowCount);
    paging.onLoadMore();
  };

  const settled = !loading && !error;

  return (
    <Stack gap="inline">
      <FormField label={label}>
        {(control) => (
          <TextInput
            {...control}
            ref={searchRef}
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault();
            }}
            placeholder={searchPlaceholder}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="search"
          />
        )}
      </FormField>

      <div
        className="max-h-64 overflow-y-auto rounded-lg border bg-base"
        data-testid={testId}
        aria-busy={loading || undefined}
      >
        <div role="status">
          {loading && (
            <div className="px-3 py-4 text-xs fg-secondary">
              Loading your GitHub repositories…
            </div>
          )}

          {settled && totalCount === 0 && (
            <div className="px-3 py-4 text-xs fg-secondary">{emptyMessage}</div>
          )}

          {settled && totalCount > 0 && rowCount === 0 && (
            <div className="px-3 py-4 text-xs fg-secondary">
              {noMatchMessage ?? <>No matches for &ldquo;{search}&rdquo;.</>}
            </div>
          )}

          {settled && rowCount > 0 && (
            <span className="sr-only">
              {rowCount === 1 ? '1 repository' : `${rowCount} repositories`}
            </span>
          )}

          {loadingMore && (
            <span className="sr-only">Loading more repositories</span>
          )}
        </div>

        {!loading && error && (
          <ErrorState space="panel" message={error} onRetry={onRetry} />
        )}

        {settled && rowCount > 0 && (
          <ul className="divide-y">
            {repositories.map((repository, index) => (
              <RepositoryRow
                key={repository.id}
                repository={repository}
                selected={repository.id === selectedId}
                reasonId={`${reasonIdPrefix}-reason-${index}`}
                onSelect={onSelect}
                buttonRef={(element) => {
                  rowRefs.current[index] = element;
                }}
              />
            ))}
          </ul>
        )}

        {settled && paging?.hasMore === true && (
          <PagingFooter
            paging={paging}
            testId={testId}
            onLoadMore={requestMore}
          />
        )}
      </div>

      {notice && (
        <Notice data-testid={testId ? `${testId}-notice` : undefined}>
          {notice}
        </Notice>
      )}
    </Stack>
  );
}
