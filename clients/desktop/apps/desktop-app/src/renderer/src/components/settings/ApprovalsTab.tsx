import { LedgerAgentRecordingSection } from './LedgerAgentRecordingSection';
import { DesktopBotModeSettings } from './DesktopBotModeSettings';
import { DesktopBotRulesSection } from './DesktopBotRulesSection';
import { projectAgentAccessLabel } from '@canopy/ui-shared/components/AppAdvisorProjectAgentAccessControl';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  APPROVAL_DEFAULT_SURFACES,
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  type AppAdvisorProjectAgentAccess,
  type ApprovalDefaults,
  type ApprovalMode,
  type ApprovalRule,
  type ApprovalRuleOrigin,
  type ApprovalRuleTarget,
  type PreferencesData,
  type ProjectOwnerContext,
} from '@canopy/desktop-shared/types';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { useChatStore } from '@/stores/chatStore';
import { DesktopBotAlwaysAllowSetting } from '@/components/bots/DesktopBotAlwaysAllowSetting';
import { useBotAlwaysAllowSettingShown } from '@/components/bots/useBotAlwaysAllowSettingShown';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { invalidateApprovalDefaults } from '@/stores/chat/approval-defaults';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  inlineFailure,
  inlineFailureWithMainSentence,
  type InlineFailure,
} from '@/lib/inline-app-error';
import {
  AppAdvisorProjectAgentAccessControl,
  Button,
  DialogModal,
  ErrorBanner,
  FormField,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsValue,
  SettingsSelect,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  SettingsGroup,
  SettingsPage,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';
import {
  holdsStoredPreferences,
  rowLoadFailure,
  standInRowLoad,
  unconfirmedRowLoad,
  type UnconfirmedRowLoad,
} from './stored-preference-reads';
import {
  appAdvisorProjectAgentAccessEquals,
  buildAppAdvisorProjectAgentAccessOwnerOptions,
  coerceAppAdvisorProjectAgentAccess,
} from './app-advisor-project-agent-access-preferences';

type RuleScope = 'global' | 'project';
type RuleKind = ApprovalRuleTarget['kind'];
type RuleBehavior = ApprovalRule['behavior'];

interface ApprovalModeOption {
  mode: ApprovalMode;
  label: string;
}

const APPROVAL_MODE_OPTIONS: ApprovalModeOption[] = [
  { mode: 'ask', label: 'Ask' },
  { mode: 'auto', label: 'Accept edits' },
  { mode: 'full-access', label: 'Full access' },
];

interface RuleKindOption {
  kind: RuleKind;
  label: string;
}

const RULE_KIND_OPTIONS: RuleKindOption[] = [
  { kind: 'command', label: 'Command' },
  { kind: 'file-write', label: 'File write' },
  { kind: 'mcp', label: 'MCP tool' },
  { kind: 'network', label: 'Network host' },
  { kind: 'tool', label: 'Tool' },
  { kind: 'browser-upload', label: 'Browser upload' },
];

const ORIGIN_NOTES: Record<ApprovalRuleOrigin, string | null> = {
  prompt: 'Saved from an approval',
  settings: null,
  'canopy-json': 'Set in canopy.json',
};

function describeRuleTarget(target: ApprovalRuleTarget): string {
  switch (target.kind) {
    case 'command':
      return target.pattern;
    case 'file-write':
      return target.path;
    case 'mcp':
      return target.tool ? `${target.server} → ${target.tool}` : target.server;
    case 'network':
      return target.host;
    case 'tool':
      return target.toolName;
    case 'browser-upload':
      return target.path ? `${target.origin} → ${target.path}` : target.origin;
    default:
      return '';
  }
}

function uploadOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  return url.protocol === 'https:' || url.protocol === 'http:'
    ? url.origin
    : null;
}

function ruleKindLabel(kind: RuleKind): string {
  const option = RULE_KIND_OPTIONS.find((entry) => entry.kind === kind);
  return option ? option.label : kind;
}

function parseApprovalMode(value: string): ApprovalMode {
  const match = APPROVAL_MODE_OPTIONS.find((option) => option.mode === value);
  return match ? match.mode : 'ask';
}

function parseRuleKind(value: string): RuleKind {
  const match = RULE_KIND_OPTIONS.find((option) => option.kind === value);
  return match ? match.kind : 'command';
}

const APPROVAL_MODE_PERMISSIVENESS: Readonly<Record<ApprovalMode, number>> = {
  ask: 0,
  auto: 1,
  'full-access': 2,
};

type ApprovalDefaultSurface = keyof ApprovalDefaults;

function isWiderApprovalMode(mode: ApprovalMode, than: ApprovalMode): boolean {
  return (
    APPROVAL_MODE_PERMISSIVENESS[mode] > APPROVAL_MODE_PERMISSIVENESS[than]
  );
}

function widestApprovalDefault(defaults: ApprovalDefaults): ApprovalMode {
  let widest = defaults.worktree;
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    const mode = defaults[surface];
    if (isWiderApprovalMode(mode, widest)) widest = mode;
  }
  return widest;
}

