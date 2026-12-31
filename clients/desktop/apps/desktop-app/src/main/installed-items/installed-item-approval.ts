import type { InstalledItemUninstallTarget } from '@canopy/protocol/installed-items';
import type {
  HarnessCompatibilityHarness,
  ItemHarnessCompanion,
} from '@canopy/protocol/plugins';
import { marketplaceDisplayName } from '@canopy/ui-shared/lib/official-marketplace-products';
import type {
  ApprovalCheckDisplay,
  ApprovalSessionHandle,
} from '../approvals/approval-service';

/**
 * What an agent's uninstall asks approval for (CAN-9864): the target and
 * every linked copy the request will send as its `companions`
 * (`linkedCopiesForUninstall`). The approval is bound to `copies`: the port
 * refuses when a copy outside it appears before the write, and sends no
 * copy it does not name.
 */
export interface InstalledItemUninstallApprovalRequest {
  readonly target: InstalledItemUninstallTarget;
  readonly copies: readonly ItemHarnessCompanion[];
}

const HARNESS_NAMES: Readonly<Record<HarnessCompatibilityHarness, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

function copyLabel(copy: ItemHarnessCompanion): string {
  const harnesses = copy.harnesses.map((harness) => HARNESS_NAMES[harness]);
  return `${copy.item.pluginName} from ${marketplaceDisplayName(copy.item.marketplaceId)}${
    harnesses.length > 0 ? ` (${harnesses.join(', ')})` : ''
  }`;
}

/**
 * The approval identity of an agent's uninstall. An uninstall that also
 * removes linked copies has its own identity (CAN-9864), so an allow rule a
 * person saved for the plain uninstall, which never removed copies, does not
 * silently grant removing them: the person sees the copy list at least once.
 * A denial saved for the plain uninstall still blocks it: the approval
 * engine's `DENIALS_ALSO_BLOCKING` maps this identity to the plain one.
 */
export function installedItemUninstallCheck(
  request: InstalledItemUninstallApprovalRequest,
): { readonly kind: 'tool'; readonly toolName: string } {
  return {
    kind: 'tool',
    toolName:
      request.copies.length > 0
        ? 'installed_items.uninstall_with_copies'
        : 'installed_items.uninstall',
  };
}

/**
 * The one approval prompt for an agent's `installed_items.uninstall`, shared
 * by the chat sessions, App Advisor and the action port's own approval. A
 * plugin's prompt names every linked copy its request removes.
 */
export function installedItemUninstallApproval(
  request: InstalledItemUninstallApprovalRequest,
  toolUseId: string | undefined,
): ApprovalCheckDisplay {
  const { target, copies } = request;
  const base =
    target.kind === 'account-mcp'
      ? 'Remove this connection and its login from the account.'
      : target.kind === 'mcp-server'
        ? 'Remove this device server, all its configurations and their sign-ins.'
        : 'Remove this installed item and its saved selections.';
  return {
    title: 'Uninstall installed item',
    description:
      copies.length > 0
        ? `${base} Also removes the copies its Add installed for other harnesses: ${copies.map(copyLabel).join('; ')}.`
        : base,
    details: {
      ...installedItemUninstallCheck(request),
      inputSummary: JSON.stringify(
        copies.length > 0
          ? { target, companions: copies.map((copy) => copy.item) }
          : target,
      ),
    },
    toolUseId,
  };
}

export async function authorizeInstalledItemUninstall(
  approval:
    | Pick<ApprovalSessionHandle, 'check' | 'invalidatePending'>
    | undefined,
  request: InstalledItemUninstallApprovalRequest,
  context?: { toolUseId?: string; signal?: AbortSignal },
): Promise<boolean> {
  if (!approval || context?.signal?.aborted) return false;
  const cancel = (): void => approval.invalidatePending?.();
  context?.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await approval.check(
      installedItemUninstallCheck(request),
      installedItemUninstallApproval(request, context?.toolUseId),
    );
    return result.decision === 'allow' && !context?.signal?.aborted;
  } finally {
    context?.signal?.removeEventListener('abort', cancel);
  }
}
