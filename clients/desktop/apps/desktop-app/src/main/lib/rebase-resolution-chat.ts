import type { BrowserWindow } from 'electron';
import {
  requireProviderForModel,
  normalizeThinkingForProvider,
  resolveKnownModel,
  type AgentProviderType,
  type ChatModel,
  type PersistedChatMessage,
  type PersistedChatTab,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { isUnavailableLocalModel } from './model-availability';
import {
  NoDispatchableModelError,
  requireLaneAwareDefaultSelection,
} from './default-model-lane-resolver';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { RebaseResolutionChatNotStartedError } from './rebase-resolution-launch-error';

let generatedIdCounter = 0;

function nextGeneratedId(prefix: string): string {
  generatedIdCounter += 1;
  return `${prefix}-rebase-${Date.now()}-${generatedIdCounter}`;
}

export type RebaseResolutionKind = 'rebase_conflict' | 'stash_pop_conflict';

interface ResolutionContext {
  kind: RebaseResolutionKind;
  repoName: string;
  branchName: string;
  repoPath: string;
  commitMessage?: string;
  errorMessage: string;
}

function buildInitialTitle(context: ResolutionContext): string {
  return context.kind === 'rebase_conflict'
    ? `Resolve rebase conflicts in ${context.repoName}`
    : `Resolve stash-pop conflicts in ${context.repoName}`;
}

function buildPromptText(context: ResolutionContext): string {
  const header =
    context.kind === 'rebase_conflict'
      ? `A \`git pull --rebase --autostash\` on branch \`${context.branchName}\` in repo \`${context.repoName}\` left the working tree mid-rebase with unresolved conflicts.`
      : `A \`git pull --rebase --autostash\` on branch \`${context.branchName}\` in repo \`${context.repoName}\` completed the rebase but the autostash could not be re-applied — the stash entry is retained and the working tree has conflict markers.`;

  const state =
    context.kind === 'rebase_conflict'
      ? [
          'Current state:',
          `- The repo is mid-rebase (\`.git/rebase-merge\` / \`.git/rebase-apply\` is present).`,
          `- Conflicting files are listed as "Unmerged paths" in \`git status\`.`,
          `- No stash apply has happened yet (the autostash is being held until the rebase completes or is aborted).`,
        ].join('\n')
      : [
          'Current state:',
          `- The rebase itself completed successfully.`,
          `- When git popped the autostash back, one or more files conflicted.`,
          `- The autostashed entry is still present in \`git stash list\` as a safety net.`,
          `- Conflicting files are listed as "Unmerged paths" in \`git status\`.`,
        ].join('\n');

  const commitPlan = context.commitMessage
    ? `The original commit message (pre-reviewed by the user) is:\n\n\`\`\`\n${context.commitMessage}\n\`\`\``
    : "No pre-reviewed commit message was provided — generate one that follows this repo's conventions once the conflicts are resolved and you have staged the final tree.";

  const gitError = context.errorMessage.trim()
    ? `The git command failed with:\n\n\`\`\`\n${context.errorMessage.trim()}\n\`\`\``
    : '';

  const steps = [
    `Repo path: \`${context.repoPath}\``,
    '',
    'Your task:',
    context.kind === 'rebase_conflict'
      ? '1. Inspect `git status` and the conflicting files. Resolve each conflict while preserving the intent of both sides (my in-flight work and the incoming remote commits).'
      : '1. Inspect `git status` and the conflicting files. Resolve each conflict while preserving the intent of both sides (my in-flight work from the autostash and the now-rebased local branch).',
    context.kind === 'rebase_conflict'
      ? '2. `git add` the resolved files and run `git rebase --continue` until the rebase completes. If more conflicts appear during continuation, resolve each one the same way.'
      : '2. `git add` the resolved files (this completes the in-progress merge from the stash pop).',
    context.kind === 'rebase_conflict'
      ? '3. After the rebase finishes, confirm that `git status` is clean of unmerged paths. The autostash (if any) will have been popped automatically — if it conflicted, fall back into the stash-pop resolution workflow.'
      : '3. Once there are no unmerged paths, drop the retained autostash entry with `git stash drop stash@{0}` (confirm it is the autostash entry first via `git stash list`).',
    `4. Stage all remaining changes with \`git add -A\`, then create a single commit with \`git commit -m "<message>"\`.`,
    '5. Push the branch with `git push -u origin HEAD`.',
    '6. Summarize what you resolved and report that the commit-and-push completed.',
    '',
    'Do NOT `git rebase --abort` or `git stash drop` without finishing the resolution — the user explicitly asked to complete this flow.',
    'If at any point you cannot proceed safely (e.g., the conflicts require human judgment about intent), stop and describe exactly what you need from the user.',
  ].join('\n');

  const sections = [header, state, commitPlan];
  if (gitError) {
    sections.push(gitError);
  }
  sections.push(steps);
  return sections.join('\n\n');
}

function buildInitialMessages(args: {
  context: ResolutionContext;
  userMessageId: string;
  promptText: string;
}): PersistedChatMessage[] {
  const timestamp = Date.now();
  return [
    {
      id: nextGeneratedId('msg'),
      role: 'system',
      blocks: [
        {
          type: 'rebase_resolution_info',
          kind: args.context.kind,
          repoName: args.context.repoName,
          branchName: args.context.branchName,
          timestamp,
        },
      ],
      timestamp,
    },
    {
      id: args.userMessageId,
      role: 'user',
      blocks: [{ type: 'text', text: args.promptText }],
      timestamp,
    },
  ];
}

async function resolveModelAndThinking(
  prefs: PreferencesData,
  projectId: string,
): Promise<{
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: 'claude' | 'codex';
  thinkingLevel: ThinkingLevel;
}> {
  const configuredModel = prefs.agentRebaseResolutionModel;
  if (configuredModel && isUnavailableLocalModel(configuredModel)) {
    throw new NoDispatchableModelError('local-model-unavailable');
  }
  const explicitModel = configuredModel
    ? resolveKnownModel(configuredModel)
    : undefined;
  const usesAntigravityDefault =
    prefs.defaultWorktreeProvider === 'antigravity';
  const laneSelection = explicitModel
    ? undefined
    : await requireLaneAwareDefaultSelection(
        prefs,
        'worktree',
        { workspaceId: projectId },
        usesAntigravityDefault ? 'claude' : undefined,
        !usesAntigravityDefault,
      );
  const laneModel = laneSelection
    ? (resolveKnownModel(laneSelection.model) ?? laneSelection.model)
    : undefined;
  const model = explicitModel ?? laneModel;
  if (!model) {
    throw new NoDispatchableModelError('billing-lane');
  }
  const providerType = requireProviderForModel(model);
  const executionHarness = resolveFreshPinHarness(model, {
    intent: 'rebase-chat',
  });
  if (
    !explicitModel &&
    usesAntigravityDefault &&
    executionHarness !== 'claude' &&
    executionHarness !== 'codex'
  ) {
    throw new NoDispatchableModelError('billing-lane');
  }
  if (!executionHarness) {
    throw new Error(
      `No execution harness is available for rebase resolution model "${model}".`,
    );
  }
  if (executionHarness === 'antigravity')
    throw new Error(
      'Google subscription models are not available for automatic rebase resolution.',
    );
  if (executionHarness === 'cursor')
    throw new Error('Cursor is not available for automatic rebase resolution.');
  if (executionHarness === 'opencode')
    throw new Error('OpenCode is not available for rebase helpers.');
  if (executionHarness === 'copilot')
    throw new Error(
      'Copilot is not available for automatic rebase resolution.',
    );
  const configuredThinking = prefs.agentRebaseResolutionThinkingLevel;
  const thinkingLevel = normalizeThinkingForProvider(
    configuredThinking ??
      laneSelection?.thinkingLevel ??
      prefs.defaultWorktreeModelByProvider[providerType]?.thinkingLevel ??
      'medium',
    executionHarness,
  );
  return { model, providerType, executionHarness, thinkingLevel };
}

export interface LaunchRebaseResolutionChatResult {
  chatId: string;
}

type LaunchRebaseResolutionChatArgs = {
  projectId: string;
  worktreeId: string;
  prefs: PreferencesData;
  context: ResolutionContext;
  getWindow: () => BrowserWindow | null;
  activateTab?: boolean;
  caller?: CanopyCallerDescriptor;
};

interface PreparedRebaseResolutionChat {
  chatId: string;
  userMessageId: string;
  promptText: string;
  tab: PersistedChatTab;
}

async function prepareRebaseResolutionChat(
  args: LaunchRebaseResolutionChatArgs,
): Promise<PreparedRebaseResolutionChat> {
  const [modelSelection, approvalMode] = await Promise.all([
    resolveModelAndThinking(args.prefs, args.projectId),
    resolvePersistedApprovalMode(args.projectId, args.worktreeId),
  ]);
  const { model, providerType, executionHarness, thinkingLevel } =
    modelSelection;
  const chatId = nextGeneratedId('chat');
  const userMessageId = nextGeneratedId('msg');
  const promptText = buildPromptText(args.context);

  const tab: PersistedChatTab = {
    id: chatId,
    title: buildInitialTitle(args.context),
    messages: buildInitialMessages({
      context: args.context,
      userMessageId,
      promptText,
    }),
    createdAt: new Date().toISOString(),
    thinkingLevel,
    model,
    providerType,
    executionHarness,
    approvalMode,
    ...newChatPluginDefaultsStamp(args.projectId),
  };
  return { chatId, userMessageId, promptText, tab };
}

export async function launchRebaseResolutionChat(
  args: LaunchRebaseResolutionChatArgs,
): Promise<LaunchRebaseResolutionChatResult> {
  let createdTitle: string | undefined;
  try {
    const { chatId, userMessageId, promptText, tab } =
      await prepareRebaseResolutionChat(args);
    const { projectId, worktreeId } = args;
    const { admitMainPromptChat } = await import('./main-prompt-chat');
    const admitted = await admitMainPromptChat(
      { projectId, worktreeId, tab, userMessageId, text: promptText },
      {
        caller: args.caller,
        getWindow: args.getWindow,
        requiresWindow: true,
        activateTab: args.activateTab ?? true,
        source: 'person',
        approvalCeiling: () =>
          resolvePersistedApprovalMode(projectId, worktreeId),
        onCreated: () => {
          createdTitle = tab.title;
        },
      },
    );
    if ((await admitted.start()) === 'removed')
      throw new Error('The chat was closed before it could start.');
    return { chatId };
  } catch (error) {
    if (error instanceof NoDispatchableModelError) throw error;
    throw new RebaseResolutionChatNotStartedError(error, createdTitle);
  }
}
