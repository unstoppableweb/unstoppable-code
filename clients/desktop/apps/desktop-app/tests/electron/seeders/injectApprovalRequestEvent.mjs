const APPROVAL_REQUEST_CHANNEL = 'approval:request';

export async function injectApprovalRequestEvent(electronApp, event) {
  if (!electronApp) {
    throw new Error('injectApprovalRequestEvent requires an electronApp');
  }
  if (!event || typeof event !== 'object') {
    throw new Error(
      'injectApprovalRequestEvent requires an ApprovalRequestEvent payload',
    );
  }
  if (typeof event.requestId !== 'string' || !event.requestId) {
    throw new Error('injectApprovalRequestEvent payload requires requestId');
  }

  await electronApp.evaluate(
    ({ BrowserWindow }, { channel, payload }) => {
      const windows = BrowserWindow.getAllWindows();
      if (windows.length === 0) {
        throw new Error(
          'No BrowserWindow available to receive the approval request event',
        );
      }
      windows[0].webContents.send(channel, payload);
    },
    { channel: APPROVAL_REQUEST_CHANNEL, payload: event },
  );
}
