import type { SharedImportPort } from './port';

import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import type {
  InstallSkillCapabilityPackageResult,
  PublicShareSkillOrigin,
  SharedSkillDetail,
  SkillWriteFailureCode,
  WriteRawSkillRequest,
} from '../../types/skills';

export type SharedSkillImportSource = Pick<
  SharedSkillDetail,
  'name' | 'rawSkill' | 'contentHash'
> & {
  id?: string;
  sourceRemoteId?: string;
  package?: SharedSkillDetail['package'];
  distributionMode?: SharedSkillDetail['distributionMode'];
  fromPublicShare?: boolean;
  publicCollection?: PublicShareSkillOrigin['collection'];
  inCollection?: boolean;
  replaceInstalled?: NonNullable<WriteRawSkillRequest['replaceInstalled']>;
};

export const CUSTOM_SKILL_SOURCE_ID = 'custom:app';

export interface LocalImportedSkill {
  skillId: string;
  skillName: string;
  reused: boolean;
  packageInstall?: InstallSkillCapabilityPackageResult;
  packageInstallError?: string;
  subscriptionWarning?: 'subscription-update-failed';
}

const MAX_SUFFIX_ATTEMPTS = 100;

export async function importSharedSkill(
  port: SharedImportPort,
  detail: SharedSkillImportSource,
): Promise<LocalImportedSkill> {
  const sourceRemoteId = detail.sourceRemoteId ?? detail.id;
  const contextEnabled = port.receiptsEnforced();
  if (sourceRemoteId && !detail.fromPublicShare && contextEnabled) {
    const written = await port.skills.writeRawSkill({
      skillName: detail.name,
      rawSkill: detail.rawSkill,
      sourceRemoteId,
      ...(detail.inCollection === true ? { inCollection: true } : {}),
      ...(detail.replaceInstalled
        ? { replaceInstalled: detail.replaceInstalled }
        : {}),
    });
    return {
      skillId: written.skillId,
      skillName: written.skillName,
      reused: false,
      ...(written.subscriptionWarning
        ? { subscriptionWarning: written.subscriptionWarning }
        : {}),
      ...(await installPackagedFiles(port, detail, written.skillName)),
    };
  }
  if (detail.replaceInstalled) {
    throw new Error(
      'Skill unavailable (replacement-unsupported). Open the shared skill again to review it.',
    );
  }
  const existing =
    detail.fromPublicShare && contextEnabled
      ? null
      : await findExistingByContent(port, detail);
  if (existing) {
    const packaged = await installPackagedFiles(
      port,
      detail,
      existing.skillName,
    );
    await recordDefinitionOnlyOrigin(
      port,
      detail,
      existing.skillName,
      packaged,
    );
    return {
      ...existing,
      reused: true,
      ...packaged,
    };
  }

  const baseName = detail.name;
  const publicShare =
    detail.fromPublicShare === true && detail.id !== undefined
      ? {
          externalId: detail.id,
          contentHash: detail.contentHash,
          ...(detail.publicCollection
            ? { collection: detail.publicCollection }
            : {}),
        }
      : undefined;
  for (let attempt = 0; attempt < MAX_SUFFIX_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
    try {
      const written = await port.skills.writeRawSkill({
        skillName: candidate,
        rawSkill: detail.rawSkill,
        ...(publicShare ? { publicShare } : {}),
      });
      const packaged = await installPackagedFiles(
        port,
        detail,
        written.skillName,
      );
      await recordDefinitionOnlyOrigin(
        port,
        detail,
        written.skillName,
        packaged,
      );
      return {
        skillId: written.skillId,
        skillName: written.skillName,
        reused: false,
        ...packaged,
      };
    } catch (err: unknown) {
      if (!isNameCollisionError(err)) {
        throw err;
      }
    }
  }

  throw new Error(
    `Could not import shared skill "${baseName}": exhausted ${MAX_SUFFIX_ATTEMPTS} name-suffix attempts.`,
  );
}

function isNameCollisionError(err: unknown): boolean {
  if (err instanceof Error) {
    const lower = err.message.toLowerCase();
    return (
      lower.includes('already exists') ||
      lower.includes('exists') ||
      lower.includes('eexist')
    );
  }
  return false;
}

async function findExistingByContent(
  port: SharedImportPort,
  detail: SharedSkillImportSource,
): Promise<{ skillId: string; skillName: string } | null> {
  const found = await findInstalledSkillByContentHash(port, detail.contentHash);
  return found ? { skillId: found.skillId, skillName: found.skillName } : null;
}

