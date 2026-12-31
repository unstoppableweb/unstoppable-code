import {
  linkHelperAbort,
  runHelperThroughWorker,
} from '../helper-runs/helper-runs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  isDataModelDiffGenerationResult,
  isLogicDiffDiagram,
  isReviewAnnotationSet,
  type AgentModelConfig,
  type ChatModel,
  type DataModelDiffGenerationResult,
  type LogicDiffDiagram,
  type ReviewAnnotation,
  type ReviewAnnotationSet,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { runCodexStructuredHelperQuery } from '@canopy/desktop-shared/lib/structured-helper-query';
import {
  DATA_MODEL_DIFF_GENERATION_JSON_SCHEMA,
  LOGIC_DIFF_DIAGRAM_JSON_SCHEMA,
} from '@canopy/desktop-shared/lib/plan-diagram-prompts';
import {
  REVIEW_ANNOTATIONS_JSON_SCHEMA,
  buildCodeReviewDiagramUserPrompt,
  buildReviewAnnotationsSystemPrompt,
  buildReviewDataModelDiffSystemPrompt,
  buildReviewLogicDiffSystemPrompt,
} from '@canopy/desktop-shared/lib/code-review-prompts';
import type { HelperTranscriptObserver } from '@canopy/desktop-shared/lib/helper-transcript';
import type { HelperUsage } from '@canopy/core-runtime/node/agent/session';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import { readLocalMemoryEnabledPreference } from './preferences-store';
import { isPathInside } from './path-safety';
import type { ReviewRepoRef } from './code-review-diff';
import {
  codexStructuredHelperRunner,
  runDesktopClaudeStructuredHelperQuery,
} from '../integration/structured-helper-dispatch';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';

export interface CodeReviewGeneratorBaseOptions {
  userInitiated?: boolean;
  diffBundleText: string;
  repoPath: string;
  projectId: string;
  model: ChatModel;
  modelConfig?: AgentModelConfig;
  thinkingLevel: ThinkingLevel;
  transcriptObserver?: HelperTranscriptObserver;
  signal?: AbortSignal;
}

function buildHelperRoutingOptions(options: CodeReviewGeneratorBaseOptions): {
  allowNoNativeAuthFallback: boolean;
  workspaceId: string;
} {
  return {
    allowNoNativeAuthFallback: options.userInitiated === true,
    workspaceId: options.projectId,
  };
}

async function seedTranscript(
  options: CodeReviewGeneratorBaseOptions,
  systemPrompt: string,
  userMessage: string,
  submittedText: string,
  provider: 'claude' | 'codex' | 'ollama',
): Promise<void> {
  await options.transcriptObserver?.seed({
    provider,
    originalText: userMessage,
    submittedText,
    systemPrompt,
  });
}

export type GenerateReviewAnnotationsOptions = CodeReviewGeneratorBaseOptions;

export interface GenerateReviewAnnotationsResult {
  value: ReviewAnnotationSet | null;
  usage: HelperUsage;
}

