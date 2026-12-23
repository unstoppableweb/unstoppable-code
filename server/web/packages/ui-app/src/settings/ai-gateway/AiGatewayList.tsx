'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  Badge,
  Button,
  DelayedLoadingPlaceholder,
  DetailMoreMenu,
  DialogModal,
  ErrorBanner,
  Heading,
  ModelProviderIcon,
  Notice,
  StatusLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  ChevronDown,
  ChevronRight,
  InfoIcon,
  PencilIcon,
  Network,
  StarIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  MODEL_GATEWAY_MAX_GATEWAYS,
  normalizeModelGatewayBaseUrl,
} from '@canopy/protocol/canopy-server';
import type {
  AiGatewayEntry,
  AiGatewayList,
} from '@canopy/protocol/model-gateway';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import {
  resolveAiGatewayPreset,
  type AiGatewayPresetId,
} from '@canopy/protocol/model-gateway/presets';
import {
  SettingsLink,
  useSettingsAiGatewayConnectionKey,
  useSettingsAiGatewayDeviceKey,
  useSettingsAiGatewayDeviceUse,
  useSettingsPrivacy,
} from '../host';
import {
  useSettingsErrorCopy,
  useSettingsLoadFailure,
  type SettingsFailure,
} from '../errors';
import { joinClassNames } from '../organization/settings/join-class-names';
import { organizationSettingsSubtabHref } from '../navigation/organization-nav-items';
import { ConfiguredAiGateway } from './AiGatewayEditor';
import { AiGatewaySetup } from './AiGatewaySetup';
import {
  CloudChatsKeySection,
  type CloudChatsKeyState,
  useCloudChatsKeyState,
} from './CloudChatsKeySection';
import {
  listEntryEditorConfig,
  type AiGatewayEditorAdapter,
  type AiGatewayEditorConfig,
  type AiGatewayOwnerPatch,
} from './ai-gateway-adapter';
import {
  AI_GATEWAY_ERROR_SCOPE,
  AI_GATEWAY_KNOWN_ERRORS,
} from './ai-gateway-copy';
import { OrganizationAiGatewayLoading } from './ai-gateway-skeleton';

/** A gateway's name as the list shows it: its own, else its host. */
export function listGatewayName(gateway: AiGatewayEntry): string {
  return gateway.displayName ?? gatewayHostname(gateway.baseUrl);
}

/**
 * The note shown above the list when the default changed on its own: the
 * old default was switched off or removed (CAN-10010 decision 13), so the
 * next gateway that's on took its place. It stays until the page is left.
 */
export function defaultChangeNote(
  before: AiGatewayList,
  after: AiGatewayList,
  personal: boolean,
): string | null {
  const previous = before.gateways[0];
  const next = after.gateways[0];
  if (!previous || !next || previous.gatewayId === next.gatewayId) return null;
  const still = after.gateways.find(
    (gateway) => gateway.gatewayId === previous.gatewayId,
  );
  // Make default moved it on purpose: nothing to explain.
  if (still?.enabled) return null;
  const owner = personal ? 'your' : 'the';
  const reason = still ? 'is off' : 'was removed';
  return `${listGatewayName(next)} is now ${owner} default gateway, because ${listGatewayName(previous)} ${reason}.`;
}

/**
 * An owner's AI gateways (CAN-10012): the owner-level switches, then every
 * gateway, the default first. Each gateway expands into the same body the
 * single-gateway editor shows. Personal and organization pages render this
 * with their own adapter; nothing here asks which host it is in.
 */
