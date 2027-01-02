import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { WORKER_AGENT_HELPER_REQUEST_TEXT_MAX } from '@canopy/protocol/canopy-core';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type {
  PrDiffSnapshot,
  SplitPlan,
  SplitPrPlanRefusalCode,
  SplitPrPlanResponse,
} from '@canopy/desktop-shared/types/github';
import { parseUnifiedDiff } from '@canopy/desktop-shared/node/lib/pr-split-diff';
import {
  isSplitPlan,
  validateSplitPlan,
} from '@canopy/desktop-shared/lib/pr-split-plan';
import type { SplitPlanIssue } from '@canopy/desktop-shared/types/pr-split-plan';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { resolveInvocationWorkOwner } from '../agents/work-owner';
import { prepareSplitInputsInDaemon } from './daemon-split-workflow-route';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
} from './helper-observed-task';
import { runPortableHelper } from './daemon-helper-request-route';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from './preferences-store';
import type * as PrSplitPlannerPromptModule from './pr-split-planner-prompt';
import type { SplitPlannerRepoContext } from './pr-split-planner-prompt';

function plannerPrompt(): typeof PrSplitPlannerPromptModule {
  return createRequire(__filename)(
    join(__dirname, 'pr-split-planner-prompt'),
  ) as typeof PrSplitPlannerPromptModule;
}
import { guardBotEntry } from '../bots/bot-entry-guard';

export interface PlanPrSplitOptions {
  projectId: string;
  worktreeId: string;
}

export type PrSplitPlanningErrorCode = SplitPrPlanRefusalCode;

export class PrSplitPlanningError extends Error {
  readonly code: PrSplitPlanningErrorCode;
  readonly issues: SplitPlanIssue[];

  constructor(
    code: PrSplitPlanningErrorCode,
    message: string,
    issues: SplitPlanIssue[] = [],
  ) {
    super(message);
    this.name = 'PrSplitPlanningError';
    this.code = code;
    this.issues = issues;
  }
}

const MAX_PLANNER_TURNS = 4;
const PLANNER_ATTEMPT_TIMEOUT_MS = 600_000;

function resolveSplitPlanFixturePath(): string | undefined {
  if (__CANOPY_E2E__) {
    return process.env.CANOPY_TEST_SPLIT_PLAN_FIXTURE;
  }
  return undefined;
}

async function readSplitPlanFixture(fixturePath: string): Promise<SplitPlan> {
  const raw = await readFile(fixturePath, 'utf-8');
  const parsed: unknown = JSON.parse(raw);
  if (!isSplitPlan(parsed)) {
    throw new PrSplitPlanningError(
      'invalid_plan',
      `Split plan fixture at ${fixturePath} is not a valid SplitPlan`,
    );
  }
  return parsed;
}

function addCounters(a?: number, b?: number): number | undefined {
  if (a === undefined && b === undefined) {
    return undefined;
  }
  return (a ?? 0) + (b ?? 0);
}

function mergeUsage(a: HelperUsage, b: HelperUsage): HelperUsage {
  return {
    inputTokens: addCounters(a.inputTokens, b.inputTokens),
    outputTokens: addCounters(a.outputTokens, b.outputTokens),
    cacheReadInputTokens: addCounters(
      a.cacheReadInputTokens,
      b.cacheReadInputTokens,
    ),
    cacheCreationInputTokens: addCounters(
      a.cacheCreationInputTokens,
      b.cacheCreationInputTokens,
    ),
    reasoningOutputTokens: addCounters(
      a.reasoningOutputTokens,
      b.reasoningOutputTokens,
    ),
    totalCostUsd: addCounters(a.totalCostUsd, b.totalCostUsd),
    messageCount: addCounters(a.messageCount, b.messageCount),
    assistantMessageCount: addCounters(
      a.assistantMessageCount,
      b.assistantMessageCount,
    ),
  };
}

function hasUsageData(usage: HelperUsage): boolean {
  return Object.values(usage).some((value) => value !== undefined);
}

interface PlannerQueryArgs {
  projectId: string;
  model: string;
  thinkingLevel: StandardThinkingLevel;
  systemPrompt: string;
  userMessage: string;
  taskKey: string;
  workOwner: WorkOwner | null;
}

interface PlannerQueryResult {
  plan: SplitPlan | null;
  usage: HelperUsage;
}

