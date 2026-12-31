'use client';

function handoffKey(shareId: string, contentHash: string): string {
  return `canopy.blueprint-install-handoff.${shareId}.${contentHash}`;
}

const HANDOFF_TTL_MS = 30 * 60 * 1000;

export function markWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): void {
  try {
    window.sessionStorage.setItem(
      handoffKey(shareId, contentHash),
      String(Date.now()),
    );
  } catch {}
}

export function hasWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): boolean {
  try {
    const raw = window.sessionStorage.getItem(handoffKey(shareId, contentHash));
    if (!raw) return false;
    const markedAt = Number(raw);
    if (!Number.isFinite(markedAt) || markedAt > Date.now()) return false;
    return Date.now() - markedAt < HANDOFF_TTL_MS;
  } catch {
    return false;
  }
}

export function clearWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): void {
  try {
    window.sessionStorage.removeItem(handoffKey(shareId, contentHash));
  } catch {}
}
