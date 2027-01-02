import { createHash } from 'node:crypto';
import {
  CatalogHostRefusedError,
  type CatalogPublication,
  type CatalogPublishOptions,
  type CatalogPublishPackage,
} from '@canopy/core-runtime/node/catalog';
import {
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
  skillEntryId,
} from '@canopy/protocol/canopy-core';
import { SKILL_CREATE_EXPECTED_AUDIENCE_CAPABILITY } from '@canopy/protocol/canopy-server';
import {
  groupCapabilityPackageProviderTwins,
  type PipelinePackageManifestV1,
  type PipelinePackageRef,
  type PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  type InstalledSkillInfo,
  type SharedSkillDetail,
} from '@canopy/protocol/skills';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import type {
  AnalyzeSkillCapabilityPackageInput,
  PackageConsentFacts,
  SkillAnalysisSubject,
} from '../pipelines/pipeline-package-service';
import {
  PackageAnalysisBlockedError,
  ShareOperationError,
  ShareStageError,
  SkillSecretDetectedError,
} from '../sharing/share-operation-result';
import type { CloudCopyAudience } from '@canopy/desktop-shared/types';
import {
  cloudCopyAudience,
  linkedCopyAudience,
  readLinkedCopy,
} from '../cloud-copy/audience';
import { setCloudCopyConsentInDaemon } from '../lib/daemon-skill-write-route';
import {
  CloudCopyConsentStore,
  type CloudCopyConsent,
} from './cloud-copy-consents';
import { CUSTOM_SOURCE_ID, getSkillsRootDir } from './paths';
import { skillLinkStamp } from './skill-link-log';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  isCopyableInstalledSkill,
  parseInstalledSkillEntry,
} from './installed-skill-cloud-copy';

export interface ShareSourceOptions {
  readonly installedSource: boolean;
}

export interface PublishSkillDeps {
  loadSkills: () => Promise<readonly InstalledSkillInfo[]>;
  readRawSkill: (localId: string) => Promise<string>;
  installedSkillsEnabled: () => Promise<boolean>;
  readInstalledSkill: (localId: string) => Promise<string>;
  fingerprintInstalledSkill: (localId: string) => Promise<string>;
  assertCreateAudienceSupported: (
    context: CanopyCloudCredentialContext,
  ) => Promise<void>;
  analysisSubject: (analysisId: string) => Promise<SkillAnalysisSubject | null>;
  analysisFacts: (
    analysisId: string,
    selectedOptionalResourceIds: readonly string[],
  ) => Promise<PackageConsentFacts | null>;
  credentials: () => Promise<{
    accountId: string;
    context: CanopyCloudCredentialContext;
  }>;
  commitPackage: (
    pkg: CatalogPublishPackage,
    context: CanopyCloudCredentialContext,
    stillInTime?: () => void,
    cloudCopyBinding?: {
      accountId: string;
      audience: CloudCopyAudience;
    },
  ) => Promise<{
    capabilityPackage: PipelinePackageRef;
    committedPackageUploadId: string;
  }>;
  createSharedSkill: (
    request: {
      sourceSkillId: string;
      rawSkill: string;
      shareScope: 'private';
      capabilityPackage: PipelinePackageRef;
      committedPackageUploadId: string;
      expectedSourceSha256: string;
      expectedAudience: CloudCopyAudience;
    },
    context: CanopyCloudCredentialContext,
    options?: ShareSourceOptions,
  ) => Promise<SharedSkillDetail>;
  updateSharedSkill: (
    request: {
      sourceSkillId: string;
      skillId: string;
      rawSkill: string;
      expectedContentHash: string;
      capabilityPackage: PipelinePackageRef;
      committedPackageUploadId: string;
      expectedSourceSha256: string;
      expectedAudience: CloudCopyAudience;
      expectedCurrentPackageDigest: string | null;
    },
    context: CanopyCloudCredentialContext,
    beforeWrite?: () => void,
    options?: ShareSourceOptions,
  ) => Promise<SharedSkillDetail>;
  writeLink: (
    localId: string,
    remote: ShareRemoteMetadata,
    since: number,
    options?: { replaceOnly?: boolean },
  ) => Promise<void>;
  writeConsent: (localId: string, consent: CloudCopyConsent) => Promise<void>;
  now: () => string;
  linkedCopy: (
    skillId: string,
    context: CanopyCloudCredentialContext,
  ) => Promise<SharedSkillDetail | null>;
}

