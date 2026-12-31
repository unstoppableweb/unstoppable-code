export const BLOG_TAGS = [
  'education',
  'announcements',
  'ai-agents',
  'developer-tools',
  'tool-comparisons',
  'pricing',
  'enterprise',
  'dns',
  'domains',
  'domain-investing',
  'seo',
  'small-business',
  'icann',
] as const;

export type BlogTag = (typeof BLOG_TAGS)[number];

export const BLOG_TAG_LABELS: Readonly<Record<string, string>> = {
  'ai-agents': 'AI Agents',
  dns: 'DNS',
  seo: 'SEO',
  icann: 'ICANN',
} satisfies Partial<Record<BlogTag, string>>;
