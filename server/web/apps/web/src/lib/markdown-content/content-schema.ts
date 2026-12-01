/** Shared generated-content contracts used by every markdown silo. */
export interface MarkdownFaqEntry {
  readonly question: string;
  readonly answer: string;
}

export interface MarkdownArticleBase {
  readonly slug: string;
  readonly title: string;
  readonly seoTitle?: string;
  readonly description: string;
  readonly date: string;
  readonly updated?: string;
  readonly author: string;
  readonly keywords?: readonly string[];
  readonly draft?: boolean;
  readonly body: string;
  readonly faq?: readonly MarkdownFaqEntry[];
}
