import { BRAND } from '@canopy/brand/current';
import { COPILOT_SIGN_IN_IN_APP_REFUSAL } from '@canopy/protocol/remote-control/harness-setup';

export const COPILOT_VAULT_REFUSALS = {
  'restart-background-service': `Restart ${BRAND.displayName} to connect Copilot.`,
  'take-over-background-service': `Copilot isn't available while the CLI runs the background service. Quit the CLI or restart ${BRAND.displayName} so the desktop owns the background service.`,
} as const;

export type CopilotVaultRepair = keyof typeof COPILOT_VAULT_REFUSALS;

export const COPILOT_VAULT_REFUSAL_CODES = {
  'restart-background-service': 'core.vault.copilot.restartRequired',
  'take-over-background-service': 'core.vault.copilot.takeoverRequired',
} as const satisfies Record<CopilotVaultRepair, string>;

export type CopilotVaultRefusalCode =
  (typeof COPILOT_VAULT_REFUSAL_CODES)[CopilotVaultRepair];

export interface CopilotServiceRefusalText {
  readonly message: string;
  readonly repair: CopilotVaultRepair;
}

const REPAIRS = [
  'restart-background-service',
  'take-over-background-service',
] as const satisfies readonly CopilotVaultRepair[];

export function copilotServiceRefusal(
  code: unknown,
  text: unknown,
): CopilotServiceRefusalText | undefined {
  const repair =
    REPAIRS.find((known) => COPILOT_VAULT_REFUSAL_CODES[known] === code) ??
    REPAIRS.find((known) => COPILOT_VAULT_REFUSALS[known] === text);
  return repair && { message: COPILOT_VAULT_REFUSALS[repair], repair };
}

export function copilotTurnRefusal(
  text: string,
): CopilotServiceRefusalText | undefined {
  const reason = text.replace(/^Error:\s*/, '');
  return (
    copilotServiceRefusal(undefined, reason) ??
    (reason === COPILOT_SIGN_IN_IN_APP_REFUSAL
      ? { message: reason, repair: 'take-over-background-service' }
      : undefined)
  );
}

export function isCopilotVaultRefusal(message: string): boolean {
  return copilotServiceRefusal(undefined, message) !== undefined;
}
