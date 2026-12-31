jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { createHash } from 'node:crypto';
import {
  formatCapabilityBundleDigest,
  serializeCanonicalCapabilityBundle,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  WorkerPipelineCapabilityDeliverySchema,
  type WorkerPipelineCapabilitiesImportParams,
} from '@canopy/protocol/canopy-core';
import { cloudRunCapabilityPlan } from '@canopy/protocol/pipeline-relay';
import type { Pipeline } from '@canopy/pipeline-interop';
import {
  applyCloudModelChoices,
  findCloudModelItems,
} from '@canopy/pipeline-interop/cloud-model-preflight';
import {
  CloudRunCapabilitiesMissingError,
  cloudRunCapabilityLaunch,
  deliverCloudRunCapabilities,
  matchCloudPluginDefault,
  resolveCloudRunCapabilities,
  type CloudRunCapabilityCatalog,
  type CloudRunCapabilityDeps,
  type CloudRunCapabilityStore,
} from '../cloud-run-capabilities';
import { CapabilityBundleTooLargeError } from '@/lib/capabilities/cloud-chat-capabilities';
import { mcpProxyUrlForRoute } from '@/lib/mcp-connections/proxy-url';

const ORIGIN = 'https://cloud.example.test';

const CATALOG: CloudRunCapabilityCatalog = {
  builtinSkills: new Set(['canopy-config', 'canopy-pipeline-writing']),
  skills: [
    { sourceId: 'cloud-curated', skillName: 'writing' },
    { sourceId: 'cloud-custom', skillName: 'team-notes' },
  ],
  plugins: [
    {
      marketplaceId: 'cloud-curated',
      pluginName: 'linear',
      skills: [],
    },
    {
      marketplaceId: 'marketplace:9a1f',
      pluginName: 'frontend-design',
      marketplaceRepo: 'anthropics/claude-plugins-official',
      skills: ['frontend-design'],
    },
    {
      marketplaceId: 'marketplace:7c2e',
      pluginName: 'prisma',
      marketplaceRepo: 'prisma/skills',
      skills: ['prisma-cli', 'prisma-migrate'],
    },
  ],
};

