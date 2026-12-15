import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { SharedArtifactInitialState } from '@canopy/app-state/shared-artifacts';
import { SharedArtifactGetParamsSchema } from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  normalizeSharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';
import { safeErrorMeta } from '@canopy/backend-logging';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { SharedArtifactPageClient } from '@/components/share/artifacts/shared-artifact-page-client';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { getRequestOrigin } from '@/lib/request-origin';
import { loadCurrentAccountUser } from '@/lib/account/auth-gate-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { sharedArtifactPublicReadIpLimiter } from '@/lib/shared-artifacts/rate-limit';
import {
  readSharedArtifactForPage,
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

/**
 * The id check the client's operations apply (`z.uuid()`, RFC version and
 * variant), so an id the page admits is never one every client call refuses
 * as `invalid_argument`.
 */
function isArtifactId(id: string): boolean {
  return SharedArtifactGetParamsSchema.safeParse({ artifactId: id }).success;
}

/**
 * The site page a deep link names (CAN-8079): null for the base link and for
 * `index.html` (the entry page, whose address is the base link), the
 * normalized path otherwise, and undefined for a path that can't be a page.
 * Next hands catch-all params still percent-encoded, so each segment is
 * decoded once here, as the client's `popstate` reading does; a malformed
 * escape, or a segment that decodes to a `/` (from `%2F`), can't be a page.
 * Whether the page exists is the viewer's question, after the authorized
 * content read, so a signed-out visitor learns nothing about a private
 * site's pages here.
 */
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

/**
 * The request's server read, shared by the metadata and the page so a
 * signed-out visit spends one read of its IP budget, not two. Undefined
 * when the page answers 404 (a malformed id or an unreadable session) or
 * leaves the read to the client.
 */
const loadSharedArtifactPage = cache(
  async (
    id: string,
  ): Promise<
    | {
        readonly artifactId: string;
        readonly access: SharedArtifactPageAccess;
        readonly initial: SharedArtifactInitialState | undefined;
      }
    | undefined
  > => {
    if (!isArtifactId(id)) return undefined;
    const requestHeaders = await headers();
    const access = await readSharedArtifactPageAccess(requestHeaders);
    if (access === null) return undefined;
    const artifactId = id.toLowerCase();
    const initial = await readInitialState(
      requestHeaders,
      artifactId,
      access.accountUserId,
    );
    return { artifactId, access, initial };
  },
);

export async function generateMetadata({
  params,
}: PageParams): Promise<Metadata> {
  const { id, page } = await params;
  // A path that can't be a page answers 404: spend no read (or signed-out
  // IP budget) on its metadata.
  const [brand, origin, loaded] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
    initialSitePage(page) === undefined
      ? undefined
      : loadSharedArtifactPage(id),
  ]);
  // The tab names the artifact for whoever can read it; the unfurl tags
  // name it only when its public link is in effect (`link-preview.ts`).
  return {
    ...buildSharedArtifactPageMetadata({
      brand,
      origin,
      artifact:
        loaded?.initial?.status === 'ready'
          ? loaded.initial.result.artifact
          : null,
    }),
    // Belt-and-braces with the `Referrer-Policy` response header
    // (`src/lib/capability-url-headers.ts`).
    referrer: 'no-referrer',
  };
}

/**
 * The first read, on the server (CAN-8018), with the operations route's
 * predicates for the same viewer (P5, P13): `ready` with only what this
 * viewer may see, or `failed` with `not_found` and no artifact fields. A
 * read that throws leaves the client to read it, so a transient failure is
 * retried rather than shown as missing. A signed-out read spends the same
 * per-IP budget as the route's signed-out `get`; over it, the page leaves
 * the read to the client, which the route then limits.
 */
async function readInitialState(
  requestHeaders: Headers,
  artifactId: string,
  accountUserId: number | undefined,
): Promise<SharedArtifactInitialState | undefined> {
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
    const artifact = await readSharedArtifactForPage(viewer, artifactId);
    return artifact === null
      ? { status: 'failed', failure: { kind: 'not_found' } }
      : { status: 'ready', result: { artifact } };
  } catch (error) {
    loggerFor('shared-artifact-page').warn(
      'Shared artifact page read failed',
      safeErrorMeta(error),
    );
    return undefined;
  }
}

/**
 * `/share/artifacts/<id>` (CAN-8017) and a site artifact's page addresses,
 * `/share/artifacts/<id>/<page path>` (CAN-8079): one optional catch-all, so
 * moving between pages never remounts the viewer or reads the bundle again.
 * One shared artifact, reachable signed out. Dynamic per request (it reads
 * the optional session), so a cached copy never shows one viewer's artifact
 * to another. Only a malformed id or
 * an unreadable session answers 404: a missing artifact and one the viewer can't
 * see render the same client state. The server reads the artifact for this
 * viewer and hands it to the client, which then skips its first read.
 *
 * No site header or footer (CAN-8229): the viewer brings its own slim bar
 * and fills the window under it.
 */
export default async function SharedArtifactPage({
  params,
}: PageParams): Promise<JSX.Element> {
  const { id, page } = await params;
  if (!isArtifactId(id)) notFound();
  const initialPage = initialSitePage(page);
  if (initialPage === undefined) notFound();
  const loaded = await loadSharedArtifactPage(id);
  if (loaded === undefined) notFound();
  const { artifactId, access, initial } = loaded;
  return (
    <Surface variant="page">
      <div className="flex h-dvh flex-col">
        <SharedArtifactPageClient
          artifactId={artifactId}
          initialPage={initialPage}
          viewer={access.viewer}
          {...(initial === undefined ? {} : { initial })}
        />
      </div>
    </Surface>
  );
}
