import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DescriptionMarkdown } from '@canopy/ui-shared/components/DescriptionMarkdown';
import { hasMarkdownDescriptionText } from '@canopy/ui-shared/lib/markdown-plain-text';
import { DocumentProse, Markdown } from '@canopy/ui-shared/components/Markdown';
import { ArrowLeft } from 'lucide-react';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { resolvePublicProfile } from '@/lib/profile/public-profile-service';
import { getPublicArtifactDetail } from '@/lib/profile/profile-artifact-service';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

interface PageParams {
  params: Promise<{ username: string; artifactId: string }>;
}

/** One load per request, shared by the metadata and the page. */
const loadPublicArtifact = cache(
  async (username: string, artifactId: string) => {
    const profile = await resolvePublicProfile(username);
    const detail = profile
      ? await getPublicArtifactDetail(profile.userId, artifactId)
      : null;
    return { profile, detail };
  },
);

export async function generateMetadata({
  params,
}: PageParams): Promise<Metadata> {
  const { username, artifactId } = await params;
  const [{ detail }, brand, origin] = await Promise.all([
    loadPublicArtifact(username, artifactId),
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  if (!detail || detail.kind === 'run') {
    return buildBrandMetadata({ brand, origin, index: false, follow: false });
  }
  return buildBrandMetadata({ brand, origin, title: detail.title });
}

/**
 * Public detail page for a published PLAN (markdown) or PIPELINE (YAML). RUN and
 * SKILL rows never resolve here (`getPublicArtifactDetail` returns null for
 * them; skill cards link straight to their `/share/skills/...` share URL), so every
 * miss is a fail-closed `notFound()`.
 */
export default async function PublicArtifactDetailPage({
  params,
}: PageParams): Promise<JSX.Element> {
  const { username, artifactId } = await params;
  const { profile, detail } = await loadPublicArtifact(username, artifactId);
  if (!profile) {
    notFound();
  }
  if (!detail || detail.kind === 'run') {
    notFound();
  }

  return (
    <PublicPageShell>
      <article className="mx-auto w-full max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
        <Link
          href={PROFILE_PUBLIC_PATH(profile.username)}
          className="inline-flex items-center gap-1.5 text-s fg-secondary transition-colors hover:fg-primary"
        >
          <ArrowLeft size={15} aria-hidden="true" />
          Back to @{profile.username}
        </Link>
        <h1 className="pt-6 text-3xl font-semibold sm:text-4xl">
          {detail.title}
        </h1>
        {detail.kind === 'plan' ? (
          // Card background so the markdown reads as one document. A brand
          // without a marketing surface also needs it to keep the text off
          // the glyph backdrop (mirrors the pipeline branch's <pre> card
          // below).
          <div className="pt-8 empty:hidden">
            <Surface variant="base" corner="16">
              <div className="p-6 sm:p-8">
                <DocumentProse variant="artifact">
                  <Markdown>{detail.content}</Markdown>
                </DocumentProse>
              </div>
            </Surface>
          </div>
        ) : (
          <>
            {hasMarkdownDescriptionText(detail.description) && (
              <div className="pt-4 empty:hidden">
                <DescriptionMarkdown size="base" dataTestId="share-description">
                  {detail.description}
                </DescriptionMarkdown>
              </div>
            )}
            <div className="pt-8 empty:hidden">
              <Surface variant="base" corner="16">
                <pre className="overflow-x-auto p-4 text-s fg-primary">
                  <code>{detail.rawPipeline}</code>
                </pre>
              </Surface>
            </div>
          </>
        )}
      </article>
    </PublicPageShell>
  );
}
