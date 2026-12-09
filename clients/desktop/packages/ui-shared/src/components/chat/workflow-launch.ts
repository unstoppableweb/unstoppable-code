import {
  extractWorkflowNameFromScript,
  isWorkflowLaunchReceipt,
  parseWorkflowReceipt,
} from '@canopy/agent-transcript/lib/workflow-receipt';

/**
 * What a `Workflow` tool call shows of itself: the workflow's name from its
 * script, and the run id and summary from its launch receipt once the call
 * has one. The receipt's paths are never read.
 */
export function readWorkflowLaunch(
  input: string,
  resultText: string | undefined,
): { workflowName: string; runId?: string; summary?: string } {
  let workflowName = 'Workflow';
  try {
    const parsed: unknown = JSON.parse(input);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'script' in parsed &&
      typeof parsed.script === 'string'
    )
      workflowName =
        extractWorkflowNameFromScript(parsed.script) ?? workflowName;
  } catch {
    // Input the wire cut short isn't JSON; the name stays generic.
  }
  if (resultText === undefined || !isWorkflowLaunchReceipt(resultText))
    return { workflowName };
  const { runId, summary } = parseWorkflowReceipt(resultText);
  return {
    workflowName,
    ...(runId === undefined ? {} : { runId }),
    ...(summary === undefined ? {} : { summary }),
  };
}

/** Fallback run name when the script has no readable `meta.name`. */
export const WORKFLOW_RUN_FALLBACK_NAME = 'Workflow';

/** One `Workflow` tool call and what its launch receipt reported. */
export interface WorkflowLaunch {
  readonly toolUseId: string;
  /** `meta.name` from the workflow script. */
  readonly name: string;
  /** Message timestamp of the tool call. */
  readonly launchedAt: number;
  readonly summary?: string;
  /** Run id (`wf_…`) from the receipt; absent until the receipt arrives. */
  readonly runId?: string;
  /** Provider background task id from the receipt. */
  readonly taskId?: string;
  /** Absolute run transcript directory from the receipt. */
  readonly transcriptDir?: string;
}

/** A `Workflow` tool call, whatever message shape it was read from. */
export interface WorkflowLaunchCall {
  readonly toolUseId: string;
  readonly input: string;
  readonly launchedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scriptName(input: string): string {
  try {
    const parsed: unknown = JSON.parse(input);
    if (!isRecord(parsed)) return WORKFLOW_RUN_FALLBACK_NAME;
    const script = parsed.script;
    if (typeof script !== 'string') return WORKFLOW_RUN_FALLBACK_NAME;
    return (
      extractWorkflowNameFromScript(script)?.trim() ||
      WORKFLOW_RUN_FALLBACK_NAME
    );
  } catch {
    return WORKFLOW_RUN_FALLBACK_NAME;
  }
}

/**
 * `Workflow` calls in launch order, with what each one's launch receipt
 * reported. `receipt` returns a call's launch receipt (its tool result
 * output) once it has one; the caller reads both from its own messages.
 */
export function workflowLaunches(
  calls: readonly WorkflowLaunchCall[],
  receipt: (toolUseId: string) => string | undefined,
): WorkflowLaunch[] {
  return calls.map((call): WorkflowLaunch => {
    const output = receipt(call.toolUseId);
    const parsed = output === undefined ? null : parseWorkflowReceipt(output);
    return {
      toolUseId: call.toolUseId,
      name: scriptName(call.input),
      launchedAt: call.launchedAt,
      ...(parsed?.summary ? { summary: parsed.summary } : {}),
      ...(parsed?.runId ? { runId: parsed.runId } : {}),
      ...(parsed?.taskId ? { taskId: parsed.taskId } : {}),
      ...(parsed?.transcriptDir ? { transcriptDir: parsed.transcriptDir } : {}),
    };
  });
}
