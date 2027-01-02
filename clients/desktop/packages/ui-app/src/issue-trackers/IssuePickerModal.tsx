import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { useEffect, useRef, useState, type JSX } from 'react';
import {
  issueTrackerSearchFailureMessage,
  type IssueTrackerIssueSummary,
  type IssueTrackerProviderDescriptor,
  type IssueTrackerSearchResponse,
} from '@canopy/protocol/issue-trackers';
import {
  Button,
  DialogModal,
  EmptyState,
  KeyHintFooter,
  PickerSearchList,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionTrailing,
  PickerState,
  WordBoundaryTruncatedText,
} from '@canopy/ui-shared/components';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';
import { pickerKeyHints } from '@canopy/ui-shared/lib/shortcuts';
import { issueTrackerCopy } from './issue-tracker-copy';

const SEARCH_DEBOUNCE_MS = 300;
const NO_ISSUES: readonly IssueTrackerIssueSummary[] = [];

function issueKey(issue: IssueTrackerIssueSummary): string {
  return `${issue.providerId}:${issue.id}`;
}

function issueLabel(issue: IssueTrackerIssueSummary): string {
  return `${issue.identifier} ${issue.title}`;
}

export interface IssuePickerModalProps {
  providers: readonly IssueTrackerProviderDescriptor[];
  search: (query: string) => Promise<IssueTrackerSearchResponse>;
  onSelect: (issue: IssueTrackerIssueSummary) => void;
  onClose: () => void;
  needsConnection?: boolean;
  onConnect?: () => void;
  acceptsLink?: (query: string) => boolean;
  ownerDocument?: Document;
}

export function IssuePickerModal({
  providers,
  search,
  onSelect,
  onClose,
  needsConnection = false,
  onConnect,
  acceptsLink,
  ownerDocument,
}: IssuePickerModalProps): JSX.Element {
  const copy = issueTrackerCopy(providers);
  const showProvider = providers.length > 1;
  const testId = `${copy.testIdPrefix}-picker`;
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<IssueTrackerIssueSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchSeqRef = useRef(0);
  const searchRef = useRef(search);

  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  const trimmedQuery = query.trim();
  const canSearch =
    trimmedQuery.length > 0 &&
    (!needsConnection || acceptsLink?.(trimmedQuery) === true);

  useEffect(() => {
    if (!canSearch) {
      searchSeqRef.current += 1;
      setSearching(false);
      setResults([]);
      setError(null);
      return;
    }

    const seq = ++searchSeqRef.current;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async (): Promise<void> => {
        try {
          const found = await searchRef.current(trimmedQuery);
          if (searchSeqRef.current !== seq) return;
          setResults(found.issues);
          const [failure] = found.failures;
          setError(failure ? issueTrackerSearchFailureMessage(failure) : null);
        } catch {
          if (searchSeqRef.current !== seq) return;
          setResults([]);
          setError(copy.searchUnavailable);
        } finally {
          if (searchSeqRef.current === seq) {
            setSearching(false);
          }
        }
      })();
    }, SEARCH_DEBOUNCE_MS);

    return (): void => {
      window.clearTimeout(timer);
    };
  }, [canSearch, trimmedQuery, copy.searchUnavailable]);

  function handleSelect(issue: IssueTrackerIssueSummary): void {
    onSelect(issue);
    onClose();
  }

  const showConnect = needsConnection && !canSearch;
  const showSearch = !needsConnection || acceptsLink !== undefined;
  const [chosenProvider] = providers;
  const emptyLabel = canSearch
    ? (error ?? copy.noMatches)
    : needsConnection
      ? null
      : copy.searchPrompt;

  return (
    <DialogModal
      onClose={onClose}
      title={copy.title}
      titleId={`${testId}-title`}
      placement="top"
      maxWidth="2xl"
      inset="flush"
      headerBorder={false}
      scrollableBody={false}
      ownerDocument={ownerDocument}
      dataTestId={testId}
    >
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-2">
        {showSearch ? (
          <PickerSearchList
            items={canSearch ? results : NO_ISSUES}
            getKey={issueKey}
            getLabel={issueLabel}
            query={query}
            onQueryChange={setQuery}
            loading={canSearch && searching}
            loadingLabel={copy.searching}
            emptyLabel={emptyLabel}
            renderItem={(issue) => {
              const description = issue.description?.trim() ?? '';
              return (
                <>
                  <PickerOptionContent>
                    <span className="flex min-w-0 items-center gap-2">
                      {showProvider ? (
                        <IssueTrackerIcon
                          providerId={issue.providerId}
                          size="sm"
                          className="shrink-0"
                        />
                      ) : null}
                      <Badge>
                        <span className="font-mono">{issue.identifier}</span>
                      </Badge>
                      <PickerOptionLabel className="min-w-0 flex-1">
                        <WordBoundaryTruncatedText
                          text={issue.title}
                          hoverTitle
                          data-testid={`${testId}-result-title`}
                          className="block"
                        />
                      </PickerOptionLabel>
                    </span>
                    {description.length > 0 && (
                      <PickerOptionDescription>
                        {description}
                      </PickerOptionDescription>
                    )}
                  </PickerOptionContent>
                  <PickerOptionTrailing>
                    {issue.priorityLabel}
                  </PickerOptionTrailing>
                </>
              );
            }}
            onPick={handleSelect}
            onEscape={onClose}
            searchLabel={copy.searchLabel}
            placeholder={copy.searchPlaceholder}
            listLabel={copy.ticketsLabel}
            listMaxHeight="lg"
            searchTestId={`${testId}-input`}
            optionTestId={(issue) => `${testId}-result-${issue.id}`}
          />
        ) : null}
        {canSearch && !searching && error !== null && results.length > 0 ? (
          <PickerState role="status" data-testid={`${testId}-unanswered`}>
            {error}
          </PickerState>
        ) : null}
        {showConnect ? (
          <EmptyState
            testId={`${testId}-connect`}
            icon={
              chosenProvider ? (
                <IssueTrackerIcon providerId={chosenProvider.id} size="xl" />
              ) : undefined
            }
            title={copy.connect}
            subtitle={copy.connectReason}
            action={
              onConnect ? (
                <Button
                  variant="primary"
                  onClick={onConnect}
                  data-testid={`${testId}-connect-button`}
                >
                  {copy.connect}
                </Button>
              ) : undefined
            }
          />
        ) : null}
      </div>
      {showConnect ? null : <KeyHintFooter hints={pickerKeyHints('attach')} />}
    </DialogModal>
  );
}
