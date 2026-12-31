// A portable capture serializes canonical rows, not cached views or obsolete logs.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type {
  ChatArchiveIndex,
  ChatLiveIndex,
  ChatRecoveryIndex,
} from './chat-storage-v2';
import {
  ChatTranscriptLog,
  TranscriptStreamStore,
} from './chat-transcript-log';
import { storedArtifactRefsOf } from './chat-artifact-references';
import {
  delegationStreamKey,
  delegationTranscriptPaths,
} from './transcript-stream-paths';
import {
  enumerateDelegationRegistryAnswerReferences,
  projectCapturedRegistryResults,
} from './chat-delta-journal/delegation-registry-store';
import {
  encodeStreamDescriptor,
  loadStreamCatalog,
  loadStreamRegistry,
  parseStreamDescriptor,
  streamDescriptorAnswerReferences,
  streamLogIdentity,
  streamRegistryPaths,
} from './chat-delta-journal/stream-registry';
import {
  DELTA_JOURNAL_ECHO_QUARANTINE_PREFIX,
  DELTA_JOURNAL_QUARANTINE_PREFIX,
} from './chat-delta-journal/format';

export interface PortableChatProjection {
  projectMessage(message: PersistedChatMessage): PersistedChatMessage;
  keepEvidence(path: string): Promise<boolean>;
}

interface Indexes {
  live: ChatLiveIndex;
  archive: ChatArchiveIndex;
  recovery: ChatRecoveryIndex;
}

// Registry metadata and pre-stream delegation item logs are not chat rows.
// Child transcript bytes and their indexes are rebuilt below.
export function portableAncillaryPath(path: string): boolean {
  const [family, directory, owner, member, filename, ...tail] = path.split(sep);
  if (family !== 'transcripts')
    return path === 'legacy-sources.json' || path === 'metadata-journal.jsonl';
  if (directory !== 'delegations') return false;
  if (owner === 'stream-catalog.json' && !member) return true;
  return (
    member === 'registry' ||
    (member === 'v2' && filename === 'registry.jsonl' && !tail.length) ||
    (member !== undefined &&
      !filename &&
      /^[a-f0-9]{32}\.\d+\.jsonl$/.test(member))
  );
}

export async function portableEvidencePaths(
  directory: string,
  indexes: Indexes,
  files: AsyncIterable<string>,
  projection: PortableChatProjection,
): Promise<Set<string>> {
  const keep = new Set<string>();
  const retained = new Set(
    indexes.recovery.legacyEvidence?.map((entry) => entry.relativePath),
  );
  for await (const path of files) {
    if (
      (retained.has(path.split(sep).join('/')) ||
        path.startsWith(DELTA_JOURNAL_QUARANTINE_PREFIX) ||
        path.startsWith(DELTA_JOURNAL_ECHO_QUARANTINE_PREFIX)) &&
      (await projection.keepEvidence(join(directory, path)))
    )
      keep.add(path);
  }
  if (indexes.recovery.legacyEvidence)
    indexes.recovery.legacyEvidence = indexes.recovery.legacyEvidence.filter(
      (entry) => keep.has(join(...entry.relativePath.split('/'))),
    );
  return keep;
}

export async function writePortableRows(
  source: string,
  staging: string,
  indexes: Indexes,
  format4: boolean,
  projection: PortableChatProjection,
): Promise<void> {
  const fromRoot = join(source, 'transcripts');
  const toRoot = join(staging, 'transcripts');
  await mkdir(toRoot, { recursive: true });
  const from = new ChatTranscriptLog(fromRoot, undefined, { readOnly: true });
  const to = new ChatTranscriptLog(toRoot);
  const fields = format4 ? 'format4' : 'legacy';

  async function writeStream(
    parent: string,
    key: string,
    input: TranscriptStreamStore,
    output: TranscriptStreamStore,
    revision: number,
  ): Promise<void> {
    async function project(
      message: PersistedChatMessage,
    ): Promise<PersistedChatMessage> {
      const logical = await from.artifacts.expandBlocks(parent, message);
      const projected = projection.projectMessage(logical);
      // Reuse clean block pages, but never copy a page with a removed field.
      const row = projected === logical ? message : projected;
      for await (const ref of from.artifacts.referenceClosure(parent, row))
        await from.artifacts.copyToChat(parent, parent, ref, to.artifacts);
      for (const block of projected.blocks)
        for (const ref of storedArtifactRefsOf(block))
          if (ref.family === 'visual')
            await from.artifacts.copyArtifactToChat(
              parent,
              parent,
              ref,
              to.artifacts,
            );
      return row;
    }
    await output.initialize(key);
    await output.replace(
      key,
      (async function* (): AsyncGenerator<PersistedChatMessage> {
        for await (const row of input.iterate(key)) yield await project(row);
      })(),
      revision,
      fields,
    );
    const snapshot = await input.activeSnapshot(key);
    if (snapshot.messages.length) {
      const active: PersistedChatMessage[] = [];
      for (const row of snapshot.messages) active.push(await project(row));
      await output.writeActiveAtRevision(
        key,
        active,
        revision,
        snapshot.anchors,
        fields,
      );
    }
  }

  const catalog = format4 ? await loadStreamCatalog(fromRoot) : undefined;
  for (const tab of [
    ...indexes.live.tabs,
    ...indexes.archive.archived.map((entry) => entry.tab),
  ]) {
    const id = tab.id;
    await writeStream(id, id, from, to, tab.transcript.transcriptRevision);
    tab.transcript = await to.descriptor(id);
    if (!format4) continue;
    for await (const ref of enumerateDelegationRegistryAnswerReferences(
      fromRoot,
      id,
    ))
      await from.artifacts.copyToChat(id, id, ref, to.artifacts);
    if (!catalog?.parents[id]) continue;
    const registry = await loadStreamRegistry(fromRoot, id, { readOnly: true });
    const changedSettlements = new Map<string, string>();
    for (const { streamKey, target } of registry.entries) {
      const old = streamRegistryPaths(fromRoot, id, streamKey);
      const paths = streamRegistryPaths(toRoot, id, streamKey);
      const descriptor = parseStreamDescriptor(await readFile(old.descriptor));
      for (const ref of streamDescriptorAnswerReferences(descriptor))
        await from.artifacts.copyToChat(id, id, ref, to.artifacts);
      const input = new TranscriptStreamStore(
        delegationTranscriptPaths(fromRoot, target),
        from.artifacts,
        undefined,
        { childMode: true, readOnly: true },
      );
      const output = new TranscriptStreamStore(
        delegationTranscriptPaths(toRoot, target),
        to.artifacts,
        undefined,
        { childMode: true },
      );
      await writeStream(
        id,
        streamKey,
        input,
        output,
        descriptor.streamRevision,
      );
      const { bytes, sha256 } = await streamLogIdentity(paths.log);
      const identity = { committedByteLength: bytes, committedSha256: sha256 };
      if (descriptor.settleReceipt && sha256 !== descriptor.committedSha256)
        changedSettlements.set(streamKey, sha256);
      await writeFile(
        paths.descriptor,
        encodeStreamDescriptor({
          ...descriptor,
          ...identity,
          settleReceipt: descriptor.settleReceipt && {
            ...descriptor.settleReceipt,
            ...identity,
          },
        }),
        { flush: true },
      );
    }
    if (changedSettlements.size)
      await projectCapturedRegistryResults(fromRoot, toRoot, id, (target) =>
        changedSettlements.get(delegationStreamKey(target)),
      );
  }
}
