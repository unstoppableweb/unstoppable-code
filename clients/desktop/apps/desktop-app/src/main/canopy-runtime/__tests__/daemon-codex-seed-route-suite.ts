/**
 * CAN-9909 P4a seed golden: Electron main publishes Codex reconstruction
 * seeds on core-daemon, their single writer, as the launching desktop's
 * proven peer on macOS, Linux and Windows. It sends bounded JSON items, never
 * a path or file text, and has no file fallback. A transferred session's
 * seed is rebuilt from its rollouts within the publish caps.
 */
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as SeedRoute from '../daemon-codex-seed-route';

const SEED_ID = 'c'.repeat(64);
const ITEMS = [{ type: 'message', role: 'user', content: [] }];

async function route(
  options: {
    readonly platform?: 'darwin' | 'linux' | 'win32' | null;
    readonly latched?: boolean;
    readonly sameRoot?: boolean;
    readonly answer?: () => Promise<unknown>;
  } = {},
): Promise<{
  readonly publish: SeedRoute.DaemonCodexSeedPublish;
  readonly sent: unknown[];
}> {
  const { createDaemonCodexSeedRoute } =
    await import('../daemon-codex-seed-route');
  const sent: unknown[] = [];
  const publish = createDaemonCodexSeedRoute({
    platform: options.platform === undefined ? 'darwin' : options.platform,
    reachable: () => options.latched !== true,
    daemonDataRoot: () => Promise.resolve('/data/canopy'),
    sameDataRoot: () => Promise.resolve(options.sameRoot !== false),
    send: (params) => {
      sent.push({ name: 'core.agent.codexReconstructionSeed.publish', params });
      return options.answer?.() ?? Promise.resolve({ seedId: SEED_ID });
    },
  });
  return { publish, sent };
}

