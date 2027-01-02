async function* emptyMessages(): AsyncGenerator<unknown, void> {}

export function query(): AsyncGenerator<unknown, void> {
  return emptyMessages();
}

export function tool(
  name: string,
  description: string,
  inputSchema: unknown,
  handler: unknown,
): object {
  return { name, description, inputSchema, handler };
}

export function createSdkMcpServer({ name }: { name: string }): object {
  return { type: 'sdk', name, instance: {} };
}