export async function findInstalledSkillByContentHash(
  port: SharedImportPort,
  contentHash: string,
): Promise<{ skillId: string; sourceId: string; skillName: string } | null> {
  const skillsResult = await port.skills.loadSkills();
  if (!skillsResult.success || !skillsResult.data) return null;

  const customs = skillsResult.data.filter(
    (skill) => skill.sourceId === CUSTOM_SKILL_SOURCE_ID,
  );

  for (const skill of customs) {
    try {
      const raw = await port.skills.readRawSkill(
        `${skill.sourceId}/${skill.name}`,
      );
      if (await contentHashMatches(raw, contentHash)) {
        return {
          skillId: `${skill.sourceId}/${skill.name}`,
          sourceId: skill.sourceId,
          skillName: skill.name,
        };
      }
    } catch {}
  }

  return null;
}

export type SharedSkillInstallLookup =
  | { status: 'absent' }
  | {
      status: 'installed';
      skillId: string;
      sourceId: string;
      skillName: string;
      updateAvailable: boolean;
      locallyEdited: boolean;
      localContentHash: string;
      sourceContentHash: string;
    }
  | { status: 'missing-copy' }
  | { status: 'unverified' };

export interface InstalledSharedSkillTarget {
  readonly sourceId: string;
  readonly skillName: string;
}

export async function lookupInstalledSharedSkill(
  port: SharedImportPort,
  detail: Pick<
    SharedSkillDetail,
    'id' | 'rawSkill' | 'contentHash' | 'distributionMode' | 'package'
  > & { installedCopyIds?: readonly string[] },
  target?: InstalledSharedSkillTarget,
): Promise<SharedSkillInstallLookup> {
  if (target && target.sourceId !== CUSTOM_SKILL_SOURCE_ID)
    return { status: 'unverified' };
  if (!port.receiptsEnforced()) {
    if (target) return { status: 'unverified' };
    if (detail.distributionMode === 'package') return { status: 'absent' };
    const found = await findInstalledSkillByContentHash(
      port,
      detail.contentHash,
    );
    if (!found) return { status: 'absent' };
    const hash = detail.contentHash.toLowerCase();
    return {
      status: 'installed',
      ...found,
      updateAvailable: false,
      locallyEdited: false,
      localContentHash: hash,
      sourceContentHash: hash,
    };
  }
  try {
    const copyIds =
      detail.installedCopyIds ??
      (await port.skills.getShared(detail.id)).installedCopyIds;
    if (copyIds === undefined) return { status: 'unverified' };
    const skillsResult = await port.skills.loadSkills();
    if (!skillsResult.success || !skillsResult.data)
      return { status: 'unverified' };
    const receipted = skillsResult.data.filter(
      (skill) =>
        skill.sourceId === CUSTOM_SKILL_SOURCE_ID &&
        skill.installedFromShare?.remoteId === detail.id &&
        (target === undefined || skill.name === target.skillName) &&
        (copyIds === undefined ||
          copyIds.includes(`${skill.sourceId}/${skill.name}`)),
    );
    if (receipted.length === 0)
      return target
        ? { status: 'missing-copy' }
        : copyIds !== undefined && copyIds.length > 0
          ? { status: 'missing-copy' }
          : { status: 'absent' };
    const sourceContentHash = await sha256Hex(detail.rawSkill);
    if (!sourceContentHash) return { status: 'unverified' };
    let unreadable = false;
    let selected: Extract<
      SharedSkillInstallLookup,
      { status: 'installed' }
    > | null = null;
    const ordered = [...receipted].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const skill of ordered) {
      const skillId = `${skill.sourceId}/${skill.name}`;
      let localContentHash: string;
      try {
        localContentHash = await sha256Hex(
          await port.skills.readRawSkill(skillId),
        );
      } catch {
        unreadable = true;
        continue;
      }
      if (!localContentHash) return { status: 'unverified' };
      const origin = skill.installedFromShare;
      const packageCurrent =
        detail.distributionMode !== 'package' ||
        (detail.package !== undefined &&
          origin?.packageDigest === detail.package.digest);
      const current =
        localContentHash === sourceContentHash &&
        packageCurrent &&
        origin?.replacementPending !== true;
      const candidate = {
        status: 'installed' as const,
        skillId,
        sourceId: skill.sourceId,
        skillName: skill.name,
        updateAvailable: !current,
        locallyEdited:
          origin?.contentHash === undefined ||
          origin.contentHash.toLowerCase() !== localContentHash,
        localContentHash,
        sourceContentHash,
      };
      if (current) return candidate;
      selected ??= candidate;
    }
    if (selected) return selected;
    return unreadable ? { status: 'unverified' } : { status: 'missing-copy' };
  } catch {
    return { status: 'unverified' };
  }
}

