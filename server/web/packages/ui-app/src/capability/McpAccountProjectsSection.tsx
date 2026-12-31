'use client';

import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import {
  Button,
  ChoiceField,
  ConfirmDialog,
  ErrorBanner,
  Picker,
  PickerOption,
  PickerOptionCheck,
  PickerFooter,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionTrailing,
  Stack,
  useAccountRowSlots,
} from '@canopy/ui-shared/components';
import { ChevronDownIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  mcpAccountHoldsScope,
  mcpAccountProjectChecked,
  mcpAccountProjectsChangeCount,
  mcpAccountProjectsDraft,
  mcpAccountProjectsDraftForSave,
  mcpAccountProjectsCurrentDraft,
  mcpAccountProjectsDraftRows,
  planMcpAccountProjectsSave,
  runMcpAccountProjectsSave,
  type McpAccountProjectDefaults,
  type McpAccountProjectInput,
  type McpAccountProjectLabel,
  type McpAccountProjectsDraft,
  type McpAccountProjectsEffects,
  type McpAccountProjectsScope,
  type McpAccountProjectsStaged,
  type McpAccountProjectsTarget,
} from './accountMcpProjects';
import { MCP_WORKSPACE_DEFAULTS_HINT } from './accountMcpRows';

const PROJECTS_NOUN = WORKSPACE_LABEL_PLURAL.toLowerCase();
const MENU_HEIGHT = 320;

export type McpAccountProjectsWriter<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> = McpAccountProjectsEffects<D>;

export interface McpAccountProjectsSectionProps<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly target: McpAccountProjectsTarget;
  readonly projects: readonly McpAccountProjectInput<D>[];
  readonly scope: McpAccountProjectsScope | null;
  readonly scopeLabel: string;
  readonly holderName?: string;
  readonly loading?: boolean;
  readonly loadError?: string | null;
  readonly onRetryLoad?: () => void;
  readonly writer: McpAccountProjectsWriter<D>;
  readonly onSaved: () => Promise<void> | void;
  readonly describeError?: (error: unknown) => string;
  readonly testId: string;
}

const LABEL_TEXT: Record<NonNullable<McpAccountProjectLabel>, string> = {
  'all-projects': `All ${PROJECTS_NOUN}`,
  'other-account': 'Another account',
  'shared-chat': 'Shared chat',
  unavailable: "Can't change now",
};

function newClaimId(): string {
  return globalThis.crypto.randomUUID();
}

function defaultErrorText(): string {
  return `Some changes weren't saved. Check the ${PROJECTS_NOUN} below and try again.`;
}

