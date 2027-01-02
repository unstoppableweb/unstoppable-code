import {
  resolveTryItHarness,
  TRY_IT_HARNESSES,
  type TryItHarness,
} from '@canopy/protocol/try-it';
import type {
  AgentProviderType,
  ModelDefaultsByProvider,
  ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import type { PluginInfo } from '@canopy/execution-engine/types/plugins';
import {
  PLUGIN_HARNESSES,
  pluginHarnessRows,
} from '@canopy/plugin-interop/harness-support';

export type TryItHarnessSupport = Record<TryItHarness, boolean>;

export type TryItRuntime =
  | { status: 'loading' }
  | { status: 'default' }
  | { status: 'model'; selection: ProviderModelSelection }
  | { status: 'setup-required' };

export function pluginHarnessSupport(plugin: PluginInfo): TryItHarnessSupport {
  const rows = pluginHarnessRows({
    providerSupport: plugin.providerSupport,
    codexCompatDisabled: plugin.codexCompatDisabled,
    facets: plugin.facets,
    installed: false,
    harnesses: PLUGIN_HARNESSES,
  });
  const supported = (harness: TryItHarness): boolean =>
    rows.some(
      (row) => row.id === harness && row.installation !== 'Not supported',
    );
  return {
    claude: supported('claude'),
    codex: supported('codex'),
    cursor: supported('cursor'),
  };
}

function harnessForProvider(provider: AgentProviderType): TryItHarness | null {
  return TRY_IT_HARNESSES.find((harness) => harness === provider) ?? null;
}

export function resolveTryItRuntime(input: {
  support: TryItHarnessSupport | undefined;
  defaults: {
    chatProvider: AgentProviderType;
    chatModelByProvider: ModelDefaultsByProvider;
  } | null;
  signedIn: Record<TryItHarness, boolean | null>;
}): TryItRuntime {
  const { support, defaults, signedIn } = input;
  if (!support || TRY_IT_HARNESSES.every((harness) => support[harness]))
    return { status: 'default' };
  if (!defaults) return { status: 'loading' };
  const preferred = harnessForProvider(defaults.chatProvider);
  if (preferred && support[preferred]) {
    const selection = defaults.chatModelByProvider[preferred];
    if (selection) return { status: 'model', selection };
  }
  if (
    TRY_IT_HARNESSES.some(
      (harness) => support[harness] && signedIn[harness] === null,
    )
  )
    return { status: 'loading' };
  const selectionFor = (harness: TryItHarness): ProviderModelSelection | null =>
    harness === 'cursor'
      ? (defaults.chatModelByProvider.cursor ?? null)
      : defaults.chatModelByProvider[harness];
  const chosen =
    resolveTryItHarness({
      preferred,
      options: TRY_IT_HARNESSES.map((harness) => ({
        harness,
        supported: support[harness],
        available: signedIn[harness] === true && selectionFor(harness) !== null,
      })),
    }) ??
    resolveTryItHarness({
      preferred,
      options: TRY_IT_HARNESSES.map((harness) => ({
        harness,
        supported: support[harness],
        available: selectionFor(harness) !== null,
      })),
    });
  const selection = chosen ? selectionFor(chosen) : null;
  return selection
    ? { status: 'model', selection }
    : { status: 'setup-required' };
}
