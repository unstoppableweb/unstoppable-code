'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Badge,
  Button,
  CenteredLoadingSpinner,
  ChoiceField,
  DialogModal,
  ErrorBanner,
  Fact,
  FactList,
  FormField,
  Heading,
  Notice,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsRowsGroup,
  SettingsSelect,
  Surface,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  Copy,
  TrashIcon,
  Workflow,
} from '@canopy/ui-shared/icons/AppIcons';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  DEFAULT_WORKFLOW_WEBHOOK_QUEUE_POLICY,
  WORKFLOW_WEBHOOK_LIMITS,
  workflowWebhookRunsPath,
  type WorkflowWebhookCatalog,
  type WorkflowWebhookCatalogWorkflow,
  type WorkflowWebhookDestination,
  type WorkflowWebhookInputDef,
  type WorkflowWebhookInputValue,
  type WorkflowWebhookOutputMapping,
  type WorkflowWebhookQueuePolicy,
} from '@canopy/protocol/workflow-webhooks';
import type {
  WorkflowWebhookBindingView,
  WorkflowWebhookRecentRun,
  WorkflowWebhookToken,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import { WEBHOOK_TOKEN_NAME_MAX } from '@canopy/protocol/settings/account-webhook-tokens';
import {
  SettingsConfirmDialog,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import { withPrivacyClass } from '../account/privacy-class';
import { MESSAGING_THIS_COMPUTER_OPTION_LABEL } from '../messaging/messaging-apps-copy';
import { webhookLastUsedText } from './webhook-copy';
import type { WorkflowWebhooksController } from './use-workflow-webhooks';
import {
  BROWSER_USE_SITES_FALLBACK,
  BROWSER_USE_TITLE,
  APPROVE_REVISION_LABEL,
  BACK_LABEL,
  BACK_TO_SETTINGS_LABEL,
  BACK_TO_WORKFLOW_LABEL,
  BINDING_NAME_HELP,
  BINDING_NAME_LABEL,
  BUSY_HELP,
  BUSY_LABEL,
  CANCEL_LABEL,
  CHANGES_CONSENT,
  CHANGES_PENDING_FACT,
  CHANGES_RUNNING_FACT,
  CHANGES_TEXT,
  CHANGES_TITLE,
  COMPUTER_HELP,
  COMPUTER_LABEL,
  CONSENT_HELP,
  CONSENT_LABEL,
  CONTINUE_LABEL,
  CREATE_TOKEN_LABEL,
  CREATE_TOKEN_SECTION,
  CREATE_TOKEN_TEXT,
  CREATE_TOKEN_TITLE,
  DEADLINE_HELP,
  DEADLINE_LABEL,
  DESTINATION_LABEL,
  DISABLE_DETAIL,
  DISABLE_FOOTNOTE,
  DISABLE_LABEL,
  DISABLE_TEXT,
  DISABLE_TITLE,
  DISABLING_LABEL,
  DONE_LABEL,
  ENABLED_TEXT,
  ENABLED_TITLE,
  ENABLE_LABEL,
  ENABLING_LABEL,
  EXAMPLE_REQUEST_LABEL,
  FINISH_SETUP_LABEL,
  INELIGIBLE_TEXT,
  INPUTS_NONE_TEXT,
  INPUTS_TEXT,
  INPUTS_TITLE,
  INPUT_FIXED_HELP,
  INPUT_RETAINED_HELP,
  INPUT_SOURCE_DEFAULT,
  INPUT_SOURCE_FIXED,
  INPUT_SOURCE_LABEL,
  INPUT_SOURCE_REQUEST,
  MANAGE_TITLE,
  MANAGE_TOKENS_LABEL,
  OFFLINE_LABEL,
  OPEN_RUN_LABEL,
  PROJECT_LABEL,
  RECENT_RUNS_TITLE,
  RESULTS_MATRIX_TEXT,
  RESULTS_NONE_TEXT,
  RESULTS_TEXT,
  RESULTS_TITLE,
  RESULT_DECODE_LABEL,
  REVIEW_AGAIN_NOTE,
  REVIEW_AND_ENABLE_LABEL,
  REVIEW_CHANGES_LABEL,
  TASK_LABEL,
  TOKENS_NONE_TEXT,
  TOKENS_TEXT,
  TOKENS_TITLE,
  TOKEN_CREATED_CONTRACT,
  TOKEN_CREATED_TEXT,
  TOKEN_CREATED_TITLE,
  TOKEN_NAME_HELP,
  TOKEN_NAME_LABEL,
  WORKFLOW_FIXED_HELP,
  WORKFLOW_HELP,
  WORKFLOW_LABEL,
  WORKFLOW_WEBHOOK_STEPS,
  WORKFLOW_WEBHOOK_WIZARD_TITLE,
  behaviorSummary,
  bindingStateLabel,
  bindingStateNote,
  bindingStateTone,
  busyText,
  computerRefusalText,
  deadlineText,
  destinationKindLabel,
  offlineText,
  publishRefusalText,
  runStateLabel,
  sampleInputValue,
  workflowWebhookCurlExample,
  workflowWebhookStepTitle,
} from './workflow-webhook-copy';

export type WorkflowWebhookDialogTarget =
  | {
      readonly kind: 'create';
      readonly workflow?: {
        readonly key: string;
        readonly name: string;
      };
    }
  | { readonly kind: 'manage'; readonly bindingId: string };

export interface WorkflowWebhookDialogProps {
  readonly controller: WorkflowWebhooksController;
  readonly target: WorkflowWebhookDialogTarget;
  readonly returnTo: 'settings' | 'workflow';
  readonly thisDeviceId: string | null;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly onOpenRun?: (run: WorkflowWebhookRecentRun) => void;
  readonly onClose: () => void;
}

type InputMode = 'request' | 'fixed' | 'default' | 'retained';

interface OutputDraft {
  readonly selected: boolean;
  readonly name: string;
  readonly decode: 'string' | 'json';
  readonly required: boolean;
}

interface Draft {
  readonly publicationKey: string;
  readonly bindingId: string | null;
  readonly name: string;
  readonly remoteId: string | null;
  readonly workflowKey: string | null;
  readonly destinationKind: WorkflowWebhookDestination['kind'] | null;
  readonly projectId: string | null;
  readonly taskId: string | null;
  readonly inputModes: Readonly<Record<string, InputMode>>;
  readonly fixedText: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, OutputDraft>>;
  readonly queue: WorkflowWebhookQueuePolicy;
  readonly consent: boolean;
}

type View =
  | { readonly kind: 'wizard'; readonly step: number }
  | { readonly kind: 'enabled'; readonly bindingId: string }
  | {
      readonly kind: 'token-created';
      readonly bindingId: string;
      readonly name: string;
      readonly secret: string;
    }
  | { readonly kind: 'manage'; readonly bindingId: string }
  | { readonly kind: 'tokens'; readonly bindingId: string }
  | { readonly kind: 'create-token'; readonly bindingId: string }
  | { readonly kind: 'changes'; readonly bindingId: string }
  | { readonly kind: 'disable'; readonly bindingId: string }
  | {
      readonly kind: 'revoke';
      readonly bindingId: string;
      readonly token: WorkflowWebhookToken;
    };

type CatalogState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly remoteId: string }
  | {
      readonly kind: 'ready';
      readonly remoteId: string;
      readonly catalog: WorkflowWebhookCatalog;
    }
  | {
      readonly kind: 'refused';
      readonly remoteId: string;
      readonly text: string;
    };

function newKey(): string {
  return globalThis.crypto.randomUUID();
}

const OUTPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

function outputKey(jobId: string, output: string): string {
  return `${jobId}.${output}`;
}

function exportName(output: string): string {
  const cleaned = output.replace(/[^A-Za-z0-9_-]/g, '_');
  return OUTPUT_NAME_PATTERN.test(cleaned)
    ? cleaned
    : `result_${cleaned}`.slice(0, 64);
}

function emptyDraft(workflowKey: string | null): Draft {
  return {
    publicationKey: newKey(),
    bindingId: null,
    name: '',
    remoteId: null,
    workflowKey,
    destinationKind: null,
    projectId: null,
    taskId: null,
    inputModes: {},
    fixedText: {},
    outputs: {},
    queue: DEFAULT_WORKFLOW_WEBHOOK_QUEUE_POLICY,
    consent: false,
  };
}

function draftFromBinding(
  binding: WorkflowWebhookBindingView,
  publicationKey: string,
): Draft {
  const destination = binding.destination.value;
  const inputModes: Record<string, InputMode> = {};
  for (const name of Object.keys(binding.exposedInputs))
    inputModes[name] = 'request';
  for (const name of binding.fixedInputNames) inputModes[name] = 'retained';
  const outputs: Record<string, OutputDraft> = {};
  for (const [name, selector] of Object.entries(binding.outputs))
    outputs[outputKey(selector.jobId, selector.output)] = {
      selected: true,
      name,
      decode: selector.decode,
      required: selector.required,
    };
  return {
    publicationKey,
    bindingId: binding.bindingId,
    name: binding.name,
    remoteId: binding.computer.remoteId,
    workflowKey: binding.workflow.key,
    destinationKind: destination.kind,
    projectId: destination.kind === 'global' ? null : destination.projectId,
    taskId: destination.kind === 'task' ? destination.taskId : null,
    inputModes,
    fixedText: {},
    outputs,
    queue: binding.queue,
    consent: false,
  };
}

function parseFixed(
  definition: WorkflowWebhookInputDef,
  text: string,
):
  | { readonly ok: true; readonly value: WorkflowWebhookInputValue }
  | { readonly ok: false } {
  switch (definition.type) {
    case 'string':
    case 'choice':
      if (text === '') return { ok: false };
      if (
        definition.type === 'choice' &&
        !(definition.options ?? []).includes(text)
      )
        return { ok: false };
      return { ok: true, value: text };
    case 'boolean':
      return text === 'true' || text === 'false'
        ? { ok: true, value: text === 'true' }
        : { ok: false };
    case 'number': {
      const value = Number(text.trim());
      if (text.trim() === '' || !Number.isFinite(value)) return { ok: false };
      if (definition.min !== undefined && value < definition.min)
        return { ok: false };
      if (definition.max !== undefined && value > definition.max)
        return { ok: false };
      return { ok: true, value };
    }
    case 'json':
      try {
        const parsed: unknown = JSON.parse(text);
        return isInputValue(parsed)
          ? { ok: true, value: parsed }
          : { ok: false };
      } catch {
        return { ok: false };
      }
  }
}

function isInputValue(value: unknown): value is WorkflowWebhookInputValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isInputValue);
  if (typeof value === 'object')
    return Object.values(value).every(isInputValue);
  return false;
}

