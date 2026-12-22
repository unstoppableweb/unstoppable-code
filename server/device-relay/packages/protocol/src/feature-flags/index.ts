import type { LabsExperimentAvailability } from '../experiments';

/**
 * Client-visible feature flag registry shared by Canopy Desktop and Canopy
 * Web. This module is intentionally environment-neutral — it cannot import
 * Electron, Next.js, Prisma, or any other runtime-bound surface — so both
 * the desktop renderer and the web client can safely depend on it.
 *
 * Server-only flag definitions never live here. The LaunchDarkly evaluation
 * logic that decides each flag's value runs in the desktop main process and
 * in the Next.js server runtime; the result is projected onto this registry
 * shape and shipped to the renderer/client via the transport defined in
 * `packages/desktop-shared/src/types.ts`.
 */

/**
 * Canonical client-visible feature flag registry. Each entry pairs a stable
 * LaunchDarkly key with the two compile-time-known fallback values Canopy
 * needs to distinguish:
 *
 * - `launchDarklyDisabledDefaultValue` applies when LaunchDarkly is not
 *   configured for the current runtime.
 * - `launchDarklyEnabledUnavailableValue` applies when LaunchDarkly is
 *   configured but has not returned a live value yet.
 * - `localOnlyDefaultValue` applies in a local-only desktop build
 *   (docs/local-only-build.md), whatever LaunchDarkly is configured to. A flag
 *   whose feature needs our cloud, relay, gateway, LaunchDarkly or PostHog is
 *   hosted and takes its off value; every other flag copies
 *   `launchDarklyDisabledDefaultValue`. It is listed after the two
 *   LaunchDarkly values because scripts/browser-profiles-build-config.py
 *   matches that adjacent pair in bundled output.
 *
 * Desktop keeps the last live value after LaunchDarkly returns data at least
 * once. Web server evaluation intentionally does not cache live values: a
 * communication error uses the LaunchDarkly-enabled unavailable fallback for
 * that request.
 *
 * To add a new client-visible flag:
 *
 * 1. Confirm the intended values for both LaunchDarkly default modes and
 *    for local-only builds (required: typecheck fails without it).
 * 2. Add a new entry to this object with typed defaults for every mode and
 *    its {@link FeatureFlagOwnership}.
 * 3. Extend {@link ClientFeatureFlagValues} so the value type is pinned per
 *    key (TypeScript will surface every missed update site).
 * 4. Add the matching entries to the default maps below.
 */
interface ClientFeatureFlagDefinition {
  readonly key: string;
  readonly launchDarklyDisabledDefaultValue: boolean | number | string;
  readonly launchDarklyEnabledUnavailableValue: boolean | number | string;
  readonly localOnlyDefaultValue: boolean | number | string;
  readonly ownership: FeatureFlagOwnership;
  readonly description: string;
}

/**
 * Where a flag is evaluated (CAN-4181). `core`: a backend host gates
 * behavior on it (desktop main, the daemon, the web server). `interface`:
 * only UI reads it to decide presentation. `both`: each does. Core serves
 * `core` and `both` flags through `core.featureFlag.*`; an `interface` flag
 * never crosses that contract. A flag nothing reads yet is `interface`
 * until a core host starts gating on it.
 */
export type FeatureFlagOwnership = 'core' | 'interface' | 'both';

