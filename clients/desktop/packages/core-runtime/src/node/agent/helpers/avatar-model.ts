import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
} from '@canopy/protocol/chat-models';
import type {
  ModelDefaultsByProvider,
  ProviderModelSelection,
} from '@canopy/protocol/preferences';
import { OLLAMA_MODEL_PREFIX } from '../../ollama/model-entries';

const ASTRA = 'gpt-6.3-astra';

export async function avatarModelPreferences(
  configured: ProviderModelSelection,
  readAccountModels: () => Promise<ReadonlySet<string> | null>,
): Promise<
  | { local: ProviderModelSelection }
  | {
      defaults: ModelDefaultsByProvider;
      preferredProvider: 'codex' | 'claude';
      creditsCandidates: readonly string[];
    }
> {
  if (configured.model.startsWith(OLLAMA_MODEL_PREFIX))
    return { local: configured };
  const accountModels = await readAccountModels();
  const codex = accountModels?.has(ASTRA) ? ASTRA : DEFAULT_CODEX_MODEL;
  return {
    defaults: {
      codex: { model: codex, thinkingLevel: 'low' },
      claude: { model: DEFAULT_CLAUDE_MODEL, thinkingLevel: 'low' },
      ollama: null,
    },
    preferredProvider:
      accountModels?.size && !accountModels.has(codex) ? 'claude' : 'codex',
    creditsCandidates: [ASTRA, DEFAULT_CODEX_MODEL, DEFAULT_CLAUDE_MODEL],
  };
}
