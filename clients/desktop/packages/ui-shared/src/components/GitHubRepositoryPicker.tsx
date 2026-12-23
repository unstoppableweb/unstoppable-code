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

/**
 * One repository the picker can show. `id` is the host's stable identity for
 * the row (desktop uses the full name; web uses GitHub's immutable repository
 * id), so a rename never moves the selection. `fullName` is only what the user
 * reads.
 */
export interface GitHubRepositoryPickerRow {
  readonly id: string;
  readonly fullName: string;
  readonly description: string | null;
  readonly private: boolean;
  /**
   * Display metadata only: it adds the Archived badge and nothing else. An
   * archived repository can be chosen unless the host also gives it an
   * `unavailableReason`, so one host's policy never disables another's rows.
   */
  readonly archived: boolean;
  /**
   * Set to make the row unavailable: it cannot be chosen, and this text says
   * why, on the row. The only thing that disables a row. Empty means none.
   */
  readonly unavailableReason?: string;
}

export interface GitHubRepositoryPickerProps {
  /** The rows to show, already filtered by the host for `search`. */
  readonly repositories: readonly GitHubRepositoryPickerRow[];
  /**
   * How many repositories the account has before `search` narrowed them. Zero
   * means "GitHub returned none"; above zero with no rows means "no matches".
   */
  readonly totalCount: number;
  /** The first page is loading: only a loading line shows. */
  readonly loading: boolean;
  /** A non-empty message replaces the list and offers `onRetry`. */
  readonly error: string;
  readonly search: string;
  readonly onSearchChange: (value: string) => void;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onRetry: () => void;
  /**
   * Test id of the scrolling list container. The Load more button and the
   * notice take `${testId}-load-more` and `${testId}-notice`.
   */
  readonly testId?: string;
  /** Present for a paged listing; absent when the host lists everything. */
  readonly paging?: GitHubRepositoryPickerPaging;
  /** Label above the search field. Defaults to "Repository". */
  readonly label?: string;
  /** Defaults to "Search your repositories". */
  readonly searchPlaceholder?: string;
  /** Shown when `totalCount` is zero. Defaults to the GitHub-returned-none copy. */
  readonly emptyMessage?: string;
  /**
   * Shown when `totalCount` is above zero and no row matches. Defaults to
   * quoting `search`; a host that searches only the pages it has loaded says so.
   */
  readonly noMatchMessage?: string;
  /** A state worth knowing while choosing, such as an incomplete search. */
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

/**
 * Searchable list of GitHub repositories to choose one from. Pure display: the
 * host owns the data, the filtering, the selection, the paging and every
 * transport detail, and this component only reports what the user did.
 *
 * Rows are buttons in a list, not a listbox: Tab reaches each row and Enter or
 * Space chooses it, and the chosen row reports `aria-pressed`. An unavailable
 * row is `aria-disabled` rather than `disabled`, so it stays reachable and its
 * reason is read with it.
 */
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
            // A host may wrap the picker in a form; Enter here only refines
            // the search and must not submit it.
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
        {/* One region that stays mounted, so a screen reader announces the
            state it changes to (loading, none, no match, how many). */}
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
