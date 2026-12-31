import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import {
  MAX_PIPELINE_REQUEST_BODY_BYTES,
  pipelineRequestTooLargeMessage,
} from './pipeline-size-limits';

export async function readPipelineRequestText(
  request: Request,
): Promise<string | Response> {
  try {
    return await readBoundedRequestText(
      request,
      MAX_PIPELINE_REQUEST_BODY_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json(
        { error: pipelineRequestTooLargeMessage() },
        { status: 413 },
      );
    }
    throw error;
  }
}
