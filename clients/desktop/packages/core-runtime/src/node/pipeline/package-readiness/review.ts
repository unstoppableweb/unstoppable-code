import {
  PACKAGE_REVIEW_MAX_REQUIREMENTS,
  PIPELINE_PACKAGE_GRANTS,
  type PipelinePackageProbeFact,
  type PipelinePackageReviewParams,
  type PipelinePackageReviewResult,
} from '@canopy/protocol/canopy-core';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import { WORKSPACE_TEMPLATE_SHARE_LABEL } from '@canopy/protocol/workspace-templates';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { PackageRequirementAvailability } from './read';

export type PackageProbe = Pick<
  PipelinePackageEnvironmentRequirement,
  'kind' | 'displayName'
>;

const unknown: PackageRequirementAvailability = {
  status: 'unknown',
  detail: 'Availability could not be verified automatically.',
};

function invalidReview(message: string): never {
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

// Shared with the older installed-package adapter. Only the daemon interprets
// observations for a template review.
export function packageProbeAvailability(
  { kind, displayName }: PackageProbe,
  fact: PipelinePackageProbeFact,
): PackageRequirementAvailability {
  if (fact.source === 'unknown') return unknown;
  if (kind === 'mcp' && fact.source === 'mcp') {
    switch (fact.connection) {
      case null:
        return { status: 'missing', detail: 'MCP server is not installed.' };
      case 'connected':
        return { status: 'available', detail: 'MCP server is connected.' };
      case 'auth_required':
        return {
          status: 'missing',
          detail: 'MCP server authentication is required.',
        };
      case 'unreachable':
        return { status: 'missing', detail: 'MCP server is unreachable.' };
      case 'unknown':
        return unknown;
    }
  }
  if (kind === 'connector' && fact.source === 'github') {
    return fact.connected
      ? { status: 'available', detail: 'GitHub is connected.' }
      : { status: 'missing', detail: 'GitHub is not connected.' };
  }
  if (kind === 'model') {
    switch (fact.source) {
      case 'unknown_model':
        return { status: 'missing', detail: 'Model is not available.' };
      case 'cursor':
        return fact.connected
          ? { status: 'available', detail: 'Cursor is connected.' }
          : {
              status: 'missing',
              detail: 'Connect Cursor in Settings to run this workflow.',
            };
      case 'ollama':
        return fact.ready && fact.installed
          ? { status: 'available', detail: 'Model is installed.' }
          : { status: 'missing', detail: 'Model is not installed.' };
      case 'provider':
        if (fact.authenticated && !fact.gatewayOnly)
          return { status: 'available', detail: 'Provider is connected.' };
        if (fact.creditsEligible)
          return { status: 'available', detail: 'AI Credits are available.' };
        if (fact.probeFailed || fact.creditsUnknown) return unknown;
        return {
          status: 'missing',
          detail: fact.gatewayOnly
            ? 'AI Credits are required for this model.'
            : 'Connect the model provider or enable AI Credits.',
        };
    }
  }
  if (
    kind === 'runtime' &&
    displayName === 'ollama' &&
    fact.source === 'ollama'
  ) {
    return fact.ready
      ? { status: 'available', detail: 'Runtime is installed.' }
      : { status: 'missing', detail: 'Runtime is not installed.' };
  }
  if (
    (kind === 'command' || kind === 'runtime') &&
    fact.source === 'executable'
  ) {
    if (!/^[A-Za-z0-9._+-]+$/.test(displayName))
      return { status: 'missing', detail: 'Executable probe is invalid.' };
    return fact.found
      ? { status: 'available', detail: 'Executable is installed.' }
      : { status: 'missing', detail: 'Executable is not installed.' };
  }
  return invalidReview('Mismatched package probe observation.');
}

/**
 * Stateless two-pass query. Recompute the same bounded plan on both passes,
 * so no analysis record, account snapshot or lease-spanning cache is needed.
 */
export function reviewPackageRequirements(
  params: PipelinePackageReviewParams,
  context: CanopyHandlerContext,
): Promise<PipelinePackageReviewResult> {
  // A refusal or invalid review still settles as a rejection.
  return Promise.resolve().then(() => reviewNow(params, context));
}

function reviewNow(
  { packages, facts }: PipelinePackageReviewParams,
  context: CanopyHandlerContext,
): PipelinePackageReviewResult {
  if (!context.caller.grants.includes(PIPELINE_PACKAGE_GRANTS.read)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.pipeline.callerRefused',
      message: 'Pipeline package readiness requires package read grant.',
      retry: { kind: 'never' },
    });
  }
  const byId = new Map<string, PipelinePackageEnvironmentRequirement>();
  for (const item of packages) {
    for (const requirement of item.environmentRequirements) {
      byId.set(`${requirement.kind}:${requirement.id}`, requirement);
      if (byId.size > PACKAGE_REVIEW_MAX_REQUIREMENTS)
        invalidReview(
          `${WORKSPACE_TEMPLATE_SHARE_LABEL} capability package review is too large`,
        );
    }
  }
  const probes: PackageProbe[] = [];
  const indices = new Map<string, number>();
  const entries = Array.from(byId.values(), (requirement) => {
    const { kind, displayName } = requirement;
    const key = `${kind}:${displayName}`;
    let index = indices.get(key);
    if (index === undefined) {
      index = probes.length;
      indices.set(key, index);
      probes.push({ kind, displayName });
    }
    return { requirement, index };
  });
  if (!facts && probes.length) return { probes };
  if ((facts?.length ?? 0) !== probes.length)
    invalidReview('Incomplete package probe observations.');
  const requirements = entries.map(({ requirement, index }) => {
    const fact = facts?.[index];
    if (!fact) return invalidReview('Missing package probe observation.');
    return { ...requirement, ...packageProbeAvailability(requirement, fact) };
  });
  return {
    status: requirements.some((row) => row.required && row.status === 'missing')
      ? 'setup_required'
      : 'ready',
    distributionMode: 'package',
    requirements,
  };
}
