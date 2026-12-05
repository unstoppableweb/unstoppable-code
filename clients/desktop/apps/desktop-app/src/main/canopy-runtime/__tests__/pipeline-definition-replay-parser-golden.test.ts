import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createPipelineDefinitionReplayStore,
  type PipelineDefinitionReplayLedger,
  type PipelineDefinitionReplayStore,
} from '@canopy/core-runtime/node/pipeline';
import {
  createPipelineDefinitionReplaySidecar,
  PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME,
  PipelineReplaySidecarInvalidError,
} from '../../pipelines/pipeline-replay-sidecar';
import {
  createWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
  WorkflowSealedStorageError,
  type WorkflowSealedStorage,
} from '../../pipeline-editor/workflow-sealed-storage';
import {
  assertWorkflowDataPathReadable,
  WorkflowChatScopeAccessError,
} from '../../pipeline-editor/workflow-scope-access';
import { getPipelineDefinitionReplaySidecarFilePath } from '../../lib/paths';

/*
 * CAN-5092 S1b: the receipts parser moved from a zod schema in Electron
 * main to a portable one in core-runtime. Over malformed ledgers it accepts
 * and rejects exactly what the old schema did, and keeps the same fields.
 * A read that fails for another reason now rejects the load and leaves the
 * file, where the old store renamed it to `.unreadable`.
 */

// The schema Electron main parsed the ledger with before CAN-5092.
const operation = z.enum([
  'core.pipeline.definition.upsert',
  'core.pipeline.definition.delete',
  'core.pipeline.definition.duplicate',
  'core.pipeline.definition.setEnabled',
  'core.pipeline.definition.import',
]);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().min(1).max(512);
const revisionSchema = z.number().int().min(0);
const OldLedgerSchema = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      operation,
      key: digestSchema,
      fingerprint: digestSchema,
      receipt: z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('definition'),
          definitionId: idSchema,
          revision: revisionSchema,
          enabled: z.boolean().optional(),
          sourceDefinitionId: idSchema.optional(),
          remoteVersion: z.string().max(256).optional(),
        }),
        z.object({
          kind: z.literal('enablement'),
          definitionId: idSchema,
          revision: revisionSchema,
          enabled: z.boolean(),
        }),
        z.object({
          kind: z.literal('result'),
          result: z.record(z.string(), z.unknown()),
        }),
      ]),
    }),
  ),
  expired: z.array(z.object({ operation, key: digestSchema })),
});

const digest = 'a'.repeat(64);
const upsert = 'core.pipeline.definition.upsert';
type Json = Record<string, unknown>;

const entry = (receipt: unknown, extra: Json = {}): Json => ({
  operation: upsert,
  key: digest,
  fingerprint: digest,
  receipt,
  ...extra,
});
const ledger = (
  entries: unknown,
  expired: unknown = [],
  extra: Json = {},
): Json => ({ version: 1, entries, expired, ...extra });
const definition = (fields: Json = {}): Json => ({
  kind: 'definition',
  definitionId: 'd1',
  revision: 1,
  ...fields,
});

const cases: readonly (readonly [string, unknown])[] = [
  ['an empty ledger', ledger([])],
  [
    'every receipt kind',
    ledger(
      [
        entry(
          definition({
            enabled: true,
            sourceDefinitionId: 's1',
            remoteVersion: 'v1',
          }),
        ),
        entry({
          kind: 'enablement',
          definitionId: 'd1',
          revision: 0,
          enabled: false,
        }),
        entry({ kind: 'result', result: { nested: { value: [1, null] } } }),
      ],
      [{ operation: 'core.pipeline.definition.import', key: digest }],
    ),
  ],
  [
    'the largest safe revision',
    ledger([entry(definition({ revision: 2 ** 53 - 1 }))]),
  ],
  [
    'an unsafe integer revision',
    ledger([entry(definition({ revision: 2 ** 53 }))]),
  ],
  ['a fractional revision', ledger([entry(definition({ revision: 1.5 }))])],
  ['a negative revision', ledger([entry(definition({ revision: -1 }))])],
  ['a string revision', ledger([entry(definition({ revision: '1' }))])],
  ['a null enabled', ledger([entry(definition({ enabled: null }))])],
  [
    'a null source id',
    ledger([entry(definition({ sourceDefinitionId: null }))]),
  ],
  [
    'a null remote version',
    ledger([entry(definition({ remoteVersion: null }))]),
  ],
  ['a ledger that is an array', [ledger([])]],
  ['an entry that is an array', ledger([[upsert, digest, digest]])],
  ['a receipt that is an array', ledger([entry([definition()])])],
  [
    'a result that is an array',
    ledger([entry({ kind: 'result', result: [1] })]),
  ],
  ['a null result', ledger([entry({ kind: 'result', result: null })])],
  ['an expired entry that is an array', ledger([], [[upsert, digest]])],
  ['a string version', { ...ledger([]), version: '1' }],
  ['version 2', { ...ledger([]), version: 2 }],
  ['entries as an object', ledger({})],
  ['a null expired list', ledger([], null)],
  ['a missing expired list', { version: 1, entries: [] }],
  [
    'an unknown operation',
    ledger([entry(definition(), { operation: 'core.other' })]),
  ],
  [
    'an uppercase digest',
    ledger([entry(definition(), { key: 'A'.repeat(64) })]),
  ],
  [
    'a short digest',
    ledger([entry(definition(), { fingerprint: 'a'.repeat(63) })]),
  ],
  ['a missing kind', ledger([entry({ definitionId: 'd1', revision: 1 })])],
  ['an unknown kind', ledger([entry(definition({ kind: 'other' }))])],
  [
    'an enablement without enabled',
    ledger([entry({ kind: 'enablement', definitionId: 'd1', revision: 1 })]),
  ],
  ['a non-boolean enabled', ledger([entry(definition({ enabled: 'yes' }))])],
  ['extra ledger fields', ledger([], [], { note: 'x' })],
  ['extra entry fields', ledger([entry(definition(), { note: 'x' })])],
  ['extra receipt fields', ledger([entry(definition({ note: 'x' }))])],
  [
    'extra expired fields',
    ledger([], [{ operation: upsert, key: digest, note: 'x' }]),
  ],
  ['an empty definition id', ledger([entry(definition({ definitionId: '' }))])],
  [
    'a 512-character id',
    ledger([entry(definition({ definitionId: 'i'.repeat(512) }))]),
  ],
  [
    'a 513-character id',
    ledger([entry(definition({ definitionId: 'i'.repeat(513) }))]),
  ],
  [
    'a 513-character source id',
    ledger([entry(definition({ sourceDefinitionId: 's'.repeat(513) }))]),
  ],
  [
    'a 256-character remote version',
    ledger([entry(definition({ remoteVersion: 'v'.repeat(256) }))]),
  ],
  [
    'a 257-character remote version',
    ledger([entry(definition({ remoteVersion: 'v'.repeat(257) }))]),
  ],
  ['a numeric definition id', ledger([entry(definition({ definitionId: 1 }))])],
];

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'replay-parser-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const storeAt = (file: string): PipelineDefinitionReplayStore =>
  createPipelineDefinitionReplayStore({
    filePath: () => file,
    write: (target, contents) => {
      writeFileSync(target, contents);
      return Promise.resolve();
    },
  });

