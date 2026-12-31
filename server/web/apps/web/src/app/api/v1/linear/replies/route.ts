import { handleLinearReplyPost } from '@/lib/linear-app/reply-http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const POST = v1Route('linear/replies', handleLinearReplyPost);
