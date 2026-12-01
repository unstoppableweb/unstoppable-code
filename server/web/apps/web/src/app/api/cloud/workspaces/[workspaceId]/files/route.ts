import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudNotFoundError,
  CloudProvisioningLimitError,
  CloudWorkspaceProvisioningError,
} from '@/lib/cloud/cloud-service';
import {
  CloudWorkspaceFileError,
  listCloudWorkspaceFiles,
  uploadCloudWorkspaceFile,
} from '@/lib/cloud/cloud-workspace-files';
import { CloudChatAttachmentError } from '@/lib/cloud/cloud-chat-attachments';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { cloudRepositoryErrorResponse } from '@/lib/cloud/cloud-repository-responses';
import { cloudRoute } from '@/lib/observability/api-route';
import {
  RequestBodyTooLargeError,
  RequestBodyTimeoutError,
} from '@/lib/uploads/request-body-limit';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}
export const GET = cloudRoute(
  'workspaces/[workspaceId]/files',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!workspaceFilesEnabled()) return jsonError(404, 'not found');
    const { workspaceId } = await context.params;
    try {
      return Response.json(
        await listCloudWorkspaceFiles({ userId: auth.user.id, workspaceId }),
        { headers: { 'cache-control': 'private, no-store' } },
      );
    } catch (error) {
      return workspaceFileErrorResponse(error);
    }
  },
);
export const POST = cloudRoute(
  'workspaces/[workspaceId]/files',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!workspaceFilesEnabled()) return jsonError(404, 'not found');
    const { workspaceId } = await context.params;
    try {
      return Response.json(
        await uploadCloudWorkspaceFile({
          userId: auth.user.id,
          workspaceId,
          request,
          operationId:
            new URL(request.url).searchParams.get('operationId') ?? '',
        }),
        { status: 201 },
      );
    } catch (error) {
      return workspaceFileErrorResponse(error);
    }
  },
);
export function workspaceFileErrorResponse(error: unknown): Response {
  if (error instanceof CloudNotFoundError)
    return jsonError(404, 'workspace not found');
  // A file write to a repository project (REG-3021): nested envelope, 409.
  if (error instanceof CloudRepositoryError)
    return cloudRepositoryErrorResponse(error);
  if (error instanceof RequestBodyTooLargeError)
    return jsonError(413, 'file is too large');
  if (error instanceof RequestBodyTimeoutError)
    return jsonError(408, 'file upload timed out');
  if (
    error instanceof CloudWorkspaceFileError ||
    error instanceof CloudChatAttachmentError
  )
    return jsonError(error.status, error.message);
  if (
    error instanceof CloudProvisioningLimitError ||
    error instanceof CloudWorkspaceProvisioningError
  )
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: error instanceof CloudProvisioningLimitError ? 429 : 503,
        headers: { 'Retry-After': String(error.retryAfterSeconds) },
      },
    );
  if (error instanceof CoreApiError)
    return Response.json(
      {
        error: error.message,
        ...(error.code === undefined ? {} : { code: error.code }),
      },
      { status: error.status },
    );
  throw error;
}
