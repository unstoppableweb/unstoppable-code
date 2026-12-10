'use client';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';

import { useEffect, useRef, useState, type JSX } from 'react';
import {
  AddGatewayModelForm,
  GatewayModelList,
} from '../ai-gateway/gateway-model-list';
import {
  DelayedLoadingPlaceholder,
  Divider,
  ErrorBanner,
  Stack,
} from '@canopy/ui-shared/components';
import {
  MODEL_GATEWAY_MAX_MODELS,
  type ModelGatewayModel,
} from '@canopy/protocol';
import type {
  OrganizationConfigDetail,
  OrganizationDetail,
} from '@canopy/protocol/settings/organization';
import { canEditOrgEnforcedSettings } from '@canopy/protocol/settings/organization-permissions';
import {
  SettingsConfirmDialog,
  useSettingsClient,
  useSettingsPrivacy,
} from '../host';
import { useSettingsErrorCopy, useSettingsLoadFailure } from '../errors';
import { getOrganizationConfig, updateModelGatewayConfig } from './team-api';
import type { SettingsFailure } from '../errors';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import {
  MODEL_GATEWAY_SUBTITLE,
  MODEL_GATEWAY_TITLE,
  ModelGatewaySkeleton,
} from './team-model-gateway-skeleton';
import { SettingsCardHeader } from './settings-card-header';
import {
  EMPTY_MODEL_GATEWAY,
  ModelGatewayPanels,
  type ModelGatewayState,
} from './team-model-gateway-panels';

interface TeamModelGatewaySectionProps {
  detail: OrganizationDetail;
}

/**
 * Owner/admin home for Bring Your Own Gateway: the org points its members'
 * agent traffic at a AI gateway it runs, and declares which models that
 * gateway serves.
 *
 * Three things make this card different from the model-policy card beside it:
 *
 * 1. It is a DATA PATH, not an availability list. Turning it on means prompts,
 *    file contents, and tool output leave for an endpoint the org operates, so
 *    the URL is the primary field and it is stated plainly to members on the
 *    invite screen too.
 * 2. There is no catalog to page through — the admin AUTHORS the rows. A model
 *    this org's gateway does not serve is a broken row for every member, so
 *    each one carries the exact slug the gateway expects.
 * 3. Labels must be unique inside the org catalog. In additive mode the org's
 *    rows sit beside Canopy's own in the same picker, and the collapsed picker
 *    trigger renders only the bare label — two rows reading "Claude Opus" would
 *    be indistinguishable once selected. The server enforces this; the helper
 *    text below says so, because the admin is the one with the context to name
 *    them well.
 */
export function TeamModelGatewaySection({
  detail,
}: TeamModelGatewaySectionProps): JSX.Element | null {
  if (!canEditOrgEnforcedSettings(detail.viewerRole)) {
    return null;
  }
  return <ModelGatewayCard detail={detail} />;
}

const MODEL_GATEWAY_ERROR_SCOPE = 'settings.organization.model-gateway';

function readGateway(config: OrganizationConfigDetail): ModelGatewayState {
  return {
    enabled: config.enforceMemberModelGateway,
    baseUrl: config.modelGatewayBaseUrl ?? '',
    models: [...config.modelGatewayModels],
    enforced: config.modelGatewayEnforced,
    promptCachePassthrough: config.modelGatewayPromptCachePassthrough,
  };
}

