import {
  WORKFLOW_WEBHOOK_COMPUTER_CHANNELS,
  WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS,
  type WorkflowWebhookComputerChannel,
} from '@canopy/protocol/workflow-webhooks';
import type { WorkflowWebhookAuthority } from './authority';

export {
  WorkflowWebhookAuthority,
  canonicalJson,
  workflowWebhookConfigRevision,
  workflowWebhookDefinitionRevision,
  workflowWebhookDestinationProblem,
  workflowWebhookExecutionId,
  type WorkflowWebhookExecutionSnapshot,
  type WorkflowWebhookHostPorts,
  type WorkflowWebhookHostStart,
  type WorkflowWebhookWorkflowSource,
} from './authority';
export {
  WORKFLOW_WEBHOOK_ADMISSION_RETENTION_MS,
  WORKFLOW_WEBHOOK_STORE_VERSION,
  WorkflowWebhookStore,
  WorkflowWebhookStoreNewerError,
  type WorkflowWebhookAdmission,
  type WorkflowWebhookDocument,
  type WorkflowWebhookStoreFiles,
  type WorkflowWebhookStoredBinding,
} from './store';

const CHANNELS: ReadonlySet<string> = new Set(
  Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
);

/** Whether a channel is one of the binding authority's six calls. */
export function isWorkflowWebhookComputerCall(
  channel: string,
): channel is WorkflowWebhookComputerChannel {
  return CHANNELS.has(channel);
}

/** A call whose argument doesn't match its versioned shape. */
export class WorkflowWebhookCallRefusedError extends Error {
  constructor(readonly channel: string) {
    super(`The ${channel} request isn't valid.`);
    this.name = 'WorkflowWebhookCallRefusedError';
  }
}

/**
 * Serves one binding authority call: the argument is parsed with the call's
 * exact schema (the session's profile already checked it; this is the
 * boundary's own check), then answered by the authority.
 */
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