function digestOf(bundle: CapabilityBundleV1): string {
  return formatCapabilityBundleDigest(
    createHash('sha256')
      .update(serializeCanonicalCapabilityBundle(bundle), 'utf8')
      .digest('base64url'),
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const MANIFEST = Buffer.from(JSON.stringify({ name: 'frontend-design' }));

function pluginTree(root: string, manifest: string) {
  return {
    root,
    entries: [
      { path: manifest, sha256: sha256(MANIFEST), size: MANIFEST.byteLength },
    ],
  };
}

type Selections = Parameters<CloudRunCapabilityDeps['produce']>[0];
function producer(
  options: {
    unavailable?: CapabilityBundleV1['provenance']['unavailable'];
  } = {},
): {
  readonly calls: Selections[];
  readonly produce: CloudRunCapabilityDeps['produce'];
} {
  const calls: Selections[] = [];
  const make = bundleProducer((selections) => ({
    skills: selections.skillRefs.map((ref) => ({
      name: ref.skillName,
      description: ref.skillName,
      content: `# ${ref.skillName}`,
    })),
    mcpServers: selections.pluginRefs.some((ref) => ref.pluginName === 'linear')
      ? [{ name: 'linear', url: `${ORIGIN}/api/v1/mcp-proxy/r1` }]
      : [],
    fileTrees: selections.pluginRefs
      .filter((ref) => ref.pluginName === 'frontend-design')
      .map(() =>
        pluginTree(
          'plugins/claude/frontend-design',
          '.claude-plugin/plugin.json',
        ),
      ),
    provenance: {
      skillRefs: selections.skillRefs,
      pluginRefs: selections.pluginRefs,
      ...(options.unavailable && { unavailable: options.unavailable }),
    },
    warnings: options.unavailable ? ['left out'] : [],
  }));
  return {
    calls,
    produce: async (selections) => {
      calls.push(selections);
      return make(selections);
    },
  };
}

function deps(
  produce: CloudRunCapabilityDeps['produce'],
  proxyOrigin: string | null = ORIGIN,
): CloudRunCapabilityDeps {
  return { catalog: async () => CATALOG, produce, proxyOrigin };
}

const EXAMPLE: Pick<Pipeline, 'plugin_collections' | 'model_aliases'> = {
  plugin_collections: [
    {
      id: 'skill_inventory_tools',
      name: 'Skill Inventory Tools',
      defaults: [
        {
          type: 'skill',
          source: { type: 'builtin', id: 'app' },
          skill_name: 'canopy-config',
          required: true,
        },
        {
          type: 'claude_plugin',
          marketplace: {
            type: 'github',
            repo: 'anthropics/claude-plugins-official',
          },
          plugin_name: 'frontend-design',
          required: true,
        },
        {
          type: 'skill',
          source: { type: 'github', repo: 'prisma/skills' },
          skill_name: 'prisma-cli',
          required: false,
        },
        {
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: 'openai-curated' },
          plugin_name: 'codex-security',
          required: false,
        },
      ],
    },
  ],
};

type CollectionDefault = NonNullable<
  Pipeline['plugin_collections']
>[number]['defaults'][number];

const resolve = (
  defaults: CollectionDefault[],
  produce: CloudRunCapabilityDeps['produce'] = producer().produce,
  proxyOrigin: string | null = ORIGIN,
) =>
  resolveCloudRunCapabilities(
    { plugin_collections: [{ id: 'c', name: 'C', defaults }] },
    deps(produce, proxyOrigin),
  );

const builtinPlugin = (
  required?: boolean,
  name = 'linear',
): CollectionDefault => ({
  type: 'claude_plugin',
  marketplace: { type: 'builtin', id: 'app' },
  plugin_name: name,
  ...(required !== undefined && { required }),
});
const frontendDesign = (required?: boolean): CollectionDefault => ({
  type: 'claude_plugin',
  marketplace: { type: 'github', repo: 'anthropics/claude-plugins-official' },
  plugin_name: 'frontend-design',
  ...(required !== undefined && { required }),
});
const skillOf = (
  source: 'builtin' | string,
  skillName: string,
  required?: boolean,
): CollectionDefault => ({
  type: 'skill',
  source:
    source === 'builtin'
      ? { type: 'builtin', id: 'app' }
      : { type: 'github', repo: source },
  skill_name: skillName,
  ...(required !== undefined && { required }),
});
const prismaSkill = (required?: boolean, skillName = 'prisma-cli') =>
  skillOf('prisma/skills', skillName, required);
const degraded = (
  marketplaceId: string,
  pluginName: string,
  displayName: string,
): NonNullable<CapabilityBundleV1['provenance']['unavailable']> => [
  {
    ref: {
      kind: 'plugin',
      marketplaceId,
      pluginName,
      via: { kind: 'direct' },
    },
    displayName,
    reason: 'partial',
    disposition: 'degraded',
  },
];

const bundleProducer =
  (
    make: (
      selections: Parameters<CloudRunCapabilityDeps['produce']>[0],
    ) => Omit<Partial<CapabilityBundleV1>, 'provenance'> & {
      provenance?: Partial<CapabilityBundleV1['provenance']>;
    },
  ): CloudRunCapabilityDeps['produce'] =>
  async (selections) => {
    const { provenance, ...rest } = make(selections);
    const bundle: CapabilityBundleV1 = {
      version: 1,
      instructions: [],
      skills: [],
      mcpServers: [],
      fileTrees: [],
      warnings: [],
      ...rest,
      provenance: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
        resolved: [],
        ...provenance,
      },
    };
    return { bundle, digest: digestOf(bundle) };
  };

const codexTree = (root: string) => [
  pluginTree(root, '.codex-plugin/plugin.json'),
];

const figmaOnDesktop = {
  ref: {
    kind: 'mcpServer' as const,
    serverId: 'figma',
    configId: 'default',
    via: {
      kind: 'plugin' as const,
      marketplaceId: 'cloud-curated',
      pluginName: 'linear',
    },
  },
  displayName: 'Figma',
  reason: 'desktop_only' as const,
  disposition: 'unsupported' as const,
};

async function recordExample() {
  const { calls, produce } = producer();
  const resolution = await resolveCloudRunCapabilities(EXAMPLE, deps(produce));
  if (!resolution.ok || resolution.capabilities === null)
    throw new Error('expected capabilities');
  const [asked] = calls;
  if (asked === undefined) throw new Error('expected a bundle request');
  const made = await producer().produce(asked);
  return { calls, capabilities: resolution.capabilities, ...made };
}

