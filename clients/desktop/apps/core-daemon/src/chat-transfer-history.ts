import { join, relative, sep, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { access, open, opendir, unlink } from 'node:fs/promises';
import {
  CODEX_ROLLOUT_SEED_LIMITS,
  readCodexRolloutSeedItemsWithin,
} from '@canopy/execution-engine/node/codex-rollout/rollout-seed';
import {
  claudeProjectDirCandidates,
  claudeCodeProjectsDirFor,
  codexHomeFor,
} from '@canopy/memory-store/import/sources';
import { CoreAgentCodexReconstructionSeedPublishParamsSchema } from '@canopy/protocol/canopy-core';
import { publishCodexReconstructionSeed } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';
import {
  codexSeedPath,
  maskCodexSeedItemInputs,
} from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-items';
import {
  sessionHarness,
  type InferLegacyExecutionHarness,
  type SessionManifest,
  type TransferTab,
} from '@canopy/core-runtime/node/chat/session-transfer';
import {
  confined,
  ensureDirectory,
  readBounded,
} from './chat-transfer-workspace';
import {
  checkInParts,
  checkPortableBytes,
  checkProviderArtifactBytes,
  exceedsArchive,
  MAX_EXPANDED,
  packTransfer,
  type SessionBundle,
} from './chat-transfer-archive';

type Environment = Readonly<Record<string, string | undefined>>;
type History = Pick<SessionManifest, 'codexThread' | 'claudeSession'>;
const fallback =
  'Native provider history is unavailable. The chat will continue from its visible transcript.';
const tooLargeForCodex =
  'Codex provider history is too large to retain; the visible transcript will be used on the next turn.';
const instructionsLeftOut =
  "The chat's standing instructions hold a credential, so they are not in the export. The imported chat will continue without them.";

function holdsCredential(text: string): boolean {
  try {
    checkProviderArtifactBytes(Buffer.from(text));
    checkPortableBytes(Buffer.from(JSON.stringify(text)));
    return false;
  } catch {
    return true;
  }
}

export function setProviderSession(
  tab: TransferTab,
  source: TransferTab,
  { claudeSession, codexThread }: History,
  warnings: string[],
): void {
  if (codexThread) tab.sdkSessionId = codexThread.threadId;
  if (!claudeSession) return;
  tab.sdkSessionId = claudeSession.sessionId;
  const instructions = source.globalInstructionsSnapshot;
  if (!instructions) return;
  if (holdsCredential(instructions)) warnings.push(instructionsLeftOut);
  else tab.globalInstructionsSnapshot = instructions;
}

function projects(env: Environment): string {
  return claudeCodeProjectsDirFor(env, process.cwd());
}

export async function claudeSessionFiles(
  env: Environment,
  cwd: string,
  sessionId: string,
): Promise<string[]> {
  const root = projects(env);
  return (await claudeProjectDirCandidates(cwd)).map((slug) =>
    join(root, slug, sessionId + '.jsonl'),
  );
}

async function rollouts(root: string, id: string): Promise<string[]> {
  const pending = [root];
  const paths: string[] = [];
  let remaining = 10000;
  while (pending.length) {
    const directory = pending.pop();
    if (!directory) break;
    if (directory !== root) await confined(root, directory, true);
    const days: string[] = [];
    for await (const entry of await opendir(directory)) {
      if (--remaining < 0) return paths.sort();
      const path = join(directory, entry.name);
      if (entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) days.push(path);
      if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('-' + id + '.jsonl')
      )
        paths.push(path);
    }
    pending.push(...days.sort());
  }
  return paths.sort();
}

