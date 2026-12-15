import { LedgerAgentRecordingSection } from './LedgerAgentRecordingSection';
import { DesktopBotModeSettings } from './DesktopBotModeSettings';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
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

/** Where a rule came from, after its kind; rules added here say nothing. */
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

/** The origin of a site the user typed, or null when it is not a web URL. */
function uploadOrigin(value: string): string | null {
  const trimmed = value.trim();
  // Typed text that isn't a URL is an expected outcome, not a failure.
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

/** Least to most permissive, the order main ranks the modes in. */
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

/**
 * The mode the one control shows. A host on this release keeps every surface
 * on one mode. A paired computer on an older release keeps a default per
 * surface, so they can differ: the widest is shown, and the control never
 * reads stricter than a kind of chat that computer still starts wider.
 */
function widestApprovalDefault(defaults: ApprovalDefaults): ApprovalMode {
  let widest = defaults.worktree;
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    const mode = defaults[surface];
    if (isWiderApprovalMode(mode, widest)) widest = mode;
  }
  return widest;
}

/**
 * A choice of `mode`, judged on the defaults the control showed when it was
 * made. `widens`: the mode is wider than the widest of them, so the person
 * asked for more.
 */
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

/**
 * Whether a choice is asked for on a surface that is on `current`. A host on
 * this release reports every surface on one mode. A paired computer on an
 * older release can report surfaces that differ, and applies each request to
 * the surface it names. There a choice that does not widen goes only to the
 * surfaces it tightens: sent to a stricter one, it would let new chats of
 * that kind do more without asking than they do now, which the person never
 * chose. A choice that widens is the person asking for more, and goes to
 * every surface that is not on the mode yet.
 */
function approvalDefaultChoiceApplies(
  choice: ApprovalDefaultChoice,
  current: ApprovalMode,
): boolean {
  return choice.widens
    ? current !== choice.mode
    : isWiderApprovalMode(current, choice.mode);
}

/** The surfaces a choice changes, for the mode shown while it is sent. */
function approvalDefaultSurfacesToSet(
  defaults: ApprovalDefaults,
  choice: ApprovalDefaultChoice,
): readonly ApprovalDefaultSurface[] {
  return APPROVAL_DEFAULT_SURFACES.filter((surface) =>
    approvalDefaultChoiceApplies(choice, defaults[surface]),
  );
}

/**
 * The next surface to ask the host for, judged on what the host last said
 * (`host`), or null when the choice is done. `asked` are the surfaces this
 * choice has asked for already; none is asked twice.
 */
function nextApprovalDefaultSurface(
  choice: ApprovalDefaultChoice,
  host: ApprovalDefaults,
  asked: readonly ApprovalDefaultSurface[],
): ApprovalDefaultSurface | null {
  // A surface this choice widened is on another mode again: a newer write
  // reached the host after it. That write stands, and nothing more is raised.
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
  /** What the host last said its defaults are. */
  readonly defaults: ApprovalDefaults;
  /** Its reply to the last request, or null when none was needed. */
  readonly saved: PreferencesData | null;
}

/**
 * The defaults the host has stored, read now; null when it could not say (the
 * read failed, or answered with stand-ins).
 */
function readStoredApprovalDefaults(): Promise<ApprovalDefaults | null> {
  return window.api.loadPreferences().then(
    (reply) => (holdsStoredPreferences(reply) ? reply.approvalDefaults : null),
    (error: unknown) => {
      reportClientAppError(error);
      return null;
    },
  );
}

/**
 * Asks the host for the chosen mode, one request per surface, and resolves
 * with what the host said last; the first failure ends it. Each request is
 * decided on the host's latest word: a read made as the choice's turn comes,
 * then each reply. It is never decided on the defaults this page holds, which
 * can be older than a write made elsewhere, nor on a list drawn up before the
 * first request: another write can reach the host between two requests.
 * Resolves with null, sending nothing more, when the host's stored defaults
 * cannot be read. `onHost` hears each of the host's words.
 *
 * A host on this release applies the first request to every surface (or
 * refuses it, as a wider mode asked for from a paired computer). Its reply
 * shows the mode everywhere, so it gets that one request: a second would set
 * every surface again, over a stricter mode saved from elsewhere meanwhile.
 * A paired computer on an older release applies each request to the surface
 * it names, so it is asked surface by surface.
 *
 * `isLatest` turns false once the person chooses again here. A choice that
 * widens then sends nothing more: the newer choice may be stricter. One that
 * tightens finishes, since nothing it sends can raise a surface.
 */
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

/**
 * The new-rule fields in a dialog, one under the other, as Public profile
 * adds a link: Cancel and Add rule in the footer, and Add rule waits until
 * the fields make a rule.
 */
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
  /** The rules are loading: a placeholder stands in for them. */
  readonly loading?: boolean;
  readonly disabled?: boolean;
}

