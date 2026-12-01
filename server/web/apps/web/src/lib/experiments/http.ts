import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { ExperimentChoiceLimitError } from './choices-service';

export async function experimentPrincipal(
  request: Request,
): Promise<number | Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (
    !auth.ok ||
    auth.user.isAnonymous ||
    auth.user.isServiceAccount ||
    auth.user.apiKeySource === 'GUEST'
  )
    return Response.json(
      { error: 'Authentication required', code: 'unauthorized' },
      { status: 401 },
    );
  return auth.user.id;
}
export async function experimentResponse(
  operation: () => Promise<unknown>,
): Promise<Response> {
  try {
    return Response.json(await operation());
  } catch (error) {
    if (error instanceof ExperimentChoiceLimitError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: 409 },
      );
    throw error;
  }
}
