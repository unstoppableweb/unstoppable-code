'use client';

import {
  createContext,
  useContext,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  Button,
  ErrorBanner,
  Heading,
  InlineTextInput,
  ModelProviderIcon,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  type ModelGatewayModel,
} from '@canopy/protocol/canopy-server';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import {
  isCustomPresetUrl,
  resolveAiGatewayPreset,
} from '@canopy/protocol/model-gateway/presets';
import {
  SettingsConfirmDialog,
  useSettingsAiGatewayConnectionKey,
  useSettingsPrivacy,
} from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import { joinClassNames } from '../organization/settings/join-class-names';
import { GatewayModelList } from './gateway-model-list';
import { AiGatewaySetup } from './AiGatewaySetup';
import { AiGatewayRefreshDialog } from './AiGatewayRefreshDialog';
import { EditGatewayModelDialog } from './EditGatewayModelDialog';
import {
  CloudChatsKeySection,
  type CloudChatsKeyState,
  useCloudChatsKeyState,
} from './CloudChatsKeySection';
import { AiGatewaySurfaceStatus } from './AiGatewaySurfaceStatus';
import {
  aiGatewayLabel,
  CLEARED_GATEWAY_PATCH,
  type AiGatewayEditorAdapter,
  type AiGatewayEditorConfig,
  type AiGatewayEditorPatch,
} from './ai-gateway-adapter';
import {
  AI_GATEWAY_ERROR_SCOPE,
  AI_GATEWAY_KNOWN_ERRORS,
} from './ai-gateway-copy';

export interface AiGatewayEditorProps {
  readonly adapter: AiGatewayEditorAdapter;
  readonly initial: AiGatewayEditorConfig | null;
}

const AiGatewayEditorFramedContext = createContext(true);

export function AiGatewayEditorFrame({
  framed,
  children,
}: {
  readonly framed: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AiGatewayEditorFramedContext.Provider value={framed}>
      {children}
    </AiGatewayEditorFramedContext.Provider>
  );
}

export function isAiGatewayConfigured(
  config: AiGatewayEditorConfig | null,
): config is AiGatewayEditorConfig & { baseUrl: string } {
  return config !== null && config.baseUrl !== null && config.models.length > 0;
}

export function AiGatewayEditor({
  adapter,
  initial,
}: AiGatewayEditorProps): JSX.Element {
  const [config, setConfig] = useState<AiGatewayEditorConfig | null>(initial);
  const setupRef = useRef<HTMLElement | null>(null);
  const framed = useContext(AiGatewayEditorFramedContext);
  if (!isAiGatewayConfigured(config) && !framed) {
    return (
      <section
        ref={setupRef}
        tabIndex={-1}
        className="outline-none"
        data-testid="ai-gateway-empty"
      >
        <AiGatewaySetup
          adapter={adapter}
          current={config}
          enableOnSave={adapter.scope === 'personal'}
          onSaved={setConfig}
          layout="dialog"
        />
      </section>
    );
  }
  if (!isAiGatewayConfigured(config)) {
    return (
      <section
        ref={setupRef}
        tabIndex={-1}
        className={SETTINGS_CARD_CLASS}
        data-testid="ai-gateway-empty"
      >
        <div className={joinClassNames(SETTINGS_CARD_GROUP_CLASS, 'px-4')}>
          <AiGatewaySetup
            adapter={adapter}
            current={config}
            enableOnSave={adapter.scope === 'personal'}
            onSaved={setConfig}
          />
        </div>
      </section>
    );
  }
  return (
    <ConfiguredAiGateway
      adapter={adapter}
      config={config}
      onConfigChange={setConfig}
      setupRef={setupRef}
    />
  );
}

interface ConfiguredAiGatewayProps {
  readonly adapter: AiGatewayEditorAdapter;
  readonly config: AiGatewayEditorConfig & { baseUrl: string };
  readonly onConfigChange: (config: AiGatewayEditorConfig) => void;
  readonly setupRef: RefObject<HTMLElement | null>;
  readonly variant?: 'single' | 'list';
  readonly listCloudKey?: CloudChatsKeyState | null;
  readonly onKeySaved?: () => void;
  readonly onRequestRemove?: () => void;
}