describe('pipeline definition replay parser (CAN-5092 S1b)', () => {
  it.each(cases)('agrees with the old schema on %s', async (_name, value) => {
    const file = join(root, 'pipeline-definition-replays.json');
    writeFileSync(file, JSON.stringify(value));
    const old = OldLedgerSchema.safeParse(value);
    const loaded: PipelineDefinitionReplayLedger = await storeAt(file).load();
    expect(existsSync(`${file}.unreadable`)).toBe(!old.success);
    expect(loaded).toEqual(
      old.success
        ? { entries: old.data.entries, expired: old.data.expired }
        : { entries: [], expired: [] },
    );
  });

  it('rejects a load that cannot read the file and leaves it in place', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    mkdirSync(file);
    await expect(storeAt(file).load()).rejects.toThrow('EISDIR');
    expect(existsSync(`${file}.unreadable`)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it('keeps text that does not parse as unreadable', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    writeFileSync(file, '{');
    await expect(storeAt(file).load()).resolves.toEqual({
      entries: [],
      expired: [],
    });
    expect(readFileSync(`${file}.unreadable`, 'utf8')).toBe('{');
  });
});

describe('replay verification fields and encrypted sidecar (CAN-8244 phase 01h2)', () => {
  const checksum = `sha256:${'b'.repeat(64)}`;
  const otherChecksum = `sha256:${'c'.repeat(64)}`;
  const keyTwo = 'd'.repeat(64);

  function sealedStorageAt(dir: string): WorkflowSealedStorage {
    return createWorkflowSealedStorage({
      keysFilePath: join(dir, 'workflow-vault-keys-v1.bin'),
      encryption: {
        assertCanRead: () => undefined,
        assertCanWrite: () => undefined,
        encrypt: (plaintext) =>
          Buffer.from(
            `wrapped:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
            'utf8',
          ),
        decrypt: (ciphertext) => {
          const raw = ciphertext.toString('utf8');
          if (!raw.startsWith('wrapped:'))
            throw new Error('corrupt wrapped key');
          return Buffer.from(raw.slice('wrapped:'.length), 'base64').toString(
            'utf8',
          );
        },
      },
    });
  }

  function storeWithSidecar(
    dir: string,
    overrides: {
      write?: (target: string, contents: string) => Promise<void>;
      writeSidecar?: (target: string, data: Uint8Array) => Promise<void>;
    } = {},
  ): {
    file: string;
    sidecarFile: string;
    store: PipelineDefinitionReplayStore;
  } {
    const file = join(dir, 'pipeline-definition-replays.json');
    const sidecarFile = join(dir, PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME);
    const storage = sealedStorageAt(dir);
    const sidecar = createPipelineDefinitionReplaySidecar({
      filePath: () => sidecarFile,
      sealedStorage: () => storage,
      writeFile:
        overrides.writeSidecar ??
        ((target, data): Promise<void> => {
          writeFileSync(target, data);
          return Promise.resolve();
        }),
    });
    const store = createPipelineDefinitionReplayStore({
      filePath: () => file,
      write:
        overrides.write ??
        ((target, contents): Promise<void> => {
          writeFileSync(target, contents);
          return Promise.resolve();
        }),
      sidecar,
    });
    return { file, sidecarFile, store };
  }

  it('round-trips optional checksum, pinnedUntilPromoted, and enablement import metadata', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    const saved: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'wf-pinned',
            revision: 3,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
        {
          operation: 'core.pipeline.definition.import',
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'enablement',
            definitionId: 'wf-import',
            revision: 1,
            enabled: false,
            checksum: otherChecksum,
            sourceDefinitionId: 'shared:canopy-cloud:r1',
            remoteVersion: 'v2',
          },
        },
      ],
      expired: [],
    };
    const store = storeAt(file);
    await store.save(saved);
    await expect(store.load()).resolves.toEqual(saved);
  });

  it('seals sidecar metadata without plaintext leakage and restores checksum and pin after an older-build rewrite', async () => {
    const { file, sidecarFile, store } = storeWithSidecar(root);
    const saved: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'secret-workflow-id',
            revision: 2,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    await store.save(saved);

    const sidecarBytes = readFileSync(sidecarFile);
    expect(isWorkflowSealedEnvelope(sidecarBytes)).toBe(true);
    expect(sidecarBytes.toString('utf8')).not.toContain('secret-workflow-id');
    expect(sidecarBytes.toString('utf8')).not.toContain(checksum);
    expect(sidecarBytes.toString('utf8')).not.toContain(digest);

    // Simulate an older build parsing and rewriting pipeline-definition-replays.json
    // through OldLedgerSchema, which strips checksum and pinnedUntilPromoted.
    const olderRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderRewrite)}\n`);
    expect(readFileSync(file, 'utf8')).not.toContain(checksum);
    expect(readFileSync(file, 'utf8')).not.toContain('pinnedUntilPromoted');

    await expect(store.load()).resolves.toEqual(saved);
  });

  it('retains receipt keys without quarantining the ledger when one entry has a malformed checksum', async () => {
    const { file, store } = storeWithSidecar(root);
    await store.save({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-bad-checksum',
            revision: 1,
            checksum,
          },
          pinnedUntilPromoted: true,
        },
        {
          operation: upsert,
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-good',
            revision: 2,
            checksum: otherChecksum,
          },
        },
      ],
      expired: [],
    });

    // Corrupt only the first entry's checksum in plaintext JSON.
    writeFileSync(
      file,
      JSON.stringify(
        ledger([
          entry(definition({ definitionId: 'd-bad-checksum', checksum: '' }), {
            key: digest,
            pinnedUntilPromoted: true,
          }),
          entry(
            definition({
              definitionId: 'd-good',
              revision: 2,
              checksum: otherChecksum,
            }),
            { key: keyTwo },
          ),
        ]),
      ),
    );

    const loaded = await store.load();
    expect(existsSync(`${file}.unreadable`)).toBe(false);
    expect(loaded.entries).toEqual([
      {
        operation: upsert,
        key: digest,
        fingerprint: digest,
        receipt: {
          kind: 'definition',
          definitionId: 'd-bad-checksum',
          revision: 1,
        },
      },
      {
        operation: upsert,
        key: keyTwo,
        fingerprint: digest,
        receipt: {
          kind: 'definition',
          definitionId: 'd-good',
          revision: 2,
          checksum: otherChecksum,
        },
      },
    ]);
  });

  it('preserves committed pinned state across restarts when a JSON save fails after staging the sidecar', async () => {
    const initial: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const { store: writer } = storeWithSidecar(root);
    await writer.save(initial);

    // Next save attempts to unpin the receipt, stages the sidecar, fails on JSON
    // write, and also fails cleanup to simulate a crash right after JSON failure.
    let sidecarWrites = 0;
    const { store: failingStore } = storeWithSidecar(root, {
      writeSidecar: (target, data) => {
        sidecarWrites += 1;
        if (sidecarWrites > 1) return Promise.reject(new Error('crash'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
      write: () => Promise.reject(new Error('ENOSPC')),
    });
    await expect(
      failingStore.save({
        entries: [
          {
            operation: upsert,
            key: digest,
            fingerprint: digest,
            receipt: {
              kind: 'definition',
              definitionId: 'd-pinned',
              revision: 1,
              checksum,
              enabled: true,
            },
          },
        ],
        expired: [],
      }),
    ).rejects.toThrow('ENOSPC');

    // Restart selects the committed sidecar snapshot, keeping the receipt pinned.
    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual(initial);
  });

  it('selects the staged pending sidecar snapshot when a crash happens after JSON commit', async () => {
    const initial: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-pinned',
            revision: 1,
            checksum,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const nextLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-pinned',
            revision: 1,
            checksum,
          },
        },
        {
          operation: upsert,
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-second',
            revision: 1,
            checksum: otherChecksum,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const { store: initialStore } = storeWithSidecar(root);
    await initialStore.save(initial);

    // Stage pending sidecar and commit JSON, then fail sidecar finalization.
    let sidecarWrites = 0;
    const { store: crashAfterJson } = storeWithSidecar(root, {
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1)
          return Promise.reject(new Error('crash before finalize'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await crashAfterJson.save(nextLedger);
    expect(sidecarWrites).toBeGreaterThan(1);

    // Restart matches JSON's sidecarCommitToken to pending and compacts it.
    const { file, store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual(nextLedger);

    // A subsequent older-build rewrite stripping sidecarCommitToken still sees
    // the compacted committed snapshot.
    const olderRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderRewrite)}\n`);
    const { store: afterDowngrade } = storeWithSidecar(root);
    await expect(afterDowngrade.load()).resolves.toEqual(nextLedger);
  });

  it('commits metadata-only pin changes atomically so an immediate downgrade preserves the pin', async () => {
    const baseEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      operation: upsert,
      key: digest,
      fingerprint: digest,
      receipt: {
        kind: 'definition',
        definitionId: 'd-pin-upgrade',
        revision: 1,
        checksum,
        enabled: true,
      },
    };
    const unpinned: PipelineDefinitionReplayLedger = {
      entries: [baseEntry],
      expired: [],
    };
    const pinned: PipelineDefinitionReplayLedger = {
      entries: [{ ...baseEntry, pinnedUntilPromoted: true }],
      expired: [],
    };
    const { file, store } = storeWithSidecar(root);
    await store.save(unpinned);

    // Metadata-only pin upgrade (same version-1 projection) commits the sidecar
    // directly with no pending snapshot.
    await store.save(pinned);

    // Immediate older-build rewrite stripping sidecarCommitToken, checksum, and
    // pinnedUntilPromoted before any reload still preserves the promotion pin.
    const olderRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderRewrite)}\n`);
    const { store: reupgraded } = storeWithSidecar(root);
    await expect(reupgraded.load()).resolves.toEqual(pinned);
  });

  it('preserves checksum and pin when a downgrade rewrites JSON after commit before first reload', async () => {
    const committedNew: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-crash-downgrade',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    let sidecarWrites = 0;
    const { file, store: crashAfterJson } = storeWithSidecar(root, {
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1)
          return Promise.reject(new Error('crash before finalize'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await crashAfterJson.save(committedNew);

    // Older build rewrites JSON immediately (stripping sidecarCommitToken,
    // checksum, and pinnedUntilPromoted) before the new build ever reloads.
    const olderRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderRewrite)}\n`);
    expect(readFileSync(file, 'utf8')).not.toContain('sidecarCommitToken');
    expect(readFileSync(file, 'utf8')).not.toContain(checksum);

    const { store: reupgraded } = storeWithSidecar(root);
    await expect(reupgraded.load()).resolves.toEqual(committedNew);
  });

  it('preserves a newly committed pinned receipt if a downgrade evicts it to expired before first reload', async () => {
    const committedNew: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-crash-downgrade-evicted',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    let sidecarWrites = 0;
    const { file, store: crashAfterJson } = storeWithSidecar(root, {
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1)
          return Promise.reject(new Error('crash before finalize'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await crashAfterJson.save(committedNew);

    // Older build evicts the pinned entry into expired before reload.
    writeFileSync(
      file,
      `${JSON.stringify(ledger([], [{ operation: upsert, key: digest }]))}\n`,
    );

    const { store: reupgraded } = storeWithSidecar(root);
    await expect(reupgraded.load()).resolves.toEqual(committedNew);
  });

  it('does not promote a failed JSON write for a previously expired key', async () => {
    const { file, store: initialStore } = storeWithSidecar(root);
    const expiredLedger: PipelineDefinitionReplayLedger = {
      entries: [],
      expired: [{ operation: upsert, key: digest }],
    };
    await initialStore.save(expiredLedger);

    // Stage reviving the expired key, fail JSON write and cleanup.
    let sidecarWrites = 0;
    const { store: failingRevive } = storeWithSidecar(root, {
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1) return Promise.reject(new Error('crash'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
      write: (): Promise<void> => Promise.reject(new Error('ENOSPC')),
    });
    await expect(
      failingRevive.save({
        entries: [
          {
            operation: upsert,
            key: digest,
            fingerprint: digest,
            receipt: {
              kind: 'definition',
              definitionId: 'd-revive-failed',
              revision: 1,
              checksum,
            },
            pinnedUntilPromoted: true,
          },
        ],
        expired: [],
      }),
    ).rejects.toThrow('ENOSPC');

    // JSON still has only the pre-existing expired marker.
    expect(
      OldLedgerSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).expired,
    ).toEqual([{ operation: upsert, key: digest }]);
    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual(expiredLedger);
  });

  it('restores authenticated pinned receipts evicted to expired by an older build', async () => {
    const { file, store } = storeWithSidecar(root);
    const pinnedEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      operation: upsert,
      key: digest,
      fingerprint: digest,
      receipt: {
        kind: 'definition',
        definitionId: 'wf-pinned-evicted',
        revision: 1,
        checksum,
        enabled: true,
      },
      pinnedUntilPromoted: true,
    };
    await store.save({ entries: [pinnedEntry], expired: [] });

    // Simulate an older build evicting the pinned receipt into `expired`.
    writeFileSync(
      file,
      `${JSON.stringify(ledger([], [{ operation: upsert, key: digest }]))}\n`,
    );

    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual({
      entries: [pinnedEntry],
      expired: [],
    });
  });

  it('leaves genuine pre-upgrade legacy receipts without checksum and strips forged or mismatched plaintext fields', async () => {
    const { file, store } = storeWithSidecar(root);

    // Genuine legacy receipt with no sidecar file on disk.
    writeFileSync(
      file,
      JSON.stringify(ledger([entry(definition({ enabled: true }))])),
    );
    const legacy = await store.load();
    expect(legacy.entries[0]?.receipt).toEqual({
      kind: 'definition',
      definitionId: 'd1',
      revision: 1,
      enabled: true,
    });

    // Forged checksum + pin in plaintext JSON when no sidecar entry exists.
    writeFileSync(
      file,
      JSON.stringify(
        ledger([
          entry(definition({ checksum, enabled: true }), {
            pinnedUntilPromoted: true,
          }),
        ]),
      ),
    );
    const forged = await store.load();
    expect(forged.entries[0]?.receipt).toEqual({
      kind: 'definition',
      definitionId: 'd1',
      revision: 1,
      enabled: true,
    });
    expect(forged.entries[0]?.pinnedUntilPromoted).toBeUndefined();

    // Save a legitimate entry, then tamper with plaintext revision and checksum.
    await store.save({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd1',
            revision: 1,
            checksum,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    });
    writeFileSync(
      file,
      JSON.stringify(
        ledger([
          entry(definition({ revision: 1, checksum: otherChecksum }), {
            pinnedUntilPromoted: true,
          }),
        ]),
      ),
    );
    const tampered = await store.load();
    expect(tampered.entries[0]?.receipt).toEqual({
      kind: 'definition',
      definitionId: 'd1',
      revision: 1,
    });
    expect(tampered.entries[0]?.pinnedUntilPromoted).toBeUndefined();

    // Tampering kind from 'definition' to 'enablement' (to force resumeEnablement)
    // or changing enabled in plaintext JSON also strips verification.
    await store.save({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd1',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    });
    writeFileSync(
      file,
      JSON.stringify(
        ledger([
          entry({
            kind: 'enablement',
            definitionId: 'd1',
            revision: 1,
            enabled: true,
            checksum,
          }),
        ]),
      ),
    );
    const tamperedKind = await store.load();
    expect(tamperedKind.entries[0]?.receipt).toEqual({
      kind: 'enablement',
      definitionId: 'd1',
      revision: 1,
      enabled: true,
    });
    expect(tamperedKind.entries[0]?.pinnedUntilPromoted).toBeUndefined();
  });

  it('fails closed when the encrypted sidecar is tampered with', async () => {
    const { sidecarFile, store } = storeWithSidecar(root);
    await store.save({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd1',
            revision: 1,
            checksum,
          },
        },
      ],
      expired: [],
    });
    const bytes = readFileSync(sidecarFile);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(sidecarFile, bytes);

    await expect(store.load()).rejects.toBeInstanceOf(
      WorkflowSealedStorageError,
    );
  });

  it('fails closed when a sealed sidecar payload has an invalid schema or duplicate keys', async () => {
    const sidecarFile = join(root, PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME);
    const storage = sealedStorageAt(root);
    const sidecar = createPipelineDefinitionReplaySidecar({
      filePath: () => sidecarFile,
      sealedStorage: () => storage,
      writeFile: (target, data) => {
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    const duplicate = await storage.seal(
      'metadata',
      {
        purpose: 'pipeline-definition-replay-sidecar',
        fileName: PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME,
      },
      JSON.stringify({
        version: 1,
        entries: [
          {
            operation: upsert,
            key: digest,
            fingerprint: digest,
            receiptKind: 'definition',
            definitionId: 'd1',
            revision: 1,
            checksum,
          },
          {
            operation: upsert,
            key: digest,
            fingerprint: digest,
            receiptKind: 'definition',
            definitionId: 'd1',
            revision: 1,
            checksum,
          },
        ],
      }),
    );
    writeFileSync(sidecarFile, duplicate);
    await expect(sidecar.load()).rejects.toBeInstanceOf(
      PipelineReplaySidecarInvalidError,
    );
  });

  it('verifies metadata-key availability in prepareWrite for checksummed writes and writes a stripped fallback marker when staging fails after commit', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    const sidecarFile = join(root, PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME);

    // 1. Missing sidecar + unavailable secure storage fails prepareWrite on import/upsert/duplicate
    // without touching secure storage on delete/setEnabled.
    const unavailableStorage = createWorkflowSealedStorage({
      keysFilePath: join(root, 'unavailable-vault-keys.bin'),
      encryption: {
        assertCanRead: (): void => {
          throw new Error('keychain locked');
        },
        assertCanWrite: (): void => {
          throw new Error('keychain locked');
        },
        encrypt: (): Buffer => {
          throw new Error('keychain locked');
        },
        decrypt: (): string => {
          throw new Error('keychain locked');
        },
      },
    });
    const unavailableSidecar = createPipelineDefinitionReplaySidecar({
      filePath: () => sidecarFile,
      sealedStorage: () => unavailableStorage,
      writeFile: (target, data) => {
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    const unavailableStore = createPipelineDefinitionReplayStore({
      filePath: () => file,
      write: (target, contents) => {
        writeFileSync(target, contents, 'utf8');
        return Promise.resolve();
      },
      sidecar: unavailableSidecar,
    });
    await expect(unavailableStore.load()).resolves.toEqual({
      entries: [],
      expired: [],
    });
    await expect(
      unavailableStore.prepareWrite?.('core.pipeline.definition.import'),
    ).rejects.toBeInstanceOf(WorkflowSealedStorageError);
    await expect(
      unavailableStore.prepareWrite?.('core.pipeline.definition.delete'),
    ).resolves.toBeUndefined();

    // 2. When sidecar staging fails after an earlier entry already committed,
    // persistFallbackMarkerOnSidecarFailure writes the new entry without checksum
    // while keeping the earlier entry authenticated in the sidecar.
    const committedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-committed',
            revision: 1,
            checksum,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const { store: seedStore } = storeWithSidecar(root);
    await seedStore.save(committedLedger);

    const nextEntry = {
      operation: 'core.pipeline.definition.import' as const,
      key: keyTwo,
      fingerprint: digest,
      receipt: {
        kind: 'definition' as const,
        definitionId: 'd-curated-1',
        revision: 1,
        checksum: otherChecksum,
        enabled: true,
        sourceDefinitionId: 'curated:example',
        remoteVersion: 'v1',
      },
    };
    const { store: stagingFailStore } = storeWithSidecar(root, {
      writeSidecar: () => Promise.reject(new Error('sidecar write failed')),
    });
    await stagingFailStore.load();
    await expect(
      stagingFailStore.save(
        {
          entries: [...committedLedger.entries, nextEntry],
          expired: [],
        },
        { persistFallbackMarkerOnSidecarFailure: true },
      ),
    ).rejects.toThrow('sidecar write failed');

    // Restart preserves the earlier pinned/verified entry AND keeps the new import
    // entry without checksum so replay fails closed instead of re-importing.
    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual({
      entries: [
        committedLedger.entries[0],
        {
          operation: 'core.pipeline.definition.import',
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-curated-1',
            revision: 1,
            enabled: true,
            sourceDefinitionId: 'curated:example',
            remoteVersion: 'v1',
          },
        },
      ],
      expired: [],
    });
  });

  it('preserves acknowledged receipt metadata when a metadata-only unpin fails after an uncompacted sidecar save', async () => {
    const firstLedger: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-first',
            revision: 1,
            checksum,
          },
        },
      ],
      expired: [],
    };
    const acknowledgedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        firstLedger.entries[0],
        {
          operation: upsert,
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-second-pinned',
            revision: 1,
            checksum: otherChecksum,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const unpinnedLedger: PipelineDefinitionReplayLedger = {
      entries: [
        firstLedger.entries[0],
        {
          operation: upsert,
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-second-pinned',
            revision: 1,
            checksum: otherChecksum,
          },
        },
      ],
      expired: [],
    };

    const { store: seedStore } = storeWithSidecar(root);
    await seedStore.save(firstLedger);

    // Second save stages pending sidecar + commits JSON, then fails compaction
    // so the sidecar on disk still holds { committed: first, pending: second }.
    // Next, a metadata-only unpin runs on the same store and fails its sidecar write.
    let sidecarWriteCount = 0;
    const { store: uncompactedStore } = storeWithSidecar(root, {
      writeSidecar: (target, data): Promise<void> => {
        sidecarWriteCount += 1;
        if (sidecarWriteCount === 1) {
          writeFileSync(target, data);
          return Promise.resolve();
        }
        return Promise.reject(new Error('sidecar write failed'));
      },
    });
    await uncompactedStore.load();
    await uncompactedStore.save(acknowledgedLedger);
    await expect(uncompactedStore.save(unpinnedLedger)).rejects.toThrow(
      'sidecar write failed',
    );

    // Restart must still match JSON's preserved sidecarCommitToken to pending
    // and recover d-second-pinned with its checksum and pin intact.
    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual(acknowledgedLedger);
  });

  it('preserves a committed removal-only unpin across downgrade and restores an interrupted unpin even if an older build evicts it', async () => {
    const initial: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-pinned-evicted',
            revision: 1,
            checksum,
          },
          pinnedUntilPromoted: true,
        },
        {
          operation: upsert,
          key: keyTwo,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-retained',
            revision: 1,
            checksum: otherChecksum,
          },
        },
      ],
      expired: [],
    };
    const afterUnpinEviction: PipelineDefinitionReplayLedger = {
      entries: [initial.entries[1]],
      expired: [{ operation: upsert, key: digest }],
    };

    const { file, store: seedStore } = storeWithSidecar(root);
    await seedStore.save(initial);

    // 1. Interrupted unpin: sidecar commit fails (and JSON restore is skipped
    // to simulate crash), then an older build independently evicts the pinned
    // entry into expired and strips sidecarCommitToken.
    let jsonWrites = 0;
    const { store: interruptedUnpin } = storeWithSidecar(root, {
      write: (target, contents): Promise<void> => {
        jsonWrites += 1;
        if (jsonWrites === 1) {
          writeFileSync(target, contents, 'utf8');
          return Promise.resolve();
        }
        return Promise.reject(new Error('crash during rollback'));
      },
      writeSidecar: () =>
        Promise.reject(new Error('crash before sidecar commit')),
    });
    await interruptedUnpin.load();
    await expect(interruptedUnpin.save(afterUnpinEviction)).rejects.toThrow(
      'crash before sidecar commit',
    );
    const olderEvictedRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderEvictedRewrite)}\n`, 'utf8');

    // Upgrade must NOT mistake the older build's expiry marker for a committed
    // unpin: the authenticated pinned receipt is restored and un-expired.
    const { store: afterInterrupted } = storeWithSidecar(root);
    const restoredAfterInterrupt = await afterInterrupted.load();
    expect(restoredAfterInterrupt.expired).toEqual([]);
    expect(restoredAfterInterrupt.entries).toEqual([
      initial.entries[1],
      initial.entries[0],
    ]);

    // 2. Once the removal-only unpin commits atomically to the sidecar, an
    // older build rewriting JSON and stripping sidecarCommitToken keeps the
    // receipt unpinned and expired.
    await afterInterrupted.save(afterUnpinEviction);
    const olderCommittedRewrite = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    writeFileSync(file, `${JSON.stringify(olderCommittedRewrite)}\n`, 'utf8');

    const { store: afterCommitted } = storeWithSidecar(root);
    await expect(afterCommitted.load()).resolves.toEqual(afterUnpinEviction);
  });

  it('does not commit a failed legacy receipt recovery when JSON write fails on a tokenless ledger', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    const legacyEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      operation: upsert,
      key: digest,
      fingerprint: digest,
      receipt: {
        kind: 'definition',
        definitionId: 'd-legacy',
        revision: 1,
      },
    };
    writeFileSync(
      file,
      `${JSON.stringify({ version: 1, entries: [legacyEntry], expired: [] })}\n`,
      'utf8',
    );

    const upgradedEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      ...legacyEntry,
      receipt: {
        kind: 'definition',
        definitionId: 'd-legacy',
        revision: 1,
        checksum,
      },
      pinnedUntilPromoted: true,
    };

    // 1. Metadata-only recovery (same version-1 projection): JSON write fails
    // before sidecar replacement; restart must keep the legacy entry unverified.
    const { store: failingSolo } = storeWithSidecar(root, {
      write: () => Promise.reject(new Error('ENOSPC')),
    });
    await failingSolo.load();
    await expect(
      failingSolo.save({ entries: [upgradedEntry], expired: [] }),
    ).rejects.toThrow('ENOSPC');

    const { store: afterSoloFail } = storeWithSidecar(root);
    await expect(afterSoloFail.load()).resolves.toEqual({
      entries: [legacyEntry],
      expired: [],
    });

    // 2. Combined recovery (upgrading legacyEntry + adding a new entry): JSON
    // write fails and cleanup crashes; restart must NOT let unchanged legacyEntry
    // in tokenless JSON satisfy fallback recovery.
    let sidecarWrites = 0;
    const { store: failingCombined } = storeWithSidecar(root, {
      write: () => Promise.reject(new Error('ENOSPC')),
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1) return Promise.reject(new Error('crash'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await failingCombined.load();
    await expect(
      failingCombined.save({
        entries: [
          upgradedEntry,
          {
            operation: upsert,
            key: keyTwo,
            fingerprint: digest,
            receipt: {
              kind: 'definition',
              definitionId: 'd-new',
              revision: 1,
              checksum: otherChecksum,
            },
          },
        ],
        expired: [],
      }),
    ).rejects.toThrow('ENOSPC');

    const { store: afterCombinedFail } = storeWithSidecar(root);
    await expect(afterCombinedFail.load()).resolves.toEqual({
      entries: [legacyEntry],
      expired: [],
    });
  });

  it('does not restore a failed recovery when an older build later evicts the original live receipt', async () => {
    const file = join(root, 'pipeline-definition-replays.json');
    const legacyEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      operation: upsert,
      key: digest,
      fingerprint: digest,
      receipt: {
        kind: 'definition',
        definitionId: 'd-legacy',
        revision: 1,
      },
    };
    const replacementEntry: PipelineDefinitionReplayLedger['entries'][number] =
      {
        operation: upsert,
        key: digest,
        fingerprint: digest,
        receipt: {
          kind: 'definition',
          definitionId: 'd-legacy',
          revision: 2,
          checksum,
        },
        pinnedUntilPromoted: true,
      };

    // 1. Different-revision replacement fails JSON write and cleanup crashes;
    // an older build then evicts the original live receipt into expired.
    writeFileSync(
      file,
      `${JSON.stringify({ version: 1, entries: [legacyEntry], expired: [] })}\n`,
      'utf8',
    );
    let sidecarWrites = 0;
    const { store: failingReplace } = storeWithSidecar(root, {
      write: () => Promise.reject(new Error('ENOSPC')),
      writeSidecar: (target, data): Promise<void> => {
        sidecarWrites += 1;
        if (sidecarWrites > 1) return Promise.reject(new Error('crash'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await failingReplace.load();
    await expect(
      failingReplace.save({ entries: [replacementEntry], expired: [] }),
    ).rejects.toThrow('ENOSPC');

    // Older build evicts the original live key and writes a tokenless ledger.
    writeFileSync(
      file,
      `${JSON.stringify({
        version: 1,
        entries: [],
        expired: [{ operation: upsert, key: digest }],
      })}\n`,
      'utf8',
    );
    const { store: afterReplaceEvict } = storeWithSidecar(root);
    await expect(afterReplaceEvict.load()).resolves.toEqual({
      entries: [],
      expired: [{ operation: upsert, key: digest }],
    });

    // 2. Same-identity legacy upgrade combined with a new entry fails JSON
    // write and cleanup crashes; older build then evicts the original key.
    writeFileSync(
      file,
      `${JSON.stringify({ version: 1, entries: [legacyEntry], expired: [] })}\n`,
      'utf8',
    );
    const upgradedEntry: PipelineDefinitionReplayLedger['entries'][number] = {
      ...legacyEntry,
      receipt: {
        kind: 'definition',
        definitionId: 'd-legacy',
        revision: 1,
        checksum,
      },
      pinnedUntilPromoted: true,
    };
    let combinedSidecarWrites = 0;
    const { store: failingCombined } = storeWithSidecar(root, {
      write: () => Promise.reject(new Error('ENOSPC')),
      writeSidecar: (target, data): Promise<void> => {
        combinedSidecarWrites += 1;
        if (combinedSidecarWrites > 1)
          return Promise.reject(new Error('crash'));
        writeFileSync(target, data);
        return Promise.resolve();
      },
    });
    await failingCombined.load();
    await expect(
      failingCombined.save({
        entries: [
          upgradedEntry,
          {
            operation: upsert,
            key: keyTwo,
            fingerprint: digest,
            receipt: {
              kind: 'definition',
              definitionId: 'd-new',
              revision: 1,
              checksum: otherChecksum,
            },
          },
        ],
        expired: [],
      }),
    ).rejects.toThrow('ENOSPC');

    writeFileSync(
      file,
      `${JSON.stringify({
        version: 1,
        entries: [],
        expired: [{ operation: upsert, key: digest }],
      })}\n`,
      'utf8',
    );
    const { store: afterCombinedEvict } = storeWithSidecar(root);
    await expect(afterCombinedEvict.load()).resolves.toEqual({
      entries: [],
      expired: [{ operation: upsert, key: digest }],
    });
  });

  it('commits revived expired pins atomically so downgrade re-eviction preserves them and sidecar failure rolls back', async () => {
    const { file, store: initialStore } = storeWithSidecar(root);
    const expiredLedger: PipelineDefinitionReplayLedger = {
      entries: [],
      expired: [{ operation: upsert, key: digest }],
    };
    await initialStore.save(expiredLedger);

    const revivedPinned: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-revived-pinned',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };

    // 1. If sidecar commit fails when reviving an expired key, save() must
    // reject (never report success with an unfinalized pin) and roll JSON back.
    const { store: failingSidecar } = storeWithSidecar(root, {
      writeSidecar: (): Promise<void> =>
        Promise.reject(new Error('sidecar-io-error')),
    });
    await failingSidecar.load();
    await expect(failingSidecar.save(revivedPinned)).rejects.toThrow(
      'sidecar-io-error',
    );
    const { store: afterSidecarFail } = storeWithSidecar(root);
    await expect(afterSidecarFail.load()).resolves.toEqual(expiredLedger);

    // 2. Once revival succeeds, the committed sidecar holds the pin directly,
    // so an older build stripping tokens and re-evicting the key back into
    // expired still restores the pinned entry on upgrade.
    const { store: committingStore } = storeWithSidecar(root);
    await committingStore.load();
    await committingStore.save(revivedPinned);

    writeFileSync(
      file,
      `${JSON.stringify(ledger([], [{ operation: upsert, key: digest }]))}\n`,
      'utf8',
    );
    const { store: afterDowngradeEvict } = storeWithSidecar(root);
    await expect(afterDowngradeEvict.load()).resolves.toEqual(revivedPinned);
  });

  it('preserves authenticated checksum when an older build settles an upsert enablement receipt into a definition receipt', async () => {
    const { file, store: initialStore } = storeWithSidecar(root);
    await initialStore.save({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'enablement',
            definitionId: 'd-enablement-downgrade',
            revision: 1,
            enabled: false,
            checksum,
          },
        },
      ],
      expired: [],
    });

    // Older build reads the version-1 ledger through OldLedgerSchema, retries
    // the upsert key, completes enablement, and settles kind: definition.
    const baselineLoaded = OldLedgerSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    expect(baselineLoaded.entries[0]?.receipt.kind).toBe('enablement');
    const baselineSettled = OldLedgerSchema.parse({
      version: 1,
      entries: baselineLoaded.entries.map((item) => ({
        ...item,
        receipt: {
          kind: 'definition' as const,
          definitionId:
            item.receipt.kind === 'enablement' ? item.receipt.definitionId : '',
          revision:
            item.receipt.kind === 'enablement' ? item.receipt.revision : 0,
          enabled:
            item.receipt.kind === 'enablement' ? item.receipt.enabled : false,
        },
      })),
      expired: baselineLoaded.expired,
    });
    writeFileSync(file, `${JSON.stringify(baselineSettled)}\n`, 'utf8');

    const { store: reupgraded } = storeWithSidecar(root);
    await expect(reupgraded.load()).resolves.toEqual({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-enablement-downgrade',
            revision: 1,
            enabled: false,
            checksum,
          },
        },
      ],
      expired: [],
    });

    // A mismatched enabled boolean must still strip verification.
    const mismatched = OldLedgerSchema.parse({
      version: 1,
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-enablement-downgrade',
            revision: 1,
            enabled: true,
          },
        },
      ],
      expired: [],
    });
    writeFileSync(file, `${JSON.stringify(mismatched)}\n`, 'utf8');
    const { store: mismatchedEnabled } = storeWithSidecar(root);
    await expect(mismatchedEnabled.load()).resolves.toEqual({
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-enablement-downgrade',
            revision: 1,
            enabled: true,
          },
        },
      ],
      expired: [],
    });
  });

  it('rolls back JSON when a checksum-only recovery update fails to save the sidecar', async () => {
    const initialPinned: PipelineDefinitionReplayLedger = {
      entries: [
        {
          operation: upsert,
          key: digest,
          fingerprint: digest,
          receipt: {
            kind: 'definition',
            definitionId: 'd-checksum-rollback',
            revision: 1,
            checksum,
            enabled: true,
          },
          pinnedUntilPromoted: true,
        },
      ],
      expired: [],
    };
    const { store: initialStore } = storeWithSidecar(root);
    await initialStore.save(initialPinned);

    const { store: failingChecksumUpdate } = storeWithSidecar(root, {
      writeSidecar: (): Promise<void> =>
        Promise.reject(new Error('sidecar-write-failed')),
    });
    await failingChecksumUpdate.load();
    await expect(
      failingChecksumUpdate.save({
        entries: [
          {
            operation: upsert,
            key: digest,
            fingerprint: digest,
            receipt: {
              kind: 'definition',
              definitionId: 'd-checksum-rollback',
              revision: 1,
              checksum: otherChecksum,
              enabled: true,
            },
            pinnedUntilPromoted: true,
          },
        ],
        expired: [],
      }),
    ).rejects.toThrow('sidecar-write-failed');

    // Restart must retain the original committed checksum and promotion pin.
    const { store: restarted } = storeWithSidecar(root);
    await expect(restarted.load()).resolves.toEqual(initialPinned);
  });

  it('refuses reading the replay sidecar path through workflow data path authorization', async () => {
    await expect(
      assertWorkflowDataPathReadable(
        getPipelineDefinitionReplaySidecarFilePath(),
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
  });
});
