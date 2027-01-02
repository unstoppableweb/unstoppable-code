const RESOURCE_MONITOR_SNAPSHOT_CHANNEL = 'resource-monitor:snapshot';

export async function injectResourceSnapshot(electronApp, snapshot) {
  if (!electronApp) {
    throw new Error('injectResourceSnapshot requires an electronApp');
  }
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('injectResourceSnapshot requires a snapshot object');
  }

  await electronApp.evaluate(
    ({ BrowserWindow }, { channel, snap }) => {
      const windows = BrowserWindow.getAllWindows();
      if (windows.length === 0) {
        throw new Error('No BrowserWindow available to receive the snapshot');
      }
      windows[0].webContents.send(channel, snap);
    },
    { channel: RESOURCE_MONITOR_SNAPSHOT_CHANNEL, snap: snapshot },
  );
}