const consentStore = (): CloudCopyConsentStore =>
  CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir());

const defaultDeps: PublishSkillDeps = {
  linkedCopy: readLinkedCopy,
  loadSkills: async () => {
    const { loadSkills } = await import('./skill-service');
    const { filterStoredSkillContexts } =
      await import('./skill-install-context');
    const loaded = loadSkills();
    return loaded.success && loaded.data
      ? filterStoredSkillContexts(loaded.data)
      : [];
  },
  readRawSkill: async (localId) =>
    (await import('./skill-service')).readRawSkill(localId),
  installedSkillsEnabled: async () =>
    (
      await import('../cloud-copy/installed-skills-flag')
    ).installedSkillCloudCopyEnabled(),
  readInstalledSkill: async (localId) =>
    (await import('./skill-service')).readInstalledSkillForCloudCopy(localId),
  fingerprintInstalledSkill: async (localId) =>
    (await import('./skill-service')).fingerprintInstalledSkillForCloudCopy(
      localId,
    ),
  assertCreateAudienceSupported: async (context) => {
    const { assertCanopyCloudCapability } =
      await import('../canopy-cloud/client');
    await assertCanopyCloudCapability(
      SKILL_CREATE_EXPECTED_AUDIENCE_CAPABILITY,
      context,
    );
  },
  analysisSubject: async (analysisId) =>
    (
      await import('../pipelines/pipeline-package-service')
    ).skillAnalysisSubject(analysisId),
  analysisFacts: async (analysisId, selectedOptionalResourceIds) =>
    (
      await import('../pipelines/pipeline-package-service')
    ).packageAnalysisConsentFacts(analysisId, selectedOptionalResourceIds),
  credentials: async () => {
    const { resolveCanopyCloudCredentialContext } =
      await import('../canopy-cloud/client');
    const context = await resolveCanopyCloudCredentialContext();
    const accountId = context.apiKey ? context.account?.id.trim() : undefined;
    if (!accountId)
      throw new CanopyCloudClientError(
        'missing-api-key',
        'Sign in to add skills to the cloud.',
      );
    return { accountId, context };
  },
  commitPackage: async (pkg, context, stillInTime, cloudCopyBinding) => {
    const { assertSharedSkillsSupported } =
      await import('./canopy-server-client');
    await assertSharedSkillsSupported(context);
    const service = await import('../pipelines/pipeline-package-service');
    const request = {
      analysisId: pkg.analysisId,
      selectedOptionalResourceIds: [...pkg.selectedOptionalResourceIds],
    };
    if (cloudCopyBinding === undefined)
      return service.createSubjectCapabilityPackage(
        request,
        undefined,
        context,
        stillInTime,
      );
    if (context.account?.id.trim() !== cloudCopyBinding.accountId)
      throw new CatalogHostRefusedError('publish-package-stale');
    return service.createSkillCloudCopyCapabilityPackage(
      request,
      cloudCopyBinding.audience,
      context,
      stillInTime,
    );
  },
  createSharedSkill: async (request, context, options) =>
    (await import('./canopy-server-client')).createSharedSkill(
      request,
      context,
      { allowInstalledSource: options?.installedSource === true },
    ),
  updateSharedSkill: async (request, context, beforeWrite, options) =>
    (await import('./canopy-server-client')).updateSharedSkill(
      request,
      context,
      beforeWrite,
      { allowInstalledSource: options?.installedSource === true },
    ),
  writeLink: async (localId, remote, since, options) =>
    (await import('./skill-service')).writeSkillRemoteMetadata(
      localId,
      remote,
      since,
      options,
    ),
  writeConsent: (localId, consent) =>
    setCloudCopyConsentInDaemon(localId, consent),
  now: () => new Date().toISOString(),
};

const CUSTOM_PREFIX = `skill:${CUSTOM_SOURCE_ID}/`;