export const CLIENT_FEATURE_FLAGS = {
  // On by default (2026-11-29): first run is the split-step dialog. A
  // LaunchDarkly value still decides once it arrives.
  canopyDesktopSplitStepOnboarding: {
    key: 'canopy-desktop-split-step-onboarding',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    // Off: its agents step offers the cloud account and AI Credits, which a
    // local-only build has none of; that build keeps the consent screen and
    // the first-run page.
    localOnlyDefaultValue: false,
    // Only the renderer reads it: the dialog is presentation.
    ownership: 'interface',
    description:
      'The split-step first-run onboarding dialog and the macOS Git dialog.',
  },
  canopyDesktopLabsEarlyAccess: {
    key: 'canopy-desktop-labs-early-access',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description: 'Availability of the account Early access experiment.',
  },
  canopyDesktopLabsLocalSandbox: {
    key: 'canopy-desktop-labs-local-sandbox',
    launchDarklyDisabledDefaultValue: 'hidden',
    launchDarklyEnabledUnavailableValue: 'hidden',
    localOnlyDefaultValue: 'hidden',
    ownership: 'core',
    description: 'Availability of the Local sandbox Labs experiment.',
  },
  // Compact is the default sidebar style (2026-11-25): `on` turns it on for
  // everyone without a saved choice; choosing Advanced saves false.
  canopyDesktopLabsSidebar: {
    key: 'canopy-desktop-labs-sidebar',
    launchDarklyDisabledDefaultValue: 'on',
    launchDarklyEnabledUnavailableValue: 'on',
    localOnlyDefaultValue: 'on',
    ownership: 'core',
    description: 'Availability of the Sidebar experiment.',
  },
  canopyDesktopLabsBots: {
    key: 'canopy-desktop-labs-bots',
    // The only switch for Bots (CAN-10543): `offered` or `on` means Bots
    // are available, `hidden` means off; there is no Labs row or per-user
    // choice. On without LaunchDarkly (CAN-8876), so development builds and
    // tests have Bots. Hidden when LaunchDarkly is configured but
    // unavailable, and in local-only builds, until LaunchDarkly serves it.
    launchDarklyDisabledDefaultValue: 'on',
    launchDarklyEnabledUnavailableValue: 'hidden',
    localOnlyDefaultValue: 'hidden',
    ownership: 'core',
    description: 'Whether Bots are available (the only switch).',
  },
  canopyDesktopLabsStatisticsPage: {
    key: 'canopy-desktop-labs-statistics-page',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'core',
    description: 'Availability of the Statistics page Labs experiment.',
  },
  canopyDesktopLabsAuditTrailPage: {
    key: 'canopy-desktop-labs-audit-trail-page',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'core',
    description: 'Availability of the Audit Trail page Labs experiment.',
  },
  canopyDesktopLabsCustomizeDiscovery: {
    key: 'canopy-desktop-labs-customize-discovery',
    // No reader: New Customize graduated (CAN-9812) and has no Labs entry.
    // Kept registered so remote-control protocol 32 feature-flag snapshots
    // stay readable; retire it with the next protocol bump.
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description:
      'Retired New Customize Labs experiment (graduated); no longer read.',
  },
  canopyDesktopLabsSteerByDefault: {
    key: 'canopy-desktop-labs-steer-by-default',
    // No reader: Steer by default left Labs (CAN-10532); steering is always
    // on. Kept registered so remote-control protocol 32 feature-flag
    // snapshots stay readable; retire it with the next protocol bump.
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description:
      'Retired Steer by default Labs experiment (always on); no longer read.',
  },
  canopyPostHogCaptureEnabled: {
    key: 'canopy-desktop-posthog-capture-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (PostHog): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Allows desktop PostHog capture only within the bundled instrumentation settings.',
  },
  canopyPostHogSessionReplaySampleRate: {
    key: 'canopy-desktop-posthog-session-replay-sample-rate',
    // A percentage ceiling: 100 leaves the build-time rate unchanged.
    launchDarklyDisabledDefaultValue: 100,
    launchDarklyEnabledUnavailableValue: 0,
    // Hosted (PostHog): off in a local-only build.
    localOnlyDefaultValue: 0,
    ownership: 'interface',
    description:
      'Caps desktop PostHog replay sampling at a percentage from 0 to 100; never enables replay by itself.',
  },
  canopyPostHogAutocaptureEnabled: {
    key: 'canopy-desktop-posthog-autocapture-enabled',
    // Matches the capture flag. Release builds always bundle LaunchDarkly, so
    // they fail closed and each environment opts in once its PostHog billing
    // limit covers the added click events.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (PostHog): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Allows desktop PostHog click autocapture, rage clicks, dead clicks, and heatmaps while capture is enabled; never enables capture by itself.',
  },
  canopyLedgerEnabled: {
    key: 'canopy-ledger-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Gates the Agent Ledger local store and core handlers, agent tools, Feed panel, and Feed page.',
  },
  canopyDigestsEnabled: {
    key: 'canopy-digests-enabled',
    // No LaunchDarkly configuration at all means local development, tests, and
    // the E2E harness — where the digest settings, list, detail, and share
    // surfaces need to be reachable without standing up LaunchDarkly.
    launchDarklyDisabledDefaultValue: true,
    // Configured but unreachable stays FAIL-CLOSED, and the asymmetry is the
    // point: every deployed environment sets `LAUNCHDARKLY_SDK_KEY`, so an
    // outage or an evaluation error there takes this branch, not the one
    // above. That matters more for this flag than for a purely visual one —
    // it also gates fan-out, which spends model budget and sends email.
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (Work Digests are generated and delivered by our cloud): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Controls periodic Work Digest generation, delivery, and settings surfaces.',
  },
  canopyCloudSignInRequired: {
    key: 'canopy-cloud-sign-in-required',
    launchDarklyDisabledDefaultValue: false,
    // Flipped false (CAN-934): guest mode lets a new user reach the shell with
    // no account, so the sign-in wall no longer fails closed when LaunchDarkly
    // is configured but has not returned a live value yet. The gate shows only
    // while guest mode is off, which since protocol 32 is never true in a
    // production build (docs/feature-flags.md), so this flag is a retirement
    // candidate.
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (cloud account sign-in): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Requires a connected Canopy Cloud account before the desktop app shell is usable; shows a blocking sign-in splash when disconnected.',
  },
  canopyDesktopBillingSetupGate: {
    key: 'canopy-desktop-billing-setup-gate',
    // A kill switch, on in every state: the gate has no Skip, so a wrongly
    // confirmed "no billing source" would block every new chat until the
    // next release. Turning it off restores the composer; the zero-credit
    // composer fixes and the send refusal stay on.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: true,
    ownership: 'interface',
    description:
      'Shows the billing setup gate (the provider list) in place of a new-chat composer while no source can run a model (billing setup gate, 2026-11-25). A kill switch: off restores the composer.',
  },
  canopyRemoteWebPreview: {
    key: 'canopy-remote-web-preview',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    // Remote Control needs the relay, so a local-only build never offers it.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Lets paired desktop computers open this computer's local web servers over Remote Control (CAN-7705): this computer advertises web preview and dials loopback streams, and Settings → Remote access shows its switch (CAN-7712). Off by default until the controller's preview browser ships.",
  },
  canopyDesktopChatFormat4Promotion: {
    key: 'canopy-desktop-chat-format4-promotion',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Controls whether desktop promotes writable chat scopes to storage format 4. Turning it off stops new promotions and never demotes a promoted scope.',
  },
  canopyDesktopChatFormat4Sweep: {
    key: 'canopy-desktop-chat-format4-sweep',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Controls whether desktop sweeps chat scopes nobody opens to storage format 4 in the background. It needs canopy-desktop-chat-format4-promotion on too; turning it off stops the sweep before its next scope and never demotes a promoted scope.',
  },
  canopyDesktopAntigravityHarnessReleased: {
    key: 'canopy-desktop-antigravity-harness-released',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Releases Antigravity from Labs: drops the Labs badge on Settings, Providers.',
  },
  canopyDesktopClaudeTuiWorkers: {
    key: 'canopy-desktop-claude-tui-workers',
    // Fails open when LaunchDarkly is not configured so local/self-hosted
    // desktop builds preserve existing Claude Worker behavior. Once
    // LaunchDarkly is configured, unavailable evaluation falls back to off and
    // worker mode preferences are treated as read-only `canopy` overrides.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Controls whether desktop Claude Worker terminal-mode settings and execution paths are visible and usable.',
  },
  canopyDesktopClaudeTuiChats: {
    key: 'canopy-desktop-claude-tui-chats',
    // Fails open when LaunchDarkly is not configured so local/self-hosted
    // desktop builds preserve existing Claude Code chat behavior. Once
    // LaunchDarkly is configured, unavailable evaluation falls back to off and
    // chat interface mode preferences are treated as read-only `canopy`
    // overrides.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Controls whether desktop Claude Code chat terminal-mode settings and composer controls are visible and usable.',
  },
  canopyDesktopClaudeModAdmission: {
    key: 'canopy-desktop-claude-mod-admission',
    // On when LaunchDarkly is not configured, so local development builds
    // gate Mods by admission. Release builds bundle a LaunchDarkly client ID,
    // so users get it only where the flag is enabled there.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls personal Claude Mod admission before desktop Claude launches.',
  },
  canopyDesktopClaudeModSurface: {
    key: 'canopy-desktop-claude-mod-surface',
    // As admission: on when LaunchDarkly is not configured (local development),
    // off when it is configured but unavailable. Needs admission on too.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls whether an admitted Claude Mod draws its toasts, status lines and log lines in desktop Claude chats.',
  },
  canopyDesktopChatVisuals: {
    key: 'canopy-desktop-chat-visuals',
    // On when LaunchDarkly is not configured, so local development and tests
    // exercise visuals; release builds always bundle a client ID. Fails closed
    // when LaunchDarkly is configured but unavailable.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls whether desktop chat visuals are offered to agents and whether new visual tool calls can execute.',
  },
  canopyBillingEnabled: {
    key: 'canopy-billing-enabled',
    // On when LaunchDarkly is not configured so local dev exercises billing
    // surfaces without an LD setup. Still fails closed when LaunchDarkly is
    // configured-but-unavailable, so deployed environments preserve today's
    // behavior (AI-Credits gate for data sync)
    // until the flag is explicitly enabled.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (billing): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Gates all Canopy billing surfaces (Stripe payment collection, pricing tiers/trials, native AI credits, billing panels, public pricing page, admin billing API). Off by default; every billing surface checks this one flag server-side.',
  },
  canopyDesktopSuggestedPrompts: {
    key: 'canopy-desktop-suggested-prompts',
    // Kill switch only: the feature degrades safely on its own (generic
    // fallback prompts, inert hidden states), so both fallback modes stay
    // enabled and LaunchDarkly can turn it off remotely if needed.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: true,
    ownership: 'interface',
    description:
      'Controls whether MCP-aware suggested prompts render on the desktop New Task and blank chat empty states.',
  },
  canopySharedAutoModelRouting: {
    key: 'canopy-shared-auto-model-routing',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (Auto routing runs in our cloud): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Controls Jev-powered per-turn Auto model routing and its organization Statistics attribution.',
  },
  canopyDesktopCloudChats: {
    key: 'canopy-desktop-cloud-chats',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (cloud chats): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Temporary: cloud cowork chats in the desktop sidebar and chat view through the web core (CAN-4185); remove at CAN-4186 rollout.',
  },
  canopyDesktopCloudCopyInstalledSkills: {
    key: 'canopy-desktop-cloud-copy-installed-skills',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (cloud copies of installed skills): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Temporary: a desktop cloud chat's picker offers skills installed from GitHub, a URL or a local folder for a private cloud copy (CAN-6943); main refuses them while off.",
  },
  /**
   * @deprecated Retained for shipped builds; no current code reads it. Free
   * access is the only mode: the subscription tier system and its money
   * movement were removed. Keep the declaration and the LaunchDarkly flag
   * (serving `true`, client-side availability unchanged) until telemetry shows
   * no live build older than that removal, then delete both.
   */
  canopyFreeAccessEnabled: {
    key: 'canopy-free-access-enabled',
    // CAN-3926. Older desktop and web builds read this flag directly. With
    // LaunchDarkly not configured they present free mode; with LaunchDarkly
    // configured but unavailable they present tier mode. The current server
    // no longer moves subscription money in any flag state, so an OFF
    // evaluation only changes what those older clients render.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (billing (deprecated)): off in a local-only build.
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Deprecated: retained for shipped builds. Makes every app feature free for signed-in users in older clients; no current code reads it.',
  },
  canopyDesktopMemoryLearnFromChats: {
    key: 'canopy-desktop-memory-learn-from-chats',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description: 'Learn local memory from eligible completed chat turns.',
  },
  canopyDesktopSlackOrchestratorRequests: {
    key: 'canopy-desktop-slack-orchestrator-requests',
    // On without LaunchDarkly, so local development shows and serves it; off
    // when LaunchDarkly is configured but unavailable (CAN-7604).
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted (Slack reaches this computer through the web): off in a
    // local-only build.
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers Slack requests to the Orchestrator: shows Slack under Settings → Connections (Messaging apps) on web and desktop, where a person links it and, on desktop, turns on this computer's listening, resolves their Slack mentions to the linked computer, desktop main serves a Slack session's send only while it is on, and the web Slack events endpoint records and announces mentions only while it is on for their workspace.",
  },
  canopyDesktopWebhookOrchestratorRequests: {
    key: 'canopy-desktop-webhook-orchestrator-requests',
    // Off in every state until the channel ships (CAN-9004): without
    // LaunchDarkly, when LaunchDarkly is configured but unavailable, and in a
    // local-only build, since the channel reaches this computer through the
    // web. Its row in Settings → Connections is hidden while it is off.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers the personal webhook to the Orchestrator (CAN-9006): shows Webhook under Settings → Connections → Messaging apps on web and desktop, lets a person create webhook tokens, and desktop main serves a webhook session's send only while it is on.",
  },
  canopyDesktopWebhookWorkflows: {
    key: 'canopy-desktop-webhook-workflows',
    // Off in every state until workflow webhooks ship: without LaunchDarkly,
    // when LaunchDarkly is configured but unavailable, and in a local-only
    // build, since requests reach this computer through the web. It applies
    // on top of the personal webhook flag: Workflow webhooks shows under
    // Settings → Connections → Webhooks and on a workflow's Trigger tab only
    // while both are on.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers workflow webhooks: shows Workflow webhooks under Settings → Connections → Webhooks and on a workflow's Trigger tab, lets a person enable a workflow binding and its tokens, accepts the public workflow run and status endpoints, and desktop main serves a workflow webhook session's binding calls only while it is on.",
  },
  // Phone voice calls (CAN-8781): a paired phone talks with this computer's
  // voice agent on every desktop platform. On without LaunchDarkly, off
  // when it is configured but unavailable.
  canopySharedPhoneVoiceCalls: {
    key: 'canopy-shared-phone-voice-calls',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted: a call reaches the computer through the device relay and gets
    // its TURN credentials from our web server.
    localOnlyDefaultValue: false,
    // Desktop main serves calls on it and the web core issues TURN
    // credentials on it; phones learn of calls from `features.voiceCall`.
    ownership: 'core',
    description:
      'Phone voice calls: a paired phone talks with the voice agent on this computer (CAN-8781).',
  },
  // Bot modes (CAN-10150): the one rollout switch for every Bot modes slice
  // (instructions CAN-10153, enforcement, the mode picker). Off in every
  // state until the release slice turns it on.
  canopyDesktopBotModes: {
    key: 'canopy-desktop-bot-modes',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    // Main reads it for instructions and enforcement; the renderer reads it
    // for the mode picker, settings, the chat-header badge (CAN-10158) and
    // the Decided rows (CAN-10156).
    ownership: 'both',
    description:
      "Bot modes: each Bot's turn carries the instructions for its effective mode (read-only, asks first, decides small things or autopilot), with its enforcement, the Bot mode dialog, the chat-header badge and the mode settings.",
  },
  // Bot modes shell enforcement (CAN-10155): with canopyDesktopBotModes also
  // on, a Bot's shell and native tool calls, scheduled commands and turns on
  // harnesses without a per-call check follow its mode. A separate release
  // gate: on only after builds and tests have their own tool (CAN-10170).
  canopyDesktopBotModesShell: {
    key: 'canopy-desktop-bot-modes-shell',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      "Bot modes shell enforcement: below Autopilot a Bot's shell commands and unknown tools are refused, and its file writes stay in its folder and the temp folder.",
  },
  // Bot work: a Bot's durable record of its work, its check-ins and the
  // limit on its unprompted suggestions. On in every state: a kill switch.
  // The Bots gate must also be on.
  canopyDesktopBotWork: {
    key: 'canopy-desktop-bot-work',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: true,
    // Main gives Bots the work tools and the daemon delivers check-ins; the
    // renderer shows the Work panel, the chat line and the settings rows.
    ownership: 'both',
    description:
      "Bot work: each Bot keeps a record of its work in a Work panel, can check in on due work, and needs the host's grant for an unprompted suggestion.",
  },
  // Bot triggers (CAN-9823): the one release switch for every Bot triggers
  // slice (the Triggers tab and settings CAN-10216, delivery, each source).
  // Off in every state until the release.
  canopyDesktopBotTriggers: {
    key: 'canopy-desktop-bot-triggers',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    // The renderer shows the Triggers tab on it; main refuses a triggers
    // save while it is off.
    ownership: 'both',
    description:
      "Bot triggers: a Bot's Triggers tab in its settings, where Linear, GitHub and webhook events are set up to start it.",
  },
  // Live share (CAN-10118, D27): owners invite people by email to watch a
  // worktree or Cowork entry on their computer. On without LaunchDarkly, off
  // when it is configured but unavailable (Aaron Quirk, 2026-12-13). The web
  // core evaluates it for the owner: it gates `core.liveShare.*` owner
  // operations and the live-share relay token mint. A viewer with a live
  // grant is never blocked by their own value.
  canopyLiveShare: {
    key: 'canopy-live-share',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    // Hosted: grants live on the web server and viewers reach the owner's
    // computer through the device relay.
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Live share: owners invite people by email to watch a worktree or Cowork entry on their computer, and the web server mints live-share relay tokens for those grants (CAN-10166).',
  },
} as const satisfies Record<string, ClientFeatureFlagDefinition>;

