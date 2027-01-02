type Environment = Readonly<Record<string, string | undefined>>;

const PLACE_OF_THE_LOGIN = /^(?:HOME|USERPROFILE|CLAUDE_CONFIG_DIR)$/i;
const STEERS_CLAUDE =
  /^(?:ANTHROPIC_.*|CLAUDE.*|DYLD_.*|LD_.*|NODE_OPTIONS|NODE_PATH)$/i;
const PROVIDER_SWITCH = /^CLAUDE_CODE_USE_/i;
const SWITCHED_OFF = /^(?:0|false|no|off)$/i;

export const LOADS_CODE_INTO_NODE: readonly string[] = [
  'NODE_OPTIONS',
  'NODE_PATH',
];

export function agentStepVariableRefusal(name: string): string {
  return `The variable ${name} changes which account Claude uses or how it runs, so this step didn't start. Remove the variable from the workflow, or open the desktop app.`;
}

export function findVariableThatSteersClaude(
  environment: Environment,
  own: Environment = {},
): string | undefined {
  return Object.entries(environment).find(([name, value]) => {
    if (value === undefined || value === own[name]) return false;
    if (PLACE_OF_THE_LOGIN.test(name)) return true;
    const text = value.trim();
    return (
      STEERS_CLAUDE.test(name) &&
      text !== '' &&
      !(PROVIDER_SWITCH.test(name) && SWITCHED_OFF.test(text))
    );
  })?.[0];
}
