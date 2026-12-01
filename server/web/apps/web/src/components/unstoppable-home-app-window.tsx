import {
  CUSTOMIZE_LABEL,
  ORCHESTRATOR_LABEL,
} from '@canopy/protocol/ui-labels';
import type { JSX } from 'react';
import { MacWindowControls } from '@canopy/ui-shared/components/MacWindowControls';
import { DisplayAvatar } from '@canopy/ui-shared/primitives/DisplayAvatar';
import { HeroChatPreview } from './marketing-hero-chat-preview';
import { HeroChatMarkup } from './marketing-hero-chat-markup';
import { ComposerToolbar } from './marketing-hero-composer-toolbar';
import Image from 'next/image';
import {
  AppAdvisorIcon,
  ArrowUp,
  BackIcon,
  BellIcon,
  ChevronDownMediumIcon,
  ChevronRightMediumIcon,
  ChipSimpleIcon,
  CostIcon,
  CircleCheckIcon,
  ClaudeIcon,
  CodexIcon,
  CursorIcon,
  CustomizeIcon,
  EditBigIcon,
  FileIcon,
  ForwardIcon,
  GitCommitIcon,
  GitPullRequestIcon,
  GlobeIcon,
  MagnifyingGlassIcon,
  PersonIcon,
  PlusMediumIcon,
  RaisedHandIcon,
  SettingsIcon,
  StorefrontIcon,
  SidebarHiddenLeftWideIcon,
  Users,
  WorkflowsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { DotsGlyph, LukonLogo } from '@/components/unstoppable-home-mockups';
import styles from './unstoppable-home-app-window.module.css';

/**
 * Static, decorative mockup of the desktop app window rendered inside the
 * homepage hero's black panel. Pixel-faithful to Figma node 48:16961
 * (1080x700): the sidebar (220) | chat pane (560) | side panels (300).
 * The scene matches the "Quiet until it's your turn" card: one task waits
 * on the visitor and the rest work or wait in the background.
 *
 * It has no interactivity and no focusable content, so the whole tree is
 * `aria-hidden`. Glyphs come from the shared app icon set where a matching
 * export exists; the remaining glyphs are embedded verbatim from the design
 * export below so nothing here is hand-drawn.
 */
/**
 * The chrome (sidebar, top bar, tabs, activity panel) is decorative and hidden
 * from assistive technology. The composer is real: visitors can type a prompt
 * and send it, and the transcript answers with the desktop download link.
 */
export function HomeHeroAppWindow({
  interactive = true,
}: {
  interactive?: boolean;
}): JSX.Element {
  return (
    <div data-testid="home-hero-app-window" className={styles.window}>
      <WindowBar />
      <div className={styles.frame}>
        <Sidebar />
        <div className={styles.main}>
          {interactive ? <HeroChatPreview /> : <HeroChatMarkup />}
          <ActivityPanel />
        </div>
      </div>
    </div>
  );
}

const NAV_ITEMS: readonly { label: string; icon: JSX.Element }[] = [
  { label: 'New task', icon: <EditBigIcon size="sm" /> },
  { label: ORCHESTRATOR_LABEL, icon: <AppAdvisorIcon size="sm" /> },
  { label: 'Workflows', icon: <WorkflowsIcon size="sm" /> },
  { label: CUSTOMIZE_LABEL, icon: <CustomizeIcon size="sm" /> },
  { label: 'More', icon: <DotsGlyph size={15} /> },
];

/**
 * The bar across the top of the window: window controls over the sidebar,
 * then the open worktree and its actions. The real bar also carries CI,
 * Split PR, Merge and panel toggles; the hero leaves those out to stay legible.
 */
function WindowBar(): JSX.Element {
  return (
    <div aria-hidden="true" className={styles.windowBar}>
      <div className={styles.titlebar}>
        <TrafficLights />
        <div className={styles.titleActions}>
          <span className={styles.titleButton}>
            <SidebarHiddenLeftWideIcon size="sm" />
          </span>
          <div className={styles.titleNav}>
            <span className={styles.titleButton}>
              <BackIcon size="sm" />
            </span>
            {/* Forward has no history here, so it stays disabled with no hover. */}
            <span className={styles.titleNavForward}>
              <ForwardIcon size="sm" />
            </span>
          </div>
        </div>
        <span className={`${styles.titleChip} ${styles.titleButton}`}>
          <ChipSimpleIcon size="sm" />
        </span>
      </div>
      <div className={styles.topbar}>
        {PROJECT_MARKS.code}
        <div className={styles.breadcrumb}>
          <p className={styles.crumb}>Fix theme flash</p>
          <span className={styles.crumbSeparator}>
            <ChevronRightMediumIcon size={12} />
          </span>
          <p className={`${styles.crumb} ${styles.crumbMuted}`}>main</p>
        </div>
        <div className={styles.topbarActions}>
          <span className={styles.topbarLink}>
            <GitPullRequestIcon size="sm" />
            #128
          </span>
          <span className={styles.topbarLink} data-tone="accent">
            <GitCommitIcon size="sm" />
            Commit & push
          </span>
          <div className={styles.openIn}>
            <div className={styles.openInLabel}>
              <span>Open in</span>
              <Image
                className={styles.openInIcon}
                src="/landing/home/editor-app-icon.png"
                alt=""
                width={15}
                height={15}
              />
            </div>
            <div className={styles.openInCaret}>
              <span className={styles.openInDivider} />
              <span className={styles.openInCaretButton}>
                <ChevronDownMediumIcon size={12} />
              </span>
            </div>
          </div>
          <div className={styles.launch}>Launch</div>
          <span className={styles.topbarMore}>
            <DotsGlyph size={15} />
          </span>
        </div>
      </div>
    </div>
  );
}

function Sidebar(): JSX.Element {
  return (
    <div aria-hidden="true" className={styles.sidebar}>
      <div className={styles.sidebarBody}>
        {/* The context picker, with Activity and Search as buttons beside it. */}
        <div className={styles.contextRow}>
          <div className={styles.contextPicker}>
            <PersonIcon size="sm" />
            <span>Personal</span>
            <ChevronDownMediumIcon size={12} />
          </div>
          <span className={styles.titleButton}>
            <BellIcon size="sm" />
          </span>
          <span className={styles.titleButton}>
            <MagnifyingGlassIcon size="sm" />
          </span>
        </div>
        <div className={styles.nav}>
          {NAV_ITEMS.map((item) => (
            <div key={item.label} className={styles.navRow}>
              {item.icon}
              <p className={`${styles.navLabel} ${styles.truncate}`}>
                {item.label}
              </p>
            </div>
          ))}
        </div>

        <div className={styles.workspaces}>
          <p className={styles.sectionLabel}>Chats</p>
          <SidebarRow title="Release notes" age="2d" />

          <p className={styles.sectionLabel}>Projects</p>

          {/* A code project: one row per worktree, its name and diff beneath. */}
          <div className={styles.projectRow}>
            {PROJECT_MARKS.code}
            <p className={`${styles.projectName} ${styles.truncate}`}>Lukon</p>
          </div>
          <SidebarRow
            selected
            title="Fix theme flash"
            sub="otter"
            added={152}
            age="2m"
            trailing={<DoneCheck />}
          />
          {/* The one task waiting on the visitor: the only lit row. */}
          <SidebarRow
            attention
            title="Add checkout tests"
            sub="heron"
            added={96}
            age="5m"
          />
          <SidebarRow
            title="Nav a11y audit"
            sub="marten"
            added={64}
            trailing={<WorkingSpinner />}
          />
          <SidebarRow title="Dependency updates" sub="Scheduled for 9:00" />

          <div className={styles.rowSpacer} />

          {/* A cowork project has no worktrees, so its chats carry no subline. */}
          <div className={styles.projectRow}>
            {PROJECT_MARKS.cowork}
            <p className={`${styles.projectName} ${styles.truncate}`}>
              Marketing
            </p>
          </div>
          <SidebarRow title="Launch post" age="3h" trailing={<DoneCheck />} />
        </div>
      </div>

      <div className={styles.sidebarFooter}>
        <div className={styles.accountRow}>
          <Avatar />
          <p className={`${styles.accountName} ${styles.truncate}`}>
            Daniil Bondarenko
          </p>
          <span className={styles.settingsButton}>
            <RaisedHandIcon size="sm" />
          </span>
          <span className={styles.settingsButton}>
            <SettingsIcon size="sm" />
          </span>
        </div>
      </div>
    </div>
  );
}

function DoneCheck(): JSX.Element {
  return (
    <span className={styles.doneCheck}>
      <CircleCheckIcon size="sm" />
    </span>
  );
}

/** One sidebar row: a leading dot, the title, then its state and age. */
function SidebarRow({
  title,
  sub,
  added,
  age,
  trailing,
  attention = false,
  selected = false,
}: {
  title: string;
  sub?: string;
  added?: number;
  age?: string;
  trailing?: JSX.Element;
  attention?: boolean;
  selected?: boolean;
}): JSX.Element {
  return (
    <div
      className={`${styles.chatRow} ${sub ? styles.chatRowTall : ''} ${
        selected ? styles.chatRowSelected : ''
      }`}
    >
      <span className={styles.dotSlot}>
        <span className={attention ? styles.attentionDot : styles.rowDot} />
      </span>
      <div className={styles.chatText}>
        <p
          className={`${styles.chatTitle} ${
            selected ? styles.chatTitleSelected : ''
          }`}
        >
          {title}
        </p>
        {sub && (
          <p className={`${styles.chatBranch} ${styles.truncate}`}>
            {sub}
            {added !== undefined && (
              <span className={styles.chatDiffAdded}> +{added}</span>
            )}
          </p>
        )}
      </div>
      {trailing}
      {age && <span className={styles.rowAge}>{age}</span>}
    </div>
  );
}

/** Reply shown once a visitor sends a prompt from the composer. */

/** The composer's action row; `send` is the trailing control. */
/*
 * App icons carry their size as an inline style, so the large capture
 * passes bigger sizes through props instead of CSS. The plus glyph draws
 * small inside its viewBox, so it gets a few extra pixels to read the same.
 */
/**
 * Static, decorative copy of the composer for the "Stay on the frontier"
 * card graphic (Figma 64:46473): the live composer's chrome at the design's
 * larger 318x132 size, without the activity spinner, nothing focusable.
 */
export function ComposerPreview(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={`${styles.composer} ${styles.composerLarge}`}
    >
      <div className={styles.placeholder}>
        <p className={styles.placeholderText}>Ask anything</p>
      </div>
      <ComposerToolbar
        scale="large"
        send={
          <span className={`${styles.roundButton} ${styles.roundButtonFilled}`}>
            <ArrowUp size={16} />
          </span>
        }
        spinner={false}
      />
    </div>
  );
}

