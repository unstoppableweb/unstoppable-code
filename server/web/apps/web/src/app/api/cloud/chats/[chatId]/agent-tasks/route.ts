import {
  CloudAgentTaskReadInputError,
  listAgentTasksForChat,
  resolveAgentTaskReadTarget,
} from '@/lib/cloud/cloud-agent-task-reads';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isAgentTaskId } from '@/lib/cloud/agent-task-reads-wire';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

const CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;
const KINDS = new Set(['subagent', 'background_shell']);
const STATUSES = new Set(['live', 'all']);
const TASK_IDS_MAX = 100;
const LIMIT_MAX = 500;

/**
 * One page of a chat's Core tasks (REG-3089): `kind`, `status`, repeated
 * `taskId`, `cursor` and `limit` pass through to Core. The rows are Core's.
 */
export const GET = cloudRoute(
  'chats/[chatId]/agent-tasks',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const search = new URL(request.url).searchParams;
    const kind = search.get('kind');
    const status = search.get('status');
    const cursor = search.get('cursor');
    const rawLimit = search.get('limit');
    const taskIds = search.getAll('taskId');
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (
      (kind !== null && !KINDS.has(kind)) ||
      (status !== null && !STATUSES.has(status)) ||
      (cursor !== null && !CURSOR.test(cursor)) ||
      taskIds.length > TASK_IDS_MAX ||
      taskIds.some((id) => !isAgentTaskId(id)) ||
      (limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX))
    )
      return jsonError(400, 'invalid task query');

    const target = await resolveAgentTaskReadTarget(auth.user, chatId);
    if (target === null) return jsonError(404, 'chat not found');
    try {
      const page = await listAgentTasksForChat(target, {
        ...(kind === 'subagent' || kind === 'background_shell' ? { kind } : {}),
        ...(status === 'live' || status === 'all' ? { status } : {}),
        ...(taskIds.length > 0 ? { taskIds } : {}),
        ...(cursor === null ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      });
      // The route's shape predates `snapshotId`, which only the web core sends.
      return Response.json(
        page.available
          ? { available: true, tasks: page.tasks, nextCursor: page.nextCursor }
          : page,
      );
    } catch (error) {
      if (error instanceof CloudAgentTaskReadInputError)
        return jsonError(400, error.message);
      throw error;
    }
  },
);
