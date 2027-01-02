import { type UsagePanelVariant } from '@canopy/protocol/panels';

export {
  USAGE_PANEL_VARIANTS,
  isUsagePanelVariant,
  type UsagePanelVariant,
} from '@canopy/protocol/panels';

export const USAGE_PANEL_VARIANT_LABELS: Readonly<
  Record<UsagePanelVariant, string>
> = {
  all: 'Usage',
  'active-chat': 'Usage (Active Chat)',
  codex: 'Usage (Codex)',
  claude: 'Usage (Claude)',
  cursor: 'Usage (Cursor)',
  copilot: 'Usage (GitHub Copilot)',
};
