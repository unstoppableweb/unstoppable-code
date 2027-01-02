import { v1Route } from '@/lib/observability/api-route';
import { handleSlackAgentPost } from '@/lib/slack/agent-post-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = v1Route('slack/messages', handleSlackAgentPost);
