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
  path: string;
}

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
