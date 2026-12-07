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