export async function generateReviewAnnotations(
  options: GenerateReviewAnnotationsOptions,
): Promise<GenerateReviewAnnotationsResult> {
  options.signal?.throwIfAborted();
  const systemPrompt = buildReviewAnnotationsSystemPrompt();
  const userMessage = buildCodeReviewDiagramUserPrompt(options.diffBundleText);
  const invocation = await resolveHelperInvocation(
    options.model,
    undefined,
    buildHelperRoutingOptions(options),
  );
  try {
    options.signal?.throwIfAborted();
    return await runHelperThroughWorker({
      kind: 'code_review_annotations',
      model: options.model,
      scope: { workspaceId: options.projectId },
      origin: options.userInitiated === true ? 'client' : 'system',
      ...(options.signal ? { signal: options.signal } : {}),
      launch: async (workerSignal) => {
        const abortController = new AbortController();
        const unlinkAbort = linkHelperAbort(workerSignal, abortController);
        try {
          if (invocation.harness === 'codex') {
            const combinedPrompt = `${systemPrompt}\n\n${userMessage}`;
            await seedTranscript(
              options,
              systemPrompt,
              userMessage,
              combinedPrompt,
              invocation.providerType,
            );
            const result =
              await runCodexStructuredHelperQuery<ReviewAnnotationSet>({
                waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                runner: codexStructuredHelperRunner,
                repoPath: options.repoPath,
                model: invocation.sdkModel ?? options.model,
                systemPrompt,
                userMessage,
                combinedPrompt,
                schema: REVIEW_ANNOTATIONS_JSON_SCHEMA,
                thinkingLevel: options.thinkingLevel,
                modelConfig: options.modelConfig,
                workspaceId: options.projectId,
                localMemoryEnabled: await readLocalMemoryEnabledPreference(),
                transcriptObserver: options.transcriptObserver,
                isResult: isReviewAnnotationSet,
                abortController,
                ...(invocation.codexConfig
                  ? { codexConfigOverride: invocation.codexConfig }
                  : {}),
              });
            return { value: result.value, usage: result.usage };
          }

          await seedTranscript(
            options,
            systemPrompt,
            userMessage,
            userMessage,
            invocation.providerType,
          );
          const result =
            await runDesktopClaudeStructuredHelperQuery<ReviewAnnotationSet>({
              spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
              repoPath: options.repoPath,
              model: invocation.sdkModel ?? options.model,
              provider:
                invocation.providerType === 'ollama' ? 'ollama' : 'claude',
              maxTurns: 16,
              systemPrompt,
              userMessage,
              schema: REVIEW_ANNOTATIONS_JSON_SCHEMA,
              thinkingLevel: options.thinkingLevel,
              workspaceId: options.projectId,
              localMemoryEnabled: await readLocalMemoryEnabledPreference(),
              transcriptObserver: options.transcriptObserver,
              isResult: isReviewAnnotationSet,
              abortController,
              claudeEnvOverride: invocation.envOverride,
              waitForQuotaRecovery: invocation.waitForQuotaRecovery,
            });
          return { value: result.value, usage: result.usage };
        } finally {
          unlinkAbort();
        }
      },
      usageOf: (r) => r.usage,
    });
  } finally {
    invocation.dispose?.();
  }
}

export type GenerateReviewLogicDiffOptions = CodeReviewGeneratorBaseOptions;

export interface GenerateReviewLogicDiffResult {
  value: LogicDiffDiagram | null;
  usage: HelperUsage;
}

