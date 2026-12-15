'use client';

import { useId, useMemo, useState, type JSX } from 'react';
import { WORKSPACE_LABEL, WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import {
  Badge,
  Button,
  ChoiceField,
  ChoiceList,
  ConfirmDialog,
  ErrorBanner,
  Notice,
  SearchField,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  mcpAccountHoldsScope,
  mcpAccountProjectChecked,
  mcpAccountProjectsChangeCount,
  mcpAccountProjectsDraft,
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
/** Lists longer than this get a search field. */
const SEARCH_THRESHOLD = 8;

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
  'other-account': 'Uses another account',
  'shared-chat': 'Has a shared chat',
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
 * "All projects in <scope>" or specific ones, then each project with what it
 * uses. Changes are staged against the read they were made on and saved
 * together; a save refused part way shows what is left.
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
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const policyName = useId();

  const live = useMemo(
    () => mcpAccountProjectsDraft(target, scope, projects, newClaimId()),
    [projects, scope, target],
  );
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
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? rows.filter((row) => row.name.toLowerCase().includes(needle))
    : rows;
  const used = rows.filter((row) => row.uses);
  const anotherHolds = scope?.claim != null && !held;

  const stage = (
    change: (draft: McpAccountProjectsDraft<D>) => McpAccountProjectsDraft<D>,
  ): void => {
    setError(null);
    setStaged({ scopeKey, draft: change(draft), rebase: false });
  };

  const run = async (): Promise<void> => {
    const effects = planMcpAccountProjectsSave(draft, target);
    setPending(true);
    setError(null);
    let failure: unknown = null;
    try {
      await runMcpAccountProjectsSave(effects, writer);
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
      setStaged({ scopeKey, draft, rebase: true });
    }
    setPending(false);
  };

  const save = (): void => {
    if (draft.allProjects && anotherHolds) setConfirmReplace(true);
    else void run();
  };

  return (
    <section
      className="grid grid-cols-[9rem_minmax(0,1fr)] items-start gap-x-4"
      aria-label={WORKSPACE_LABEL_PLURAL}
      data-testid={testId}
    >
      <span className="flex min-h-7 items-center text-s fg-secondary">
        {WORKSPACE_LABEL_PLURAL}
      </span>
      <div className="flex min-w-0 flex-col gap-3 pt-1">
        <p className="text-s" data-testid={`${testId}-status`}>
          {loading ? (
            <span className="fg-secondary">{`Checking ${PROJECTS_NOUN}…`}</span>
          ) : held ? (
            <span className="font-medium fg-primary">
              {`Used in all ${PROJECTS_NOUN} in `}
              <span className={REPLAY_MASK_CLASS}>{scopeLabel}</span>.
            </span>
          ) : used.length === 0 ? (
            <>
              <span className="font-medium fg-primary">
                {`Not in any ${WORKSPACE_LABEL.toLowerCase()} yet.`}
              </span>{' '}
              <span className="fg-tertiary">{MCP_WORKSPACE_DEFAULTS_HINT}</span>
            </>
          ) : (
            <span className="font-medium fg-primary">
              {`Used in ${String(used.length)} of ${String(rows.length)} ${PROJECTS_NOUN}.`}
            </span>
          )}
        </p>
        <ErrorBanner
          className=""
          error={loadError}
          errorSource="mcp-account-projects-load"
          testId={`${testId}-load-error`}
          {...(onRetryLoad ? { onRetry: onRetryLoad } : {})}
        />
        {scope ? (
          <fieldset
            className="flex flex-col gap-1"
            disabled={locked}
            data-testid={`${testId}-policy`}
          >
            <legend className="text-s fg-secondary">Use this account in</legend>
            <ChoiceField
              kind="radio"
              name={policyName}
              checked={draft.allProjects}
              onChange={(): void =>
                stage((next) => ({ ...next, allProjects: true, checked: {} }))
              }
              label={
                <>
                  {`All ${PROJECTS_NOUN} in `}
                  <span className={REPLAY_MASK_CLASS}>{scopeLabel}</span>
                </>
              }
              description={
                anotherHolds && holderName ? (
                  <>
                    {'Replaces '}
                    <span className={REPLAY_MASK_CLASS}>{holderName}</span>
                    {` where it was added for all ${PROJECTS_NOUN}. Includes new ${PROJECTS_NOUN}.`}
                  </>
                ) : (
                  `Includes new ${PROJECTS_NOUN}. Scheduled runs keep the accounts they have.`
                )
              }
              data-testid={`${testId}-policy-all`}
            />
            <ChoiceField
              kind="radio"
              name={policyName}
              checked={!draft.allProjects}
              onChange={(): void =>
                stage((next) => ({ ...next, allProjects: false, checked: {} }))
              }
              label={`Specific ${PROJECTS_NOUN}`}
              data-testid={`${testId}-policy-specific`}
            />
          </fieldset>
        ) : null}
        {held && !draft.allProjects ? (
          <Notice intent="attention" data-testid={`${testId}-stop-notice`}>
            {`New ${PROJECTS_NOUN} stop getting this account. ${WORKSPACE_LABEL_PLURAL} ticked below keep it.`}
          </Notice>
        ) : null}
        {draft.allProjects && rows.some((row) => row.sharedChat) ? (
          <Notice intent="neutral" data-testid={`${testId}-shared-notice`}>
            {`${WORKSPACE_LABEL_PLURAL} with a shared chat don't get this account unless you tick them.`}
          </Notice>
        ) : null}
        {rows.length > 0 ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {rows.length > SEARCH_THRESHOLD ? (
                <SearchField
                  value={query}
                  onValueChange={setQuery}
                  aria-label={`Search ${PROJECTS_NOUN}`}
                  size="sm"
                  fieldTestId={`${testId}-search`}
                />
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                disabled={locked || visible.length === 0}
                onClick={(): void =>
                  stage((next) => ({
                    ...next,
                    checked: {
                      ...next.checked,
                      ...Object.fromEntries(
                        visible
                          .filter(
                            (row) =>
                              row.writable && (!row.sharedChat || row.uses),
                          )
                          .map((row) => [row.id, true]),
                      ),
                    },
                  }))
                }
                data-testid={`${testId}-select-all`}
              >
                Select all
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={locked || visible.length === 0}
                onClick={(): void =>
                  stage((next) => ({
                    ...next,
                    checked: {
                      ...next.checked,
                      ...Object.fromEntries(
                        visible
                          .filter((row) => row.writable)
                          .map((row) => [row.id, false]),
                      ),
                    },
                  }))
                }
                data-testid={`${testId}-clear`}
              >
                Clear
              </Button>
            </div>
            <ChoiceList
              aria-label={WORKSPACE_LABEL_PLURAL}
              height="bounded"
              data-testid={`${testId}-list`}
            >
              {visible.map((row) => {
                const checked = mcpAccountProjectChecked(row, draft);
                return (
                  <ChoiceField
                    key={row.id}
                    layout="row"
                    checked={checked}
                    disabled={locked || !row.writable}
                    onChange={(): void =>
                      stage((next) => ({
                        ...next,
                        checked: { ...next.checked, [row.id]: !checked },
                      }))
                    }
                    end={
                      row.label === null ? undefined : (
                        <Badge tone="neutral">{LABEL_TEXT[row.label]}</Badge>
                      )
                    }
                    // Positional: a project id is user-derived, and replay
                    // records attributes.
                    data-testid={`${testId}-row-${String(rows.indexOf(row))}`}
                    label={
                      <span className={REPLAY_MASK_CLASS}>{row.name}</span>
                    }
                  />
                );
              })}
            </ChoiceList>
          </>
        ) : null}
        <ErrorBanner
          className=""
          error={error}
          errorSource="mcp-account-projects-save"
          testId={`${testId}-error`}
        />
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={locked || changeCount === 0}
            onClick={save}
            data-testid={`${testId}-save`}
          >
            {pending
              ? 'Saving…'
              : changeCount > 0
                ? `Save ${String(changeCount)} ${changeCount === 1 ? 'change' : 'changes'}`
                : 'Save'}
          </Button>
          {changeCount > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={(): void => {
                setError(null);
                setStaged(null);
              }}
              data-testid={`${testId}-discard`}
            >
              Discard
            </Button>
          ) : null}
        </div>
      </div>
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
            setConfirmReplace(false);
            void run();
          }}
          onCancel={(): void => setConfirmReplace(false)}
        />
      ) : null}
    </section>
  );
}
