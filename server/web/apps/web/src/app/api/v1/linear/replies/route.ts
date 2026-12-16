import { handleLinearReplyPost } from '@/lib/linear-app/reply-http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// A Bot's answer to a Linear trigger, posted back by the app (CAN-10221),
// from the member's computer under its own key.
export const POST = v1Route('linear/replies', handleLinearReplyPost);
