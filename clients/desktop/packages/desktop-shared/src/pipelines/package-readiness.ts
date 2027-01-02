import type { PipelinePackageReadiness } from '@canopy/execution-engine/types/pipeline';

export function isPipelinePackageRunBlocked(
  readiness: PipelinePackageReadiness | null,
): boolean {
  if (!readiness) return false;
  if (readiness.status === 'invalid') return true;
  return readiness.requirements.some(
    (requirement) => requirement.required && requirement.status === 'missing',
  );
}

export const PIPELINE_PACKAGE_SETUP_REQUIRED_REMOTE_MESSAGE =
  'This workflow needs setup finished in the desktop app before it can run.';
