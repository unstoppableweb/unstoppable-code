import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import {
  MAX_PIPELINE_REQUEST_BODY_BYTES,
  pipelineRequestTooLargeMessage,
} from './pipeline-size-limits';

/**
 * Reads a pipeline create or update body, or returns a 413 naming the pipeline
 * size limit. A body over the cap would otherwise reach the handler truncated
 * by the Next proxy and fail as unparseable instead of as too large.
 */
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