interface ApprovalDefaultChoice {
  readonly mode: ApprovalMode;
  readonly widens: boolean;
}

function approvalDefaultChoice(
  defaults: ApprovalDefaults,
  mode: ApprovalMode,
): ApprovalDefaultChoice {
  return {
    mode,
    widens: isWiderApprovalMode(mode, widestApprovalDefault(defaults)),
  };
}

function approvalDefaultChoiceApplies(
  choice: ApprovalDefaultChoice,
  current: ApprovalMode,
): boolean {
  return choice.widens
    ? current !== choice.mode
    : isWiderApprovalMode(current, choice.mode);
}

function approvalDefaultSurfacesToSet(
  defaults: ApprovalDefaults,
  choice: ApprovalDefaultChoice,
): readonly ApprovalDefaultSurface[] {
  return APPROVAL_DEFAULT_SURFACES.filter((surface) =>
    approvalDefaultChoiceApplies(choice, defaults[surface]),
  );
}

function nextApprovalDefaultSurface(
  choice: ApprovalDefaultChoice,
  host: ApprovalDefaults,
  asked: readonly ApprovalDefaultSurface[],
): ApprovalDefaultSurface | null {
  if (choice.widens && asked.some((surface) => host[surface] !== choice.mode)) {
    return null;
  }
  return (
    APPROVAL_DEFAULT_SURFACES.find(
      (surface) =>
        !asked.includes(surface) &&
        approvalDefaultChoiceApplies(choice, host[surface]),
    ) ?? null
  );
}

interface ApprovalDefaultSend {
  readonly defaults: ApprovalDefaults;
  readonly saved: PreferencesData | null;
}

function readStoredApprovalDefaults(): Promise<ApprovalDefaults | null> {
  return window.api.loadPreferences().then(
    (reply) => (holdsStoredPreferences(reply) ? reply.approvalDefaults : null),
    (error: unknown) => {
      reportClientAppError(error);
      return null;
    },
  );
}

function sendApprovalDefaultChoice(
  choice: ApprovalDefaultChoice,
  isLatest: () => boolean,
  onHost: (defaults: ApprovalDefaults) => void,
): Promise<ApprovalDefaultSend | null> {
  const step = (
    sent: ApprovalDefaultSend,
    asked: readonly ApprovalDefaultSurface[],
  ): Promise<ApprovalDefaultSend | null> => {
    onHost(sent.defaults);
    const surface =
      choice.widens && !isLatest()
        ? null
        : nextApprovalDefaultSurface(choice, sent.defaults, asked);
    if (surface === null) return Promise.resolve(sent);
    return window.api
      .setApprovalDefaultPreference({ surface, mode: choice.mode })
      .then((reply) =>
        holdsStoredPreferences(reply)
          ? step({ defaults: reply.approvalDefaults, saved: reply }, [
              ...asked,
              surface,
            ])
          : null,
      );
  };
  return readStoredApprovalDefaults().then((host) =>
    host === null ? null : step({ defaults: host, saved: null }, []),
  );
}

const DEFAULT_MODE_SAVE_FAILED = "Couldn't save the permission mode.";

const PROJECT_SELECT_ID = 'approval-project-workspace-select';
const DEFAULT_MODE_SELECT_ID = 'approval-default-mode-select';

interface AddRuleFormValues {
  behavior: RuleBehavior;
  kind: RuleKind;
  value: string;
  server: string;
  tool: string;
  path: string;
}

const EMPTY_ADD_RULE_FORM: AddRuleFormValues = {
  behavior: 'allow',
  kind: 'command',
  value: '',
  server: '',
  tool: '',
  path: '',
};

function buildRuleTarget(form: AddRuleFormValues): ApprovalRuleTarget | null {
  switch (form.kind) {
    case 'command': {
      const pattern = form.value.trim();
      return pattern ? { kind: 'command', pattern } : null;
    }
    case 'file-write': {
      const path = form.value.trim();
      return path ? { kind: 'file-write', path } : null;
    }
    case 'mcp': {
      const server = form.server.trim();
      if (!server) return null;
      const tool = form.tool.trim();
      return tool ? { kind: 'mcp', server, tool } : { kind: 'mcp', server };
    }
    case 'network': {
      const host = form.value.trim();
      return host ? { kind: 'network', host } : null;
    }
    case 'tool': {
      const toolName = form.value.trim();
      return toolName ? { kind: 'tool', toolName } : null;
    }
    case 'browser-upload': {
      const origin = uploadOrigin(form.value);
      if (!origin) return null;
      const path = form.path.trim();
      return path
        ? { kind: 'browser-upload', origin, path }
        : { kind: 'browser-upload', origin };
    }
    default:
      return null;
  }
}

interface AddRuleDialogProps {
  scope: RuleScope;
  disabled?: boolean;
  onAdd: (behavior: RuleBehavior, target: ApprovalRuleTarget) => void;
  onClose: () => void;
}

