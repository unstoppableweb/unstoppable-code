import type { AgentSlackMessageRequest } from '@canopy/agent-actions';
import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import type { ApprovalCheckDisplay } from '../approvals/approval-service';

const TOOL_NAME = 'slack.send_message';

export const SLACK_MESSAGE_APPROVAL_CHECK: ApprovalCheck = {
  kind: 'tool',
  toolName: TOOL_NAME,
};

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ');
}

function requestLines({
  channel,
  workspace,
  threadTs,
  text,
}: AgentSlackMessageRequest): string {
  return [
    `Channel: ${oneLine(channel)}`,
    ...(workspace === undefined ? [] : [`Workspace: ${oneLine(workspace)}`]),
    ...(threadTs === undefined ? [] : [`Thread: ${threadTs}`]),
    `Message:\n${text}`,
  ].join('\n');
}

export function slackMessageApproval(
  request: AgentSlackMessageRequest,
  toolUseId: string | undefined,
): ApprovalCheckDisplay {
  return {
    title: 'Post in Slack',
    description:
      request.threadTs === undefined
        ? 'Post this message in a Slack channel as your agent. Everyone in the channel can read it.'
        : 'Post this message in a Slack thread as your agent. Everyone in the channel can read it.',
    details: {
      kind: 'tool',
      toolName: TOOL_NAME,
      inputSummary: requestLines(request),
    },
    suggestedTarget: { kind: 'tool', toolName: TOOL_NAME },
    toolUseId,
  };
}
