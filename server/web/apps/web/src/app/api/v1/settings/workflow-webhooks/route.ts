import { v1Route } from '@/lib/observability/api-route';
import {
  handleWorkflowWebhookPublish,
  handleWorkflowWebhooksRead,
} from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'settings/workflow-webhooks',
  handleWorkflowWebhooksRead,
);

export const POST = v1Route(
  'settings/workflow-webhooks',
  handleWorkflowWebhookPublish,
);
