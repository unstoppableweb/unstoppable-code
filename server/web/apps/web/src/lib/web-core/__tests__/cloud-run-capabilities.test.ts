// CAN-6439 (cloud pipelines CP-25): a cloud run's plugin collections and
// model aliases resolve on the web core before the run starts. Defaults
// match the run owner's cloud catalog without adding or syncing anything;
// each collection becomes one capability bundle whose refs the start
// records; a required default the cloud can't provide refuses the start
// (R10, R6 for a server only a computer reaches); and the recorded bundles
// reach the runner with their plugin trees' blobs, in chunks, before the
// run's start on each incarnation.

// The database is reached only through the injected ports.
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
      // Its files live in another repository; the default names the
      // marketplace's.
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

/** A producer that bundles each selected plugin's tree, as the real one does. */
function producer(
  options: {
    unavailable?: CapabilityBundleV1['provenance']['unavailable'];
  } = {},
): {
  readonly calls: unknown[];
  readonly produce: CloudRunCapabilityDeps['produce'];
} {
  const calls: unknown[] = [];
  return {
    calls,
    produce: async (selections) => {
      calls.push(selections);
      const bundle: CapabilityBundleV1 = {
        version: 1,
        instructions: [],
        skills: selections.skillRefs.map((ref) => ({
          name: ref.skillName,
          description: ref.skillName,
          content: `# ${ref.skillName}`,
        })),
        mcpServers: selections.pluginRefs.some(
          (ref) => ref.pluginName === 'linear',
        )
          ? [{ name: 'linear', url: `${ORIGIN}/api/v1/mcp-proxy/r1` }]
          : [],
        fileTrees: selections.pluginRefs
          .filter((ref) => ref.pluginName === 'frontend-design')
          .map(() => ({
            root: 'plugins/claude/frontend-design',
            entries: [
              {
                path: '.claude-plugin/plugin.json',
                sha256: sha256(MANIFEST),
                size: MANIFEST.byteLength,
              },
            ],
          })),
        provenance: {
          collectionIds: [],
          skillRefs: selections.skillRefs,
          pluginRefs: selections.pluginRefs,
          mcpServerRefs: [],
          resolved: [],
          ...(options.unavailable && { unavailable: options.unavailable }),
        },
        warnings: options.unavailable ? ['left out'] : [],
      };
      return { bundle, digest: digestOf(bundle) };
    },
  };
}

function deps(
  produce: CloudRunCapabilityDeps['produce'],
  proxyOrigin: string | null = ORIGIN,
): CloudRunCapabilityDeps {
  return { catalog: async () => CATALOG, produce, proxyOrigin };
}

/** The plugin-collection-skills example's collection, with a GitHub plugin. */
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

describe('matching collection defaults', () => {
  it('matches built-in, curated and GitHub defaults to cloud refs, read-only', () => {
    expect(
      matchCloudPluginDefault(
        {
          type: 'skill',
          source: { type: 'builtin', id: 'app' },
          skill_name: 'canopy-config',
        },
        CATALOG,
      ),
    ).toEqual({ kind: 'builtin_skill', skillName: 'canopy-config' });
    expect(
      matchCloudPluginDefault(
        {
          type: 'claude_plugin',
          marketplace: { type: 'builtin', id: 'app' },
          plugin_name: 'Linear',
        },
        CATALOG,
      ),
    ).toEqual({
      kind: 'plugin',
      marketplaceId: 'cloud-curated',
      pluginName: 'linear',
    });
    expect(
      matchCloudPluginDefault(
        {
          type: 'skill',
          source: { type: 'github', repo: 'Prisma/Skills' },
          skill_name: 'prisma-cli',
        },
        CATALOG,
      ),
    ).toEqual({
      kind: 'skill',
      sourceId: 'marketplace:7c2e',
      skillName: 'prisma-cli',
      pluginName: 'prisma',
    });
    // A repository the owner has no marketplace for, and a Codex-native
    // plugin, have no cloud ref.
    expect(
      matchCloudPluginDefault(
        {
          type: 'plugin',
          marketplace: { type: 'github', repo: 'someone/else' },
          plugin_name: 'frontend-design',
        },
        CATALOG,
      ),
    ).toBeNull();
    expect(
      matchCloudPluginDefault(
        {
          type: 'codex_plugin',
          marketplace: { type: 'codex-builtin', id: 'openai-curated' },
          plugin_name: 'codex-security',
        },
        CATALOG,
      ),
    ).toBeNull();
  });
});

