export function composerIdleAction(scope) {
  return scope
    .getByRole('button', { name: 'Send message', exact: true })
    .or(
      scope.locator(
        '[data-testid="voice-mode-button"][data-emphasis="primary"]',
      ),
    );
}
