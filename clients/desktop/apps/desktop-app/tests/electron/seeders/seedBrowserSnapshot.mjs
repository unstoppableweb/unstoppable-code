const BROWSER_EVENT_CHANNEL = 'browser:event';

export async function injectBrowserSnapshot(electronApp, snapshot) {
  if (!electronApp) {
    throw new Error('injectBrowserSnapshot requires an electronApp');
  }
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('injectBrowserSnapshot requires a snapshot object');
  }

  const eventType =
    snapshot.status === 'failed' || typeof snapshot.lastError === 'string'
      ? 'load-failed'
      : 'snapshot';

  const event = {
    type: eventType,
    browserId: snapshot.id,
    snapshot,
  };

  await electronApp.evaluate(
    ({ BrowserWindow }, { channel, payload }) => {
      const windows = BrowserWindow.getAllWindows();
      if (windows.length === 0) {
        throw new Error('No BrowserWindow available to receive the snapshot');
      }
      windows[0].webContents.send(channel, payload);
    },
    { channel: BROWSER_EVENT_CHANNEL, payload: event },
  );
}
