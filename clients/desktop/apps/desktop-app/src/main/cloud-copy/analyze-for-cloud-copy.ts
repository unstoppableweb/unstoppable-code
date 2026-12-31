import { pluginEntryId } from '@canopy/protocol/canopy-core';
import type { PipelinePackageAnalysisSummary } from '@canopy/protocol/pipelines';
import type { InstalledSkillInfo } from '@canopy/protocol/skills';
import type {
  CloudCopyAnalyzeResult,
  CloudCopyAudience,
} from '@canopy/desktop-shared/types';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import { cloudCopyAudience, readLinkedCopyAudience } from './audience';
import { CUSTOM_SOURCE_ID } from '../skills/paths';
import {
  isCopyableInstalledSkill,
  parseInstalledSkillEntry,
} from '../skills/installed-skill-cloud-copy';

async function installedSkills(): Promise<readonly InstalledSkillInfo[]> {
  const { loadSkills } = await import('../skills/skill-service');
  const loaded = loadSkills();
  return loaded.success && loaded.data ? loaded.data : [];
}

async function analyzeSkill(request: {
  sourceId: string;
  skillName: string;
  rawSkill: string;
}): Promise<PipelinePackageAnalysisSummary> {
  const { analyzeSkillCapabilityPackage } =
    await import('../pipelines/pipeline-package-service');
  return analyzeSkillCapabilityPackage(
    { ...request, cloudCopy: true },
    { persistDismissals: false },
  );
}

async function linkedAudience(
  linked: ShareRemoteMetadata | undefined,
  accountId: string,
): Promise<CloudCopyAudience> {
  if (linked === undefined) return 'private';
  try {
    const { resolveCanopyCloudCredentialContext } =
      await import('../canopy-cloud/client');
    const context = await resolveCanopyCloudCredentialContext();
    if (!context.apiKey || context.account?.id.trim() !== accountId)
      throw new Error('The cloud account changed.');
    return (
      (await readLinkedCopyAudience(linked.remoteId, context)) ?? 'private'
    );
  } catch {
    return cloudCopyAudience({
      shareScope: linked.shareScope,
      public: linked.publicLink !== undefined,
    });
  }
}

const CUSTOM_SKILL_PREFIX = `skill:${CUSTOM_SOURCE_ID}/`;

export async function analyzeForCloudCopy(
  entryId: string,
  accountId: string,
): Promise<CloudCopyAnalyzeResult> {
  if (entryId.startsWith(CUSTOM_SKILL_PREFIX)) {
    const skillName = entryId.slice(CUSTOM_SKILL_PREFIX.length);
    if (skillName === '' || skillName.includes('/'))
      return { ok: false, reason: 'not-found' };
    let rawSkill: string;
    try {
      const { readRawSkill } = await import('../skills/skill-service');
      rawSkill = await readRawSkill(`${CUSTOM_SOURCE_ID}/${skillName}`);
    } catch {
      return { ok: false, reason: 'not-found' };
    }
    const remote = (await installedSkills()).find(
      (skill) =>
        skill.sourceId === CUSTOM_SOURCE_ID && skill.name === skillName,
    )?.remote;
    return {
      ok: true,
      analysis: await analyzeSkill({
        sourceId: CUSTOM_SOURCE_ID,
        skillName,
        rawSkill,
      }),
      audience: await linkedAudience(
        remote?.accountId === accountId ? remote : undefined,
        accountId,
      ),
    };
  }
  const installed = parseInstalledSkillEntry(entryId);
  if (installed !== null) return analyzeInstalledSkill(installed, accountId);
  if (!entryId.startsWith('plugin:'))
    return { ok: false, reason: 'unsupported' };
  const { loadMarketplacesCacheOnly } =
    await import('../plugins/plugin-service');
  const cache = await loadMarketplacesCacheOnly();
  const marketplaces = cache.success ? (cache.data?.marketplaces ?? []) : [];
  for (const marketplace of marketplaces) {
    const prefix = pluginEntryId({
      marketplaceId: marketplace.id,
      pluginName: '',
    });
    if (!entryId.startsWith(prefix)) continue;
    const pluginName = entryId.slice(prefix.length);
    if (!marketplace.plugins.some((plugin) => plugin.name === pluginName))
      continue;
    if (marketplace.builtIn === true || marketplace.curated === true)
      return { ok: false, reason: 'unsupported' };
    const { analyzePluginForCloudCopy } =
      await import('../pipelines/pipeline-package-service');
    return {
      ok: true,
      analysis: await analyzePluginForCloudCopy({
        marketplaceId: marketplace.id,
        pluginName,
      }),
      audience: 'private',
    };
  }
  return { ok: false, reason: 'not-found' };
}

async function analyzeInstalledSkill(
  installed: { sourceId: string; skillName: string },
  accountId: string,
): Promise<CloudCopyAnalyzeResult> {
  const { installedSkillCloudCopyEnabled } =
    await import('./installed-skills-flag');
  if (!installedSkillCloudCopyEnabled())
    return { ok: false, reason: 'unsupported' };
  const { sourceId, skillName } = installed;
  const skill = (await installedSkills()).find(
    (candidate) =>
      candidate.sourceId === sourceId && candidate.name === skillName,
  );
  if (skill === undefined) return { ok: false, reason: 'not-found' };
  if (!isCopyableInstalledSkill(skill))
    return { ok: false, reason: 'unsupported' };
  const audience = await linkedAudience(
    skill.remote?.accountId === accountId ? skill.remote : undefined,
    accountId,
  );
  if (audience !== 'private') return { ok: false, reason: 'unsupported' };
  let rawSkill: string;
  try {
    const { readInstalledSkillForCloudCopy } =
      await import('../skills/skill-service');
    rawSkill = await readInstalledSkillForCloudCopy(`${sourceId}/${skillName}`);
  } catch {
    return { ok: false, reason: 'not-found' };
  }
  return {
    ok: true,
    analysis: await analyzeSkill({ sourceId, skillName, rawSkill }),
    audience,
  };
}
