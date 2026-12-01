import 'dotenv/config';
import { createHash } from 'crypto';
import type { Prisma } from '../generated/client';
import { prisma } from '../src/lib/prisma';

const DEMO_ITEMS = [
  [
    'Incident Commander',
    'Coordinate incident response with a concise action log.',
  ],
  [
    'Release Checklist',
    'Prepare a reliable release checklist from the current changes.',
  ],
  [
    'Customer Reply Draft',
    'Turn product context into a clear customer response.',
  ],
  [
    'API Migration Guide',
    'Create a practical migration guide for an API change.',
  ],
  [
    'Accessibility Review',
    'Review user flows for common accessibility issues.',
  ],
  [
    'Sprint Planner',
    'Convert goals and constraints into an actionable sprint plan.',
  ],
  [
    'Bug Reproduction',
    'Produce deterministic reproduction steps from a bug report.',
  ],
  [
    'Data Quality Audit',
    'Spot suspicious gaps and inconsistencies in tabular data.',
  ],
  [
    'Interview Summarizer',
    'Extract decisions, risks, and follow-ups from interviews.',
  ],
  ['Architecture Explainer', 'Explain a system design for a new team member.'],
  [
    'Security Triage',
    'Prioritize security findings by impact and exploitability.',
  ],
  ['Launch Brief', 'Draft a compact launch brief for cross-functional teams.'],
] as const;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableUuid(value: string): string {
  const source = hash(value).slice(0, 32).split('');
  source[12] = '4';
  source[16] = '8';
  const valueWithUuidBits = source.join('');
  return [
    valueWithUuidBits.slice(0, 8),
    valueWithUuidBits.slice(8, 12),
    valueWithUuidBits.slice(12, 16),
    valueWithUuidBits.slice(16, 20),
    valueWithUuidBits.slice(20),
  ].join('-');
}

function requireSafeDatabase(): void {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required.');
  const { hostname, pathname } = new URL(databaseUrl);
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  const isDevelopmentDatabase = /(?:development|test)/i.test(pathname);
  if (
    (!isLocal || !isDevelopmentDatabase) &&
    process.env.ALLOW_PUBLIC_SHARE_DEMO_SEED !== '1'
  ) {
    throw new Error(
      'Refusing to seed a non-local database. Set ALLOW_PUBLIC_SHARE_DEMO_SEED=1 to confirm.',
    );
  }
}

async function seedSkill(
  ownerUserId: number,
  index: number,
  title: string,
  description: string,
): Promise<void> {
  const name = `${title} Skill`;
  const rawSkill = `---\nname: ${name.toLowerCase().replaceAll(' ', '-')}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`;
  const contentHash = hash(rawSkill);
  const skill = await prisma.customSkill.upsert({
    where: { externalId: stableUuid(`share-demo-skill-${String(index)}`) },
    create: {
      externalId: stableUuid(`share-demo-skill-${String(index)}`),
      name,
      description,
      rawSkill,
      contentHash,
      createdByUserId: ownerUserId,
      ownerUserId,
    },
    update: { name, description, rawSkill, contentHash },
  });
  await prisma.customSkillPublicShare.upsert({
    where: { skillId: skill.id },
    create: {
      externalId: stableUuid(`share-demo-skill-share-${String(index)}`),
      skillId: skill.id,
      pinnedRawSkill: rawSkill,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedDescription: description,
      pinnedDependencies: [],
      publishedByUserId: ownerUserId,
    },
    update: {
      pinnedRawSkill: rawSkill,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedDescription: description,
      pinnedDependencies: [],
      publishedByUserId: ownerUserId,
    },
  });
}

async function seedPlugin(
  ownerUserId: number,
  index: number,
  title: string,
  description: string,
): Promise<void> {
  const name = `${title} Plugin`;
  const pluginName = `community-${String(index + 1)}`;
  const refKey = `plugin:github:canopy-demo/community-plugins:${pluginName}`;
  const ref = {
    type: 'plugin',
    marketplace: { type: 'github', repo: 'canopy-demo/community-plugins' },
    plugin_name: pluginName,
  } satisfies Prisma.InputJsonObject;
  const plugin = await prisma.sharedPlugin.upsert({
    where: {
      createdByUserId_refKey: { createdByUserId: ownerUserId, refKey },
    },
    create: {
      externalId: stableUuid(`share-demo-plugin-${String(index)}`),
      createdByUserId: ownerUserId,
      ownerUserId,
      refKey,
      ref,
      name,
      description,
      marketplaceOrigin: 'github:canopy-demo/community-plugins',
    },
    update: { ref, name, description },
  });
  await prisma.sharedPluginPublicShare.upsert({
    where: { sharedPluginId: plugin.id },
    create: {
      externalId: stableUuid(`share-demo-plugin-share-${String(index)}`),
      sharedPluginId: plugin.id,
      pinnedRef: ref,
      pinnedRefKey: refKey,
      pinnedName: name,
      pinnedDescription: description,
      pinnedMarketplaceOrigin: 'github:canopy-demo/community-plugins',
      publishedByUserId: ownerUserId,
    },
    update: {
      pinnedRef: ref,
      pinnedRefKey: refKey,
      pinnedName: name,
      pinnedDescription: description,
      pinnedMarketplaceOrigin: 'github:canopy-demo/community-plugins',
      publishedByUserId: ownerUserId,
    },
  });
}