/**
 * Convenience union of every registered flag's TypeScript handle (the
 * property name on {@link CLIENT_FEATURE_FLAGS}). Useful in call sites that
 * want to refer to a flag by its registry key rather than its LaunchDarkly
 * string.
 */
export type ClientFeatureFlagName = keyof typeof CLIENT_FEATURE_FLAGS;

/**
 * Closed union of every LaunchDarkly key surfaced to clients. Type-level
 * source of truth for IPC bridge declarations, web client hooks, and the
 * `requiredFeatureFlag` marker on App Advisor action metadata.
 */
export type ClientFeatureFlagKey =
  (typeof CLIENT_FEATURE_FLAGS)[ClientFeatureFlagName]['key'];

type CoreOwnedFlag = Extract<
  (typeof CLIENT_FEATURE_FLAGS)[ClientFeatureFlagName],
  { ownership: 'core' | 'both' }
>;

/** A flag core evaluates: owned by core or shared with interfaces. */
export type CoreFeatureFlagKey = CoreOwnedFlag['key'];

/** The keys `core.featureFlag.*` serves (CAN-4181). */
export const CORE_FEATURE_FLAG_KEYS: ReadonlySet<CoreFeatureFlagKey> = new Set(
  Object.values(CLIENT_FEATURE_FLAGS)
    .filter((flag): flag is CoreOwnedFlag => flag.ownership !== 'interface')
    .map((flag) => flag.key),
);