function AddRuleDialog({
  scope,
  disabled = false,
  onAdd,
  onClose,
}: AddRuleDialogProps): JSX.Element {
  const [form, setForm] = useState<AddRuleFormValues>(EMPTY_ADD_RULE_FORM);
  const target = buildRuleTarget(form);

  const submit = (): void => {
    if (!target) return;
    onAdd(form.behavior, target);
    onClose();
  };

  const patternInputTestId = `approval-add-rule-${scope}-value`;

  return (
    <DialogModal
      title="Add a rule"
      maxWidth="sm"
      closeOnBackdrop
      onClose={onClose}
      dataTestId={`approval-add-rule-${scope}-dialog`}
      footer={
        <>
          <Button size="compact" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            data-testid={`approval-add-rule-${scope}`}
            disabled={disabled || target === null}
            onClick={submit}
          >
            Add rule
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormField label="Behavior">
          {(control) => (
            <SettingsSelect
              {...control}
              width="fill"
              options={[
                { value: 'allow', label: 'Allow' },
                { value: 'deny', label: 'Deny' },
              ]}
              value={form.behavior}
              disabled={disabled}
              onValueChange={(next): void =>
                setForm((prev) => ({
                  ...prev,
                  behavior: next === 'deny' ? 'deny' : 'allow',
                }))
              }
            />
          )}
        </FormField>

        <FormField label="Kind">
          {(control) => (
            <SettingsSelect
              {...control}
              width="fill"
              options={RULE_KIND_OPTIONS.map((option) => ({
                value: option.kind,
                label: option.label,
              }))}
              value={form.kind}
              disabled={disabled}
              onValueChange={(next): void => {
                const kind = parseRuleKind(next);
                setForm((prev) => ({
                  ...EMPTY_ADD_RULE_FORM,
                  behavior: prev.behavior,
                  kind,
                }));
              }}
            />
          )}
        </FormField>

        {form.kind === 'mcp' ? (
          <>
            <FormField label="Server">
              {(control) => (
                <SettingsTextField
                  {...control}
                  type="text"
                  width="full"
                  value={form.server}
                  disabled={disabled}
                  placeholder="server name"
                  onChange={(e): void =>
                    setForm((prev) => ({ ...prev, server: e.target.value }))
                  }
                />
              )}
            </FormField>
            <FormField label="Tool (optional)">
              {(control) => (
                <SettingsTextField
                  {...control}
                  type="text"
                  width="full"
                  value={form.tool}
                  disabled={disabled}
                  placeholder="tool name"
                  onChange={(e): void =>
                    setForm((prev) => ({ ...prev, tool: e.target.value }))
                  }
                />
              )}
            </FormField>
          </>
        ) : form.kind === 'browser-upload' ? (
          <>
            <FormField label="Site">
              {(control) => (
                <SettingsTextField
                  {...control}
                  type="text"
                  width="full"
                  data-testid={patternInputTestId}
                  value={form.value}
                  disabled={disabled}
                  placeholder="https://upload.example.com"
                  onChange={(e): void =>
                    setForm((prev) => ({ ...prev, value: e.target.value }))
                  }
                />
              )}
            </FormField>
            <FormField label="Path (optional)">
              {(control) => (
                <SettingsTextField
                  {...control}
                  type="text"
                  width="full"
                  value={form.path}
                  disabled={disabled}
                  placeholder="exports/**"
                  onChange={(e): void =>
                    setForm((prev) => ({ ...prev, path: e.target.value }))
                  }
                />
              )}
            </FormField>
          </>
        ) : (
          <FormField
            label={
              form.kind === 'command'
                ? 'Command pattern'
                : form.kind === 'file-write'
                  ? 'Path pattern'
                  : form.kind === 'network'
                    ? 'Host'
                    : 'Tool name'
            }
          >
            {(control) => (
              <SettingsTextField
                {...control}
                type="text"
                width="full"
                data-testid={patternInputTestId}
                value={form.value}
                disabled={disabled}
                placeholder={
                  form.kind === 'command'
                    ? 'npm test*'
                    : form.kind === 'file-write'
                      ? 'src/**/*.ts'
                      : form.kind === 'network'
                        ? 'api.example.com'
                        : 'ToolName'
                }
                onChange={(e): void =>
                  setForm((prev) => ({ ...prev, value: e.target.value }))
                }
              />
            )}
          </FormField>
        )}
      </div>
    </DialogModal>
  );
}

function ruleDescription(rule: ApprovalRule): string {
  const note = ORIGIN_NOTES[rule.origin];
  const kind = ruleKindLabel(rule.target.kind);
  return note ? `${kind} · ${note}` : kind;
}

interface RuleRowsProps {
  readonly scope: RuleScope;
  readonly rules: readonly ApprovalRule[];
  readonly onRemove: (ruleId: string) => void;
  readonly onAdd: (behavior: RuleBehavior, target: ApprovalRuleTarget) => void;
  readonly loading?: boolean;
  readonly disabled?: boolean;
}

function RuleRows({
  scope,
  rules,
  onRemove,
  onAdd,
  loading = false,
  disabled = false,
}: RuleRowsProps): JSX.Element {
  const [adding, setAdding] = useState(false);
  return (
    <>
      {loading ? (
        <SettingsLoading rows={2} />
      ) : (
        rules.map((rule) => {
          const target = describeRuleTarget(rule.target);
          return (
            <SettingsListItemRow
              key={rule.id}
              dataTestId={`approval-rule-row-${rule.id}`}
              label={
                <code
                  className={`${POSTHOG_REPLAY_BLOCK_CLASS} block truncate font-mono`}
                >
                  {target}
                </code>
              }
              description={ruleDescription(rule)}
              control={
                <SettingsRowsValue>
                  {rule.behavior === 'allow' ? 'Allow' : 'Deny'}
                </SettingsRowsValue>
              }
              {...(rule.origin === 'canopy-json'
                ? {}
                : {
                    onRemove: (): void => onRemove(rule.id),
                    removeLabel: `Remove ${ruleKindLabel(rule.target.kind).toLowerCase()} rule`,
                    removeTestId: `approval-rule-remove-${rule.id}`,
                  })}
            />
          );
        })
      )}
      <SettingsAddRow
        label="Add rule"
        disabled={disabled}
        data-testid={`approval-add-rule-${scope}-open`}
        onClick={(): void => setAdding(true)}
      />
      {adding ? (
        <AddRuleDialog
          scope={scope}
          disabled={disabled}
          onAdd={onAdd}
          onClose={(): void => setAdding(false)}
        />
      ) : null}
    </>
  );
}

const PROJECT_AGENT_ACCESS_SAVE_ERROR = "Couldn't save this access. Try again.";

function isSameProjectOwner(
  left: ProjectOwnerContext,
  right: ProjectOwnerContext,
): boolean {
  return left.kind === 'organization'
    ? right.kind === 'organization' &&
        left.organizationId === right.organizationId
    : right.kind === 'personal';
}

interface OrchestratorAccessEdit {
  readonly mode: AppAdvisorProjectAgentAccess['mode'] | null;
  readonly added: readonly ProjectOwnerContext[];
  readonly removed: readonly ProjectOwnerContext[];
}

function orchestratorAccessEdit(
  shown: AppAdvisorProjectAgentAccess,
  next: AppAdvisorProjectAgentAccess,
): OrchestratorAccessEdit {
  const missingFrom =
    (owners: readonly ProjectOwnerContext[]) =>
    (owner: ProjectOwnerContext): boolean =>
      !owners.some((other) => isSameProjectOwner(other, owner));
  return {
    mode: next.mode === shown.mode ? null : next.mode,
    added: next.selectedOwners.filter(missingFrom(shown.selectedOwners)),
    removed: shown.selectedOwners.filter(missingFrom(next.selectedOwners)),
  };
}

function applyOrchestratorAccessEdit(
  stored: AppAdvisorProjectAgentAccess,
  edit: OrchestratorAccessEdit,
): AppAdvisorProjectAgentAccess {
  const isIn =
    (owners: readonly ProjectOwnerContext[]) =>
    (owner: ProjectOwnerContext): boolean =>
      owners.some((other) => isSameProjectOwner(other, owner));
  const kept = stored.selectedOwners.filter(
    (owner) => !isIn(edit.removed)(owner),
  );
  return {
    mode: edit.mode ?? stored.mode,
    selectedOwners: [
      ...kept,
      ...edit.added.filter((owner) => !isIn(kept)(owner)),
    ],
  };
}

interface OrchestratorAccessState {
  readonly value: AppAdvisorProjectAgentAccess;
  readonly loaded: boolean;
  readonly refreshing: boolean;
  readonly loadFailure: SettingsRowFailure | null;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onChange: (next: AppAdvisorProjectAgentAccess) => void;
}

function useOrchestratorAccess(): OrchestratorAccessState {
  const [access, setAccess] = useState<AppAdvisorProjectAgentAccess | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accessRef = useRef<AppAdvisorProjectAgentAccess>(
    coerceAppAdvisorProjectAgentAccess(undefined),
  );
  const [unconfirmedLoad, setUnconfirmedLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const loadRef = useRef(0);
  const savingRef = useRef(false);

  const load = useCallback((): Promise<void> => {
    const started = loadRef.current + 1;
    loadRef.current = started;
    return window.api
      .loadPreferences({ view: 'persisted' })
      .then((prefs) => {
        if (loadRef.current !== started || savingRef.current) return;
        if (!holdsStoredPreferences(prefs)) {
          setUnconfirmedLoad(standInRowLoad(prefs));
          return;
        }
        const loaded = coerceAppAdvisorProjectAgentAccess(
          prefs.appAdvisorProjectAgentAccess,
        );
        accessRef.current = loaded;
        setAccess(loaded);
      })
      .catch((loadError: unknown) => {
        reportClientAppError(loadError);
        if (loadRef.current !== started) return;
        setUnconfirmedLoad(unconfirmedRowLoad(loadError));
      });
  }, []);

  useEffect(() => {
    let hidden = false;
    setRefreshing(true);
    void load().finally(() => {
      if (!hidden) setRefreshing(false);
    });
    const unsubscribe =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            if (savingRef.current || !holdsStoredPreferences(preferences))
              return;
            loadRef.current += 1;
            const synced = coerceAppAdvisorProjectAgentAccess(
              preferences.appAdvisorProjectAgentAccess,
            );
            accessRef.current = synced;
            setAccess(synced);
          })
        : undefined;
    return (): void => {
      hidden = true;
      setRefreshing(false);
      loadRef.current += 1;
      unsubscribe?.();
    };
  }, [load]);

  const retryLoad = useCallback((): void => {
    setRetrying(true);
    void load().finally(() => setRetrying(false));
  }, [load]);

  const onChange = useCallback(
    (next: AppAdvisorProjectAgentAccess): void => {
      const shown = accessRef.current;
      if (
        access === null ||
        refreshing ||
        saving ||
        appAdvisorProjectAgentAccessEquals(next, shown)
      )
        return;
      const edit = orchestratorAccessEdit(shown, next);
      accessRef.current = next;
      setAccess(next);
      savingRef.current = true;
      setSaving(true);
      setError(null);
      let restore = shown;
      const save = async (): Promise<AppAdvisorProjectAgentAccess | null> => {
        const stored = await window.api.loadPreferences({ view: 'persisted' });
        if (!holdsStoredPreferences(stored)) return null;
        const current = coerceAppAdvisorProjectAgentAccess(
          stored.appAdvisorProjectAgentAccess,
        );
        restore = current;
        const edited = applyOrchestratorAccessEdit(current, edit);
        if (appAdvisorProjectAgentAccessEquals(edited, current)) return current;
        const reply = await window.api.savePreferences(
          { appAdvisorProjectAgentAccess: edited },
          { view: 'persisted' },
        );
        return holdsStoredPreferences(reply)
          ? coerceAppAdvisorProjectAgentAccess(
              reply.appAdvisorProjectAgentAccess,
            )
          : null;
      };
      const fail = (): void => {
        accessRef.current = restore;
        setAccess(restore);
        setError(PROJECT_AGENT_ACCESS_SAVE_ERROR);
      };
      void save()
        .then((saved) => {
          if (saved === null) {
            fail();
            return;
          }
          accessRef.current = saved;
          setAccess(saved);
        })
        .catch((saveError: unknown) => {
          reportClientAppError(saveError);
          fail();
        })
        .finally(() => {
          savingRef.current = false;
          setSaving(false);
        });
    },
    [access, refreshing, saving],
  );

  const value = access ?? accessRef.current;
  const selectedOwners: ProjectOwnerContext[] = value.selectedOwners.map(
    (owner): ProjectOwnerContext =>
      owner.kind === 'personal'
        ? { kind: 'personal' }
        : { kind: 'organization', organizationId: owner.organizationId },
  );
  useCurrentUiStateReporter('settings.appAdvisorProjectAgentAccess', {
    loaded: access !== null,
    mode: value.mode,
    selectedOwners,
    saving,
    saveErrorVisible: error !== null,
  });

  const loadFailure =
    access === null && unconfirmedLoad !== null
      ? rowLoadFailure(
          unconfirmedLoad,
          { run: retryLoad, running: retrying },
          'app-advisor-project-agent-access-load',
        )
      : null;

  return {
    value,
    loaded: access !== null,
    refreshing,
    loadFailure,
    saving,
    error,
    onChange,
  };
}