describe('matching collection defaults', () => {
  it.each<
    [
      string,
      Parameters<typeof matchCloudPluginDefault>[0],
      ReturnType<typeof matchCloudPluginDefault>,
    ]
  >([
    [
      'built-in skill',
      skillOf('builtin', 'canopy-config'),
      { kind: 'builtin_skill', skillName: 'canopy-config' },
    ],
    [
      'built-in plugin, any case',
      builtinPlugin(undefined, 'Linear'),
      { kind: 'plugin', marketplaceId: 'cloud-curated', pluginName: 'linear' },
    ],
    [
      'GitHub skill, any case',
      skillOf('Prisma/Skills', 'prisma-cli'),
      {
        kind: 'skill',
        sourceId: 'marketplace:7c2e',
        skillName: 'prisma-cli',
        pluginName: 'prisma',
      },
    ],
    [
      'unknown GitHub marketplace',
      {
        type: 'plugin',
        marketplace: { type: 'github', repo: 'someone/else' },
        plugin_name: 'frontend-design',
      },
      null,
    ],
    [
      'Codex plugin',
      {
        type: 'codex_plugin',
        marketplace: { type: 'codex-builtin', id: 'openai-curated' },
        plugin_name: 'codex-security',
      },
      null,
    ],
  ])('matches a %s as the cloud sees it', (_label, value, expected) => {
    expect(matchCloudPluginDefault(value, CATALOG)).toEqual(expected);
  });
});

