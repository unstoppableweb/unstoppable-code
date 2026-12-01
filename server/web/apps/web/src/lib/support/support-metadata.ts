import type { Metadata } from 'next';
import {
  buildBrandMetadata,
  type BuildBrandMetadataOptions,
} from '@/lib/metadata';
import { supportCanonicalOrigin } from '@/lib/support/support-origin';
import { supportCanonicalUrl } from '@/lib/support/support-registry';

export interface BuildSupportMetadataOptions extends Omit<
  BuildBrandMetadataOptions,
  'url'
> {
  path: string;
}

export function buildSupportMetadata({
  path,
  ...options
}: BuildSupportMetadataOptions): Metadata {
  const canonical = supportCanonicalUrl(
    path,
    supportCanonicalOrigin(options.brand, options.origin),
  );
  return {
    ...buildBrandMetadata({ ...options, url: canonical }),
    alternates: { canonical },
  };
}
