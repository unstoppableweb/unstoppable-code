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

/** App Advisor's renderer is its view, including while hidden or docked. */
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

/** A renderer that fails to acknowledge its writes within the deadline can retry. */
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
        // A renderer without the bridge holds no layout to lose.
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
  ).then(
    (committed): PanelLayoutFlushOutcome =>
      committed.every(Boolean) ? 'committed' : 'uncommitted',
  );
  try {
    return await Promise.race([flushed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Recheck live renderers on retry, or proceed on an explicit override. */
export async function settlePanelLayoutsBeforeLeaving(
  getTargets: () => readonly PanelLayoutFlushTarget[],
  confirmLeaving: () => Promise<boolean>,
): Promise<void> {
  while ((await flushRendererPanelLayouts(getTargets())) === 'uncommitted') {
    if (await confirmLeaving()) return;
  }
}
