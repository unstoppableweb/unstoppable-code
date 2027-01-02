import {
  hasRemoteTrackingBranch,
  hasUncommittedChanges,
  hasUnpushedCommits,
  getCurrentBranch,
  getUncommittedDiff,
  stageAllChanges,
  commitWithMessage,
  pushBranch,
} from '@canopy/desktop-shared/lib/git';
import {
  buildCommitMessageModelRequest,
  generateCommitMessageWithUsage,
  parseCommitMessageModelResult,
} from '@canopy/desktop-shared/lib/commit-message-generator';
import { localMemoryEnabledFromEnv } from '@canopy/execution-engine/node/lib/native-memory';
import {
  type PrInstructionMode,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { setOutput, writeOutputFile } from '../_lib/output';
import { runWithActionEnvironment } from '../_lib/action-env';
import { takeAgentSecretValues } from '../_lib/agent-secret-values';
import { parseThinkingLevelInput } from '@canopy/execution-engine/builtin-actions/_lib/thinking';
import {
  hydrateModelRegistryFromEnv,
  resolveConfiguredModel,
} from '@canopy/execution-engine/builtin-actions/_lib/model-registry';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { redactValues } from '@canopy/execution-engine/lib/redaction';
import {
  redactNormalizedPreservingFormat,
  redactNormalizedText,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import {
  discoverWorkspaceRepos,
  type DiscoveredRepo,
} from '../_lib/repo-discovery';
import {
  assertCommittableState,
  assertPushableTarget,
  commitCheckedContent,
  CommittedIndexNotUpdatedError,
  hostHelperRequestDigest,
  identityHasUnsupportedEntry,
  PreCommitRefusedError,
  pushCheckedCommit,
  readHostHelperBatchMode,
  recordPreparedTarget,
  repoTarget,
  requireHostHelperBatchResult,
  requirePreparedTarget,
  workingTreeIdentity,
  writeHostHelperBatchRequests,
  type HostHelperBatchMode,
  type RepoTarget,
} from '../_lib/host-helper-batch';

interface CommitPushConfig {
  model: string;
  thinkingLevel: ThinkingLevel | undefined;
  instructions: string;
  instructionMode: PrInstructionMode;
}

interface CommitPushRepoResult {
  repoId: string;
  repoName: string;
  repoPath: string;
  relativePath: string;
  branchName: string;
  status: 'committed_and_pushed' | 'pushed' | 'no_changes' | 'failed';
  hadUncommittedChanges: boolean;
  hadUnpushedCommits: boolean;
  model: string;
  commitMessage: string;
  commitHash: string;
  pushed: boolean;
  error: string;
  failurePhase?: 'commit' | 'other';
  precommitFailureError?: string;
}

const DEFAULT_COMMIT_MODEL = 'haiku';
const DEFAULT_COMMIT_INSTRUCTIONS =
  'Write a concise conventional-commit style commit message. ' +
  'Subject line under 72 characters. ' +
  'Include a body only when the changes are complex enough to warrant explanation.';

function resolveInstructionMode(
  raw: string | undefined,
  fallback: PrInstructionMode,
): PrInstructionMode {
  const trimmed = raw?.trim();
  if (trimmed === 'replace' || trimmed === 'append') {
    return trimmed;
  }
  return fallback;
}

function resolveCommitConfig(env: NodeJS.ProcessEnv): CommitPushConfig {
  return {
    model: resolveConfiguredModel(
      env.INPUT_COMMIT_MODEL ??
        getBrandEnv(env, 'PREF_COMMIT_GENERATION_MODEL'),
      DEFAULT_COMMIT_MODEL,
    ),
    thinkingLevel: parseThinkingLevelInput(
      env.INPUT_COMMIT_THINKING_LEVEL ??
        getBrandEnv(env, 'PREF_COMMIT_GENERATION_THINKING_LEVEL'),
      { field: 'commit_thinking_level', fallback: 'off' },
    ),
    instructions:
      env.INPUT_COMMIT_INSTRUCTIONS ??
      getBrandEnv(env, 'PREF_COMMIT_INSTRUCTIONS') ??
      '',
    instructionMode: resolveInstructionMode(
      env.INPUT_COMMIT_INSTRUCTION_MODE ??
        getBrandEnv(env, 'PREF_COMMIT_INSTRUCTION_MODE'),
      'append',
    ),
  };
}

function buildCommitInstructions(config: CommitPushConfig): string {
  if (config.instructionMode === 'replace' && config.instructions.trim()) {
    return config.instructions.trim();
  }

  if (config.instructions.trim()) {
    return `${DEFAULT_COMMIT_INSTRUCTIONS}\n\nAdditional instructions:\n${config.instructions.trim()}`;
  }

  return DEFAULT_COMMIT_INSTRUCTIONS;
}

function getUnderlyingErrorText(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const maybeStderr = (error as { stderr?: unknown }).stderr;
    if (typeof maybeStderr === 'string' && maybeStderr.trim().length > 0) {
      return maybeStderr.trim();
    }
  }

  return error instanceof Error ? error.message : String(error);
}

function renderSummary(results: CommitPushRepoResult[]): string {
  const committedCount = results.filter(
    (result) => result.status === 'committed_and_pushed',
  ).length;
  const pushedCount = results.filter(
    (result) => result.status === 'pushed',
  ).length;
  const noopCount = results.filter(
    (result) => result.status === 'no_changes',
  ).length;
  const failedCount = results.filter(
    (result) => result.status === 'failed',
  ).length;

  const repoLines = results.map((result) => {
    const details = [
      `id=${result.repoId}`,
      `path=${result.relativePath}`,
      `branch=${result.branchName || '(unknown)'}`,
    ];

    if (result.commitHash) {
      details.push(`commit=${result.commitHash}`);
    }

    if (result.error) {
      details.push(`error=${result.error}`);
    }

    return `- ${result.status}: ${result.repoName} (${details.join(', ')})`;
  });

  return [
    '# Git Commit + Push',
    '',
    `- Repo count: ${String(results.length)}`,
    `- Committed and pushed: ${String(committedCount)}`,
    `- Pushed only: ${String(pushedCount)}`,
    `- No changes: ${String(noopCount)}`,
    `- Failed: ${String(failedCount)}`,
    '',
    '## Repo Results',
    ...repoLines,
    '',
  ].join('\n');
}

async function resolveCommitMessage(
  repo: DiscoveredRepo,
  config: CommitPushConfig,
  mode: HostHelperBatchMode,
  branchName: string,
  diff: string,
): Promise<{
  message: string;
  checked?: { identity: string; target: RepoTarget };
} | null> {
  if (mode.kind === 'inline') {
    const generated = await generateCommitMessageWithUsage({
      repoPath: repo.repoPath,
      branchName,
      diff,
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      localMemoryEnabled: localMemoryEnabledFromEnv(),
      instructions: buildCommitInstructions(config),
      instructionMode: 'replace',
    });
    if (generated.source !== 'model') {
      throw new Error(
        'Commit message generation returned fallback content instead of model output.',
      );
    }
    return { message: generated.message };
  }
  const request = buildCommitMessageModelRequest({
    branchName,
    diff,
    instructions: buildCommitInstructions(config),
    instructionMode: 'replace',
  });
  const { identity, target } = await workingTreeIdentity(repo.repoPath);
  if (identityHasUnsupportedEntry(identity))
    throw new Error(
      'The changes include a submodule or another entry that is not a file or symlink, so a host-run helper cannot check them. Nothing was committed or pushed for it.',
    );
  assertPushableTarget(target);
  await assertCommittableState(repo.repoPath);
  const digest = hostHelperRequestDigest(repo.repoPath, request, identity);
  if (mode.kind === 'prepare') {
    mode.requests.push({ digest, ...request });
    return null;
  }
  const message = parseCommitMessageModelResult(
    requireHostHelperBatchResult(mode, digest).structured,
  );
  if (message === null)
    throw new Error('The model did not return a commit message.');
  return { message, checked: { identity, target } };
}

async function processRepo(
  repo: DiscoveredRepo,
  config: CommitPushConfig,
  secretValues: readonly string[],
  mode: HostHelperBatchMode,
): Promise<CommitPushRepoResult | null> {
  let branchName = '';
  let commitMessage = '';
  let commitHash = '';
  let hadUncommittedChanges = false;
  let hadUnpushedCommits = false;
  let pushed = false;

  try {
    branchName = await getCurrentBranch(repo.repoPath);
    hadUncommittedChanges = await hasUncommittedChanges(repo.repoPath);

    const hasTracking = await hasRemoteTrackingBranch(repo.repoPath);
    if (hasTracking) {
      hadUnpushedCommits = await hasUnpushedCommits(repo.repoPath);
    } else {
      hadUnpushedCommits = true;
    }

    if (!hadUncommittedChanges && !hadUnpushedCommits) {
      return {
        repoId: repo.repoId,
        repoName: repo.repoName,
        repoPath: repo.repoPath,
        relativePath: repo.relativePath,
        branchName,
        status: 'no_changes',
        hadUncommittedChanges: false,
        hadUnpushedCommits: false,
        model: config.model,
        commitMessage: '',
        commitHash: '',
        pushed: false,
        error: '',
      };
    }

    if (mode.kind === 'prepare' && !hadUncommittedChanges) {
      const target = await repoTarget(repo.repoPath);
      assertPushableTarget(target);
      recordPreparedTarget(mode, repo.repoPath, target);
      return null;
    }

    if (hadUncommittedChanges) {
      const diff = await getUncommittedDiff(repo.repoPath);
      const generatedMessage = await resolveCommitMessage(
        repo,
        config,
        mode,
        branchName,
        diff,
      );
      if (generatedMessage === null) return null;
      commitMessage = redactNormalizedPreservingFormat(
        generatedMessage.message,
        secretValues,
      );
      if (generatedMessage.checked) {
        const { identity, target } = generatedMessage.checked;
        try {
          commitHash = await commitCheckedContent({
            repoPath: repo.repoPath,
            identity,
            target,
            message: commitMessage,
          });
        } catch (error) {
          if (
            !(error instanceof PreCommitRefusedError) &&
            !(error instanceof CommittedIndexNotUpdatedError)
          )
            throw error;
          return {
            repoId: repo.repoId,
            repoName: repo.repoName,
            repoPath: repo.repoPath,
            relativePath: repo.relativePath,
            branchName,
            status: 'failed',
            hadUncommittedChanges,
            hadUnpushedCommits,
            model: config.model,
            commitMessage,
            commitHash:
              error instanceof CommittedIndexNotUpdatedError
                ? error.commitHash
                : '',
            pushed: false,
            error: redactNormalizedText(error.message, secretValues),
            failurePhase: 'commit',
            ...(error instanceof PreCommitRefusedError
              ? { precommitFailureError: error.hookOutput }
              : {}),
          };
        }
        await pushCheckedCommit({
          repoPath: repo.repoPath,
          target,
          commit: commitHash,
        });
        return {
          repoId: repo.repoId,
          repoName: repo.repoName,
          repoPath: repo.repoPath,
          relativePath: repo.relativePath,
          branchName,
          status: 'committed_and_pushed',
          hadUncommittedChanges,
          hadUnpushedCommits: true,
          model: config.model,
          commitMessage,
          commitHash,
          pushed: true,
          error: '',
        };
      }
      await stageAllChanges(repo.repoPath);
      try {
        commitHash = await commitWithMessage(repo.repoPath, commitMessage);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const precommitFailureError = getUnderlyingErrorText(error);
        return {
          repoId: repo.repoId,
          repoName: repo.repoName,
          repoPath: repo.repoPath,
          relativePath: repo.relativePath,
          branchName,
          status: 'failed',
          hadUncommittedChanges,
          hadUnpushedCommits,
          model: config.model,
          commitMessage,
          commitHash,
          pushed,
          error: redactNormalizedText(message, secretValues),
          failurePhase: 'commit',
          precommitFailureError,
        };
      }
      hadUnpushedCommits = true;
    }

    if (hadUnpushedCommits) {
      if (mode.kind === 'apply') {
        const target = await repoTarget(repo.repoPath);
        assertPushableTarget(target);
        requirePreparedTarget(mode, repo.repoPath, target);
        await pushCheckedCommit({
          repoPath: repo.repoPath,
          target,
          commit: target.head,
        });
      } else {
        await pushBranch(repo.repoPath);
      }
      pushed = true;
    }

    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      repoPath: repo.repoPath,
      relativePath: repo.relativePath,
      branchName,
      status: hadUncommittedChanges ? 'committed_and_pushed' : 'pushed',
      hadUncommittedChanges,
      hadUnpushedCommits,
      model: config.model,
      commitMessage,
      commitHash,
      pushed,
      error: '',
    };
  } catch (error) {
    if (mode.kind === 'prepare') return null;
    const message = error instanceof Error ? error.message : String(error);
    return {
      repoId: repo.repoId,
      repoName: repo.repoName,
      repoPath: repo.repoPath,
      relativePath: repo.relativePath,
      branchName,
      status: 'failed',
      hadUncommittedChanges,
      hadUnpushedCommits,
      model: config.model,
      commitMessage,
      commitHash,
      pushed,
      error: redactNormalizedText(message, secretValues),
      failurePhase: 'other',
    };
  }
}