export function McpAccountProjectsSection<D extends McpAccountProjectDefaults>({
  target,
  projects,
  scope,
  scopeLabel,
  holderName,
  loading = false,
  loadError = null,
  onRetryLoad,
  writer,
  onSaved,
  describeError = defaultErrorText,
  testId,
}: McpAccountProjectsSectionProps<D>): JSX.Element {
  const scopeKey = scope?.scopeKey ?? null;
  const [staged, setStaged] = useState<McpAccountProjectsStaged<D> | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] =
    useState<McpAccountProjectsDraft<D> | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  const live = useMemo(
    () => mcpAccountProjectsDraft(target, scope, projects, newClaimId()),
    [projects, scope, target],
  );
  const latest = useRef(live);
  useEffect(() => {
    latest.current = live;
  }, [live]);
  const draft = mcpAccountProjectsCurrentDraft(staged, live);
  const current = draft !== live;
  const rows = useMemo(
    () => mcpAccountProjectsDraftRows(draft, target),
    [draft, target],
  );
  const held = mcpAccountHoldsScope(target, draft.scope);
  const changeCount = current
    ? mcpAccountProjectsChangeCount(draft, target)
    : 0;
  const locked = pending || loading || loadError !== null;
  const anotherHolds = scope?.claim != null && !held;

  const stage = (
    change: (draft: McpAccountProjectsDraft<D>) => McpAccountProjectsDraft<D>,
  ): void => {
    setError(null);
    setStaged({ scopeKey, draft: change(draft), rebase: false });
  };

  const run = async (stagedPlan: McpAccountProjectsDraft<D>): Promise<void> => {
    setPending(true);
    setError(null);
    const reread = await Promise.resolve()
      .then(onSaved)
      .then(
        () => true,
        () => false,
      );
    const plan = reread
      ? mcpAccountProjectsDraftForSave(stagedPlan, latest.current, target)
      : stagedPlan;
    let failure: unknown = null;
    try {
      await runMcpAccountProjectsSave(
        planMcpAccountProjectsSave(plan, target),
        writer,
      );
    } catch (refused) {
      failure = refused;
    }
    try {
      await onSaved();
    } catch {
      failure ??= new Error(`Couldn't read the ${PROJECTS_NOUN} again.`);
    }
    if (failure === null) setStaged(null);
    else {
      setError(describeError(failure));
      setStaged({ scopeKey, draft: plan, rebase: true });
    }
    setPending(false);
  };

  const save = (plan: McpAccountProjectsDraft<D> = draft): void => {
    if (plan.allProjects && anotherHolds) setConfirmReplace(plan);
    else void run(plan);
  };

  const ticked = rows.filter((row) => mcpAccountProjectChecked(row, draft));
  const leftOut = rows.length - ticked.length;
  const summary = loading
    ? `Checking ${PROJECTS_NOUN}…`
    : rows.length > 0 && leftOut === 0
      ? `All ${PROJECTS_NOUN}`
      : ticked.length === 0
        ? `No ${PROJECTS_NOUN}`
        : `${String(ticked.length)}/${String(rows.length)} ${PROJECTS_NOUN}`;
  const toggleNewProjects = (): void =>
    stage((next) => ({
      ...next,
      allProjects: !next.allProjects,
      checked: Object.fromEntries(
        rows.map((row) => [row.id, mcpAccountProjectChecked(row, next)]),
      ),
    }));
  const closeMenu = (): void => {
    setMenuOpen(false);
    if (changeCount > 0) save();
  };

  const rowSlots = useAccountRowSlots();
  const trigger = (
    <Button
      ref={anchorRef}
      size="xs"
      variant="ghost"
      aria-haspopup="listbox"
      aria-expanded={menuOpen}
      aria-controls={menuOpen ? listId : undefined}
      aria-label={`${WORKSPACE_LABEL_PLURAL}: ${summary}`}
      disabled={locked}
      data-testid={`${testId}-trigger`}
      onClick={(): void => (menuOpen ? closeMenu() : setMenuOpen(true))}
    >
      {pending ? 'Saving…' : summary}
      <ChevronDownIcon size={12} aria-hidden="true" className="fg-tertiary" />
    </Button>
  );

  return (
    <Stack
      as="section"
      gap="tight"
      className="min-w-0 empty:hidden"
      aria-label={WORKSPACE_LABEL_PLURAL}
      data-testid={testId}
    >
      {rowSlots?.projects ? createPortal(trigger, rowSlots.projects) : trigger}
      {rows.length === 0 && !scope && !loading ? (
        <p className="text-pretty text-s fg-tertiary">
          {MCP_WORKSPACE_DEFAULTS_HINT}
        </p>
      ) : null}
      <Picker
        open={menuOpen && !locked}
        onOpenChange={(open): void => (open ? setMenuOpen(true) : closeMenu())}
        anchorRef={anchorRef}
        placement="bottom-left"
        interaction="listbox"
        closeOnSelect={false}
        heightLimit={MENU_HEIGHT}
        role="listbox"
        aria-multiselectable="true"
        id={listId}
        aria-label={WORKSPACE_LABEL_PLURAL}
      >
        {rows.length > 0 ? (
          <>
            {rows.map((row, index) => {
              const checked = mcpAccountProjectChecked(row, draft);
              const note = row.label === null ? null : LABEL_TEXT[row.label];
              return (
                <PickerOption
                  key={row.id}
                  role="option"
                  aria-selected={checked}
                  selected={checked}
                  disabled={!row.writable}
                  onClick={(): void =>
                    stage((next) => ({
                      ...next,
                      checked: { ...next.checked, [row.id]: !checked },
                    }))
                  }
                  data-testid={`${testId}-row-${String(index)}`}
                >
                  <PickerOptionContent>
                    <PickerOptionLabel>
                      <span className={REPLAY_MASK_CLASS}>{row.name}</span>
                    </PickerOptionLabel>
                  </PickerOptionContent>
                  {note ? (
                    <PickerOptionTrailing>{note}</PickerOptionTrailing>
                  ) : null}
                  <PickerOptionCheck selected={checked} />
                </PickerOption>
              );
            })}
          </>
        ) : null}
        {scope ? (
          <PickerFooter>
            <div className="px-2 py-1">
              <ChoiceField
                label={`Add to new ${PROJECTS_NOUN}`}
                checked={draft.allProjects}
                onChange={toggleNewProjects}
                data-testid={`${testId}-new-projects`}
              />
            </div>
          </PickerFooter>
        ) : null}
      </Picker>
      <ErrorBanner
        className=""
        error={loadError}
        errorSource="mcp-account-projects-load"
        testId={`${testId}-load-error`}
        {...(onRetryLoad ? { onRetry: onRetryLoad } : {})}
      />
      <ErrorBanner
        className=""
        error={error}
        errorSource="mcp-account-projects-save"
        testId={`${testId}-error`}
      />
      {confirmReplace ? (
        <ConfirmDialog
          title={`Use this account in all ${PROJECTS_NOUN}?`}
          message={
            <>
              {holderName ? (
                <span className={REPLAY_MASK_CLASS}>{holderName}</span>
              ) : (
                'Another account'
              )}
              {` is used in all ${PROJECTS_NOUN} in `}
              <span className={REPLAY_MASK_CLASS}>{scopeLabel}</span>
              {`. This account replaces it where it was added that way. ${WORKSPACE_LABEL_PLURAL} that picked an account keep it.`}
            </>
          }
          confirmLabel="Replace"
          dataTestId={`${testId}-replace-dialog`}
          confirmTestId={`${testId}-replace-confirm`}
          onConfirm={(): void => {
            setConfirmReplace(null);
            void run(confirmReplace);
          }}
          onCancel={(): void => {
            setConfirmReplace(null);
            setStaged(null);
          }}
        />
      ) : null}
    </Stack>
  );
}
