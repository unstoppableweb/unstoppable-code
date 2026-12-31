'use client';

import { Stack } from '@canopy/ui-shared/primitives/Stack';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  SettingsRowsRow,
  ToggleSwitch,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import type {
  OrganizationConfigDetail,
  OrganizationDetail,
} from '@canopy/protocol/settings/organization';
import { canEditOrgEnforcedSettings } from '@canopy/protocol/settings/organization-permissions';
import { SettingsConfirmDialog, useSettingsClient } from '../host';
import { useSettingsErrorCopy, useSettingsLoadFailure } from '../errors';
import {
  fetchOrgModelCatalog,
  getOrganizationConfig,
  updateBlockedModelIds,
  updateEnforceMemberModelPolicy,
  type OrgModelCatalogEntry,
} from './team-api';
import type { SettingsFailure } from '../errors';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import {
  MODEL_POLICY_ENFORCE_DESCRIPTION,
  MODEL_POLICY_ENFORCE_LABEL,
  MODEL_POLICY_SUBTITLE,
  MODEL_POLICY_TITLE,
  ModelPolicySkeleton,
} from './team-model-policy-skeleton';
import { SettingsCardHeader } from './settings-card-header';

const MODEL_POLICY_ERROR_SCOPE = 'settings.organization.model-policy';

const PAGE_SIZE = 15;

interface TeamModelPolicySectionProps {
  detail: OrganizationDetail;
}

export function TeamModelPolicySection({
  detail,
}: TeamModelPolicySectionProps): JSX.Element | null {
  if (!canEditOrgEnforcedSettings(detail.viewerRole)) {
    return null;
  }

  return <ModelPolicyCard detail={detail} />;
}

