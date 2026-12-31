'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { AiCreditsLedgerEntry } from '@canopy/protocol';
import type { InvoiceListItem } from '@canopy/protocol/settings/billing';
import {
  BusyLabel,
  Button,
  DelayedLoadingPlaceholder,
  DialogModal,
  EmptyState,
  ErrorBanner,
  SettingsLoadMoreRow,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
  Skeleton,
} from '@canopy/ui-shared/components';
import { CoinsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { formatCredits, formatDate } from '@canopy/ui-shared/lib';
import {
  useSettingsClient,
  useSettingsHost,
  useSettingsNavigation,
} from '../host';
import { logSettingsError } from '../errors';
import { getCreditsLedger } from '../organization/team-api';
import { INVOICES_PAGE_LIMIT } from './invoices-section';
import { InvoiceRowView } from './invoice-row';
import { InvoiceRowsSkeleton } from './account-billing-skeleton';

type HistorySource = 'credits' | 'invoices';

interface HistoryCopy {
  readonly testId: string;
  readonly loadError: string;
  readonly loadMoreError: string;
}

const INVOICES_COPY: HistoryCopy = {
  testId: 'billing-invoices',
  loadError: "Couldn't load your invoices. Try again.",
  loadMoreError: "Couldn't load more invoices.",
};

const CREDIT_HISTORY_COPY: HistoryCopy = {
  testId: 'billing-credit-history',
  loadError: "Couldn't load your credit history. Try again.",
  loadMoreError: "Couldn't load more credit history.",
};

const SAMPLE_CREDIT_ROWS = [
  {
    id: 'sample-1',
    createdAt: '2026-01-14T00:00:00.000Z',
    credits: -42,
    description: 'Agent usage',
  },
  {
    id: 'sample-2',
    createdAt: '2026-01-10T00:00:00.000Z',
    credits: -120,
    description: 'Agent usage',
  },
  {
    id: 'sample-3',
    createdAt: '2026-01-01T00:00:00.000Z',
    credits: 2000,
    description: 'Monthly credits',
  },
];

type HistoryItem =
  | {
      readonly kind: 'credits';
      readonly key: string;
      readonly at: number;
      readonly entry: AiCreditsLedgerEntry;
    }
  | {
      readonly kind: 'invoice';
      readonly key: string;
      readonly at: number;
      readonly invoice: InvoiceListItem;
    };

interface SourcePage {
  readonly items: readonly HistoryItem[];
  readonly cursor: string | null;
}

interface SourceState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly items: readonly HistoryItem[];
  readonly cursor: string | null;
}

const LOADING_SOURCE: SourceState = {
  status: 'loading',
  items: [],
  cursor: null,
};