export function AiGatewayListEditor({
  adapter,
  single,
  testId,
}: {
  readonly adapter: AiGatewayEditorAdapter;
  /**
   * The single-gateway editor, a compatibility path for servers from before
   * the CAN-10010 rollout: a current server answers `canAddGateway` false
   * only at the gateway limit, so this shows only when an older server
   * refuses a second gateway and the owner has at most one.
   */
  readonly single: ReactNode;
  /** A test id for the list's own wrapper, for a host page that names one. */
  readonly testId?: string;
}): JSX.Element {
  const loadFailure = useSettingsLoadFailure(AI_GATEWAY_ERROR_SCOPE);
  const [list, setList] = useState<AiGatewayList | undefined>(undefined);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void adapter.list.read().then(
      (loaded) => {
        if (cancelled) return;
        setList(loaded);
        setLoadError(null);
      },
      (error: unknown) => {
        if (!cancelled) setLoadError(loadFailure(error));
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [adapter, loadFailure, attempt]);
  if (loadError)
    return (
      <ErrorBanner
        errorSource="ai-gateway-list-load"
        error={loadError.copy}
        details={loadError.details}
        onRetry={() => {
          setLoadError(null);
          setAttempt((value) => value + 1);
        }}
      />
    );
  if (list === undefined)
    return (
      <DelayedLoadingPlaceholder>
        <OrganizationAiGatewayLoading />
      </DelayedLoadingPlaceholder>
    );
  if (!list.canAddGateway && list.gateways.length <= 1) return <>{single}</>;
  return testId ? (
    <div data-testid={testId}>
      <LoadedAiGatewayList adapter={adapter} initial={list} />
    </div>
  ) : (
    <LoadedAiGatewayList adapter={adapter} initial={list} />
  );
}

function LoadedAiGatewayList({
  adapter,
  initial,
}: {
  readonly adapter: AiGatewayEditorAdapter;
  readonly initial: AiGatewayList;
}): JSX.Element {
  const errorCopy = useSettingsErrorCopy(AI_GATEWAY_ERROR_SCOPE);
  const KeyRow = useSettingsAiGatewayConnectionKey();
  const keepsKeys = KeyRow !== undefined;
  const personal = adapter.scope === 'personal';
  const [list, setList] = useState(initial);
  const listRef = useRef(initial);
  listRef.current = list;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        initial.gateways.length === 1
          ? [initial.gateways[0]?.gatewayId ?? '']
          : [],
      ),
  );
  const [note, setNote] = useState<string | null>(null);
  // Bumped after the Add flow keeps a new gateway's key, so rows read again.
  const [keyRevision, setKeyRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<AiGatewayEntry | null>(null);
  const [removeError, setRemoveError] = useState<SettingsFailure | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);

  /** Take the server's list, and say so when the default changed on its own. */
  const accept = useCallback(
    (next: AiGatewayList): void => {
      const changed = defaultChangeNote(listRef.current, next, personal);
      if (changed) setNote(changed);
      listRef.current = next;
      setList(next);
    },
    [personal],
  );

  const refreshDefault = useCallback((): void => {
    const current = listRef.current;
    void adapter.list.read().then(
      (next) => {
        if (current === listRef.current && !busyRef.current) accept(next);
      },
      (err: unknown) => {
        if (current === listRef.current) setError(errorCopy.loadFailure(err));
      },
    );
  }, [adapter, accept, errorCopy]);

  /** One list write at a time, from the server's last answer. */
  const run = async (
    write: () => Promise<AiGatewayList>,
    action: string,
    onError: (failure: SettingsFailure) => void = setError,
  ): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      accept(await write());
      return true;
    } catch (err) {
      onError(
        errorCopy.actionFailure(err, {
          action,
          known: AI_GATEWAY_KNOWN_ERRORS,
        }),
      );
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const saveOwner = (patch: AiGatewayOwnerPatch, action: string): void =>
    void run(() => adapter.list.saveOwner(patch), action);

  /** The adapter one gateway's body edits through. */
  const gatewayAdapter = (gateway: AiGatewayEntry): AiGatewayEditorAdapter => ({
    ...adapter,
    reservedModelIds: list.gateways.flatMap((other) =>
      other.gatewayId === gateway.gatewayId
        ? []
        : other.models.map((model) => model.id),
    ),
    connect: (input) =>
      adapter.connect({ ...input, gatewayId: gateway.gatewayId }),
    save: async (patch, expectedRevision) => {
      const next = await adapter.list.update(
        gateway.gatewayId,
        {
          ...(patch.displayName === undefined
            ? {}
            : { displayName: patch.displayName }),
          ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {}),
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
          ...(patch.models === undefined ? {} : { models: patch.models }),
          ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        },
        expectedRevision,
      );
      accept(next);
      const saved = next.gateways.find(
        (candidate) => candidate.gatewayId === gateway.gatewayId,
      );
      if (!saved) throw new Error('AI gateway not found.');
      return listEntryEditorConfig(next, saved);
    },
  });

  // A new gateway's key has no slot until the list holds it: setup probes
  // with it, and it is kept for the created gateway.
  const pendingKeyRef = useRef<{ baseUrl: string; apiKey: string } | null>(
    null,
  );
  const createAdapter: AiGatewayEditorAdapter = {
    ...adapter,
    reservedModelIds: list.gateways.flatMap((gateway) =>
      gateway.models.map((model) => model.id),
    ),
    connect: async (input) => {
      const result = await adapter.connect({ ...input, saveKey: false });
      if (result.status === 'connected' && input.apiKey)
        pendingKeyRef.current = {
          baseUrl: result.baseUrl,
          apiKey: input.apiKey,
        };
      return result;
    },
    save: async (patch) => {
      if (!patch.baseUrl || !patch.models)
        throw new Error('Choose a gateway and its models.');
      const before = listRef.current;
      const next = await adapter.list.create(
        {
          baseUrl: patch.baseUrl,
          models: patch.models,
          ...(patch.displayName === undefined
            ? {}
            : { displayName: patch.displayName }),
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
        },
        before.revision,
      );
      accept(next);
      const created = next.gateways.find(
        (gateway) =>
          !before.gateways.some(
            (previous) => previous.gatewayId === gateway.gatewayId,
          ),
      );
      if (!created) throw new Error('AI gateway not found.');
      const pending = pendingKeyRef.current;
      pendingKeyRef.current = null;
      // Keep the key in the new gateway's own slot where keys stay on the
      // device, named by its id even when it is the owner's first gateway:
      // the cached account may still name another default. Best effort: its
      // row asks for the key otherwise.
      if (
        keepsKeys &&
        pending &&
        normalizeModelGatewayBaseUrl(pending.baseUrl) ===
          normalizeModelGatewayBaseUrl(created.baseUrl)
      )
        await adapter
          .connect({
            baseUrl: created.baseUrl,
            ...(created.kind ? { kind: created.kind } : {}),
            apiKey: pending.apiKey,
            gatewayId: created.gatewayId,
          })
          .catch(() => undefined);
      return listEntryEditorConfig(next, created);
    },
  };

  const addedPresetIds = useMemo(
    () =>
      new Set(
        list.gateways.flatMap((gateway): AiGatewayPresetId[] => {
          const preset = resolveAiGatewayPreset(gateway.baseUrl, gateway.kind);
          return preset ? [preset.id] : [];
        }),
      ),
    [list.gateways],
  );
  const defaultGateway = list.gateways[0];
  const [cloudKey, setCloudKey] = useCloudChatsKeyState(
    adapter.organizationId,
    defaultGateway?.enabled === true,
    defaultGateway?.gatewayId,
    defaultGateway?.baseUrl,
    keyRevision,
    refreshDefault,
  );
  const keySaved = (): void => setKeyRevision((revision) => revision + 1);
  const full = list.gateways.length >= MODEL_GATEWAY_MAX_GATEWAYS;
  const canAdd = !full && (list.gateways.length === 0 || list.canAddGateway);

  return (
    <div className="flex flex-col gap-10" data-testid="ai-gateway-list">
      <OwnerControls
        cloudKey={cloudKey}
        adapter={adapter}
        list={list}
        busy={busy}
        onSave={saveOwner}
      />

      {defaultGateway?.enabled ? (
        <CloudChatsKeySection
          personal={personal}
          organizationId={adapter.organizationId}
          baseUrl={defaultGateway.baseUrl}
          gatewayId={defaultGateway.gatewayId}
          gatewayName={listGatewayName(defaultGateway)}
          revision={keyRevision}
          onInvalidate={keySaved}
          onGatewayChanged={refreshDefault}
          onStatusChange={setCloudKey}
        />
      ) : null}

      <section
        className={SETTINGS_CARD_CLASS}
        data-testid="ai-gateway-list-gateways"
      >
        <div className="flex items-center justify-between gap-3">
          <Heading level={2} variant="section">
            Gateways
            {/* The limit only matters once it's reached: it explains why Add
                gateway is gone. */}
            {full ? (
              <span
                className="fg-secondary"
                data-testid="ai-gateway-list-count"
              >
                {` ${list.gateways.length} of ${MODEL_GATEWAY_MAX_GATEWAYS}`}
              </span>
            ) : null}
          </Heading>
          {canAdd ? (
            <Button
              ref={addButtonRef}
              type="button"
              variant="primary"
              size="compact"
              disabled={busy}
              data-testid="ai-gateway-list-add"
              onClick={() => setAdding(true)}
            >
              Add gateway
            </Button>
          ) : null}
        </div>
        <ErrorBanner
          errorSource="ai-gateway-list"
          error={error?.copy}
          details={error?.details}
        />
        {note ? (
          <Notice
            icon={<InfoIcon size="sm" />}
            data-testid="ai-gateway-default-changed"
          >
            {note}
          </Notice>
        ) : null}
        {list.gateways.length === 0 ? (
          <p
            className="text-s text-pretty fg-secondary"
            data-testid="ai-gateway-list-empty"
          >
            Add a gateway to use its models.
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {list.gateways.map((gateway) => (
              <AiGatewayListRow
                cloudKey={cloudKey}
                onKeySaved={keySaved}
                keyRevision={keyRevision}
                key={gateway.gatewayId}
                adapter={gatewayAdapter(gateway)}
                list={list}
                gateway={gateway}
                busy={busy}
                expanded={expanded.has(gateway.gatewayId)}
                onToggleExpanded={() =>
                  setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(gateway.gatewayId))
                      next.delete(gateway.gatewayId);
                    else next.add(gateway.gatewayId);
                    return next;
                  })
                }
                onEnabledChange={(enabled) =>
                  void run(
                    () =>
                      adapter.list.update(
                        gateway.gatewayId,
                        { enabled },
                        gateway.revision,
                      ),
                    enabled
                      ? 'turn on this AI gateway'
                      : 'turn off this AI gateway',
                  )
                }
                onMakeDefault={() =>
                  void run(
                    () =>
                      adapter.list.makeDefault(
                        gateway.gatewayId,
                        listRef.current.revision,
                      ),
                    'make this AI gateway the default',
                  )
                }
                onRequestRemove={() => {
                  setRemoveError(null);
                  setRemoving(gateway);
                }}
              />
            ))}
          </ul>
        )}
      </section>

      {adding ? (
        <DialogModal
          title="Add a gateway"
          subtitle="Choose your gateway."
          maxWidth="lg"
          onClose={() => {
            pendingKeyRef.current = null;
            setAdding(false);
          }}
          restoreFocusRef={addButtonRef}
          dataTestId="ai-gateway-add-dialog"
        >
          <AiGatewaySetup
            adapter={createAdapter}
            current={null}
            enableOnSave
            layout="dialog"
            otherGatewayNames={list.gateways.map(listGatewayName)}
            addedPresetIds={addedPresetIds}
            sendsPresetKind
            onSaved={(saved) => {
              keySaved();
              setAdding(false);
              if (saved.gatewayId) {
                const id = saved.gatewayId;
                setExpanded((previous) => new Set(previous).add(id));
              }
            }}
          />
        </DialogModal>
      ) : null}

      {removing ? (
        <RemoveGatewayDialog
          gateway={removing}
          list={list}
          personal={personal}
          busy={busy}
          error={removeError}
          onClose={() => {
            setRemoveError(null);
            setRemoving(null);
          }}
          onConfirm={() =>
            void run(
              () => adapter.list.remove(removing.gatewayId, removing.revision),
              'remove this AI gateway',
              setRemoveError,
            ).then((ok) => {
              if (ok) setRemoving(null);
            })
          }
        />
      ) : null}
    </div>
  );
}

