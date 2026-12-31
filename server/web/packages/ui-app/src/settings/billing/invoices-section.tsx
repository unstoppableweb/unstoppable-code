'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  BusyLabel,
  Button,
  ErrorBanner,
  InvoicesTable,
  type InvoicesTableInvoice,
} from '@canopy/ui-shared/components';
import type {
  InvoiceListItem,
  InvoicePage,
} from '@canopy/protocol/settings/billing';
import { classifyError } from '@canopy/protocol/app-errors';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { SettingsLink, useSettingsHost, type SettingsLogger } from '../host';
import { logSettingsError } from '../errors';

export const INVOICES_LOAD_ERROR = "Couldn't load invoices. Try again.";

export const INVOICES_LOAD_MORE_ERROR =
  "Couldn't load more invoices. Try again.";

export const INVOICES_PAGE_LIMIT = 3;

export interface InvoicesSectionProps {
  loadPage: (cursor: string | null) => Promise<InvoicePage>;
  hrefFor: (invoice: InvoicesTableInvoice) => string;
  testId?: string;
}

export function InvoicesSection({
  loadPage,
  hrefFor,
  testId = 'billing-invoices',
}: InvoicesSectionProps): JSX.Element | null {
  const [invoices, setInvoices] = useState<InvoiceListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [firstPageFailed, setFirstPageFailed] = useState(false);
  const [retryingFirstPage, setRetryingFirstPage] = useState(false);
  const [firstPageReload, setFirstPageReload] = useState(0);
  const host = useSettingsHost();
  const log = useMemo(
    (): SettingsLogger => host.logger('billing:invoices'),
    [host],
  );

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const page = await loadPage(null);
        if (cancelled) return;
        setInvoices(page.invoices);
        setNextCursor(page.nextCursor);
        setFirstPageFailed(false);
      } catch (error) {
        if (cancelled) return;
        log.warn('Failed to load first invoices page', { error });
        recordSurfacedError({
          chokePoint: 'banner',
          identifier: 'invoices-section-load',
          surface: 'banner',
          error:
            error instanceof SettingsOperationError && error.code === 'offline'
              ? classifyError(error, 'external.offline')
              : error,
        });
        setInvoices([]);
        setNextCursor(null);
        setFirstPageFailed(true);
      } finally {
        if (!cancelled) {
          setLoaded(true);
          setRetryingFirstPage(false);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [loadPage, log, firstPageReload]);

  const handleRetryFirstPage = useCallback((): void => {
    setRetryingFirstPage(true);
    setFirstPageReload((count) => count + 1);
  }, []);

  const handleLoadMore = useCallback(async (): Promise<void> => {
    if (loadingMore || nextCursor === null) {
      return;
    }
    setLoadingMore(true);
    setError(null);
    try {
      const page = await loadPage(nextCursor);
      setInvoices((prev) => [...prev, ...page.invoices]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      logSettingsError(log, 'load more invoices', err);
      setError(INVOICES_LOAD_MORE_ERROR);
    } finally {
      setLoadingMore(false);
    }
  }, [loadPage, loadingMore, nextCursor, log]);

  if (loaded && firstPageFailed) {
    return (
      <div data-testid={testId}>
        <p className="text-s font-medium fg-primary">Invoices</p>
        <div className="pt-2">
          <ErrorBanner
            errorSource="invoices-section-load"
            className=""
            error={INVOICES_LOAD_ERROR}
            onRetry={handleRetryFirstPage}
            retrying={retryingFirstPage}
            errorRecordingDisabled
            testId={`${testId}-load-error`}
          />
        </div>
      </div>
    );
  }

  if (!loaded || invoices.length === 0) {
    return null;
  }

  return (
    <div data-testid={testId}>
      <p className="text-s font-medium fg-primary">Invoices</p>
      <div className="pt-2">
        <InvoicesTable
          invoices={invoices}
          hrefFor={hrefFor}
          renderLink={(props) => <SettingsLink {...props} />}
        />
      </div>
      <div className="pt-2 empty:hidden">
        <ErrorBanner
          errorSource="invoices-section"
          className=""
          error={error}
        />
      </div>
      {nextCursor !== null && (
        <div className="pt-3 empty:hidden">
          <Button
            size="compact"
            onClick={() => void handleLoadMore()}
            disabled={loadingMore}
            aria-busy={loadingMore}
            data-testid={`${testId}-load-more`}
          >
            <BusyLabel busy={loadingMore}>Load more</BusyLabel>
          </Button>
        </div>
      )}
    </div>
  );
}
