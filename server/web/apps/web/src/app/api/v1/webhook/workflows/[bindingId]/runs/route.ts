import { v1Route } from '@/lib/observability/api-route';
import { handleWorkflowWebhookStart } from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// Starts one run of a workflow webhook binding, for a workflow token of it.
export const POST = v1Route(
  'webhook/workflows/[bindingId]/runs',
  async (
    request: Request,
    { params }: { params: Promise<{ bindingId: string }> },
  ): Promise<Response> =>
    handleWorkflowWebhookStart(request, (await params).bindingId),
);
