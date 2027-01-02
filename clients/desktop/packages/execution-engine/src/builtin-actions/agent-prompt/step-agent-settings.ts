import {
  type ClaudeStartOptions,
  CLAUDE_SETTINGS_CHANGED,
  loadsProjectSettings,
  onOneLine,
  withoutProjectSettings,
} from '@canopy/core-runtime/node/agent/agent-settings/claude-start';
import {
  brandEnvCandidates,
  getBrandEnv,
} from '@canopy/execution-engine/brand/env';
import type { PipelineAgentSettings } from '@canopy/execution-engine/node/pipelines/executor/types';

export const STEP_AGENT_SETTINGS_ENV = 'PIPELINE_AGENT_SETTINGS';
export const STEP_AGENT_SETTINGS_MAX_BYTES = 100_000;

const MAX_FILES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === 'string');

export function stepAgentSettingsText({
  files,
  unsearched,
}: PipelineAgentSettings): string {
  const more = files.length - MAX_FILES;
  return [
    "Claude runs without this project's agent settings in this step, because they changed and nobody has agreed to the change yet. We can't tell who changed them. Open a chat in this project to look at the change.",
    ...files.slice(0, MAX_FILES).map((file) => `- ${onOneLine(file)}`),
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
    ...(unsearched
      ? ["- Some folders of this project couldn't be checked."]
      : []),
  ].join('\n');
}

export const stepAgentSettingsValue = (
  found: PipelineAgentSettings | null,
): string => JSON.stringify(found && { deny: found.deny, ask: found.ask });

function readRules(
  env: Readonly<Record<string, string | undefined>>,
): { readonly deny: string[]; readonly ask: string[] } | null | undefined {
  const raw = getBrandEnv(env, STEP_AGENT_SETTINGS_ENV);
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null) return null;
  if (!isRecord(parsed) || !isTextList(parsed.deny) || !isTextList(parsed.ask))
    throw new Error("This step's agent settings can't be read.");
  return { deny: parsed.deny, ask: parsed.ask };
}

export function withStepAgentSettings<T extends ClaudeStartOptions>(
  options: T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): T {
  const rules = readRules(env);
  if (rules === undefined) return options;
  const ownEnv = { ...(options.env ?? env) };
  for (const name of brandEnvCandidates(STEP_AGENT_SETTINGS_ENV))
    delete ownEnv[name];
  const kept = { ...options, env: ownEnv };
  if (!loadsProjectSettings(kept)) return kept;
  if (rules) return withoutProjectSettings(kept, kept.cwd ?? '.', rules);
  const hooks: Record<string, unknown> = { ...kept.hooks };
  const others = hooks.ConfigChange;
  return {
    ...kept,
    hooks: {
      ...hooks,
      ConfigChange: [
        {
          hooks: [
            () =>
              Promise.resolve({
                decision: 'block',
                reason: CLAUDE_SETTINGS_CHANGED,
              }),
          ],
        },
        ...(Array.isArray(others) ? (others as unknown[]) : []),
      ],
    },
  };
}