export async function generateReviewLogicDiff(
  options: GenerateReviewLogicDiffOptions,
): Promise<GenerateReviewLogicDiffResult> {
  options.signal?.throwIfAborted();
  const systemPrompt = buildReviewLogicDiffSystemPrompt();
  const userMessage = buildCodeReviewDiagramUserPrompt(options.diffBundleText);
  const invocation = await resolveHelperInvocation(
    options.model,
    undefined,
    buildHelperRoutingOptions(options),
  );
  try {
    options.signal?.throwIfAborted();
    return await runHelperThroughWorker({
      kind: 'code_review_diagram',
      model: options.model,
      scope: { workspaceId: options.projectId },
      origin: options.userInitiated === true ? 'client' : 'system',
      ...(options.signal ? { signal: options.signal } : {}),
      launch: async (workerSignal) => {
        const abortController = new AbortController();
        const unlinkAbort = linkHelperAbort(workerSignal, abortController);
        try {
          if (invocation.harness === 'codex') {
            const combinedPrompt = `${systemPrompt}\n\n${userMessage}`;
            await seedTranscript(
              options,
              systemPrompt,
              userMessage,
              combinedPrompt,
              invocation.providerType,
            );
            const result =
              await runCodexStructuredHelperQuery<LogicDiffDiagram>({
                waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                runner: codexStructuredHelperRunner,
                repoPath: options.repoPath,
                model: invocation.sdkModel ?? options.model,
                systemPrompt,
                userMessage,
                combinedPrompt,
                schema: LOGIC_DIFF_DIAGRAM_JSON_SCHEMA,
                thinkingLevel: options.thinkingLevel,
                modelConfig: options.modelConfig,
                workspaceId: options.projectId,
                localMemoryEnabled: await readLocalMemoryEnabledPreference(),
                transcriptObserver: options.transcriptObserver,
                isResult: isLogicDiffDiagram,
                abortController,
                ...(invocation.codexConfig
                  ? { codexConfigOverride: invocation.codexConfig }
                  : {}),
              });
            return { value: result.value, usage: result.usage };
          }

          await seedTranscript(
            options,
            systemPrompt,
            userMessage,
            userMessage,
            invocation.providerType,
          );
          const result =
            await runDesktopClaudeStructuredHelperQuery<LogicDiffDiagram>({
              spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
              repoPath: options.repoPath,
              model: invocation.sdkModel ?? options.model,
              provider:
                invocation.providerType === 'ollama' ? 'ollama' : 'claude',
              maxTurns: 50,
              systemPrompt,
              userMessage,
              schema: LOGIC_DIFF_DIAGRAM_JSON_SCHEMA,
              thinkingLevel: options.thinkingLevel,
              workspaceId: options.projectId,
              localMemoryEnabled: await readLocalMemoryEnabledPreference(),
              transcriptObserver: options.transcriptObserver,
              isResult: isLogicDiffDiagram,
              abortController,
              claudeEnvOverride: invocation.envOverride,
              waitForQuotaRecovery: invocation.waitForQuotaRecovery,
            });
          return { value: result.value, usage: result.usage };
        } finally {
          unlinkAbort();
        }
      },
      usageOf: (r) => r.usage,
    });
  } finally {
    invocation.dispose?.();
  }
}

export type GenerateReviewDataModelDiffOptions = CodeReviewGeneratorBaseOptions;

export interface GenerateReviewDataModelDiffResult {
  value: DataModelDiffGenerationResult | null;
  usage: HelperUsage;
}

export async function generateReviewDataModelDiff(
  options: GenerateReviewDataModelDiffOptions,
): Promise<GenerateReviewDataModelDiffResult> {
  options.signal?.throwIfAborted();
  const systemPrompt = buildReviewDataModelDiffSystemPrompt();
  const userMessage = buildCodeReviewDiagramUserPrompt(options.diffBundleText);
  const invocation = await resolveHelperInvocation(
    options.model,
    undefined,
    buildHelperRoutingOptions(options),
  );
  try {
    options.signal?.throwIfAborted();
    return await runHelperThroughWorker({
      kind: 'code_review_diagram',
      model: options.model,
      scope: { workspaceId: options.projectId },
      origin: options.userInitiated === true ? 'client' : 'system',
      ...(options.signal ? { signal: options.signal } : {}),
      launch: async (workerSignal) => {
        const abortController = new AbortController();
        const unlinkAbort = linkHelperAbort(workerSignal, abortController);
        try {
          if (invocation.harness === 'codex') {
            const combinedPrompt = `${systemPrompt}\n\n${userMessage}`;
            await seedTranscript(
              options,
              systemPrompt,
              userMessage,
              combinedPrompt,
              invocation.providerType,
            );
            const result =
              await runCodexStructuredHelperQuery<DataModelDiffGenerationResult>(
                {
                  waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                  runner: codexStructuredHelperRunner,
                  repoPath: options.repoPath,
                  model: invocation.sdkModel ?? options.model,
                  systemPrompt,
                  userMessage,
                  combinedPrompt,
                  schema: DATA_MODEL_DIFF_GENERATION_JSON_SCHEMA,
                  thinkingLevel: options.thinkingLevel,
                  modelConfig: options.modelConfig,
                  workspaceId: options.projectId,
                  localMemoryEnabled: await readLocalMemoryEnabledPreference(),
                  transcriptObserver: options.transcriptObserver,
                  isResult: isDataModelDiffGenerationResult,
                  abortController,
                  ...(invocation.codexConfig
                    ? { codexConfigOverride: invocation.codexConfig }
                    : {}),
                },
              );
            return { value: result.value, usage: result.usage };
          }

          await seedTranscript(
            options,
            systemPrompt,
            userMessage,
            userMessage,
            invocation.providerType,
          );
          const result =
            await runDesktopClaudeStructuredHelperQuery<DataModelDiffGenerationResult>(
              {
                spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
                repoPath: options.repoPath,
                model: invocation.sdkModel ?? options.model,
                provider:
                  invocation.providerType === 'ollama' ? 'ollama' : 'claude',
                maxTurns: 50,
                systemPrompt,
                userMessage,
                schema: DATA_MODEL_DIFF_GENERATION_JSON_SCHEMA,
                thinkingLevel: options.thinkingLevel,
                workspaceId: options.projectId,
                localMemoryEnabled: await readLocalMemoryEnabledPreference(),
                transcriptObserver: options.transcriptObserver,
                isResult: isDataModelDiffGenerationResult,
                abortController,
                claudeEnvOverride: invocation.envOverride,
                waitForQuotaRecovery: invocation.waitForQuotaRecovery,
              },
            );
          return { value: result.value, usage: result.usage };
        } finally {
          unlinkAbort();
        }
      },
      usageOf: (r) => r.usage,
    });
  } finally {
    invocation.dispose?.();
  }
}

