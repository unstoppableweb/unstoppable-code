'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  Button,
  ErrorBanner,
  FormField,
  ModelProviderIcon,
  ProviderStatusDot,
  StatusLabel,
  TextInput,
  TextLink,
} from '@canopy/ui-shared/components';
import { ArrowUpRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  type ModelGatewayModel,
} from '@canopy/protocol/canopy-server';
import {
  gatewayHostname,
  suggestNewGatewayModels,
  type AiGatewayConnectionResult,
  type DiscoveredGatewayModel,
} from '@canopy/protocol/model-gateway/discovery';
import {
  AI_GATEWAY_PRESETS,
  isCustomPresetUrl,
  matchAiGatewayPreset,
  resolveAiGatewayPreset,
  type AiGatewayKind,
  type AiGatewayPreset,
  type AiGatewayPresetId,
} from '@canopy/protocol/model-gateway/presets';
import {
  useSettingsAiGatewayConnectionKey,
  useSettingsClient,
  useSettingsPrivacy,
} from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import { joinClassNames } from '../organization/settings/join-class-names';
import { AddGatewayModelForm } from './gateway-model-list';
import { GatewayModelBrowser } from './GatewayModelBrowser';
import {
  AiGatewayPresetMark,
  AiGatewayPresetPicker,
} from './AiGatewayPresetPicker';
import {
  initialGatewaySelection,
  openWeightGatewayIds,
} from './gateway-model-search';
import {
  ABSENT_GATEWAY_REVISION,
  keepKeyForCloudChats,
  type AiGatewayEditorAdapter,
  type AiGatewayEditorConfig,
} from './ai-gateway-adapter';
import {
  AI_GATEWAY_ERROR_SCOPE,
  AI_GATEWAY_KNOWN_ERRORS,
  connectionFailureCopy,
  maskedKeySuffix,
  presetShortName,
} from './ai-gateway-copy';

export interface AiGatewaySetupProps {
  readonly adapter: AiGatewayEditorAdapter;
  readonly current: AiGatewayEditorConfig | null;
  readonly onSaved: (config: AiGatewayEditorConfig) => void;
  readonly enableOnSave: boolean;
  readonly layout?: 'page' | 'dialog';
  readonly initialPresetId?: AiGatewayPresetId;
  readonly onPendingSaveChange?: (
    save: (() => Promise<boolean>) | null,
  ) => void;
  readonly otherGatewayNames?: readonly string[];
  readonly addedPresetIds?: ReadonlySet<AiGatewayPresetId>;
  readonly sendsPresetKind?: boolean;
}

