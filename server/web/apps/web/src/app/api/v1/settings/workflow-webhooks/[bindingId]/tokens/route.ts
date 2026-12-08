import { v1Route } from '@/lib/observability/api-route';
import { handleWorkflowWebhookTokenCreate } from '@/lib/workflow-webhooks/http';

export const dynamic = 'force-dynamic';

// `account.webhook.workflows.tokens.create`: the token's value is in this
// answer only. Revoke uses `account.webhook.tokens.revoke`.
export const POST = v1Route(
  'settings/workflow-webhooks/[bindingId]/tokens',
  async (
    request: Request,
    { params }: { params: Promise<{ bindingId: string }> },
  ): Promise<Response> =>
    handleWorkflowWebhookTokenCreate(request, (await params).bindingId),
);
