import { v1Route } from '@/lib/observability/api-route';
import { handleWorkflowWebhookCatalog } from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// `account.webhook.workflows.catalog.read`: one computer's eligible workflows.
export const GET = v1Route(
  'settings/workflow-webhooks/catalog',
  handleWorkflowWebhookCatalog,
);
