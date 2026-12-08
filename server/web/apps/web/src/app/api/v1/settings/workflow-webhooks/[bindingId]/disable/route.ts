import { v1Route } from '@/lib/observability/api-route';
import { handleWorkflowWebhookDisable } from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// `account.webhook.workflows.disable`: new and queued requests never start.
export const POST = v1Route(
  'settings/workflow-webhooks/[bindingId]/disable',
  async (
    request: Request,
    { params }: { params: Promise<{ bindingId: string }> },
  ): Promise<Response> =>
    handleWorkflowWebhookDisable(request, (await params).bindingId),
);
