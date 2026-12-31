export function copilotInheritedEnvironment(
  inherited: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(inherited)) {
    const name = key.toUpperCase();
    if (
      /^(COPILOT_|GITHUB_|GH_|OPENAI_|ANTHROPIC_|AZURE_OPENAI_|OTEL_|GIT_CONFIG_)/.test(
        name,
      ) ||
      [
        'NODE_OPTIONS',
        'NODE_PATH',
        'NODE_DEBUG',
        'BASH_ENV',
        'ENV',
        'ELECTRON_RUN_AS_NODE',
      ].includes(name)
    )
      continue;
    env[key] = value;
  }
  return env;
}

export function copilotRuntimeEnvironment(
  inherited: NodeJS.ProcessEnv,
  stateDirectory: string,
  connectionToken: string,
): NodeJS.ProcessEnv {
  return {
    ...copilotInheritedEnvironment(inherited),
    COPILOT_HOME: stateDirectory,
    COPILOT_CONNECTION_TOKEN: connectionToken,
    COPILOT_AUTO_UPDATE: 'false',
    COPILOT_DISABLE_KEYTAR: '1',
    COPILOT_TELEMETRY_OFF: 'true',
    NO_COLOR: '1',
  };
}

const NAMED_VARIABLE =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

type Variables = Readonly<Record<string, string>>;

const fill = (text: string, variables: Variables): string =>
  text.replace(
    NAMED_VARIABLE,
    (
      whole: string,
      braced: string | undefined,
      fallback: string | undefined,
      bare: string | undefined,
    ) => {
      const name = braced ?? bare ?? '';
      return Object.prototype.hasOwnProperty.call(variables, name)
        ? variables[name]
        : (fallback ?? whole);
    },
  );

const fillEach = (texts: Variables, variables: Variables): Variables =>
  Object.fromEntries(
    Object.entries(texts).map(([name, text]) => [name, fill(text, variables)]),
  );

export interface CopilotMcpServerTexts {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Variables;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers?: Variables;
}

export function fillCopilotMcpServer(
  { command, args, env, cwd, url, headers }: CopilotMcpServerTexts,
  inherited: Variables,
): CopilotMcpServerTexts {
  const ownEnv = env && fillEach(env, inherited);
  const forCommand = { ...inherited, ...ownEnv };
  return {
    ...(command !== undefined && { command: fill(command, forCommand) }),
    ...(args && { args: args.map((arg) => fill(arg, forCommand)) }),
    ...(ownEnv && { env: ownEnv }),
    ...(cwd !== undefined && { cwd: fill(cwd, inherited) }),
    ...(url !== undefined && { url: fill(url, inherited) }),
    ...(headers && { headers: fillEach(headers, inherited) }),
  };
}