function timeOf(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export interface BillingHistoryProps {
  readonly reloadSignal: number;
}

interface HistoryList {
  readonly state: SourceState;
  readonly firstPagePending: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreFailed: boolean;
  readonly retry: () => void;
  readonly loadMore: () => void;
}

function useHistoryList(
  source: HistorySource,
  reloadSignal: number,
): HistoryList {
  const client = useSettingsClient();
  const host = useSettingsHost();
  const log = useMemo(() => host.logger('billing:history'), [host]);
  const [state, setState] = useState<SourceState>(LOADING_SOURCE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const generationRef = useRef(0);
  const [firstPagePending, setFirstPagePending] = useState(true);
  const [settledGeneration, setSettledGeneration] = useState(0);

  const readPage = useCallback(
    async (cursor: string | null): Promise<SourcePage> => {
      if (source === 'credits') {
        const page = await getCreditsLedger(client, undefined, { cursor });
        return {
          items: page.entries.map((entry) => ({
            kind: 'credits',
            key: `credits-${entry.id}`,
            at: timeOf(entry.createdAt),
            entry,
          })),
          cursor: page.nextCursor ?? null,
        };
      }
      const page = await client.read('account.billing.invoices', {
        limit: INVOICES_PAGE_LIMIT,
        cursor,
      });
      return {
        items: page.invoices.map((invoice) => ({
          kind: 'invoice',
          key: `invoice-${invoice.id}`,
          at: timeOf(invoice.issuedAt),
          invoice,
        })),
        cursor: page.nextCursor,
      };
    },
    [client, source],
  );

  const loadFirstPage = useCallback(
    (options: { silent: boolean }): void => {
      generationRef.current += 1;
      const generation = generationRef.current;
      setLoadingMore(false);
      setLoadMoreFailed(false);
      setFirstPagePending(true);
      if (!options.silent)
        setState((current) =>
          current.status === 'ready' ? current : LOADING_SOURCE,
        );
      const settled = (): void => {
        setSettledGeneration(generation);
        setFirstPagePending(false);
      };
      void readPage(null).then(
        (page) => {
          if (generationRef.current !== generation) return;
          settled();
          setState({ status: 'ready', ...page });
        },
        (error: unknown) => {
          if (generationRef.current !== generation) return;
          settled();
          logSettingsError(log, `load ${source} history`, error);
          setState((current) =>
            current.status === 'ready'
              ? current
              : { ...LOADING_SOURCE, status: 'error' },
          );
        },
      );
    },
    [log, readPage, source],
  );

  useEffect(() => {
    loadFirstPage({ silent: reloadSignal > 0 });
  }, [loadFirstPage, reloadSignal]);

  const loadMore = (): void => {
    if (settledGeneration !== generationRef.current) return;
    if (loadingMore || state.status !== 'ready' || state.cursor === null)
      return;
    const generation = generationRef.current;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    void readPage(state.cursor)
      .then(
        (page) => {
          if (generationRef.current !== generation) return;
          setState((current) => ({
            status: 'ready',
            items: [...current.items, ...page.items],
            cursor: page.cursor,
          }));
        },
        (error: unknown) => {
          if (generationRef.current !== generation) return;
          logSettingsError(log, `load more ${source} history`, error);
          setLoadMoreFailed(true);
        },
      )
      .finally(() => {
        if (generationRef.current === generation) setLoadingMore(false);
      });
  };

  return {
    state,
    firstPagePending,
    loadingMore,
    loadMoreFailed,
    retry: () => loadFirstPage({ silent: false }),
    loadMore,
  };
}

function HistoryListBody({
  list,
  copy,
  empty,
}: {
  readonly list: HistoryList;
  readonly copy: HistoryCopy;
  readonly empty: JSX.Element | null;
}): JSX.Element {
  const { state } = list;
  const items = [...state.items].sort((a, b) => b.at - a.at);
  return (
    <>
      {state.status === 'error' ? (
        <ErrorBanner
          errorSource={`${copy.testId}-load`}
          className=""
          error={copy.loadError}
          onRetry={list.retry}
          testId={`${copy.testId}-load-error`}
        />
      ) : null}
      {items.length > 0 ? (
        <SettingsRowsGroup dataTestId={`${copy.testId}-rows`}>
          {items.map((item) =>
            item.kind === 'invoice' ? (
              <InvoiceRow key={item.key} invoice={item.invoice} />
            ) : null,
          )}
          {state.status === 'ready' && state.cursor !== null ? (
            <SettingsLoadMoreRow
              onClick={list.loadMore}
              loading={list.loadingMore}
              disabled={list.firstPagePending}
              data-testid={`${copy.testId}-load-more`}
            />
          ) : null}
        </SettingsRowsGroup>
      ) : state.status === 'ready' ? (
        empty
      ) : state.status === 'loading' ? (
        <DelayedLoadingPlaceholder>
          <InvoiceRowsSkeleton />
        </DelayedLoadingPlaceholder>
      ) : null}
      {list.loadMoreFailed ? (
        <ErrorBanner
          errorSource={`${copy.testId}-load-more`}
          className=""
          error={copy.loadMoreError}
        />
      ) : null}
    </>
  );
}

export function BillingInvoicesSection({
  reloadSignal,
}: BillingHistoryProps): JSX.Element {
  const list = useHistoryList('invoices', reloadSignal);
  return (
    <SettingsRowsSection title="Invoices" dataTestId={INVOICES_COPY.testId}>
      <HistoryListBody
        list={list}
        copy={INVOICES_COPY}
        empty={
          <SettingsRowsGroup>
            <SettingsRowsRow
              label="No invoices yet"
              description="Your invoices show here after your first payment."
              dataTestId="billing-invoices-empty"
            />
          </SettingsRowsGroup>
        }
      />
    </SettingsRowsSection>
  );
}

export function BillingCreditHistory({
  reloadSignal,
}: BillingHistoryProps): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="compact"
        variant="ghost"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        data-testid="billing-credit-history-open"
      >
        History
      </Button>
      {open ? (
        <CreditHistoryDialog
          reloadSignal={reloadSignal}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

const NO_DESCRIPTION_LABEL = 'Adjustment';

type CreditHistoryEntry = Pick<
  AiCreditsLedgerEntry,
  'id' | 'createdAt' | 'credits' | 'description'
>;

function CreditHistoryRows({
  entries,
}: {
  readonly entries: readonly CreditHistoryEntry[];
}): JSX.Element {
  return (
    <SettingsRowsGroup surface="plain" flush>
      {entries.map((entry) => (
        <SettingsRowsRow
          key={entry.id}
          align="title"
          label={
            <span
              className="line-clamp-2 wrap-anywhere"
              title={entry.description}
            >
              {entry.description ?? NO_DESCRIPTION_LABEL}
            </span>
          }
          description={formatDate(entry.createdAt)}
          control={
            <SettingsRowsValue numeric emphasis="title">
              {entry.credits > 0
                ? `+${formatCredits(entry.credits)}`
                : formatCredits(entry.credits)}
            </SettingsRowsValue>
          }
          dataTestId={`credit-ledger-row-${entry.id}`}
        />
      ))}
    </SettingsRowsGroup>
  );
}

function CreditHistoryDialog({
  reloadSignal,
  onClose,
}: BillingHistoryProps & { readonly onClose: () => void }): JSX.Element {
  const list = useHistoryList('credits', reloadSignal);
  const { state } = list;
  const copy = CREDIT_HISTORY_COPY;
  const entries = useMemo(
    () =>
      [...state.items]
        .sort((a, b) => b.at - a.at)
        .flatMap((item) => (item.kind === 'credits' ? [item.entry] : [])),
    [state.items],
  );
  return (
    <DialogModal
      title="Credit history"
      maxWidth="sm"
      dataTestId="billing-credit-history-dialog"
      onClose={onClose}
    >
      <div className="flex flex-col gap-3">
        {state.status === 'error' ? (
          <ErrorBanner
            errorSource={`${copy.testId}-load`}
            className=""
            error={copy.loadError}
            onRetry={list.retry}
            testId={`${copy.testId}-load-error`}
          />
        ) : null}
        {state.status === 'loading' ? (
          <DelayedLoadingPlaceholder>
            <Skeleton loading label="Loading your credit history">
              <CreditHistoryRows entries={SAMPLE_CREDIT_ROWS} />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        ) : null}
        {entries.length > 0 ? (
          <div data-testid={`${copy.testId}-rows`}>
            <CreditHistoryRows entries={entries} />
          </div>
        ) : state.status === 'ready' ? (
          <EmptyState
            art={CoinsIcon}
            title="No credit history yet"
            subtitle="Credits you get and use show here."
            testId={`${copy.testId}-empty`}
          />
        ) : null}
        {list.loadMoreFailed ? (
          <ErrorBanner
            errorSource={`${copy.testId}-load-more`}
            className=""
            error={copy.loadMoreError}
          />
        ) : null}
        {state.status === 'ready' && state.cursor !== null ? (
          <div>
            <Button
              size="compact"
              onClick={list.loadMore}
              disabled={list.loadingMore || list.firstPagePending}
              aria-busy={list.loadingMore}
              data-testid={`${copy.testId}-load-more`}
            >
              <BusyLabel busy={list.loadingMore}>Load more</BusyLabel>
            </Button>
          </div>
        ) : null}
      </div>
    </DialogModal>
  );
}

function InvoiceRow({
  invoice,
}: {
  readonly invoice: InvoiceListItem;
}): JSX.Element {
  const navigation = useSettingsNavigation();
  return (
    <InvoiceRowView
      invoice={invoice}
      onOpen={() =>
        navigation.navigate({
          scope: 'account',
          page: 'billing',
          invoiceId: invoice.id,
        })
      }
      testId={`billing-invoice-${invoice.id}`}
    />
  );
}
