import {
  asksForDaemonTurn,
  hideForDaemonTurn,
} from '../../approvals/daemon-turn-requests';
import type { StatedTurnChat } from '../../approvals/stated-daemon-turns';
import type { UploadSource } from './uploads';

const NAME_SHOWN_MAX = 200;
const SHORTEST_CUT_PART = 40;
const NAME_PARTS = /^(.*?)( \(\d+\))?(\.[^.]*)?$/s;

interface NamedFile {
  readonly name: string;
  readonly displayPath: string;
  readonly sizeBytes: number;
}

export async function fileNameInRequest(
  chat: StatedTurnChat,
  name: string,
  fullName: string | undefined,
): Promise<string> {
  if (!asksForDaemonTurn(chat)) return name;
  if (fullName !== undefined) {
    const shown = await hideForDaemonTurn(chat, fullName);
    return shown === fullName
      ? name
      : shown.replace(/\p{C}/gu, '').slice(0, NAME_SHOWN_MAX);
  }
  const [, stem = '', number = '', extension = ''] =
    NAME_PARTS.exec(name) ?? [];
  const [shownStem, shownExtension] = await hideForDaemonTurn(chat, [
    { text: stem, truncated: stem.length >= SHORTEST_CUT_PART },
    { text: extension, truncated: extension.length >= SHORTEST_CUT_PART },
  ]);
  return `${shownStem?.text ?? ''}${number}${shownExtension?.text ?? ''}`;
}

export function uploadsInRequest(
  chat: StatedTurnChat,
  files: readonly NamedFile[],
  sources: readonly UploadSource[],
): Promise<NamedFile[]> {
  return Promise.all(
    files.map(async ({ name, displayPath, sizeBytes }, index) => {
      const source = sources[index];
      const shown =
        source?.kind === 'workspace'
          ? name
          : await fileNameInRequest(chat, name, source?.fullName);
      return {
        name: shown,
        displayPath: displayPath.split(name).join(shown),
        sizeBytes,
      };
    }),
  );
}
