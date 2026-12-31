import {
  WORKFLOW_WEBHOOK_COMPUTER_CHANNELS,
  WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS,
  type WorkflowWebhookComputerChannel,
} from '@canopy/protocol/workflow-webhooks';
import type { WorkflowWebhookAuthority } from './authority';

export {
  WorkflowWebhookAuthority,
  workflowWebhookDefinitionRevision,
  workflowWebhookExecutionId,
  type WorkflowWebhookBrowserUse,
  type WorkflowWebhookExecutionSnapshot,
  type WorkflowWebhookHostPorts,
  type WorkflowWebhookHostStart,
  type WorkflowWebhookWorkflowSource,
} from './authority';
export { WorkflowWebhookStore } from './store';

const CHANNELS: ReadonlySet<string> = new Set(
  Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
);

export function isWorkflowWebhookComputerCall(
  channel: string,
): channel is WorkflowWebhookComputerChannel {
  return CHANNELS.has(channel);
}

export class WorkflowWebhookCallRefusedError extends Error {
  constructor(readonly channel: string) {
    super(`The ${channel} request isn't valid.`);
    this.name = 'WorkflowWebhookCallRefusedError';
  }
}

export async function serveWorkflowWebhookCall(
  authority: WorkflowWebhookAuthority,
  channel: WorkflowWebhookComputerChannel,
  argument: unknown,
): Promise<unknown> {
  switch (channel) {
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.catalog: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.catalog();
    }
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.publish: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.publish(parsed.data);
    }
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.disable: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.disable(parsed.data.bindingId);
    }
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.health: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.health(parsed.data.bindingIds);
    }
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.start: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.start(parsed.data);
    }
    case WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.status: {
      const parsed =
        WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(argument);
      if (!parsed.success) throw new WorkflowWebhookCallRefusedError(channel);
      return authority.status(parsed.data);
    }
  }
}