export function ConfiguredAiGateway({
  adapter,
  config,
  onConfigChange,
  setupRef,
  variant = 'single',
  listCloudKey,
  onKeySaved,
  onRequestRemove,
}: ConfiguredAiGatewayProps): JSX.Element {
  const errorCopy = useSettingsErrorCopy(AI_GATEWAY_ERROR_SCOPE);
  const { maskClassName } = useSettingsPrivacy();
  const KeyRow = useSettingsAiGatewayConnectionKey();
  const personal = adapter.scope === 'personal';
  const host = gatewayHostname(config.baseUrl);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [keyRevision, setKeyRevision] = useState(0);
  const [refreshOpen, setRefreshOpen] = useState(false);
  const [editing, setEditing] = useState<ModelGatewayModel | null>(null);
  const [singleCloudKey, setCloudKey] = useCloudChatsKeyState(
    variant === 'list' ? undefined : adapter.organizationId,
    config.enabled,
    config.gatewayId,
    config.baseUrl,
    keyRevision,
  );
  const cloudKey = variant === 'list' ? (listCloudKey ?? null) : singleCloudKey;
  const cloudKeys = cloudKey === null ? null : cloudKey !== 'off';
  const [removeOpen, setRemoveOpen] = useState(false);

  const latestRef = useRef(config);
  latestRef.current = config;
  const savingRef = useRef(false);
  const nameInFlightRef = useRef<string | null>(null);

  const apply = async (
    patch: AiGatewayEditorPatch,
    action = 'update your AI gateway',
  ): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const saved = await adapter.save(patch, latestRef.current.revision);
      latestRef.current = { ...saved, baseUrl: saved.baseUrl ?? '' };
      onConfigChange(saved);
      return true;
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action,
          known: AI_GATEWAY_KNOWN_ERRORS,
        }),
      );
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const submitName = async (value: string): Promise<void> => {
    const next = value.trim();
    const previous = latestRef.current.displayName ?? '';
    if (next === previous || nameInFlightRef.current === next) return;
    nameInFlightRef.current = next;
    await apply({ displayName: next || null });
    nameInFlightRef.current = null;
  };

  const label = aiGatewayLabel(config, adapter.fallbackName);
  const preset = resolveAiGatewayPreset(config.baseUrl, config.gatewayKind);
  const lastModel = config.enabled && config.models.length === 1;

  const identityRows = (
    <div className={SETTINGS_CARD_GROUP_CLASS}>
      <div className={SETTINGS_CARD_ROW_CLASS}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className={joinClassNames('max-w-80', maskClassName)}>
            <InlineTextInput
              aria-label="Name"
              value={config.displayName ?? ''}
              maxLength={MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH}
              placeholder={adapter.fallbackName ?? host}
              disabled={saving}
              data-testid="ai-gateway-name-input"
              onCommit={(value) => void submitName(value)}
            />
          </div>
          {preset && !isCustomPresetUrl(preset, config.baseUrl) ? null : (
            <p
              className={joinClassNames(
                'truncate font-mono text-xs fg-secondary',
                maskClassName,
              )}
              data-testid="ai-gateway-url"
            >
              {config.baseUrl}
            </p>
          )}
        </div>
      </div>
      {KeyRow ? (
        <div
          className={SETTINGS_CARD_ROW_CLASS}
          data-testid="ai-gateway-key-row"
        >
          <span className="text-s font-medium fg-primary">
            {personal ? 'API key' : 'Your API key'}
          </span>
          <KeyRow
            organizationId={adapter.organizationId}
            baseUrl={config.baseUrl}
            gatewayKind={config.gatewayKind}
            {...(config.gatewayId ? { gatewayId: config.gatewayId } : {})}
            revision={keyRevision}
            label={personal ? 'API key' : 'Your API key'}
          />
        </div>
      ) : cloudKeys !== false ? null : (
        <div className={SETTINGS_CARD_ROW_CLASS}>
          <p
            className="text-s fg-secondary"
            data-testid="ai-gateway-desktop-key"
          >
            Add your key in the desktop app.
          </p>
        </div>
      )}
      {personal || variant === 'list' ? null : (
        <div className={SETTINGS_CARD_ROW_CLASS}>
          <span className="text-s font-medium fg-primary">
            Offer to members
          </span>
          <ToggleSwitch
            label="Offer to members"
            checked={config.enabled}
            disabled={saving}
            dataTestId="ai-gateway-offer-toggle"
            onChange={(next) => void apply({ enabled: next })}
          />
        </div>
      )}
    </div>
  );
  const modelDialogs = (
    <>
      {refreshOpen ? (
        <AiGatewayRefreshDialog
          adapter={adapter}
          config={config}
          onClose={() => setRefreshOpen(false)}
          onAdd={async (models) => {
            const ok = await apply({
              models: [...latestRef.current.models, ...models],
            });
            if (ok) setRefreshOpen(false);
            return ok;
          }}
          onKeySaved={() => {
            setKeyRevision((revision) => revision + 1);
            onKeySaved?.();
          }}
        />
      ) : null}
      {editing ? (
        <EditGatewayModelDialog
          model={editing}
          busy={saving}
          error={error}
          onClose={() => setEditing(null)}
          onSave={async (edited) => {
            const ok = await apply({
              models: latestRef.current.models.map((model) =>
                model.id === edited.id ? edited : model,
              ),
            });
            if (ok) setEditing(null);
          }}
        />
      ) : null}
    </>
  );
  const modelList = (
    <GatewayModelList
      models={config.models}
      busy={saving}
      canRemove={!lastModel}
      onEdit={setEditing}
      onRemove={(id) =>
        void apply({
          models: latestRef.current.models.filter((model) => model.id !== id),
        })
      }
    />
  );

  if (variant === 'list')
    return (
      <div className="flex flex-col gap-4" data-testid="ai-gateway-list-body">
        <ErrorBanner
          errorSource="ai-gateway-list-body"
          error={error?.copy}
          details={error?.details}
        />
        {identityRows}
        <div className="flex flex-col gap-2" data-testid="ai-gateway-models">
          <div className="flex items-center justify-between gap-3">
            <span className="text-s font-medium fg-primary">
              {`Models (${config.models.length})`}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={saving}
              data-testid="ai-gateway-refresh-models"
              onClick={() => setRefreshOpen(true)}
            >
              Refresh models
            </Button>
          </div>
          <div className={SETTINGS_CARD_GROUP_CLASS}>{modelList}</div>
        </div>
        <div className="flex">
          <Button
            type="button"
            variant="destructive"
            size="compact"
            disabled={saving}
            data-testid="ai-gateway-remove"
            onClick={() => onRequestRemove?.()}
          >
            Remove gateway
          </Button>
        </div>
        {modelDialogs}
      </div>
    );

  return (
    <div className="flex flex-col gap-10" data-testid="ai-gateway-configured">
      <section className={SETTINGS_CARD_CLASS}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            {preset ? (
              <ModelProviderIcon
                provider={preset.id}
                size="md"
                aria-hidden="true"
                className="shrink-0 fg-primary"
                data-testid="ai-gateway-configured-mark"
              />
            ) : null}
            <Heading level={2} variant="section">
              <span className={maskClassName}>{label}</span>
            </Heading>
          </div>
          {personal ? (
            <ToggleSwitch
              label="AI gateway"
              checked={config.enabled}
              disabled={saving}
              dataTestId="ai-gateway-enabled-toggle"
              onChange={(next) => void apply({ enabled: next })}
            />
          ) : null}
        </div>
        <ErrorBanner
          errorSource="configured-ai-gateway-remove-open"
          error={removeOpen ? undefined : error?.copy}
          details={error?.details}
        />
        {identityRows}
      </section>

      <AiGatewaySurfaceStatus
        organizationId={adapter.organizationId}
        baseUrl={config.baseUrl}
        enabled={config.enabled}
        cloudEnabled={
          config.useInCloudChats !== false || config.onlyThisGateway
        }
        revision={keyRevision}
        cloudKey={cloudKey}
        useOn={
          personal
            ? {
                locked: config.onlyThisGateway,
                disabled: saving || !config.enabled,
                onUseInCloudChatsChange: (next) =>
                  void apply({ useInCloudChats: next }),
              }
            : undefined
        }
      />

      {config.enabled ? (
        <CloudChatsKeySection
          personal={personal}
          organizationId={adapter.organizationId}
          gatewayName={label}
          {...(config.gatewayId ? { gatewayId: config.gatewayId } : {})}
          baseUrl={config.baseUrl}
          revision={keyRevision}
          onInvalidate={() => setKeyRevision((revision) => revision + 1)}
          onStatusChange={setCloudKey}
        />
      ) : null}

      <section className={SETTINGS_CARD_CLASS} data-testid="ai-gateway-models">
        <div className="flex items-center justify-between gap-3">
          <Heading level={2} variant="section">
            {`Models (${config.models.length})`}
          </Heading>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={saving}
            data-testid="ai-gateway-refresh-models"
            onClick={() => setRefreshOpen(true)}
          >
            Refresh models
          </Button>
        </div>
        <p className="text-s fg-secondary" data-testid="ai-gateway-models-use">
          {cloudKeys === true &&
          config.enabled &&
          config.useInCloudChats !== false
            ? 'Used by the desktop app, and by cloud chats once a key is saved.'
            : 'Used by the desktop app.'}
        </p>
        <div className={SETTINGS_CARD_GROUP_CLASS}>{modelList}</div>
      </section>

      {personal ? (
        <section className={SETTINGS_CARD_CLASS}>
          <div className={SETTINGS_CARD_GROUP_CLASS}>
            <div className={SETTINGS_CARD_ROW_CLASS}>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-s font-medium fg-primary">
                  Use only my AI gateway
                </span>
                {KeyRow ? null : (
                  <p
                    className="text-xs text-pretty fg-secondary"
                    data-testid="ai-gateway-only-desktop-note"
                  >
                    Also applies to the desktop app, which needs its own key.
                  </p>
                )}
              </div>
              <ToggleSwitch
                label="Use only my AI gateway"
                checked={config.onlyThisGateway}
                disabled={saving || !config.enabled}
                dataTestId="ai-gateway-only-toggle"
                onChange={(next) => void apply({ onlyThisGateway: next })}
              />
            </div>
          </div>
        </section>
      ) : null}

      <section className={SETTINGS_CARD_CLASS}>
        <div className={SETTINGS_CARD_GROUP_CLASS}>
          <div className={SETTINGS_CARD_ROW_CLASS}>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-s font-medium fg-primary">
                Remove AI gateway
              </span>
              <p className="text-xs text-pretty fg-secondary">
                {personal
                  ? 'Deletes its URL, models and saved API keys.'
                  : 'Deletes its URL, models and saved API keys. Members lose access to it.'}
              </p>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="compact"
              disabled={saving}
              data-testid="ai-gateway-remove"
              onClick={() => {
                setError(null);
                setRemoveOpen(true);
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      </section>

      {removeOpen ? (
        <SettingsConfirmDialog
          destructive
          title="Remove this AI gateway?"
          message={
            personal
              ? 'Its URL, models and saved API keys are deleted. Chats using its models will need another model.'
              : 'Its URL, models and saved API keys are deleted. Chats using its models will need another model. Members lose access to it.'
          }
          confirmLabel="Remove AI gateway"
          busyLabel="Removing…"
          busy={saving}
          dataTestId="ai-gateway-remove-confirm"
          errorMessage={error?.copy}
          errorSource="ai-gateway-remove"
          errorDetails={error?.details}
          restoreFocusRef={setupRef}
          onCancel={() => {
            setError(null);
            setRemoveOpen(false);
          }}
          onConfirm={() =>
            void apply(CLEARED_GATEWAY_PATCH, 'remove your AI gateway')
          }
        />
      ) : null}

      {modelDialogs}
    </div>
  );
}
