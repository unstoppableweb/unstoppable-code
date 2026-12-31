import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PROMPT_SCENARIO_KEY_PREFIX } from '../mock-server/routes/llm.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from '../seeders/registerScenario.mjs';

export const DEMO_VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export function seedDemoPreferences(userDataDir) {
  const preferencesPath = path.join(userDataDir, 'preferences.json');
  const persisted = existsSync(preferencesPath)
    ? JSON.parse(readFileSync(preferencesPath, 'utf8'))
    : { version: 1, preferences: {} };
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(
    preferencesPath,
    `${JSON.stringify(
      {
        ...persisted,
        preferences: {
          ...persisted.preferences,
          branchNamePrefixMode: 'custom',
          branchNameCustomPrefix: '',
        },
      },
      null,
      2,
    )}\n`,
  );
}

export function registerDemoReply(
  prompt,
  llm,
  baseUrl = DEFAULT_MOCK_BASE_URL,
) {
  if (prompt.includes('\n')) {
    throw new Error('registerDemoReply prompts must be a single line');
  }
  return registerScenario(baseUrl, `${PROMPT_SCENARIO_KEY_PREFIX}${prompt}`, {
    llm,
  });
}