/**
 * The rules as list rows on the tab, then "Add rule", which opens the
 * new-rule dialog. A repo-managed rule (canopy.json) has
 * no remove button; it is changed in the repo file.
 */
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
                // Command rules quote whole command lines, so the target is
                // blocked from session replay.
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

const PROJECT_AGENT_ACCESS_SAVE_ERROR = `Couldn't save ${ORCHESTRATOR_LABEL} access. Try again.`;

function isSameProjectOwner(
  left: ProjectOwnerContext,
  right: ProjectOwnerContext,
): boolean {
  return left.kind === 'organization'
    ? right.kind === 'organization' &&
        left.organizationId === right.organizationId
    : right.kind === 'personal';
}

/**
 * What the person changed: the mode they chose, the owners they added and
 * the ones they removed. The control hands over a whole value built on the
 * one this page holds; only this difference is theirs.
 */
interface OrchestratorAccessEdit {
  /** Null when the mode was left as it was. */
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

/**
 * The edit made over the value the host has stored. An owner removed from
 * that value elsewhere stays removed, and a mode chosen elsewhere stays,
 * unless the edit itself names them.
 */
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
  /**
   * The read of this showing is still out: the value drawn is the one kept
   * from the showing before, and takes no change until the host has said.
   */
  readonly refreshing: boolean;
  /** The first load failed: there is no saved value to draw or change. */
  readonly loadFailure: SettingsRowFailure | null;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onChange: (next: AppAdvisorProjectAgentAccess) => void;
}

