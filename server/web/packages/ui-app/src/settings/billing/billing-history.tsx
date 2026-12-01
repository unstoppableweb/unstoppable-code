'use client';

// ---------------------------------------------------------------------------
// The personal Billing page's two lists, newest first.
//
// - Invoices (`account.billing.invoices`) are the record of what was paid:
//   each row opens its invoice. They are their own section.
// - Credit history (`account.billing.creditsLedger`) is what was added to and
//   spent from the AI Credits balance, in credits. The History button beside
//   the balance opens it in a small dialog, as a list of rows (what it was,
//   the day under it, the credits at the end), not a table (Daniil,
//   2026-11-26); it is read when the dialog opens.
// - Payments are not listed on their own: every payment is on its invoice.
// - Each list pages on its own with "Load more", and a list that fails to
//   load shows one notice with Try again.
// ---------------------------------------------------------------------------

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
  BillingStatusPill,
  BusyLabel,
  Button,
  DelayedLoadingPlaceholder,
  DialogModal,
  EmptyState,
  ErrorBanner,
  SettingsButtonRow,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
  Skeleton,
} from '@canopy/ui-shared/components';
import { CoinsIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  CURRENT_INVOICE_LABEL,
  formatCredits,
  formatDate,
  formatUsdExact,
  formatUtcDateRange,
  humanizeInvoiceStatus,
  invoiceStatusTone,
} from '@canopy/ui-shared/lib';
import {
  useSettingsClient,
  useSettingsHost,
  useSettingsNavigation,
} from '../host';
import { logSettingsError } from '../errors';
import { getCreditsLedger } from '../organization/team-api';
import { INVOICES_PAGE_LIMIT } from './invoices-section';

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

/** Plain rows the credit history's loading skeleton measures. */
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
  /** The next page's cursor; `null` once the source has no more. */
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
  /** Bumped when the wallet changed (a purchase, "Check again"): reload. */
  readonly reloadSignal: number;
}

interface HistoryList {
  readonly state: SourceState;
  /**
   * The first page is being read: Load more waits for it, since the cursor
   * on screen belongs to the rows that read replaces.
   */
  readonly firstPagePending: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreFailed: boolean;
  readonly retry: () => void;
  readonly loadMore: () => void;
}

/** One source's rows, paged, reloaded when `reloadSignal` changes. */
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
  // The generation whose first page answered last: the one the rows and
  // cursor on screen belong to.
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

  /** Reads the first page, replacing the rows. */
  const loadFirstPage = useCallback(
    (options: { silent: boolean }): void => {
      generationRef.current += 1;
      const generation = generationRef.current;
      // A load-more still on its way is dropped when it answers, so it never
      // clears its own busy state: paging starts over with the rows.
      setLoadingMore(false);
      setLoadMoreFailed(false);
      setFirstPagePending(true);
      // Rows already on screen stay while they are read again.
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
          // A reload keeps the rows it already has.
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
    // Not while the first page is being read again: the cursor here is the
    // old rows', and the refresh replaces whatever this page would add. The
    // generation is compared as drawn, so a press that lands before the
    // refresh is drawn (either end of it) waits too.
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

/** A list's notices, its rows in one box, and Load more. */
function HistoryListBody({
  list,
  copy,
  empty,
}: {
  readonly list: HistoryList;
  readonly copy: HistoryCopy;
  /** Shown in place of the rows once the list loaded with none. */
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
          {/* Only invoices list as rows; the credit history is a table in
              its dialog. */}
          {items.map((item) =>
            item.kind === 'invoice' ? (
              <InvoiceRow key={item.key} invoice={item.invoice} />
            ) : null,
          )}
        </SettingsRowsGroup>
      ) : state.status === 'ready' ? (
        empty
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
    </>
  );
}

/** The Invoices section of the personal Billing page. */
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

/**
 * The History button beside the AI Credits balance: opens what was added to
 * and spent from the balance in a dialog. The history is read when the
 * dialog opens, so the page itself does not load it.
 */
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

/**
 * Exactly the customer-safe fields a credit history row shows (CAN-2300):
 * `description` is the server's safe display string, rendered as it comes.
 */
/** A change the server gave no description for. */
const NO_DESCRIPTION_LABEL = 'Adjustment';

type CreditHistoryEntry = Pick<
  AiCreditsLedgerEntry,
  'id' | 'createdAt' | 'credits' | 'description'
>;

/**
 * The credit history as rows: what the change was, the day under it, and the
 * credits on the title's line, in the title's own style. Added credits lead
 * with `+`. A long description keeps to two lines (the whole of it is the
 * row's hover text), and a change with none is an "Adjustment". No box: the
 * dialog is already the card.
 */
function CreditHistoryRows({
  entries,
}: {
  readonly entries: readonly CreditHistoryEntry[];
}): JSX.Element {
  return (
    // Flush: the dialog's own inset is the space around the list.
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

/** The credit history, newest first, as a list in a small dialog. */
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
      // Nothing to confirm in a read-only list: the dialog closes from its
      // X, Escape or the backdrop, with no Done button (Daniil, 2026-11-26).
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

/** An invoice: a document, so the whole row opens it. */
function InvoiceRow({
  invoice,
}: {
  readonly invoice: InvoiceListItem;
}): JSX.Element {
  const navigation = useSettingsNavigation();
  // One badge a row (Daniil, 2026-11-26): the open period reads Current,
  // unless it is unpaid, which matters more and reads Payment due; a closed
  // period reads its status.
  const due = invoice.isCurrent && invoice.status === 'DUE';
  return (
    <SettingsButtonRow
      trailing="open"
      // The total reads on the number's line, in the title's style.
      trailingAlign="title"
      // The section is titled Invoices, so a row is its number alone, on one
      // line; a long number gives way to the badge and total and shows whole
      // in the tooltip.
      tooltip={invoice.number}
      label={<span className="block truncate">{invoice.number}</span>}
      description={formatUtcDateRange(invoice.periodStart, invoice.periodEnd)}
      meta={
        <span className="flex items-center gap-3">
          {invoice.isCurrent && !due ? (
            <BillingStatusPill label={CURRENT_INVOICE_LABEL} tone="accent" />
          ) : (
            <BillingStatusPill
              label={humanizeInvoiceStatus(invoice.status)}
              tone={invoiceStatusTone(invoice.status)}
            />
          )}
          {/* The whole amount: totals are compared, never shortened. */}
          <SettingsRowsValue numeric emphasis="title">
            {formatUsdExact(invoice.totalUsd)}
          </SettingsRowsValue>
        </span>
      }
      onClick={() =>
        navigation.navigate({
          scope: 'account',
          page: 'billing',
          invoiceId: invoice.id,
        })
      }
      data-testid={`billing-invoice-${invoice.id}`}
    />
  );
}