function typeLabel(definition: WorkflowWebhookInputDef): string {
  switch (definition.type) {
    case 'string':
      return 'text';
    case 'json':
      return 'JSON';
    default:
      return definition.type;
  }
}

function destinationOf(draft: Draft): WorkflowWebhookDestination | null {
  switch (draft.destinationKind) {
    case 'global':
      return { kind: 'global' };
    case 'project':
      return draft.projectId === null
        ? null
        : { kind: 'project', projectId: draft.projectId };
    case 'task':
      return draft.projectId === null || draft.taskId === null
        ? null
        : { kind: 'task', projectId: draft.projectId, taskId: draft.taskId };
    case null:
      return null;
  }
}

function allowedDestinations(
  workflow: WorkflowWebhookCatalogWorkflow,
): readonly WorkflowWebhookDestination['kind'][] {
  const kinds: WorkflowWebhookDestination['kind'][] = [];
  if (workflow.scopes.includes('directory')) kinds.push('project');
  if (workflow.scopes.includes('worktree')) kinds.push('task');
  if (workflow.scopes.includes('global') && workflow.ref.source === 'user')
    kinds.push('global');
  return kinds;
}

function destinationLabel(
  draft: Draft,
  catalog: WorkflowWebhookCatalog | null,
): string {
  const project = catalog?.projects.find(
    (each) => each.projectId === draft.projectId,
  );
  const task = project?.tasks.find((each) => each.taskId === draft.taskId);
  switch (draft.destinationKind) {
    case 'global':
      return destinationKindLabel('global');
    case 'project':
      return `${destinationKindLabel('project')} · ${project?.name ?? ''}`;
    case 'task':
      return `${project?.name ?? ''} / ${task?.name ?? ''}`;
    case null:
      return '';
  }
}

const DEADLINE_OPTIONS = [
  { value: String(10 * 60_000), label: '10 minutes' },
  { value: String(60 * 60_000), label: '1 hour' },
  { value: String(6 * 60 * 60_000), label: '6 hours' },
  {
    value: String(WORKFLOW_WEBHOOK_LIMITS.queueDeadlineMaxMs),
    label: '24 hours',
  },
] as const;

function Stepper({ step }: { readonly step: number }): JSX.Element {
  return (
    <ol
      aria-label="Setup steps"
      className="flex flex-wrap items-center gap-3 text-xs"
      data-testid="workflow-webhook-steps"
    >
      {WORKFLOW_WEBHOOK_STEPS.map((label, index) => (
        <li
          key={label}
          aria-current={index === step ? 'step' : undefined}
          className={`flex items-center gap-1.5 ${index === step ? 'fg-primary font-medium' : 'fg-secondary'}`}
        >
          {index < step ? (
            <CheckIcon size={14} aria-hidden="true" />
          ) : (
            <span aria-hidden="true">{index + 1}</span>
          )}
          {label}
        </li>
      ))}
    </ol>
  );
}

function Section({
  title,
  text,
  children,
}: {
  readonly title: string;
  readonly text?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Heading level={3} variant="label">
          {title}
        </Heading>
        {text === undefined ? null : (
          <p className="text-xs text-pretty fg-secondary">{text}</p>
        )}
      </div>
      {children}
    </section>
  );
}

function computerOptions(
  computers: readonly {
    readonly remoteId: string;
    readonly name: string;
    readonly online: boolean;
    readonly deviceId?: string | null;
  }[],
  thisDeviceId: string | null,
): readonly { value: string; label: string; disabled: boolean }[] {
  return [...computers]
    .sort((a, b) => Number(b.online) - Number(a.online))
    .map((computer) => {
      const here =
        thisDeviceId !== null &&
        computer.deviceId !== undefined &&
        computer.deviceId === thisDeviceId;
      const name = here
        ? `${MESSAGING_THIS_COMPUTER_OPTION_LABEL} (${computer.name})`
        : computer.name;
      return {
        value: computer.remoteId,
        label: computer.online ? `${name} · online` : `${name} · offline`,
        disabled: !computer.online,
      };
    });
}

