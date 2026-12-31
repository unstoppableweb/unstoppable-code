import { useEffect, useMemo, useState, type JSX } from 'react';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { RelatedItemsSection } from '@canopy/ui-shared';
import { marketplaceTitleCase } from '@canopy/ui-shared/lib';
import { PIPELINE_SOURCE_META } from '../pipeline/pipeline-source-meta';
import {
  useNavigationStore,
  type PipelineEditDeepLink,
} from '@/stores/navigationStore';
import { useActiveWorktreeCwd } from '@/hooks/useActiveWorktreeCwd';
import { useInstalledMarketplaces } from '@/hooks/useInstalledMarketplaces';
import { useSkillList } from '@/hooks/useSkillList';
import {
  entryIdForSelection,
  findRelatedCapabilitiesForSubject,
  findRelatedPipelines,
  type CapabilitySubject,
} from '@/lib/relatedCapabilities';
import type { PipelineCapabilityRefsEntry } from '@canopy/execution-engine/types/pipeline';

function usePipelineCapabilityRefs(cwd?: string): {
  entries: PipelineCapabilityRefsEntry[];
  loading: boolean;
} {
  const [entries, setEntries] = useState<PipelineCapabilityRefsEntry[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setEntries([]);
    setLoading(true);
    void (async (): Promise<void> => {
      try {
        const result = await window.pipelines.listCapabilityRefs(
          cwd ? { cwd } : undefined,
        );
        if (!cancelled && result.success && result.data) {
          setEntries(result.data.pipelines);
        }
      } catch {
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [cwd]);
  return { entries, loading };
}

interface CapabilityRelatedSectionsProps {
  subject: CapabilitySubject;
  subjectEntryId?: string;
  onBeforeNavigate?: () => void;
  onOpenEntry?: (entryId: string) => void;
  onOpenPipeline?: (link: PipelineEditDeepLink) => void;
  flush?: boolean;
  presentation?: 'cards' | 'list';
}

export function CapabilityRelatedSections({
  subject,
  subjectEntryId,
  onBeforeNavigate,
  onOpenEntry,
  onOpenPipeline,
  flush = false,
  presentation = 'cards',
}: CapabilityRelatedSectionsProps): JSX.Element {
  const cwd = useActiveWorktreeCwd();
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const { entries, loading: refsLoading } = usePipelineCapabilityRefs(cwd);
  const { marketplaces, loading: marketplacesLoading } =
    useInstalledMarketplaces();
  const { skills, loading: skillsLoading } = useSkillList();
  const openPipelineEdit = useNavigationStore((s) => s.openPipelineEdit);
  const openPluginsNavigation = useNavigationStore(
    (s) => s.openPluginsNavigation,
  );

  const subjectValueKey =
    subject.kind === 'skill'
      ? `skill:${subject.sourceId}:${subject.skillName}`
      : `plugin:${subject.marketplaceId}:${subject.pluginName}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableSubject = useMemo(() => subject, [subjectValueKey]);

  const effectiveSubjectEntryId = useMemo(
    () =>
      subjectEntryId ??
      (stableSubject.kind === 'skill'
        ? `skill:${stableSubject.sourceId}:${stableSubject.skillName}`
        : entryIdForSelection(
            {
              kind: 'plugin',
              marketplaceId: stableSubject.marketplaceId,
              pluginName: stableSubject.pluginName,
            },
            marketplaces,
          )),
    [subjectEntryId, stableSubject, marketplaces],
  );

  const relatedPipelines = useMemo(
    () => findRelatedPipelines(stableSubject, entries),
    [stableSubject, entries],
  );

  const relatedCapabilities = useMemo(
    () =>
      findRelatedCapabilitiesForSubject(stableSubject, {
        skills,
        marketplaces,
      }),
    [stableSubject, skills, marketplaces],
  );

  const sharedReason = (
    reasons: readonly (string | undefined)[],
  ): string | undefined =>
    presentation === 'list' &&
    reasons.length > 0 &&
    reasons.every((reason) => reason && reason === reasons[0])
      ? reasons[0]
      : undefined;
  const pipelinesReason = sharedReason(
    relatedPipelines.map((item) => item.reason),
  );
  const capabilitiesReason = sharedReason(
    relatedCapabilities.map((item) => item.reason),
  );

  return (
    <div
      className={
        flush
          ? 'flex flex-col gap-6 empty:hidden'
          : 'pt-8 flex flex-col gap-8 empty:hidden'
      }
      data-testid="capability-related-sections"
    >
      <RelatedItemsSection
        title="Related workflows"
        {...(pipelinesReason ? { description: pipelinesReason } : {})}
        presentation={presentation}
        hideWhenEmpty={presentation === 'list'}
        emptyLabel="No workflows use this yet."
        loading={refsLoading}
        testId="related-pipelines-section"
        items={relatedPipelines.map((item) => ({
          key: `${item.source}:${item.id}`,
          icon: item.icon,
          title: item.name,
          sourceLabel: PIPELINE_SOURCE_META[item.source].label,
          reason: item.reason,
          onOpen: (): void => {
            const link: PipelineEditDeepLink = {
              pipelineId: item.id,
              ...(item.source === 'project'
                ? { cwd, filePath: item.filePath }
                : { source: item.source }),
              returnToEntryId: effectiveSubjectEntryId,
            };
            if (onOpenPipeline) {
              onOpenPipeline(link);
              return;
            }
            onBeforeNavigate?.();
            openPipelineEdit(link);
          },
        }))}
      />
      {!discoveryEnabled && (
        <RelatedItemsSection
          title="Related skills and plugins"
          {...(capabilitiesReason ? { description: capabilitiesReason } : {})}
          presentation={presentation}
          hideWhenEmpty={presentation === 'list'}
          emptyLabel="No related skills or plugins yet."
          loading={marketplacesLoading || skillsLoading}
          testId="related-capabilities-section"
          items={relatedCapabilities.map((item) => ({
            key: item.key,
            title: marketplaceTitleCase(item.title),
            subtitle: item.subtitle,
            badge: item.kind === 'skill' ? 'Skill' : 'Plugin',
            kind: item.kind,
            reason: item.reason,
            onOpen: (): void => {
              if (onOpenEntry) {
                onOpenEntry(item.entryId);
                return;
              }
              onBeforeNavigate?.();
              openPluginsNavigation({
                kind: 'entry-detail',
                entryId: item.entryId,
                from: { kind: 'entry', entryId: effectiveSubjectEntryId },
              });
            },
          }))}
        />
      )}
    </div>
  );
}