/**
 * "Where they work": the switches every gateway shares (CAN-10010 decision
 * 5). Personal chooses this computer, cloud chats and only-mode; an
 * organization offers its gateways to members, and requiring them stays in
 * Policies.
 */
function OwnerControls({
  cloudKey,
  adapter,
  list,
  busy,
  onSave,
}: {
  readonly cloudKey: CloudChatsKeyState | null;
  readonly adapter: AiGatewayEditorAdapter;
  readonly list: AiGatewayList;
  readonly busy: boolean;
  readonly onSave: (patch: AiGatewayOwnerPatch, action: string) => void;
}): JSX.Element {
  const personal = adapter.scope === 'personal';
  const defaultGateway = list.gateways[0];
  const deviceUse = useSettingsAiGatewayDeviceUse(adapter.organizationId);
  const [deviceSaving, setDeviceSaving] = useState(false);
  const [deviceFailed, setDeviceFailed] = useState(false);
  const none = list.gateways.length === 0;
  const locked = list.onlyThisGateway;
  const rows: ReactNode[] = [];
  if (personal && deviceUse)
    rows.push(
      <OwnerRow
        key="device"
        label="Use on this computer"
        description="Desktop chats can use every gateway that's on."
        testId="ai-gateway-owner-device"
        checked={locked || deviceUse.used !== false}
        disabled={locked || none || deviceSaving || deviceUse.used === null}
        onChange={(next) => {
          setDeviceSaving(true);
          setDeviceFailed(false);
          deviceUse.setUsed(next).then(
            () => setDeviceSaving(false),
            () => {
              setDeviceSaving(false);
              setDeviceFailed(true);
            },
          );
        }}
      />,
    );
  if (personal && cloudKey !== null && cloudKey !== 'off')
    rows.push(
      <OwnerRow
        key="cloud"
        label="Use in cloud chats"
        description={
          locked && defaultGateway?.enabled && cloudKey === 'none'
            ? 'Add your API key under Cloud chats to start chatting.'
            : 'Cloud chats use your default gateway.'
        }
        testId="ai-gateway-owner-cloud"
        checked={locked || list.useInCloudChats !== false}
        disabled={locked || none || busy}
        onChange={(next) =>
          onSave(
            { useInCloudChats: next },
            'change where your AI gateways work',
          )
        }
      />,
    );
  if (personal)
    rows.push(
      <OwnerRow
        key="only"
        label="Use only my AI gateways"
        description="Hides every other model, including AI Credits, everywhere."
        testId="ai-gateway-owner-only"
        checked={list.onlyThisGateway}
        disabled={busy || (none && !list.onlyThisGateway)}
        onChange={(next) =>
          onSave({ onlyThisGateway: next }, 'change Use only my AI gateways')
        }
      />,
    );
  else {
    rows.push(
      <OwnerRow
        key="offer"
        label="Offer to members"
        description="Members can use these gateways with their own keys."
        testId="ai-gateway-owner-offer"
        checked={list.offeredToMembers === true}
        disabled={busy || (none && list.offeredToMembers !== true)}
        onChange={(next) =>
          onSave({ offeredToMembers: next }, 'change Offer to members')
        }
      />,
      <div
        key="require"
        className={SETTINGS_CARD_ROW_CLASS}
        data-testid="ai-gateway-owner-require"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-s font-medium fg-primary">
            Route all models through these gateways
          </span>
          <p className="text-xs text-pretty fg-secondary">
            Set in Policies. Members can&apos;t use other models.
          </p>
        </div>
        <SettingsLink
          href={organizationSettingsSubtabHref(
            adapter.organizationId,
            'policies',
          )}
          className="text-s fg-accent"
          data-testid="ai-gateway-owner-policies-link"
        >
          Policies
        </SettingsLink>
      </div>,
    );
  }
  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="ai-gateway-owner-controls"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          Where they work
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {personal
            ? 'These apply to every gateway below. Each place uses its own key.'
            : "Members get every gateway that's on."}
        </p>
      </div>
      <ErrorBanner
        errorSource="ai-gateway-owner-device"
        error={
          deviceFailed
            ? "Couldn't save the choice for this computer. Try again."
            : undefined
        }
      />
      <div className={SETTINGS_CARD_GROUP_CLASS}>{rows}</div>
    </section>
  );
}

