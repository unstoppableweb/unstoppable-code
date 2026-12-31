import { type JSX, useEffect, useRef, useState } from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { DEFAULT_VOICE_DICTATION_ENABLED } from '@canopy/desktop-shared/constants/preferences';
import type {
  BranchNamePrefixMode,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { createGitTabFailedLoadPreferences } from './git-tab-fallback-preferences';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { useGitHubCliStatus } from '@/hooks/useGitHubCliStatus';
import { useBranchDisplayStore } from '@/stores/branchDisplayStore';
import { useBranchGroupingPreferenceStore } from '@/stores/branchGroupingPreferenceStore';
import { mergeMappingsWithBuiltins } from '@canopy/desktop-shared/lib/branch-display-mapping';
import {
  SettingsSelect,
  ToggleSwitch,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { getHookTriggerDisplayName } from '@canopy/desktop-shared/hooks';
import {
  DEFAULT_MERGE_QUEUE_AGENT_HANDLING,
  isMergeQueueAgentHandling,
  type MergeQueueAgentHandling,
} from '@canopy/desktop-shared/types/github';
import { BranchDisplayMappings } from './BranchDisplayMappings';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsTextArea,
  SettingsTextField,
} from './SettingsLayout';
import { CommittedNumberField } from './advanced/CommittedNumberField';
import {
  holdsStoredPreferences,
  rowLoadFailure,
  standInRowLoad,
  unconfirmedRowLoad,
  type UnconfirmedRowLoad,
} from './stored-preference-reads';
import { GitHubDeviceSection } from './GitHubDeviceSection';
import { useHostedSettingsAvailable } from './hosted/hosted-settings-availability';

const LOAD_FAILED = "Couldn't load Git settings. Defaults are shown.";

const BRANCH_NAME_PREFIX_MODES: readonly BranchNamePrefixMode[] = [
  'github',
  'custom',
  'none',
];

function isBranchNamePrefixMode(value: string): value is BranchNamePrefixMode {
  return BRANCH_NAME_PREFIX_MODES.some((mode) => mode === value);
}

type CloneProtocol = 'https' | 'ssh';

const CLONE_PROTOCOL_OPTIONS: readonly SettingsSelectOption<CloneProtocol>[] = [
  { value: 'https', label: 'HTTPS' },
  { value: 'ssh', label: 'SSH' },
];

function isCloneProtocol(value: string): value is CloneProtocol {
  return value === 'https' || value === 'ssh';
}

const QUEUE_REMOVED_HOOK_LABEL = getHookTriggerDisplayName('pr:queue:removed');

const MERGE_QUEUE_AGENT_HANDLING_OPTIONS: readonly SettingsSelectOption<MergeQueueAgentHandling>[] =
  [
    {
      value: 'always',
      label: 'Always',
      testId: 'settings-git-merge-queue-agent-always',
    },
    {
      value: 'when_hook_absent',
      label: 'Without a project hook',
      testId: 'settings-git-merge-queue-agent-when-hook-absent',
    },
    {
      value: 'never',
      label: 'Never',
      testId: 'settings-git-merge-queue-agent-never',
    },
  ];

const MERGE_QUEUE_AGENT_HANDLING_DESCRIPTIONS: Record<
  MergeQueueAgentHandling,
  string
> = {
  always:
    'Merge starts an agent chat that adds the pull request to the merge queue, watches it, and resolves removals.',
  when_hook_absent: `Merge starts an agent chat unless the project has a "${QUEUE_REMOVED_HOOK_LABEL}" hook that isn't paused in the worktree.`,
  never: 'Merge adds the pull request to the merge queue.',
};

/**
 * Merge queue settings: whether Merge on a pull request whose base branch
 * uses a merge queue hands the merge to an agent chat. Kept here until
 * project settings can hold it per project (the redesign moves it there).
 */
export function MergeQueueSettingsSection({
  handling,
  onChange,
}: {
  readonly handling: MergeQueueAgentHandling;
  readonly onChange: (handling: MergeQueueAgentHandling) => void;
}): JSX.Element {
  return (
    <SettingsSection
      title="Merge queue"
      description="Applies when a pull request's base branch uses a GitHub merge queue."
      dataTestId="settings-git-merge-queue"
    >
      <SettingsGroup>
        <SettingsRow
          label="Agent handles the merge queue"
          htmlFor="settings-git-merge-queue-agent-handling"
          description={MERGE_QUEUE_AGENT_HANDLING_DESCRIPTIONS[handling]}
          control={
            <SettingsSelect
              id="settings-git-merge-queue-agent-handling"
              width="fit"
              options={MERGE_QUEUE_AGENT_HANDLING_OPTIONS}
              value={handling}
              onValueChange={onChange}
              data-testid="settings-git-merge-queue-agent-handling"
            />
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}

/**
 * The branch-prefix dropdown. Its GitHub option names the user's login, which
 * shows on the trigger when chosen and in the menu, so session replay blocks
 * the dropdown and its menu while a login is known; it stays recorded
 * otherwise.
 */
export function BranchNamePrefixSelect({
  id,
  username,
  value,
  onValueChange,
}: {
  id?: string;
  username: string | null;
  value: BranchNamePrefixMode;
  onValueChange: (value: string) => void;
}): JSX.Element {
  return (
    <SettingsSelect
      id={id}
      options={[
        {
          value: 'github',
          label: username ? `GitHub username (${username})` : 'GitHub username',
        },
        { value: 'custom', label: 'Custom' },
        { value: 'none', label: 'None' },
      ]}
      value={value}
      onValueChange={onValueChange}
      // The wide preset: "GitHub username (login)" does not fit the 144px
      // dropdown, and the dropdown above it and the Custom prefix field under
      // it take the same width, so the group's controls share both edges.
      width="wide"
      data-testid="settings-git-branch-prefix-mode"
      replayPrivacy={
        username ? { blockClassName: POSTHOG_REPLAY_BLOCK_CLASS } : undefined
      }
    />
  );
}

/**
 * This computer's Git settings (redesign 2026-11-23): how organization
 * projects clone, how branches are named and shown, what agents write in
 * commits and pull requests, and how they resolve conflicts. Every change
 * saves at once. Its sections show under the hosted Git page (with the
 * GitHub account above them) and on the local Git tab, so the whole page
 * reads as one; nothing shows until the stored values are read.
 *
 * Elsewhere now: the model rows (Models › Git writing), the Git executable
 * location (Advanced › Diagnostics), the per-generator Append/Replace modes
 * and plugin pickers (gone; instructions always add to the defaults), the
 * rebase resolution model (the project default), and the script timeout
 * (each project script's own timeout, defaulting to five minutes).
 */
export function GitSettingsSections(): JSX.Element | null {
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [loadError, setLoadError] = useState<InlineFailure | null>(null);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  // Whether `prefs` are what the host has stored, or the defaults shown
  // after a read that failed. The rows that save one value work on either.
  // The display name rules are saved as a whole list, so they take a change
  // only on stored values.
  const [stored, setStored] = useState(false);
  const storedRef = useRef(false);
  const [unreadRules, setUnreadRules] = useState<UnconfirmedRowLoad>({});
  const [loadVersion, setLoadVersion] = useState(0);
  const [reading, setReading] = useState(false);
  const ghStatus = useGitHubCliStatus();

  useEffect(() => {
    // Settings keeps this page while another is shown and runs this again
    // when it comes back. A read that fails then keeps the values an
    // earlier read gave; with none, the defaults show with the notice.
    let cancelled = false;
    const failed = (failure: InlineFailure, load: UnconfirmedRowLoad): void => {
      setReading(false);
      if (storedRef.current) return;
      setPrefs((held) => held ?? createGitTabFailedLoadPreferences());
      setUnreadRules(load);
      setLoadError(failure);
    };
    setReading(true);
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((p) => {
        if (cancelled) return;
        // Stand-ins are no answer: they are the defaults, read as a failure.
        if (!holdsStoredPreferences(p)) {
          failed({ error: LOAD_FAILED }, standInRowLoad(p));
          return;
        }
        const withDefaults: PreferencesData = {
          ...p,
          orgProjectCloneProtocol:
            p.orgProjectCloneProtocol === 'ssh' ? 'ssh' : 'https',
          branchNamePrefixMode: p.branchNamePrefixMode ?? 'github',
          branchNameCustomPrefix: p.branchNameCustomPrefix ?? '',
          branchNamingInstructions: p.branchNamingInstructions ?? '',
          branchDisplayMappings: mergeMappingsWithBuiltins(
            p.branchDisplayMappings ?? [],
          ),
          deleteBranchOnArchive: p.deleteBranchOnArchive ?? true,
          groupChildBranchesWithBase: p.groupChildBranchesWithBase ?? true,
          voiceDictationEnabled:
            p.voiceDictationEnabled ?? DEFAULT_VOICE_DICTATION_ENABLED,
          mergeQueueAgentHandling: isMergeQueueAgentHandling(
            p.mergeQueueAgentHandling,
          )
            ? p.mergeQueueAgentHandling
            : DEFAULT_MERGE_QUEUE_AGENT_HANDLING,
        };
        storedRef.current = true;
        setStored(true);
        setReading(false);
        setPrefs(withDefaults);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const appError = toAppError(resolveClientAppError(error));
        failed(
          appError
            ? inlineFailure(appError, LOAD_FAILED)
            : { error: LOAD_FAILED },
          unconfirmedRowLoad(error),
        );
      });
    return (): void => {
      cancelled = true;
    };
  }, [loadVersion]);

  function save(patch: Partial<PreferencesData>): void {
    if (!prefs) return;
    const next = { ...prefs, ...patch };
    setPrefs(next);
    setSaveError(null);
    void window.api
      .savePreferences(patch)
      .then((normalized: PreferencesData) => {
        // Broadcast so same-renderer subscribers (e.g. the Split PR gating
        // snapshot used by worktree rows and the PR panel) update live.
        emitPreferencesUpdated(normalized);
      })
      .catch((error: unknown) => {
        // A save can fail if userData is unavailable.
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          setSaveError(inlineFailure(appError, "Couldn't save Git settings."));
      });
  }

  // Preferences load in a moment; the page keeps its title in place without
  // flashing a loading line.
  if (!prefs) return null;

  const ghUsername = ghStatus?.username ?? null;

  return (
    <div
      className="flex flex-col gap-10"
      data-testid="settings-git-preferences"
    >
      <DesktopErrorBanner
        errorSource="settings-git-load-error"
        className=""
        error={loadError?.error}
        {...(loadError?.details === undefined
          ? {}
          : { details: loadError.details })}
        testId="settings-git-load-error"
      />
      <DesktopErrorBanner
        errorSource="settings-git-save-error"
        className=""
        error={saveError?.error}
        {...(saveError?.details === undefined
          ? {}
          : { details: saveError.details })}
        testId="settings-git-save-error"
      />

      <SettingsSection title="Repositories and branches">
        <SettingsGroup>
          <SettingsRow
            label="Clone with"
            htmlFor="settings-git-clone-protocol"
            description="How organization projects are cloned."
            control={
              <SettingsSelect
                id="settings-git-clone-protocol"
                options={CLONE_PROTOCOL_OPTIONS}
                value={prefs.orgProjectCloneProtocol ?? 'https'}
                onValueChange={(next): void => {
                  if (isCloneProtocol(next)) {
                    save({ orgProjectCloneProtocol: next });
                  }
                }}
                // The width of the dropdown in the next row.
                width="wide"
                data-testid="settings-git-clone-protocol"
              />
            }
          />
          <SettingsRow
            label="Branch name prefix"
            htmlFor="settings-git-branch-prefix-mode"
            description="Prefix for new project branch names."
            control={
              <BranchNamePrefixSelect
                id="settings-git-branch-prefix-mode"
                username={ghUsername}
                value={prefs.branchNamePrefixMode}
                onValueChange={(next): void => {
                  if (isBranchNamePrefixMode(next)) {
                    save({ branchNamePrefixMode: next });
                  }
                }}
              />
            }
          />
          {prefs.branchNamePrefixMode === 'custom' && (
            <SettingsRow
              label="Custom prefix"
              htmlFor="settings-git-branch-custom-prefix"
              control={
                <SettingsTextField
                  id="settings-git-branch-custom-prefix"
                  type="text"
                  width="wide"
                  value={prefs.branchNameCustomPrefix}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    save({ branchNameCustomPrefix: e.target.value })
                  }
                  placeholder="my-prefix"
                  data-testid="settings-git-branch-custom-prefix"
                />
              }
            />
          )}
          <SettingsRow
            label="Stack child branches"
            htmlFor="settings-git-group-child-branches-switch"
            dataTestId="settings-git-group-child-branches"
            description="Nest a worktree under the worktree its branch came from."
            control={
              <ToggleSwitch
                id="settings-git-group-child-branches-switch"
                checked={prefs.groupChildBranchesWithBase}
                label="Stack child branches"
                dataTestId="settings-git-group-child-branches-toggle"
                onChange={(next) => {
                  save({ groupChildBranchesWithBase: next });
                  useBranchGroupingPreferenceStore.getState().setEnabled(next);
                }}
              />
            }
          />
          <SettingsRow
            label="Delete fully merged branches on archive"
            htmlFor="settings-git-delete-branch-on-archive"
            description="Archiving deletes the local branch when it is fully merged."
            control={
              <ToggleSwitch
                id="settings-git-delete-branch-on-archive"
                checked={prefs.deleteBranchOnArchive}
                label="Delete fully merged branches on archive"
                dataTestId="settings-git-delete-branch-on-archive-toggle"
                onChange={() =>
                  save({ deleteBranchOnArchive: !prefs.deleteBranchOnArchive })
                }
              />
            }
          />
          <SettingsRow
            label="Delete on merge"
            htmlFor="settings-git-archive-on-merge"
            description="When a worktree's pull request merges and its checkout has no further changes, delete it once it is idle. You can restore it for the retention window."
            control={
              <ToggleSwitch
                id="settings-git-archive-on-merge"
                checked={prefs.archiveOnMerge}
                label="Delete on merge"
                dataTestId="settings-git-archive-on-merge-toggle"
                onChange={() => save({ archiveOnMerge: !prefs.archiveOnMerge })}
              />
            }
          />
        </SettingsGroup>
      </SettingsSection>

      <BranchDisplayMappings
        mappings={prefs.branchDisplayMappings}
        loadFailure={
          stored
            ? null
            : rowLoadFailure(
                unreadRules,
                {
                  run: (): void => setLoadVersion((version) => version + 1),
                  running: reading,
                },
                'settings-git-display-names-load',
              )
        }
        onSave={(mappings) => {
          if (!stored) return;
          save({ branchDisplayMappings: mappings });
          useBranchDisplayStore.getState().setMappings(mappings);
        }}
      />

      <SettingsSection
        title="Writing instructions"
        description="How agents name branches and write commits and pull requests."
      >
        <SettingsGroup blockFromReplay>
          <SettingsRow
            label="Branch names"
            htmlFor="branch-naming-instructions"
          >
            <SettingsTextArea
              id="branch-naming-instructions"
              value={prefs.branchNamingInstructions}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                save({ branchNamingInstructions: e.target.value })
              }
              placeholder="Follow the repo's naming style and keep names short."
              rows={2}
              data-testid="settings-git-branch-naming-instructions"
            />
          </SettingsRow>
          <SettingsRow label="Commit messages" htmlFor="commit-instructions">
            <SettingsTextArea
              id="commit-instructions"
              value={prefs.commitInstructions}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                save({ commitInstructions: e.target.value })
              }
              placeholder="How commit messages should read."
              rows={2}
              data-testid="settings-git-commit-instructions"
            />
          </SettingsRow>
          <SettingsRow label="Pull requests" htmlFor="pr-instructions">
            <SettingsTextArea
              id="pr-instructions"
              value={prefs.prInstructions}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                save({ prInstructions: e.target.value })
              }
              placeholder="How titles and descriptions should read."
              rows={2}
              data-testid="settings-git-pr-instructions"
            />
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="Commits and pull requests">
        <SettingsGroup>
          <SettingsRow
            label="Review commit message"
            htmlFor="settings-git-review-commit-message"
            description="Review and edit the generated message before committing."
            control={
              <ToggleSwitch
                id="settings-git-review-commit-message"
                checked={prefs.reviewCommitMessage}
                label="Review commit message"
                dataTestId="settings-git-review-commit-message-toggle"
                onChange={(next) => save({ reviewCommitMessage: next })}
              />
            }
          />
          <SettingsRow
            label="Split PR"
            htmlFor="settings-git-split-pr"
            description="Offer to split large pull requests into smaller, stacked child PRs."
            control={
              <ToggleSwitch
                id="settings-git-split-pr"
                checked={prefs.splitPrEnabled}
                label="Split PR"
                dataTestId="split-pr-enabled-toggle"
                onChange={(next) => save({ splitPrEnabled: next })}
              />
            }
          />
          {prefs.splitPrEnabled && (
            <SettingsRow
              label="Split PR threshold"
              htmlFor="settings-git-split-pr-threshold"
              description="Changed lines before the Split PR option appears."
              control={
                // Saved when the field is left, not on each key: clamping
                // as it was typed turned "75" into "505" and would not let
                // the field be cleared.
                <CommittedNumberField
                  id="settings-git-split-pr-threshold"
                  min={50}
                  max={100000}
                  value={prefs.splitPrThresholdLines}
                  onCommit={(lines) => {
                    if (lines !== null) save({ splitPrThresholdLines: lines });
                  }}
                  data-testid="split-pr-threshold-input"
                />
              }
            />
          )}
          <SettingsRow
            label="Agent rebase and auto stash resolution"
            htmlFor="settings-git-agent-rebase"
            description="An agent resolves rebase and autostash conflicts and finishes the commit and push."
            control={
              <ToggleSwitch
                id="settings-git-agent-rebase"
                checked={prefs.agentRebaseResolutionEnabled}
                label="Agent rebase and auto stash resolution"
                dataTestId="settings-git-agent-rebase-toggle"
                onChange={(next) =>
                  save({ agentRebaseResolutionEnabled: next })
                }
              />
            }
          />
        </SettingsGroup>
      </SettingsSection>

      <MergeQueueSettingsSection
        handling={prefs.mergeQueueAgentHandling}
        onChange={(handling) => save({ mergeQueueAgentHandling: handling })}
      />
    </div>
  );
}

/**
 * Settings › Git where the hosted Git page isn't offered (a local-only
 * build, the remote window): this computer's GitHub sign-in, then its Git
 * settings. With hosted account settings the rail opens the hosted page,
 * which shows the same sections under the GitHub account.
 */
export function GitTab(): JSX.Element {
  const hostedSettingsAvailable = useHostedSettingsAvailable();
  return (
    <SettingsPage title="Git" dataTestId="settings-tab-git">
      {hostedSettingsAvailable ? null : <GitHubDeviceSection />}
      <GitSettingsSections />
    </SettingsPage>
  );
}
