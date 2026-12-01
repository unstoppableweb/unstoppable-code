/**
 * Reviewed CIMD metadata document origins. Each serves only its operator's
 * own documents, so a document there names its client truthfully and lists
 * callbacks its operator chose. Cursor's document is also Grok Bot's.
 */
export const RECOGNIZED_CIMD_ORIGINS: readonly string[] = [
  'https://chatgpt.com',
  'https://claude.ai',
  'https://vscode.dev',
  'https://insiders.vscode.dev',
  'https://grok.com',
  'https://cursor.com',
];

/** Whether a CIMD client ID is a document on a reviewed origin. */
export function isRecognizedCimdClient(clientId: string): boolean {
  return (
    URL.canParse(clientId) &&
    RECOGNIZED_CIMD_ORIGINS.includes(new URL(clientId).origin)
  );
}
