import {
  resolveRootRelativeReference,
  type ReferenceRoots,
} from '../ipc/root-relative-references';
import { isRecord } from '../lib/type-guards';

export const REMOTE_SEND_FILE_REASON =
  "A file this message mentions is no longer in this chat's task.";

export interface PairedFileMentions {
  readonly denied: () => string | null;
  readonly refusal: () => Promise<string | null>;
}

export function pairedFileMentions(
  references: readonly unknown[],
  denied: () => string | null,
  readRoots: () => Promise<ReferenceRoots>,
): PairedFileMentions {
  const files = references.flatMap((reference) =>
    isRecord(reference) && isRecord(reference.file) ? [reference.file] : [],
  );
  let sent: readonly boolean[] | undefined;
  const resolves = async (): Promise<boolean[]> => {
    if (files.length === 0) return [];
    const roots = await readRoots();
    return Promise.all(
      files.map(async ({ fileRootId, relativePath }) => {
        if (typeof fileRootId !== 'string' || typeof relativePath !== 'string')
          return false;
        const found = await resolveRootRelativeReference(
          roots,
          fileRootId,
          relativePath,
        );
        return found !== null && found !== 'unsafe';
      }),
    );
  };
  return {
    denied,
    refusal: async () => {
      const before = denied();
      if (before !== null) return before;
      const now = await resolves();
      const base = (sent ??= now);
      if (base.some((was, index) => was && now[index] !== true))
        return REMOTE_SEND_FILE_REASON;
      return denied();
    },
  };
}
