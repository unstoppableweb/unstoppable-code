import type { MarkdownArticleBase } from '@/lib/markdown-content/content-schema';

export type MarkdownFaqJsonLd = {
  '@context': 'https://schema.org';
  '@type': 'FAQPage';
  mainEntity: {
    '@type': 'Question';
    name: string;
    acceptedAnswer: { '@type': 'Answer'; text: string };
  }[];
};

export function buildMarkdownFaqJsonLd(
  article: Pick<MarkdownArticleBase, 'faq'>,
): MarkdownFaqJsonLd | undefined {
  if (article.faq === undefined || article.faq.length === 0) return undefined;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: article.faq.map((entry) => ({
      '@type': 'Question',
      name: entry.question,
      acceptedAnswer: { '@type': 'Answer', text: entry.answer },
    })),
  };
}

/** Escapes HTML-significant `<` before embedding JSON in a script element. */
export function serializeMarkdownJsonLd(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}