export function uniqueGatewayName(
  name: string,
  taken: readonly string[],
): string {
  const used = new Set(taken.map((value) => value.trim().toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${name} ${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

export const AI_GATEWAY_SETUP_CAP_HINT = 'Turn one off to add another.';

type SetupStep =
  | { readonly kind: 'choose' }
  | {
      readonly kind: 'connect';
      readonly preset: AiGatewayPreset | null;
    }
  | {
      readonly kind: 'connected';
      readonly baseUrl: string;
      readonly keySuffix: string | null;
      readonly suggestions: readonly ModelGatewayModel[];
      readonly openWeightIds: ReadonlySet<string>;
      readonly preset: AiGatewayPreset | null;
    };

function presetKindField(
  preset: AiGatewayPreset | null,
  baseUrl: string,
  sendsPresetKind = false,
): { kind?: AiGatewayKind } {
  return preset?.kind &&
    (isCustomPresetUrl(preset, baseUrl) ||
      (sendsPresetKind && preset.baseUrl === null))
    ? { kind: preset.kind }
    : {};
}

function storedPreset(
  current: AiGatewayEditorConfig | null,
): AiGatewayPreset | null {
  return resolveAiGatewayPreset(current?.baseUrl, current?.gatewayKind);
}

function seededBaseUrl(
  preset: AiGatewayPreset | null,
  current: AiGatewayEditorConfig | null,
): string {
  const stored = current?.baseUrl ?? null;
  const storedMatch = storedPreset(current);
  if (preset?.baseUrl)
    return stored && storedMatch?.id === preset.id ? stored : preset.baseUrl;
  return stored && storedMatch === null ? stored : '';
}

function initialPreset(
  current: AiGatewayEditorConfig | null,
  initialPresetId: AiGatewayPresetId | undefined,
): AiGatewayPreset | null {
  if (current?.baseUrl) return storedPreset(current);
  return (
    AI_GATEWAY_PRESETS.find((preset) => preset.id === initialPresetId) ?? null
  );
}

function initialStep(
  current: AiGatewayEditorConfig | null,
  initialPresetId: AiGatewayPresetId | undefined,
): SetupStep {
  if (!current?.baseUrl && initialPresetId === undefined)
    return { kind: 'choose' };
  return { kind: 'connect', preset: initialPreset(current, initialPresetId) };
}

function ignoreHeldEnter(event: KeyboardEvent<HTMLFormElement>): void {
  if (
    event.key === 'Enter' &&
    event.repeat &&
    event.target instanceof HTMLInputElement
  )
    event.preventDefault();
}

export function AiGatewaySetup({
  adapter,
  current,
  onSaved,
  enableOnSave,
  layout = 'page',
  initialPresetId,
  onPendingSaveChange,
  otherGatewayNames = [],
  addedPresetIds,
  sendsPresetKind = false,
}: AiGatewaySetupProps): JSX.Element {
  const errorCopy = useSettingsErrorCopy(AI_GATEWAY_ERROR_SCOPE);
  const { maskClassName } = useSettingsPrivacy();
  const client = useSettingsClient();
  const KeyRow = useSettingsAiGatewayConnectionKey();
  const keepsKeys = KeyRow !== undefined;
  const statusId = useId();
  const nameFormId = useId();

  const [step, setStep] = useState<SetupStep>(() =>
    initialStep(current, initialPresetId),
  );
  const [baseUrl, setBaseUrl] = useState(() =>
    seededBaseUrl(initialPreset(current, initialPresetId), current),
  );
  const [apiKey, setApiKey] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [name, setName] = useState(current?.displayName ?? '');
  const [takenName, setTakenName] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [manualModels, setManualModels] = useState<ModelGatewayModel[]>([]);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualGatewayId, setManualGatewayId] = useState('');

  const attemptRef = useRef(0);
  const connectingRef = useRef(false);
  const savingRef = useRef(false);
  const nameTouchedRef = useRef(false);
  const cloudKeyRef = useRef('');
  useEffect(
    () => (): void => {
      attemptRef.current += 1;
      connectingRef.current = false;
      setConnecting(false);
    },
    [],
  );

  const editInput = (): void => {
    attemptRef.current += 1;
    connectingRef.current = false;
    setConnecting(false);
    setNotice(null);
    setError(null);
  };

  const openConnect = (preset: AiGatewayPreset | null): void => {
    editInput();
    setBaseUrl(seededBaseUrl(preset, current));
    setStep({ kind: 'connect', preset });
  };

  const backToChoose = (): void => {
    editInput();
    setApiKey('');
    setStep({ kind: 'choose' });
  };

  const connect = async (preset: AiGatewayPreset | null): Promise<void> => {
    if (connectingRef.current) return;
    connectingRef.current = true;
    const attempt = ++attemptRef.current;
    const typedKey = apiKey.trim();
    setConnecting(true);
    setNotice(null);
    setError(null);
    let result: AiGatewayConnectionResult;
    try {
      result = await adapter.connect({
        baseUrl: baseUrl.trim(),
        ...presetKindField(preset, baseUrl.trim(), sendsPresetKind),
        ...(typedKey ? { apiKey: typedKey } : {}),
      });
    } catch (err) {
      if (attempt !== attemptRef.current) return;
      setConnecting(false);
      setError(
        errorCopy.actionFailure(err, {
          action: 'connect to your AI gateway',
          known: AI_GATEWAY_KNOWN_ERRORS,
        }),
      );
      return;
    } finally {
      if (attempt === attemptRef.current) connectingRef.current = false;
    }
    if (attempt !== attemptRef.current) return;
    setConnecting(false);
    if (result.status !== 'connected') {
      setNotice(
        connectionFailureCopy(
          result.status,
          keepsKeys,
          presetShortName(preset),
          (preset ?? matchAiGatewayPreset(baseUrl.trim()))?.inferenceAdapter,
        ),
      );
      return;
    }
    setApiKey('');
    cloudKeyRef.current = keepsKeys ? '' : typedKey;
    const resolved = preset ?? matchAiGatewayPreset(result.baseUrl);
    const existing = current?.models ?? [];
    const suggestions = suggestModels(
      result.models,
      existing,
      adapter.organizationId,
      result.baseUrl,
      preset?.kind,
      adapter.reservedModelIds,
    );
    setSelected(
      new Set(
        initialGatewaySelection({
          stored: existing,
          candidates: suggestions,
          suggestedIds: resolved?.suggestedModelIds ?? [],
          reservedCount: 0,
          limit: MODEL_GATEWAY_MAX_MODELS,
        }),
      ),
    );
    const storedNameIsPrefill =
      !current?.displayName ||
      current.displayName === storedPreset(current)?.name;
    if (!nameTouchedRef.current && storedNameIsPrefill) {
      const prefill = resolved?.name ?? '';
      const unique = prefill
        ? uniqueGatewayName(prefill, otherGatewayNames)
        : prefill;
      setName(unique);
      setTakenName(unique === prefill ? null : prefill);
    }
    setManualModels([]);
    setManualGatewayId('');
    setManualOpen(existing.length + suggestions.length === 0);
    setStep({
      kind: 'connected',
      baseUrl: result.baseUrl,
      keySuffix: keepsKeys ? maskedKeySuffix(typedKey) : null,
      suggestions,
      openWeightIds: openWeightGatewayIds(result.models),
      preset: resolved,
    });
  };

  const storedModels = current?.models;
  const connectedSuggestions =
    step.kind === 'connected' ? step.suggestions : null;
  const models = useMemo(
    () => [
      ...(storedModels ?? []),
      ...(connectedSuggestions ?? []),
      ...manualModels,
    ],
    [storedModels, connectedSuggestions, manualModels],
  );

  const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const chosenCount =
    step.kind === 'connected'
      ? models.filter((model) => selected.has(model.id)).length
      : 0;
  const savable = chosenCount > 0 && chosenCount <= MODEL_GATEWAY_MAX_MODELS;
  const reportRef = useRef(onPendingSaveChange);
  reportRef.current = onPendingSaveChange;
  useEffect(() => {
    reportRef.current?.(
      savable ? (): Promise<boolean> => saveRef.current() : null,
    );
  }, [savable]);
  useEffect(
    () => (): void => {
      reportRef.current?.(null);
    },
    [],
  );

  if (step.kind === 'choose') {
    return (
      <div className="flex flex-col gap-3" data-testid="ai-gateway-setup">
        <AiGatewayPresetPicker
          layout={layout}
          onChoose={openConnect}
          onCustom={() => openConnect(null)}
          {...(addedPresetIds ? { addedPresetIds } : {})}
        />
      </div>
    );
  }

  if (step.kind === 'connect') {
    const { preset } = step;
    const hosted = preset !== null && preset.baseUrl !== null;
    const defaultUrl = preset?.kind ? preset.baseUrl : null;
    const connectFooter = (
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 text-xs fg-secondary" role="status">
          {notice ? (
            <StatusLabel tone="destructive" data-testid="ai-gateway-notice">
              {notice}
            </StatusLabel>
          ) : null}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid="ai-gateway-setup-back"
            onClick={backToChoose}
          >
            Back
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={baseUrl.trim().length === 0}
            loading={connecting}
            loadingLabel="Connecting…"
            loadingSpinnerOnly
            data-testid="ai-gateway-connect"
          >
            Connect
          </Button>
        </div>
      </div>
    );
    const submitConnect = (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      void connect(preset);
    };
    const urlField = (
      <FormField
        label="Gateway URL"
        description={defaultUrl ? preset?.urlHint : undefined}
        trailingAction={
          defaultUrl && isCustomPresetUrl(preset, baseUrl) ? (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={connecting}
              data-testid="ai-gateway-setup-url-default"
              onClick={() => {
                setBaseUrl(defaultUrl);
                editInput();
              }}
            >
              Use default
            </Button>
          ) : undefined
        }
      >
        {(control) => (
          <div className={maskClassName}>
            <TextInput
              {...control}
              density="settings"
              mono
              type="url"
              value={baseUrl}
              readOnly={connecting}
              placeholder={
                preset?.urlPlaceholder ?? 'https://gateway.example.com'
              }
              autoComplete="off"
              data-testid="ai-gateway-setup-url"
              onChange={(event) => {
                setBaseUrl(event.target.value);
                editInput();
              }}
            />
          </div>
        )}
      </FormField>
    );
    const keyField = (
      <FormField label="API key">
        {(control) => (
          <div className={maskClassName}>
            <TextInput
              {...control}
              density="settings"
              mono
              type="password"
              value={apiKey}
              readOnly={connecting}
              autoComplete="off"
              autoFocus={hosted}
              data-testid="ai-gateway-setup-key"
              onChange={(event) => {
                setApiKey(event.target.value);
                editInput();
              }}
            />
          </div>
        )}
      </FormField>
    );

    if (preset === null) {
      return (
        <form
          noValidate
          className="flex flex-col gap-3"
          data-testid="ai-gateway-setup"
          onKeyDown={ignoreHeldEnter}
          onSubmit={submitConnect}
        >
          <ErrorBanner
            errorSource="ai-gateway-setup"
            error={error?.copy}
            details={error?.details}
          />
          <div
            className={
              layout === 'dialog' ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2'
            }
          >
            {urlField}
            {keyField}
          </div>
          {connectFooter}
        </form>
      );
    }

    return (
      <form
        noValidate
        className="flex flex-col gap-3"
        data-testid="ai-gateway-setup"
        onKeyDown={ignoreHeldEnter}
        onSubmit={submitConnect}
      >
        <ErrorBanner
          errorSource="ai-gateway-setup"
          error={error?.copy}
          details={error?.details}
        />
        <div
          className="flex items-center gap-3"
          data-testid="ai-gateway-preset-header"
        >
          <AiGatewayPresetMark preset={preset} />
          <span className="min-w-0 flex-1 truncate text-s font-medium fg-primary">
            {preset.name}
          </span>
        </div>
        {hosted && !defaultUrl ? null : urlField}
        {keyField}
        <div className="flex text-xs">
          <TextLink
            href={preset.keyUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="ai-gateway-preset-key-link"
          >
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              {hosted
                ? `Get a key from ${presetShortName(preset) ?? preset.name}`
                : `${preset.name} virtual keys`}
              <ArrowUpRightIcon size="xs" aria-hidden="true" />
            </span>
          </TextLink>
        </div>
        {preset.keyHint ? (
          <p
            className="text-xs fg-secondary"
            data-testid="ai-gateway-preset-key-hint"
          >
            {preset.keyHint}
          </p>
        ) : null}
        {connectFooter}
      </form>
    );
  }

  const chosen = models.filter((model) => selected.has(model.id));
  const atCapacity = chosen.length >= MODEL_GATEWAY_MAX_MODELS;
  const overLimit = chosen.length > MODEL_GATEWAY_MAX_MODELS;
  const host = gatewayHostname(step.baseUrl);
  const { preset } = step;
  const customHost = isCustomPresetUrl(preset, step.baseUrl) ? host : null;

  const save = async (): Promise<boolean> => {
    if (savingRef.current || chosen.length === 0 || overLimit) return false;
    savingRef.current = true;
    const attempt = attemptRef.current;
    setSaving(true);
    setError(null);
    try {
      const saved = await adapter.save(
        {
          baseUrl: step.baseUrl,
          ...presetKindField(preset, step.baseUrl, sendsPresetKind),
          displayName: name.trim() || preset?.name || null,
          models: chosen,
          ...(enableOnSave ? { enabled: true } : {}),
        },
        current?.revision ?? ABSENT_GATEWAY_REVISION,
      );
      if (cloudKeyRef.current && saved.baseUrl && saved.isDefault !== false)
        await keepKeyForCloudChats(
          client,
          adapter.organizationId,
          cloudKeyRef.current,
          saved.baseUrl,
          saved.gatewayId,
        );
      if (attempt !== attemptRef.current) return false;
      onSaved(saved);
      return true;
    } catch (err) {
      if (attempt !== attemptRef.current) return false;
      setError(
        errorCopy.actionFailure(err, {
          action: 'save your AI gateway',
          known: AI_GATEWAY_KNOWN_ERRORS,
        }),
      );
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  saveRef.current = save;

  const openManual = (gatewayId: string): void => {
    setManualGatewayId(gatewayId);
    setManualOpen(true);
  };

  return (
    <div className="flex flex-col gap-4" data-testid="ai-gateway-setup">
      <ErrorBanner
        errorSource="ai-gateway-setup"
        error={error?.copy}
        details={error?.details}
      />
      <div className="flex items-center justify-between gap-3">
        <p
          id={statusId}
          role="status"
          className="flex min-w-0 items-center gap-2 text-s fg-primary"
          data-testid="ai-gateway-connected"
        >
          <ProviderStatusDot tone="connected" />
          <span className="font-medium">Connected</span>
          {preset ? (
            <ModelProviderIcon
              provider={preset.id}
              size="sm"
              aria-hidden="true"
              className="shrink-0"
            />
          ) : null}
          <span
            className={joinClassNames(
              'min-w-0 truncate fg-secondary',
              maskClassName,
            )}
          >
            {[preset?.name ?? host, customHost, step.keySuffix]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="compact"
          disabled={saving}
          data-testid="ai-gateway-connected-change"
          onClick={backToChoose}
        >
          Change
        </Button>
      </div>
      <form
        id={nameFormId}
        onKeyDown={ignoreHeldEnter}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <FormField
          label="Name"
          description={
            takenName !== null &&
            name === uniqueGatewayName(takenName, otherGatewayNames)
              ? `You already have a gateway named ${takenName}.`
              : undefined
          }
        >
          {(control) => (
            <div className={maskClassName}>
              <TextInput
                {...control}
                density="settings"
                type="text"
                value={name}
                maxLength={MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH}
                readOnly={saving}
                placeholder={host}
                data-testid="ai-gateway-setup-name"
                onChange={(event) => {
                  nameTouchedRef.current = true;
                  setName(event.target.value);
                }}
              />
            </div>
          )}
        </FormField>
      </form>
      <GatewayModelBrowser
        models={models}
        selected={selected}
        suggestedIds={preset?.suggestedModelIds}
        openWeightIds={step.openWeightIds}
        limit={MODEL_GATEWAY_MAX_MODELS}
        capHint={AI_GATEWAY_SETUP_CAP_HINT}
        disabled={saving}
        layout={layout}
        autoFocus
        onAddManually={openManual}
        onToggle={(id) =>
          setSelected((previous) => {
            const next = new Set(previous);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          })
        }
      />
      {models.length === 0 ? (
        <p className="text-xs fg-secondary" data-testid="ai-gateway-no-models">
          Your gateway didn&apos;t list any models. Add one manually.
        </p>
      ) : null}
      {manualOpen ? (
        <div className="flex flex-col">
          <AddGatewayModelForm
            key={manualGatewayId}
            busy={saving}
            existing={models}
            atCapacity={atCapacity}
            initialGatewayId={manualGatewayId}
            organizationId={adapter.organizationId}
            onAdd={(model) => {
              setManualModels((previous) => [...previous, model]);
              setSelected((previous) => new Set(previous).add(model.id));
              setManualGatewayId('');
              setManualOpen(false);
            }}
            onCancel={() => setManualOpen(false)}
          />
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        {manualOpen ? (
          <span />
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={saving || atCapacity}
            data-testid="ai-gateway-add-manual"
            onClick={() => openManual('')}
          >
            Add model manually
          </Button>
        )}
        <Button
          type="submit"
          form={nameFormId}
          variant="primary"
          size="compact"
          disabled={chosen.length === 0 || overLimit}
          loading={saving}
          loadingLabel="Saving…"
          loadingSpinnerOnly
          data-testid="ai-gateway-save"
        >
          Save
        </Button>
      </div>
    </div>
  );
}

export function suggestModels(
  discovered: readonly DiscoveredGatewayModel[],
  existing: readonly ModelGatewayModel[],
  ownerId: string,
  baseUrl?: string | null,
  kind?: AiGatewayKind | null,
  reservedIds?: readonly string[],
): ModelGatewayModel[] {
  return suggestNewGatewayModels(discovered, existing, ownerId, {
    ...(reservedIds ? { reservedIds } : {}),
    baseUrl,
    kind,
  });
}
