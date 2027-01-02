interface SessionEndWindow {
  on(
    event: 'query-session-end',
    listener: (event: { preventDefault(): void }) => void,
  ): unknown;
  on(event: 'session-end', listener: () => void): unknown;
}

export function exitWhenWindowsSessionEnds(
  window: SessionEndWindow,
  host: { hasChatCommandsInFlight: () => boolean; exit: () => void },
): void {
  window.on('query-session-end', (event) => {
    if (!host.hasChatCommandsInFlight()) return;
    event.preventDefault();
    host.exit();
  });
  window.on('session-end', () => host.exit());
}
