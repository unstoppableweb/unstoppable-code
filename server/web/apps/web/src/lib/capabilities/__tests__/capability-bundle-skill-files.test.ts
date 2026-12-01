import { createHash } from 'node:crypto';
import type {
  PipelinePackageFileEntry,
  PipelinePackageManifestV1,
  PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CapabilityBundleProducerContext } from '../capability-bundle-producer';

const sha = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

const SKILL_ID = '11111111-2222-4333-8444-555555555555';
const RAW_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys things\n---\n\nRun scripts/run.sh.\n';
const SKILL_BYTES = Buffer.from(RAW_SKILL, 'utf8');
const RUN_SH = Buffer.from('echo hi\n', 'utf8');
const NOTES = Buffer.from('# Notes\n', 'utf8');
const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
const NEVER_STORED = Buffer.from('never stored\n', 'utf8');
const NEWLINES = Buffer.alloc(4 * 1024 * 1024, 0x0a);
const ZEROS = Buffer.alloc(64, 0);
const MIB = 1024 * 1024;
const NEWLINES_A = Buffer.alloc(2.5 * MIB, 0x0a);
const NEWLINES_B = Buffer.concat([NEWLINES_A, Buffer.from('b')]);
const PLAIN_A = Buffer.alloc(3.7 * MIB, 0x61);
const PLAIN_B = Buffer.alloc(3.7 * MIB, 0x62);
const BINARY_A = Buffer.alloc(3.9 * MIB, 0xff);
const BINARY_B = Buffer.alloc(3.9 * MIB, 0xfe);
const GUIDE = Buffer.alloc(MIB, 0x67);
const FILLER = Buffer.alloc(0.4 * MIB, 0x66);
const OTHER_ID = '99999999-2222-4333-8444-555555555555';
const OTHER_SKILL = `---\nname: other-helper\ndescription: Another skill\n---\n\n${'x'.repeat(900 * 1024)}\n`;

function entry(path: string, bytes: Buffer): PipelinePackageFileEntry {
  return {
    path,
    sha256: sha(bytes),
    size: bytes.length,
    mode: path.startsWith('scripts/') ? 'execute' : 'read',
  };
}

function skillResource(
  id: string,
  provider: 'claude' | 'codex',
  entries: PipelinePackageFileEntry[],
): PipelinePackageResource {
  return {
    id,
    kind: 'standalone_skill',
    displayName: id,
    sourceLabel: 'Custom',
    sourceVisibility: 'private',
    invocationKeys: [`/${id}`],
    dependencyResourceIds: [],
    trees: [
      { provider, runtimeKind: 'standalone_skill', rootName: id, entries },
    ],
  };
}

function manifest(
  resources: PipelinePackageResource[],
): PipelinePackageManifestV1 {
  const entries = resources.flatMap((resource) =>
    resource.trees.flatMap((tree) => tree.entries),
  );
  return {
    version: 1,
    pipelineContentHash: sha(SKILL_BYTES),
    resources,
    bindings: [{ target: 'subject', resourceIds: [resources[0].id] }],
    environmentRequirements: [],
    totalFiles: entries.length,
    totalBytes: entries.reduce((sum, file) => sum + file.size, 0),
  };
}

const ownEntries = (extra: PipelinePackageFileEntry[] = []) => [
  entry('SKILL.md', SKILL_BYTES),
  entry('scripts/run.sh', RUN_SH),
  entry('references/notes.md', NOTES),
  ...extra,
];

let packageManifest: PipelinePackageManifestV1 | null = null;
let otherSkill: {
  rawSkill: string;
  manifest: PipelinePackageManifestV1 | null;
} = { rawSkill: OTHER_SKILL, manifest: null };
const blobs = [
  RUN_SH,
  NOTES,
  LOGO,
  NEWLINES,
  ZEROS,
  NEWLINES_A,
  NEWLINES_B,
  PLAIN_A,
  PLAIN_B,
  BINARY_A,
  BINARY_B,
  GUIDE,
  FILLER,
].map((bytes) => ({
  sha256: sha(bytes),
  content: bytes,
}));

