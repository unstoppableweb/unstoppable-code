import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { SharedArtifactInitialState } from '@canopy/app-state/shared-artifacts';
import {
  SharedArtifactGetParamsSchema,
  type LiveArtifact,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_ARTIFACT_HANDOFF_REFERRER_POLICY,
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  normalizeSharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';
import { safeErrorMeta } from '@canopy/backend-logging';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { SharedArtifactPageClient } from '@/components/share/artifacts/shared-artifact-page-client';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isSharedArtifactRenameEnabledForUserId } from '@/lib/feature-flags/shared-artifact-rename';
import { loggerFor } from '@/lib/logger';
import { getRequestOrigin } from '@/lib/request-origin';
import { loadCurrentAccountUser } from '@/lib/account/auth-gate-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { sharedArtifactPublicReadIpLimiter } from '@/lib/shared-artifacts/rate-limit';
import {
  readAnySharedArtifactForPage,
  resolveSharedArtifactReadViewer,
} from '@/lib/shared-artifacts/reads';
import { buildSharedArtifactPageMetadata } from '@/lib/shared-artifacts/link-preview';
import {
  readSharedArtifactPageAccess,
  type SharedArtifactPageAccess,
} from '@/lib/shared-artifacts/share-page-viewer';

interface PageParams {
  params: Promise<{ id: string; page?: string[] }>;
}

function isArtifactId(id: string): boolean {
  return SharedArtifactGetParamsSchema.safeParse({ artifactId: id }).success;
}

function initialSitePage(
  segments: readonly string[] | undefined,
): string | null | undefined {
  if (segments === undefined || segments.length === 0) return null;
  const decoded: string[] = [];
  for (const segment of segments) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (value.includes('/')) return undefined;
    decoded.push(value);
  }
  const path = normalizeSharedArtifactSitePagePath(decoded.join('/'));
  if (path === null) return undefined;
  return path === SHARED_ARTIFACT_SITE_ENTRY_PATH ? null : path;
}

interface InitialRead {
  readonly initial: SharedArtifactInitialState;
  readonly live: LiveArtifact | null;
}

const loadSharedArtifactPage = cache(
  async (
    id: string,
  ): Promise<
    | {
        readonly artifactId: string;
        readonly access: SharedArtifactPageAccess;
        readonly canRename: boolean;
        readonly initial: SharedArtifactInitialState | undefined;
        readonly live: LiveArtifact | null;
      }
    | undefined
  > => {
    if (!isArtifactId(id)) return undefined;
    const requestHeaders = await headers();
    const access = await readSharedArtifactPageAccess(requestHeaders);
    if (access === null) return undefined;
    const artifactId = id.toLowerCase();
    const { accountUserId } = access;
    const [read, canRename] = await Promise.all([
      readInitialState(requestHeaders, artifactId, accountUserId),
      accountUserId === undefined
        ? false
        : isSharedArtifactRenameEnabledForUserId(accountUserId),
    ]);
    return {
      artifactId,
      access,
      canRename,
      initial: read?.initial,
      live: read?.live ?? null,
    };
  },
);

export async function generateMetadata({
  params,
}: PageParams): Promise<Metadata> {
  const { id, page } = await params;
  const [brand, origin, loaded] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
    initialSitePage(page) === undefined
      ? undefined
      : loadSharedArtifactPage(id),
  ]);
  const live = loaded?.live ?? null;
  return {
    ...buildSharedArtifactPageMetadata({
      brand,
      origin,
      artifact:
        live ??
        (loaded?.initial?.status === 'ready'
          ? loaded.initial.result.artifact
          : null),
    }),
    referrer:
      live === null ? 'no-referrer' : LIVE_ARTIFACT_HANDOFF_REFERRER_POLICY,
  };
}

async function readInitialState(
  requestHeaders: Headers,
  artifactId: string,
  accountUserId: number | undefined,
): Promise<InitialRead | undefined> {
  try {
    const user =
      accountUserId === undefined
        ? null
        : await loadCurrentAccountUser(accountUserId);
    const viewer = await resolveSharedArtifactReadViewer(user);
    if (
      viewer === null &&
      !sharedArtifactPublicReadIpLimiter.consume(
        `ip:${resolveTrustedClientIp({ headers: requestHeaders }) ?? 'unknown'}`,
      ).ok
    )
      return undefined;
    const artifact = await readAnySharedArtifactForPage(viewer, artifactId);
    if (artifact === null)
      return {
        initial: { status: 'failed', failure: { kind: 'not_found' } },
        live: null,
      };
    if (artifact.kind === 'live')
      return {
        initial: { status: 'failed', failure: { kind: 'not_found' } },
        live: artifact,
      };
    return { initial: { status: 'ready', result: { artifact } }, live: null };
  } catch (error) {
    loggerFor('shared-artifact-page').warn(
      'Shared artifact page read failed',
      safeErrorMeta(error),
    );
    return undefined;
  }
}

export default async function SharedArtifactPage({
  params,
}: PageParams): Promise<JSX.Element> {
  const { id, page } = await params;
  if (!isArtifactId(id)) notFound();
  const initialPage = initialSitePage(page);
  if (initialPage === undefined) notFound();
  const loaded = await loadSharedArtifactPage(id);
  if (loaded === undefined) notFound();
  const { artifactId, access, canRename, initial, live } = loaded;
  return (
    <Surface variant="page">
      <div className="flex h-dvh flex-col">
        <SharedArtifactPageClient
          artifactId={artifactId}
          initialPage={initialPage}
          viewer={access.viewer}
          canRename={canRename}
          {...(initial === undefined ? {} : { initial })}
          {...(live === null ? {} : { initialLive: live })}
        />
      </div>
    </Surface>
  );
}