function assertPlannerPromptFits(text: string): void {
  if (text.length > WORKER_AGENT_HELPER_REQUEST_TEXT_MAX) {
    throw new Error(
      'This pull request is too large for the Split PR planner. Split it by hand or reduce the diff first.',
    );
  }
}

async function runPlannerQuery(
  args: PlannerQueryArgs,
): Promise<PlannerQueryResult> {
  assertPlannerPromptFits(args.systemPrompt);
  assertPlannerPromptFits(args.userMessage);
  let usage: HelperUsage = {};
  const plan = await runPortableHelper(
    {
      kind: 'pr_split_planning',
      label: 'Split PR Planning',
      model: args.model,
      thinkingLevel: args.thinkingLevel,
      workspaceId: args.projectId,
      workOwner: args.workOwner,
      systemPrompt: args.systemPrompt,
      userMessage: args.userMessage,
      schema: plannerPrompt().SPLIT_PLAN_JSON_SCHEMA,
      maxTurns: MAX_PLANNER_TURNS,
      timeoutMs: PLANNER_ATTEMPT_TIMEOUT_MS,
      localMemoryEnabled: await readLocalMemoryEnabledPreference(),
      routing: { onDeviceOnly: false },
    },
    isSplitPlan,
    new AbortController().signal,
    {
      taskKey: args.taskKey,
      onUsage: (reported): void => {
        usage = reported;
      },
    },
  );
  return { plan, usage };
}

interface PlanningInputs {
  snapshot: PrDiffSnapshot;
  repoContext: SplitPlannerRepoContext;
  originalPr: SplitPrPlanResponse['originalPr'];
  prTitle: string;
  prBody: string;
}

async function gatherPlanningInputs(
  options: PlanPrSplitOptions,
): Promise<PlanningInputs> {
  const { projectId, worktreeId } = options;

  await guardBotEntry(projectId);
  const inputs = await prepareSplitInputsInDaemon({ projectId, worktreeId });
  if (inputs.status === 'refused')
    throw new PrSplitPlanningError(inputs.code, inputs.message);
  const files = parseUnifiedDiff(inputs.patch);
  return {
    snapshot: {
      baseRef: inputs.baseSha,
      headRef: inputs.originalPr.headSha,
      files,
      totalAdditions: files.reduce((total, file) => total + file.additions, 0),
      totalDeletions: files.reduce((total, file) => total + file.deletions, 0),
    },
    repoContext: inputs.repoContext,
    originalPr: inputs.originalPr,
    prTitle: inputs.prTitle,
    prBody: inputs.prBody,
  };
}

async function buildFixturePlanResponse(
  fixturePath: string,
  inputs: PlanningInputs,
): Promise<SplitPrPlanResponse> {
  const fixturePlan = await readSplitPlanFixture(fixturePath);
  const validation = validateSplitPlan(fixturePlan, inputs.snapshot);
  const errors = validation.issues.filter(
    (issue) => issue.severity === 'error',
  );
  if (errors.length > 0) {
    throw new PrSplitPlanningError(
      'invalid_plan',
      `Split plan fixture failed validation: ${errors
        .map((issue) => issue.message)
        .join('; ')}`,
      errors,
    );
  }
  return {
    plan: fixturePlan,
    snapshot: inputs.snapshot,
    originalPr: inputs.originalPr,
  };
}

interface ObservedPlanningLoopArgs {
  projectId: string;
  worktreeId: string;
  inputs: PlanningInputs;
  model: string;
  thinkingLevel: StandardThinkingLevel;
  taskKey: string;
}

