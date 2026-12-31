import {
  runHelperThroughWorker,
  linkHelperAbort,
} from '../helper-runs/helper-runs';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  generatePrContentWithUsage,
  type GeneratePrContentOptions,
  type PrContent,
} from '@canopy/desktop-shared/lib/github-pr-generator';
import {
  formatBranchAsTitle,
  getStructuredHelperQueryErrorUsage,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';
import { isModelBlockedByStoredPolicy } from './model-policy-state';
import {
  buildHelperPluginRunOptions,
  finalizeObservedHelperTask,
  markObservedHelperTaskAiCreditsRouted,
  startObservedHelperTask,
  type HelperAuditContext,
} from './helper-observed-task';
import { createHelperTranscriptObserver } from './helper-transcript-observer';
import { runWithOptionalHelperPlugins } from './helper-plugin-resolution';
import { readLocalMemoryEnabledPreference } from './preferences-store';
import {
  codexStructuredHelperRunner,
  createStructuredHelperRunner,
  structuredHelperReadOnlyPermission,
} from '../integration/structured-helper-dispatch';

export type {
  GeneratePrContentOptions,
  PrContent,
} from '@canopy/desktop-shared/lib/github-pr-generator';

export type GeneratePrContentAuditContext = HelperAuditContext;

const PR_GENERATION_MODEL_POLICY_REFUSAL =
  'PR content generation was skipped: this model is blocked by your organization policy.';

export interface GenerateObservedPrContentOptions extends Omit<
  GeneratePrContentOptions,
  'localMemoryEnabled'
> {
  auditContext?: GeneratePrContentAuditContext;
  pluginSelections?: ChatTabPluginSelections;
}

export async function generatePrContent(
  options: GenerateObservedPrContentOptions,
): Promise<PrContent> {
  const taskKey = `helper:pr-generation:${options.repoPath}:${Date.now()}`;
  const auditContext = options.auditContext;
  startObservedHelperTask({
    taskKey,
    eventType: 'pr_generation',
    label: 'PR Content Generation',
    model: options.model,
    auditContext,
  });

  const effectiveWorkspaceId = options.workspaceId ?? auditContext?.projectId;

  const workOwner = await resolveHelperWorkOwner({
    ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
  });
  if (await isModelBlockedByStoredPolicy(options.model, workOwner)) {
    finalizeObservedHelperTask(
      taskKey,
      'failure',
      PR_GENERATION_MODEL_POLICY_REFUSAL,
    );
    return {
      title: formatBranchAsTitle(options.branchName),
      body: options.commitLog ? `## Changes\n\n${options.commitLog}` : '',
    };
  }

  let disposeInvocation: (() => void) | undefined;
  try {
    const invocation = await resolveHelperInvocation(options.model, undefined, {
      signal: options.abortController?.signal,
      ...(effectiveWorkspaceId !== undefined
        ? { workspaceId: effectiveWorkspaceId }
        : {}),
    });
    disposeInvocation = invocation.dispose;
    markObservedHelperTaskAiCreditsRouted(
      taskKey,
      invocation.aiCreditsRouted,
      invocation.accountProxyRouted === true,
    );
    const localMemoryEnabled = await readLocalMemoryEnabledPreference();
    const result = await runHelperThroughWorker({
      kind: 'pr_generation',
      model: options.model,
      scope: {
        ...(effectiveWorkspaceId !== undefined
          ? { workspaceId: effectiveWorkspaceId }
          : {}),
        ...(auditContext?.worktreeId !== undefined
          ? { worktreeId: auditContext.worktreeId }
          : {}),
      },
      origin: 'client',
      workOwner,
      signal: options.abortController?.signal,
      launch: async (workerSignal) => {
        const unlink = options.abortController
          ? linkHelperAbort(workerSignal, options.abortController)
          : (): void => undefined;
        try {
          return await runWithOptionalHelperPlugins(
            buildHelperPluginRunOptions({
              helperName: 'pr-generation',
              model: options.model,
              pluginSelections: options.pluginSelections,
              auditContext,
            }),
            (pluginRuntime) =>
              generatePrContentWithUsage(
                {
                  ...options,
                  localMemoryEnabled,
                  model: invocation.sdkModel ?? options.model,
                  workspaceId: effectiveWorkspaceId,
                  claudeEnvOverride: {
                    ...options.claudeEnvOverride,
                    ...invocation.envOverride,
                  },
                  ...(invocation.codexConfig
                    ? { codexConfigOverride: invocation.codexConfig }
                    : {}),
                  executionHarness: invocation.harness,
                  waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                  transcriptObserver: createHelperTranscriptObserver(taskKey),
                  pluginRuntime,
                  codexRunner: codexStructuredHelperRunner,
                },
                createStructuredHelperRunner({
                  kind: 'pr_generation',
                  label: 'PR Content Generation',
                  provider:
                    invocation.providerType === 'ollama' ? 'ollama' : 'claude',
                  projectId: effectiveWorkspaceId,
                  worktreeId: auditContext?.worktreeId,
                  linkTarget: auditContext
                    ? {
                        page: 'main',
                        kind: 'worktree-chat',
                        projectId: auditContext.projectId,
                        worktreeId: auditContext.worktreeId,
                        planId: auditContext.planId,
                      }
                    : undefined,
                  permission: structuredHelperReadOnlyPermission(),
                  settingSources: ['user', 'project', 'local'],
                  executionHarness: invocation.harness,
                }),
              ),
          );
        } finally {
          unlink();
        }
      },
      usageOf: (result) => result.usage,
    });
    if (result.source === 'model') {
      finalizeObservedHelperTask(taskKey, 'success', undefined, result.usage);
    } else {
      finalizeObservedHelperTask(taskKey, 'failure');
    }
    return result.content;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    finalizeObservedHelperTask(
      taskKey,
      'failure',
      detail,
      getStructuredHelperQueryErrorUsage(error),
    );
    throw error;
  } finally {
    disposeInvocation?.();
  }
}
