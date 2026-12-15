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
/** The menu scrolls past this height (about eight rows). */
const MENU_HEIGHT = 320;

/**
 * The host's writes. Each resolves once saved and throws when refused; the
 * editor then reads again and shows what is left to save.
 */
export type McpAccountProjectsWriter<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> = McpAccountProjectsEffects<D>;

export interface McpAccountProjectsSectionProps<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly target: McpAccountProjectsTarget;
  /** The selected scope's projects on this host, as last read. */
  readonly projects: readonly McpAccountProjectInput<D>[];
  /**
   * "All projects" for the selected scope, when the host can read and change
   * it. Without it the editor adds and removes the server project by project.
   */
  readonly scope: McpAccountProjectsScope | null;
  /** `Personal` or the organization's name. */
  readonly scopeLabel: string;
  /** The account all projects use now, when it is another one. */
  readonly holderName?: string;
  readonly loading?: boolean;
  /** The projects couldn't be read. */
  readonly loadError?: string | null;
  readonly onRetryLoad?: () => void;
  readonly writer: McpAccountProjectsWriter<D>;
  /** Reads projects and the scope again; resolves once the new read is shown. */
  readonly onSaved: () => Promise<void> | void;
  /** The error a failed write shows; the host words its own refusals. */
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

/**
 * Where an account is used across the selected scope's projects (CAN-8553):
 * a menu of the scope's projects, ticked where they use it, and whether new
 * projects get it (the scope's claim, CAN-8552). Changes are staged against
 * the read they were made on and saved together as the menu closes; a save
 * refused part way shows what is left.
 */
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
  // The plan waiting on Replace, when it claims over another account.
  const [confirmReplace, setConfirmReplace] =
    useState<McpAccountProjectsDraft<D> | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  const live = useMemo(
    () => mcpAccountProjectsDraft(target, scope, projects, newClaimId()),
    [projects, scope, target],
  );
  // The newest read, for a save planned after reading again: set before the
  // host's reread resolves, which it does from its own effect.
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
    // Read again first, so a fill that landed since the staged read is saved
    // over (CAN-10136). Without that read the save plans from what was staged.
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
    // Locked until the next read is shown, so nothing flips back to the old
    // one or saves against it. What landed stays; after a refusal the rest
    // is planned again from that read.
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

  // The trigger says what the account reaches: all projects (and how many
  // are left out), or how many projects tick it.
  const ticked = rows.filter((row) => mcpAccountProjectChecked(row, draft));
  const leftOut = rows.length - ticked.length;
  const summary = loading
    ? `Checking ${PROJECTS_NOUN}…`
    : rows.length > 0 && leftOut === 0
      ? `All ${PROJECTS_NOUN}`
      : ticked.length === 0
        ? `No ${PROJECTS_NOUN}`
        : `${String(ticked.length)}/${String(rows.length)} ${PROJECTS_NOUN}`;
  // New projects on or off, from the checkbox under the list: saved with
  // the rest as the menu closes, and the projects keep their ticks.
  const toggleNewProjects = (): void =>
    stage((next) => ({
      ...next,
      allProjects: !next.allProjects,
      checked: Object.fromEntries(
        rows.map((row) => [row.id, mcpAccountProjectChecked(row, next)]),
      ),
    }));
  // The menu's changes are saved once, as it closes.
  const closeMenu = (): void => {
    setMenuOpen(false);
    if (changeCount > 0) save();
  };

  // The menu's button says how many projects use the account; in an
  // account's row it sits beside the name (CAN-8552).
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
                  // Positional: a project id is user-derived, and replay
                  // records attributes.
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
          // Whether new projects get the account: checked while it is the
          // scope's (the claim).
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