let manySkills: Array<{
  externalId: string;
  name: string;
  rawSkill: string;
  contentHash: string;
  packageLink: { package: { manifest: PipelinePackageManifestV1 } };
}> = [];

const skillRows = () => [
  {
    externalId: SKILL_ID,
    name: 'deploy-helper',
    rawSkill: RAW_SKILL,
    contentHash: sha(SKILL_BYTES),
    packageLink:
      packageManifest === null
        ? null
        : { package: { manifest: packageManifest } },
  },
  {
    externalId: OTHER_ID,
    name: 'other-helper',
    rawSkill: otherSkill.rawSkill,
    contentHash: sha(Buffer.from(otherSkill.rawSkill, 'utf8')),
    packageLink:
      otherSkill.manifest === null
        ? null
        : { package: { manifest: otherSkill.manifest } },
  },
  ...manySkills,
];

jest.mock('@/lib/prisma', () => ({
  prisma: {
    customSkill: {
      findMany: async (args: {
        where: { externalId: { in: string[] } };
        select: Record<string, unknown>;
      }) =>
        skillRows()
          .filter((row) => args.where.externalId.in.includes(row.externalId))
          .map((row) =>
            'rawSkill' in args.select
              ? row
              : { externalId: row.externalId, updatedAt: new Date(0) },
          ),
    },
    $queryRaw: async () =>
      skillRows().map((row) => ({
        externalId: row.externalId,
        size: Buffer.byteLength(row.rawSkill, 'utf8'),
      })),
    capabilityBlob: {
      findMany: async (args: { where: { sha256: { in: string[] } } }) =>
        blobs.filter((blob) => args.where.sha256.in.includes(blob.sha256)),
    },
  },
}));

import { resolveCapabilityBundle } from '../capability-bundle-producer';
import { CLOUD_CUSTOM_SKILL_SOURCE_ID } from '../capability-catalog-service';

const ctx: CapabilityBundleProducerContext = {
  user: {
    apiKeyId: 1,
    apiKeySource: 'OAUTH_DESKTOP',
    id: 7,
    externalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    name: 'Owner',
    email: 'owner@example.com',
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
  },
  brandExternalId: 'canopy',
  ownerOrganizationId: null,
  ownerUserId: 7,
};

const selections: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [{ sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID, skillName: SKILL_ID }],
  pluginRefs: [],
};