async function seedPipeline(
  ownerUserId: number,
  index: number,
  title: string,
  description: string,
): Promise<void> {
  const name = `${title} Pipeline`;
  const rawPipeline = `name: ${name}\ndescription: ${description}\non: dispatch\njobs:\n  run:\n    steps:\n      - run: echo demo\n`;
  const contentHash = hash(rawPipeline);
  const pipeline = await prisma.pipeline.upsert({
    where: { externalId: stableUuid(`share-demo-pipeline-${String(index)}`) },
    create: {
      externalId: stableUuid(`share-demo-pipeline-${String(index)}`),
      rawPipeline,
      name,
      description,
      triggerTypes: ['DISPATCH'],
      // Every writer of `rawPipeline` also sets the values derived from it.
      scopes: ['directory'],
      contentHash,
      createdByUserId: ownerUserId,
      ownerUserId,
    },
    update: {
      rawPipeline,
      name,
      description,
      triggerTypes: ['DISPATCH'],
      scopes: ['directory'],
      contentHash,
    },
  });
  await prisma.pipelinePublicShare.upsert({
    where: { pipelineId: pipeline.id },
    create: {
      externalId: stableUuid(`share-demo-pipeline-share-${String(index)}`),
      pipelineId: pipeline.id,
      pinnedRawPipeline: rawPipeline,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedDescription: description,
      publishedByUserId: ownerUserId,
    },
    update: {
      pinnedRawPipeline: rawPipeline,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedDescription: description,
      publishedByUserId: ownerUserId,
    },
  });
}

async function seedAgent(
  ownerUserId: number,
  index: number,
  title: string,
  description: string,
): Promise<void> {
  const name = `${title} Agent`;
  const modelId = `agent_model_share_demo_${String(index + 1)}`;
  const baseModel = index % 2 === 0 ? 'gpt-5' : 'claude-sonnet-5';
  const agent = {
    version: 1,
    id: modelId,
    name,
    baseModel,
    instructions: description,
    plugins: [],
  } satisfies Prisma.InputJsonObject;
  const contentHash = hash(JSON.stringify(agent));
  const row = await prisma.customAgent.upsert({
    where: { externalId: stableUuid(`share-demo-agent-${String(index)}`) },
    create: {
      externalId: stableUuid(`share-demo-agent-${String(index)}`),
      name,
      modelId,
      baseModel,
      rawAgent: agent,
      contentHash,
      createdByUserId: ownerUserId,
      ownerUserId,
    },
    update: { name, modelId, baseModel, rawAgent: agent, contentHash },
  });
  await prisma.customAgentPublicShare.upsert({
    where: { agentId: row.id },
    create: {
      externalId: stableUuid(`share-demo-agent-share-${String(index)}`),
      agentId: row.id,
      pinnedAgent: agent,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedBaseModel: baseModel,
      publishedByUserId: ownerUserId,
    },
    update: {
      pinnedAgent: agent,
      pinnedContentHash: contentHash,
      pinnedName: name,
      pinnedBaseModel: baseModel,
      publishedByUserId: ownerUserId,
    },
  });
}

async function main(): Promise<void> {
  requireSafeDatabase();
  const owner = await prisma.user.findFirst({ orderBy: { id: 'asc' } });
  if (!owner)
    throw new Error('Create a local user before seeding demo shares.');

  for (const [index, [title, description]] of DEMO_ITEMS.entries()) {
    await Promise.all([
      seedSkill(owner.id, index, title, description),
      seedPlugin(owner.id, index, title, description),
      seedPipeline(owner.id, index, title, description),
      seedAgent(owner.id, index, title, description),
    ]);
  }

  process.stdout.write(
    `Seeded ${String(DEMO_ITEMS.length)} public demo items in each category.\n`,
  );
}

void main()
  .catch((error: unknown) => {
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
