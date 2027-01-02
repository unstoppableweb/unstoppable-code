import { turnWithholdsVariable } from '../../../user-environment';
import { askableShellVariables } from '../host-requests/turn-shell-variables';
import { isStepStartupInjectionName } from '../step-environment';
import { isAmbientSecretName } from './ambient-secret-names';

const CONNECTION_NAME =
  /^(?:(?:HTTPS?|ALL|NO)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR))$/i;

export function isCodexCommandSecretName(name: string): boolean {
  return (
    isAmbientSecretName(name) &&
    !isStepStartupInjectionName(name) &&
    askableShellVariables([name], []).length > 0 &&
    !CONNECTION_NAME.test(name) &&
    !turnWithholdsVariable('codex', name)
  );
}

export const needsAppForCodexCommands = (name: string): boolean =>
  isAmbientSecretName(name) && !isCodexCommandSecretName(name);
