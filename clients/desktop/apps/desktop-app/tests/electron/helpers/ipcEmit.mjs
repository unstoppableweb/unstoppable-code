export async function emitIpcMain(electronApp, channel, _event, payload) {
  return electronApp.evaluate(
    ({ ipcMain }, { channel, payload }) => {
      const fakeEvent = {
        type: 'ipc-message',
        sender: null,
        reply: () => {},
        returnValue: undefined,
        frameId: 0,
        processId: 0,
        ports: [],
        senderFrame: null,
      };
      return ipcMain.emit(channel, fakeEvent, payload);
    },
    { channel, payload },
  );
}
