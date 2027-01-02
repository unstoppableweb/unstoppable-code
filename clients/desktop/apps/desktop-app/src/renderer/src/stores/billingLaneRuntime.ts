import type {
  BillingLane,
  BillingLaneAvailability,
} from '@canopy/desktop-shared/lib/default-model-lane';

const UNKNOWN_AVAILABILITY: BillingLaneAvailability = {
  claudeNativeAuth: undefined,
  codexNativeAuth: undefined,
  creditsEligible: undefined,
};

let currentAvailability: BillingLaneAvailability = UNKNOWN_AVAILABILITY;
let currentLastResolvedLane: BillingLane | undefined;
let currentGuestPrincipal: boolean | undefined;
let currentCodexAccountModels: ReadonlySet<string> | null = null;
let currentCodexAccountModelsKey = '';
let laneFactsVersion = 0;
const laneFactsListeners = new Set<() => void>();

export function getRendererBillingLaneFactsVersion(): number {
  return laneFactsVersion;
}

export function subscribeRendererBillingLaneFacts(
  listener: () => void,
): () => void {
  laneFactsListeners.add(listener);
  return (): void => {
    laneFactsListeners.delete(listener);
  };
}

function bumpLaneFactsVersion(): void {
  laneFactsVersion += 1;
  laneFactsListeners.forEach((listener) => listener());
}

export function setRendererBillingLaneAvailability(
  availability: BillingLaneAvailability,
): void {
  if (
    currentAvailability.claudeNativeAuth === availability.claudeNativeAuth &&
    currentAvailability.claudeNativeAuthInconclusive ===
      availability.claudeNativeAuthInconclusive &&
    currentAvailability.codexNativeAuth === availability.codexNativeAuth &&
    currentAvailability.creditsEligible === availability.creditsEligible
  ) {
    return;
  }
  currentAvailability = availability;
  bumpLaneFactsVersion();
}

export function getRendererBillingLaneAvailability(): BillingLaneAvailability {
  return currentAvailability;
}

export function setRendererLastResolvedLane(
  lane: BillingLane | undefined,
): void {
  if (currentLastResolvedLane === lane) return;
  currentLastResolvedLane = lane;
  bumpLaneFactsVersion();
}

export function getRendererLastResolvedLane(): BillingLane | undefined {
  return currentLastResolvedLane;
}

export function setRendererGuestPrincipal(guest: boolean | undefined): void {
  if (currentGuestPrincipal === guest) return;
  currentGuestPrincipal = guest;
  bumpLaneFactsVersion();
}

export function getRendererGuestPrincipal(): boolean {
  return currentGuestPrincipal === true;
}

export function isRendererGuestPrincipalHydrated(): boolean {
  return currentGuestPrincipal !== undefined;
}

export function setRendererCodexAccountModels(
  models: ReadonlySet<string> | null,
): void {
  const next = models && models.size > 0 ? models : null;
  const key = next ? Array.from(next).sort().join('\n') : '';
  if (key === currentCodexAccountModelsKey) return;
  currentCodexAccountModels = next;
  currentCodexAccountModelsKey = key;
  bumpLaneFactsVersion();
}

export function getRendererCodexAccountModels(): ReadonlySet<string> | null {
  return currentCodexAccountModels;
}

export function getRendererCodexAccountModelsKey(): string {
  return currentCodexAccountModelsKey;
}

let currentOllamaReadyModels: readonly string[] | undefined;
let currentOllamaReadyModelsKey: string | undefined;

export function setRendererOllamaReadyModels(
  models: readonly string[] | undefined,
): void {
  const key = models === undefined ? undefined : models.join('\n');
  if (key === currentOllamaReadyModelsKey) return;
  currentOllamaReadyModels = models;
  currentOllamaReadyModelsKey = key;
  bumpLaneFactsVersion();
}

export function getRendererOllamaReadyModels(): readonly string[] | undefined {
  return currentOllamaReadyModels;
}
