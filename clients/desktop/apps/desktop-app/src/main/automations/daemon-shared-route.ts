import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { BRAND } from '@canopy/brand/current';
import {
  CORE_AUTOMATION_SHARED_READ_GRANT,
  CORE_AUTOMATION_SHARED_WRITE_GRANT,
  type AutomationCuratedListParams,
  type AutomationSharedListParams,
  type AutomationSharedCreateParams,
  type AutomationSharedPackageReadinessGetResult,
  type AutomationSharedSaveImpactResult,
  type AutomationSharedUpdateParams,
} from '@canopy/protocol/canopy-core';
import type {
  ListSharedAutomationsResponse,
  SharedAutomationPublicShareInfo,
  SharedAutomationSummary,
  SharedAutomationDetail,
} from '@canopy/protocol/automations';
import {
  CanopyCloudClientError,
  type CanopyCloudConditionalResult,
} from '../canopy-cloud/client';
import { assertResourceContextSnapshot } from '../lib/resource-context';
import {
  route,
  routePublicRead,
  type CapturedCredential,
  type CloudShareRouteFamily,
  type Input,
} from '../pipelines/daemon-shared-route';

/*
 * CAN-9910: shared automations and public links go to core-daemon on
 * every platform (cloud HTTP, nothing POSIX-only), under the daemon's
 * verified credential generation. Fail closed: no in-process fallback, and a
 * write that may have been sent is never replayed.
 */
export const DAEMON_AUTOMATION_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const AUTOMATIONS: CloudShareRouteFamily = {
  code: 'core.automation.shared',
  noun: 'Automation',
  clientInstanceId: 'electron-main:automation-shared',
  grants: [
    CORE_AUTOMATION_SHARED_READ_GRANT.read,
    CORE_AUTOMATION_SHARED_WRITE_GRANT.write,
  ],
  platforms: DAEMON_AUTOMATION_SHARED_PLATFORMS,
  // The direct client's signed-out refusal: never a removed workflow, which
  // AutomationsService reads as "turn off background schedules".
  refused: () =>
    new CanopyCloudClientError(
      'missing-api-key',
      `${BRAND.displayName} Cloud API key is required.`,
    ),
  assertSnapshot: assertResourceContextSnapshot,
};

type Page = { data: SharedAutomationSummary[]; nextCursor: string | null };

/**
 * A Cloud reply the daemon refused as invalid is null, never a network
 * error, so main's cached-page fallback stays closed for it.
 */
async function invalidAsNull(reply: Promise<unknown>): Promise<unknown> {
  try {
    return await reply;
  } catch (error) {
    const details =
      error instanceof CanopyClientError ? error.payload.details : undefined;
    if (
      details &&
      typeof details === 'object' &&
      'invalidCloudResult' in details &&
      details.invalidCloudResult === true
    )
      return null;
    throw error;
  }
}