function carriedResourceIds(
  resources: PipelinePackageManifestV1['resources'],
  summary: PipelinePackageSummary | null | undefined,
): Set<string> {
  const listed = new Set(summary?.resources.map((resource) => resource.id));
  return new Set(
    groupCapabilityPackageProviderTwins(resources)
      .filter((group) => group.some((resource) => listed.has(resource.id)))
      .flatMap((group) => group.map((resource) => resource.id)),
  );
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const updateFrom = (
  link: ShareRemoteMetadata,
  copy: SharedSkillDetail | null,
  sourceSha256: string,
  packageDigest: string,
): string =>
  copy?.id === link.remoteId &&
  copy.contentHash === sourceSha256 &&
  copy.package?.digest === packageDigest
    ? copy.contentHash
    : link.contentHash;

const unwrapShareStage = (error: unknown): unknown =>
  error instanceof ShareStageError ? error.failureCause : error;

function cloudRefusal(thrown: unknown): CatalogHostRefusedError {
  if (thrown instanceof CatalogHostRefusedError) return thrown;
  const error = unwrapShareStage(thrown);
  return new CatalogHostRefusedError(
    error instanceof SkillSecretDetectedError ||
      (error instanceof PackageAnalysisBlockedError && error.secretDetected)
      ? 'publish-secret-detected'
      : error instanceof PackageAnalysisBlockedError
        ? 'publish-package-blocked'
        : error instanceof ShareOperationError &&
            error.kind === 'dependency-review'
          ? 'publish-package-stale'
          : error instanceof CanopyCloudClientError &&
              error.status === 409 &&
              error.serverCode === 'audience_changed'
            ? 'publish-package-stale'
            : error instanceof CanopyCloudClientError && error.status === 409
              ? 'publish-revision-moved'
              : 'publish-remote-unavailable',
    thrown,
  );
}

export async function publishSkillToCloud(
  entryId: string,
  pkg: CatalogPublishPackage,
  deps: PublishSkillDeps = defaultDeps,
  options: CatalogPublishOptions = {},
): Promise<CatalogPublication> {
  const installed = entryId.startsWith(CUSTOM_PREFIX)
    ? null
    : parseInstalledSkillEntry(entryId);
  if (
    !entryId.startsWith(CUSTOM_PREFIX) &&
    (installed === null || !(await deps.installedSkillsEnabled()))
  )
    throw new CatalogHostRefusedError('publish-source-unsupported');
  const sourceId = installed?.sourceId ?? CUSTOM_SOURCE_ID;
  const skillName = installed?.skillName ?? entryId.slice(CUSTOM_PREFIX.length);
  await settleLinkWrites([...linkWrites.keys()], deps);
  const linkSince = skillLinkStamp();
  const named = (candidate: InstalledSkillInfo): boolean =>
    candidate.sourceId === sourceId && candidate.name === skillName;
  const landed = linkWritesLanded;
  let skill = (await deps.loadSkills()).find(named);
  const queued = skill?.remote?.remoteId;
  if (
    queued !== undefined &&
    (linkWrites.has(queued) || linkWritesLanded !== landed)
  ) {
    await settleLinkWrites([queued], deps);
    skill = (await deps.loadSkills()).find(named);
  }
  if (skill === undefined)
    throw new CatalogHostRefusedError('publish-entry-not-found');
  if (installed !== null && !isCopyableInstalledSkill(skill))
    throw new CatalogHostRefusedError('publish-source-unsupported');
  const shareSource: ShareSourceOptions = {
    installedSource: installed !== null,
  };
  const localId = `${sourceId}/${skillName}`;
  const rawSkill =
    installed === null
      ? await deps.readRawSkill(localId)
      : await deps.readInstalledSkill(localId);
  const secret = scanSharedSkillForSecrets({
    skillName,
    files: [{ path: 'SKILL.md', text: rawSkill }],
  });
  if (secret !== null)
    throw new CatalogHostRefusedError(
      'publish-secret-detected',
      new SkillSecretDetectedError(sharedSkillSecretMessage(secret), 'prepare'),
    );
  const checked = sha256(rawSkill);
  const analysed = await deps.analysisSubject(pkg.analysisId);
  if (
    analysed?.sourceId !== sourceId ||
    analysed.skillName !== skillName ||
    analysed.contentHash !== checked ||
    !analysed.cloudCopy ||
    analysed.accountId === null ||
    analysed.accountId !== options.expectedAccountId ||
    analysed.audience === null
  )
    throw new CatalogHostRefusedError('publish-package-stale');
  const consentedAudience = analysed.audience;
  if (installed !== null && consentedAudience !== 'private')
    throw new CatalogHostRefusedError('publish-source-unsupported');
  const facts = await deps.analysisFacts(
    pkg.analysisId,
    pkg.selectedOptionalResourceIds,
  );
  if (facts?.secretRefusal !== undefined)
    throw new CatalogHostRefusedError(
      'publish-secret-detected',
      new SkillSecretDetectedError(facts.secretRefusal, 'prepare'),
    );
  if (facts === null || !facts.ready || facts.contentHash !== checked)
    throw new CatalogHostRefusedError('publish-package-stale');
  let sourceFingerprint: string | undefined;
  if (installed !== null) {
    try {
      sourceFingerprint = await deps.fingerprintInstalledSkill(localId);
    } catch (error) {
      throw new CatalogHostRefusedError('publish-package-stale', error);
    }
  }

  let accountId: string;
  let detail: SharedSkillDetail;
  let writtenAudience: CloudCopyAudience = consentedAudience;
  const consentFor = (remoteId: string): CloudCopyConsent => ({
    accountId,
    remoteId,
    keepInStep: installed === null && pkg.keepInStep,
    consentedAt: deps.now(),
    selectedOptionalResourceIds: [...pkg.selectedOptionalResourceIds],
    files: facts.files,
    withheld: facts.withheld,
    audience: writtenAudience,
    ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
  });
  try {
    const credentials = await deps.credentials();
    accountId = credentials.accountId;
    if (
      options.expectedAccountId !== undefined &&
      accountId !== options.expectedAccountId
    )
      throw new CatalogHostRefusedError('publish-account-mismatch');
    const link =
      skill.remote !== undefined && skill.remote.accountId === accountId
        ? skill.remote
        : undefined;
    let copy: SharedSkillDetail | null = null;
    if (link !== undefined) {
      copy = await deps.linkedCopy(link.remoteId, credentials.context);
      if (copy !== null && linkedCopyAudience(copy) !== consentedAudience)
        throw new CatalogHostRefusedError('publish-package-stale');
    }
    if (installed !== null) {
      try {
        await deps.assertCreateAudienceSupported(credentials.context);
      } catch (error) {
        throw error instanceof CanopyCloudClientError &&
          error.code === 'unsupported-capability'
          ? new CatalogHostRefusedError('publish-source-unsupported', error)
          : error;
      }
    }
    const committed = await deps.commitPackage(
      pkg,
      credentials.context,
      undefined,
      { accountId, audience: consentedAudience },
    );
    const create = async (): Promise<SharedSkillDetail> => {
      let created: SharedSkillDetail;
      try {
        created = await deps.createSharedSkill(
          {
            sourceSkillId: localId,
            rawSkill,
            shareScope: 'private',
            ...committed,
            expectedSourceSha256: checked,
            expectedAudience: 'private',
          },
          credentials.context,
          shareSource,
        );
      } catch (error) {
        throw error instanceof CanopyCloudClientError &&
          error.status === 409 &&
          error.serverCode === 'audience_changed'
          ? new CatalogHostRefusedError('publish-audience-wider', error)
          : error;
      }
      if (
        cloudCopyAudience({
          shareScope: created.shareScope,
          public: created.publicShare !== null,
        }) !== 'private'
      )
        throw new CatalogHostRefusedError('publish-audience-wider');
      writtenAudience = 'private';
      return created;
    };
    try {
      detail =
        link === undefined
          ? await create()
          : await deps.updateSharedSkill(
              {
                sourceSkillId: localId,
                skillId: link.remoteId,
                rawSkill,
                expectedContentHash: updateFrom(
                  link,
                  copy,
                  checked,
                  committed.capabilityPackage.digest,
                ),
                ...committed,
                expectedSourceSha256: checked,
                expectedAudience: consentedAudience,
                expectedCurrentPackageDigest: copy?.package?.digest ?? null,
              },
              credentials.context,
              undefined,
              shareSource,
            );
    } catch (error) {
      if (
        link === undefined ||
        !(error instanceof CanopyCloudClientError && error.status === 404)
      )
        throw error;
      if ((await deps.credentials()).accountId !== accountId) throw error;
      detail = await create();
    }
  } catch (error) {
    throw cloudRefusal(error);
  }
  if (detail.canUpdate) {
    await deps.writeLink(
      localId,
      {
        accountId,
        remoteId: detail.id,
        contentHash: detail.contentHash,
        shareScope: detail.shareScope,
        sharedAt: detail.updatedAt,
      },
      linkSince,
    );
    await deps.writeConsent(localId, consentFor(detail.id));
  }
  return {
    publicationId: detail.id,
    remoteEntryId: skillEntryId({
      sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
      skillName: detail.id,
    }),
    revision: detail.contentHash,
  };
}

export type StaleCloudCopyReason =
  | 'needs_consent'
  | 'changed_elsewhere'
  | 'failed'
  | 'timed_out';

export interface KeepInStepOutcome {
  republished: string[];
  usedLastCopy: { name: string; reason: StaleCloudCopyReason }[];
}

export interface KeepInStepDeps extends Pick<
  PublishSkillDeps,
  | 'loadSkills'
  | 'readRawSkill'
  | 'credentials'
  | 'analysisFacts'
  | 'commitPackage'
  | 'updateSharedSkill'
  | 'writeLink'
  | 'writeConsent'
  | 'linkedCopy'
> {
  readConsent: (localId: string) => Promise<CloudCopyConsent | null>;
  analysisResources: (
    analysisId: string,
  ) => Promise<PipelinePackageManifestV1['resources'] | null>;
  analyzeSkill: (input: AnalyzeSkillCapabilityPackageInput) => Promise<string>;
}

const defaultKeepInStepDeps: KeepInStepDeps = {
  ...defaultDeps,
  readConsent: (localId) => Promise.resolve(consentStore().get(localId)),
  analysisResources: async (analysisId) =>
    (
      await import('../pipelines/pipeline-package-service')
    ).packageAnalysisResources(analysisId),
  analyzeSkill: async (input) =>
    (
      await (
        await import('../pipelines/pipeline-package-service')
      ).analyzeSkillCapabilityPackage(input)
    ).analysisId,
};

export const KEEP_IN_STEP_TIMEOUT_MS = 8_000;

class StaleCopyStop extends Error {
  constructor(readonly reason: StaleCloudCopyReason) {
    super(reason);
  }
}

const within = (
  files: readonly string[],
  allowed: readonly string[],
): boolean => files.every((file) => allowed.includes(file));

interface LinkWrite {
  localId: string;
  link: ShareRemoteMetadata;
  since: number;
  done: Promise<void>;
  failed: boolean;
}

const linkWrites = new Map<string, LinkWrite>();
let linkWritesLanded = 0;

function startLinkWrite(
  write: Pick<LinkWrite, 'localId' | 'link' | 'since'>,
  deps: Pick<KeepInStepDeps, 'writeLink'>,
): LinkWrite {
  const { remoteId } = write.link;
  const entry: LinkWrite = { ...write, failed: false, done: Promise.resolve() };
  entry.done = deps
    .writeLink(write.localId, write.link, write.since, { replaceOnly: true })
    .then(
      () => {
        linkWritesLanded += 1;
        if (linkWrites.get(remoteId) === entry) linkWrites.delete(remoteId);
      },
      (error: unknown) => {
        entry.failed = true;
        logMainProcessWarn(
          "[skills] A republished skill's share link wasn't saved; the next send writes it again",
          error,
        );
        reportMainAppError(error, { source: 'skill.keep_in_step.link' });
      },
    );
  linkWrites.set(remoteId, entry);
  return entry;
}

function selectedSkill(
  skills: readonly InstalledSkillInfo[],
  remoteId: string,
  accountId: string,
): InstalledSkillInfo | undefined {
  return skills.find(
    (candidate) =>
      candidate.sourceId === CUSTOM_SOURCE_ID &&
      candidate.remote?.remoteId === remoteId &&
      candidate.remote.accountId === accountId,
  );
}

async function settleLinkWrites(
  remoteIds: readonly string[],
  deps: Pick<KeepInStepDeps, 'writeLink'>,
): Promise<Map<string, ShareRemoteMetadata>> {
  const unsaved = new Map<string, ShareRemoteMetadata>();
  for (const remoteId of remoteIds) {
    let write = linkWrites.get(remoteId);
    if (write === undefined) continue;
    await write.done;
    if (!write.failed) continue;
    write = startLinkWrite(write, deps);
    await write.done;
    if (write.failed) unsaved.set(remoteId, write.link);
  }
  return unsaved;
}

async function republishOne(
  skill: InstalledSkillInfo,
  link: ShareRemoteMetadata,
  consent: CloudCopyConsent,
  rawSkill: string,
  context: CanopyCloudCredentialContext,
  deps: KeepInStepDeps,
  inTime: () => boolean,
  linkSince: number,
): Promise<void> {
  const localId = `${CUSTOM_SOURCE_ID}/${skill.name}`;
  const consentedAudience = consent.audience;
  if (consentedAudience === undefined) throw new StaleCopyStop('needs_consent');
  const analysisId = await deps.analyzeSkill({
    sourceId: CUSTOM_SOURCE_ID,
    skillName: skill.name,
    rawSkill,
    cloudCopy: true,
    cloudCopyBinding: {
      accountId: consent.accountId,
      audience: consentedAudience,
    },
  });
  const facts = await deps.analysisFacts(
    analysisId,
    consent.selectedOptionalResourceIds,
  );
  if (
    facts === null ||
    !facts.ready ||
    facts.contentHash !== sha256(rawSkill) ||
    !within(facts.withheld, consent.withheld) ||
    !within(facts.files, consent.files)
  )
    throw new StaleCopyStop('needs_consent');
  const copy = await deps.linkedCopy(link.remoteId, context);
  if (copy === null || linkedCopyAudience(copy) !== consentedAudience)
    throw new StaleCopyStop('needs_consent');
  const resources = await deps.analysisResources(analysisId);
  if (resources === null) throw new StaleCopyStop('needs_consent');
  const carried = carriedResourceIds(resources, copy.package);
  const selected = consent.selectedOptionalResourceIds.filter((id) =>
    carried.has(id),
  );
  const stillInTime = (): void => {
    if (!inTime()) throw new StaleCopyStop('timed_out');
  };
  stillInTime();
  let detail: SharedSkillDetail;
  try {
    const committed = await deps.commitPackage(
      {
        analysisId,
        selectedOptionalResourceIds: selected,
        keepInStep: true,
      },
      context,
      stillInTime,
      { accountId: consent.accountId, audience: consentedAudience },
    );
    stillInTime();
    detail = await deps.updateSharedSkill(
      {
        sourceSkillId: localId,
        skillId: link.remoteId,
        rawSkill,
        expectedContentHash: updateFrom(
          link,
          copy,
          sha256(rawSkill),
          committed.capabilityPackage.digest,
        ),
        ...committed,
        expectedSourceSha256: sha256(rawSkill),
        expectedAudience: consentedAudience,
        expectedCurrentPackageDigest: copy.package?.digest ?? null,
      },
      context,
      stillInTime,
    );
  } catch (thrown) {
    if (thrown instanceof StaleCopyStop || !inTime())
      throw new StaleCopyStop(
        thrown instanceof StaleCopyStop ? thrown.reason : 'timed_out',
      );
    const error = unwrapShareStage(thrown);
    throw new StaleCopyStop(
      (error instanceof ShareOperationError &&
        error.kind === 'dependency-review') ||
        (error instanceof CanopyCloudClientError &&
          error.status === 409 &&
          error.serverCode === 'audience_changed')
        ? 'needs_consent'
        : error instanceof CanopyCloudClientError && error.status === 409
          ? 'changed_elsewhere'
          : 'failed',
    );
  }
  startLinkWrite(
    {
      localId,
      link: {
        ...link,
        contentHash: detail.contentHash,
        sharedAt: detail.updatedAt,
      },
      since: linkSince,
    },
    deps,
  );
}

async function readForKeepInStep(
  name: string,
  remoteId: string,
  accountId: string,
  deps: KeepInStepDeps,
): Promise<{ consent: CloudCopyConsent; rawSkill: string } | null> {
  const consent = await deps.readConsent(`${CUSTOM_SOURCE_ID}/${name}`);
  if (
    consent === null ||
    !consent.keepInStep ||
    consent.remoteId !== remoteId ||
    consent.accountId !== accountId
  )
    return null;
  return {
    consent,
    rawSkill: await deps.readRawSkill(`${CUSTOM_SOURCE_ID}/${name}`),
  };
}

export async function keepCloudSkillsInStep(
  remoteIds: readonly string[],
  options: {
    timeoutMs?: number;
    deadlineAt?: number;
  } = {},
  deps: KeepInStepDeps = defaultKeepInStepDeps,
): Promise<KeepInStepOutcome> {
  const outcome: KeepInStepOutcome = { republished: [], usedLastCopy: [] };
  if (remoteIds.length === 0) return outcome;
  const timeoutMs = Math.min(
    options.timeoutMs ?? KEEP_IN_STEP_TIMEOUT_MS,
    options.deadlineAt === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, options.deadlineAt - Date.now()),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve('timed_out');
    }, timeoutMs);
  });
  const inTime = <T>(work: Promise<T>): Promise<{ value: T } | null> =>
    Promise.race([
      work.then((value) => ({ value })),
      deadline.then(() => null),
    ]);
  try {
    let credentials: Awaited<ReturnType<KeepInStepDeps['credentials']>>;
    try {
      const read = await inTime(deps.credentials());
      if (read === null) return outcome;
      credentials = read.value;
    } catch {
      return outcome;
    }
    const { accountId } = credentials;
    const nameLastCopies = (
      skills: readonly InstalledSkillInfo[],
    ): KeepInStepOutcome => {
      for (const remoteId of new Set(remoteIds)) {
        const skill = selectedSkill(skills, remoteId, accountId);
        if (skill !== undefined)
          outcome.usedLastCopy.push({ name: skill.name, reason: 'timed_out' });
      }
      return outcome;
    };
    const held = remoteIds.some((remoteId) => linkWrites.has(remoteId))
      ? await inTime(deps.loadSkills())
      : undefined;
    if (held === null) return outcome;
    const links = await inTime(settleLinkWrites(remoteIds, deps));
    if (links === null)
      return held === undefined ? outcome : nameLastCopies(held.value);
    const linkSince = skillLinkStamp();
    const landed = linkWritesLanded;
    let loaded = await inTime(deps.loadSkills());
    if (loaded === null) return outcome;
    const queued = remoteIds.filter(
      (remoteId) => linkWrites.has(remoteId) && !links.value.has(remoteId),
    );
    if (queued.length > 0 || linkWritesLanded !== landed) {
      const settled = await inTime(settleLinkWrites(queued, deps));
      const reread = settled === null ? null : await inTime(deps.loadSkills());
      if (settled === null || reread === null)
        return nameLastCopies(loaded.value);
      for (const [remoteId, link] of settled.value)
        links.value.set(remoteId, link);
      loaded = reread;
    }
    const linked = [...new Set(remoteIds)].flatMap((remoteId) => {
      const skill = selectedSkill(loaded.value, remoteId, accountId);
      const link = skill?.remote;
      if (skill === undefined || link === undefined) return [];
      return [{ remoteId, skill, link, unsaved: links.value.get(remoteId) }];
    });
    const pending: { name: string; work: Promise<void> }[] = [];
    for (const { remoteId, skill, link, unsaved } of linked) {
      if (expired) {
        outcome.usedLastCopy.push({ name: skill.name, reason: 'timed_out' });
        continue;
      }
      let prepared: { consent: CloudCopyConsent; rawSkill: string } | null;
      try {
        const read = await inTime(
          readForKeepInStep(skill.name, remoteId, accountId, deps),
        );
        if (read === null) {
          outcome.usedLastCopy.push({ name: skill.name, reason: 'timed_out' });
          continue;
        }
        prepared = read.value;
      } catch {
        outcome.usedLastCopy.push({ name: skill.name, reason: 'failed' });
        continue;
      }
      if (prepared === null) continue;
      if (unsaved !== undefined) {
        if (sha256(prepared.rawSkill) !== unsaved.contentHash)
          outcome.usedLastCopy.push({ name: skill.name, reason: 'failed' });
        continue;
      }
      if (sha256(prepared.rawSkill) === link.contentHash) continue;
      pending.push({
        name: skill.name,
        work: republishOne(
          skill,
          link,
          prepared.consent,
          prepared.rawSkill,
          credentials.context,
          deps,
          () => !expired,
          linkSince,
        ),
      });
    }
    const settled = await Promise.all(
      pending.map(({ name, work }) =>
        Promise.race([
          work.then(
            () => ({ name, result: 'republished' as const }),
            (error: unknown) => ({
              name,
              result:
                error instanceof StaleCopyStop
                  ? error.reason
                  : ('failed' as const),
            }),
          ),
          deadline.then((result) => ({ name, result })),
        ]),
      ),
    );
    for (const { name, result } of settled) {
      if (result === 'republished') outcome.republished.push(name);
      else outcome.usedLastCopy.push({ name, reason: result });
    }
  } finally {
    clearTimeout(timer);
  }
  return outcome;
}
