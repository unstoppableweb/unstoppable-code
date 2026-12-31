export const MAIN_HOSTED_STOP_DEADLINE = { ms: 30_000 };

export async function withinStopDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The harness did not stop in time.')),
      MAIN_HOSTED_STOP_DEADLINE.ms,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