export function isCoreFeatureFlagKey(key: string): key is CoreFeatureFlagKey {
  return Object.values(CLIENT_FEATURE_FLAGS).some(
    (flag) => flag.key === key && flag.ownership !== 'interface',
  );
}

/**
 * Map of every registered client-visible flag key to its evaluated value
 * type. Extending the registry MUST extend this type so consumers cannot
 * accidentally read an undeclared key.
 */
export type ClientFeatureFlagValues = {
  [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]: number;
  [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]: boolean;
};

/**
 * Default mode used when creating an in-code fallback snapshot.
 *
 * - `launchdarkly_disabled` means LaunchDarkly is not configured, so the app
 *   should preserve its non-LaunchDarkly behavior.
 * - `launchdarkly_enabled_unavailable` means LaunchDarkly is configured but
 *   the evaluator cannot supply data yet. This should usually be the more
 *   conservative value. Desktop uses this until the first successful
 *   evaluation and then keeps the last live value across transient
 *   LaunchDarkly failures. Web server evaluation uses this on each
 *   communication failure.
 */
export type FeatureFlagDefaultMode =
  | 'launchdarkly_disabled'
  | 'launchdarkly_enabled_unavailable';

/**
 * Default values used when LaunchDarkly is not configured for the current
 * runtime. The keys here MUST match the runtime evaluator's projection so
 * consumers always see a full set of flag values.
 *
 * The object is `readonly` at the type level but consumers MUST NOT mutate
 * it directly. Use {@link getClientFeatureFlagDefaults} or
 * {@link getDefaultFeatureFlagSnapshot} to obtain a fresh object whose
 * `values` can be safely mutated by the caller.
 */
