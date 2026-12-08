import { v1Route } from '@/lib/observability/api-route';
import {
  handleWorkflowWebhookPublish,
  handleWorkflowWebhooksRead,
} from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// Settings → Connections → Webhooks → Workflow webhooks:
// `account.webhook.workflows.read`.
export const GET = v1Route(
  'settings/workflow-webhooks',
  handleWorkflowWebhooksRead,
);

// `account.webhook.workflows.publish`: enable a binding or a new revision.
export const POST = v1Route(
  'settings/workflow-webhooks',
  handleWorkflowWebhookPublish,
);