export function ApprovalsTab(): JSX.Element {
  const visibleWorkspaces = useProjectsStore((state) => state.projects);
  const orchestratorName = useOrchestratorName();
  const workspaces = useMemo(
    () => [
      ...visibleWorkspaces,
      ...[
        { id: APP_ADVISOR_PROJECT_ID, name: orchestratorName },
        { id: PIPELINE_EDITOR_PROJECT_ID, name: 'Workflow editor' },
      ].filter(
        (managed) =>
          !visibleWorkspaces.some((workspace) => workspace.id === managed.id),
      ),
    ],
    [visibleWorkspaces, orchestratorName],
  );

  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const ownerOptions = useMemo(
    () => buildAppAdvisorProjectAgentAccessOwnerOptions(organizations),
    [organizations],
  );
  const orchestratorAccess = useOrchestratorAccess();
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botAlwaysAllowShown = useBotAlwaysAllowSettingShown();
  const [defaults, setDefaults] = useState<ApprovalDefaults | null>(null);
  const hostDefaultsRef = useRef<ApprovalDefaults | null>(null);
  const [unconfirmedDefaultsLoad, setUnconfirmedDefaultsLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retryingDefaultsLoad, setRetryingDefaultsLoad] = useState(false);
  const [refreshingDefaults, setRefreshingDefaults] = useState(false);
  const defaultsRevisionRef = useRef(0);
  const defaultsLoadRef = useRef(0);
  const unsentDefaultChangesRef = useRef(0);
  const lastDefaultChangeRef = useRef<Promise<unknown>>(Promise.resolve());
  const [globalRules, setGlobalRules] = useState<ApprovalRule[]>([]);
  const [projectRules, setProjectRules] = useState<ApprovalRule[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');
  const [projectRulesLoading, setProjectRulesLoading] = useState(false);
  const [defaultsError, setDefaultsError] = useState<InlineFailure | null>(
    null,
  );
  const [globalRulesError, setGlobalRulesError] =
    useState<InlineFailure | null>(null);
  const [projectRulesError, setProjectRulesError] =
    useState<InlineFailure | null>(null);

  const loadDefaults = useCallback((): Promise<void> => {
    const started = defaultsLoadRef.current + 1;
    defaultsLoadRef.current = started;
    const revision = defaultsRevisionRef.current;
    const isOutOfDate = (): boolean =>
      defaultsLoadRef.current !== started ||
      defaultsRevisionRef.current !== revision;
    return window.api
      .loadPreferences()
      .then((prefs) => {
        if (isOutOfDate()) return;
        if (!holdsStoredPreferences(prefs)) {
          setUnconfirmedDefaultsLoad(standInRowLoad(prefs));
          return;
        }
        hostDefaultsRef.current = prefs.approvalDefaults;
        setDefaults(prefs.approvalDefaults);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (isOutOfDate()) return;
        setUnconfirmedDefaultsLoad(unconfirmedRowLoad(error));
      });
  }, []);

  const retryDefaultsLoad = useCallback((): void => {
    setRetryingDefaultsLoad(true);
    void loadDefaults().finally(() => setRetryingDefaultsLoad(false));
  }, [loadDefaults]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribePreferencesSynced =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            if (!holdsStoredPreferences(preferences)) return;
            hostDefaultsRef.current = preferences.approvalDefaults;
            if (unsentDefaultChangesRef.current > 0) return;
            defaultsRevisionRef.current += 1;
            setDefaults(preferences.approvalDefaults);
          })
        : undefined;
    if (unsentDefaultChangesRef.current === 0) {
      setRefreshingDefaults(true);
      void loadDefaults().finally(() => {
        if (!cancelled) setRefreshingDefaults(false);
      });
    }
    void window.api.approvals
      .listRules({})
      .then((response) => {
        if (cancelled) return;
        setGlobalRules(response.global);
        setGlobalRulesError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setGlobalRules([]);
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          setGlobalRulesError(
            inlineFailure(appError, "Couldn't load global rules."),
          );
      });
    return (): void => {
      cancelled = true;
      defaultsLoadRef.current += 1;
      setRefreshingDefaults(false);
      unsubscribePreferencesSynced?.();
    };
  }, [loadDefaults]);

  useEffect(() => {
    if (selectedWorkspaceId || workspaces.length === 0) return;
    setSelectedWorkspaceId(workspaces[0].id);
  }, [workspaces, selectedWorkspaceId]);

  useEffect(() => {
    if (!selectedWorkspaceId) {
      setProjectRules([]);
      return;
    }
    let cancelled = false;
    setProjectRulesLoading(true);
    setProjectRulesError(null);
    void window.api.approvals
      .listRules({ workspaceId: selectedWorkspaceId })
      .then((response) => {
        if (cancelled) return;
        setProjectRules(response.project);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setProjectRules([]);
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          setProjectRulesError(
            inlineFailure(appError, "Couldn't load project rules."),
          );
      })
      .finally(() => {
        if (!cancelled) setProjectRulesLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [selectedWorkspaceId]);

  function handleDefaultChange(mode: ApprovalMode): void {
    const confirmed = hostDefaultsRef.current;
    if (!defaults || !confirmed || refreshingDefaults) return;
    const choice = approvalDefaultChoice(defaults, mode);
    const surfaces = approvalDefaultSurfacesToSet(defaults, choice);
    if (surfaces.length === 0) return;
    const requestRevision = defaultsRevisionRef.current + 1;
    defaultsRevisionRef.current = requestRevision;
    const next: ApprovalDefaults = { ...defaults };
    for (const surface of surfaces) next[surface] = mode;
    setDefaults(next);
    setDefaultsError(null);
    invalidateApprovalDefaults();
    useChatStore.setState({ approvalDefaultsCache: {} });
    unsentDefaultChangesRef.current += 1;
    const sent = lastDefaultChangeRef.current.then(() =>
      sendApprovalDefaultChoice(
        choice,
        () => defaultsRevisionRef.current === requestRevision,
        (hostDefaults) => {
          hostDefaultsRef.current = hostDefaults;
        },
      ),
    );
    lastDefaultChangeRef.current = Promise.allSettled([sent]);
    void sent
      .finally(() => {
        unsentDefaultChangesRef.current -= 1;
      })
      .then((result) => {
        if (defaultsRevisionRef.current !== requestRevision) return;
        setDefaults(hostDefaultsRef.current ?? result?.defaults ?? confirmed);
        invalidateApprovalDefaults();
        useChatStore.setState({ approvalDefaultsCache: {} });
        if (result === null) {
          setDefaultsError({ error: DEFAULT_MODE_SAVE_FAILED });
        } else if (result.saved) {
          emitPreferencesUpdated(result.saved);
        }
      })
      .catch((error: unknown) => {
        if (defaultsRevisionRef.current !== requestRevision) return;
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          setDefaultsError(
            inlineFailureWithMainSentence(appError, DEFAULT_MODE_SAVE_FAILED),
          );
        const unconfirm = (load: UnconfirmedRowLoad): void => {
          hostDefaultsRef.current = null;
          setDefaults(null);
          setUnconfirmedDefaultsLoad(load);
        };
        void window.api
          .loadPreferences()
          .then((normalized) => {
            if (defaultsRevisionRef.current !== requestRevision) return;
            if (!holdsStoredPreferences(normalized)) {
              unconfirm(standInRowLoad(normalized));
              return;
            }
            hostDefaultsRef.current = normalized.approvalDefaults;
            setDefaults(normalized.approvalDefaults);
            invalidateApprovalDefaults();
            useChatStore.setState({ approvalDefaultsCache: {} });
          })
          .catch((reloadError: unknown) => {
            reportClientAppError(reloadError);
            if (defaultsRevisionRef.current !== requestRevision) return;
            unconfirm(unconfirmedRowLoad(reloadError));
          });
      });
  }

  const rollbackGlobalRules = useCallback(
    (failure: InlineFailure | null): void => {
      setGlobalRulesError(failure);
      void window.api.approvals
        .listRules({})
        .then((response) => setGlobalRules(response.global))
        .catch((error: unknown) => {
          reportClientAppError(error);
          setGlobalRules([]);
        });
    },
    [],
  );

  const addGlobalRule = useCallback(
    (behavior: RuleBehavior, target: ApprovalRuleTarget): void => {
      const rule: ApprovalRule = {
        id: crypto.randomUUID(),
        behavior,
        target,
        createdAt: new Date().toISOString(),
        origin: 'settings',
      };
      setGlobalRules((prev) => [...prev, rule]);
      setGlobalRulesError(null);
      void window.api.approvals
        .addRule({ scope: 'global', rule })
        .catch((error: unknown) => {
          const appError = toAppError(resolveClientAppError(error));
          rollbackGlobalRules(
            appError
              ? inlineFailure(appError, "Couldn't add the global rule.")
              : null,
          );
        });
    },
    [rollbackGlobalRules],
  );

  const removeGlobalRule = useCallback(
    (ruleId: string): void => {
      setGlobalRules((prev) => prev.filter((rule) => rule.id !== ruleId));
      setGlobalRulesError(null);
      void window.api.approvals
        .removeRule({ scope: 'global', ruleId })
        .catch((error: unknown) => {
          const appError = toAppError(resolveClientAppError(error));
          rollbackGlobalRules(
            appError
              ? inlineFailure(appError, "Couldn't remove the global rule.")
              : null,
          );
        });
    },
    [rollbackGlobalRules],
  );

  const rollbackProjectRules = useCallback(
    (failure: InlineFailure | null): void => {
      if (!selectedWorkspaceId) return;
      setProjectRulesError(failure);
      void window.api.approvals
        .listRules({ workspaceId: selectedWorkspaceId })
        .then((response) => setProjectRules(response.project))
        .catch((error: unknown) => {
          reportClientAppError(error);
          setProjectRules([]);
        });
    },
    [selectedWorkspaceId],
  );

  const addProjectRule = useCallback(
    (behavior: RuleBehavior, target: ApprovalRuleTarget): void => {
      if (!selectedWorkspaceId) return;
      const rule: ApprovalRule = {
        id: crypto.randomUUID(),
        behavior,
        target,
        createdAt: new Date().toISOString(),
        origin: 'settings',
      };
      setProjectRules((prev) => [...prev, rule]);
      setProjectRulesError(null);
      void window.api.approvals
        .addRule({
          scope: 'project',
          workspaceId: selectedWorkspaceId,
          rule,
        })
        .catch((error: unknown) => {
          const appError = toAppError(resolveClientAppError(error));
          rollbackProjectRules(
            appError
              ? inlineFailure(appError, "Couldn't add the project rule.")
              : null,
          );
        });
    },
    [selectedWorkspaceId, rollbackProjectRules],
  );

  const removeProjectRule = useCallback(
    (ruleId: string): void => {
      if (!selectedWorkspaceId) return;
      setProjectRules((prev) => prev.filter((rule) => rule.id !== ruleId));
      setProjectRulesError(null);
      void window.api.approvals
        .removeRule({
          scope: 'project',
          workspaceId: selectedWorkspaceId,
          ruleId,
        })
        .catch((error: unknown) => {
          const appError = toAppError(resolveClientAppError(error));
          rollbackProjectRules(
            appError
              ? inlineFailure(appError, "Couldn't remove the project rule.")
              : null,
          );
        });
    },
    [selectedWorkspaceId, rollbackProjectRules],
  );

  if (defaults === null && unconfirmedDefaultsLoad === null) {
    return (
      <SettingsPage title="Permissions" dataTestId="settings-approvals-section">
        <SettingsLoading />
      </SettingsPage>
    );
  }
  const defaultsLoadFailure =
    defaults === null && unconfirmedDefaultsLoad !== null
      ? rowLoadFailure(
          unconfirmedDefaultsLoad,
          { run: retryDefaultsLoad, running: retryingDefaultsLoad },
          'approval-defaults-load',
        )
      : null;

  return (
    <SettingsPage title="Permissions" dataTestId="settings-approvals-section">
      <DesktopBotModeSettings />
      <SettingsSection>
        <DesktopErrorBanner
          errorSource="approval-defaults-error"
          className=""
          error={defaultsError?.error}
          {...(defaultsError?.details === undefined
            ? {}
            : { details: defaultsError.details })}
          onDismiss={(): void => setDefaultsError(null)}
          testId="approval-defaults-error"
        />
        <ErrorBanner
          errorSource="app-advisor-tab-project-agent-access-save"
          className=""
          error={orchestratorAccess.error}
        />
        <SettingsGroup>
          <SettingsRow
            label="Default permission mode"
            htmlFor={DEFAULT_MODE_SELECT_ID}
            description={
              defaultsLoadFailure === null ? (
                'New chats start in this mode. Change it for one chat in the composer.'
              ) : (
                <SettingsRowFailureText failure={defaultsLoadFailure} />
              )
            }
            dataTestId="settings-permissions-default-mode"
            control={
              <>
                {defaultsLoadFailure === null ? null : (
                  <SettingsRowFailureActions failure={defaultsLoadFailure} />
                )}
                <SettingsSelect
                  id={DEFAULT_MODE_SELECT_ID}
                  data-testid="approval-default-mode"
                  options={APPROVAL_MODE_OPTIONS.map((option) => ({
                    value: option.mode,
                    label: option.label,
                  }))}
                  value={
                    defaults === null ? null : widestApprovalDefault(defaults)
                  }
                  placeholder=""
                  disabled={defaults === null || refreshingDefaults}
                  busy={refreshingDefaults}
                  onValueChange={(next): void =>
                    handleDefaultChange(parseApprovalMode(next))
                  }
                />
              </>
            }
          />
          {orchestratorAccess.loaded ? (
            <AppAdvisorProjectAgentAccessControl
              subject={botsEnabled ? 'bots' : 'orchestrator'}
              value={orchestratorAccess.value}
              ownerOptions={ownerOptions}
              onChange={orchestratorAccess.onChange}
              disabled={orchestratorAccess.refreshing}
              saving={orchestratorAccess.saving}
            />
          ) : orchestratorAccess.loadFailure === null ? null : (
            <SettingsRow
              label={projectAgentAccessLabel(
                botsEnabled ? 'bots' : 'orchestrator',
              )}
              description={
                <SettingsRowFailureText
                  failure={orchestratorAccess.loadFailure}
                />
              }
              control={
                <SettingsRowFailureActions
                  failure={orchestratorAccess.loadFailure}
                />
              }
              dataTestId="app-advisor-project-agent-access"
            />
          )}
        </SettingsGroup>
      </SettingsSection>

      {botAlwaysAllowShown ? (
        <SettingsSection title="Bots">
          <SettingsGroup>
            <DesktopBotAlwaysAllowSetting />
          </SettingsGroup>
        </SettingsSection>
      ) : null}

      <DesktopBotRulesSection />

      <SettingsSection
        title="Rules"
        description="Always allow or deny a tool, command, file, or host."
      >
        <DesktopErrorBanner
          errorSource="approval-global-rules-error"
          className=""
          error={globalRulesError?.error}
          {...(globalRulesError?.details === undefined
            ? {}
            : { details: globalRulesError.details })}
          testId="approval-global-rules-error"
        />
        <SettingsGroup dataTestId="approval-rules-table">
          <RuleRows
            scope="global"
            rules={globalRules}
            onRemove={removeGlobalRule}
            onAdd={addGlobalRule}
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection
        title="Project rules"
        description="Always allow or deny something in one project."
      >
        {workspaces.length === 0 ? (
          <SettingsGroup>
            <SettingsRow label="No projects yet" />
          </SettingsGroup>
        ) : (
          <>
            <DesktopErrorBanner
              errorSource="approval-project-rules-error"
              className=""
              error={projectRulesError?.error}
              {...(projectRulesError?.details === undefined
                ? {}
                : { details: projectRulesError.details })}
              testId="approval-project-rules-error"
            />
            <SettingsGroup dataTestId="approval-project-rules-table">
              <SettingsRow
                label="Project"
                htmlFor={PROJECT_SELECT_ID}
                control={
                  <SettingsSelect
                    id={PROJECT_SELECT_ID}
                    data-testid="approval-project-workspace"
                    options={workspaces.map((workspace) => ({
                      value: workspace.id,
                      label: workspace.name,
                    }))}
                    value={selectedWorkspaceId}
                    onValueChange={setSelectedWorkspaceId}
                    replayPrivacy={{
                      maskClassName: POSTHOG_REPLAY_MASK_CLASS,
                    }}
                  />
                }
              />
              <RuleRows
                scope="project"
                rules={projectRules}
                loading={projectRulesLoading}
                disabled={!selectedWorkspaceId}
                onRemove={removeProjectRule}
                onAdd={addProjectRule}
              />
            </SettingsGroup>
          </>
        )}
      </SettingsSection>
      <LedgerAgentRecordingSection />
    </SettingsPage>
  );
}
