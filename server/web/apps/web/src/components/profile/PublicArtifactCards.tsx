'use client';

import { useMemo, useState, type JSX } from 'react';
import Link from 'next/link';
import { Stack, SegmentedControl, Surface } from '@canopy/ui-shared/components';
import { FileText, Puzzle, Terminal, Workflow } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { formatCount, formatTokens } from '@/components/team/statistics/format';
import type { PublicProfileArtifactCard } from '@canopy/protocol/profile';
import {
  WORKFLOW_ITEM_LABEL,
  WORKFLOW_ITEM_LABEL_PLURAL,
} from '@canopy/ui-shared/lib/workflow-labels';

type CardKind = PublicProfileArtifactCard['kind'];

const KIND_META: Record<
  CardKind,
  { icon: LucideIcon; label: string; plural: string }
> = {
  skill: { icon: Puzzle, label: 'Skill', plural: 'Skills' },
  plan: { icon: FileText, label: 'Plan', plural: 'Plans' },
  run: { icon: Terminal, label: 'Run', plural: 'Runs' },
  pipeline: {
    icon: Workflow,
    label: WORKFLOW_ITEM_LABEL,
    plural: WORKFLOW_ITEM_LABEL_PLURAL,
  },
};

/** Stable filter/tab order, independent of publish order. */
const KIND_ORDER: readonly CardKind[] = ['skill', 'run', 'plan', 'pipeline'];

function CardShell({
  card,
  subtitle,
  children,
}: {
  card: PublicProfileArtifactCard;
  subtitle?: string;
  children?: JSX.Element;
}): JSX.Element {
  const meta = KIND_META[card.kind];
  const Icon = meta.icon;
  return (
    <div className="flex h-full flex-col">
      <Surface
        variant="base"
        corner="16"
        padding="default"
        gap="inline"
        className="flex-1"
      >
        <div className="flex items-center gap-2 text-xs font-medium fg-secondary">
          <Icon size={14} aria-hidden="true" />
          {meta.label}
        </div>
        <p className="font-medium fg-primary">{card.title}</p>
        {subtitle && <p className="text-s fg-secondary">{subtitle}</p>}
        {children}
      </Surface>
    </div>
  );
}

function ArtifactCard({
  card,
  username,
}: {
  card: PublicProfileArtifactCard;
  username: string;
}): JSX.Element {
  if (card.kind === 'skill') {
    return (
      <a
        href={card.sharePath}
        className="block h-full transition-colors hover:opacity-90"
        data-testid="public-artifact-skill"
      >
        <CardShell card={card} subtitle={card.pinnedDescription || undefined} />
      </a>
    );
  }
  if (card.kind === 'run') {
    return (
      <CardShell card={card} subtitle={card.summary || undefined}>
        <ul className="mt-auto flex flex-wrap gap-x-4 gap-y-1 text-xs fg-secondary">
          <li>
            <span className="font-medium fg-primary">
              {formatTokens(card.rollup.inputTokens + card.rollup.outputTokens)}
            </span>{' '}
            tokens
          </li>
          <li>
            <span className="font-medium fg-primary">
              {formatCount(card.rollup.turnCount)}
            </span>{' '}
            turns
          </li>
          <li>
            <span className="font-medium fg-primary">
              {formatCount(card.rollup.toolUseCount)}
            </span>{' '}
            tools
          </li>
        </ul>
      </CardShell>
    );
  }
  // plan | pipeline → detail page
  const href = `/profile/${encodeURIComponent(username)}/artifacts/${encodeURIComponent(
    card.id,
  )}`;
  const subtitle =
    card.kind === 'pipeline' ? card.description || undefined : undefined;
  return (
    <Link
      href={href}
      className="block h-full transition-colors hover:opacity-90"
      data-testid={`public-artifact-${card.kind}`}
    >
      <CardShell card={card} subtitle={subtitle} />
    </Link>
  );
}

interface PublicArtifactCardsProps {
  /**
   * Cards whose descriptions are already plain text: the server flattens them
   * with `withPlainTextArtifactDescriptions` before they reach this client grid.
   */
  artifacts: PublicProfileArtifactCard[];
  username: string;
}

/**
 * Grid of published artifacts with per-type icons. Hidden when empty. When more
 * than one kind is featured, a pill filter (All + one per present kind) lets
 * visitors narrow the grid; a single-kind profile shows no filter.
 */
export function PublicArtifactCards({
  artifacts,
  username,
}: PublicArtifactCardsProps): JSX.Element | null {
  const presentKinds = useMemo(
    () => KIND_ORDER.filter((kind) => artifacts.some((a) => a.kind === kind)),
    [artifacts],
  );
  const [filter, setFilter] = useState<'all' | CardKind>('all');

  if (artifacts.length === 0) {
    return null;
  }

  const showFilters = presentKinds.length > 1;
  // Guard against a stale filter if the set changes underneath us.
  const active =
    filter !== 'all' && presentKinds.includes(filter) ? filter : 'all';
  const visible =
    active === 'all' ? artifacts : artifacts.filter((a) => a.kind === active);

  // Column count tracks the visible count (capped at 3) so 1 card fills the row,
  // 2 cards split it, and 3+ flow as thirds. Static class strings for Tailwind.
  const gridCols =
    visible.length === 1
      ? 'grid-cols-1'
      : visible.length === 2
        ? 'grid-cols-1 sm:grid-cols-2'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';

  return (
    <Stack as="section" gap="group" data-testid="public-profile-artifacts">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-m font-semibold fg-primary">Published work</h2>
        {showFilters && (
          <SegmentedControl<'all' | CardKind>
            semantics="tabs"
            width="content"
            label="Filter published work"
            value={active}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All', dataTestId: 'artifact-filter-all' },
              ...presentKinds.map((kind) => ({
                value: kind,
                label: KIND_META[kind].plural,
                dataTestId: `artifact-filter-${kind}`,
              })),
            ]}
          />
        )}
      </div>
      <div className={`grid gap-4 ${gridCols}`}>
        {visible.map((card) => (
          <ArtifactCard
            key={`${card.kind}:${card.id}`}
            card={card}
            username={username}
          />
        ))}
      </div>
    </Stack>
  );
}
