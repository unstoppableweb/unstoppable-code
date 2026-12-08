import { v1Route } from '@/lib/observability/api-route';
import { handleWorkflowWebhookRunStatus } from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// One workflow webhook run's state and results, for the token that started it.
export const GET = v1Route(
  'webhook/runs/[runId]',
  async (
    request: Request,
    { params }: { params: Promise<{ runId: string }> },
  ): Promise<Response> =>
    handleWorkflowWebhookRunStatus(request, (await params).runId),
);