function OwnerRow({
  label,
  description,
  testId,
  checked,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly description: string;
  readonly testId: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS} data-testid={testId}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-s font-medium fg-primary">{label}</span>
        <p className="text-xs text-pretty fg-secondary">{description}</p>
      </div>
      <ToggleSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        dataTestId={`${testId}-toggle`}
        onChange={onChange}
      />
    </div>
  );
}

/** This computer's key for one gateway, as its row's summary says it. */
function RowKeyStatus({
  organizationId,
  gateway,
  revision,
}: {
  readonly organizationId: string;
  readonly gateway: AiGatewayEntry;
  readonly revision: number;
}): JSX.Element | null {
  const status = useSettingsAiGatewayDeviceKey({
    organizationId,
    baseUrl: gateway.baseUrl,
    gatewayId: gateway.gatewayId,
    revision,
  });
  if (
    status === null ||
    status === 'loading' ||
    status === 'unavailable' ||
    status === 'not-used'
  )
    return null;
  return (
    <>
      <span aria-hidden="true">·</span>
      {status === 'saved' ? (
        <span data-testid="ai-gateway-row-key">Key ready</span>
      ) : (
        <StatusLabel tone="attention" data-testid="ai-gateway-row-key">
          {status === 'rejected' ? 'Replace your key' : 'Add your key'}
        </StatusLabel>
      )}
    </>
  );
}