export const CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.launchDarklyDisabledDefaultValue,
  };

/**
 * Fallback values used while LaunchDarkly is configured but unavailable.
 * Desktop uses these until it has a live value cached; web server evaluation
 * uses them on each LaunchDarkly communication failure.
 *
 * The object is `readonly` at the type level but consumers MUST NOT mutate
 * it directly. Use {@link getClientFeatureFlagDefaults} or
 * {@link getDefaultFeatureFlagSnapshot} to obtain a fresh object whose
 * `values` can be safely mutated by the caller.
 */
export const CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.launchDarklyEnabledUnavailableValue,
  };

/**
 * Values used in a local-only desktop build (docs/local-only-build.md),
 * whatever LaunchDarkly is configured to. Only hosted flags differ from
 * {@link CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS}. Web never reads
 * this map.
 *
 * The object is `readonly` at the type level but consumers MUST NOT mutate
 * it directly. Use {@link getLocalOnlyClientFeatureFlagDefaults}.
 */
export const CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.localOnlyDefaultValue,
  };

/** A fresh copy of {@link CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS}. */
export function getLocalOnlyClientFeatureFlagDefaults(): ClientFeatureFlagValues {
  return { ...CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS };
}

/**
 * Backward-compatible alias for defaults used when LaunchDarkly is not
 * configured. Prefer the explicit default maps in new code so call sites make
 * the LaunchDarkly mode clear.
 */