/**
 * Whether code and cowork agents may use Orchestrator (moved here from the
 * Orchestrator tab: it is a permission). Saves the persisted preference and
 * reports its state to App Advisor's view of the UI.
 */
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
  // The loads started here: only the newest one's answer is used.
  const loadRef = useRef(0);
  // While a save is out its reply is the newest value: a load or a broadcast
  // answered meanwhile must not put an older one under the next change.
  const savingRef = useRef(false);

  const load = useCallback((): Promise<void> => {
    const started = loadRef.current + 1;
    loadRef.current = started;
    return window.api
      .loadPreferences({ view: 'persisted' })
      .then((prefs) => {
        if (loadRef.current !== started || savingRef.current) return;
        // Stand-ins are no answer. Shown as a failed load only while no
        // value was ever loaded; a page shown again keeps the value the
        // host gave it.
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
    // Settings keeps this page mounted while another is shown, and runs this
    // again when it comes back. The page heard no broadcast meanwhile, so
    // until this read is answered the value it kept may be out of date.
    let hidden = false;
    setRefreshing(true);
    void load().finally(() => {
      if (!hidden) setRefreshing(false);
    });
    // A value saved from another window is taken as it is announced.
    const unsubscribe =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            if (savingRef.current || !holdsStoredPreferences(preferences))
              return;
            // A load still out was asked before this value was saved.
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
      // The host stores one whole value and has no narrower write, so the
      // value saved is built here: the edit over what the host has stored
      // now, read for this save. Built on the value this page holds, it
      // would put back an owner or a mode that another window changed since.
      // Null: the stored value could not be read, or the save not confirmed.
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
  const workspaces = useMemo(
    () => [
      ...visibleWorkspaces,
      ...[
        { id: APP_ADVISOR_PROJECT_ID, name: ORCHESTRATOR_LABEL },
        { id: PIPELINE_EDITOR_PROJECT_ID, name: 'Workflow editor' },
      ].filter(
        (managed) =>
          !visibleWorkspaces.some((workspace) => workspace.id === managed.id),
      ),
    ],
    [visibleWorkspaces],
  );

  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const ownerOptions = useMemo(
    () => buildAppAdvisorProjectAgentAccessOwnerOptions(organizations),
    [organizations],
  );
  const orchestratorAccess = useOrchestratorAccess();
  // With Bots on, the setting covers every Bot (BOTS-26) and says so.
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botAlwaysAllowShown = useBotAlwaysAllowSettingShown();
  // What the host last said its defaults are (a load, a broadcast, the reply
  // to a change made here), with a change being sent applied on top. Null
  // until the host has said: the control then draws no mode and takes no
  // change, because the modes it holds decide which surfaces a choice is
  // sent to.
  const [defaults, setDefaults] = useState<ApprovalDefaults | null>(null);
  // The host's latest word alone, with no change being sent on top: what the
  // control goes back to when a change sends nothing.
  const hostDefaultsRef = useRef<ApprovalDefaults | null>(null);
  // The load that left `defaults` null; shown only while it is.
  const [unconfirmedDefaultsLoad, setUnconfirmedDefaultsLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retryingDefaultsLoad, setRetryingDefaultsLoad] = useState(false);
  // The read of this showing is still out: the mode drawn is the one kept
  // from the showing before, and the control takes no change until the host
  // has said.
  const [refreshingDefaults, setRefreshingDefaults] = useState(false);
  // Counts what replaces the defaults shown: a broadcast, or a change made
  // here. A reply asked for before the latest of them is out of date.
  const defaultsRevisionRef = useRef(0);
  // The loads of the defaults started here: only the newest one's answer is
  // used.
  const defaultsLoadRef = useRef(0);
  // Changes made here that are still being sent, and the last of them: each
  // waits for the one before, so their per-surface requests never interleave.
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
    // What this load returns is shown unless something newer arrives while
    // it is out. That is judged per load, never from a flag an earlier one
    // left.
    const revision = defaultsRevisionRef.current;
    const isOutOfDate = (): boolean =>
      defaultsLoadRef.current !== started ||
      defaultsRevisionRef.current !== revision;
    return window.api
      .loadPreferences()
      .then((prefs) => {
        if (isOutOfDate()) return;
        // Stand-ins are no answer. A failed load is shown only while the
        // host has confirmed nothing. A page shown again keeps the defaults
        // the host gave it earlier in this window, and its control stays
        // usable: each change reads the stored defaults again before it
        // sends anything.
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
            // The host broadcasts after each per-surface request of a change
            // made here. Those are steps of that change, not newer state: one
            // superseding it would hide a later step's failure and show the
            // mode half applied. The reply to the last step is shown instead.
            if (unsentDefaultChangesRef.current > 0) return;
            defaultsRevisionRef.current += 1;
            setDefaults(preferences.approvalDefaults);
          })
        : undefined;
    // Settings keeps this page mounted while another is shown, and runs this
    // again when it comes back: the page heard no broadcast meanwhile, so it
    // loads again, and the control waits for the answer. Nothing is loaded
    // while a change made here is still being sent: the host could answer
    // between its requests, with the mode half applied. That change's reply,
    // or the reload after its failure, is shown instead.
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
        // The latest read wins: a failure kept from an earlier showing ends.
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
      // A load still out is not used: the next showing loads again.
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
    // Wider or not is judged on the mode the person chose from. Which
    // surfaces get it is judged on what the host has when it is sent.
    const choice = approvalDefaultChoice(defaults, mode);
    const surfaces = approvalDefaultSurfacesToSet(defaults, choice);
    // No surface is wider than the choice, which is then the mode shown.
    if (surfaces.length === 0) return;
    const requestRevision = defaultsRevisionRef.current + 1;
    defaultsRevisionRef.current = requestRevision;
    const next: ApprovalDefaults = { ...defaults };
    for (const surface of surfaces) next[surface] = mode;
    setDefaults(next);
    setDefaultsError(null);
    // Clear send-time defaults immediately so a privileged cached value can
    // never survive a hard flip to Ask while persistence is in flight.
    invalidateApprovalDefaults();
    useChatStore.setState({ approvalDefaultsCache: {} });
    // Send only the chosen mode. `savePreferences({ approvalDefaults: next })`
    // would persist a snapshot built when this tab loaded, over whatever was
    // saved since (CAN-3055). The main handler merges inside the preferences
    // write queue.
    // Until the last request is answered, broadcasts are not shown (see the
    // sync listener): the mode chosen above stays on screen.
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
    // A failed change reaches its handlers below; the next one still runs.
    lastDefaultChangeRef.current = Promise.allSettled([sent]);
    void sent
      .finally(() => {
        unsentDefaultChangesRef.current -= 1;
      })
      .then((result) => {
        if (defaultsRevisionRef.current !== requestRevision) return;
        // The newest the host has said: a write from elsewhere announced
        // after the last reply is newer than that reply. With no result the
        // host's stored defaults could not be read, and the control goes
        // back to the last ones it confirmed.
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
            // Main writes its own sentence when it refuses the change, such
            // as a wider mode asked for from a paired computer.
            inlineFailureWithMainSentence(appError, DEFAULT_MODE_SAVE_FAILED),
          );
        // The change may have reached some surfaces and not others. Unless
        // the host says which, nothing shown is confirmed now.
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

  // The first load is out: the page waits for it, as before.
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
      {/* Bot modes (CAN-10158): how much your Bots do on their own. */}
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
                  // With no mode from the host the dropdown is empty, where
                  // it would otherwise draw its first option as the value.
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
              layout="settings-rows"
              subject={botsEnabled ? 'bots' : 'orchestrator'}
              value={orchestratorAccess.value}
              ownerOptions={ownerOptions}
              onChange={orchestratorAccess.onChange}
              disabled={orchestratorAccess.refreshing}
              saving={orchestratorAccess.saving}
            />
          ) : orchestratorAccess.loadFailure === null ? null : (
            <SettingsRow
              // The label the control gives this row once it has a value.
              label={`${ORCHESTRATOR_LABEL} access`}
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

      {/* Project rules stay here until Project settings can edit them (the
          blueprint moves them there). */}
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
            {/* The project picker is the group's first row: the rules
                under it belong to the project it names. */}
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
                    // Project names are the user's own; mask the label text.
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
      {/* Whether agents may write to the Feed: a permission like the rest. */}
      <LedgerAgentRecordingSection />
    </SettingsPage>
  );
}