function AiGatewayListRow({
  cloudKey,
  onKeySaved,
  keyRevision,
  adapter,
  list,
  gateway,
  busy,
  expanded,
  onToggleExpanded,
  onEnabledChange,
  onMakeDefault,
  onRequestRemove,
}: {
  readonly keyRevision: number;
  readonly cloudKey: CloudChatsKeyState | null;
  readonly onKeySaved: () => void;
  readonly adapter: AiGatewayEditorAdapter;
  readonly list: AiGatewayList;
  readonly gateway: AiGatewayEntry;
  readonly busy: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onEnabledChange: (enabled: boolean) => void;
  readonly onMakeDefault: () => void;
  readonly onRequestRemove: () => void;
}): JSX.Element {
  const { maskClassName } = useSettingsPrivacy();
  const setupRef = useRef<HTMLElement | null>(null);
  const name = listGatewayName(gateway);
  const preset = resolveAiGatewayPreset(gateway.baseUrl, gateway.kind);
  const config: AiGatewayEditorConfig & { baseUrl: string } = {
    ...listEntryEditorConfig(list, gateway),
    baseUrl: gateway.baseUrl,
  };
  const cloudChats = cloudKey !== null && cloudKey !== 'off';
  const bodyId = `ai-gateway-row-body-${gateway.gatewayId}`;
  return (
    <li
      className={joinClassNames(SETTINGS_CARD_GROUP_CLASS, 'px-4')}
      data-testid="ai-gateway-row"
      data-gateway-id={gateway.gatewayId}
      data-default={gateway.isDefault ? 'true' : 'false'}
    >
      <div className={SETTINGS_CARD_ROW_CLASS}>
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {preset ? (
            <ModelProviderIcon
              provider={preset.id}
              size="md"
              aria-hidden="true"
              className="shrink-0 fg-primary"
            />
          ) : (
            <Network size="md" className="shrink-0 fg-primary" />
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={joinClassNames(
                  'truncate text-s font-medium fg-primary',
                  maskClassName,
                )}
                data-testid="ai-gateway-row-name"
              >
                {name}
              </span>
              {gateway.isDefault ? (
                <Badge data-testid="ai-gateway-row-default">Default</Badge>
              ) : gateway.enabled && cloudChats ? (
                <Badge data-testid="ai-gateway-row-not-cloud">
                  Not in cloud chats yet
                </Badge>
              ) : null}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs fg-secondary">
              <span className={joinClassNames('truncate', maskClassName)}>
                {gatewayHostname(gateway.baseUrl)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {gateway.models.length === 1
                  ? '1 model'
                  : `${gateway.models.length} models`}
              </span>
              <RowKeyStatus
                organizationId={adapter.organizationId}
                gateway={gateway}
                revision={keyRevision}
              />
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            label={`${name} on`}
            checked={gateway.enabled}
            disabled={busy}
            dataTestId="ai-gateway-row-toggle"
            onChange={onEnabledChange}
          />
          <DetailMoreMenu
            name={name}
            variant="ghost"
            placement="bottom-right"
            triggerTestId="ai-gateway-row-menu"
            menuTestId="ai-gateway-row-menu-items"
            items={[
              {
                id: 'edit',
                label: 'Edit',
                icon: <PencilIcon size="sm" />,
                testId: 'ai-gateway-row-edit',
                onSelect: () => {
                  if (!expanded) onToggleExpanded();
                },
              },
              ...(gateway.isDefault
                ? []
                : [
                    {
                      id: 'make-default',
                      label: 'Make default',
                      icon: <StarIcon size="sm" />,
                      testId: 'ai-gateway-row-make-default',
                      disabled: busy || !gateway.enabled,
                      ...(gateway.enabled
                        ? {}
                        : { reason: 'Turn it on first.' }),
                      onSelect: onMakeDefault,
                    },
                  ]),
              {
                id: 'remove',
                label: 'Remove gateway',
                icon: <TrashIcon size="sm" />,
                testId: 'ai-gateway-row-remove',
                destructive: true,
                disabled: busy,
                onSelect: onRequestRemove,
              },
            ]}
          />
          <Button
            type="button"
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={expanded ? `Hide ${name}` : `Show ${name}`}
            aria-expanded={expanded}
            aria-controls={bodyId}
            data-testid="ai-gateway-row-expand"
            onClick={onToggleExpanded}
          >
            {expanded ? <ChevronDown size="sm" /> : <ChevronRight size="sm" />}
          </Button>
        </div>
      </div>
      {expanded ? (
        <div id={bodyId} className="py-4">
          <ConfiguredAiGateway
            listCloudKey={cloudKey}
            onKeySaved={onKeySaved}
            adapter={adapter}
            config={config}
            onConfigChange={() => undefined}
            setupRef={setupRef}
            variant="list"
            onRequestRemove={onRequestRemove}
          />
        </div>
      ) : null}
    </li>
  );
}

/**
 * Removing a gateway deletes it, its models and its saved keys. Removing the
 * default also names the gateway that takes its place. Only the destructive
 * action, beside the dialog's close button.
 */
function RemoveGatewayDialog({
  gateway,
  list,
  personal,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  readonly gateway: AiGatewayEntry;
  readonly list: AiGatewayList;
  readonly personal: boolean;
  readonly busy: boolean;
  readonly error: SettingsFailure | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}): JSX.Element {
  const name = listGatewayName(gateway);
  const next = gateway.isDefault
    ? list.gateways.find(
        (candidate) =>
          candidate.gatewayId !== gateway.gatewayId && candidate.enabled,
      )
    : undefined;
  return (
    <DialogModal
      title={`Remove ${name}?`}
      maxWidth="md"
      onClose={busy ? (): void => undefined : onClose}
      closeButtonDisabled={busy}
      dataTestId="ai-gateway-remove-confirm"
      footer={
        <Button
          type="button"
          variant="destructive"
          size="compact"
          loading={busy}
          loadingLabel="Removing…"
          data-testid="ai-gateway-remove-confirm-button"
          onClick={onConfirm}
        >
          Remove gateway
        </Button>
      }
    >
      <p className="text-s text-pretty fg-secondary">
        {personal
          ? 'Its URL, models and saved API keys are deleted. Chats using its models will need another model.'
          : 'Its URL, models and saved API keys are deleted. Chats using its models will need another model. Members lose access to it.'}
      </p>
      {next ? (
        <p
          className="text-s text-pretty fg-secondary"
          data-testid="ai-gateway-remove-next-default"
        >
          {`${listGatewayName(next)} becomes ${personal ? 'your' : 'the'} default gateway, so cloud chats switch to it.`}
        </p>
      ) : null}
      <ErrorBanner
        errorSource="ai-gateway-remove"
        error={error?.copy}
        details={error?.details}
      />
    </DialogModal>
  );
}
