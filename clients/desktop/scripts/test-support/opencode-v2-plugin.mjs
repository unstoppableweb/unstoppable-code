import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

async function connectMcp(server) {
  const [
    { Client },
    { StdioClientTransport },
    { StreamableHTTPClientTransport },
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ]);
  const entries = (list) =>
    Object.fromEntries(list.map((entry) => [entry.name, entry.value]));
  const client = new Client({ name: 'opencode-fixture', version: '1' });
  try {
    await client.connect(
      'url' in server
        ? new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: entries(server.headers) },
          })
        : new StdioClientTransport({
            command: server.command,
            args: server.args,
            env: entries(server.env),
            stderr: 'ignore',
          }),
    );
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export async function callMcpTool(server, name, args) {
  const client = await connectMcp(server);
  try {
    const { content } = await client.callTool({ name, arguments: args });
    return content.map((part) => part.text ?? '').join('');
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function listMcpTools(servers) {
  const native = (name) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const tools = [];
  for (const server of servers) {
    let client;
    try {
      client = await connectMcp(server);
      const listed = [];
      let cursor;
      let pages = 0;
      do {
        if (++pages > 100)
          throw new Error('The tool catalog has too many pages.');
        const page = await client.listTools(cursor ? { cursor } : {});
        listed.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      for (const tool of listed)
        tools.push({
          id: `${native(server.name)}_${native(tool.name)}`,
          server: server.name,
          tool: tool.name,
          description: tool.description ?? '',
          input: tool.inputSchema,
        });
    } catch (error) {
      process.stderr.write(
        `OpenCode fixture could not list MCP server ${server.name}: ${error.message}\n`,
      );
    } finally {
      await client?.close().catch(() => undefined);
    }
  }
  return tools;
}

export async function loadOpenCodeV2FixturePlugin(config, options = {}) {
  const directory = fileURLToPath(config.plugins[0]);
  const { default: plugin } = await import(
    pathToFileURL(path.join(directory, 'index.js')).href
  );
  const hooks = new Map();
  let mcpTools = [];
  const transform = (editor) =>
    editor({ list: () => [], update: () => undefined });
  await plugin.setup({
    app: { version: '2.0.32' },
    location: { directory: process.cwd() },
    agent: { transform },
    mcp: { transform },
    tool: {
      transform,
      hook: (name, callback) => hooks.set(`tool.${name}`, callback),
      list: async () => mcpTools,
    },
    shell: { hook: (name, callback) => hooks.set(`shell.${name}`, callback) },
    model: { list: async () => options.models ?? [] },
    provider: {
      list: async () => ({
        data: (await options.accounts?.())?.providers ?? [],
      }),
    },
    integration: {
      list: async () => ({
        data: (await options.accounts?.())?.integrations ?? [],
      }),
      connection: {
        active: async (id) => (await options.accounts?.())?.active?.[id],
        resolve: () => {
          throw new Error('Account metadata must never resolve credentials');
        },
      },
    },
    session: {
      context: options.session?.context,
      move: options.session?.move,
      remove: options.session?.remove,
      get: async ({ sessionID }) => {
        if (options.missingSession?.(sessionID))
          throw Object.assign(new Error('Missing session'), {
            _tag: 'SessionNotFoundError',
          });
        return options.session?.get
          ? options.session.get({ sessionID })
          : { id: sessionID };
      },
    },
  });
  return {
    async registerMcpServers(servers) {
      mcpTools = (await listMcpTools(servers)).map(
        ({ id, description, input }) => ({ id, description, input }),
      );
    },
    async beforeTool(input, output) {
      const event = {
        tool: input.tool,
        sessionID: input.sessionID,
        id: input.callID,
        input: output.args,
      };
      await hooks.get('tool.execute.before')(event);
      if (event.input !== output.args) {
        for (const key of Object.keys(output.args)) delete output.args[key];
        Object.assign(output.args, event.input);
      }
    },
    async beforeShell(_input, output) {
      await hooks.get('shell.create.before')(output);
    },
  };
}