describe('resolving a run', () => {
  it("records each collection's bundle and the refs the runner installs it under", async () => {
    const { calls, produce } = producer();
    const resolution = await resolveCloudRunCapabilities(
      EXAMPLE,
      deps(produce),
    );
    if (!resolution.ok || resolution.capabilities === null)
      throw new Error('expected capabilities');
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
    const recorded = resolution.capabilities.collections.skill_inventory_tools;
    const { bundle, digest } = await producer().produce(
      calls[0] as Parameters<CloudRunCapabilityDeps['produce']>[0],
    );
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
      // The optional Codex-native default stays out, as desktop leaves out
      // one that isn't installed.
      missingOptionalDefaults: [
        expect.objectContaining({
          defaultKey: expect.stringContaining('codex-security'),
        }),
      ],
      unresolvedRequiredDefaults: [],
    });
    expect(cloudRunCapabilityLaunch(resolution.capabilities)).toEqual({
      pluginCollectionSnapshots: { skill_inventory_tools: recorded?.snapshot },
    });
  });

  it("refuses a required default the cloud can't provide, and one the bundle left out", async () => {
    const missing = await resolveCloudRunCapabilities(
      {
        plugin_collections: [
          {
            id: 'c',
            name: 'C',
            defaults: [
              {
                type: 'claude_plugin',
                marketplace: { type: 'github', repo: 'someone/private' },
                plugin_name: 'local-only',
                required: true,
              },
            ],
          },
        ],
      },
      deps(producer().produce),
    );
    expect(missing).toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          reason: 'plugin_collections',
          parityId: 'R10',
          message: expect.stringContaining('local-only'),
        }),
      ],
    });
    const desktopOnly = await resolveCloudRunCapabilities(
      {
        plugin_collections: [
          {
            id: 'c',
            name: 'C',
            defaults: [
              {
                type: 'claude_plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'linear',
                required: true,
              },
            ],
          },
        ],
      },
      deps(
        producer({
          unavailable: [
            {
              ref: {
                kind: 'mcpServer',
                serverId: 'figma',
                configId: 'default',
                via: {
                  kind: 'plugin',
                  marketplaceId: 'cloud-curated',
                  pluginName: 'linear',
                },
              },
              displayName: 'Figma',
              reason: 'desktop_only',
              disposition: 'unsupported',
            },
          ],
        }).produce,
      ),
    );
    expect(desktopOnly).toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          parityId: 'R6',
          message: expect.stringContaining('Figma'),
        }),
      ],
    });
  });

  it('leaves an optional plugin with a server only a computer reaches out of the bundle, not just the record', async () => {
    const { calls, produce } = producer({
      unavailable: [
        {
          ref: {
            kind: 'mcpServer',
            serverId: 'figma',
            configId: 'default',
            via: {
              kind: 'plugin',
              marketplaceId: 'cloud-curated',
              pluginName: 'linear',
            },
          },
          displayName: 'Figma',
          reason: 'desktop_only',
          disposition: 'unsupported',
        },
      ],
    });
    const resolution = await resolveCloudRunCapabilities(
      {
        plugin_collections: [
          {
            id: 'c',
            name: 'C',
            defaults: [
              {
                type: 'claude_plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'linear',
                required: false,
              },
              {
                type: 'skill',
                source: { type: 'builtin', id: 'app' },
                skill_name: 'writing',
                required: true,
              },
            ],
          },
        ],
      },
      deps(produce),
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
      expect.objectContaining({
        warning: expect.stringContaining('Figma'),
      }),
    ]);
  });

  it("refuses a required built-in skill the runner doesn't ship, and a required plugin left with only its Codex tree", async () => {
    expect(
      await resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'C',
              defaults: [
                {
                  type: 'skill',
                  source: { type: 'builtin', id: 'app' },
                  skill_name: 'not-shipped',
                  required: true,
                },
              ],
            },
          ],
        },
        deps(producer().produce),
      ),
    ).toEqual({
      ok: false,
      refusals: [expect.objectContaining({ parityId: 'R10' })],
    });
    const codexOnly: CloudRunCapabilityDeps['produce'] = async (selections) => {
      const bundle: CapabilityBundleV1 = {
        version: 1,
        instructions: [],
        skills: [],
        mcpServers: [],
        fileTrees: [
          {
            root: 'plugins/codex/marketplaces/9a1f/frontend-design',
            entries: [
              {
                path: '.codex-plugin/plugin.json',
                sha256: sha256(MANIFEST),
                size: MANIFEST.byteLength,
              },
            ],
          },
        ],
        provenance: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: selections.pluginRefs,
          mcpServerRefs: [],
          resolved: [],
          unavailable: [
            {
              ref: {
                kind: 'plugin',
                marketplaceId: 'marketplace:9a1f',
                pluginName: 'frontend-design',
                via: { kind: 'direct' },
              },
              displayName: 'Frontend Design',
              reason: 'partial',
              disposition: 'degraded',
            },
          ],
        },
        warnings: ['Claude tree missing'],
      };
      return { bundle, digest: digestOf(bundle) };
    };
    expect(
      await resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'C',
              defaults: [
                {
                  type: 'claude_plugin',
                  marketplace: {
                    type: 'github',
                    repo: 'anthropics/claude-plugins-official',
                  },
                  plugin_name: 'frontend-design',
                  required: true,
                },
              ],
            },
          ],
        },
        deps(codexOnly),
      ),
    ).toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          parityId: 'R10',
          message: expect.stringContaining('Frontend Design'),
        }),
      ],
    });
  });

  it('refuses a degraded required plugin the bundle carries no tree of', async () => {
    // The curated catalog's skills-only fallback: stale artifacts, so the
    // plugin is degraded, and nothing of it may have been inlined.
    expect(
      await resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'C',
              defaults: [
                {
                  type: 'claude_plugin',
                  marketplace: { type: 'builtin', id: 'app' },
                  plugin_name: 'linear',
                  required: true,
                },
              ],
            },
          ],
        },
        deps(
          producer({
            unavailable: [
              {
                ref: {
                  kind: 'plugin',
                  marketplaceId: 'cloud-curated',
                  pluginName: 'linear',
                  via: { kind: 'direct' },
                },
                displayName: 'Linear',
                reason: 'partial',
                disposition: 'degraded',
              },
            ],
          }).produce,
        ),
      ),
    ).toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          parityId: 'R10',
          message: expect.stringContaining('Linear'),
        }),
      ],
    });
  });

  it('refuses collections whose one delivery holds more files than the runner takes', async () => {
    let call = 0;
    const many: CloudRunCapabilityDeps['produce'] = async (selections) => {
      call += 1;
      const bundle: CapabilityBundleV1 = {
        version: 1,
        instructions: [],
        skills: [],
        mcpServers: [],
        // Each collection fits; together they pass the runner's 8,192.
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
        provenance: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: selections.pluginRefs,
          mcpServerRefs: [],
          resolved: [],
        },
        warnings: [],
      };
      return { bundle, digest: digestOf(bundle) };
    };
    const collection = (id: string) => ({
      id,
      name: id,
      defaults: [
        {
          type: 'claude_plugin' as const,
          marketplace: {
            type: 'github' as const,
            repo: 'anthropics/claude-plugins-official',
          },
          plugin_name: 'frontend-design',
        },
      ],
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
    const resolution = await resolveCloudRunCapabilities(
      {
        plugin_collections: [
          {
            id: 'c',
            name: 'C',
            defaults: [
              {
                type: 'skill',
                source: { type: 'github', repo: 'prisma/skills' },
                skill_name: 'prisma-cli',
              },
              {
                type: 'skill',
                source: { type: 'github', repo: 'prisma/skills' },
                skill_name: 'prisma-migrate',
              },
              {
                type: 'claude_plugin',
                marketplace: {
                  type: 'github',
                  repo: 'anthropics/claude-plugins-official',
                },
                plugin_name: 'frontend-design',
              },
              {
                type: 'skill',
                source: {
                  type: 'github',
                  repo: 'anthropics/claude-plugins-official',
                },
                skill_name: 'frontend-design',
              },
            ],
          },
        ],
      },
      deps(produce),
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

  it('refuses a required marketplace skill whose plugin trees reach Claude only through Codex', async () => {
    const codexOnly: CloudRunCapabilityDeps['produce'] = async (selections) => {
      const bundle: CapabilityBundleV1 = {
        version: 1,
        instructions: [],
        skills: [],
        mcpServers: [],
        fileTrees: [
          {
            root: 'plugins/codex/marketplaces/7c2e/prisma',
            entries: [
              {
                path: '.codex-plugin/plugin.json',
                sha256: sha256(MANIFEST),
                size: MANIFEST.byteLength,
              },
            ],
          },
        ],
        provenance: {
          collectionIds: [],
          skillRefs: selections.skillRefs,
          pluginRefs: [],
          mcpServerRefs: [],
          resolved: [],
        },
        warnings: [],
      };
      return { bundle, digest: digestOf(bundle) };
    };
    expect(
      await resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'C',
              defaults: [
                {
                  type: 'skill',
                  source: { type: 'github', repo: 'prisma/skills' },
                  skill_name: 'prisma-cli',
                  required: true,
                },
              ],
            },
          ],
        },
        deps(codexOnly),
      ),
    ).toEqual({
      ok: false,
      refusals: [expect.objectContaining({ parityId: 'R10' })],
    });
  });

  it("refuses a collection too large for a cloud run as the workflow's to change", async () => {
    await expect(
      resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'Big',
              defaults: [
                {
                  type: 'skill',
                  source: { type: 'builtin', id: 'app' },
                  skill_name: 'writing',
                  required: false,
                },
              ],
            },
          ],
        },
        deps(async () => {
          throw new CapabilityBundleTooLargeError(9 * 1024 * 1024);
        }),
      ),
    ).resolves.toEqual({
      ok: false,
      refusals: [
        expect.objectContaining({
          reason: 'plugin_collections',
          message: expect.stringContaining('"Big"'),
        }),
      ],
    });
    await expect(
      resolveCloudRunCapabilities(
        {
          plugin_collections: [
            {
              id: 'c',
              name: 'C',
              defaults: [
                {
                  type: 'skill',
                  source: { type: 'builtin', id: 'app' },
                  skill_name: 'writing',
                },
              ],
            },
          ],
        },
        deps(async () => {
          throw new Error('database unavailable');
        }),
      ),
    ).rejects.toThrow('database unavailable');
  });

  it("names a run's MCP proxy routes on the run origin, not the broker origin", () => {
    const broker = 'https://broker.example.test';
    const saved = {
      origin: process.env.CAPABILITY_MCP_PROXY_ORIGIN,
      origins: process.env.CAPABILITY_MCP_PROXY_ORIGINS,
    };
    process.env.CAPABILITY_MCP_PROXY_ORIGIN = broker;
    process.env.CAPABILITY_MCP_PROXY_ORIGINS = broker;
    try {
      // A cloud chat's bundle goes through the broker; a run's runner sends
      // its session key only to the run origin.
      expect(mcpProxyUrlForRoute('mcpr_1', ORIGIN)).toBe(
        `${broker}/api/v1/mcp-proxy/mcpr_1`,
      );
      expect(
        mcpProxyUrlForRoute('mcpr_1', `${ORIGIN}/ignored`, {
          exactOrigin: true,
        }),
      ).toBe(`${ORIGIN}/api/v1/mcp-proxy/mcpr_1`);
    } finally {
      for (const [name, value] of [
        ['CAPABILITY_MCP_PROXY_ORIGIN', saved.origin],
        ['CAPABILITY_MCP_PROXY_ORIGINS', saved.origins],
      ] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it('refuses an MCP server outside the run proxy origin, which the runner would refuse', async () => {
    const resolution = await resolveCloudRunCapabilities(
      {
        plugin_collections: [
          {
            id: 'c',
            name: 'C',
            defaults: [
              {
                type: 'claude_plugin',
                marketplace: { type: 'builtin', id: 'app' },
                plugin_name: 'linear',
              },
            ],
          },
        ],
      },
      deps(producer().produce, 'https://other.example.test'),
    );
    expect(resolution).toEqual({
      ok: false,
      refusals: [expect.objectContaining({ parityId: 'R6' })],
    });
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
  async function recorded(): Promise<{
    bundle: CapabilityBundleV1;
    digest: string;
    capabilities: NonNullable<
      Extract<
        Awaited<ReturnType<typeof resolveCloudRunCapabilities>>,
        { ok: true }
      >['capabilities']
    >;
  }> {
    const { calls, produce } = producer();
    const resolution = await resolveCloudRunCapabilities(
      EXAMPLE,
      deps(produce),
    );
    if (!resolution.ok || resolution.capabilities === null)
      throw new Error('expected capabilities');
    const made = await producer().produce(
      calls[0] as Parameters<CloudRunCapabilityDeps['produce']>[0],
    );
    return { ...made, capabilities: resolution.capabilities };
  }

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
    const { bundle, digest, capabilities } = await recorded();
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
    void digest;
  });

  it('sends nothing for a run with no bundle, and refuses a recorded bundle or blob gone from storage', async () => {
    const { bundle, digest, capabilities } = await recorded();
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
  // Normalization trims a padded alias id, which the run's steps then name.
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
      // The copy runs as written now, and resolves before the start.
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
