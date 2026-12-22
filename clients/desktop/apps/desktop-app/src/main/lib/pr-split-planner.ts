/**
 * Split PR — Phase A planner (the feature's single LLM step).
 *
 * `planPrSplit` runs the read-only planning phase from
 * `docs/planning/2026-06-30-pr-splits/03-executor-prompts.md`: it refuses
 * unsupported topologies with typed errors, locates the worktree's open PR,
 * detects the PR's real base branch (never assumed `main`), gates on
 * freshness/ancestry, gathers the hunk-level diff snapshot plus repo context,
 * and asks the configured planner model for a structured `SplitPlan`. The plan
 * is validated deterministically; on validation errors the model is retried
 * exactly once with the issues appended, then the issues are surfaced.
 *
 * The daemon can refresh remote tracking refs. PR changes and branch
 * creation stay in Phase B after the human gate.
 *
 * CAN-9912 (L6 row 22): `pr_split_planning` is in `HELPER_DAEMON_KINDS`, so
 * core-daemon gathers the PR, Git and worktree inputs and runs the model.
 * Main reads preferences and resolves the work owner,
 * sends the prompts, schema and model choices as one plain-data
 * `worker.agent.helper.request` per attempt, and validates the answer here.
 * Proxy routes use a single-use ticket for the selected billing route.
 * Main keeps the observed task (its route and usage) but no prompt or
 * transcript, which stay with the helper host.
 */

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

/**
 * The planner's prompt text and JSON schema: a stateless leaf with only type
 * imports, built as its own file (electron.vite.config.ts) and loaded on the
 * first plan, so it stays out of Electron main's bundle.
 */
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

/**
 * Typed refusal/failure codes so the IPC layer can relay a stable machine-
 * readable reason alongside the user-facing message. The union itself lives
 * in `@canopy/desktop-shared/types/github` as `SplitPrPlanRefusalCode` so the
 * IPC boundary and renderer can depend on the same source of truth.
 */
export type PrSplitPlanningErrorCode = SplitPrPlanRefusalCode;

export class PrSplitPlanningError extends Error {
  readonly code: PrSplitPlanningErrorCode;
  /** Deterministic-validation issues; populated for `invalid_plan` failures. */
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
/** How long one planner attempt may take on the helper host. */
const PLANNER_ATTEMPT_TIMEOUT_MS = 600_000;

// ---------------------------------------------------------------------------
// E2E fixture seam
// ---------------------------------------------------------------------------

/**
 * E2E-only fixture seam (Doc 11 build-time gating principle; same pattern as
 * `github-octokit-options.ts`). Production builds fold `__CANOPY_E2E__` to
 * `false` and dead-code-eliminate the env read, so the fixture path is
 * unreachable outside `CANOPY_E2E_BUILD=1` builds.
 */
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

// ---------------------------------------------------------------------------
// Usage aggregation across the validation-retry attempts
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// LLM query on core-daemon
// ---------------------------------------------------------------------------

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

/**
 * The request carries at most this many characters of prompt. A PR whose
 * hunk snapshot does not fit fails before anything is sent.
 */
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

// ---------------------------------------------------------------------------
// Steps 1–4 — refusals, PR lookup, base detection, gates, gathering
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Step 7 — E2E fixture path (steps 1–4 already ran)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Steps 5–6 — the observed LLM query with a single shared retry
// ---------------------------------------------------------------------------
//
// The loop below is bounded at 2 LLM calls total, shared between two
// DIFFERENT kinds of provider failure:
//
//  1. STRUCTURAL failure — `runPlannerQuery` returns `{ plan: null }` because
//     `isSplitPlan` rejected the parsed output (wrong shape entirely: missing
//     keys, a `pr` wrapper, `files` instead of `changes`, etc. — see the
//     2026-07-02 dogfood failure). This is checked FIRST each attempt.
//  2. VALIDATION failure — the plan parsed into the right shape but
//     `validateSplitPlan` found deterministic issues (unassigned hunks, bad
//     topology, etc.). This is checked SECOND, only once a plan exists.
//
// Both kinds retry with a feedback addendum appended to the base prompt, but
// they share the SAME two-attempt budget — there is no separate "structural
// retry budget" on top of "validation retry budget". Concretely: attempt 1
// structural-fail -> attempt 2 with the structural addendum. If attempt 2
// also structurally fails, we throw the "no structured Split Plan" error
// (unchanged behavior, just reached one attempt later than before). If
// attempt 2 produces a plan that passes `isSplitPlan` but then FAILS
// `validateSplitPlan`, we do NOT spend a third call retrying validation — we
// go straight to surfacing the validation issues, because the loop has
// already exhausted its 2-call budget. This mirrors the pre-existing
// behavior where two validation failures in a row (with no structural issue)
// also stop after attempt 2 with issues surfaced rather than looping again.
//
// This single seam covers every provider: each attempt is one portable
// helper request (`runPlannerQuery`), and the helper host picks the provider.
// A Codex helper conveys the schema only as prose, so a wrong-shape answer is
// plausible there and comes back as no candidate `isSplitPlan` accepts;
// Claude gets a real JSON schema output format, so a structural miss is rare
// but still possible (e.g. a truncated structured-output tool call). The
// same generic retry handles both without provider-specific code.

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
      // Wrap provider failures so usage accrued on an earlier attempt is not
      // lost when finalizing the observed task.
      const cause = error instanceof Error ? error : new Error(String(error));
      throw new PlanningLoopError(
        cause,
        mergeUsage(totalUsage, getStructuredHelperQueryErrorUsage(error) ?? {}),
      );
    }
    totalUsage = mergeUsage(totalUsage, result.usage);
    const isLastAttempt = attempt === totalAttempts - 1;
    if (!result.plan) {
      // Structural failure. Retry once with shape feedback if a call remains
      // in the shared budget; otherwise surface the existing error.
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

/** Internal wrapper carrying the accumulated usage across a failed loop. */
class PlanningLoopError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare readonly cause: Error;
  readonly usage: HelperUsage;

  constructor(cause: Error, usage: HelperUsage) {
    super(cause.message);
    this.name = 'PlanningLoopError';
    this.cause = cause;
    this.usage = usage;
  }
}

// ---------------------------------------------------------------------------
// planPrSplit
// ---------------------------------------------------------------------------

export async function planPrSplit(
  options: PlanPrSplitOptions,
): Promise<SplitPrPlanResponse> {
  const { projectId, worktreeId } = options;
  const inputs = await gatherPlanningInputs(options);

  // Step 7 — E2E fixture hook: replaces only the LLM call (the refusals and
  // gathering above still ran); unreachable in production builds.
  const fixturePath = resolveSplitPlanFixturePath();
  if (fixturePath) {
    return buildFixturePlanResponse(fixturePath, inputs);
  }

  // Steps 5–6 — the observed LLM query with a single validation retry. The
  // observed task starts only here so pre-LLM refusals never create one.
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