export const sharedAutomationDaemon = {
  /** One lane page, conditional on the lane's last ETag. */
  listConditional: (
    params: Input<AutomationSharedListParams>,
    etag: string | null,
  ): Promise<CanopyCloudConditionalResult<Page>> =>
    route(
      undefined,
      { write: false },
      async (client, binding, signal) => {
        const reply = await client.query(
          'core.automation.shared.list',
          {
            ...params,
            ...(etag && /^[!-~]{1,512}$/.test(etag) && { ifNoneMatch: etag }),
            ...binding,
          },
          { signal },
        );
        if (reply.status === 'not-modified') return reply;
        // Kinds stay open text on the wire: main never validated them.
        const data = reply.automations as SharedAutomationSummary[];
        return {
          status: 'fresh',
          body: { data, nextCursor: reply.nextCursor },
          etag: reply.etag,
        };
      },
      AUTOMATIONS,
    ),
  list: async (
    params: Input<AutomationSharedListParams>,
  ): Promise<ListSharedAutomationsResponse> => {
    const reply = await sharedAutomationDaemon.listConditional(params, null);
    if (reply.status !== 'fresh')
      throw new CanopyCloudClientError(
        'network-error',
        'The automation service is unavailable.',
      );
    const { data, nextCursor } = reply.body;
    return { automations: data, ...(nextCursor ? { nextCursor } : {}) };
  },
  /**
   * CAN-9910 W623: the schedules a save of shared workflow `remoteId` would
   * affect, computed on core-daemon from its committed schedules, each
   * linked share and the selected workspace context
   * (`pipelines:shared-update-impact`). Fail closed: no in-process read.
   */
  saveImpact: (remoteId: string): Promise<AutomationSharedSaveImpactResult> =>
    route(
      undefined,
      { write: false },
      (client, binding, signal) =>
        client.query(
          'core.automation.shared.saveImpact',
          { remoteId, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    ),
  getDetail: (
    remoteId: string,
    snapshot?: string,
  ): Promise<SharedAutomationDetail> =>
    route(
      snapshot,
      { write: false },
      (client, binding, signal) =>
        client.query(
          'core.automation.shared.get',
          { remoteId, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    ),
  create: (
    params: Input<AutomationSharedCreateParams>,
    snapshot?: string,
  ): Promise<SharedAutomationDetail> =>
    route(
      snapshot,
      { write: true },
      (client, binding, signal) =>
        client.instruction(
          'core.automation.shared.create',
          { ...params, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    ),
  update: (
    params: Input<AutomationSharedUpdateParams>,
    snapshot?: string,
  ): Promise<SharedAutomationDetail> =>
    route(
      snapshot,
      { write: true },
      (client, binding, signal) =>
        client.instruction(
          'core.automation.shared.update',
          { ...params, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    ),
  delete: async (remoteId: string, snapshot?: string): Promise<void> => {
    await route(
      snapshot,
      { write: true },
      (client, binding, signal) =>
        client.instruction(
          'core.automation.shared.delete',
          { remoteId, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    );
  },
  publish: async (
    remoteId: string,
    expectedContentHash?: string,
  ): Promise<SharedAutomationPublicShareInfo> =>
    (
      await route(
        undefined,
        { write: true },
        (client, binding, signal) =>
          client.instruction(
            'core.automation.shared.publishToPublic',
            {
              remoteId,
              ...(expectedContentHash !== undefined && { expectedContentHash }),
              ...binding,
            },
            { signal },
          ),
        AUTOMATIONS,
      )
    ).publicShare,
  /**
   * One curated catalog page; main validates it and keeps the cache. The
   * read is admitted only under the credential main captured for it, so a
   * page asked for under one account is never requested under another.
   */
  curatedList: (
    params: Input<AutomationCuratedListParams>,
    credential: CapturedCredential,
  ): Promise<unknown> =>
    route(
      undefined,
      { write: false, credential },
      (client, binding, signal) =>
        invalidAsNull(
          client.query(
            'core.automation.curated.list',
            { ...params, ...binding },
            { signal },
          ),
        ),
      AUTOMATIONS,
    ),
  /** One curated entry; main verifies its content hash and size. */
  curatedGet: (key: string, credential: CapturedCredential): Promise<unknown> =>
    route(
      undefined,
      { write: false, credential },
      (client, binding, signal) =>
        invalidAsNull(
          client.query(
            'core.automation.curated.get',
            { key, ...binding },
            { signal },
          ),
        ),
      AUTOMATIONS,
    ),
  /** CAN-10571: the Bot template catalog page; main verifies each entry. */
  curatedBotTemplateList: (credential: CapturedCredential): Promise<unknown> =>
    route(
      undefined,
      { write: false, credential },
      (client, binding, signal) =>
        invalidAsNull(
          client.query(
            'core.automation.curated.botTemplates.list',
            { limit: 100, ...binding },
            { signal },
          ),
        ),
      AUTOMATIONS,
    ),
  revoke: async (remoteId: string): Promise<void> => {
    await route(
      undefined,
      { write: true },
      (client, binding, signal) =>
        client.instruction(
          'core.automation.shared.revokePublic',
          { remoteId, ...binding },
          { signal },
        ),
      AUTOMATIONS,
    );
  },
  /**
   * Downloads and validates a shared, curated, or public automation capability
   * package manifest on core-daemon and evaluates its PATH requirements.
   */
  packageReadiness: (
    params: {
      source: 'shared' | 'curated' | 'public';
      remoteId: string;
      expectedPackageDigest: string;
    },
    options?: { snapshot?: string; credential?: CapturedCredential },
  ): Promise<AutomationSharedPackageReadinessGetResult> => {
    if (params.source === 'public') {
      return routePublicRead(
        (client, signal) =>
          client.query(
            'core.automation.shared.packageReadiness.get',
            {
              source: 'public',
              remoteId: params.remoteId,
              expectedPackageDigest: params.expectedPackageDigest,
            },
            { signal },
          ),
        AUTOMATIONS,
        CORE_AUTOMATION_SHARED_READ_GRANT.read,
      );
    }
    const authenticatedSource = params.source;
    return route(
      options?.snapshot,
      {
        write: false,
        ...(options?.credential ? { credential: options.credential } : {}),
      },
      (client, binding, signal) =>
        client.query(
          'core.automation.shared.packageReadiness.get',
          {
            source: authenticatedSource,
            remoteId: params.remoteId,
            expectedPackageDigest: params.expectedPackageDigest,
            ...binding,
          },
          { signal },
        ),
      AUTOMATIONS,
    );
  },
};
