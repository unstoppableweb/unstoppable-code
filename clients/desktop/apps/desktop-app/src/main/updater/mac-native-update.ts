import type { AutoUpdater } from 'electron';

type NativeMacUpdater = Pick<AutoUpdater, 'once' | 'removeListener'>;

export async function downloadUntilMacCanInstall(
  native: NativeMacUpdater,
  download: () => Promise<unknown>,
): Promise<void> {
  let stopListening = (): void => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    const onReady = (): void => resolve();
    const onError = (error: Error): void => reject(error);
    const onMissing = (): void =>
      reject(new Error('macOS did not find the downloaded update.'));
    native.once('update-downloaded', onReady);
    native.once('error', onError);
    native.once('update-not-available', onMissing);
    stopListening = (): void => {
      native.removeListener('update-downloaded', onReady);
      native.removeListener('error', onError);
      native.removeListener('update-not-available', onMissing);
    };
  });
  try {
    await Promise.all([ready, download()]);
  } finally {
    stopListening();
  }
}
