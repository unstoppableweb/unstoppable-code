export type PipelineSourceBadgeKey =
  | 'user'
  | 'project'
  | 'bundled'
  | 'shared'
  | 'curated';

const PIPELINE_SOURCE_BADGE_TONES: Readonly<
  Record<PipelineSourceBadgeKey, string>
> = {
  user: 'bg-quaternary fg-secondary',
  project: 'bg-warning-subtle fg-warning',
  bundled: 'bg-info-subtle fg-info',
  shared: 'bg-fg-blue/10 fg-blue',
  curated: 'bg-success-subtle fg-success',
};

export const PIPELINE_SOURCE_BADGE_KEYS: readonly PipelineSourceBadgeKey[] = [
  'user',
  'project',
  'bundled',
  'shared',
  'curated',
];

export function pipelineSourceBadgeClassName(
  source: PipelineSourceBadgeKey,
): string {
  return PIPELINE_SOURCE_BADGE_TONES[source];
}