describe('resolving a run', () => {
  it("records each collection's bundle and the refs the runner installs it under", async () => {
    const { calls, capabilities, bundle, digest } = await recordExample();
    expect(calls).toEqual([
      {
        collectionIds: [],
        skillRefs: [{ sourceId: 'marketplace:7c2e', skillName: 'prisma-cli' }],
        pluginRefs: [
          { marketplaceId: 'marketplace:9a1f', pluginName: 'frontend-design' },
        ],
        mcpServerRefs: [],
      },
    ]);
    const recorded = capabilities.collections.skill_inventory_tools;
    expect(recorded?.digest).toBe(digest);
    const plan = cloudRunCapabilityPlan(digest, bundle);
    expect(recorded?.snapshot).toEqual({
      selections: {
        collectionIds: [],
        skillRefs: [
          { sourceId: 'builtin:app', skillName: 'canopy-config' },
          ...plan.selections.skillRefs,
        ],
        pluginRefs: plan.selections.pluginRefs,
        mcpServerRefs: [],
      },
      missingOptionalDefaults: [
        expect.objectContaining({
          defaultKey: expect.stringContaining('codex-security'),
        }),
      ],
      unresolvedRequiredDefaults: [],
    });
    expect(cloudRunCapabilityLaunch(capabilities)).toEqual({
      pluginCollectionSnapshots: { skill_inventory_tools: recorded?.snapshot },
    });
  });

  it.each<
    [
      string,
      CollectionDefault[],
      CloudRunCapabilityDeps['produce'] | undefined,
      string | null,
      { reason?: string; parityId?: string; message: string },
    ]
  >([
    [
      'a required default the cloud cannot provide',
      [
        {
          type: 'claude_plugin',
          marketplace: { type: 'github', repo: 'someone/private' },
          plugin_name: 'local-only',
          required: true,
        },
      ],
      undefined,
      ORIGIN,
      { reason: 'plugin_collections', parityId: 'R10', message: 'local-only' },
    ],
    [
      'a required built-in skill the runner does not ship',
      [skillOf('builtin', 'not-shipped', true)],
      undefined,
      ORIGIN,
      { parityId: 'R10', message: 'not-shipped' },
    ],
    [
      'a required plugin whose server only a computer reaches',
      [builtinPlugin(true)],
      producer({ unavailable: [figmaOnDesktop] }).produce,
      ORIGIN,
      { parityId: 'R6', message: 'Figma' },
    ],
    [
      'a required plugin left with only its Codex tree',
      [frontendDesign(true)],
      bundleProducer((selections) => ({
        fileTrees: codexTree('plugins/codex/marketplaces/9a1f/frontend-design'),
        provenance: {
          pluginRefs: selections.pluginRefs,
          unavailable: degraded(
            'marketplace:9a1f',
            'frontend-design',
            'Frontend Design',
          ),
        },
        warnings: ['Claude tree missing'],
      })),
      ORIGIN,
      { parityId: 'R10', message: 'Frontend Design' },
    ],
    [
      'a degraded required plugin the bundle carries no tree of',
      [builtinPlugin(true)],
      producer({ unavailable: degraded('cloud-curated', 'linear', 'Linear') })
        .produce,
      ORIGIN,
      { parityId: 'R10', message: 'Linear' },
    ],
    [
      'a required marketplace skill whose plugin reaches Claude only through Codex',
      [prismaSkill(true)],
      bundleProducer((selections) => ({
        fileTrees: codexTree('plugins/codex/marketplaces/7c2e/prisma'),
        provenance: { skillRefs: selections.skillRefs },
      })),
      ORIGIN,
      { parityId: 'R10', message: 'prisma' },
    ],
    [
      'an MCP server outside the run proxy origin',
      [builtinPlugin()],
      undefined,
      'https://other.example.test',
      { parityId: 'R6', message: 'linear' },
    ],
    [
      'a collection too large for a cloud run',
      [skillOf('builtin', 'writing', false)],
      async () => {
        throw new CapabilityBundleTooLargeError(9 * 1024 * 1024);
      },
      ORIGIN,
      { reason: 'plugin_collections', message: '"C"' },
    ],
  ])(
    'refuses the run for %s',
    async (_label, defaults, produce, origin, expected) => {
      const resolution = await resolve(defaults, produce, origin);
      expect(resolution.ok).toBe(false);
      if (resolution.ok) return;
      expect(resolution.refusals).toHaveLength(1);
      expect(resolution.refusals[0]).toMatchObject({
        ...(expected.reason && { reason: expected.reason }),
        ...(expected.parityId && { parityId: expected.parityId }),
        message: expect.stringContaining(expected.message),
      });
    },
  );

  it('passes a failure that is not a refusal through', async () => {
    await expect(
      resolve([prismaSkill()], async () => {
        throw new Error('database unavailable');
      }),
    ).rejects.toThrow('database unavailable');
  });

  it('leaves an optional plugin with a server only a computer reaches out of the bundle, not just the record', async () => {
    const { calls, produce } = producer({ unavailable: [figmaOnDesktop] });
    const resolution = await resolve(
      [builtinPlugin(false), skillOf('builtin', 'writing', true)],
      produce,
    );
    expect(calls).toEqual([
      expect.objectContaining({
        pluginRefs: [{ marketplaceId: 'cloud-curated', pluginName: 'linear' }],
      }),
      expect.objectContaining({
        skillRefs: [{ sourceId: 'cloud-curated', skillName: 'writing' }],
        pluginRefs: [],
      }),
    ]);
    if (!resolution.ok) throw new Error('expected the run to resolve');
    const snapshot = resolution.capabilities?.collections.c?.snapshot;
    expect(snapshot?.selections.pluginRefs).toEqual([]);
    expect(snapshot?.missingOptionalDefaults).toEqual([
      expect.objectContaining({ warning: expect.stringContaining('Figma') }),
    ]);
  });

  it('refuses collections whose one delivery holds more files than the runner takes', async () => {
    let call = 0;
    const many = bundleProducer((selections) => {
      call += 1;
      return {
        fileTrees: [
          {
            root: 'plugins/claude/frontend-design',
            entries: Array.from({ length: 4097 }, (_, index) => ({
              path: `files/${index}.md`,
              sha256: sha256(Buffer.from(`${call}:${index}`)),
              size: 1,
            })),
          },
        ],
        provenance: { pluginRefs: selections.pluginRefs },
      };
    });
    const collection = (id: string) => ({
      id,
      name: id,
      defaults: [frontendDesign()],
    });
    expect(
      await resolveCloudRunCapabilities(
        { plugin_collections: [collection('a')] },
        deps(many),
      ),
    ).toEqual(expect.objectContaining({ ok: true }));
    expect(
      await resolveCloudRunCapabilities(
        { plugin_collections: [collection('a'), collection('b')] },
        deps(many),
      ),
    ).toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          reason: 'plugin_collections',
          message: expect.stringContaining('more files'),
        }),
      ],
    });
  });

  it('selects the whole plugin for skills that share its tree', async () => {
    const { calls, produce } = producer();
    const resolution = await resolve(
      [
        prismaSkill(),
        prismaSkill(undefined, 'prisma-migrate'),
        frontendDesign(),
        skillOf('anthropics/claude-plugins-official', 'frontend-design'),
      ],
      produce,
    );
    expect(resolution.ok).toBe(true);
    expect(calls).toEqual([
      {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          { marketplaceId: 'marketplace:7c2e', pluginName: 'prisma' },
          { marketplaceId: 'marketplace:9a1f', pluginName: 'frontend-design' },
        ],
        mcpServerRefs: [],
      },
    ]);
  });

  it("names a run's MCP proxy routes on the run origin, not the broker origin", () => {
    const broker = 'https://broker.example.test';
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CAPABILITY_MCP_PROXY_ORIGIN: broker,
      CAPABILITY_MCP_PROXY_ORIGINS: broker,
    });
    try {
      expect(mcpProxyUrlForRoute('mcpr_1', ORIGIN)).toBe(
        `${broker}/api/v1/mcp-proxy/mcpr_1`,
      );
      expect(
        mcpProxyUrlForRoute('mcpr_1', `${ORIGIN}/ignored`, {
          exactOrigin: true,
        }),
      ).toBe(`${ORIGIN}/api/v1/mcp-proxy/mcpr_1`);
    } finally {
      env.restore();
    }
  });

  it('resolves inline model aliases, and a workflow with neither records nothing', async () => {
    const resolution = await resolveCloudRunCapabilities(
      {
        model_aliases: [
          { id: 'fast', name: 'Fast', defaults: { base: 'sonnet' } },
          { id: 'agent', name: 'Agent', defaults: { agent_id: 'a1' } },
          { id: 'slot', name: 'Slot' },
        ],
      },
      deps(producer().produce),
    );
    expect(resolution).toEqual({
      ok: true,
      capabilities: {
        collections: {},
        modelAliases: { fast: { base: 'sonnet', plugins: false } },
      },
    });
    expect(
      cloudRunCapabilityLaunch(
        resolution.ok ? (resolution.capabilities ?? undefined) : undefined,
      ),
    ).toEqual({
      modelAliasResolutions: { fast: { base: 'sonnet', plugins: false } },
    });
    expect(
      await resolveCloudRunCapabilities({}, deps(producer().produce)),
    ).toEqual({ ok: true, capabilities: null });
  });
});

