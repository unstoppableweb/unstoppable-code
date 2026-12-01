import type { Metadata } from 'next';
import {
  buildBrandMetadata,
  type BuildBrandMetadataOptions,
} from '@/lib/metadata';
import { blogCanonicalUrl } from '@/lib/blog/blog-presentation';

export interface BuildBlogMetadataOptions extends Omit<
  BuildBrandMetadataOptions,
  'url' | 'canonicalPath'
> {
  /** Site-relative canonical path, including the historical category segment. */
  path: string;
}

/**
 * Blog metadata with a canonical pinned to the configured blog origin.
 *
 * `buildBrandMetadata` derives `og:url` from the request origin by default, but
 * blog canonicals must always point at the deployment's canonical blog origin
 * (see `blog-origin.ts`) no matter which alias host serves them, so both the
 * canonical and `og:url` are set from `blogCanonicalUrl` here rather than from
 * `origin`.
 */
export function buildBlogMetadata({
  path,
  ...options
}: BuildBlogMetadataOptions): Metadata {
  const canonical = blogCanonicalUrl(path);
  return {
    ...buildBrandMetadata({ ...options, url: canonical }),
    alternates: {
      canonical,
      types: {
        'application/rss+xml': blogCanonicalUrl('/blog/rss.xml'),
      },
    },
  };
}
