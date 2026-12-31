export type RealClaudeQuery = (args: {
  prompt: AsyncIterable<unknown>;
  options: Record<string, unknown>;
}) => unknown;

export function realClaudeQuery(): RealClaudeQuery {
  const load = process
    .getBuiltinModule('node:module')
    .createRequire(__filename);
  const sdk = load('@anthropic-ai/claude-agent-sdk') as {
    query: RealClaudeQuery;
  };
  return sdk.query;
}