export async function captureHistory(
  env: Environment,
  source: TransferTab,
  cwd: string,
  files: Map<string, Buffer>,
  warnings: string[],
  inferHarness: InferLegacyExecutionHarness,
): Promise<History> {
  const id = source.sdkSessionId;
  if (!id) return {};
  const harness = sessionHarness(source, inferHarness);
  const pending = new Map<string, Buffer>();
  const add = async (name: string, bytes: Buffer): Promise<void> => {
    await checkInParts(bytes, checkProviderArtifactBytes);
    pending.set(name, bytes);
  };
  try {
    if (/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      if (harness === 'claude') {
        const root = projects(env);
        for (const slug of await claudeProjectDirCandidates(cwd)) {
          const bytes = await readBounded(
            root,
            join(root, slug, id + '.jsonl'),
            MAX_EXPANDED,
          ).catch(() => undefined);
          if (!bytes) continue;
          const file = 'provider/claude/' + id + '.jsonl';
          await add(file, bytes);
          files.set(file, bytes);
          return { claudeSession: { file, sessionId: id } };
        }
      } else if (harness === 'codex') {
        const root = join(codexHomeFor(env), 'sessions');
        let remaining = MAX_EXPANDED;
        for (const path of await rollouts(root, id)) {
          const bytes = await readBounded(root, path, remaining);
          remaining -= bytes.length;
          await add(
            'provider/codex/sessions/' +
              relative(root, path).split(sep).join('/'),
            bytes,
          );
        }
        if (pending.size) {
          for (const [file, body] of pending) files.set(file, body);
          return { codexThread: { threadId: id, files: [...pending.keys()] } };
        }
      }
    }
  } catch {}
  warnings.push(fallback);
  return {};
}

export async function packSession(
  bundle: SessionBundle,
  warnings: string[],
  inferHarness: InferLegacyExecutionHarness,
): Promise<Buffer> {
  const { manifest, files } = bundle;
  const { claudeSession, codexThread } = manifest;
  try {
    return await packTransfer(bundle, inferHarness);
  } catch (error) {
    if (!exceedsArchive(error) || (!claudeSession && !codexThread)) throw error;
  }
  if (claudeSession) files.delete(claudeSession.file);
  for (const file of codexThread?.files ?? []) files.delete(file);
  delete manifest.claudeSession;
  delete manifest.codexThread;
  delete manifest.tab.sdkSessionId;
  delete manifest.tab.globalInstructionsSnapshot;
  warnings.push(fallback);
  return packTransfer(bundle, inferHarness);
}

export async function restoreHistory(
  env: Environment,
  dataRoot: string,
  bundle: SessionBundle,
  tab: TransferTab,
  cwd: () => Promise<string>,
  warnings: string[],
  written: string[],
): Promise<void> {
  const { claudeSession, codexThread } = bundle.manifest;
  if (!claudeSession && !codexThread) return;
  try {
    if (codexThread) {
      const items = await readCodexRolloutSeedItemsWithin(
        codexThread.files.map((file) => {
          const bytes = bundle.files.get(file);
          if (!bytes) throw new Error();
          return bytes;
        }),
        CODEX_ROLLOUT_SEED_LIMITS,
      );
      if (items === null) {
        warnings.push(tooLargeForCodex);
        return;
      }
      const parsed = CoreAgentCodexReconstructionSeedPublishParamsSchema.parse({
        items,
      });
      const expected = createHash('sha256')
        .update(
          JSON.stringify({
            version: 1,
            items: maskCodexSeedItemInputs(parsed.items),
          }),
        )
        .digest('hex');
      const existed = await access(codexSeedPath(dataRoot, expected)).then(
        () => true,
        () => false,
      );
      const seedId = await publishCodexReconstructionSeed(
        dataRoot,
        parsed.items,
      );
      if (!existed && seedId === expected)
        written.push(codexSeedPath(dataRoot, seedId));
      tab.codexReconstructionSeedId = seedId;
    } else if (claudeSession) {
      const bytes = bundle.files.get(claudeSession.file);
      if (!bytes) throw new Error();
      const root = projects(env);
      const [slug] = await claudeProjectDirCandidates(await cwd());
      if (!slug) throw new Error();
      await ensureDirectory(dirname(root), join(root, slug));
      const transcript = join(root, slug, claudeSession.sessionId + '.jsonl');
      const handle = await open(transcript, 'wx', 0o600);
      try {
        await handle.writeFile(bytes).finally(() => handle.close());
      } catch (error) {
        await unlink(transcript).catch(() => {});
        throw error;
      }
      written.push(transcript);
      tab.sdkSessionId = claudeSession.sessionId;
      tab.claudeForkSessionOnNextSend = true;
      const instructions = bundle.manifest.tab.globalInstructionsSnapshot;
      if (instructions) tab.globalInstructionsSnapshot = instructions;
    }
  } catch {
    warnings.push(fallback);
  }
}