export async function sanitizeReviewAnnotations(
  set: ReviewAnnotationSet,
  repos: ReviewRepoRef[],
): Promise<ReviewAnnotationSet> {
  const repoById = new Map(repos.map((repo) => [repo.repoId, repo]));
  const lineCountCache = new Map<string, number | null>();
  const repoRealPathCache = new Map<string, Promise<string>>();
  const repoRealPath = (repo: ReviewRepoRef): Promise<string> => {
    let cached = repoRealPathCache.get(repo.repoId);
    if (!cached) {
      cached = realpath(repo.repoPath);
      repoRealPathCache.set(repo.repoId, cached);
    }
    return cached;
  };
  const fileLineCount = async (
    repo: ReviewRepoRef,
    filePath: string,
  ): Promise<number | null> => {
    const key = `${repo.repoId}:${filePath}`;
    const cached = lineCountCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let count: number | null = null;
    try {
      const absolutePath = join(repo.repoPath, filePath);
      const [repoRoot, fileStats, fileRealPath] = await Promise.all([
        repoRealPath(repo),
        lstat(absolutePath),
        realpath(absolutePath),
      ]);
      if (
        fileStats.isSymbolicLink() ||
        !fileStats.isFile() ||
        !isPathInside(repoRoot, fileRealPath)
      ) {
        lineCountCache.set(key, null);
        return null;
      }
      const content = await readFile(fileRealPath, 'utf8');
      const lines = content.split('\n');
      count =
        lines.length > 0 && lines[lines.length - 1] === ''
          ? lines.length - 1
          : lines.length;
    } catch {
      count = null;
    }
    lineCountCache.set(key, count);
    return count;
  };
  const kept: ReviewAnnotation[] = [];
  for (const annotation of set.annotations) {
    const repo = repoById.get(annotation.repoId);
    if (!repo) {
      continue;
    }
    if (
      isAbsolute(annotation.filePath) ||
      !isPathInside(repo.repoPath, join(repo.repoPath, annotation.filePath))
    ) {
      continue;
    }
    let lineStart = Math.max(1, Math.floor(annotation.lineStart));
    let lineEnd = Math.max(lineStart, Math.floor(annotation.lineEnd));
    if (annotation.side === 'new') {
      const count = await fileLineCount(repo, annotation.filePath);
      if (count === null) {
        continue;
      }
      lineStart = Math.min(lineStart, count);
      lineEnd = Math.min(lineEnd, count);
    }
    kept.push({ ...annotation, lineStart, lineEnd });
  }
  return { schemaVersion: 1, annotations: kept };
}