export const CLIENT_FEATURE_FLAG_DEFAULTS =
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS;

/** Flag keys whose values are Labs experiment availabilities. */
export const LABS_EXPERIMENT_FLAG_KEYS: ReadonlySet<string> = new Set([
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key,
]);

export function isLabsExperimentFlagKey(key: string): boolean {
  return LABS_EXPERIMENT_FLAG_KEYS.has(key);
}

export function getClientFeatureFlagDefaults(
  mode: FeatureFlagDefaultMode,
): ClientFeatureFlagValues {
  return mode === 'launchdarkly_disabled'
    ? { ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS }
    : { ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS };
}

export function getClientFeatureFlagDefaultValue(
  key: ClientFeatureFlagKey,
  mode: FeatureFlagDefaultMode,
): ClientFeatureFlagValues[ClientFeatureFlagKey] {
  return getClientFeatureFlagDefaults(mode)[key];
}

/**
 * Returns true only when a snapshot carries an explicitly enabled flag value
 * from a configured LaunchDarkly lifecycle. This is useful for dark-launched
 * surfaces that must stay hidden when LaunchDarkly is absent, even if the
 * flag's LaunchDarkly-disabled default preserves older behavior elsewhere.
 */
export function isClientFeatureFlagConfirmedEnabled(
  snapshot: Pick<FeatureFlagSnapshot, 'status' | 'values'>,
  key: ClientFeatureFlagKey,
): boolean {
  return snapshot.status !== 'not_configured' && snapshot.values[key] === true;
}