export function registerDaemonCodexSeedRouteSuite(): void {
  describe('Codex reconstruction seeds on core-daemon (CAN-9909 P4a)', () => {
    it('routes the publish on every desktop platform, Windows included', async () => {
      const { DAEMON_CODEX_SEED_PLATFORMS } =
        await import('../daemon-codex-seed-route');
      expect(DAEMON_CODEX_SEED_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const { publish, sent } = await route({ platform });
        await expect(publish(ITEMS)).resolves.toBe(SEED_ID);
        expect(sent).toEqual([
          {
            name: 'core.agent.codexReconstructionSeed.publish',
            params: { items: ITEMS },
          },
        ]);
      }
    });

    it('refuses before any send: unknown platform, latched daemon, other data root, empty or oversized seed', async () => {
      const { CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS: max } =
        await import('@canopy/protocol/canopy-core');
      const oversized = Array.from({ length: max + 1 }, () => 'x');
      for (const [options, items, kind] of [
        [{ platform: null }, ITEMS, 'capability_unavailable'],
        [{ latched: true }, ITEMS, 'unavailable'],
        [{ sameRoot: false }, ITEMS, 'unavailable'],
        [{}, [], 'invalid_argument'],
        [{}, oversized, 'invalid_argument'],
      ] as const) {
        const { publish, sent } = await route(options);
        // Typed, never a bare Error: callers keep a stable failure kind.
        await expect(publish(items)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: { kind },
        });
        expect(sent).toEqual([]);
      }
    });

    it('sends large Codex history items whole and refuses a seed over the import byte budget before any send', async () => {
      const { CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES: maxBytes } =
        await import('@canopy/protocol/canopy-core');
      const { MAX_IMPORT_TRANSCRIPT_BYTES } =
        await import('../../external-projects/chat-projection');
      // A rollout import admits is never refused for its size.
      expect(maxBytes).toBe(MAX_IMPORT_TRANSCRIPT_BYTES);
      // Each item is past the 32 KiB a generic protocol JSON value admits.
      const large = [
        { type: 'message', role: 'user', content: [] },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: 'x'.repeat(40_000),
        },
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${'A'.repeat(200_000)}`,
            },
          ],
        },
      ];
      const accepted = await route();
      await expect(accepted.publish(large)).resolves.toBe(SEED_ID);
      expect(accepted.sent).toEqual([
        {
          name: 'core.agent.codexReconstructionSeed.publish',
          params: { items: large },
        },
      ]);
      // Two items within the budget alone, over it together.
      const half = 'y'.repeat(maxBytes / 2);
      const refused = await route();
      await expect(refused.publish([half, half])).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(refused.sent).toEqual([]);
      // Nesting up to what Codex's own JSON reader takes (serde_json, 128).
      const nested = (depth: number): unknown => {
        let value: unknown = 'leaf';
        for (let level = 0; level < depth; level += 1) value = { v: value };
        return value;
      };
      const deep = await route();
      await expect(deep.publish([nested(120)])).resolves.toBe(SEED_ID);
      await expect(deep.publish([nested(200)])).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(deep.sent).toHaveLength(1);
    });

    it('surfaces a daemon refusal and types an unreadable answer as unavailable', async () => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const refusal = new CanopyOperationError({
        kind: 'permission_denied',
        message: 'seed write refused',
        retry: { kind: 'never' },
      });
      const refused = await route({ answer: () => Promise.reject(refusal) });
      await expect(refused.publish(ITEMS)).rejects.toBe(refusal);
      const unavailable = {
        name: 'CanopyOperationError',
        payload: {
          kind: 'unavailable',
          code: 'core.agent.codexReconstructionSeed.unavailable',
        },
      };
      // Anything else the send throws, or a reply that is not a seed id.
      const unreadable = await route({
        answer: () => Promise.reject(new Error('invalid result')),
      });
      await expect(unreadable.publish(ITEMS)).rejects.toMatchObject(
        unavailable,
      );
      const garbled = await route({
        answer: () => Promise.resolve({ seedId: '../seed' }),
      });
      await expect(garbled.publish(ITEMS)).rejects.toMatchObject(unavailable);
    });

    it('rebuilds an imported seed within the publish caps, bounding the raw rollouts before the read and the items during it', async () => {
      const {
        CODEX_ROLLOUT_SEED_LIMITS: limits,
        readCodexRolloutSeedItemsWithin,
      } = await import('@canopy/execution-engine/node/codex-runtime');
      const record = (type: string, payload: unknown): string =>
        `${JSON.stringify({ timestamp: '2026-12-16T00:00:00Z', type, payload })}\n`;
      const message = (text: string): unknown => ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      });
      const dir = await mkdtemp(join(tmpdir(), 'codex-seed-rollout-'));
      try {
        // A seed of exactly the byte cap from a rollout over it (wrappers and
        // a discarded event record) is kept; one byte more is refused.
        const frame = JSON.stringify([message('')]).length;
        const exact = message('z'.repeat(limits.maxSeedBytes - frame));
        const underCap = join(dir, 'under-cap.jsonl');
        await writeFile(
          underCap,
          record('session_meta', { id: 't1' }) +
            record('event_msg', { message: 'e'.repeat(1024 * 1024) }) +
            record('response_item', exact),
        );
        const kept = await readCodexRolloutSeedItemsWithin([underCap], limits);
        expect(kept).toEqual([exact]);
        expect(Buffer.byteLength(JSON.stringify(kept))).toBe(
          limits.maxSeedBytes,
        );
        const overCap = join(dir, 'over-cap.jsonl');
        await writeFile(
          overCap,
          record('response_item', message('z'.repeat(limits.maxSeedBytes))),
        );
        await expect(
          readCodexRolloutSeedItemsWithin([overCap], limits),
        ).resolves.toBeNull();
        // Raw rollouts over the pre-read bound are refused by their size
        // alone: a read would find the valid item at the start.
        const huge = join(dir, 'huge.jsonl');
        await writeFile(huge, record('response_item', message('hi')));
        await truncate(huge, limits.maxRolloutBytes + 1);
        await expect(
          readCodexRolloutSeedItemsWithin([huge], limits),
        ).resolves.toBeNull();
        // Two distinct rollouts each under the bound, over it together.
        const halves = [join(dir, 'half-a.jsonl'), join(dir, 'half-b.jsonl')];
        for (const half of halves) {
          await writeFile(half, record('response_item', message('hi')));
          await truncate(half, limits.maxRolloutBytes / 2 + 1);
        }
        await expect(
          readCodexRolloutSeedItemsWithin(halves, limits),
        ).resolves.toBeNull();
        // Item 20,001 is refused as it is read: a later compaction to one
        // item is never reached.
        const items = (count: number): string =>
          record('response_item', message('i')).repeat(count);
        const atCap = join(dir, 'at-cap.jsonl');
        await writeFile(atCap, items(limits.maxItems));
        await expect(
          readCodexRolloutSeedItemsWithin([atCap], limits),
        ).resolves.toHaveLength(20_000);
        const pastCap = join(dir, 'past-cap.jsonl');
        await writeFile(
          pastCap,
          items(limits.maxItems + 1) +
            record('compacted', { replacement_history: [message('c')] }),
        );
        await expect(
          readCodexRolloutSeedItemsWithin([pastCap], limits),
        ).resolves.toBeNull();
        // The item cap spans every rollout of the thread.
        const one = join(dir, 'one.jsonl');
        await writeFile(one, items(1));
        await expect(
          readCodexRolloutSeedItemsWithin([atCap, one], limits),
        ).resolves.toBeNull();
        // A rollout named twice is refused rather than read twice.
        await expect(
          readCodexRolloutSeedItemsWithin([one, one], limits),
        ).resolves.toBeNull();
        // A record of more JSON values than the record cap is refused before
        // it is parsed, even one the reader would discard; one within it is
        // read. Values kept in the live history are capped too.
        const values = (count: number): number[] =>
          Array.from({ length: count }, () => 0);
        const manyValues = join(dir, 'many-values.jsonl');
        await writeFile(
          manyValues,
          record('event_msg', { values: values(limits.maxRecordTokens) }) +
            record('response_item', message('kept')),
        );
        await expect(
          readCodexRolloutSeedItemsWithin([manyValues], limits),
        ).resolves.toBeNull();
        const fewValues = join(dir, 'few-values.jsonl');
        await writeFile(
          fewValues,
          record('event_msg', { values: values(limits.maxRecordTokens / 2) }) +
            record('response_item', message('kept')),
        );
        await expect(
          readCodexRolloutSeedItemsWithin([fewValues], limits),
        ).resolves.toEqual([message('kept')]);
        const heavyItem = record('response_item', {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'heavy' }],
          values: values(limits.maxHistoryTokens / 4),
        });
        const heavy = join(dir, 'heavy.jsonl');
        await writeFile(heavy, heavyItem.repeat(5));
        await expect(
          readCodexRolloutSeedItemsWithin([heavy], limits),
        ).resolves.toBeNull();
        // Values kept from an earlier rollout count against the next one.
        const heavyA = join(dir, 'heavy-a.jsonl');
        const heavyB = join(dir, 'heavy-b.jsonl');
        await writeFile(heavyA, heavyItem.repeat(3));
        await writeFile(heavyB, heavyItem.repeat(3));
        await expect(
          readCodexRolloutSeedItemsWithin([heavyA], limits),
        ).resolves.toHaveLength(3);
        await expect(
          readCodexRolloutSeedItemsWithin([heavyA, heavyB], limits),
        ).resolves.toBeNull();
        // A record longer than the record cap is refused while it is framed,
        // even one the reader would discard.
        const longRecord = join(dir, 'long-record.jsonl');
        await writeFile(
          longRecord,
          record('event_msg', { message: 'e'.repeat(limits.maxRecordChars) }) +
            record('response_item', message('kept')),
        );
        await expect(
          readCodexRolloutSeedItemsWithin([longRecord], limits),
        ).resolves.toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('rebuilds the same retained seed as the unbounded reader within the caps', async () => {
      const {
        CODEX_ROLLOUT_SEED_LIMITS: limits,
        readCodexRolloutSeedItems,
        readCodexRolloutSeedItemsWithin,
      } = await import('@canopy/execution-engine/node/codex-runtime');
      const record = (type: string, payload: unknown): string =>
        `${JSON.stringify({ timestamp: '2026-12-16T00:00:00Z', type, payload })}\n`;
      const message = (text: string): unknown => ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      });
      const dir = await mkdtemp(join(tmpdir(), 'codex-seed-parity-'));
      try {
        const rollout = join(dir, 'rollout.jsonl');
        await writeFile(
          rollout,
          record('response_item', message('before')) +
            record('compacted', { replacement_history: [message('kept')] }) +
            record('compacted', { message: 'legacy summary' }) +
            record('response_item', message('after')),
        );
        const unbounded = await readCodexRolloutSeedItems(rollout);
        expect(unbounded.length).toBeGreaterThan(0);
        await expect(
          readCodexRolloutSeedItemsWithin([rollout], limits),
        ).resolves.toEqual(unbounded);
        // Route-private compaction is swapped for its checkpoint under the
        // bound too, and the checkpoint counts toward the byte cap.
        const privateRollout = join(dir, 'private.jsonl');
        await writeFile(
          privateRollout,
          record('response_item', message('replaced prompt')) +
            record('compacted', {
              replacement_history: [
                message('kept prompt'),
                { type: 'compaction', encrypted_content: 'opaque' },
              ],
            }) +
            record('response_item', message('tail')),
        );
        const privateUnbounded =
          await readCodexRolloutSeedItems(privateRollout);
        expect(JSON.stringify(privateUnbounded)).toContain('replaced prompt');
        expect(JSON.stringify(privateUnbounded)).not.toContain('opaque');
        await expect(
          readCodexRolloutSeedItemsWithin([rollout, privateRollout], limits),
        ).resolves.toEqual([...unbounded, ...privateUnbounded]);
        const seedBytes = Buffer.byteLength(JSON.stringify(privateUnbounded));
        await expect(
          readCodexRolloutSeedItemsWithin([privateRollout], {
            ...limits,
            maxSeedBytes: seedBytes - 1,
          }),
        ).resolves.toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('keeps checkpoint work linear on a crafted rollout of many compactions, and falls back past its cap', async () => {
      const {
        CODEX_ROLLOUT_SEED_LIMITS: limits,
        readCodexRolloutSeed,
        readCodexRolloutSeedItemsWithin,
      } = await import('@canopy/execution-engine/node/codex-runtime');
      const record = (type: string, payload: unknown): string =>
        `${JSON.stringify({ timestamp: '2026-12-16T00:00:00Z', type, payload })}\n`;
      const message = (text: string): unknown => ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      });
      const compacted = record('compacted', {
        replacement_history: [{ type: 'compaction', encrypted_content: 'e' }],
      });
      const dir = await mkdtemp(join(tmpdir(), 'codex-seed-checkpoints-'));
      try {
        // 10,000 short turns fill the record with ~4,800 entries; 10,000
        // compactions after them add nothing, so the record is reused as is
        // (no work spent) rather than rebuilt each time.
        let turns = '';
        for (let i = 0; i < 10_000; i += 1) {
          turns += record('response_item', message(`t${i}`));
        }
        const reused = join(dir, 'reused.jsonl');
        await writeFile(reused, turns + compacted.repeat(10_000));
        const seed = await readCodexRolloutSeed(reused);
        expect(seed.items).toHaveLength(1);
        expect(seed.compactionCheckpoints.size).toBe(1);
        const within = await readCodexRolloutSeedItemsWithin([reused], {
          ...limits,
          maxCheckpointWork: 10_000,
        });
        expect(JSON.stringify(within)).toContain('t9999');
        expect(JSON.stringify(within)).toContain('earlier entries omitted');
        // Each compaction that follows one new turn carries the full record
        // forward: 2,000 of them spend ~10M entries of work, past the cap, so
        // the thread falls back to the visible transcript.
        const growing = join(dir, 'growing.jsonl');
        let body = turns;
        for (let i = 0; i < 2_000; i += 1) {
          body += record('response_item', message(`n${i}`)) + compacted;
        }
        await writeFile(growing, body);
        await expect(
          readCodexRolloutSeedItemsWithin([growing], limits),
        ).resolves.toBeNull();
        // Under a cap it fits, the same rollout keeps the latest turns.
        const fits = await readCodexRolloutSeedItemsWithin([growing], {
          ...limits,
          maxCheckpointWork: Infinity,
        });
        expect(JSON.stringify(fits)).toContain('n1999');
        // An earlier checkpoint message is charged entry by entry as it is
        // split: one small item holding 50,000 entries is past a 10,000 cap.
        const carried = join(dir, 'carried.jsonl');
        const checkpointText =
          'Earlier turns in this conversation were compacted into a provider-encrypted summary that this thread cannot reuse.' +
          ' Below is a plain-text record of the conversation it replaced, oldest first; older or long parts may be omitted. Use it as background context.\n\n' +
          Array.from({ length: 50_000 }, (_, i) => `User: c${i}`).join('\n\n');
        await writeFile(
          carried,
          record('response_item', message(checkpointText)) + compacted,
        );
        await expect(
          readCodexRolloutSeedItemsWithin([carried], {
            ...limits,
            maxCheckpointWork: 10_000,
          }),
        ).resolves.toBeNull();
        const carriedWhole = await readCodexRolloutSeedItemsWithin([carried], {
          ...limits,
          maxCheckpointWork: 50_000,
        });
        expect(JSON.stringify(carriedWhole)).toContain('User: c49999');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
