import { locateTurnFilePath } from '@canopy/protocol/turn-files';
export { turnFilePath } from '@canopy/protocol/file-path';
import type { TranscriptTurnFile } from '@canopy/agent-transcript/transcript-storage';
import {
  collectTurnFiles as collectTranscriptTurnFiles,
  type TurnFileCollectionOptions,
} from '@canopy/agent-transcript/lib/turn-files';
export {
  turnFileTarget,
  turnFileWritePaths,
} from '@canopy/agent-transcript/lib/turn-files';
import type { TurnMessage } from './turn-utils';
import { CANOPY_INJECTED_TOOL_REGISTRY } from './canopy-injected-tools';
import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';

const SHOW_FILES_NAMES = new Set([
  CANOPY_INJECTED_TOOL_REGISTRY.show_files.displayName,
  CANOPY_INJECTED_TOOL_REGISTRY.show_files.claudeToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.show_files.codexToolName,
  CANOPY_INJECTED_TOOL_REGISTRY.show_files.cursorToolName,
  ...CANOPY_INJECTED_TOOL_REGISTRY.show_files.legacyToolNames,
]);

const collectionOptions: TurnFileCollectionOptions = {
  presentationTool: (name) =>
    getCanonicalAppAdvisorToolKey(name) === 'show_files'
      ? 'advisor'
      : SHOW_FILES_NAMES.has(name)
        ? 'files'
        : undefined,
};

export function collectTurnFiles(
  messages: readonly TurnMessage[],
  retained: readonly TranscriptTurnFile[] = [],
): TranscriptTurnFile[] {
  return collectTranscriptTurnFiles(messages, retained, collectionOptions);
}

function foldsCase(file: TurnFileLocation): boolean {
  return /^(?:[a-z]:\/|\/\/)/i.test(file.absolutePath);
}

function changedPathKey(repoId: string, path: string): string {
  return `${repoId}\0${path}`;
}

export interface TurnFileRoot {
  repoId: string;
  absolutePath: string;
}

export interface TurnFileLocation {
  path: string;
  absolutePath: string;
  repoId: string;
  relativePath: string;
  target?: TranscriptTurnFile['target'];
  change?: TranscriptTurnFile['change'];
  saved?: true;
}

export function locateTurnFile(
  path: string,
  roots: readonly TurnFileRoot[],
): TurnFileLocation | undefined {
  const result = locateTurnFilePath(
    path,
    roots.map((root) => ({ id: root.repoId, absolutePath: root.absolutePath })),
  );
  return result
    ? {
        path,
        absolutePath: result.absolutePath,
        repoId: result.rootId,
        relativePath: result.relativePath,
      }
    : undefined;
}

export function turnFilesOutsideDiff<T extends TurnFileLocation>(
  files: readonly T[],
  turnDiff: { files: readonly { path: string; repoId?: string }[] } | undefined,
  primaryRepoId?: string,
): T[] {
  if (!turnDiff?.files.length) return [...files];
  const exact = new Set<string>();
  const folded = new Set<string>();
  for (const changed of turnDiff.files) {
    const repoId = changed.repoId ?? primaryRepoId;
    if (repoId === undefined) continue;
    const path = changed.path.replace(/\\/g, '/');
    exact.add(changedPathKey(repoId, path));
    folded.add(changedPathKey(repoId, path.toLowerCase()));
  }
  return files.filter((file) =>
    foldsCase(file)
      ? !folded.has(
          changedPathKey(file.repoId, file.relativePath.toLowerCase()),
        )
      : !exact.has(changedPathKey(file.repoId, file.relativePath)),
  );
}
