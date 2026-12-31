import {
  extractWorkflowNameFromScript,
  isWorkflowLaunchReceipt,
  parseWorkflowReceipt,
} from '@canopy/agent-transcript/lib/workflow-receipt';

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
  } catch {}
  if (resultText === undefined || !isWorkflowLaunchReceipt(resultText))
    return { workflowName };
  const { runId, summary } = parseWorkflowReceipt(resultText);
  return {
    workflowName,
    ...(runId === undefined ? {} : { runId }),
    ...(summary === undefined ? {} : { summary }),
  };
}

export const WORKFLOW_RUN_FALLBACK_NAME = 'Workflow';

export interface WorkflowLaunch {
  readonly toolUseId: string;
  readonly name: string;
  readonly launchedAt: number;
  readonly summary?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly transcriptDir?: string;
}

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
