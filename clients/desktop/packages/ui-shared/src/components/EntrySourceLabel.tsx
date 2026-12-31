import type { ShareScope } from '@canopy/protocol/sharing';
import type { JSX, ReactNode } from 'react';
import { ClaudeLogo, CodexLogo } from '../icons';
import { shareAudienceLabelText } from '../lib/share-audience-label';
import {
  parseProviderSourceLabel,
  sourceLabelProvider,
  type UnifiedPluginEntry,
} from '../lib/unified-plugin-entry';
import { Tooltip } from '../primitives/Tooltip';

function entrySourceProvider(
  entry: UnifiedPluginEntry,
): 'Claude' | 'Codex' | undefined {
  if (entry.kind !== 'plugin') return undefined;
  if (entry.origin === 'shared') return entry.sharedSourceProvider;
  if (entry.origin !== 'marketplace') return undefined;
  return sourceLabelProvider(entry.sourceLabel);
}

export function entrySourceTextWithoutProvider(
  entry: UnifiedPluginEntry,
  text: string,
): string {
  if (
    entrySourceProvider(entry) === undefined ||
    entry.origin !== 'marketplace' ||
    text !== entry.sourceLabel?.trim()
  )
    return text;
  return parseProviderSourceLabel(text)?.rest ?? text;
}

export function EntrySourceProviderMark({
  entry,
}: {
  entry: UnifiedPluginEntry;
}): JSX.Element | null {
  const provider = entrySourceProvider(entry);
  if (provider === undefined) return null;
  const Logo = provider === 'Claude' ? ClaudeLogo : CodexLogo;
  const tooltip = `${provider} marketplace`;
  return (
    <Tooltip label={tooltip}>
      <Logo
        width={12}
        height={12}
        role="img"
        aria-label={tooltip}
        data-testid={`entry-source-provider-${entry.id}`}
        className="shrink-0 fg-secondary"
      />
    </Tooltip>
  );
}

export function showsEntrySourceLabel(entry: UnifiedPluginEntry): boolean {
  return (
    entry.kind === 'plugin' &&
    entry.origin === 'marketplace' &&
    Boolean(entry.sourceLabel)
  );
}

export function EntrySourceLabel({
  entry,
  testId,
  shrinkable = false,
}: {
  entry: UnifiedPluginEntry;
  testId: string;
  shrinkable?: boolean;
}): JSX.Element | null {
  if (!showsEntrySourceLabel(entry)) return null;
  return (
    <span
      className={`${shrinkable ? 'min-w-0 shrink' : 'shrink-0'} inline-flex items-center gap-1`}
    >
      <EntrySourceProviderMark entry={entry} />
      <span
        data-testid={testId}
        className={`${shrinkable ? 'min-w-0 shrink truncate' : 'shrink-0'} text-xs fg-tertiary`}
      >
        {entrySourceTextWithoutProvider(entry, entry.sourceLabel ?? '')}
      </span>
    </span>
  );
}

export type PipelineOrigin =
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared'
  | 'curated';

const PIPELINE_ORIGIN_LABELS: Record<PipelineOrigin, string> = {
  bundled: 'Bundled',
  user: 'Custom',
  project: 'Project',
  shared: 'Shared',
  curated: 'Curated',
};

export function pipelineOriginLabel(origin: PipelineOrigin): string {
  return PIPELINE_ORIGIN_LABELS[origin];
}

export function ownShareAudienceText(audience: ShareScope): string {
  return audience === 'private' ? 'Shared' : shareAudienceLabelText(audience);
}

export function PipelineSourceLabel({
  children,
  audience,
  'data-testid': testId,
}: {
  readonly children: ReactNode;
  readonly audience?: ShareScope;
  readonly 'data-testid'?: string;
}): JSX.Element {
  return (
    <span data-testid={testId} className="shrink-0 text-2xs fg-tertiary">
      {children}
      {audience ? ` · ${ownShareAudienceText(audience)}` : null}
    </span>
  );
}
