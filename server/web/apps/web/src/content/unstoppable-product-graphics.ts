import type { UnstoppableProductSlug } from './unstoppable-product-slugs';

export type ProductGraphicKind =
  | 'agents'
  | 'parallel'
  | 'automations'
  | 'tools'
  | 'connectors'
  | 'browser'
  | 'git'
  | 'review'
  | 'editor'
  | 'artwork'
  | 'memory'
  | 'shared-memory'
  | 'activity'
  | 'sheets'
  | 'data'
  | 'governance'
  | 'organization'
  | 'mobile'
  | 'terminal'
  | 'privacy'
  | 'setup'
  | 'document';

/** Art direction is explicit per feature, not inferred from marketing keywords. */
export const PRODUCT_GRAPHICS = {
  'bring-your-own-subscription': [
    'agents',
    'tools',
    'terminal',
    'parallel',
    'governance',
  ],
  'browser-automations': ['browser', 'automations', 'automations'],
  connectors: ['connectors', 'git', 'governance'],
  'parallel-agents': ['parallel', 'agents', 'review'],
  'remote-control': ['mobile', 'review', 'memory'],
  terminal: ['terminal', 'document', 'tools'],
  'controls-and-governance': ['organization', 'activity'],
  'agents-for-designers': [
    'browser',
    'memory',
    'editor',
    'artwork',
    'review',
    'git',
  ],
  'agents-for-marketers': ['memory', 'document', 'browser', 'automations'],
  'agents-for-product-managers': [
    'browser',
    'tools',
    'memory',
    'agents',
    'review',
    'automations',
  ],
  'agents-for-sales': [
    'data',
    'sheets',
    'automations',
    'governance',
    'memory',
    'review',
  ],
  'agents-for-small-business': [
    'memory',
    'browser',
    'data',
    'automations',
    'tools',
    'agents',
  ],
  'ai-automations': [
    'data',
    'automations',
    'browser',
    'document',
    'review',
    'git',
  ],
  'ai-forms': ['browser', 'data', 'governance', 'sheets', 'memory', 'document'],
  'ai-landers': [
    'browser',
    'editor',
    'tools',
    'parallel',
    'agents',
    'document',
  ],
  'ai-logos': ['artwork', 'document', 'browser', 'review', 'memory', 'tools'],
  'ai-outbound': [
    'data',
    'sheets',
    'document',
    'automations',
    'memory',
    'governance',
  ],
  'ai-seo-articles': [
    'document',
    'automations',
    'browser',
    'tools',
    'editor',
    'governance',
  ],
  'ai-social-media': [
    'tools',
    'automations',
    'artwork',
    'browser',
    'memory',
    'agents',
  ],
  'agents-for-agencies': [
    'parallel',
    'automations',
    'memory',
    'review',
    'governance',
  ],
  'ai-site-builder': [
    'browser',
    'document',
    'artwork',
    'parallel',
    'tools',
    'agents',
  ],
  'mobile-app': ['parallel', 'mobile', 'review', 'automations', 'tools'],
  teams: ['organization', 'activity', 'tools', 'review', 'document', 'browser'],
  'agent-agnostic-ide': ['agents', 'terminal', 'tools'],
  workflows: ['agents', 'review', 'automations'],
  'code-review': ['git', 'review', 'agents', 'memory'],
  'bug-investigation': ['browser', 'tools', 'agents', 'review'],
  'code-planning': ['memory', 'document', 'review', 'tools'],
  'talk-to-your-data': ['tools', 'data', 'review', 'automations'],
  spreadsheets: ['sheets', 'data', 'document', 'automations'],
  slides: ['memory', 'document', 'artwork', 'review'],
  'financial-reports': ['data', 'sheets', 'governance', 'automations'],
  'blog-writing': ['memory', 'document', 'review', 'tools'],
  'seo-analysis': ['browser', 'document', 'governance', 'memory'],
  dashboarding: ['tools', 'sheets', 'data', 'automations'],
  'socials-automation': ['memory', 'document', 'review', 'automations'],
  'outbound-automation': ['data', 'browser', 'document', 'automations'],
  'ai-crm': ['memory', 'document', 'governance', 'data'],
  'lead-scraping': ['governance', 'browser', 'data', 'memory'],
  'agents-for-developers': [
    'agents',
    'parallel',
    'automations',
    'review',
    'memory',
    'governance',
  ],
  'agents-for-customer-service': ['document', 'memory', 'automations'],
  privacy: ['privacy', 'memory', 'governance'],
  'code-factory': [],
  'ai-coding-setup': ['setup', 'automations'],
  'agent-ide-vs-terminal': [],
} as const satisfies Record<
  UnstoppableProductSlug,
  readonly ProductGraphicKind[]
>;