/**
 * Three distinct worktrees, with their pull requests readable at a glance.
 */
export function ParallelPreview(): JSX.Element {
  const tasks = [
    {
      agent: 'claude',
      Icon: ClaudeIcon,
      title: 'Fix theme flash',
      branch: 'fix/theme-flash',
      pr: '#128426',
      status: 'Merged',
      added: 128,
      removed: 34,
    },
    {
      agent: 'codex',
      Icon: CodexIcon,
      title: 'Add checkout tests',
      branch: 'test/checkout',
      pr: '#128427',
      status: 'In review',
      added: 96,
      removed: 8,
    },
    {
      agent: 'cursor',
      Icon: CursorIcon,
      title: 'Nav a11y audit',
      branch: 'fix/nav-a11y',
      pr: '#128428',
      status: 'Running checks',
      added: 64,
      removed: 12,
    },
  ];
  return (
    <div
      aria-hidden="true"
      className={styles.deck}
      data-testid="parallel-pr-preview"
    >
      <div className={styles.deckForeground}>
        {tasks.map(
          ({ agent, Icon, title, branch, pr, status, added, removed }) => (
            <div className={styles.deckCard} data-pr-agent={agent} key={agent}>
              <span className={styles.deckProvider}>
                <Icon
                  size="xl"
                  color={agent === 'claude' ? '#DA724E' : undefined}
                />
              </span>
              <div className={styles.deckText}>
                <p className={`${styles.deckTitle} ${styles.truncate}`}>
                  {title}
                </p>
                <p className={`${styles.deckSub} ${styles.truncate}`}>
                  {branch}
                </p>
                <div className={styles.deckMeta}>
                  <p className={styles.deckStatus} data-pr-status={status}>
                    {pr} · {status}
                  </p>
                  <p className={styles.deckStats}>
                    <span className={styles.deckAdded}>+{added}</span>
                    <span className={styles.deckRemoved}>−{removed}</span>
                  </p>
                </div>
              </div>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

const REVIEW_PASSES: readonly {
  title: string;
  agent: 'claude' | 'codex';
  progress: number;
}[] = [
  { title: 'Claude Review', agent: 'claude', progress: 72 },
  { title: 'Codex Review', agent: 'codex', progress: 31 },
];

const REVIEW_SEVERITIES: readonly {
  label: string;
  count: number;
  tone: 'minor' | 'important' | 'critical';
}[] = [
  { label: 'Minor', count: 1, tone: 'minor' },
  { label: 'Important', count: 4, tone: 'important' },
  { label: 'Critical', count: 2, tone: 'critical' },
];

/**
 * The product's 3x3 thinking spinner, frozen on one of three frames so the
 * captures read as agents caught at different moments.
 */
function DeckSpinner({ frame }: { frame: 0 | 1 | 2 }): JSX.Element {
  return (
    <span className={styles.deckSpinner} data-frame={frame}>
      {Array.from({ length: 9 }, (_, index) => (
        <span className={styles.deckSpinnerDot} key={index} />
      ))}
    </span>
  );
}

/**
 * Static capture for the "Review with Claude and Codex" card (Figma 65:9832):
 * both review passes in flight, each with its progress tinted behind the row,
 * and the findings so far grouped by severity.
 */
export function ReviewPreview(): JSX.Element {
  return (
    <div aria-hidden="true" className={styles.review}>
      {REVIEW_PASSES.map(({ title, agent, progress }, index) => (
        <div className={styles.reviewPass} key={title}>
          <span
            className={styles.reviewProgress}
            style={{ width: `${progress}%` }}
          />
          <span className={styles.deckIcon}>
            {agent === 'claude' ? (
              <ClaudeIcon size={20} />
            ) : (
              <CodexIcon size={20} />
            )}
          </span>
          <p className={`${styles.deckTitle} ${styles.truncate}`}>{title}</p>
          <p className={styles.reviewPercent}>{progress}%</p>
          <span className={styles.deckIcon}>
            <DeckSpinner frame={index === 0 ? 1 : 2} />
          </span>
        </div>
      ))}
      <div className={styles.reviewSummary}>
        {REVIEW_SEVERITIES.map(({ label, count, tone }) => (
          <div className={styles.reviewSeverity} key={label}>
            <p className={styles.reviewSeverityLabel}>{label}</p>
            <p className={styles.reviewSeverityCount}>
              <span className={styles.reviewSeverityIcon} data-tone={tone} />
              {count}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

const QUIET_ROWS: readonly {
  agent: 'claude' | 'codex' | 'cursor';
  title: string;
  note: string;
  state: 'working' | 'waiting' | 'idle';
}[] = [
  {
    agent: 'claude',
    title: 'Fix theme flash',
    note: 'Working',
    state: 'working',
  },
  {
    agent: 'codex',
    title: 'Add checkout tests',
    note: 'Plan ready for review',
    state: 'waiting',
  },
  {
    agent: 'cursor',
    title: 'Nav a11y audit',
    note: 'Working',
    state: 'working',
  },
  {
    agent: 'claude',
    title: 'Dependency updates',
    note: 'Scheduled for 9:00',
    state: 'idle',
  },
];

const QUIET_ICONS = {
  claude: ClaudeIcon,
  codex: CodexIcon,
  cursor: CursorIcon,
} as const;

/**
 * Static capture for the "Quiet until it's your turn" card: every task dimmed
 * except the one waiting on the visitor, which carries the attention dot.
 */
export function QuietPreview(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={styles.review}
      data-testid="quiet-preview"
    >
      {QUIET_ROWS.map(({ agent, title, note, state }, index) => {
        const Icon = QUIET_ICONS[agent];
        return (
          <div
            className={`${styles.reviewPass} ${styles.quietRow}`}
            data-quiet-state={state}
            key={title}
          >
            <span className={styles.deckIcon}>
              <Icon size={20} />
            </span>
            <div className={styles.quietText}>
              <p className={`${styles.deckTitle} ${styles.truncate}`}>
                {title}
              </p>
              <p className={`${styles.quietNote} ${styles.truncate}`}>{note}</p>
            </div>
            <span className={styles.deckIcon}>
              {state === 'working' && (
                <DeckSpinner frame={index === 0 ? 1 : 2} />
              )}
              {state === 'waiting' && <span className={styles.quietDot} />}
            </span>
          </div>
        );
      })}
    </div>
  );
}

const PANEL_ITEMS: readonly {
  label: string;
  value: string;
  icon: JSX.Element;
  positive?: boolean;
}[] = [
  {
    label: 'Changes',
    value: '+152',
    icon: <FileIcon size="sm" />,
    positive: true,
  },
  {
    label: 'Pull requests',
    value: '1',
    icon: <GitPullRequestIcon size="sm" />,
  },
  { label: 'Cost', value: '$1.84', icon: <CostIcon size="sm" /> },
];

/**
 * The right-hand column: a short cut of the worktree's panel list, then the
 * built-in browser. The real list is longer (Summary, Plugins, Scripts,
 * Hooks, Memory); three rows are enough to show what it is.
 */
function ActivityPanel(): JSX.Element {
  return (
    <div aria-hidden="true" className={styles.activity}>
      <div className={styles.panelList}>
        {PANEL_ITEMS.map(({ label, value, icon, positive }) => (
          <div className={styles.panelItem} key={label}>
            {icon}
            <span>{label}</span>
            <span
              className={positive ? styles.chatDiffAdded : styles.panelValue}
            >
              {value}
            </span>
          </div>
        ))}
      </div>
      <div className={styles.activityHeader}>
        <div className={styles.activityChip}>
          <span className={styles.tabIcon}>
            <GlobeIcon size={12} />
          </span>
          <span>Browser</span>
        </div>
        <span className={styles.squareButton}>
          <PlusMediumIcon size="sm" />
        </span>
      </div>
      <BrowserPreview />
    </div>
  );
}

/** Decorative browser split, styled like the rest of the desktop preview. */
function BrowserPreview(): JSX.Element {
  return (
    <div className={styles.browserPane} data-testid="home-hero-browser-preview">
      <div
        className={styles.browserPaneHeader}
        data-testid="home-hero-browser-toolbar"
      >
        <span className={styles.browserUrl}>localhost:3000</span>
        <span className={styles.browserNavigation}>
          <BackIcon size="sm" />
          <ForwardIcon size="sm" />
        </span>
      </div>
      <div className={styles.shopPreview}>
        <div className={styles.shopHeader}>
          <span>Shop</span>
          <span className={styles.shopCart}>
            <StorefrontIcon size={12} /> (0)
          </span>
        </div>
        <div className={styles.shopCollection}>
          <p>All products</p>
          <span>4 items</span>
        </div>
        <div className={styles.shopProducts}>
          {[
            { name: 'Ceramic mug', emoji: '☕', price: '$18' },
            { name: 'Headphones', emoji: '🎧', price: '$48' },
            { name: 'Everyday sneakers', emoji: '👟', price: '$64' },
            { name: 'Desk plant', emoji: '🪴', price: '$22' },
          ].map(({ name, emoji, price }) => (
            <div data-shop-product={name} key={name}>
              <div className={styles.shopProductArt} data-product-emoji>
                {emoji}
              </div>
              <p>{name}</p>
              <span>{price}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The signed-in user's initial, shown only on the account row. */
function Avatar(): JSX.Element {
  return (
    <span className={styles.avatar}>
      <DisplayAvatar name="Daniil Bondarenko" size="xs" />
    </span>
  );
}

/**
 * Project marks: the Lukon team logo (shared with the dashboard capture) for
 * the code project, people for cowork.
 */
const PROJECT_MARKS: Readonly<Record<'code' | 'cowork', JSX.Element>> = {
  code: <LukonLogo className={styles.projectLogo} />,
  cowork: (
    <span className={`${styles.projectIcon} ${styles.projectIconCowork}`}>
      <Users size={10} />
    </span>
  ),
};

/** macOS window controls, in the shared drawing with Apple's own colors. */
function TrafficLights(): JSX.Element {
  return (
    <span className={styles.trafficLights}>
      <MacWindowControls pitch={22} />
    </span>
  );
}

/** Per-dot offsets of the product's 3x3 thinking spinner, in seconds. */
const LIVE_SPINNER_DELAYS: readonly number[] = [
  0.45, 0.3, 0.45, 0.6, 0.15, 0.6, 0.75, 0, 0.75,
];

/** Sidebar rows with an agent still working show the live thinking spinner. */
function WorkingSpinner(): JSX.Element {
  return (
    <span className={styles.dotSlot}>
      <span className={styles.liveSpinner}>
        {LIVE_SPINNER_DELAYS.map((delay, index) => (
          <span
            className={styles.liveSpinnerDot}
            key={index}
            style={{ animationDelay: `${delay}s` }}
          />
        ))}
      </span>
    </span>
  );
}
