import { TURN_PLACE_VARIABLES } from '../../../user-environment';
import { isRecord } from '../../type-guards';
import { isStepStartupInjectionName } from '../step-environment';
import { OPENCODE_SIGN_IN_VARIABLES } from './opencode-sign-in-variables';

const WITHHELD_NAMES: ReadonlySet<string> = new Set([
  ...OPENCODE_SIGN_IN_VARIABLES,
  ...TURN_PLACE_VARIABLES,
  'APPDATA',
  'LOCALAPPDATA',
  'COPILOT_GITHUB_TOKEN',
  'FRIENDLI_TOKEN',
  'METADATA_SERVER_DETECTION',
  'MODAL_PROXY_TOKEN',
]);
const WITHHELD_FAMILIES = [
  /^XDG_/,
  /^(?:BUN|DYLD|LD|OPENCODE)_/,
  /^NODE_(?!ENV$)/,
  /^(?:AICORE|AI_GATEWAY|ANTHROPIC|AWS|AZURE|CLOUDFLARE|DATABRICKS|GEMINI|GITLAB|INFOMANIAK|NEON_AI_GATEWAY|OPENAI|SNOWFLAKE|WATSONX)_/,
  /^(?:CLOUDSDK|GCE_METADATA|GCLOUD|GCP|GOOGLE|VERTEX)_/,
  /^(?:ALIBABA(?:_CODING_PLAN|_TOKEN_PLAN)?|BASETEN|CEREBRAS|CHUTES|COHERE|DASHSCOPE|DEEPINFRA|DEEPSEEK|FIREWORKS|GROQ|HELICONE|HYPER|INFERENCE|KIMI|LLMGATEWAY|LMSTUDIO|MINIMAX|MISTRAL|MODELSCOPE|MOONSHOT|NEBIUS|NOVITA|NVIDIA|OLLAMA|OPENROUTER|PERPLEXITY|POE|REQUESTY|SAMBANOVA|SCALEWAY|SILICONFLOW|SYNTHETIC|TOGETHER|UPSTAGE|VENICE|VERCEL|XAI|ZENMUX|ZHIPU)_API_KEY$/,
] as const;

export function namesInOpenCodeSettings(
  settings: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      for (const [, name] of value.matchAll(/\{env:([^}]+)\}/g))
        if (name !== undefined) names.add(name);
      if (key === 'env') names.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
    } else if (isRecord(value)) {
      for (const [name, item] of Object.entries(value)) {
        visit(name);
        visit(item, name);
      }
    }
  };
  visit(settings);
  return names;
}

export function openCodeTurnWithholds(
  settings: Readonly<Record<string, unknown>>,
  signInNames: readonly string[] = [],
): (name: string) => boolean {
  const ofThePerson = new Set(
    [...namesInOpenCodeSettings(settings), ...signInNames].map((name) =>
      name.toUpperCase(),
    ),
  );
  return (name) => {
    const upper = name.toUpperCase();
    return (
      isStepStartupInjectionName(upper) ||
      ofThePerson.has(upper) ||
      WITHHELD_NAMES.has(upper) ||
      WITHHELD_FAMILIES.some((family) => family.test(upper))
    );
  };
}
