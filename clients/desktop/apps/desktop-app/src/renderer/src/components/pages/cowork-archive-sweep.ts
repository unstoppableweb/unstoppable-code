import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export const COWORK_ARCHIVE_SWEEP_CONCURRENCY = 3;

let slotsTaken = 0;
const slotWaiters: (() => void)[] = [];
const readsInFlight = new Set<string>();

async function takeSlot(): Promise<void> {
  while (slotsTaken >= COWORK_ARCHIVE_SWEEP_CONCURRENCY)
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  slotsTaken += 1;
}

function giveSlot(): void {
  slotsTaken -= 1;
  slotWaiters.shift()?.();
}

export async function sweepCoworkArchives(options: {
  readonly entries: readonly { readonly id: string; readonly key: string }[];
  readonly read: (entryId: string) => Promise<void>;
  readonly known: (key: string) => boolean;
  readonly cancelled: () => boolean;
  readonly ready: () => Promise<void>;
}): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      await options.ready();
      if (options.cancelled()) return;
      await takeSlot();
      if (options.cancelled()) {
        giveSlot();
        return;
      }
      if (!isReadyNow()) {
        giveSlot();
        continue;
      }
      let entry = options.entries[next];
      while (
        entry !== undefined &&
        (readsInFlight.has(entry.key) || options.known(entry.key))
      ) {
        next += 1;
        entry = options.entries[next];
      }
      next += 1;
      if (entry === undefined) {
        giveSlot();
        return;
      }
      readsInFlight.add(entry.key);
      try {
        await options.read(entry.id);
      } finally {
        readsInFlight.delete(entry.key);
        giveSlot();
      }
    }
  };
  await Promise.all(
    Array.from(
      {
        length: Math.min(
          COWORK_ARCHIVE_SWEEP_CONCURRENCY,
          options.entries.length,
        ),
      },
      () => worker(),
    ),
  );
}

function isReadyNow(): boolean {
  return useStandaloneChatStore.getState().loadingWorkEntryId === null;
}

export function whenNoWorkEntryLoads(): Promise<void> {
  if (isReadyNow()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useStandaloneChatStore.subscribe((state) => {
      if (state.loadingWorkEntryId !== null) return;
      unsubscribe();
      resolve();
    });
  });
}