function ComputerName({
  children,
}: {
  readonly children: string;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  return <span className={privacy.maskClassName || undefined}>{children}</span>;
}

export function WorkflowWebhookDialog({
  controller,
  target,
  returnTo,
  thisDeviceId,
  restoreFocusRef,
  onOpenRun,
  onClose,
}: WorkflowWebhookDialogProps): JSX.Element | null {
  const host = useSettingsHost();
  const privacy = useSettingsPrivacy();
  const fixedWorkflow = target.kind === 'create' ? target.workflow : undefined;
  const [view, setView] = useState<View>(() =>
    target.kind === 'create'
      ? { kind: 'wizard', step: 0 }
      : { kind: 'manage', bindingId: target.bindingId },
  );
  const [draft, setDraft] = useState<Draft>(() =>
    emptyDraft(fixedWorkflow?.key ?? null),
  );
  const [catalog, setCatalog] = useState<CatalogState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState('');
  const [copied, setCopied] = useState(false);
  const nameId = useId();
  const tokenNameId = useId();
  const computers = useMemo(
    () => controller.data?.computers ?? [],
    [controller.data],
  );
  const options = useMemo(
    () => computerOptions(computers, thisDeviceId),
    [computers, thisDeviceId],
  );

  useEffect(() => {
    if (draft.remoteId !== null || view.kind !== 'wizard') return;
    const here = computers.find(
      (computer) =>
        thisDeviceId !== null &&
        computer.deviceId === thisDeviceId &&
        computer.online,
    );
    const first = options.find((option) => !option.disabled);
    const remoteId = here?.remoteId ?? first?.value ?? null;
    if (remoteId !== null) setDraft((current) => ({ ...current, remoteId }));
  }, [computers, draft.remoteId, options, thisDeviceId, view.kind]);

  const { readCatalog } = controller;
  const catalogFor = draft.remoteId;
  const wantsCatalog = view.kind === 'wizard' || view.kind === 'changes';
  useEffect(() => {
    if (!wantsCatalog || catalogFor === null) return;
    let stale = false;
    setCatalog({ kind: 'loading', remoteId: catalogFor });
    void readCatalog(catalogFor).then((result) => {
      if (stale) return;
      if (result === null)
        setCatalog({
          kind: 'refused',
          remoteId: catalogFor,
          text: computerRefusalText('computer_unreachable'),
        });
      else if (result.ok)
        setCatalog({
          kind: 'ready',
          remoteId: catalogFor,
          catalog: result.catalog,
        });
      else
        setCatalog({
          kind: 'refused',
          remoteId: catalogFor,
          text: computerRefusalText(result.reason),
        });
    });
    return (): void => {
      stale = true;
    };
  }, [catalogFor, readCatalog, wantsCatalog]);

  const readyCatalog =
    catalog.kind === 'ready' && catalog.remoteId === draft.remoteId
      ? catalog.catalog
      : null;
  const workflow =
    readyCatalog?.workflows.find((each) => each.key === draft.workflowKey) ??
    null;

  const seededFor = useRef<string | null>(null);
  useEffect(() => {
    if (workflow === null) return;
    const seedKey = `${draft.remoteId ?? ''}|${workflow.key}`;
    if (seededFor.current === seedKey) return;
    seededFor.current = seedKey;
    setDraft((current) => {
      const allowed = allowedDestinations(workflow);
      const inputModes: Record<string, InputMode> = {};
      for (const [name, definition] of Object.entries(workflow.inputs))
        inputModes[name] =
          current.inputModes[name] ??
          (definition.hasDefault ? 'default' : 'request');
      const outputs: Record<string, OutputDraft> = { ...current.outputs };
      for (const output of workflow.outputs) {
        const key = outputKey(output.jobId, output.output);
        if (outputs[key] === undefined && !output.matrix)
          outputs[key] = {
            selected: false,
            name: exportName(output.output),
            decode: 'string',
            required: true,
          };
      }
      const destinationKind =
        current.destinationKind !== null &&
        allowed.includes(current.destinationKind)
          ? current.destinationKind
          : (allowed[0] ?? null);
      const projectId =
        workflow.ref.source === 'project'
          ? workflow.ref.projectId
          : current.projectId;
      return {
        ...current,
        name:
          current.name === ''
            ? workflow.name.slice(0, WORKFLOW_WEBHOOK_LIMITS.nameMax)
            : current.name,
        inputModes,
        outputs,
        destinationKind,
        projectId,
      };
    });
  }, [draft.remoteId, workflow]);

  const close = (): void => {
    controller.clearActionError();
    onClose();
  };

  const backLabel =
    returnTo === 'workflow' ? BACK_TO_WORKFLOW_LABEL : BACK_TO_SETTINGS_LABEL;

  const stepError = (step: number): string | null => {
    if (step === 0) {
      if (draft.name.trim() === '') return 'Enter a binding name.';
      if (draft.remoteId === null) return 'Choose a computer.';
      if (catalog.kind === 'refused') return catalog.text;
      if (workflow === null)
        return fixedWorkflow !== undefined && readyCatalog !== null
          ? "This workflow isn't saved on that computer."
          : 'Choose a workflow.';
      if (!workflow.eligible)
        return INELIGIBLE_TEXT[workflow.ineligibleReason ?? 'read_only'] ?? '';
      if (destinationOf(draft) === null) return 'Choose where it runs.';
      return null;
    }
    if (step === 1 && workflow !== null) {
      for (const [name, definition] of Object.entries(workflow.inputs)) {
        const mode = draft.inputModes[name] ?? 'default';
        if (mode === 'fixed') {
          if (!parseFixed(definition, draft.fixedText[name] ?? '').ok)
            return `Enter a valid fixed value for "${name}".`;
        } else if (
          mode === 'default' &&
          definition.required &&
          !definition.hasDefault
        ) {
          return `"${name}" is required. Take it from the request or fix it.`;
        }
      }
      const names = Object.values(draft.outputs)
        .filter((output) => output.selected)
        .map((output) => output.name);
      if (names.some((name) => !OUTPUT_NAME_PATTERN.test(name)))
        return 'Result names use letters, digits, underscores and hyphens.';
      if (new Set(names).size !== names.length)
        return 'Give each returned result its own name.';
      if (names.length > WORKFLOW_WEBHOOK_LIMITS.maxOutputs)
        return `Return at most ${String(WORKFLOW_WEBHOOK_LIMITS.maxOutputs)} results.`;
    }
    return null;
  };

  const buildPublish = (): {
    readonly config: {
      readonly name: string;
      readonly workflow: WorkflowWebhookCatalogWorkflow['ref'];
      readonly destination: WorkflowWebhookDestination;
      readonly inputs: {
        readonly exposed: string[];
        readonly fixed: Record<string, WorkflowWebhookInputValue>;
      };
      readonly outputs: WorkflowWebhookOutputMapping;
      readonly queue: WorkflowWebhookQueuePolicy;
    };
    readonly retainedFixed: string[];
    readonly definitionRevision: string;
  } | null => {
    const destination = destinationOf(draft);
    if (workflow === null || destination === null) return null;
    const exposed: string[] = [];
    const fixed: Record<string, WorkflowWebhookInputValue> = {};
    const retainedFixed: string[] = [];
    for (const [name, definition] of Object.entries(workflow.inputs)) {
      const mode = draft.inputModes[name] ?? 'default';
      if (mode === 'request') exposed.push(name);
      else if (mode === 'retained') retainedFixed.push(name);
      else if (mode === 'fixed') {
        const parsed = parseFixed(definition, draft.fixedText[name] ?? '');
        if (!parsed.ok) return null;
        fixed[name] = parsed.value;
      }
    }
    const outputs: WorkflowWebhookOutputMapping = {};
    for (const [key, output] of Object.entries(draft.outputs)) {
      if (!output.selected) continue;
      const declared = workflow.outputs.find(
        (each) => outputKey(each.jobId, each.output) === key,
      );
      if (declared === undefined || declared.matrix) continue;
      outputs[output.name] = {
        jobId: declared.jobId,
        output: declared.output,
        decode: output.decode,
        required: output.required,
      };
    }
    return {
      config: {
        name: draft.name.trim(),
        workflow: workflow.ref,
        destination,
        inputs: { exposed, fixed },
        outputs,
        queue: draft.queue,
      },
      retainedFixed,
      definitionRevision: workflow.definitionRevision,
    };
  };

  const enable = (): void => {
    const built = buildPublish();
    if (built === null || draft.remoteId === null || !draft.consent) return;
    setError(null);
    void controller
      .publish({
        publicationKey: draft.publicationKey,
        ...(draft.bindingId === null ? {} : { bindingId: draft.bindingId }),
        remoteId: draft.remoteId,
        definitionRevision: built.definitionRevision,
        config: built.config,
        retainedFixed: built.retainedFixed,
        consent: true,
      })
      .then((result) => {
        if (result === null) return;
        if (result.ok) {
          setTokenName('');
          setView({ kind: 'enabled', bindingId: result.binding.bindingId });
          return;
        }
        if (result.bindingId !== null && draft.bindingId === null)
          setDraft((current) => ({ ...current, bindingId: result.bindingId }));
        setError(publishRefusalText(result.reason, result.message));
      });
  };

  const createToken = (bindingId: string): void => {
    const name = tokenName.trim();
    if (name === '') {
      setError('Enter a token name.');
      return;
    }
    setError(null);
    void controller.createToken({ bindingId, name }).then((result) => {
      if (result === null) return;
      if (result.ok)
        setView({
          kind: 'token-created',
          bindingId,
          name: result.token.name,
          secret: result.secret,
        });
      else
        setError(
          result.reason === 'too_many_tokens'
            ? `A binding can hold ${String(WORKFLOW_WEBHOOK_LIMITS.tokensPerBindingMax)} tokens. Revoke one to create another.`
            : result.reason === 'binding_not_enabled'
              ? 'Enable this binding before creating a token for it.'
              : 'That binding no longer exists.',
        );
    });
  };

  const openWizardFrom = (
    binding: WorkflowWebhookBindingView,
    step: number,
    publicationKey: string,
  ): void => {
    seededFor.current = null;
    setDraft(draftFromBinding(binding, publicationKey));
    setError(null);
    setView({ kind: 'wizard', step });
  };

  const actionError = error ?? controller.actionError?.copy ?? null;
  const errorBanner =
    actionError === null ? null : (
      <ErrorBanner
        errorSource="workflow-webhook"
        className=""
        error={actionError}
      />
    );

  if (view.kind === 'wizard') {
    const step = view.step;
    const blocked = stepError(step);
    const last = step === WORKFLOW_WEBHOOK_STEPS.length - 1;
    return (
      <DialogModal
        title={WORKFLOW_WEBHOOK_WIZARD_TITLE}
        subtitle={workflowWebhookStepTitle(step, fixedWorkflow !== undefined)}
        maxWidth="lg"
        onClose={close}
        dataTestId="workflow-webhook-wizard"
        {...(restoreFocusRef === undefined ? {} : { restoreFocusRef })}
        footer={
          <>
            <Button
              size="compact"
              onClick={() => {
                setError(null);
                if (step === 0) close();
                else setView({ kind: 'wizard', step: step - 1 });
              }}
              data-testid="workflow-webhook-back"
            >
              {step === 0 ? CANCEL_LABEL : BACK_LABEL}
            </Button>
            {last ? (
              <Button
                size="compact"
                variant="primary"
                disabled={!draft.consent || blocked !== null}
                loading={controller.publishing}
                loadingLabel={ENABLING_LABEL}
                onClick={enable}
                data-testid="workflow-webhook-enable"
              >
                {ENABLE_LABEL}
              </Button>
            ) : (
              <Button
                size="compact"
                variant="primary"
                onClick={() => {
                  if (blocked !== null) {
                    setError(blocked);
                    return;
                  }
                  setError(null);
                  setView({ kind: 'wizard', step: step + 1 });
                }}
                data-testid="workflow-webhook-continue"
              >
                {CONTINUE_LABEL}
              </Button>
            )}
          </>
        }
      >
        <div className="flex flex-col gap-5">
          <Stepper step={step} />
          {step === 0 ? (
            <WorkflowStep
              draft={draft}
              setDraft={setDraft}
              nameId={nameId}
              options={options}
              catalog={catalog}
              readyCatalog={readyCatalog}
              workflow={workflow}
              fixedWorkflow={fixedWorkflow}
              locked={draft.bindingId !== null}
            />
          ) : null}
          {step === 1 && workflow !== null ? (
            <ContractStep
              draft={draft}
              setDraft={setDraft}
              workflow={workflow}
            />
          ) : null}
          {step === 2 ? (
            <BehaviorStep draft={draft} setDraft={setDraft} />
          ) : null}
          {step === 3 && workflow !== null ? (
            <ReviewStep
              draft={draft}
              setDraft={setDraft}
              workflow={workflow}
              computerLabel={
                options.find((option) => option.value === draft.remoteId)
                  ?.label ?? ''
              }
              computerName={
                computers.find(
                  (computer) => computer.remoteId === draft.remoteId,
                )?.name ?? ''
              }
              destination={destinationLabel(draft, readyCatalog)}
            />
          ) : null}
          {errorBanner}
        </div>
      </DialogModal>
    );
  }

  const bindingId = view.bindingId;
  const binding = controller.binding(bindingId);
  if (binding === null) {
    return (
      <DialogModal
        title={MANAGE_TITLE}
        maxWidth="sm"
        onClose={close}
        dataTestId="workflow-webhook-missing"
        {...(restoreFocusRef === undefined ? {} : { restoreFocusRef })}
        footer={
          <Button size="compact" variant="primary" onClick={close}>
            {DONE_LABEL}
          </Button>
        }
      >
        {controller.data === null ? (
          <CenteredLoadingSpinner spacing="section" />
        ) : (
          <p className="text-s fg-secondary">That binding no longer exists.</p>
        )}
      </DialogModal>
    );
  }

  const runsUrl = `${host.webOrigin()}${workflowWebhookRunsPath(binding.bindingId)}`;

  if (view.kind === 'enabled') {
    return (
      <DialogModal
        title={ENABLED_TITLE}
        subtitle={ENABLED_TEXT}
        maxWidth="md"
        onClose={close}
        dataTestId="workflow-webhook-enabled"
        {...(restoreFocusRef === undefined ? {} : { restoreFocusRef })}
        footer={
          <>
            <Button
              size="compact"
              onClick={close}
              data-testid="workflow-webhook-enabled-back"
            >
              {backLabel}
            </Button>
            <Button
              size="compact"
              variant="primary"
              loading={controller.creatingToken}
              loadingLabel="Creating…"
              onClick={() => createToken(binding.bindingId)}
              data-testid="workflow-webhook-enabled-create-token"
            >
              {CREATE_TOKEN_TITLE}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          <Notice intent="positive" title={binding.name}>
            {`${binding.workflow.name} runs on `}
            <ComputerName>{binding.computer.name}</ComputerName>.
          </Notice>
          <Section title={CREATE_TOKEN_SECTION} text={CREATE_TOKEN_TEXT}>
            <FormField
              label={TOKEN_NAME_LABEL}
              id={tokenNameId}
              description={TOKEN_NAME_HELP}
            >
              <TextInput
                id={tokenNameId}
                density="settings"
                maxLength={WEBHOOK_TOKEN_NAME_MAX}
                value={tokenName}
                onChange={(event) => setTokenName(event.target.value)}
                data-testid="workflow-webhook-token-name"
              />
            </FormField>
          </Section>
          {errorBanner}
        </div>
      </DialogModal>
    );
  }

  if (view.kind === 'create-token') {
    return (
      <DialogModal
        title={CREATE_TOKEN_TITLE}
        subtitle={`This token can start ${binding.name} and read its results.`}
        maxWidth="sm"
        onClose={() => setView({ kind: 'tokens', bindingId })}
        dataTestId="workflow-webhook-create-token"
        footer={
          <>
            <Button
              size="compact"
              onClick={() => setView({ kind: 'tokens', bindingId })}
            >
              {CANCEL_LABEL}
            </Button>
            <Button
              size="compact"
              variant="primary"
              loading={controller.creatingToken}
              loadingLabel="Creating…"
              onClick={() => createToken(bindingId)}
              data-testid="workflow-webhook-create-token-submit"
            >
              Create
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <FormField
            label={TOKEN_NAME_LABEL}
            id={tokenNameId}
            description={TOKEN_NAME_HELP}
          >
            <TextInput
              id={tokenNameId}
              density="settings"
              autoFocus
              maxLength={WEBHOOK_TOKEN_NAME_MAX}
              value={tokenName}
              onChange={(event) => setTokenName(event.target.value)}
              data-testid="workflow-webhook-token-name"
            />
          </FormField>
          <Notice
            intent="neutral"
            icon={<Workflow size={16} aria-hidden="true" />}
            title={binding.name}
          >
            <ComputerName>{binding.computer.name}</ComputerName>
            {` · ${binding.destination.label}`}
          </Notice>
          {errorBanner}
        </div>
      </DialogModal>
    );
  }

  if (view.kind === 'token-created') {
    const sample: Record<string, unknown> = {};
    for (const [name, definition] of Object.entries(binding.exposedInputs))
      sample[name] = sampleInputValue(definition.type, name);
    return (
      <DialogModal
        title={TOKEN_CREATED_TITLE}
        subtitle={TOKEN_CREATED_TEXT}
        maxWidth="md"
        onClose={close}
        dataTestId="workflow-webhook-token-created"
        {...(restoreFocusRef === undefined ? {} : { restoreFocusRef })}
        footer={
          <>
            <Button
              size="compact"
              onClick={() => {
                void navigator.clipboard.writeText(view.secret).then(
                  () => setCopied(true),
                  () => undefined,
                );
              }}
              data-testid="workflow-webhook-token-copy"
            >
              <Copy size={14} aria-hidden="true" />
              {copied ? 'Copied' : 'Copy token'}
            </Button>
            <Button
              size="compact"
              variant="primary"
              onClick={close}
              data-testid="workflow-webhook-token-done"
            >
              {DONE_LABEL}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <FormField label={view.name}>
            <Surface
              variant="base"
              corner="8"
              className="overflow-hidden"
              aria-live="polite"
            >
              <code
                className={withPrivacyClass(
                  'block break-all px-3 py-2 font-mono text-xs fg-primary',
                  privacy.blockClassName,
                )}
                data-testid="workflow-webhook-token-secret"
              >
                {view.secret}
              </code>
            </Surface>
          </FormField>
          <FormField label={EXAMPLE_REQUEST_LABEL}>
            <CodeBlock
              size="xs"
              wrap="anywhere"
              replay="inherit"
              data-testid="workflow-webhook-example"
            >
              {workflowWebhookCurlExample(runsUrl, sample)}
            </CodeBlock>
          </FormField>
          <p className="text-xs text-pretty fg-secondary">
            {TOKEN_CREATED_CONTRACT}
          </p>
        </div>
      </DialogModal>
    );
  }

  if (view.kind === 'tokens') {
    return (
      <DialogModal
        title={TOKENS_TITLE}
        subtitle={TOKENS_TEXT}
        maxWidth="sm"
        onClose={() => setView({ kind: 'manage', bindingId })}
        dataTestId="workflow-webhook-tokens"
        footer={
          <Button
            size="compact"
            variant="primary"
            onClick={() => setView({ kind: 'manage', bindingId })}
            data-testid="workflow-webhook-tokens-done"
          >
            {DONE_LABEL}
          </Button>
        }
      >
        <SettingsRowsGroup>
          {binding.tokens.length === 0 ? (
            <SettingsListItemRow
              label={
                <span className="text-s fg-secondary">{TOKENS_NONE_TEXT}</span>
              }
            />
          ) : null}
          {binding.tokens.map((token) => (
            <SettingsListItemRow
              key={token.tokenId}
              dataTestId={`workflow-webhook-token-${token.tokenId}`}
              label={
                <span className="flex min-w-0 flex-col">
                  <span
                    className={withPrivacyClass(
                      'truncate fg-primary',
                      privacy.blockClassName,
                    )}
                  >
                    {token.name}
                  </span>
                  <span className="truncate text-s fg-secondary">
                    {webhookLastUsedText(token.lastUsedAt)}
                  </span>
                </span>
              }
              control={
                <Button
                  size="compact"
                  variant="ghost-destructive"
                  onClick={() => setView({ kind: 'revoke', bindingId, token })}
                  data-testid={`workflow-webhook-token-${token.tokenId}-revoke`}
                >
                  <TrashIcon size={14} aria-hidden="true" />
                  Revoke
                </Button>
              }
            />
          ))}
          {binding.state === 'enabled' ? (
            <SettingsAddRow
              label={CREATE_TOKEN_LABEL}
              onClick={() => {
                setTokenName('');
                setError(null);
                setView({ kind: 'create-token', bindingId });
              }}
              data-testid="workflow-webhook-tokens-create"
            />
          ) : null}
        </SettingsRowsGroup>
      </DialogModal>
    );
  }

  if (view.kind === 'revoke') {
    return (
      <SettingsConfirmDialog
        title={`Revoke "${view.token.name}"?`}
        message="Anything using this token stops working right away, including its callbacks. You can't undo this."
        confirmLabel="Revoke token"
        busyLabel="Revoking…"
        busy={controller.revokingTokenId === view.token.tokenId}
        destructive
        dataTestId="workflow-webhook-revoke-dialog"
        confirmTestId="workflow-webhook-revoke-confirm"
        errorMessage={controller.actionError?.copy}
        errorSource="workflow-webhook-revoke"
        onConfirm={() => {
          void controller.revokeToken(view.token.tokenId).then((revoked) => {
            if (revoked) setView({ kind: 'tokens', bindingId });
          });
        }}
        onCancel={() => setView({ kind: 'tokens', bindingId })}
      />
    );
  }

  if (view.kind === 'disable') {
    return (
      <SettingsConfirmDialog
        title={DISABLE_TITLE}
        message={`${DISABLE_TEXT} ${DISABLE_DETAIL}`}
        confirmLabel={DISABLE_LABEL}
        busyLabel={DISABLING_LABEL}
        busy={controller.disablingId === bindingId}
        dataTestId="workflow-webhook-disable-dialog"
        confirmTestId="workflow-webhook-disable-confirm"
        errorMessage={controller.actionError?.copy}
        errorSource="workflow-webhook-disable"
        onConfirm={() => {
          void controller.disable(bindingId).then((disabled) => {
            if (disabled) setView({ kind: 'manage', bindingId });
          });
        }}
        onCancel={() => setView({ kind: 'manage', bindingId })}
      />
    );
  }

  if (view.kind === 'changes') {
    const current =
      readyCatalog?.workflows.find(
        (each) => each.key === binding.workflow.key,
      ) ?? null;
    return (
      <DialogModal
        title={CHANGES_TITLE}
        subtitle={CHANGES_TEXT}
        maxWidth="md"
        onClose={() => setView({ kind: 'manage', bindingId })}
        dataTestId="workflow-webhook-changes"
        footer={
          <>
            <Button
              size="compact"
              onClick={() => setView({ kind: 'manage', bindingId })}
            >
              {CANCEL_LABEL}
            </Button>
            <Button
              size="compact"
              onClick={() => openWizardFrom(binding, 0, newKey())}
              data-testid="workflow-webhook-changes-edit"
            >
              Edit configuration
            </Button>
            <Button
              size="compact"
              variant="primary"
              disabled={!draft.consent || current === null}
              loading={controller.publishing}
              loadingLabel={ENABLING_LABEL}
              onClick={enable}
              data-testid="workflow-webhook-approve-revision"
            >
              {APPROVE_REVISION_LABEL}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          {catalog.kind === 'loading' ? (
            <p className="text-s fg-secondary">
              Reading the workflow on{' '}
              <ComputerName>{binding.computer.name}</ComputerName>…
            </p>
          ) : null}
          {catalog.kind === 'refused' ? (
            <Notice intent="attention" title="Can't review right now">
              {catalog.text}
            </Notice>
          ) : null}
          {readyCatalog !== null && current === null ? (
            <Notice intent="attention" title="Workflow missing">
              That workflow is no longer saved on its computer.
            </Notice>
          ) : null}
          {current !== null ? (
            <Notice
              intent="neutral"
              icon={<Workflow size={16} aria-hidden="true" />}
              title={`${current.name} updated`}
            >
              {`Reviewed revision ${binding.definitionRevision ?? '—'} · current revision ${current.definitionRevision}`}
            </Notice>
          ) : null}
          <FactList dataTestId="workflow-webhook-changes-facts">
            <Fact label="Destination">
              <ComputerName>{binding.computer.name}</ComputerName>
              {` · ${binding.destination.label}`}
            </Fact>
            <Fact label="Returned results">
              {Object.keys(binding.outputs).join(', ') || 'Status only'}
            </Fact>
            <Fact label="Pending requests">{CHANGES_PENDING_FACT}</Fact>
            <Fact label="Running work">{CHANGES_RUNNING_FACT}</Fact>
          </FactList>
          <BrowserUseNotice
            sites={current?.browserSites}
            computerName={binding.computer.name}
          />
          <ChoiceField
            label={CHANGES_CONSENT}
            checked={draft.consent}
            onChange={(event) =>
              setDraft((each) => ({ ...each, consent: event.target.checked }))
            }
            data-testid="workflow-webhook-changes-consent"
          />
          {errorBanner}
        </div>
      </DialogModal>
    );
  }

  const changed = binding.state === 'needs_review';
  const disabled = binding.state === 'disabled';
  const pending = binding.state === 'pending';
  return (
    <DialogModal
      title={MANAGE_TITLE}
      subtitle={binding.workflow.name}
      maxWidth="md"
      onClose={close}
      dataTestId="workflow-webhook-manage"
      {...(restoreFocusRef === undefined ? {} : { restoreFocusRef })}
      footer={
        <Button
          size="compact"
          onClick={close}
          data-testid="workflow-webhook-manage-done"
        >
          {DONE_LABEL}
        </Button>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs fg-secondary">Workflow binding</span>
            <span
              className={withPrivacyClass(
                'text-l font-medium fg-primary wrap-anywhere',
                privacy.maskClassName,
              )}
            >
              {binding.name}
            </span>
          </div>
          <Badge
            tone={bindingStateTone(binding.state)}
            data-testid="workflow-webhook-manage-state"
          >
            {bindingStateLabel(binding.state)}
          </Badge>
        </div>
        <Notice
          intent={
            changed || pending ? 'attention' : disabled ? 'neutral' : 'positive'
          }
          title={bindingStateLabel(binding.state)}
        >
          {binding.publicationError ?? bindingStateNote(binding.state)}
        </Notice>
        <FactList dataTestId="workflow-webhook-manage-facts">
          <Fact label="Workflow">{binding.workflow.name}</Fact>
          <Fact label="Computer">
            <ComputerName>{binding.computer.name}</ComputerName>
            {binding.computer.online ? null : ' (offline)'}
          </Fact>
          <Fact label="Destination">{binding.destination.label}</Fact>
          <Fact label="Inputs">
            {[
              ...Object.keys(binding.exposedInputs).map(
                (name) => `${name} supplied by request`,
              ),
              ...binding.fixedInputNames.map((name) => `${name} fixed`),
            ].join('; ') || 'None'}
          </Fact>
          <Fact label="Results">
            {Object.entries(binding.outputs)
              .map(
                ([name, selector]) =>
                  `${name} (${selector.decode === 'json' ? 'JSON' : 'text'})`,
              )
              .join(', ') || 'Status only'}
          </Fact>
          <Fact label="When busy">{busyText(binding.queue.busy)}</Fact>
          <Fact label="When offline">{offlineText(binding.queue.offline)}</Fact>
          <Fact label="Queue deadline">
            {deadlineText(binding.queue.deadlineMs)}
          </Fact>
          <Fact label="Binding ID" mono>
            {binding.bindingId}
          </Fact>
        </FactList>
        <div className="flex flex-wrap gap-2">
          {changed ? (
            <Button
              size="compact"
              variant="primary"
              onClick={() => {
                setDraft(draftFromBinding(binding, newKey()));
                setError(null);
                setView({ kind: 'changes', bindingId });
              }}
              data-testid="workflow-webhook-review-changes"
            >
              {REVIEW_CHANGES_LABEL}
            </Button>
          ) : null}
          {pending ? (
            <Button
              size="compact"
              variant="primary"
              onClick={() =>
                openWizardFrom(
                  binding,
                  WORKFLOW_WEBHOOK_STEPS.length - 1,
                  binding.publicationKey,
                )
              }
              data-testid="workflow-webhook-finish-setup"
            >
              {FINISH_SETUP_LABEL}
            </Button>
          ) : null}
          <Button
            size="compact"
            onClick={() => setView({ kind: 'tokens', bindingId })}
            data-testid="workflow-webhook-manage-tokens"
          >
            {MANAGE_TOKENS_LABEL}
          </Button>
          {disabled ? (
            <Button
              size="compact"
              onClick={() =>
                openWizardFrom(
                  binding,
                  WORKFLOW_WEBHOOK_STEPS.length - 1,
                  newKey(),
                )
              }
              data-testid="workflow-webhook-reenable"
            >
              {REVIEW_AND_ENABLE_LABEL}
            </Button>
          ) : pending ? null : (
            <>
              <Button
                size="compact"
                onClick={() => openWizardFrom(binding, 0, newKey())}
                data-testid="workflow-webhook-edit"
              >
                Edit configuration
              </Button>
              <Button
                size="compact"
                onClick={() => setView({ kind: 'disable', bindingId })}
                data-testid="workflow-webhook-disable"
              >
                {DISABLE_LABEL}
              </Button>
            </>
          )}
        </div>
        <p className="text-xs text-pretty fg-secondary">{DISABLE_FOOTNOTE}</p>
        {binding.recentRuns.length === 0 ? null : (
          <Section title={RECENT_RUNS_TITLE}>
            <SettingsRowsGroup dataTestId="workflow-webhook-recent-runs">
              {binding.recentRuns.map((run) => (
                <SettingsListItemRow
                  key={run.runId}
                  dataTestId={`workflow-webhook-run-${run.runId}`}
                  label={
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate font-mono text-xs fg-primary">
                        {run.runId}
                      </span>
                      <span className="truncate text-xs fg-secondary">
                        {`${runStateLabel(run.status)} · ${new Date(run.createdAt).toLocaleString()}`}
                      </span>
                    </span>
                  }
                  control={
                    onOpenRun !== undefined && run.executionId !== null ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        onClick={() => onOpenRun(run)}
                        data-testid={`workflow-webhook-run-${run.runId}-open`}
                      >
                        {OPEN_RUN_LABEL}
                      </Button>
                    ) : undefined
                  }
                />
              ))}
            </SettingsRowsGroup>
          </Section>
        )}
        {errorBanner}
      </div>
    </DialogModal>
  );
}

type SetDraft = (update: (current: Draft) => Draft) => void;

function WorkflowStep({
  draft,
  setDraft,
  nameId,
  options,
  catalog,
  readyCatalog,
  workflow,
  fixedWorkflow,
  locked,
}: {
  readonly draft: Draft;
  readonly setDraft: SetDraft;
  readonly nameId: string;
  readonly options: readonly {
    value: string;
    label: string;
    disabled: boolean;
  }[];
  readonly catalog: CatalogState;
  readonly readyCatalog: WorkflowWebhookCatalog | null;
  readonly workflow: WorkflowWebhookCatalogWorkflow | null;
  readonly fixedWorkflow:
    | { readonly key: string; readonly name: string }
    | undefined;
  readonly locked: boolean;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const allowed = workflow === null ? [] : allowedDestinations(workflow);
  const projects = readyCatalog?.projects ?? [];
  const project =
    projects.find((each) => each.projectId === draft.projectId) ?? null;
  return (
    <div className="flex flex-col gap-4">
      <FormField
        label={BINDING_NAME_LABEL}
        id={nameId}
        description={BINDING_NAME_HELP}
      >
        <TextInput
          id={nameId}
          density="settings"
          autoFocus
          required
          maxLength={WORKFLOW_WEBHOOK_LIMITS.nameMax}
          value={draft.name}
          onChange={(event) => {
            const name = event.target.value;
            setDraft((current) => ({ ...current, name }));
          }}
          data-testid="workflow-webhook-name"
        />
      </FormField>
      <FormField
        label={COMPUTER_LABEL}
        description={
          options.length === 0
            ? 'No computer is set up for agents yet.'
            : COMPUTER_HELP
        }
      >
        <SettingsSelect
          options={options}
          value={draft.remoteId}
          disabled={locked || options.length === 0}
          onValueChange={(remoteId) =>
            setDraft((current) => ({
              ...current,
              remoteId,
              workflowKey: fixedWorkflow?.key ?? null,
              projectId: null,
              taskId: null,
            }))
          }
          placeholder="Choose a computer"
          {...(privacy.maskClassName === ''
            ? {}
            : {
                replayPrivacy: {
                  maskClassName: `${privacy.maskClassName} ${AUTOCAPTURE_IGNORE_CLASS}`,
                },
              })}
          data-testid="workflow-webhook-computer"
        />
      </FormField>
      {fixedWorkflow !== undefined ? (
        <FormField label={WORKFLOW_LABEL} description={WORKFLOW_FIXED_HELP}>
          <span
            className="flex items-center gap-2 text-s fg-primary"
            data-testid="workflow-webhook-fixed-workflow"
          >
            <Workflow size={16} aria-hidden="true" />
            {fixedWorkflow.name}
          </span>
        </FormField>
      ) : (
        <FormField label={WORKFLOW_LABEL} description={WORKFLOW_HELP}>
          <SettingsSelect
            options={(readyCatalog?.workflows ?? []).map((each) => ({
              value: each.key,
              label: each.eligible ? each.name : `${each.name} · unavailable`,
            }))}
            value={draft.workflowKey}
            disabled={locked || readyCatalog === null}
            busy={catalog.kind === 'loading'}
            onValueChange={(workflowKey) =>
              setDraft((current) => ({
                ...current,
                workflowKey,
                inputModes: {},
                fixedText: {},
                outputs: {},
                destinationKind: null,
              }))
            }
            placeholder={
              catalog.kind === 'loading'
                ? 'Reading workflows…'
                : 'Choose a workflow'
            }
            data-testid="workflow-webhook-workflow"
          />
        </FormField>
      )}
      {catalog.kind === 'refused' ? (
        <Notice intent="attention" title="Computer unavailable">
          {catalog.text}
        </Notice>
      ) : null}
      {workflow !== null && !workflow.eligible ? (
        <Notice
          intent="attention"
          title="Can't add a webhook"
          data-testid="workflow-webhook-ineligible"
        >
          {INELIGIBLE_TEXT[workflow.ineligibleReason ?? 'read_only'] ?? ''}
        </Notice>
      ) : null}
      {workflow !== null && workflow.eligible ? (
        <>
          <FormField label={DESTINATION_LABEL}>
            <SettingsSelect
              options={allowed.map((kind) => ({
                value: kind,
                label: destinationKindLabel(kind),
              }))}
              value={draft.destinationKind}
              onValueChange={(kind) =>
                setDraft((current) => ({
                  ...current,
                  destinationKind: kind,
                  taskId: null,
                }))
              }
              data-testid="workflow-webhook-destination"
            />
          </FormField>
          {draft.destinationKind === 'project' ||
          draft.destinationKind === 'task' ? (
            <FormField label={PROJECT_LABEL}>
              <SettingsSelect
                options={projects
                  .filter((each) =>
                    workflow.ref.source === 'project'
                      ? each.projectId === workflow.ref.projectId
                      : true,
                  )
                  .map((each) => ({ value: each.projectId, label: each.name }))}
                value={draft.projectId}
                disabled={workflow.ref.source === 'project'}
                onValueChange={(projectId) =>
                  setDraft((current) => ({
                    ...current,
                    projectId,
                    taskId: null,
                  }))
                }
                placeholder="Choose a project"
                data-testid="workflow-webhook-project"
              />
            </FormField>
          ) : null}
          {draft.destinationKind === 'task' && project !== null ? (
            <FormField
              label={TASK_LABEL}
              description="An existing task in the selected project."
            >
              <SettingsSelect
                options={project.tasks.map((each) => ({
                  value: each.taskId,
                  label: each.name,
                }))}
                value={draft.taskId}
                onValueChange={(taskId) =>
                  setDraft((current) => ({ ...current, taskId }))
                }
                placeholder="Choose a task"
                data-testid="workflow-webhook-task"
              />
            </FormField>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ContractStep({
  draft,
  setDraft,
  workflow,
}: {
  readonly draft: Draft;
  readonly setDraft: SetDraft;
  readonly workflow: WorkflowWebhookCatalogWorkflow;
}): JSX.Element {
  const inputs = Object.entries(workflow.inputs);
  const exportable = workflow.outputs.filter((output) => !output.matrix);
  const matrix = workflow.outputs.some((output) => output.matrix);
  return (
    <div className="flex flex-col gap-6">
      <Section title={INPUTS_TITLE} text={INPUTS_TEXT}>
        {inputs.length === 0 ? (
          <p className="text-s fg-secondary">{INPUTS_NONE_TEXT}</p>
        ) : (
          <SettingsRowsGroup dataTestId="workflow-webhook-inputs">
            {inputs.map(([name, definition]) => {
              const mode = draft.inputModes[name] ?? 'default';
              const modeOptions: { value: InputMode; label: string }[] = [
                { value: 'request', label: INPUT_SOURCE_REQUEST },
                { value: 'fixed', label: INPUT_SOURCE_FIXED },
              ];
              if (definition.hasDefault || !definition.required)
                modeOptions.push({
                  value: 'default',
                  label: INPUT_SOURCE_DEFAULT,
                });
              if (mode === 'retained')
                modeOptions.push({
                  value: 'retained',
                  label: 'Keep fixed value',
                });
              return (
                <SettingsListItemRow
                  key={name}
                  dataTestId={`workflow-webhook-input-${name}`}
                  label={
                    <span className="flex min-w-0 flex-col gap-2">
                      <span className="flex flex-col">
                        <span className="font-medium fg-primary">{name}</span>
                        <span className="text-xs fg-secondary">
                          {`${definition.required ? 'Required' : 'Optional'} · ${typeLabel(definition)}${definition.description ? ` · ${definition.description}` : ''}`}
                        </span>
                      </span>
                      {mode === 'fixed' ? (
                        <FixedValueField
                          name={name}
                          definition={definition}
                          value={draft.fixedText[name] ?? ''}
                          onChange={(text) =>
                            setDraft((current) => ({
                              ...current,
                              fixedText: { ...current.fixedText, [name]: text },
                            }))
                          }
                        />
                      ) : null}
                      {mode === 'retained' ? (
                        <span className="text-xs fg-secondary">
                          {INPUT_RETAINED_HELP}
                        </span>
                      ) : null}
                    </span>
                  }
                  control={
                    <SettingsSelect
                      options={modeOptions}
                      value={mode}
                      prefix={INPUT_SOURCE_LABEL}
                      onValueChange={(next) =>
                        setDraft((current) => ({
                          ...current,
                          inputModes: { ...current.inputModes, [name]: next },
                        }))
                      }
                      data-testid={`workflow-webhook-input-${name}-mode`}
                    />
                  }
                />
              );
            })}
          </SettingsRowsGroup>
        )}
      </Section>
      <Section title={RESULTS_TITLE} text={RESULTS_TEXT}>
        {exportable.length === 0 ? (
          <p className="text-s fg-secondary">{RESULTS_NONE_TEXT}</p>
        ) : (
          <SettingsRowsGroup dataTestId="workflow-webhook-results">
            {exportable.map((output) => {
              const key = outputKey(output.jobId, output.output);
              const current = draft.outputs[key];
              if (current === undefined) return null;
              const update = (patch: Partial<OutputDraft>): void =>
                setDraft((each) => {
                  const previous = each.outputs[key];
                  return previous === undefined
                    ? each
                    : {
                        ...each,
                        outputs: {
                          ...each.outputs,
                          [key]: { ...previous, ...patch },
                        },
                      };
                });
              return (
                <SettingsListItemRow
                  key={key}
                  dataTestId={`workflow-webhook-result-${key}`}
                  label={
                    <span className="flex min-w-0 flex-col gap-2">
                      <ChoiceField
                        label={current.name}
                        description={`${output.jobName || output.jobId} · ${output.output}`}
                        checked={current.selected}
                        onChange={(event) =>
                          update({ selected: event.target.checked })
                        }
                        data-testid={`workflow-webhook-result-${key}-select`}
                      />
                      {current.selected ? (
                        <ChoiceField
                          label="Required"
                          description="Fail the request if the workflow finishes without it."
                          checked={current.required}
                          onChange={(event) =>
                            update({ required: event.target.checked })
                          }
                        />
                      ) : null}
                    </span>
                  }
                  control={
                    current.selected ? (
                      <SettingsSelect
                        options={[
                          { value: 'string', label: 'Text' },
                          { value: 'json', label: 'JSON' },
                        ]}
                        value={current.decode}
                        prefix={RESULT_DECODE_LABEL}
                        onValueChange={(decode) => update({ decode })}
                        data-testid={`workflow-webhook-result-${key}-decode`}
                      />
                    ) : undefined
                  }
                />
              );
            })}
          </SettingsRowsGroup>
        )}
        {matrix ? (
          <p className="text-xs fg-secondary">{RESULTS_MATRIX_TEXT}</p>
        ) : null}
      </Section>
    </div>
  );
}

function FixedValueField({
  name,
  definition,
  value,
  onChange,
}: {
  readonly name: string;
  readonly definition: WorkflowWebhookInputDef;
  readonly value: string;
  readonly onChange: (text: string) => void;
}): JSX.Element {
  const id = useId();
  const invalid = value !== '' && !parseFixed(definition, value).ok;
  if (definition.type === 'boolean' || definition.type === 'choice')
    return (
      <FormField label={`Fixed ${name}`} description={INPUT_FIXED_HELP}>
        <SettingsSelect
          options={
            definition.type === 'boolean'
              ? [
                  { value: 'true', label: 'true' },
                  { value: 'false', label: 'false' },
                ]
              : (definition.options ?? []).map((option) => ({
                  value: option,
                  label: option,
                }))
          }
          value={value === '' ? null : value}
          onValueChange={onChange}
          data-testid={`workflow-webhook-input-${name}-fixed`}
        />
      </FormField>
    );
  return (
    <FormField
      label={`Fixed ${name}`}
      id={id}
      description={
        definition.type === 'json'
          ? `${INPUT_FIXED_HELP} Enter JSON.`
          : INPUT_FIXED_HELP
      }
      {...(invalid
        ? { error: `Enter a valid ${typeLabel(definition)} value.` }
        : {})}
    >
      <TextInput
        id={id}
        density="settings"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        data-testid={`workflow-webhook-input-${name}-fixed`}
      />
    </FormField>
  );
}

function BehaviorStep({
  draft,
  setDraft,
}: {
  readonly draft: Draft;
  readonly setDraft: SetDraft;
}): JSX.Element {
  const setQueue = (patch: Partial<WorkflowWebhookQueuePolicy>): void =>
    setDraft((current) => ({
      ...current,
      queue: { ...current.queue, ...patch },
    }));
  return (
    <div className="flex flex-col gap-4">
      <FormField label={BUSY_LABEL} description={BUSY_HELP}>
        <SettingsSelect
          options={[
            { value: 'queue', label: 'Wait in a queue' },
            { value: 'reject', label: 'Refuse new requests' },
          ]}
          value={draft.queue.busy}
          onValueChange={(busy) => setQueue({ busy })}
          data-testid="workflow-webhook-busy"
        />
      </FormField>
      <FormField label={OFFLINE_LABEL}>
        <SettingsSelect
          options={[
            { value: 'refuse', label: 'Refuse new requests' },
            { value: 'wait', label: 'Wait until it reconnects' },
          ]}
          value={draft.queue.offline}
          onValueChange={(offline) => setQueue({ offline })}
          data-testid="workflow-webhook-offline"
        />
      </FormField>
      <FormField label={DEADLINE_LABEL} description={DEADLINE_HELP}>
        <SettingsSelect
          options={DEADLINE_OPTIONS}
          value={String(draft.queue.deadlineMs)}
          onValueChange={(value) => setQueue({ deadlineMs: Number(value) })}
          data-testid="workflow-webhook-deadline"
        />
      </FormField>
      <Notice intent="neutral" title="For an incoming request">
        {behaviorSummary(draft.queue)}
      </Notice>
    </div>
  );
}

function BrowserUseNotice({
  sites,
  computerName,
}: {
  readonly sites: readonly string[] | undefined;
  readonly computerName: string;
}): JSX.Element | null {
  if (sites === undefined) return null;
  return (
    <Notice
      intent="attention"
      title={BROWSER_USE_TITLE}
      data-testid="workflow-webhook-browser-use"
    >
      Anyone with a token for this binding can start it. On{' '}
      <ComputerName>{computerName}</ComputerName>, it can then open pages,
      click, type and upload on{' '}
      <span className={REPLAY_MASK_CLASS}>
        {sites.join(', ') || BROWSER_USE_SITES_FALLBACK}
      </span>
      , with the accounts logged in there, and send back what it reads. Inputs
      they send can change what it opens, types, clicks and uploads. It uses the
      browser of its task, or of the Bot that wrote it. An upload your approval
      rules allow goes ahead, even with a file the request picks. Any other
      upload fails the run, unless it belongs to a Bot that can ask you first.
    </Notice>
  );
}

function ReviewStep({
  draft,
  setDraft,
  workflow,
  computerLabel,
  computerName,
  destination,
}: {
  readonly draft: Draft;
  readonly setDraft: SetDraft;
  readonly workflow: WorkflowWebhookCatalogWorkflow;
  readonly computerLabel: string;
  readonly computerName: string;
  readonly destination: string;
}): JSX.Element {
  const inputs = Object.keys(workflow.inputs).map((name) => {
    const mode = draft.inputModes[name] ?? 'default';
    switch (mode) {
      case 'request':
        return `${name} supplied by request`;
      case 'fixed':
        return `${name} fixed to ${draft.fixedText[name] ?? ''}`;
      case 'retained':
        return `${name} keeps its fixed value`;
      case 'default':
        return `${name} uses its default`;
    }
  });
  const results = Object.values(draft.outputs)
    .filter((output) => output.selected)
    .map(
      (output) =>
        `${output.name} (${output.decode === 'json' ? 'JSON' : 'text'})`,
    );
  return (
    <div className="flex flex-col gap-5">
      <FactList dataTestId="workflow-webhook-review">
        <Fact label="Binding">{draft.name}</Fact>
        <Fact
          label="Workflow"
          detail={`Revision ${workflow.definitionRevision} · Manual trigger`}
        >
          {workflow.name}
        </Fact>
        <Fact label="Destination">
          <ComputerName>{computerLabel}</ComputerName>
          {` · ${destination}`}
        </Fact>
        <Fact label="Inputs">{inputs.join('; ') || 'None'}</Fact>
        <Fact label="Returned results">
          {results.join(', ') || 'Status only'}
        </Fact>
        <Fact label="When busy">{busyText(draft.queue.busy)}</Fact>
        <Fact label="When offline">{offlineText(draft.queue.offline)}</Fact>
        <Fact label="Queue deadline">
          {deadlineText(draft.queue.deadlineMs)}
        </Fact>
      </FactList>
      <BrowserUseNotice
        sites={workflow.browserSites}
        computerName={computerName}
      />
      <Notice intent="neutral" title="Review">
        {REVIEW_AGAIN_NOTE}
      </Notice>
      <ChoiceField
        label={CONSENT_LABEL}
        description={CONSENT_HELP}
        checked={draft.consent}
        onChange={(event) => {
          const consent = event.target.checked;
          setDraft((current) => ({ ...current, consent }));
        }}
        data-testid="workflow-webhook-consent"
      />
    </div>
  );
}
