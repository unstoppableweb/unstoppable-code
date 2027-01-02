'use client';

import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  ChoiceList,
  ChoiceField,
  CopyDetailsButton,
  DelayedLoadingPlaceholder,
  Picker,
  Notice,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerSection,
  PickerSectionLabel,
  RailIconButton,
  SearchField,
  Skeleton,
  Badge,
} from '@canopy/ui-shared/components';
import { FilterIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  GITHUB_REPOSITORY_QUERY_MAX_LENGTH,
  type GitHubRepositoryPickerItem,
  type GitHubRepositoryPickerPage,
} from '@canopy/protocol/settings/organization-repositories';
import { useSettingsPrivacy } from '../host';
import {
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../errors';

export type GitHubRepositoryMultiPickerItem = GitHubRepositoryPickerItem;

export interface GitHubRepositoryPageRequest {
  query: string;
  cursor?: string;
}

function joinClasses(...classes: string[]): string {
  return classes.filter(Boolean).join(' ');
}

type VisibilityFilter = 'all' | 'public' | 'private';
type StatusFilter = 'all' | 'active' | 'archived';
interface RepositoryFilters {
  visibility: VisibilityFilter;
  status: StatusFilter;
}
const NO_FILTERS: RepositoryFilters = { visibility: 'all', status: 'all' };

function matchesFilters(
  repository: GitHubRepositoryPickerItem,
  filters: RepositoryFilters,
): boolean {
  if (filters.visibility === 'public' && repository.private) return false;
  if (filters.visibility === 'private' && !repository.private) return false;
  if (filters.status === 'active' && repository.archived) return false;
  if (filters.status === 'archived' && !repository.archived) return false;
  return true;
}

interface FilterOption<Value extends string> {
  value: Value;
  label: string;
  testId: string;
}
const VISIBILITY_OPTIONS: ReadonlyArray<FilterOption<VisibilityFilter>> = [
  { value: 'all', label: 'All', testId: 'any-visibility' },
  { value: 'public', label: 'Public', testId: 'public' },
  { value: 'private', label: 'Private', testId: 'private' },
];
const STATUS_OPTIONS: ReadonlyArray<FilterOption<StatusFilter>> = [
  { value: 'all', label: 'All', testId: 'any-status' },
  { value: 'active', label: 'Active', testId: 'active' },
  { value: 'archived', label: 'Archived', testId: 'archived' },
];

interface RepositoryFilterMenuProps {
  filters: RepositoryFilters;
  onChange: (filters: RepositoryFilters) => void;
  disabled: boolean;
  testIdPrefix: string;
}

function RepositoryFilterMenu({
  filters,
  onChange,
  disabled,
  testIdPrefix,
}: RepositoryFilterMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const active =
    filters.visibility !== NO_FILTERS.visibility ||
    filters.status !== NO_FILTERS.status;
  const title = 'Filter repositories';
  const section = <Value extends string>(
    heading: string,
    options: ReadonlyArray<FilterOption<Value>>,
    current: Value,
    choose: (value: Value) => void,
  ): JSX.Element => (
    <div role="group" aria-label={heading}>
      <PickerSectionLabel>{heading}</PickerSectionLabel>
      {options.map((option) => {
        const checked = option.value === current;
        return (
          <PickerOption
            key={option.value}
            role="menuitemradio"
            aria-checked={checked}
            selected={checked}
            data-testid={`${testIdPrefix}-filter-${option.testId}`}
            onClick={(): void => choose(option.value)}
          >
            <PickerOptionCheck selected={checked} reserveSpace />
            <PickerOptionContent>
              <PickerOptionLabel>{option.label}</PickerOptionLabel>
            </PickerOptionContent>
          </PickerOption>
        );
      })}
    </div>
  );
  return (
    <div className="relative shrink-0">
      <RailIconButton
        ref={triggerRef}
        icon={FilterIcon}
        iconSize={16}
        size="row"
        disabled={disabled}
        aria-label={title}
        aria-haspopup="true"
        aria-expanded={open}
        title={title}
        data-testid={`${testIdPrefix}-filter-trigger`}
        data-active={active ? 'true' : 'false'}
        onClick={(): void => setOpen((current) => !current)}
      />
      {active && (
        <Dot
          tone="filter"
          className="pointer-events-none absolute right-0.5 top-0.5"
        />
      )}
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        interaction="menu"
        closeOnSelect={false}
        aria-label={title}
        data-testid={`${testIdPrefix}-filter-menu`}
      >
        {section(
          'Visibility',
          VISIBILITY_OPTIONS,
          filters.visibility,
          (visibility) => onChange({ ...filters, visibility }),
        )}
        <PickerSection>
          {section('Status', STATUS_OPTIONS, filters.status, (status) =>
            onChange({ ...filters, status }),
          )}
        </PickerSection>
      </Picker>
    </div>
  );
}

interface RepositoryChoiceProps {
  repository: GitHubRepositoryPickerItem;
  blockClassName: string;
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
  testIdPrefix: string;
}

function RepositoryChoice({
  repository,
  blockClassName,
  selected,
  disabled,
  onClick,
  testIdPrefix,
}: RepositoryChoiceProps): JSX.Element {
  return (
    <ChoiceField
      layout="row"
      data-testid={`${testIdPrefix}-${repository.id}`}
      checked={selected}
      disabled={disabled}
      onChange={onClick}
      end={
        repository.private || repository.archived ? (
          <span className="flex items-center gap-2">
            {repository.private && <Badge>Private</Badge>}
            {repository.archived && <Badge>Archived</Badge>}
          </span>
        ) : undefined
      }
      label={
        <span
          className={joinClasses('min-w-0 flex-1 break-words', blockClassName)}
        >
          {repository.fullName}
          <span className="block fg-secondary">
            Default branch: {repository.defaultBranch ?? 'Not set'}
          </span>
        </span>
      }
    />
  );
}

const noop = (): void => undefined;

const SAMPLE_REPOSITORIES: readonly GitHubRepositoryPickerItem[] = [
  {
    id: 1,
    fullName: 'sample/repository',
    owner: 'sample',
    name: 'repository',
    defaultBranch: 'main',
    private: false,
    archived: false,
    htmlUrl: '',
  },
  {
    id: 2,
    fullName: 'sample/another',
    owner: 'sample',
    name: 'another',
    defaultBranch: 'main',
    private: false,
    archived: false,
    htmlUrl: '',
  },
];

function RepositoryChoicesSkeleton({
  testIdPrefix,
}: {
  testIdPrefix: string;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading repositories"
      testId="settings-skeleton-list"
      className="w-full"
    >
      <ChoiceList aria-label="Repositories">
        {SAMPLE_REPOSITORIES.map((repository) => (
          <RepositoryChoice
            key={repository.id}
            repository={repository}
            blockClassName=""
            selected={false}
            disabled={false}
            onClick={noop}
            testIdPrefix={testIdPrefix}
          />
        ))}
      </ChoiceList>
    </Skeleton>
  );
}

function DefaultPickerError({
  failure,
}: {
  failure: SettingsFailure;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      actions={
        failure.details !== undefined ? (
          <CopyDetailsButton details={failure.details} />
        ) : undefined
      }
    >
      {failure.copy}
    </Notice>
  );
}

const EMPTY_PAGE: GitHubRepositoryPickerPage = {
  repositories: [],
  nextCursor: null,
  repositorySelection: null,
};

export interface GitHubRepositoryMultiPickerProps {
  listRepositories: (
    request: GitHubRepositoryPageRequest,
  ) => Promise<GitHubRepositoryPickerPage>;
  selected: readonly GitHubRepositoryPickerItem[];
  onSelectionChange: (repositories: GitHubRepositoryPickerItem[]) => void;
  disabled: boolean;
  maxSelected: number;
  errorScope: string;
  knownErrors?: readonly KnownSettingsError[];
  renderError?: (error: unknown, failure: SettingsFailure) => ReactNode;
  testIdPrefix: string;
}

interface PickerFailure {
  error: unknown;
  failure: SettingsFailure;
}

export function GitHubRepositoryMultiPicker({
  listRepositories,
  selected,
  onSelectionChange,
  disabled,
  maxSelected,
  errorScope,
  knownErrors,
  renderError,
  testIdPrefix,
}: GitHubRepositoryMultiPickerProps): JSX.Element {
  const errorCopy = useSettingsErrorCopy(errorScope);
  const { blockClassName } = useSettingsPrivacy();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<GitHubRepositoryPickerPage>(EMPTY_PAGE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<PickerFailure | null>(null);
  const [retry, setRetry] = useState(0);
  const [filters, setFilters] = useState<RepositoryFilters>(NO_FILTERS);
  const requestVersion = useRef(0);
  const pending = useRef(false);
  const searchEdited = useRef(false);
  const loader = useRef(listRepositories);
  loader.current = listRepositories;
  const known = useRef(knownErrors);
  known.current = knownErrors;

  useEffect(() => {
    const version = ++requestVersion.current;
    pending.current = true;
    const load = async (): Promise<void> => {
      try {
        const response = await loader.current({ query });
        if (requestVersion.current === version) {
          setPage(response);
          setError(null);
        }
      } catch (err) {
        if (requestVersion.current === version)
          setError({
            error: err,
            failure: errorCopy.loadFailure(err, known.current),
          });
      } finally {
        if (requestVersion.current === version) {
          pending.current = false;
          setLoading(false);
        }
      }
    };
    const timer = searchEdited.current
      ? setTimeout((): void => {
          void load();
        }, 300)
      : undefined;
    if (!searchEdited.current) void load();
    return (): void => {
      clearTimeout(timer);
      requestVersion.current = version + 1;
    };
  }, [errorCopy, query, retry]);

  const resetSearch = (): void => {
    ++requestVersion.current;
    pending.current = true;
    setLoading(true);
    setError(null);
    setPage(EMPTY_PAGE);
  };

  const loadMore = async (): Promise<void> => {
    if (!page.nextCursor || pending.current || disabled) return;
    const version = requestVersion.current;
    pending.current = true;
    setLoading(true);
    setError(null);
    try {
      const response = await loader.current({
        query,
        cursor: page.nextCursor,
      });
      if (version === requestVersion.current)
        setPage((current) => ({
          ...response,
          repositories: [
            ...current.repositories,
            ...response.repositories.filter(
              (repository) =>
                !current.repositories.some(
                  (existing) => existing.id === repository.id,
                ),
            ),
          ],
        }));
    } catch (err) {
      if (version === requestVersion.current)
        setError({
          error: err,
          failure: errorCopy.loadFailure(err, known.current),
        });
    } finally {
      if (version === requestVersion.current) {
        pending.current = false;
        setLoading(false);
      }
    }
  };
  const capped = selected.length >= maxSelected;
  const filtered = page.repositories.filter((repository) =>
    matchesFilters(repository, filters),
  );
  return (
    <section
      data-testid={`${testIdPrefix}-picker`}
      className="flex flex-col gap-4"
    >
      <div className="flex items-end gap-2">
        <SearchField
          aria-label="Search repositories"
          placeholder="Search repositories"
          maxLength={GITHUB_REPOSITORY_QUERY_MAX_LENGTH}
          value={query}
          disabled={disabled}
          className="min-w-0 flex-1"
          onValueChange={(value): void => {
            const nextQuery = value.slice(
              0,
              GITHUB_REPOSITORY_QUERY_MAX_LENGTH,
            );
            if (nextQuery !== query) {
              resetSearch();
              searchEdited.current = true;
              setQuery(nextQuery);
            }
          }}
        />
        <RepositoryFilterMenu
          filters={filters}
          onChange={setFilters}
          disabled={disabled}
          testIdPrefix={testIdPrefix}
        />
      </div>
      {page.repositorySelection === 'selected' && (
        <Notice>
          Only repositories the installation was granted show here. Manage
          access on GitHub to add more.
        </Notice>
      )}
      {error &&
        (renderError ? (
          renderError(error.error, error.failure)
        ) : (
          <DefaultPickerError failure={error.failure} />
        ))}
      {error && !page.nextCursor && (
        <Button
          variant="secondary"
          size="compact"
          className="self-start"
          disabled={loading || disabled}
          onClick={(): void => {
            resetSearch();
            setRetry((current) => current + 1);
          }}
        >
          Try again
        </Button>
      )}
      {loading && page.repositories.length === 0 && (
        <DelayedLoadingPlaceholder>
          <RepositoryChoicesSkeleton testIdPrefix={testIdPrefix} />
        </DelayedLoadingPlaceholder>
      )}
      {!loading && !error && page.repositories.length === 0 && (
        <Notice>
          No repositories found. Try another search or manage access on GitHub.
        </Notice>
      )}
      {page.repositories.length > 0 && filtered.length === 0 && (
        <p className="text-s fg-secondary">
          No repositories match these filters.
        </p>
      )}
      {filtered.length > 0 && (
        <ChoiceList aria-label="Repositories">
          {filtered.map((repository) => {
            const checked = selected.some(
              (entry) => entry.id === repository.id,
            );
            return (
              <RepositoryChoice
                key={repository.id}
                repository={repository}
                blockClassName={blockClassName}
                selected={checked}
                disabled={disabled || (!checked && capped)}
                testIdPrefix={testIdPrefix}
                onClick={(): void => {
                  if (checked)
                    onSelectionChange(
                      selected.filter((entry) => entry.id !== repository.id),
                    );
                  else if (!capped)
                    onSelectionChange([...selected, repository]);
                }}
              />
            );
          })}
        </ChoiceList>
      )}
      <p aria-live="polite">{selected.length} selected</p>
      {capped && <Notice>Select up to {maxSelected} repositories.</Notice>}
      {page.nextCursor && (
        <Button
          variant="secondary"
          size="compact"
          className="self-start"
          data-testid={`${testIdPrefix}-load-more`}
          loading={loading}
          disabled={disabled}
          onClick={(): void => {
            void loadMore();
          }}
        >
          Load more
        </Button>
      )}
    </section>
  );
}
