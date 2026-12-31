import type { JSX } from 'react';
import { serializeJsonLd } from '@/lib/blog/blog-jsonld';

export interface JsonLdProps {
  testId: string;
  value: unknown;
}

export function JsonLd({ testId, value }: JsonLdProps): JSX.Element {
  return (
    <script
      data-testid={testId}
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(value) }}
      type="application/ld+json"
    />
  );
}