function ModelGatewayCard({
  detail,
}: TeamModelGatewaySectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MODEL_GATEWAY_ERROR_SCOPE);
  const loadErrorCopy = useSettingsLoadFailure(MODEL_GATEWAY_ERROR_SCOPE);
  const { maskClassName } = useSettingsPrivacy();
  const orgId = detail.id;

  const [gateway, setGateway] = useState<ModelGatewayState | null>(null);
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  // Bumped by Retry to run every load again.
  const [loadAttempt, setLoadAttempt] = useState(0);

  /**
   * The gateway configuration the SERVER last confirmed. Every PATCH sends the
   * whole gateway state, so building the next body from render-time state would
   * let a second edit started mid-flight send the first one's pre-edit value
   * back and silently revert it.
   */
  const latestRef = useRef<ModelGatewayState>(EMPTY_MODEL_GATEWAY);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const config = await getOrganizationConfig(client, orgId);
        if (cancelled) return;
        const next = readGateway(config);
        latestRef.current = next;
        setGateway(next);
        setBaseUrlDraft(next.baseUrl);
        // The latest read wins: a failure kept from an earlier one (a desktop
        // Settings page reads again each time it is shown) ends with it.
        setLoadError(null);
      } catch (err) {
        if (!cancelled) setLoadError(loadErrorCopy(err));
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [client, orgId, loadErrorCopy, loadAttempt]);

  /**
   * Retry runs every load again. Clearing the errors puts the card back on
   * its placeholder until the reads settle.
   */
  const retryLoad = (): void => {
    setLoadError(null);
    setLoadAttempt((attempt) => attempt + 1);
  };

  const save = async (next: ModelGatewayState): Promise<boolean> => {
    try {
      setSaving(true);
      setError(null);
      const config = await updateModelGatewayConfig(client, orgId, {
        enforceMemberModelGateway: next.enabled,
        modelGatewayBaseUrl: next.baseUrl.length > 0 ? next.baseUrl : null,
        modelGatewayModels: next.models,
        modelGatewayEnforced: next.enforced,
        modelGatewayPromptCachePassthrough: next.promptCachePassthrough,
      });
      const confirmed = readGateway(config);
      latestRef.current = confirmed;
      setGateway(confirmed);
      setBaseUrlDraft(confirmed.baseUrl);
      return true;
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'update your AI gateway',
        }),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };

  // The catalog is capped, so the form hides rather than fail the save.
  const canAddModel =
    gateway !== null && gateway.models.length < MODEL_GATEWAY_MAX_MODELS;

  const trimmedDraft = baseUrlDraft.trim().replace(/\/+$/, '');
  const baseUrlChanged = gateway !== null && trimmedDraft !== gateway.baseUrl;

  const addModel = (model: ModelGatewayModel): void => {
    void (async (): Promise<void> => {
      const ok = await save({
        ...latestRef.current,
        models: [...latestRef.current.models, model],
      });
      if (ok) setAddOpen(false);
    })();
  };

  const removeModel = (id: string): void => {
    void save({
      ...latestRef.current,
      models: latestRef.current.models.filter((model) => model.id !== id),
    });
  };

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-model-gateway-section"
    >
      <SettingsCardHeader
        title={MODEL_GATEWAY_TITLE}
        subtitle={MODEL_GATEWAY_SUBTITLE}
        trailing={
          gateway?.enabled === true ? (
            <Badge
              tone="success"
              className="shrink-0"
              data-testid="model-gateway-status-pill"
            >
              {gateway.enforced ? 'Only route' : 'Active'}
            </Badge>
          ) : null
        }
      />
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className="flex flex-col gap-4">
          {error?.copy || loadError?.copy ? (
            <Stack gap="item">
              <ErrorBanner
                errorSource="team-model-gateway-request"
                error={error?.copy}
                details={error?.details}
              />
              <ErrorBanner
                errorSource="model-gateway-card-load"
                error={loadError?.copy}
                details={loadError?.details}
                onRetry={retryLoad}
              />
            </Stack>
          ) : null}
          {gateway === null ? (
            <div data-testid="model-gateway-pending">
              <DelayedLoadingPlaceholder>
                <ModelGatewaySkeleton />
              </DelayedLoadingPlaceholder>
            </div>
          ) : (
            <ModelGatewayPanels
              gateway={gateway}
              baseUrlDraft={baseUrlDraft}
              baseUrlChanged={baseUrlChanged}
              saving={saving}
              canAddModel={canAddModel}
              addOpen={addOpen}
              privacyMask={maskClassName}
              onEnabledChange={(next) => {
                if (!next) {
                  setError(null);
                  setConfirmDisable(true);
                  return;
                }
                void save({ ...latestRef.current, enabled: true });
              }}
              onEnforcedChange={(next) =>
                void save({ ...latestRef.current, enforced: next })
              }
              onPromptCacheChange={(next) =>
                void save({
                  ...latestRef.current,
                  promptCachePassthrough: next,
                })
              }
              onBaseUrlDraftChange={setBaseUrlDraft}
              onBaseUrlSave={() =>
                void save({ ...latestRef.current, baseUrl: trimmedDraft })
              }
              onAddOpen={() => setAddOpen(true)}
              models={
                <>
                  {gateway.models.length > 0 ? (
                    <GatewayModelList
                      models={gateway.models}
                      busy={saving}
                      canRemove
                      onRemove={removeModel}
                    />
                  ) : null}

                  {addOpen && canAddModel ? (
                    <AddGatewayModelForm
                      busy={saving}
                      existing={gateway.models}
                      organizationId={orgId}
                      onAdd={addModel}
                      onCancel={() => setAddOpen(false)}
                    />
                  ) : null}

                  {gateway.models.length >= MODEL_GATEWAY_MAX_MODELS ? (
                    <div>
                      <Divider />
                      <p
                        className="px-4 py-3 text-xs fg-secondary"
                        data-testid="model-gateway-model-limit"
                      >
                        You&apos;ve added the maximum of{' '}
                        {MODEL_GATEWAY_MAX_MODELS} models. Remove one to add
                        another.
                      </p>
                    </div>
                  ) : null}
                </>
              }
            />
          )}
        </div>

        {confirmDisable ? (
          <SettingsConfirmDialog
            dataTestId="model-gateway-disable-dialog"
            errorMessage={error?.copy}
            // The banner above records this failure.
            errorRecordingDisabled
            errorDetails={error?.details}
            title="Turn off your AI gateway?"
            confirmLabel="Turn it off"
            busyLabel="Saving…"
            busy={saving}
            onCancel={() => setConfirmDisable(false)}
            onConfirm={() => {
              void (async (): Promise<void> => {
                const ok = await save({
                  ...latestRef.current,
                  enabled: false,
                });
                if (ok) setConfirmDisable(false);
              })();
            }}
            message={
              <div className="flex flex-col gap-2">
                <p>
                  Your members stop routing through your gateway and go back to
                  their usual models. Their chats keep working.
                </p>
                <p>
                  Your endpoint and model list are kept, so you can turn it back
                  on later.
                </p>
              </div>
            }
          />
        ) : null}
      </div>
    </section>
  );
}