export function sharedSkillWriteFailureCode(
  error: unknown,
): SkillWriteFailureCode | null {
  const match =
    /\((replacement-unsupported|invalid-replacement|review-required|missing-copy|local-conflict|source-conflict|recovery-required)\)/.exec(
      extractIpcErrorMessage(error),
    );
  switch (match?.[1]) {
    case 'replacement-unsupported':
    case 'invalid-replacement':
    case 'review-required':
    case 'missing-copy':
    case 'local-conflict':
    case 'source-conflict':
    case 'recovery-required':
      return match[1];
    default:
      return null;
  }
}

async function contentHashMatches(
  raw: string,
  remoteHash: string,
): Promise<boolean> {
  try {
    const localHash = await sha256Hex(raw);
    return localHash === remoteHash.toLowerCase();
  } catch {
    return false;
  }
}

async function sha256Hex(input: string): Promise<string> {
  const subtle =
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto !== 'undefined'
      ? globalThis.crypto.subtle
      : undefined;
  if (!subtle) {
    return '';
  }
  const data = new TextEncoder().encode(input);
  const buffer = await subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return /^[a-f0-9]{64}$/.test(hex) ? hex : '';
}

async function installPackagedFiles(
  port: SharedImportPort,
  detail: SharedSkillImportSource,
  skillName: string,
): Promise<{
  packageInstall?: InstallSkillCapabilityPackageResult;
  packageInstallError?: string;
}> {
  if (
    detail.distributionMode !== 'package' ||
    detail.package === undefined ||
    detail.id === undefined
  ) {
    return {};
  }
  try {
    return {
      packageInstall: await port.skills.installCapabilityPackage({
        remoteId: detail.id,
        skillName,
        primaryRootName: detail.name,
        packageRef: { version: 1, digest: detail.package.digest },
        ...(detail.fromPublicShare === true ? { publicShare: true } : {}),
      }),
    };
  } catch (error) {
    const message = extractIpcErrorMessage(error);
    return {
      packageInstallError:
        message === 'Unknown error'
          ? 'The supporting files could not be installed.'
          : message,
    };
  }
}

async function recordDefinitionOnlyOrigin(
  port: SharedImportPort,
  detail: SharedSkillImportSource,
  skillName: string,
  result: {
    packageInstall?: InstallSkillCapabilityPackageResult;
    packageInstallError?: string;
  },
): Promise<void> {
  if (result.packageInstall !== undefined || detail.id === undefined) return;
  try {
    await port.skills.recordShareOrigin({
      localId: skillName,
      originExternalId: detail.id,
      contentHash: detail.contentHash,
    });
  } catch {}
}

export const SKILL_FILES_NOT_INSTALLED_LABEL =
  'Skill added, but its supporting files could not be installed.';
export const SKILL_FILES_NOT_UPDATED_LABEL =
  'Skill updated, but its supporting files could not be installed.';

export function describeSharedSkillImportNotice(
  result: {
    packageInstall?: InstallSkillCapabilityPackageResult;
    packageInstallError?: string;
  },
  outcome: 'installed' | 'updated' = 'installed',
): string | null {
  if (result.packageInstallError !== undefined) {
    return `${
      outcome === 'updated'
        ? SKILL_FILES_NOT_UPDATED_LABEL
        : SKILL_FILES_NOT_INSTALLED_LABEL
    } ${result.packageInstallError}`;
  }
  const install = result.packageInstall;
  if (!install) return null;
  const details: string[] = [];
  const kept = install.keptLocalFiles.length;
  if (kept === 1) {
    details.push('You already had one of its files, so your version was kept.');
  } else if (kept > 1) {
    details.push(
      `You already had ${kept} of its files, so your versions were kept.`,
    );
  }
  for (const dependency of install.installedDependencies) {
    if (dependency.localName === dependency.name) continue;
    details.push(
      `Its ${dependency.name} skill was added as ${dependency.localName}, because you already have a different ${dependency.name}.`,
    );
  }
  const plugin = install.uninstalledResourceLabels;
  if (plugin.length > 0) {
    details.push(
      `It also uses ${joinLabels(plugin)}, which come from a plugin and were not added.`,
    );
  }
  return details.length === 0
    ? null
    : [
        outcome === 'updated' ? 'Skill updated.' : 'Skill added.',
        ...details,
      ].join(' ');
}

function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}
