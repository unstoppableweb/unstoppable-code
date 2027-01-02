export const FILE_LOOKUP_LIMIT_MS = 1_000;
export const FILE_LOOKUPS_READ_LIMIT_MS = 2_000;
export const FILE_LOOKUPS_READ_WALL_LIMIT_MS = 4_000;
export const FILE_LOOKUPS_MAX = 2;

const LIMIT_STEP_MS = 50;

export type FileLookup = <Value>(
  root: string,
  lookup: () => Promise<Value>,
) => Promise<{ readonly value: Value } | undefined>;

export interface FileLookups {
  read<Result>(work: (lookup: FileLookup) => Promise<Result>): Promise<Result>;
}

interface UnderWay {
  readonly limit: Limit;
  readonly settled: Promise<void>;
}

interface Limit {
  readonly reached: Promise<void>;
  isReached(): boolean;
  clear(): void;
}

function startLimit(ms: number, wallMs = Infinity): Limit {
  const startedAt = performance.now();
  let left = ms;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reached = new Promise<void>((resolve) => {
    const step = (): void => {
      timer = setTimeout(
        () => {
          left -= LIMIT_STEP_MS;
          if (left > 0 && performance.now() - startedAt < wallMs) {
            step();
            return;
          }
          over = true;
          resolve();
        },
        Math.min(LIMIT_STEP_MS, left),
      );
    };
    step();
  });
  return {
    reached,
    isReached: () => over,
    clear: () => clearTimeout(timer),
  };
}

export function createFileLookups(): FileLookups {
  const underWay = new Map<string, UnderWay>();
  const before = (root: string): UnderWay | undefined => {
    const own = underWay.get(root);
    if (own || underWay.size < FILE_LOOKUPS_MAX) return own;
    const all = [...underWay.values()];
    return all.find(({ limit }) => !limit.isReached()) ?? all[0];
  };
  return {
    read: async (work) => {
      const read = startLimit(
        FILE_LOOKUPS_READ_LIMIT_MS,
        FILE_LOOKUPS_READ_WALL_LIMIT_MS,
      );
      const inTime = async ({ limit, settled }: UnderWay): Promise<boolean> =>
        !limit.isReached() &&
        (await Promise.race([
          settled.then(() => true),
          limit.reached.then(() => false),
          read.reached.then(() => false),
        ]));
      try {
        return await work(async (root, lookup) => {
          for (
            let earlier = before(root);
            earlier !== undefined;
            earlier = before(root)
          )
            if (!(await inTime(earlier))) return undefined;
          if (read.isReached()) return undefined;
          const answer = lookup();
          const limit = startLimit(FILE_LOOKUP_LIMIT_MS);
          const done = (): void => {
            limit.clear();
            underWay.delete(root);
          };
          const entry = { limit, settled: answer.then(done, done) };
          underWay.set(root, entry);
          return (await inTime(entry)) ? { value: await answer } : undefined;
        });
      } finally {
        read.clear();
      }
    },
  };
}