function ModelPolicyCard({ detail }: TeamModelPolicySectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MODEL_POLICY_ERROR_SCOPE);
  const loadErrorCopy = useSettingsLoadFailure(MODEL_POLICY_ERROR_SCOPE);
  const orgId = detail.id;

  const [enforcing, setEnforcing] = useState<boolean | null>(null);
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState<ReadonlySet<string>>(new Set());
  const [catalog, setCatalog] = useState<readonly OrgModelCatalogEntry[]>([]);
  const [catalogReady, setCatalogReady] = useState(false);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [savingMaster, setSavingMaster] = useState(false);
  const [savingModelId, setSavingModelId] = useState<string | null>(null);
  const [savingReviewAll, setSavingReviewAll] = useState(false);
  const [confirmReviewAll, setConfirmReviewAll] = useState(false);
  const [page, setPage] = useState(0);
  const [loadAttempt, setLoadAttempt] = useState(0);

  const latestBlockedRef = useRef<ReadonlySet<string>>(new Set());
  const latestReviewedRef = useRef<ReadonlySet<string>>(new Set());

  const saving = savingMaster || savingModelId !== null || savingReviewAll;

  const configFailure = useRef<SettingsFailure | null>(null);
  const catalogFailure = useRef<SettingsFailure | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const config = await getOrganizationConfig(client, orgId);
        if (cancelled) {
          return;
        }
        const ended = configFailure.current;
        configFailure.current = null;
        if (ended) setLoadError((shown) => (shown === ended ? null : shown));
        setEnforcing(config.enforceMemberModelPolicy);
        const nextBlocked = new Set(config.blockedModelIds);
        latestBlockedRef.current = nextBlocked;
        setBlocked(nextBlocked);
        const nextReviewed = new Set(config.reviewedModelIds);
        latestReviewedRef.current = nextReviewed;
        setReviewed(nextReviewed);
      } catch (err) {
        if (cancelled) return;
        const failure = loadErrorCopy(err);
        configFailure.current = failure;
        setLoadError(failure);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [client, orgId, loadErrorCopy, loadAttempt]);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const models = await fetchOrgModelCatalog(client);
        if (!cancelled) {
          setCatalog(models);
          setCatalogReady(true);
          const ended = catalogFailure.current;
          catalogFailure.current = null;
          if (ended) setLoadError((shown) => (shown === ended ? null : shown));
        }
      } catch (err) {
        if (cancelled) return;
        const failure = errorCopy.loadFailure(err);
        catalogFailure.current = failure;
        setLoadError(failure);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [client, errorCopy, loadAttempt]);

  const retryLoad = (): void => {
    setLoadError(null);
    setLoadAttempt((attempt) => attempt + 1);
  };

  const pendingReviewIds = useMemo(
    () =>
      enforcing === true
        ? catalog.filter((m) => !reviewed.has(m.id)).map((m) => m.id)
        : [],
    [catalog, reviewed, enforcing],
  );
  const pendingReviewSet = useMemo(
    () => new Set(pendingReviewIds),
    [pendingReviewIds],
  );

  const pageCount = Math.max(1, Math.ceil(catalog.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const visible = catalog.slice(
    currentPage * PAGE_SIZE,
    currentPage * PAGE_SIZE + PAGE_SIZE,
  );

  const reportError = (err: unknown): void => {
    setError(
      errorCopy.actionFailure(err, {
        action: 'update the model policy',
      }),
    );
  };

  const adoptConfig = (config: OrganizationConfigDetail): void => {
    setEnforcing(config.enforceMemberModelPolicy);
    const nextBlocked = new Set(config.blockedModelIds);
    latestBlockedRef.current = nextBlocked;
    setBlocked(nextBlocked);
    const nextReviewed = new Set(config.reviewedModelIds);
    latestReviewedRef.current = nextReviewed;
    setReviewed(nextReviewed);
  };

  const saveMaster = async (next: boolean): Promise<void> => {
    const reviewedIds =
      next && latestReviewedRef.current.size === 0
        ? catalog.map((model) => model.id)
        : [...latestReviewedRef.current];
    try {
      setSavingMaster(true);
      setError(null);
      adoptConfig(
        await updateEnforceMemberModelPolicy(client, orgId, next, reviewedIds),
      );
    } catch (err) {
      reportError(err);
    } finally {
      setSavingMaster(false);
    }
  };

  const saveModel = async (modelId: string, allow: boolean): Promise<void> => {
    const nextBlocked = new Set(latestBlockedRef.current);
    if (allow) {
      nextBlocked.delete(modelId);
    } else {
      nextBlocked.add(modelId);
    }
    const nextReviewed = new Set(latestReviewedRef.current);
    nextReviewed.add(modelId);
    try {
      setSavingModelId(modelId);
      setError(null);
      adoptConfig(
        await updateBlockedModelIds(
          client,
          orgId,
          [...nextBlocked],
          [...nextReviewed],
        ),
      );
    } catch (err) {
      reportError(err);
    } finally {
      setSavingModelId(null);
    }
  };

  const markAllReviewed = async (): Promise<void> => {
    const nextReviewed = new Set(latestReviewedRef.current);
    for (const model of catalog) {
      nextReviewed.add(model.id);
    }
    try {
      setSavingReviewAll(true);
      setError(null);
      adoptConfig(
        await updateBlockedModelIds(
          client,
          orgId,
          [...latestBlockedRef.current],
          [...nextReviewed],
        ),
      );
      setConfirmReviewAll(false);
    } catch (err) {
      reportError(err);
    } finally {
      setSavingReviewAll(false);
    }
  };

  const showList = enforcing === true;

  const handleMasterChange = (next: boolean): void => {
    void saveMaster(next);
  };

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-model-policy-section"
    >
      <SettingsCardHeader
        title={MODEL_POLICY_TITLE}
        subtitle={MODEL_POLICY_SUBTITLE}
        trailing={
          showList && pendingReviewIds.length > 0 ? (
            <Badge
              tone="warning"
              className="shrink-0"
              data-testid="model-policy-pending-review-count"
            >
              {pendingReviewIds.length} new
            </Badge>
          ) : null
        }
      />
      <div className={`${SETTINGS_CARD_GROUP_CLASS} flex flex-col gap-4`}>
        <Stack gap="item" className="empty:hidden">
          <ErrorBanner
            errorSource="team-model-policy-request"
            className=""
            error={error?.copy}
            details={error?.details}
          />
          <ErrorBanner
            errorSource="model-policy-card-load"
            className=""
            error={loadError?.copy}
            details={loadError?.details}
            onRetry={retryLoad}
          />
        </Stack>
        <div>
          {enforcing === null || !catalogReady ? (
            <div data-testid="model-policy-pending">
              <DelayedLoadingPlaceholder>
                <ModelPolicySkeleton />
              </DelayedLoadingPlaceholder>
            </div>
          ) : (
            <Stack gap="item">
              <div>
                <SettingsRowsRow
                  label={MODEL_POLICY_ENFORCE_LABEL}
                  description={MODEL_POLICY_ENFORCE_DESCRIPTION}
                  control={
                    <ToggleSwitch
                      label={MODEL_POLICY_ENFORCE_LABEL}
                      checked={enforcing}
                      disabled={saving}
                      dataTestId="enforce-member-model-policy-checkbox"
                      onChange={handleMasterChange}
                    />
                  }
                />
              </div>
            </Stack>
          )}

          {showList ? (
            <>
              {pendingReviewIds.length > 0 ? (
                <div className="pt-4 flex flex-wrap items-center justify-between gap-2">
                  <p
                    className="text-xs fg-warning"
                    data-testid="model-policy-pending-review-note"
                  >
                    {pendingReviewIds.length === 1
                      ? '1 model is new since your last save and is blocked until you review it. Switch it on to allow it.'
                      : `${pendingReviewIds.length} models are new since your last save and are blocked until you review them. Switch each one on to allow it.`}
                  </p>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={saving}
                    data-testid="model-policy-mark-all-reviewed"
                    onClick={() => {
                      setError(null);
                      setConfirmReviewAll(true);
                    }}
                  >
                    Mark all as reviewed
                  </Button>
                </div>
              ) : null}

              <ul className="flex flex-col" data-testid="model-policy-list">
                {visible.map((model) => (
                  <ModelPolicyRow
                    key={model.id}
                    model={model}
                    allowed={
                      !blocked.has(model.id) && !pendingReviewSet.has(model.id)
                    }
                    pendingReview={pendingReviewSet.has(model.id)}
                    busy={saving}
                    onChange={(allow) => void saveModel(model.id, allow)}
                  />
                ))}
                {visible.length === 0 ? (
                  <li className="px-4">
                    <EmptyStateRow
                      testId="model-policy-empty"
                      title="No models are available to configure yet."
                    />
                  </li>
                ) : null}
              </ul>

              {pageCount > 1 ? (
                <div
                  className="pt-3 flex items-center justify-between gap-3"
                  data-testid="model-policy-pager"
                >
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={currentPage === 0}
                    data-testid="model-policy-pager-prev"
                    onClick={() => setPage(Math.max(0, currentPage - 1))}
                  >
                    Previous
                  </Button>
                  <span className="text-xs fg-secondary">
                    Page {currentPage + 1} of {pageCount}
                  </span>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={currentPage >= pageCount - 1}
                    data-testid="model-policy-pager-next"
                    onClick={() =>
                      setPage(Math.min(pageCount - 1, currentPage + 1))
                    }
                  >
                    Next
                  </Button>
                </div>
              ) : null}

              {confirmReviewAll && pendingReviewIds.length > 0 ? (
                <SettingsConfirmDialog
                  dataTestId="model-policy-review-all-dialog"
                  errorMessage={error?.copy}
                  errorRecordingDisabled
                  errorDetails={error?.details}
                  title={
                    pendingReviewIds.length === 1
                      ? 'Mark 1 model as reviewed?'
                      : `Mark ${pendingReviewIds.length} models as reviewed?`
                  }
                  confirmLabel="Mark as reviewed"
                  busyLabel="Saving…"
                  busy={savingReviewAll}
                  onCancel={() => setConfirmReviewAll(false)}
                  onConfirm={() => void markAllReviewed()}
                  message={
                    <div className="flex flex-col gap-2">
                      <p>
                        This clears the review backlog for every model in the
                        catalog, including any on pages you have not opened yet.
                        Each one becomes available to your members right away
                        unless you block it.
                      </p>
                      <p>
                        You can still block any model afterwards, and new models
                        that ship later stay blocked until you review them too.
                      </p>
                    </div>
                  }
                />
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}

interface ModelPolicyRowProps {
  model: OrgModelCatalogEntry;
  allowed: boolean;
  pendingReview: boolean;
  busy: boolean;
  onChange: (allow: boolean) => void;
}

function ModelPolicyRow({
  model,
  allowed,
  pendingReview,
  busy,
  onChange,
}: ModelPolicyRowProps): JSX.Element {
  const toggle = (
    <ToggleSwitch
      checked={allowed}
      label={`Allow ${model.label}${
        pendingReview ? ' (new; blocked until reviewed)' : ''
      }`}
      disabled={busy}
      dataTestId={`model-policy-toggle-${model.id}`}
      onChange={onChange}
    />
  );

  return (
    <li
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={`model-policy-row-${model.id}`}
    >
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-s font-medium fg-primary">
          <span className="truncate">{model.label}</span>
          {pendingReview ? (
            <Badge
              tone="warning"
              className="shrink-0"
              data-testid={`model-policy-new-badge-${model.id}`}
            >
              New
            </Badge>
          ) : null}
        </p>
        {model.description ? (
          <p className="text-xs fg-secondary">{model.description}</p>
        ) : null}
        <p className="truncate text-xs fg-secondary/80">{model.id}</p>
      </div>
      {toggle}
    </li>
  );
}
