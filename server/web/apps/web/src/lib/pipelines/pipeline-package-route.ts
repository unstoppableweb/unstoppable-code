import {
  PipelinePackageMemberSecretError,
  PipelinePackageSecretError,
  PipelinePackageServiceError,
} from './pipeline-package-service';

export function pipelinePackageRouteError(error: unknown): Response | null {
  if (!(error instanceof PipelinePackageServiceError)) return null;
  if (error instanceof PipelinePackageMemberSecretError)
    return Response.json(error.body, { status: error.status });
  return Response.json(
    {
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error instanceof PipelinePackageSecretError
        ? { path: error.path, rule: error.rule }
        : {}),
    },
    { status: error.status },
  );
}
