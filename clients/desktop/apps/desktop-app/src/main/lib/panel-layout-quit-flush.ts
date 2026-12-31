interface PanelLayoutFlushTarget {
  isDestroyed(): boolean;
  isCrashed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
}

interface PanelLayoutFlushWindow {
  isDestroyed(): boolean;
  readonly webContents: PanelLayoutFlushTarget;
}

type PanelLayoutFlushOutcome = 'committed' | 'uncommitted';

export function collectPanelLayoutFlushTargets(
  mainWindow: PanelLayoutFlushWindow | null,
  advisorViewContents: PanelLayoutFlushTarget | null,
): PanelLayoutFlushTarget[] {
  const mainContents =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  return [
    ...new Set(
      [mainContents, advisorViewContents].filter(
        (contents): contents is PanelLayoutFlushTarget =>
          contents !== null && !contents.isDestroyed() && !contents.isCrashed(),
      ),
    ),
  ];
}

export async function flushRendererPanelLayouts(
  targets: readonly PanelLayoutFlushTarget[],
  timeoutMs = 2_000,
): Promise<PanelLayoutFlushOutcome> {
  if (targets.length === 0) return 'committed';

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PanelLayoutFlushOutcome>((resolve) => {
    timer = setTimeout(() => resolve('uncommitted'), timeoutMs);
  });
  const flushed = Promise.all(
    targets.map(async (contents): Promise<boolean> => {
      try {
        const outcome = await contents.executeJavaScript(
          'typeof window.__canopyFlushPanelLayoutsBeforeQuit === "function" ? window.__canopyFlushPanelLayoutsBeforeQuit() : undefined',
        );
        return (
          outcome === undefined ||
          (typeof outcome === 'object' &&
            outcome !== null &&
            'committed' in outcome &&
            outcome.committed === true)
        );
      } catch {
        return false;
      }
    }),
  ).then((committed): PanelLayoutFlushOutcome =>
    committed.every(Boolean) ? 'committed' : 'uncommitted',
  );
  try {
    return await Promise.race([flushed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForSentChatChanges(
  targets: readonly PanelLayoutFlushTarget[],
  timeoutMs = 1_500,
): Promise<void> {
  if (targets.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  const settled = Promise.allSettled(
    targets.map(async (contents): Promise<void> => {
      await contents.executeJavaScript(
        'typeof window.__canopyWaitForChatChangesBeforeQuit === "function" ? window.__canopyWaitForChatChangesBeforeQuit() : undefined',
      );
    }),
  );
  try {
    await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function settlePanelLayoutsBeforeLeaving(
  getTargets: () => readonly PanelLayoutFlushTarget[],
  confirmLeaving: () => Promise<boolean>,
): Promise<void> {
  while ((await flushRendererPanelLayouts(getTargets())) === 'uncommitted') {
    if (await confirmLeaving()) break;
  }
  await waitForSentChatChanges(getTargets());
}