describe('delivering to the runner', () => {
  function store(
    bundles: Map<string, CapabilityBundleV1>,
    blobs: Map<string, Uint8Array>,
  ): CloudRunCapabilityStore {
    return {
      bundles: async (digests) =>
        new Map(
          digests.flatMap((d) =>
            bundles.has(d) ? [[d, bundles.get(d)!]] : [],
          ),
        ),
      blobs: async (wanted) =>
        new Map(
          wanted.flatMap((s) => (blobs.has(s) ? [[s, blobs.get(s)!]] : [])),
        ),
    };
  }

  it('sends every recorded bundle with its plugin blobs, in chunks, until the runner completes', async () => {
    const { bundle, capabilities } = await recordExample();
    const big = Buffer.alloc(WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES + 10, 7);
    const withBig: CapabilityBundleV1 = {
      ...bundle,
      fileTrees: [
        {
          root: 'plugins/claude/frontend-design',
          entries: [
            ...(bundle.fileTrees?.[0]?.entries ?? []),
            { path: 'big.bin', sha256: sha256(big), size: big.byteLength },
          ],
        },
      ],
    };
    const bigDigest = digestOf(withBig);
    const sent: WorkerPipelineCapabilitiesImportParams[] = [];
    const keys: string[] = [];
    let held = 0;
    const result = await deliverCloudRunCapabilities(
      {
        importCapabilities: async (params, key) => {
          sent.push(params);
          keys.push(key);
          held += Buffer.from(params.chunk, 'base64').byteLength;
          return {
            received: held,
            complete: held === params.delivery.byteSize,
          };
        },
      },
      {
        ...capabilities,
        collections: {
          skill_inventory_tools: {
            ...capabilities.collections.skill_inventory_tools!,
            digest: bigDigest,
          },
        },
      },
      store(
        new Map([[bigDigest, withBig]]),
        new Map([
          [sha256(MANIFEST), MANIFEST],
          [sha256(big), big],
        ]),
      ),
    );
    expect(result).toEqual({ delivered: 1 });
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.map((call) => call.offset)[0]).toBe(0);
    expect(new Set(sent.map((call) => call.requestId)).size).toBe(1);
    expect(new Set(keys).size).toBe(sent.length);
    const bytes = Buffer.concat(
      sent.map((call) => Buffer.from(call.chunk, 'base64')),
    );
    expect(sha256(bytes)).toBe(sent[0]?.delivery.sha256);
    const document = WorkerPipelineCapabilityDeliverySchema.parse(
      JSON.parse(bytes.toString('utf8')),
    );
    expect(document.bundles).toEqual([{ digest: bigDigest, bundle: withBig }]);
    expect(document.blobs.map((blob) => blob.sha256).sort()).toEqual(
      [sha256(MANIFEST), sha256(big)].sort(),
    );
  });

  it('sends nothing for a run with no bundle, and refuses a recorded bundle or blob gone from storage', async () => {
    const { bundle, digest, capabilities } = await recordExample();
    const runner = {
      importCapabilities: () => Promise.reject(new Error('not called')),
    };
    expect(
      await deliverCloudRunCapabilities(
        runner,
        { collections: {}, modelAliases: {} },
        store(new Map(), new Map()),
      ),
    ).toEqual({ delivered: 0 });
    await expect(
      deliverCloudRunCapabilities(
        runner,
        capabilities,
        store(new Map(), new Map()),
      ),
    ).rejects.toBeInstanceOf(CloudRunCapabilitiesMissingError);
    await expect(
      deliverCloudRunCapabilities(
        runner,
        capabilities,
        store(new Map([[digest, bundle]]), new Map()),
      ),
    ).rejects.toBeInstanceOf(CloudRunCapabilitiesMissingError);
  });
});

