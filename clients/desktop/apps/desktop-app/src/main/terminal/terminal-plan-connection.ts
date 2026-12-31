import {
  CORE_CHAT_INGEST_GRANT,
  CoreChatInputDeliveryTerminalResultSchema,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BrowserWindow } from 'electron';
import {
  createTerminalPlanLedger,
  type TerminalPlanLedger,
  type TerminalPlanSession,
} from '../canopy-runtime/daemon-terminal-plan-ledger';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface SavedTerminalPlan {
  readonly reviewedPlanId?: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly text: string;
}

export type TerminalPlanDelivery =
  | { readonly status: 'handedOver' | 'alreadyHandedOver' }
  | { readonly status: 'notSent'; readonly message: string };

export interface TerminalPlanConnection {
  readonly ledger: TerminalPlanLedger;
  prepare(
    projectId: string,
    chat?: Pick<SavedTerminalPlan, 'worktreeId' | 'chatId'>,
  ): Promise<void>;
  deliver(plan: SavedTerminalPlan): Promise<TerminalPlanDelivery>;
}

export type TerminalPlanWindows = () => ReadonlyArray<BrowserWindow | null>;

const lifetime = new AbortController();

async function openSession(): Promise<TerminalPlanSession> {
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('../canopy-runtime/electron-daemon-access');
  const { authorityId } = await getElectronDaemonFilesContext();
  const session = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:chat-ingest',
      authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_CHAT_INGEST_GRANT],
    },
    lifetime.signal,
  );
  return {
    signal: session.signal,
    lease: session.lease,
    get client(): TerminalPlanSession['client'] {
      const { client } = session;
      return {
        signal: client.signal,
        manifest: client.manifest,
        instruction: async (name, params) =>
          CoreChatInputDeliveryTerminalResultSchema.parse(
            await client.instruction(name, params),
          ),
      };
    },
  };
}

let ledger: TerminalPlanLedger | undefined;
let announced: string | undefined;

async function announceLease(plans: TerminalPlanLedger): Promise<void> {
  try {
    await plans.connect();
    const leaseId = plans.leaseId();
    if (leaseId === undefined || leaseId === announced) return;
    announced = leaseId;
    const { planLeaseStarted } = await import('./claude-terminal-plan-sweep');
    await planLeaseStarted(plans);
  } catch (error) {
    logMainProcessWarn('[plan-terminal] No session to save plans on:', error);
  }
}

function followLeases(plans: TerminalPlanLedger): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  void (async (): Promise<void> => {
    const { onElectronDaemonLeaseActive } =
      await import('../canopy-runtime/electron-daemon-access');
    if (stopped) return;
    unsubscribe = onElectronDaemonLeaseActive(() => void announceLease(plans));
    await announceLease(plans);
  })().catch((error: unknown) => {
    logMainProcessWarn('[plan-terminal] Could not follow the leases:', error);
  });
  return () => {
    stopped = true;
    unsubscribe?.();
  };
}

function windowOf(
  windows: TerminalPlanWindows,
  projectId: string,
): BrowserWindow | null {
  const [main, appAdvisor] = windows();
  return (isBotProjectId(projectId) ? appAdvisor : main) ?? null;
}

let connection: TerminalPlanConnection | undefined;

export function startTerminalPlans(windows: TerminalPlanWindows): () => void {
  const plans = (ledger ??= createTerminalPlanLedger(openSession));
  const own: TerminalPlanConnection = {
    ledger: plans,
    prepare: async (projectId, chat) => {
      if (isBotProjectId(projectId)) {
        const { ensureRegisteredAppAdvisorWindow } =
          await import('../app-advisor/initiated-presentation-registration');
        await ensureRegisteredAppAdvisorWindow();
      }
      const window = windowOf(windows, projectId);
      if (
        !window ||
        window.isDestroyed() ||
        window.webContents.isDestroyed() ||
        window.webContents.isCrashed()
      )
        throw new Error('The plan window is not available.');
      if (!chat) return;
      const { getClaudeTerminalSessionService } =
        await import('../integration/claude-terminal-session-service');
      const service = getClaudeTerminalSessionService();
      const { worktreeId, chatId } = chat;
      const state = service.getState(projectId, worktreeId, chatId);
      if (
        service.isLaunching(projectId, worktreeId, chatId) ||
        (state && !['idle', 'exited', 'error'].includes(state.turnState))
      )
        throw new Error('The terminal is busy.');
    },
    deliver: async (plan) => {
      const { deliverSavedPlanToTerminal } =
        await import('./claude-terminal-plan-delivery');
      return deliverSavedPlanToTerminal(plan, {
        ledger: plans,
        getWindow: () => windowOf(windows, plan.projectId),
      });
    },
  };
  connection = own;
  const unfollow = followLeases(plans);
  return () => {
    unfollow();
    if (connection === own) connection = undefined;
  };
}

export function terminalPlanConnection(): TerminalPlanConnection | undefined {
  return connection;
}