function inferDefaultModeFromStatus(
  status: FeatureFlagSnapshotStatus,
): FeatureFlagDefaultMode {
  return status === 'not_configured'
    ? 'launchdarkly_disabled'
    : 'launchdarkly_enabled_unavailable';
}

/**
 * Lifecycle status of a feature flag snapshot.
 *
 * - `not_configured` — LaunchDarkly is not configured for the current
 *   runtime; LaunchDarkly-disabled defaults are in effect.
 * - `initializing` — the evaluator is starting and has not produced a
 *   verdict yet; LaunchDarkly-enabled unavailable fallbacks are in effect
 *   unless the evaluator deliberately preserves prior live values.
 * - `ready` — the evaluator has returned at least one verdict and the
 *   snapshot reflects live LaunchDarkly state.
 * - `error` — the evaluator hit an error. Values are the evaluator's chosen
 *   fallback values: desktop may preserve prior live values, while web server
 *   evaluation uses LaunchDarkly-enabled unavailable fallbacks.
 */
export type FeatureFlagSnapshotStatus =
  | 'not_configured'
  | 'initializing'
  | 'ready'
  | 'error';

/**
 * Wire envelope used by both desktop main → renderer and web server →
 * client to deliver feature flag verdicts.
 *
 * `updatedAt` is an ISO-8601 string so the snapshot is JSON-serializable
 * across IPC and HTTP boundaries without timezone ambiguity. `initialized`
 * stays `false` until the underlying evaluator has produced at least one
 * verdict, even when `values` already holds defaults — consumers that need
 * to distinguish "default while initializing" from "default after error"
 * MUST inspect `status` instead of `initialized`.
 */
