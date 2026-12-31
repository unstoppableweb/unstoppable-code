export const RECOGNIZED_CIMD_ORIGINS: readonly string[] = [
  'https://chatgpt.com',
  'https://claude.ai',
  'https://vscode.dev',
  'https://insiders.vscode.dev',
  'https://grok.com',
  'https://cursor.com',
];

export function isRecognizedCimdClient(clientId: string): boolean {
  return (
    URL.canParse(clientId) &&
    RECOGNIZED_CIMD_ORIGINS.includes(new URL(clientId).origin)
  );
}
