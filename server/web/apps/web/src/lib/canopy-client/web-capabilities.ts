/**
 * The capabilities the web reports for a paired computer, shared by the
 * Portal relay client (`HttpCanopyClient`) and the direct Remote Control
 * client so both start from one baseline.
 */
import type { CanopyCapabilities } from '@canopy/app-core';

/**
 * The web portal is a relay client of a paired desktop session: read-only
 * files, relayed (not locally executed) pipelines/terminals, no local execution
 * or interactive PTY, and URL-driven navigation.
 *
 * `pipelines: 'execute'` is about RELAY, not local execution (CAN-2865): the
 * browser dispatches `portal.pipeline.{run,cancel,resume,retry,rerun}` and the
 * paired desktop runs them. `localExecution` stays `false`, which is what
 * every other run-locally gate reads.
 *
 * `nativeWorktreeOpen` and `panelLayoutControls` are both `false`: the relay
 * has no native IDE/Finder surface, and no panel-layout toggle exists yet
 * (CAN-1485). Both are gated default-deny, so the shared worktree top bar
 * hides those controls on web.
 *
 * `marketplaceOwnedAutomationShares` is `false`: web Marketplace does not list
 * the signed-in user's own automation shares, so the "Shared by me" filter
 * renders nothing here (CAN-3980).
 *
 * `marketplaceOwnedShares` is `true`: every Portal Marketplace tab reads the
 * account share lists with `createdBy=me` for "Shared by me" (CAN-4263). The
 * automation extras above stay off, so web lists team and organization
 * automation shares only.
 *
 * `marketplaceSharedCollectionEdit` is `false`: the shared collection editor
 * picks members from the desktop's local catalog, so web owners Unshare a
 * collection here and edit it in the desktop app (CAN-4263 AC2).
 *
 * `customSkillEdit` is `false`: web has no skill editor, so a custom skill's
 * Customize row shows Edit disabled with a desktop reason (CAN-4844).
 *
 * `automations` and `watchers` are left unset (default-deny): both run on the
 * desktop app, so the shared Workflows row models leave automation rows, the
 * Schedule tab and watcher rows out here (CAN-3981). `workflowManagement` is
 * unset too: the portal has no pipeline delete/enable or automation commands,
 * so Customize workflow rows gate Edit, View runs and Delete… (CAN-4845).
 */
export const WEB_CAPABILITIES: CanopyCapabilities = {
  localExecution: false,
  terminalPty: false,
  // No owner: browser Remote Control is terminal-free. Enable only with an
  // authorized paired terminal panel/state route.
  terminalHistoryRefresh: false,
  fileSystemAccess: 'read',
  voice: false,
  settingsScope: 'api-keys-only',
  pipelines: 'execute',
  routing: 'url',
  overviewNotifications: false,
  chatVisuals: false,
  // Portal and cloud chats write diagrams through the page's async clipboard.
  imageClipboard: true,
  nativeWorktreeOpen: false,
  // A paired desktop writes the worktree summary, and Refresh asks it to.
  taskSummary: true,
  marketplaceOwnedAutomationShares: false,
  marketplaceOwnedShares: true,
  marketplaceSharedCollectionEdit: false,
  customSkillEdit: false,
  panelLayoutControls: false,
  itemGrouping: false,
  workspaceCreation: 'remote-clone',
  workspaceReordering: true,
  worktreeReordering: true,
  workspaceSettings: 'full',
  workspaceRemoval: 'delete',
  worktreeRemoval: 'archive',
  // `portal.worktree.create` / `.update` relay to the paired desktop. Row
  // identity and activity sections keep the shared defaults, so neither is set.
  worktreeCreation: true,
  // `portal.worktree.create` carries `baseWorktreeId` and `forkOpenTabs` to the
  // paired desktop (Branch from).
  worktreeBranching: true,
  worktreeMetadata: true,
  // Repeat-task skill suggestions are detected on the desktop and not relayed
  // to the Portal (CAN-385).
  skillSuggestions: false,
  // The account preference rides the signed-in session, not the paired
  // desktop, so every web adapter serves it (CAN-2334).
  installUpdateEmails: true,
  // Also account-level (CAN-8390). The read answers unavailable where shared
  // artifacts are off, so the row hides itself there.
  artifactShareEmails: true,
  // Web serves `/download`, so the External agents empty state can link to it.
  desktopDownload: true,
  // The paired desktop applies plan mode and runs agent-started forks. Plan
  // approval is a direct Remote Control operation, so only the direct child
  // sets `planReview` (CAN-7435).
  chatWorkflows: { planMode: true, independentFork: true },
};

/**
 * The web's AI Credits checkout: a browser with a billing transport checks
 * out in place (card fields and Stripe), so nothing hands off. Every web
 * `CanopyClient` adapter with a billing client reports it, and the web purchase
 * provider supplies it to surfaces that have no `CanopyClient`.
 */
export const WEB_INLINE_CHECKOUT_CAPABILITIES: Pick<
  CanopyCapabilities,
  'inlineCheckout'
> = { inlineCheckout: true };
