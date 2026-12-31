import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';

export const PIPELINE_SANDBOX_VCPU_SIZES = [1, 2, 4, 8] as const;
export type PipelineSandboxVcpus = (typeof PIPELINE_SANDBOX_VCPU_SIZES)[number];

export const PIPELINE_SANDBOX_MEMORY_BYTES_PER_VCPU = 2 * 1024 * 1024 * 1024;

export const PIPELINE_SANDBOX_DEFAULT_VCPUS: Readonly<
  Record<PipelineExecutionScope, PipelineSandboxVcpus>
> = {
  global: 2,
  directory: 4,
  worktree: 4,
};

export interface PipelineSandboxLimits {
  readonly defaultVcpus?: PipelineSandboxVcpus;
  readonly maxVcpus?: PipelineSandboxVcpus;
}

export type PipelineSandboxSizeSource =
  | 'scope_default'
  | 'organization_default'
  | 'author_hint'
  | 'organization_max';

export interface PipelineSandboxSize {
  readonly vcpus: PipelineSandboxVcpus;
  readonly memoryBytes: number;
  readonly source: PipelineSandboxSizeSource;
}

export function isPipelineSandboxVcpus(
  value: unknown,
): value is PipelineSandboxVcpus {
  return PIPELINE_SANDBOX_VCPU_SIZES.some((size) => size === value);
}

export interface PipelineSandboxHint {
  vcpus?: number;
}

export function validatePipelineSandboxHint(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'Pipeline sandbox must be an object';
  for (const key of Object.keys(value))
    if (key !== 'vcpus') return `Pipeline sandbox has unknown field "${key}"`;
  const vcpus: unknown = Reflect.get(value, 'vcpus');
  if (vcpus !== undefined && !isPipelineSandboxVcpus(vcpus))
    return `Pipeline sandbox.vcpus must be one of ${PIPELINE_SANDBOX_VCPU_SIZES.join(', ')}`;
  return null;
}

export function resolvePipelineSandboxSize(input: {
  readonly scope: PipelineExecutionScope;
  readonly hint?: unknown;
  readonly limits?: PipelineSandboxLimits | null;
}): PipelineSandboxSize {
  let vcpus: PipelineSandboxVcpus = PIPELINE_SANDBOX_DEFAULT_VCPUS[input.scope];
  let source: PipelineSandboxSizeSource = 'scope_default';
  const limits = input.limits ?? {};
  if (limits.defaultVcpus !== undefined && limits.defaultVcpus > vcpus) {
    vcpus = limits.defaultVcpus;
    source = 'organization_default';
  }
  const hinted: unknown =
    validatePipelineSandboxHint(input.hint) === null &&
    typeof input.hint === 'object' &&
    input.hint !== null
      ? Reflect.get(input.hint, 'vcpus')
      : undefined;
  if (isPipelineSandboxVcpus(hinted) && hinted > vcpus) {
    vcpus = hinted;
    source = 'author_hint';
  }
  if (limits.maxVcpus !== undefined && vcpus > limits.maxVcpus) {
    vcpus = limits.maxVcpus;
    source = 'organization_max';
  }
  return {
    vcpus,
    memoryBytes: vcpus * PIPELINE_SANDBOX_MEMORY_BYTES_PER_VCPU,
    source,
  };
}