describe('a confirmed model on an inline alias', () => {
  it.each(['reviewer', ' reviewer '])(
    'keeps the alias instructions and collection, inside a composite too (id %j)',
    async (aliasId) => {
      const pipeline: Pipeline = {
        name: 'aliases',
        scope: 'global',
        on: 'dispatch',
        plugin_collections: [{ id: 'tools', name: 'Tools', defaults: [] }],
        model_aliases: [
          {
            id: aliasId,
            name: 'Reviewer',
            defaults: {
              base: 'gpt-6.1-terra',
              instructions: 'Review carefully.',
              plugin_collection_id: 'tools',
            },
          },
        ],
        jobs: {
          j: {
            steps: [{ uses: 'builtin/coder', with: { model: 'reviewer' } }],
          },
        },
      };
      const catalog = [
        {
          modelId: 'openai/gpt-6.1-terra',
          harness: 'codex' as const,
          label: 'Terra',
        },
        {
          modelId: 'anthropic/claude-opus-5.5',
          harness: 'claude' as const,
          label: 'Opus',
        },
      ];
      const items = findCloudModelItems(pipeline, {
        catalog,
        isBlocked: () => false,
      });
      expect(items).toEqual([
        expect.objectContaining({
          reason: 'action_harness',
          parityId: 'CAN-6012',
          model: 'reviewer',
        }),
      ]);
      const outcome = applyCloudModelChoices(pipeline, items, [
        {
          itemKey: items[0]?.itemKey ?? '',
          modelId: 'anthropic/claude-opus-5.5',
        },
      ]);
      if (!outcome.ok) throw new Error('expected the choice to apply');
      expect(outcome.pipeline.jobs.j?.steps[0]?.with).toEqual({
        model: 'reviewer-cloud-1',
      });
      expect(outcome.pipeline.model_aliases).toContainEqual({
        id: 'reviewer-cloud-1',
        name: 'Reviewer',
        defaults: {
          base: 'anthropic/claude-opus-5.5',
          instructions: 'Review carefully.',
          plugin_collection_id: 'tools',
        },
      });
      expect(
        findCloudModelItems(outcome.pipeline, {
          catalog,
          isBlocked: () => false,
        }),
      ).toEqual([]);
      const resolution = await resolveCloudRunCapabilities(
        outcome.pipeline,
        deps(producer().produce),
      );
      expect(
        resolution.ok &&
          resolution.capabilities?.modelAliases['reviewer-cloud-1'],
      ).toEqual({
        base: 'anthropic/claude-opus-5.5',
        plugins: true,
      });
    },
  );
});
