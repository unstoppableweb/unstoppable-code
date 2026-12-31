import {
  MARKETPLACE_PUBLIC_PATH,
  MARKETPLACE_PUBLIC_SHARE_PREFIXES,
  LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
  LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
} from '../../../../../packages/protocol/src/marketplace/index';

const LEGACY_SKILL_SHARE_PATH_PREFIX = '/s/skills';
const LEGACY_BLUEPRINT_SHARE_PATH_PREFIX = '/share/blueprints';
const LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX = '/share/workspaces';

export function marketplaceRedirects() {
  const legacy = {
    skill: LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
    plugin: LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
    pipeline: LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
    collection: LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
    agent: LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
    automation: LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
    blueprint: LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
  };
  const detailRules = (Object.keys(legacy) as Array<keyof typeof legacy>).map(
    (kind) => ({
      source: `${legacy[kind]}/:id`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES[kind]}/:id`,
      statusCode: 308 as const,
    }),
  );
  const kindTabs = {
    skill: 'skills',
    plugin: 'plugins',
    pipeline: 'workflows',
    collection: 'collections',
    agent: 'agents',
    automation: 'workflows',
    blueprint: 'project-templates',
    'project-template': 'project-templates',
  };
  const rootRules = Object.entries(kindTabs).map(([kind, tab]) => ({
    source: '/share',
    has: [{ type: 'query' as const, key: 'kind', value: kind }],
    destination: `/portal/plugins/${tab}`,
    statusCode: 308 as const,
  }));
  return [
    ...detailRules,
    {
      source: `${LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX}/curated/:key`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.automation}/curated/:key`,
      statusCode: 308 as const,
    },
    {
      source: `${LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX}/:id`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.automation}/:id`,
      statusCode: 308 as const,
    },
    {
      source: `${LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX}/:id`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.bot}/:id`,
      statusCode: 308 as const,
    },
    {
      source: `${LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX}/:id/install`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.blueprint}/:id/install`,
      statusCode: 308 as const,
    },
    {
      source: `${LEGACY_SKILL_SHARE_PATH_PREFIX}/:id`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.skill}/:id`,
      statusCode: 308 as const,
    },
    {
      source: `${LEGACY_BLUEPRINT_SHARE_PATH_PREFIX}/:path*`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.blueprint}/:path*`,
      statusCode: 301 as const,
    },
    {
      source: `${LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX}/:id`,
      destination: `${MARKETPLACE_PUBLIC_SHARE_PREFIXES.blueprint}/:id`,
      statusCode: 301 as const,
    },
    ...rootRules,
    {
      source: '/share',
      destination: MARKETPLACE_PUBLIC_PATH,
      statusCode: 308 as const,
    },
  ];
}
