import { useEffect, useMemo, useState, type JSX } from 'react';
import { RelatedItemsSection } from '@canopy/ui-shared';
import { PIPELINE_SOURCE_META } from './pipeline-source-meta';
import {
  useNavigationStore,
  type EntryDetailReturnContext,
  type PipelineEditDeepLink,
  type PipelineReturnTarget,
} from '@/stores/navigationStore';
import { useActiveWorktreeCwd } from '@/hooks/useActiveWorktreeCwd';
import { useInstalledMarketplaces } from '@/hooks/useInstalledMarketplaces';
import {
  capabilitySimilarityKey,
  findRelatedCapabilitiesForPipeline,
  findSimilarPipelines,
  pipelineRefsKey,
  rawCapabilitySimilarityKey,
} from '@/lib/relatedCapabilities';
import { collectPipelineCapabilityRefs } from '@canopy/execution-engine/pipelines/plugin-collections';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  Pipeline,
  PipelineCapabilityRefsEntry,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';

interface RelatedPipelineSourceData {
  candidates: PipelineInfo[];
  refsEntries: PipelineCapabilityRefsEntry[];
  loading: boolean;
}

function useRelatedPipelineSources(
  cwd?: string,
  refreshKey = 0,
): RelatedPipelineSourceData {
  const [data, setData] = useState<Omit<RelatedPipelineSourceData, 'loading'>>({
    candidates: [],
    refsEntries: [],
  });
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setData({ candidates: [], refsEntries: [] });
    setLoading(true);
    void (async (): Promise<void> => {
      const candidates: PipelineInfo[] = [];
      let refsEntries: PipelineCapabilityRefsEntry[] = [];
      try {
        const [stored, project, refs] = await Promise.all([
          window.pipelines.list(),
          cwd ? window.pipelines.discoverProject(cwd) : Promise.resolve(null),
          window.pipelines.listCapabilityRefs(cwd ? { cwd } : undefined),
        ]);
        if (stored.success && stored.data) {
          candidates.push(...stored.data);
        }
        if (project?.success && project.data) {
          candidates.push(...project.data);
        }
        if (refs.success && refs.data) {
          refsEntries = refs.data.pipelines;
        }
      } catch {}
      if (!cancelled) {
        const readablePipelineKeys = new Set(
          refsEntries.map((entry) => pipelineRefsKey(entry)),
        );
        setData({
          candidates: candidates.filter((candidate) =>
            readablePipelineKeys.has(pipelineRefsKey(candidate)),
          ),
          refsEntries,
        });
        setLoading(false);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [cwd, refreshKey]);
  return { ...data, loading };
}

function editLinkForPipeline(
  info: Pick<PipelineInfo, 'id' | 'source' | 'filePath' | 'remoteId'>,
  cwd?: string,
): PipelineEditDeepLink {
  if (info.source === 'shared') {
    return { pipelineId: info.id, sharedRemoteId: info.remoteId };
  }
  if (info.source === 'project') {
    return { pipelineId: info.id, cwd, filePath: info.filePath };
  }
  return { pipelineId: info.id, source: info.source };
}

function returnTargetForPipeline(
  pipelineInfo: PipelineInfo,
  cwd?: string,
  returnContext?: Pick<
    PipelineReturnTarget,
    | 'returnToEntryId'
    | 'returnToEntryContext'
    | 'returnToPipeline'
    | 'returnToMarketplace'
  >,
): PipelineReturnTarget {
  return {
    pipelineId: pipelineInfo.id,
    ...(pipelineInfo.source === 'project'
      ? { cwd, filePath: pipelineInfo.filePath }
      : {}),
    ...(pipelineInfo.source === 'shared'
      ? { sharedRemoteId: pipelineInfo.remoteId }
      : {}),
    ...(pipelineInfo.source === 'bundled' || pipelineInfo.source === 'user'
      ? { source: pipelineInfo.source }
      : {}),
    ...(returnContext?.returnToEntryId
      ? { returnToEntryId: returnContext.returnToEntryId }
      : {}),
    ...(returnContext?.returnToEntryContext
      ? { returnToEntryContext: returnContext.returnToEntryContext }
      : {}),
    ...(returnContext?.returnToPipeline
      ? { returnToPipeline: returnContext.returnToPipeline }
      : {}),
    ...(returnContext?.returnToMarketplace
      ? { returnToMarketplace: returnContext.returnToMarketplace }
      : {}),
  };
}

interface PipelineRelatedSectionsProps {
  pipeline: Pipeline;
  pipelineInfo: PipelineInfo | null;
  cwd?: string;
  refreshKey: number;
  returnToEntryId?: string;
  returnToEntryContext?: EntryDetailReturnContext;
  returnToPipeline?: PipelineReturnTarget;
  returnToMarketplace?: PipelineReturnTarget['returnToMarketplace'];
  onNavigate: (navigate: (savedPipelineInfo?: PipelineInfo) => void) => void;
}

export function PipelineRelatedSections({
  pipeline,
  pipelineInfo,
  cwd,
  refreshKey,
  returnToEntryId,
  returnToEntryContext,
  returnToPipeline,
  returnToMarketplace,
  onNavigate,
}: PipelineRelatedSectionsProps): JSX.Element {
  const activeCwd = useActiveWorktreeCwd();
  const effectiveCwd = cwd ?? activeCwd;
  const { candidates, refsEntries, loading } = useRelatedPipelineSources(
    effectiveCwd,
    refreshKey,
  );
  const { marketplaces, loading: marketplacesLoading } =
    useInstalledMarketplaces();
  const openPipelineEdit = useNavigationStore((s) => s.openPipelineEdit);
  const shownEdit = useNavigationStore((s) => s.workflowEdit);
  const originWorktree =
    cwd !== undefined && shownEdit?.kind === 'pipeline' && shownEdit.cwd === cwd
      ? shownEdit.worktree
      : undefined;
  const openPluginsNavigation = useNavigationStore(
    (s) => s.openPluginsNavigation,
  );

  const currentReturnTarget = useMemo(
    (): PipelineReturnTarget | undefined =>
      pipelineInfo
        ? returnTargetForPipeline(pipelineInfo, cwd, {
            returnToEntryId,
            returnToEntryContext,
            returnToPipeline,
            returnToMarketplace,
          })
        : undefined,
    [
      pipelineInfo,
      cwd,
      returnToEntryId,
      returnToEntryContext,
      returnToPipeline,
      returnToMarketplace,
    ],
  );

  const capabilityKeys = useMemo(() => {
    const persistedEntry = pipelineInfo
      ? refsEntries.find(
          (entry) =>
            entry.id === pipelineInfo.id &&
            entry.source === pipelineInfo.source,
        )
      : undefined;
    const persistedByRawKey = new Map(
      persistedEntry?.capabilities.map((capability) => [
        capability.key,
        capability,
      ]) ?? [],
    );
    return collectPipelineCapabilityRefs(pipeline).map((ref) => {
      const persistedCapability = persistedByRawKey.get(ref.key);
      return persistedCapability
        ? capabilitySimilarityKey(persistedCapability)
        : rawCapabilitySimilarityKey(ref.key);
    });
  }, [pipeline, pipelineInfo, refsEntries]);

  const refsByPipeline = useMemo(
    () =>
      new Map<string, readonly string[]>(
        refsEntries.map((entry) => [
          pipelineRefsKey(entry),
          entry.capabilities.map(capabilitySimilarityKey),
        ]),
      ),
    [refsEntries],
  );

  const similarPipelines = useMemo(
    () =>
      findSimilarPipelines(
        {
          info: {
            id: pipelineInfo?.id ?? '',
            source: pipelineInfo?.source ?? 'user',
            name: pipeline.name,
            description: pipeline.description ?? '',
            triggerTypes: getTriggerTypes(pipeline.on),
          },
          capabilityKeys,
        },
        candidates,
        refsByPipeline,
      ),
    [pipelineInfo, pipeline, capabilityKeys, candidates, refsByPipeline],
  );

  const relatedCapabilities = useMemo(() => {
    const entry = pipelineInfo
      ? refsEntries.find(
          (candidate) =>
            candidate.id === pipelineInfo.id &&
            candidate.source === pipelineInfo.source,
        )
      : undefined;
    return findRelatedCapabilitiesForPipeline(
      entry?.capabilities ?? [],
      marketplaces,
    );
  }, [pipelineInfo, refsEntries, marketplaces]);

  return (
    <>
      <RelatedItemsSection
        title="Similar workflows"
        emptyLabel="No similar workflows yet."
        loading={loading}
        testId="similar-pipelines-section"
        items={similarPipelines.map((item) => ({
          key: `${item.info.source}:${item.info.id}`,
          icon: item.info.icon,
          title: item.info.name,
          sourceLabel: PIPELINE_SOURCE_META[item.info.source].label,
          reason: item.reasons.join(' · '),
          onOpen: (): void => {
            onNavigate((savedPipelineInfo) => {
              openPipelineEdit({
                ...editLinkForPipeline(item.info, effectiveCwd),
                ...(item.info.source === 'project' && originWorktree
                  ? { worktree: originWorktree }
                  : {}),
                returnToPipeline: savedPipelineInfo
                  ? returnTargetForPipeline(savedPipelineInfo, cwd, {
                      returnToEntryId,
                      returnToEntryContext,
                      returnToPipeline,
                      returnToMarketplace,
                    })
                  : currentReturnTarget,
              });
            });
          },
        }))}
      />
      <RelatedItemsSection
        title="Related skills and plugins"
        emptyLabel="No related skills or plugins yet."
        loading={loading || marketplacesLoading}
        testId="pipeline-related-capabilities-section"
        items={relatedCapabilities.map((item) => ({
          key: item.key,
          title: item.title,
          subtitle: item.subtitle,
          badge: item.kind === 'skill' ? 'Skill' : 'Plugin',
          reason: item.reason,
          onOpen: (): void => {
            onNavigate((savedPipelineInfo) => {
              const returnTarget = savedPipelineInfo
                ? returnTargetForPipeline(savedPipelineInfo, cwd, {
                    returnToEntryId,
                    returnToEntryContext,
                    returnToPipeline,
                  })
                : currentReturnTarget;
              openPluginsNavigation({
                kind: 'entry-detail',
                entryId: item.entryId,
                ...(returnTarget
                  ? { from: { kind: 'pipeline', ...returnTarget } }
                  : {}),
              });
            });
          },
        }))}
      />
    </>
  );
}