async function runPlanningLoop(
  args: ObservedPlanningLoopArgs,
): Promise<{ response: SplitPrPlanResponse; usage: HelperUsage }> {
  const { inputs } = args;
  const {
    buildSplitPlannerSystemPrompt,
    buildSplitPlannerUserPrompt,
    buildSplitPlanStructuralRetryAddendum,
    buildSplitPlanValidationRetryAddendum,
  } = plannerPrompt();
  const systemPrompt = buildSplitPlannerSystemPrompt();
  const baseUserPrompt = buildSplitPlannerUserPrompt({
    pr: {
      prNumber: inputs.originalPr.prNumber,
      title: inputs.prTitle,
      body: inputs.prBody,
      headBranch: inputs.originalPr.headBranch,
      baseBranch: inputs.originalPr.baseBranch,
      headSha: inputs.originalPr.headSha,
    },
    snapshot: inputs.snapshot,
    repoContext: inputs.repoContext,
  });

  let totalUsage: HelperUsage = {};
  let userMessage = baseUserPrompt;
  let lastErrors: SplitPlanIssue[] = [];
  const totalAttempts = 2;
  const workOwner =
    (await resolveInvocationWorkOwner({
      projectId: args.projectId,
      worktreeId: args.worktreeId,
    })) ?? null;
  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    let result: PlannerQueryResult;
    try {
      result = await runPlannerQuery({
        projectId: args.projectId,
        model: args.model,
        thinkingLevel: args.thinkingLevel,
        systemPrompt,
        userMessage,
        taskKey: args.taskKey,
        workOwner,
      });
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      throw new PlanningLoopError(
        cause,
        mergeUsage(totalUsage, getStructuredHelperQueryErrorUsage(error) ?? {}),
      );
    }
    totalUsage = mergeUsage(totalUsage, result.usage);
    const isLastAttempt = attempt === totalAttempts - 1;
    if (!result.plan) {
      if (!isLastAttempt) {
        userMessage = `${baseUserPrompt}\n\n${buildSplitPlanStructuralRetryAddendum()}`;
        continue;
      }
      throw new PlanningLoopError(
        new PrSplitPlanningError(
          'invalid_plan',
          'The Split PR planner returned no structured Split Plan.',
        ),
        totalUsage,
      );
    }
    const validation = validateSplitPlan(result.plan, inputs.snapshot);
    const errors = validation.issues.filter(
      (issue) => issue.severity === 'error',
    );
    if (errors.length === 0) {
      return {
        response: {
          plan: result.plan,
          snapshot: inputs.snapshot,
          originalPr: inputs.originalPr,
        },
        usage: totalUsage,
      };
    }
    lastErrors = errors;
    if (isLastAttempt) {
      break;
    }
    userMessage = `${baseUserPrompt}\n\n${buildSplitPlanValidationRetryAddendum(errors)}`;
  }
  throw new PlanningLoopError(
    new PrSplitPlanningError(
      'invalid_plan',
      `The Split PR planner produced an invalid plan after a retry: ${lastErrors
        .map((issue) => issue.message)
        .join('; ')}`,
      lastErrors,
    ),
    totalUsage,
  );
}

class PlanningLoopError extends Error {
  declare readonly cause: Error;
  readonly usage: HelperUsage;

  constructor(cause: Error, usage: HelperUsage) {
    super(cause.message);
    this.name = 'PlanningLoopError';
    this.cause = cause;
    this.usage = usage;
  }
}

export async function planPrSplit(
  options: PlanPrSplitOptions,
): Promise<SplitPrPlanResponse> {
  const { projectId, worktreeId } = options;
  const inputs = await gatherPlanningInputs(options);

  const fixturePath = resolveSplitPlanFixturePath();
  if (fixturePath) {
    return buildFixturePlanResponse(fixturePath, inputs);
  }

  const preferences = await readPreferencesFile();
  const model = preferences.splitPrPlannerModel;
  const taskKey = `helper:pr-split-planning:${projectId}:${worktreeId}:${Date.now()}`;
  startObservedHelperTask({
    taskKey,
    eventType: 'pr_split_planning',
    label: 'Split PR Planning',
    model,
    auditContext: { projectId, worktreeId },
  });

  try {
    const { response, usage } = await runPlanningLoop({
      projectId,
      worktreeId,
      inputs,
      model,
      thinkingLevel: preferences.splitPrPlannerThinkingLevel,
      taskKey,
    });
    finalizeObservedHelperTask(taskKey, 'success', undefined, usage);
    return response;
  } catch (error) {
    const unwrapped = error instanceof PlanningLoopError ? error.cause : error;
    const detail =
      unwrapped instanceof Error ? unwrapped.message : String(unwrapped);
    const loopUsage =
      error instanceof PlanningLoopError && hasUsageData(error.usage)
        ? error.usage
        : undefined;
    finalizeObservedHelperTask(
      taskKey,
      'failure',
      detail,
      loopUsage ?? getStructuredHelperQueryErrorUsage(unwrapped),
    );
    throw unwrapped instanceof Error ? unwrapped : new Error(detail);
  }
}
