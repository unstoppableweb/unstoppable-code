import type { PipelinePackageInstallRecordV1 } from '@canopy/execution-engine/types/pipeline';
import {
  serializePipelineToYaml,
  tryParseAndValidateYaml,
} from './pipeline-yaml';

export interface InstalledPipelineMatch {
  pipelineId: string;
  installedPackageDigest?: string;
  updateAvailable?: boolean;
}

export async function findInstalledPipelineByContent(
  rawPipeline: string,
  expectedPackageDigest?: string,
  expectedOriginExternalId?: string,
  expectedPipelineContentHash?: string,
): Promise<InstalledPipelineMatch | null> {
  const parsed = tryParseAndValidateYaml(rawPipeline);
  if (!parsed.success) return null;
  const canonical = serializePipelineToYaml(parsed.pipeline);

  const listed = await window.pipelines.list();
  if (!listed.success || !listed.data) return null;
  const candidates = listed.data.filter(
    (info) => info.source === 'user' && info.name === parsed.pipeline.name,
  );

  for (const candidate of candidates) {
    try {
      const loaded = await window.pipelines.get({
        id: candidate.id,
        source: 'user',
      });
      if (!loaded.success || !loaded.data) continue;
      if (serializePipelineToYaml(loaded.data.content) !== canonical) continue;

      if (
        expectedPackageDigest === undefined &&
        expectedOriginExternalId === undefined
      ) {
        return { pipelineId: candidate.id };
      }
      const installRecord = await readInstalledPackageRecord(candidate.id);
      if (expectedPackageDigest === undefined) {
        if (
          installRecord?.distributionMode !== 'definition_only' ||
          installRecord.originExternalId !== expectedOriginExternalId ||
          (expectedPipelineContentHash !== undefined &&
            installRecord.pipelineContentHash !== expectedPipelineContentHash)
        ) {
          continue;
        }
        return { pipelineId: candidate.id };
      }
      if (!installRecord?.packageDigest) continue;
      if (
        expectedOriginExternalId !== undefined &&
        installRecord.originExternalId !== expectedOriginExternalId
      ) {
        continue;
      }
      const installedPackageDigest = installRecord.packageDigest;
      return {
        pipelineId: candidate.id,
        installedPackageDigest,
        updateAvailable: installedPackageDigest !== expectedPackageDigest,
      };
    } catch {}
  }
  return null;
}

async function readInstalledPackageRecord(
  pipelineId: string,
): Promise<PipelinePackageInstallRecordV1 | null> {
  const listInstalls = window.pipelines.listPackageInstalls?.bind(
    window.pipelines,
  );
  if (!listInstalls) return null;
  try {
    const result = await listInstalls();
    if (!result.success || !result.data) return null;
    const record = result.data.find(
      (entry: PipelinePackageInstallRecordV1) =>
        entry.localPipelineId === pipelineId,
    );
    return record ?? null;
  } catch {
    return null;
  }
}
