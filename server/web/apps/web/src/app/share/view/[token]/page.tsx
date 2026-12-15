import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  // No `url`: the canonical and OpenGraph URLs fall back to the origin, so the
  // token never appears in either.
  return {
    ...buildBrandMetadata({ brand, origin, index: false, follow: false }),
    // Belt-and-braces with the `Referrer-Policy` response header
    // (`src/lib/capability-url-headers.ts`): the URL was a capability.
    referrer: 'no-referrer',
  };
}

/**
 * Whole-workspace share links are retired (CAN-10121). Every token answers
 * the same unavailable state without reading the token, the session, or the
 * database.
 */
export default function SharedContainerLinkPage(): JSX.Element {
  return (
    <PublicPageShell>
      <div
        data-testid="shared-container-link-page"
        className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 lg:px-8"
      >
        <section
          data-testid="shared-container-link-unavailable"
          aria-labelledby="shared-container-link-unavailable-title"
          className="mx-auto pt-8 w-full max-w-xl flex flex-col gap-6"
        >
          <Stack gap="inline">
            <Heading
              level={1}
              variant="page"
              id="shared-container-link-unavailable-title"
            >
              This link no longer works
            </Heading>
            <p className="text-s fg-secondary">
              This kind of share is no longer available.
            </p>
          </Stack>
        </section>
      </div>
    </PublicPageShell>
  );
}