describe('a shared skill reaches a cloud chat with its supporting files', () => {
  it('ships the text files of the skill package beside SKILL.md', async () => {
    packageManifest = manifest([
      skillResource('skill', 'claude', ownEntries()),
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills).toHaveLength(1);
    expect(bundle.skills[0].content).toBe(RAW_SKILL);
    expect(bundle.skills[0].files).toEqual([
      { path: 'references/notes.md', content: '# Notes\n' },
      { path: 'scripts/run.sh', content: 'echo hi\n' },
    ]);
    expect(bundle.provenance.unavailable ?? []).toEqual([]);
  });

  it('takes files from the skill and its provider twins, never from a skill it depends on', async () => {
    const dependencySkill = Buffer.from(
      '---\nname: other\ndescription: x\n---\n',
      'utf8',
    );
    const own = skillResource('skill', 'claude', ownEntries());
    own.dependencyResourceIds = ['dependency'];
    const codexTwin = skillResource(
      'skill-codex',
      'codex',
      ownEntries([entry('codex-only.md', NOTES)]),
    );
    const dependency = skillResource('dependency', 'claude', [
      entry('SKILL.md', dependencySkill),
      entry('scripts/run.sh', LOGO),
      entry('dependency-only.md', NOTES),
    ]);
    packageManifest = manifest([own, dependency, codexTwin]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.provenance.unavailable ?? []).toEqual([]);
    expect(bundle.skills[0].files).toEqual([
      { path: 'codex-only.md', content: '# Notes\n' },
      { path: 'references/notes.md', content: '# Notes\n' },
      { path: 'scripts/run.sh', content: 'echo hi\n' },
    ]);
  });

  it('leaves out binary and missing files and records the skill as partial', async () => {
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([
          entry('assets/logo.png', LOGO),
          entry('assets/zeros.bin', ZEROS),
          entry('assets/missing.txt', NEVER_STORED),
        ]),
      ),
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/notes.md',
      'scripts/run.sh',
    ]);
    expect(bundle.provenance.unavailable).toEqual([
      expect.objectContaining({ reason: 'partial', disposition: 'degraded' }),
    ]);
    expect(bundle.warnings.join('\n')).toMatch(/assets\/logo\.png/);
    expect(bundle.warnings.join('\n')).toMatch(/assets\/zeros\.bin/);
    expect(bundle.warnings.join('\n')).toMatch(/assets\/missing\.txt/);
  });

  it('keeps a file only while its escaped JSON fits the bundle', async () => {
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([entry('references/blank.txt', NEWLINES)]),
      ),
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/notes.md',
      'scripts/run.sh',
    ]);
    expect(bundle.provenance.unavailable).toEqual([
      expect.objectContaining({ reason: 'partial', disposition: 'degraded' }),
    ]);
    expect(bundle.warnings.join('\n')).toMatch(/references\/blank\.txt/);
  });

  it('charges each kept file its escaped size, across skills', async () => {
    const otherRaw =
      '---\nname: other-helper\ndescription: Another skill\n---\n\nUse it.\n';
    const otherBytes = Buffer.from(otherRaw, 'utf8');
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([entry('references/a.txt', NEWLINES_A)]),
      ),
    ]);
    otherSkill = {
      rawSkill: otherRaw,
      manifest: {
        ...manifest([
          skillResource('other', 'claude', [
            entry('SKILL.md', otherBytes),
            entry('references/b.txt', NEWLINES_B),
          ]),
        ]),
        pipelineContentHash: sha(otherBytes),
      },
    };
    try {
      const { bundle } = await resolveCapabilityBundle(
        {
          ...selections,
          skillRefs: [
            ...selections.skillRefs,
            { sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID, skillName: OTHER_ID },
          ],
        },
        ctx,
      );
      expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
        'references/a.txt',
        'references/notes.md',
        'scripts/run.sh',
      ]);
      expect(bundle.skills[1].files).toBeUndefined();
      expect(bundle.warnings.join('\n')).toMatch(/references\/b\.txt/);
    } finally {
      otherSkill = { rawSkill: OTHER_SKILL, manifest: null };
    }
  });

  it('fills supporting files only with room a later selection leaves', async () => {
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([
          entry('references/plain-a.txt', PLAIN_A),
          entry('references/plain-b.txt', PLAIN_B),
        ]),
      ),
    ]);
    const { bundle } = await resolveCapabilityBundle(
      {
        ...selections,
        skillRefs: [
          ...selections.skillRefs,
          { sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID, skillName: OTHER_ID },
        ],
      },
      ctx,
    );
    expect(bundle.skills.map((skill) => skill.name)).toEqual([
      'deploy-helper',
      'other-helper',
    ]);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/notes.md',
      'references/plain-a.txt',
      'scripts/run.sh',
    ]);
    expect(bundle.warnings.join('\n')).toMatch(/references\/plain-b\.txt/);
  });

  it('charges only kept files, so rejected binaries leave room for text', async () => {
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([
          entry('assets/a.bin', BINARY_A),
          entry('assets/b.bin', BINARY_B),
          entry('references/guide.md', GUIDE),
        ]),
      ),
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/guide.md',
      'references/notes.md',
      'scripts/run.sh',
    ]);
  });

  it('counts only kept files against the per-skill file cap', async () => {
    const icons = Array.from({ length: 512 }, (_, index) =>
      entry(`assets/icon-${String(index).padStart(3, '0')}.png`, LOGO),
    );
    packageManifest = manifest([
      skillResource('skill', 'claude', ownEntries(icons)),
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/notes.md',
      'scripts/run.sh',
    ]);
    expect(bundle.warnings.join('\n')).toMatch(/and 509 more/);
  });

  it('sets aside every skill’s warning room before keeping files, up to 200 skills', async () => {
    const longName = (index: number, file: number): string =>
      `references/${'n'.repeat(180)}-${String(index)}-${String(file)}.txt`;
    manySkills = Array.from({ length: 199 }, (_, index) => {
      const raw = `---\nname: many-${String(index)}\ndescription: Many\n---\n\nUse it.\n`;
      const bytes = Buffer.from(raw, 'utf8');
      return {
        externalId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        name: `many-${String(index)}`,
        rawSkill: raw,
        contentHash: sha(bytes),
        packageLink: {
          package: {
            manifest: {
              ...manifest([
                skillResource(`many-${String(index)}`, 'claude', [
                  entry('SKILL.md', bytes),
                  ...Array.from({ length: 8 }, (_, file) =>
                    entry(longName(index, file), PLAIN_A),
                  ),
                ]),
              ]),
              pipelineContentHash: sha(bytes),
            },
          },
        },
      };
    });
    packageManifest = manifest([
      skillResource(
        'skill',
        'claude',
        ownEntries([
          entry('references/filler.txt', FILLER),
          entry('references/plain-a.txt', PLAIN_A),
          entry('references/plain-b.txt', PLAIN_B),
        ]),
      ),
    ]);
    try {
      const { bundle } = await resolveCapabilityBundle(
        {
          ...selections,
          skillRefs: [
            ...selections.skillRefs,
            ...manySkills.map((row) => ({
              sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
              skillName: row.externalId,
            })),
          ],
        },
        ctx,
      );
      expect(bundle.skills).toHaveLength(200);
      expect(bundle.provenance.unavailable).toHaveLength(200);
    } finally {
      manySkills = [];
    }
  });

  it('adds no diagnostics past the limit when skill bodies nearly fill the bundle', async () => {
    for (const bodyChars of [41_650, 41_400]) {
      manySkills = Array.from({ length: 199 }, (_, index) => {
        const raw = `---\nname: full-${String(index)}\ndescription: Full\n---\n\n${'x'.repeat(bodyChars)}\n`;
        const bytes = Buffer.from(raw, 'utf8');
        return {
          externalId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          name: `full-${String(index)}`,
          rawSkill: raw,
          contentHash: sha(bytes),
          packageLink: {
            package: {
              manifest: {
                ...manifest([
                  skillResource(`full-${String(index)}`, 'claude', [
                    entry('SKILL.md', bytes),
                    entry('references/blank.txt', NEWLINES),
                  ]),
                ]),
                pipelineContentHash: sha(bytes),
              },
            },
          },
        };
      });
      packageManifest = manifest([
        skillResource(
          'skill',
          'claude',
          ownEntries([entry('references/blank.txt', NEWLINES)]),
        ),
      ]);
      try {
        const { bundle } = await resolveCapabilityBundle(
          {
            ...selections,
            skillRefs: [
              ...selections.skillRefs,
              ...manySkills.map((row) => ({
                sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
                skillName: row.externalId,
              })),
            ],
          },
          ctx,
        );
        expect(bundle.skills).toHaveLength(200);
      } finally {
        manySkills = [];
      }
    }
  });

  it('keeps one of two twin files whose paths differ only in case', async () => {
    const codexTwin = skillResource('skill-codex', 'codex', [
      entry('SKILL.md', SKILL_BYTES),
      entry('scripts/run.sh', RUN_SH),
      entry('References/Notes.md', NOTES),
    ]);
    packageManifest = manifest([
      skillResource('skill', 'claude', ownEntries()),
      codexTwin,
    ]);
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].files?.map((file) => file.path)).toEqual([
      'references/notes.md',
      'scripts/run.sh',
    ]);
    expect(bundle.provenance.unavailable).toEqual([
      expect.objectContaining({ reason: 'partial', disposition: 'degraded' }),
    ]);
  });

  it('bundles SKILL.md alone for a skill shared without a package', async () => {
    packageManifest = null;
    const { bundle } = await resolveCapabilityBundle(selections, ctx);
    expect(bundle.skills[0].content).toBe(RAW_SKILL);
    expect(bundle.skills[0].files).toBeUndefined();
    expect(bundle.provenance.unavailable ?? []).toEqual([]);
  });
});