export async function runGitCommitPushAction(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await runWithActionEnvironment(env, async () => {
    const secretValues = takeAgentSecretValues(env);
    hydrateModelRegistryFromEnv();
    const config = resolveCommitConfig(env);
    const repos = await discoverWorkspaceRepos();
    const results: CommitPushRepoResult[] = [];

    const mode = readHostHelperBatchMode(env);

    for (const repo of repos) {
      const result = await processRepo(repo, config, secretValues, mode);
      if (result) results.push(result);
    }
    if (mode.kind === 'prepare') {
      writeHostHelperBatchRequests(mode);
      return;
    }

    const committedCount = results.filter(
      (result) => result.status === 'committed_and_pushed',
    ).length;
    const pushedCount = results.filter(
      (result) => result.status === 'pushed',
    ).length;
    const noopCount = results.filter(
      (result) => result.status === 'no_changes',
    ).length;
    const failedCount = results.filter(
      (result) => result.status === 'failed',
    ).length;

    const redactedResults = results.map((result) => ({
      ...result,
      commitMessage: redactNormalizedPreservingFormat(
        result.commitMessage,
        secretValues,
      ),
      error: redactValues(result.error, secretValues),
      precommitFailureError:
        result.precommitFailureError === undefined
          ? undefined
          : redactNormalizedPreservingFormat(
              result.precommitFailureError,
              secretValues,
            ),
    }));

    setOutput('results_json', JSON.stringify(redactedResults));
    writeOutputFile(
      'results_file',
      'git-commit-push-results.json',
      `${JSON.stringify(redactedResults, null, 2)}\n`,
    );
    writeOutputFile(
      'summary_file',
      'git-commit-push-summary.md',
      renderSummary(redactedResults),
    );
    setOutput('repo_count', String(results.length));
    setOutput('committed_count', String(committedCount));
    setOutput('pushed_count', String(pushedCount));
    setOutput('noop_count', String(noopCount));
    setOutput('failed_count', String(failedCount));
    setOutput('has_failures', failedCount > 0 ? 'true' : 'false');
    if (
      mode.kind === 'apply' &&
      results.some(
        (result) =>
          result.status === 'failed' &&
          result.failurePhase === 'commit' &&
          result.commitHash !== '',
      )
    )
      throw new Error(
        "Couldn't finish the commit step because a local commit needs index reconciliation. Check git status and reconcile staging before continuing.",
      );
  });
}