export interface FeatureFlagSnapshot {
  values: ClientFeatureFlagValues;
  status: FeatureFlagSnapshotStatus;
  initialized: boolean;
  updatedAt: string;
  error: string | null;
}

/**
 * Build a fresh snapshot whose `values` is a brand-new object cloned from the
 * appropriate default map for the supplied status. Callers can safely mutate
 * the returned snapshot without affecting a registry default or any other
 * outstanding snapshot.
 *
 * @param status Defaults to `'not_configured'` — the right answer for
 *   callers that simply need a baseline before the evaluator initializes.
 * @param error Defaults to `null`; supply a string when minting a snapshot
 *   that represents an evaluator failure.
 * @param mode Defaults from `status`: `not_configured` uses
 *   `launchdarkly_disabled`, while every other status uses
 *   `launchdarkly_enabled_unavailable`.
 */
export function getDefaultFeatureFlagSnapshot(
  status: FeatureFlagSnapshotStatus = 'not_configured',
  error: string | null = null,
  mode: FeatureFlagDefaultMode = inferDefaultModeFromStatus(status),
): FeatureFlagSnapshot {
  return {
    values: getClientFeatureFlagDefaults(mode),
    status,
    initialized: false,
    updatedAt: new Date(0).toISOString(),
    error,
  };
}
