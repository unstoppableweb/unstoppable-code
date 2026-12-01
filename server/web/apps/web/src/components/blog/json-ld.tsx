import type { JSX } from 'react';
import { serializeJsonLd } from '@/lib/blog/blog-jsonld';

export interface JsonLdProps {
  /** Stable hook so route tests can assert the emitted graph. */
  testId: string;
  value: unknown;
}

/**
 * Structured-data script tag.
 *
 * The payload goes through `serializeJsonLd`, which escapes `<` so a title or
 * description containing `</script>` cannot close the element early.
 */
export function JsonLd({ testId, value }: JsonLdProps): JSX.Element {
  return (
    <script
      data-testid={testId}
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(value) }}
      type="application/ld+json"
    />
  );
}
