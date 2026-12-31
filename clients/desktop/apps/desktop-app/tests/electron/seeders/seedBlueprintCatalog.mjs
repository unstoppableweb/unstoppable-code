import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

const WORKSPACE_TEMPLATE_API_VERSION = 2;

const BLUEPRINT_DEFS = [
  {
    externalId: '11111111-1111-4111-8111-111111111111',
    contentHash: 'a'.repeat(64),
    name: 'Marketing',
    description: 'Campaigns, copy, and launch content.',
    instructions: '# Marketing\n\nWrite in a clear, concrete voice.\n',
    starterPrompts: [
      { id: 'ws-1', text: 'Draft a launch announcement' },
      { id: 'ws-2', text: 'Turn this brief into a content calendar' },
    ],
    customSkills: [
      {
        clientKey: 'marketing-brief-helper',
        name: 'campaign-brief-helper',
        rawSkill:
          '---\nname: campaign-brief-helper\ndescription: Structures campaign briefs.\n---\n\nTurn campaign context into a concise brief.\n',
      },
    ],
    plugins: [
      {
        type: 'claude_plugin',
        marketplace: { type: 'builtin', id: 'app' },
        plugin_name: 'builtin-git',
      },
    ],
  },
  {
    externalId: '22222222-2222-4222-8222-222222222222',
    contentHash: 'b'.repeat(64),
    name: 'Student',
    description: 'Coursework, reading, and exam prep.',
    instructions: '# Student\n\nShow the working. Cite sources.\n',
    starterPrompts: [{ id: 'ws-1', text: 'Explain this reading to me' }],
  },
  {
    externalId: '33333333-3333-4333-8333-333333333333',
    contentHash: 'c'.repeat(64),
    name: 'Research',
    description: 'Literature review and synthesis.',
    instructions: '# Research\n\nSummarize before you conclude.\n',
    starterPrompts: [{ id: 'ws-1', text: 'Summarize these papers' }],
    requirements: [
      {
        id: 'mcp:linear',
        kind: 'mcp',
        displayName: 'Linear',
        required: true,
        affectedSteps: [],
        setupHint: 'Connect Linear in Settings.',
      },
    ],
    plugins: [
      {
        type: 'skill',
        source: { type: 'builtin', id: 'app' },
        skill_name: 'blueprint-missing-skill',
      },
    ],
  },
];

function documentFor(def) {
  return {
    version: WORKSPACE_TEMPLATE_API_VERSION,
    name: def.name,
    description: def.description,
    instructions: def.instructions,
    plugins: def.plugins ?? [],
    customSkills: def.customSkills ?? [],
    starterPrompts: def.starterPrompts,
  };
}

export function seedBlueprintCatalog(options) {
  const { userDataDir } = options ?? {};
  if (!userDataDir) {
    throw new Error('seedBlueprintCatalog requires userDataDir');
  }
  const blueprints = BLUEPRINT_DEFS.map((def) => ({
    externalId: def.externalId,
    contentHash: def.contentHash,
    document: documentFor(def),
    ...(def.requirements ? { requirements: def.requirements } : {}),
  }));
  const cacheFilePath = path.join(userDataDir, 'blueprint-catalog-cache.json');
  writeJson(cacheFilePath, {
    cacheSchemaVersion: 1,
    apiVersion: WORKSPACE_TEMPLATE_API_VERSION,
    fetchedAt: new Date().toISOString(),
    blueprints,
  });
  return { cacheFilePath, blueprints };
}
