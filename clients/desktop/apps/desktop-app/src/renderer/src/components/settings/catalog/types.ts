import type { SettingsSection } from '@canopy/desktop-shared/types';
import type { SettingsSearchEntry } from '@canopy/ui-app/sidebar';
import type { OfferedProviders } from '../useProviderConnections';

/**
 * What Settings search knows about this person, window and computer when it
 * decides which entries to offer. Each fact is the answer of the hook or
 * predicate that renders the rows it gates (`useSettingsSearchFacts`), so the
 * index and the pages cannot disagree. A fact that needs a read is false
 * until the read has answered: an entry is offered only once its row is
 * known to be there.
 */
export interface SettingsSearchFacts {
  /** Signed in (not a guest) in a window that shows hosted account pages. */
  readonly hostedAccount: boolean;
  /** Work digests are on for this build (the hosted Notifications rows). */
  readonly digests: boolean;
  /** This host can turn emails about installed items on and off. */
  readonly installUpdateEmails: boolean;
  /**
   * This host can turn artifact share emails on and off and shared artifacts
   * are on. Approximate: the row also needs its server read to answer.
   */
  readonly artifactShareEmails: boolean;
  /** Organization projects are on (the personal projects row). */
  readonly orgProjects: boolean;
  /** The Feed is on (the "Agents add to the Feed" row). */
  readonly ledger: boolean;
  /** Learning from chats is on for this build. */
  readonly learnFromChats: boolean;
  /** Code Graph is on (its Files row and its queue on Diagnostics). */
  readonly codeGraph: boolean;
  readonly claudeTuiChats: boolean;
  readonly claudeTuiWorkers: boolean;
  /** Claude Mods are turned on, so their kill switch shows. */
  readonly claudeMods: boolean;
  readonly macOS: boolean;
  /** Dictation runs on this computer. */
  readonly dictation: boolean;
  /** Voice features are on: the Voice tab, which then holds Dictation. */
  readonly voice: boolean;
  /** The operating system lets the app open at sign-in. */
  readonly launchAtLogin: boolean;
  /** A tip or the plan hint was retired, so there are tips to show again. */
  readonly tips: boolean;
  /** The Privacy page shows its rows (not a build without usage sharing). */
  readonly telemetrySharing: boolean;
  /** The brand publishes the list of everything that leaves the device. */
  readonly hostedServicesLink: boolean;
  /** Remote control is read and signed in, so its rows show. */
  readonly remoteSignedIn: boolean;
  /** "One window for all computers" is offered in this window. */
  readonly oneWindow: boolean;
  /** The providers the Providers page lists besides Claude and Codex. */
  readonly providers: OfferedProviders;
  /** The default model has thinking levels. */
  readonly defaultThinking: boolean;
  /** Credits can pay, or a model is saved for them. */
  readonly creditsModel: boolean;
  /** Memory sync is offered and signed in, so its switch shows. */
  readonly memorySync: boolean;
  /** Labs › Steer by default is on, so Models shows its Composer section. */
  readonly steerByDefault: boolean;
  /** Permissions shows its Bots section (`useBotAlwaysAllowSettingShown`). */
  readonly bots: boolean;
  /** Labs experiments main has confirmed as listed, by id. */
  readonly labs: ReadonlySet<string>;
  /** Apps found on this computer for "Open in", by id. */
  readonly openInApps: ReadonlySet<string>;
}

/**
 * A setting the rail's search finds. `tabId` is the rail tab's id
 * (`RAIL_GROUPS` in `SettingsNav.tsx`). `scrollTo` is the `data-testid` of
 * its control, which Settings scrolls to and highlights once the tab opens;
 * without it the tab opens at its top.
 *
 * `shown` says when the control is rendered, from the same facts its row is
 * rendered by; absent, the control is there whenever its tab is. An entry
 * whose control comes and goes with a value on the page (a field that shows
 * only while a switch is on) names the control that holds it instead, so the
 * result always lands.
 */
export interface DesktopSettingsSearchEntry extends SettingsSearchEntry {
  readonly scrollTo?: string;
  readonly shown?: (facts: SettingsSearchFacts) => boolean;
}

/**
 * Where a section that left the rail now lives: the rail tab that holds its
 * rows (a local section) and, optionally, the `data-testid` of the control
 * to bring into view when that section is requested.
 */
export interface SettingsSectionAlias {
  readonly tab: SettingsSection;
  readonly scrollTo?: string;
}

export type SettingsSectionAliases = Partial<
  Record<SettingsSection, SettingsSectionAlias>
>;
