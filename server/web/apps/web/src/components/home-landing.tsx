import { Stack } from '@canopy/ui-shared/primitives/Stack';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import type { JSX, ReactNode } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  ClipboardCheck,
  Cloud,
  Folder,
  ListTodo,
  MonitorSmartphone,
  MoreHorizontal,
  Smartphone,
  SquarePlus,
  Workflow,
} from 'lucide-react';
import type {
  BrandWebMobileApps,
  WebBrandRuntime,
} from '@canopy/protocol/brand';
import {
  AppAdvisorIcon,
  FolderGit2,
  GitBranch,
  GitHubIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ClaudeLogo, CodexLogo, OllamaLogo } from '@canopy/ui-shared/icons';
import { GlyphBackdrop } from '@/components/glyph-field';
import { SiteHeader, LOGIN_HREF } from '@/components/site-header';
import {
  HeroDownloadButton,
  type HeroPlatformDownloads,
  type HeroReleaseStream,
} from '@/components/hero-download-button';
import { SiteFooter } from '@/components/site-footer';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import { UnstoppableHomeAlt } from '@/components/landing/home-alt/unstoppable-home-alt';
import { LANDING_HEADLINE } from '@/lib/landing-copy';
import {
  hasMarketingSurface,
  sourceRepositoryFor,
} from '@/lib/marketing-surface';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import {
  ProductPreviewAnnotation,
  ProductPreviewChartBar,
  ProductPreviewConversation,
  ProductPreviewIconTile,
  ProductPreviewSelection,
  ProductPreviewSend,
  ProductPreviewWindowControls,
} from '@canopy/ui-shared/components/ProductPreviewParts';
import { Surface, Divider } from '@canopy/ui-shared/primitives/Surface';
import { Badge, Dot } from '@canopy/ui-shared/primitives/Badge';
import { DisplayAvatar } from '@canopy/ui-shared/primitives/DisplayAvatar';

const FALLBACK_VALUE_PROP = 'Autonomous multi-agent orchestration framework';
const PRIMARY_PROVIDERS = [
  { name: 'Claude Code', Logo: ClaudeLogo },
  { name: 'Codex', Logo: CodexLogo },
] as const;
const PRIMARY_PROVIDER_COPY = PRIMARY_PROVIDERS.map(({ name }) => name).join(
  ', ',
);

// Row one is the trio an evaluating power user weighs first (orchestration
// depth, economics, mobility); row two rounds out the capabilities (scale,
// trust, deployment). The parallel-agents promise lives in the hero
// subtitle, so it does not get a tile.
/**
 * Order is load-bearing. The grid is `sm:grid-cols-3`, so the first three are a
 * visual row rather than a ranked list, and on mobile they are the first three
 * things read. Treat 1-3 as one unit.
 *
 * Row one answers the hero rather than adding to it. "Keep your agents running
 * 24/7" is a bold claim that raises two questions: what does that cost me, and
 * how do I know what they did while I was not watching. Subscription answers
 * the first; remote control answers the second live; audit answers it after the
 * fact. Row one is therefore the three tiles that de-risk the hero's own
 * promise.
 *
 * Row two is depth for someone already interested — pipelines, scale, and where
 * the work runs. Pipelines sits there despite matching the "orchestration
 * framework" eyebrow because it is a once-you're-in capability, not a
 * first-visit objection, and anyone who cares about it will scroll.
 */
const FEATURES = [
  {
    title: 'Bring your own subscription',
    body: "Log in with the AI subscriptions you already have. Agents run on your plan's flat rate, so heavy parallel usage won't run up a tab.",
    Icon: CircleDollarSign,
  },
  {
    title: 'Remote control for your agents',
    body: "Monitor sessions, answer questions, and approve plans from any browser. Your desktop keeps working while you're away.",
    Icon: MonitorSmartphone,
  },
  {
    title: 'See everything they do',
    body: 'Full audit trails, usage tracking, and live transcripts for every session. No black boxes between you and your codebase.',
    Icon: Activity,
  },
  {
    title: 'Pipelines that run themselves',
    body: 'Chain agents, quality gates, and scripts into repeatable pipelines that fire on CI, build, and source-control events.',
    Icon: Workflow,
  },
  {
    title: 'Multi-repository workspaces',
    body: 'Group related repos into one workspace so agents see the whole system and ship coordinated changes across all of them.',
    Icon: FolderGit2,
  },
  {
    title: 'Run locally or on our agent cloud',
    body: 'Keep everything on your machine, or hand long-running work to cloud agents.',
    Icon: Cloud,
  },
] as const;

/** Secondary bordered pill linking to the brand's sales demo scheduler. */
function GetADemoLink({
  href,
  className = '',
}: {
  href: string;
  className?: string;
}): JSX.Element {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={buttonClassName({
        variant: 'secondary',
        size: 'lg',
        className: `w-full sm:w-auto ${className}`,
      })}
    >
      Get a demo
    </a>
  );
}

/** Plain pill link CTA used for the non-download hero states. */
function CtaLink({
  href,
  label,
  className = '',
}: {
  href: string;
  label: string;
  className?: string;
}): JSX.Element {
  return (
    <Link
      href={href}
      className={buttonClassName({
        variant: 'primary',
        size: 'lg',
        className: `w-full sm:w-auto ${className}`,
      })}
    >
      {label}
    </Link>
  );
}

// Hero CTA resolves in priority order: a pending session always wins (link to
// request status), then auto-activate mode leads with the smart download button
// (direct download of the detected platform for the stable stream, or the
// internal GitHub-releases flow), and otherwise we fall back to the invite-only
// "Request access" prompt. Downloads are always public via `/download`; the
// auto-activate flag only controls whether the hero leads with download or the
// invite gate.
function HeroCta({
  pendingSession,
  autoActivateSignups,
  releaseStream,
  internalReleasesUrl,
  brandDisplayName,
  mobileApps,
  platformDownloads,
  initialHeroDestination,
  windowsDownloadAvailable,
  secondaryAction,
  className = '',
}: {
  pendingSession: boolean;
  autoActivateSignups: boolean;
  releaseStream: HeroReleaseStream;
  internalReleasesUrl: string;
  brandDisplayName: string;
  mobileApps?: BrandWebMobileApps | null;
  platformDownloads?: HeroPlatformDownloads;
  initialHeroDestination?: MarketingDownloadConfig['initialHeroDestination'];
  windowsDownloadAvailable: boolean;
  /**
   * Rendered beside the primary control. `HeroCta` owns this pairing in all
   * four states rather than the caller placing a sibling, because the download
   * state resolves to a *stack* (button + "See other versions" + error) and a
   * sibling would land under that fine print below `sm`.
   */
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  if (pendingSession) {
    return (
      <SimpleHeroCtaCluster
        className={className}
        secondaryAction={secondaryAction}
      >
        <CtaLink href="/pending" label="View request status" />
      </SimpleHeroCtaCluster>
    );
  }
  if (autoActivateSignups) {
    return (
      <HeroDownloadButton
        stream={releaseStream}
        brandDisplayName={brandDisplayName}
        internalReleasesUrl={internalReleasesUrl}
        mobileApps={mobileApps}
        initialHeroDestination={initialHeroDestination}
        platformDownloads={platformDownloads}
        windowsDownloadAvailable={windowsDownloadAvailable}
        secondaryAction={secondaryAction}
        className={className}
      />
    );
  }
  return (
    <SimpleHeroCtaCluster
      className={className}
      secondaryAction={secondaryAction}
    >
      <CtaLink href={LOGIN_HREF} label="Request access" />
    </SimpleHeroCtaCluster>
  );
}

/**
 * CTA row for the hero states that resolve to a single control. Mirrors the
 * cluster `HeroDownloadButton` renders so all four states share one shape:
 * stacked full-width below `sm`, side by side from `sm` up.
 */
function SimpleHeroCtaCluster({
  children,
  secondaryAction,
  className = '',
}: {
  children: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div
      className={`flex w-full max-w-sm flex-col gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:items-center ${className}`}
    >
      {children}
      {secondaryAction}
    </div>
  );
}

/*
 * There is deliberately no claim list in the hero.
 *
 * A short list under the CTA was tried (mirroring the storefront desktop-app
 * page) and removed: every entry duplicated a tile in {@link FEATURES}
 * directly below, one of them word for word, and the rule above the list drew
 * a hard horizontal across a single grid column that terminated in the gutter,
 * demoting everything under it to fine print. The storefront can carry that
 * pattern because that page has no feature-tile section beneath the hero.
 *
 * If a claim is worth making on this page, it belongs in `FEATURES`, where it
 * gets a heading, an icon, and a sentence explaining it.
 */

/**
 * Always-visible compatibility row under the hero CTA naming the agent
 * providers Canopy orchestrates. The floating tiles below are decorative
 * reinforcement only; this row is the answer on every viewport (mobile
 * included).
 */
function ProviderRow(): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-s fg-secondary">
      <span className="font-medium">Works with</span>
      {PRIMARY_PROVIDERS.map(({ name, Logo }) => (
        <span key={name} className="inline-flex items-center gap-1.5">
          <Logo width={16} height={16} aria-hidden="true" />
          {name}
        </span>
      ))}
    </div>
  );
}

// Staggered glyph placements in the hero's outer edges so the icons read as
// part of the glyph field (which renders at fg-primary/10) rather than
// foreground UI — no borders or card fills, and opacities stay within a
// couple of stops of the field's. Claude/Codex are the two slightly larger
// glyphs; Ollama and GitHub are smaller and fainter, one per side so the
// field stays balanced.
const PROVIDER_GLYPHS = [
  {
    key: 'claude',
    Logo: ClaudeLogo,
    iconSize: 36,
    className: 'left-[2%] top-[8%] fg-primary/15 [animation-delay:0s]',
  },
  {
    key: 'codex',
    Logo: CodexLogo,
    iconSize: 36,
    className: 'right-[2%] top-[12%] fg-primary/15 [animation-delay:-2.5s]',
  },
  {
    // Decorative-only until local model support is part of the primary
    // accessible provider claim.
    key: 'ollama',
    Logo: OllamaLogo,
    iconSize: 26,
    className: 'left-[6%] bottom-[10%] fg-primary/10 [animation-delay:-5s]',
  },
  {
    // Decorative nod to the PR-centric workflow; like Ollama, intentionally
    // absent from the accessible ProviderRow (it is not an agent provider).
    key: 'github',
    Logo: GitHubIcon,
    iconSize: 26,
    className: 'right-[6%] bottom-[12%] fg-primary/10 [animation-delay:-7.5s]',
  },
] as const;

/**
 * Decorative floating provider glyphs rendered as part of the hero's glyph
 * field — bare icons with no tile chrome so they recede into the backdrop.
 * Purely visual (aria-hidden, hidden below lg) — the ProviderRow under the
 * CTA carries the accessible/mobile compatibility claim.
 */
function ProviderGlyphs(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 hidden lg:block"
    >
      {PROVIDER_GLYPHS.map(({ key, Logo, iconSize, className }) => (
        <div key={key} className={`glyph-float absolute ${className}`}>
          <Logo width={iconSize} height={iconSize} />
        </div>
      ))}
    </div>
  );
}

/**
 * Decorative hero illustration: a faux desktop-app window (sidebar + chat
 * panel) showing a completed multi-agent run. Pure markup (no image assets
 * exist in the repo), themed via design tokens so it stays brand-aware and
 * works in every color mode. Kept deliberately spare — a short nav, one active
 * workspace, and a compact completed run — so it reads at a glance and sits
 * close to the height of the hero copy beside it.
 */
function HeroDesktopApp(): JSX.Element {
  const nav = [
    { label: 'New task', Icon: SquarePlus },
    { label: ORCHESTRATOR_LABEL, Icon: AppAdvisorIcon },
    { label: 'Pipelines', Icon: Workflow },
    { label: 'More', Icon: MoreHorizontal },
  ] as const;
  const bullets = [
    '3 agents: web, iOS, and API',
    'Shared contract agreed in the plan first',
    'Pipeline green: build, tests, e2e',
  ] as const;
  return (
    <Surface
      aria-hidden="true"
      variant="elevated"
      corner="16"
      className="w-full overflow-hidden"
    >
      <div className="text-xs">
        {/* Window chrome */}
        <ProductPreviewWindowControls />
        <div className="flex">
          {/* Sidebar (hidden on the narrowest viewports to keep the chat legible) */}
          <Surface
            variant="section"
            boundary="right"
            padding="tight"
            className="hidden w-36 flex-none sm:block"
          >
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-0.5">
                {nav.map(({ label, Icon }) => (
                  <div
                    key={label}
                    className="flex items-center gap-2 px-2 py-1.5 fg-secondary"
                  >
                    <Icon size={14} className="flex-none" />
                    <span>{label}</span>
                  </div>
                ))}
              </div>
              <div className="flex flex-col gap-0.5">
                <p className="px-2 pb-1 text-3xs font-medium fg-secondary/70">
                  Workspaces
                </p>
                <div className="flex items-center gap-2 px-2 py-1.5 fg-primary">
                  <ChevronDown size={12} className="flex-none fg-secondary" />
                  <Folder size={14} className="flex-none fg-secondary" />
                  <span>acme-app</span>
                </div>
                <div className="pl-3">
                  <ProductPreviewSelection>
                    <Dot tone="unread" />
                    Passkey login
                  </ProductPreviewSelection>
                </div>
                <div className="flex items-center gap-2 py-1.5 pl-5 pr-2 fg-secondary">
                  <Dot tone="filter" />
                  Upgrade to React 19
                </div>
                <div className="mt-0.5 flex items-center gap-2 px-2 py-1.5 fg-secondary">
                  <ChevronRight size={12} className="flex-none" />
                  <Folder size={14} className="flex-none" />
                  <span>billing-api</span>
                </div>
              </div>
            </div>
          </Surface>
          {/* Chat panel */}
          <div className="flex min-w-0 flex-1 flex-col">
            {/* Top bar */}
            <Surface variant="section" boundary="bottom">
              <div className="flex items-center gap-2 px-3 py-2.5 fg-secondary">
                <GitBranch size="sm" className="flex-none" />
                <span className="fg-primary">Add passkey login</span>
              </div>
            </Surface>
            {/* Messages */}
            <div className="flex flex-col gap-3 p-3">
              <div className="flex justify-end">
                <ProductPreviewConversation>
                  Add passkey login across web, iOS, and the API. One agent per
                  surface so they land together.
                </ProductPreviewConversation>
              </div>
              <div className="flex flex-col gap-2">
                <p className="text-2xs fg-secondary">Completed in 14m</p>
                <p className="fg-primary">
                  Three parallel agents added passkey login — web, iOS, and the
                  API — each in its own worktree, and the pipeline passed end to
                  end.
                </p>
                <ul className="flex flex-col gap-1 fg-secondary">
                  {bullets.map((bullet) => (
                    <li key={bullet} className="flex gap-2">
                      <span className="fg-secondary/60">•</span>
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
                <p className="flex items-center gap-1.5 fg-success">
                  <Check size={13} className="flex-none" />
                  Pull request is ready for review.
                </p>
              </div>
            </div>
            {/* Composer */}
            <div className="mt-auto p-3">
              <Surface variant="sunken" corner="8">
                <div className="flex items-center gap-2 px-3 py-2.5">
                  <p className="min-w-0 flex-1 truncate fg-secondary">
                    Send a message, @ to mention, / for commands
                  </p>
                  <ProductPreviewSend>
                    <ArrowUp size={12} />
                  </ProductPreviewSend>
                </div>
              </Surface>
            </div>
          </div>
        </div>
      </div>
    </Surface>
  );
}

// The workflow (task → plan/review → remote control) is novel, so a scannable
// 3-step strip recaps the mental model after the capability tiles and showcases,
// right before the closing CTA. Each step is one line; depth lives in the
// showcases above.
const HOW_IT_WORKS = [
  {
    title: 'Start from a task, not a blank prompt',
    body: 'Describe what you want, or import a ticket from Linear. Each task spins up its own isolated workspace.',
    Icon: ListTodo,
  },
  {
    title: 'Plan, review, then build',
    body: 'Agents draft a plan and wait for your approval. Review it GitHub-style, solo or with your team, before any code gets written.',
    Icon: ClipboardCheck,
  },
  {
    title: 'Stay in control from anywhere',
    body: 'Answer questions, approve plans, and steer mid-run from any browser. Every run rolls up into a durable, shareable record.',
    Icon: Smartphone,
  },
] as const;

/**
 * Compact 3-step strip framing the workflow before the capability tiles. The
 * connector line is decorative (hidden on small screens where the steps stack).
 */
function HowItWorks(): JSX.Element {
  return (
    <Surface as="section" variant="tinted-panel" boundary="top">
      <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6 lg:px-8 flex flex-col gap-12">
        <div className="flex flex-col mx-auto max-w-2xl text-center gap-3 w-full">
          <p className="font-mono text-s fg-secondary">How it works</p>
          <h2 className="text-2xl font-semibold sm:text-3xl">
            From task to shipped, with you in the loop
          </h2>
        </div>
        <ol className="grid gap-10 sm:grid-cols-3 sm:gap-8">
          {HOW_IT_WORKS.map(({ title, body, Icon }, index) => (
            <li key={title} className="flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <ProductPreviewIconTile>
                  <Icon size={20} className="fg-accent-strong" />
                </ProductPreviewIconTile>
                <span className="font-mono text-s fg-secondary">
                  Step {index + 1}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-m font-semibold fg-primary">{title}</h3>
                <p className="text-s fg-secondary">{body}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </Surface>
  );
}

/**
 * Shared layout for the deep-dive showcase rows: eyebrow + heading + body on
 * one side, an asset-free CSS mockup on the other, with the column order
 * alternating per row (`reverse`) so the page reads with rhythm. Pure markup,
 * themed via design tokens — no image assets exist in the repo.
 */
function ShowcaseRow({
  eyebrow,
  heading,
  body,
  mockup,
  reverse = false,
}: {
  eyebrow: string;
  heading: string;
  body: string;
  mockup: JSX.Element;
  reverse?: boolean;
}): JSX.Element {
  return (
    <div className="mx-auto grid w-full max-w-6xl items-center gap-12 px-4 py-16 sm:px-6 lg:grid-cols-2 lg:px-8">
      <div className={`flex flex-col gap-5 ${reverse ? 'lg:order-2' : ''}`}>
        <div className="flex flex-col gap-3">
          <p className="font-mono text-s fg-accent">{eyebrow}</p>
          <h2 className="text-2xl font-semibold sm:text-3xl">{heading}</h2>
        </div>
        <p className="text-lg fg-secondary">{body}</p>
      </div>
      <div className={reverse ? 'lg:order-1' : ''}>{mockup}</div>
    </div>
  );
}

/**
 * CSS mockup for the plan-review showcase: a plan-doc panel with one highlighted
 * line and a threaded review comment (avatar + relative time).
 */
function PlanReviewMockup(): JSX.Element {
  return (
    <Surface
      aria-hidden="true"
      variant="elevated"
      corner="16"
      padding="default"
      gap="group"
      className="w-full"
    >
      <div className="contents text-s">
        <div>
          <Surface variant="section" boundary="bottom">
            <div className="flex items-center justify-between pb-3 font-mono text-xs fg-secondary">
              <span>implementation-plan.md</span>
              <Badge tone="warning">Changes requested</Badge>
            </div>
          </Surface>
          <div className="flex flex-col gap-1.5 pt-3 font-mono text-xs fg-secondary">
            <p>## Add rate limiting to the upload API</p>
            <p>1. Introduce a token-bucket middleware.</p>
            <ProductPreviewAnnotation>
              2. Cap uploads at 10 per minute per account.
            </ProductPreviewAnnotation>
            <p>3. Return 429 with a Retry-After header.</p>
          </div>
        </div>
        <Surface variant="sunken" corner="8" padding="compact" gap="inline">
          <div className="flex items-center gap-2">
            <DisplayAvatar name="Jordan D" size="md" />
            <span className="text-xs font-medium fg-primary">Jordan</span>
            <span className="text-xs fg-secondary">2m ago</span>
          </div>
          <p className="text-xs fg-secondary">
            Can we make the limit configurable per workspace before this ships?
          </p>
        </Surface>
      </div>
    </Surface>
  );
}

/**
 * CSS mockup for the feed/context showcase: a compact live-activity feed
 * (plan approved, PR merged, pipeline passed, worktree summary).
 */
function FeedMockup(): JSX.Element {
  const items = [
    { dot: 'success', text: 'Plan approved', meta: 'checkout-refactor' },
    { dot: 'unread', text: 'PR merged', meta: '#1042 · payments' },
    { dot: 'success', text: 'Pipeline passed', meta: 'release.yaml' },
    {
      dot: 'filter',
      text: 'Worktree summary',
      meta: 'api · 3 files changed',
    },
  ] as const;
  return (
    <Surface
      aria-hidden="true"
      variant="elevated"
      corner="16"
      padding="default"
      className="w-full"
    >
      <Surface variant="section" boundary="bottom">
        <div className="pb-3 font-mono text-xs fg-secondary">
          Team timeline · live
        </div>
      </Surface>
      <ul className="flex flex-col gap-3 pt-3">
        {items.map(({ dot, text, meta }) => (
          <li key={`${text}-${meta}`} className="flex items-center gap-3">
            <Dot tone={dot} />
            <span className="text-s font-medium fg-primary">{text}</span>
            <span className="ml-auto font-mono text-xs fg-secondary">
              {meta}
            </span>
          </li>
        ))}
      </ul>
    </Surface>
  );
}

/**
 * CSS mockup for the stats showcase: three stat cards (Total cost, Total
 * tokens, Sessions) plus a small CSS bar strip.
 */
function StatsMockup(): JSX.Element {
  const stats = [
    { label: 'Total cost', value: '$184.20' },
    { label: 'Total tokens', value: '42.8M' },
    { label: 'Sessions', value: '316' },
  ] as const;
  const bars = ['h-10', 'h-16', 'h-8', 'h-20', 'h-12', 'h-14', 'h-6'] as const;
  return (
    <Surface
      aria-hidden="true"
      variant="elevated"
      corner="16"
      padding="default"
      gap="group"
      className="w-full"
    >
      <div className="grid grid-cols-3 gap-3">
        {stats.map(({ label, value }) => (
          <Surface gap="tight" key={label} variant="outline" padding="compact">
            <p className="font-mono text-xs fg-secondary">{label}</p>
            <p className="text-lg font-semibold fg-primary">{value}</p>
          </Surface>
        ))}
      </div>
      <div className="flex items-end gap-2">
        {bars.map((height, index) => (
          <ProductPreviewChartBar key={`${height}-${index}`} height={height} />
        ))}
      </div>
    </Surface>
  );
}

/** Three deep-dive showcase rows between the capability tiles and the workflow strip. */
function Showcases(): JSX.Element {
  return (
    <section>
      <Divider />
      <ShowcaseRow
        eyebrow="Collaborate before code"
        heading="Review the plan before a line of code changes"
        body="GitHub-style review threads on every agent plan. Highlight a passage, leave a comment, request changes, approve. Review solo, or turn it into a live conversation with your team and dedicated review agents. It works on desktop or the web, and the agent implements exactly what you signed off on."
        mockup={<PlanReviewMockup />}
      />
      <ShowcaseRow
        eyebrow="Shared memory"
        heading="A live feed for your team, and context for your agents"
        body="Every plan, PR, pipeline run, and worktree summary streams into one live feed: instant visibility for your team, and durable, structured context for your agents. Instead of starting cold, agents stop re-deriving settled decisions and pick up where the last run left off. Shared context is what turns a room of isolated agents into a coordinated team."
        mockup={<FeedMockup />}
        reverse
      />
      <ShowcaseRow
        eyebrow="Full visibility"
        heading="Know exactly what your agents cost"
        body="Token usage, spend, and activity roll up across your whole team, by member, model, provider, and pipeline. Compare this week to last, surface your most expensive runs, and right-size usage. And because you're on flat subscription pricing, scaling up parallel agents doesn't scale up the bill."
        mockup={<StatsMockup />}
      />
    </section>
  );
}

/**
 * Brand-aware public landing rendered at `/` for anonymous visitors: hero with
 * product illustration, marketing copy, and a request-access CTA. By default
 * access is invite-only — the CTA routes through `/login`, where Google sign-in
 * lands new accounts in the PENDING approval queue (the de-facto invite list).
 * The public `/download` route provides the installer for every viewer.
 *
 * When `autoActivateSignups` is on there is no approval queue (new sign-ups are
 * created ACTIVE), so the hero leads with the smart download button — a direct
 * download of the detected platform for the stable stream, or the internal
 * GitHub-releases flow for internal builds — and the closing copy reframes
 * accordingly. The public `/download` page is always reachable regardless.
 *
 * PENDING users also see this page at `/` (they are not bounced to /pending);
 * `pendingSession` takes precedence over `autoActivateSignups` and flips the
 * CTAs to link to their request status instead.
 */
export function HomeLanding({
  brand,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups = false,
  releaseStream = 'stable',
  internalReleasesUrl = '',
  windowsDownloadAvailable = false,
  platformDownloads,
  initialHeroDestination,
  structuredData,
}: {
  brand: WebBrandRuntime;
  pendingSession?: boolean;
  /**
   * Viewer already has a non-guest account session. `/` no longer branches on
   * the session for its BODY — every viewer sees the public landing — so this
   * only points the header's secondary action at the app instead of at a
   * second sign-in.
   */
  signedIn?: boolean;
  autoActivateSignups?: boolean;
  releaseStream?: HeroReleaseStream;
  internalReleasesUrl?: string;
  windowsDownloadAvailable?: boolean;
  /** Server-resolved installer URLs for the hero's direct download links. */
  platformDownloads?: MarketingDownloadConfig['platformDownloads'];
  initialHeroDestination?: MarketingDownloadConfig['initialHeroDestination'];
  /** Route JSON-LD, built by the route from the data this page renders. */
  structuredData?: ReactNode;
}): JSX.Element {
  if (hasMarketingSurface(brand)) {
    const home = {
      productName: brand.web.title,
      autoActivateSignups,
      signedIn,
      heroDownload: {
        brandDisplayName: brand.displayName,
        internalReleasesUrl,
        stream: releaseStream,
        windowsDownloadAvailable,
        platformDownloads,
        initialHeroDestination,
      },
      mobileApps: brand.web.mobileApps,
      pendingSession,
      sourceRepository: sourceRepositoryFor(brand),
    };
    return (
      <>
        {structuredData}
        {/* The redesigned home page (Daniil, 2026-12-01 to 2026-12-03);
            `/code` and `/work` keep the earlier landing. */}
        <UnstoppableHomeAlt {...home} />
      </>
    );
  }

  const productName = brand.web.title || brand.displayName;
  const valueProp = brand.web.description || FALLBACK_VALUE_PROP;

  return (
    <Surface variant="page">
      {structuredData}
      <SiteHeader
        brand={brand}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />

      <main className="flex-1">
        {/* Deliberately no `overflow-x-clip` here. The app window below is
            clipped at its own column, so nothing in this section crosses the
            viewport edge. A section-level clip would only serve to hide a
            future overflow bug from the capture spec's horizontal-scroll
            assertion, which is the one thing standing between a wide element
            and a page-wide scrollbar. */}
        <section className="relative" data-testid="landing-hero">
          <GlyphBackdrop glow />
          <ProviderGlyphs />
          {/* `items-start`, not `items-center`: the columns are different
              heights, so centering left both the top and bottom edges
              unaligned and the hero read as two objects floating near each
              other rather than one composition. Top-aligned, the eyebrow and
              the app window's title bar share an edge. */}
          {/* Vertical padding is tightened below `sm` rather than inherited
              from the desktop layout. Stacked, the hero's `pb-20` lands on top
              of the feature section's `pt-16` and the provider row's gap,
              putting ~215px of mostly-empty space between the last thing read
              in the hero and the first tile — a quarter of a phone viewport
              spent on a section seam. */}
          <div className="relative mx-auto grid w-full max-w-6xl items-start gap-12 px-4 pb-12 pt-8 sm:px-6 sm:pb-20 sm:pt-12 lg:grid-cols-2 lg:px-8 lg:pt-20">
            <div className="flex flex-col gap-8 sm:gap-10">
              <div className="flex flex-col gap-8">
                <div className="flex flex-col gap-5">
                  <div className="flex flex-col gap-3 pt-3 sm:pt-0">
                    {/* Hidden below `sm`: on a phone this wraps to two lines
                  directly above a headline that says the same thing.
                  `brand.web.description` itself is untouched — it is still
                  used for page metadata. */}
                    <p className="hidden font-mono text-s fg-secondary sm:block">
                      {valueProp}
                    </p>
                    <h1 className="text-4xl font-semibold sm:text-5xl">
                      {LANDING_HEADLINE}
                    </h1>
                  </div>
                  {/* Verbatim match for the storefront desktop-app page's subhead,
                  so the two surfaces pitch the product in the same words. Keep
                  them in sync: if this line changes, change it there too.

                  One job: what the product does. Every other claim belongs in
                  the feature tiles below, not here. */}
                  <p className="max-w-xl text-lg fg-secondary">
                    Run {PRIMARY_PROVIDER_COPY}, and more in parallel and keep
                    your agents running 24/7.
                  </p>
                </div>
                <div className="flex flex-col items-start gap-3">
                  <HeroCta
                    pendingSession={pendingSession}
                    autoActivateSignups={autoActivateSignups}
                    releaseStream={releaseStream}
                    internalReleasesUrl={internalReleasesUrl}
                    brandDisplayName={brand.displayName}
                    mobileApps={brand.web.mobileApps}
                    windowsDownloadAvailable={windowsDownloadAvailable}
                    initialHeroDestination={initialHeroDestination}
                    platformDownloads={platformDownloads}
                    secondaryAction={
                      brand.web.demoUrl === undefined ? undefined : (
                        <GetADemoLink href={brand.web.demoUrl} />
                      )
                    }
                  />
                  {pendingSession && (
                    <p className="text-s fg-secondary">
                      Your early access request is in — we&apos;ll let you in as
                      capacity opens up.
                    </p>
                  )}
                </div>
              </div>
              <ProviderRow />
            </div>
            {/* Partial-window treatment (lg and up): the window renders wider
                than its column and is cut off at the column's right edge,
                rather than being scaled down to fit inside it.

                Fitting the whole window inside the column forces every label
                to shrink until the screenshot reads as dense grey texture.
                Cropping instead keeps the interface at a legible size, shows
                the parts that carry the story (sidebar, task, bullets, the
                green result line), and implies the app continues past the cut.

                The cut lands on the **container's** right edge, not the
                viewport's. Every other section on this page stops at that
                boundary, so bleeding to the viewport made the hero the only
                thing crossing it — arbitrary-looking on a wide display. This
                keeps one continuous content edge down the page and keeps the
                left and right gutters equal.

                The fade is load-bearing, not decoration. A hard vertical cut at
                a container edge, with no window border and no screen edge to
                justify it, reads as a clipping bug; the gradient is what makes
                it read as deliberate. Viewport-edge bleeds can skip the fade
                because the screen edge supplies that explanation on its own.

                Hidden entirely below `lg`, where the grid collapses to one
                column. The window exists to balance the text in a two-column
                composition; stacked, it stops doing that job and becomes a
                ~700px interruption between the pitch and the feature tiles,
                which are the things a visitor should reach next.

                Capping its height with a bottom fade was tried instead and
                does not work: the window needs roughly 450px before its story
                lands (task, result, bullets, the green line), so a cap tight
                enough to be worth having cuts mid-paragraph and leaves a
                decorative sliver.

                Coherence matters more than the space, though. Below `sm` the
                CTA is "Download for iOS" — pairing a mobile-app offer with a
                screenshot of Mac desktop software is a mismatch, so hiding it
                removes a contradiction rather than just reclaiming scroll. If
                a small-viewport product visual is wanted later, it should be
                purpose-built for that context, not this window shrunk. */}
            <div
              data-testid="hero-desktop-app"
              className="hidden lg:block lg:overflow-hidden lg:[mask-image:linear-gradient(to_right,black_80%,transparent_100%)]"
            >
              <div className="lg:w-17/10">
                <HeroDesktopApp />
              </div>
            </div>
          </div>
        </section>

        <Surface as="section" variant="tinted-panel" boundary="top">
          {/* See the hero's padding note: below `sm` these tiles are a single
              stacked column immediately after the hero, so the desktop
              section padding reads as dead space rather than breathing room. */}
          <div className="mx-auto grid w-full max-w-6xl gap-8 px-4 py-12 sm:grid-cols-3 sm:px-6 sm:py-16 lg:px-8">
            {FEATURES.map(({ title, body, Icon }) => (
              <div className="flex flex-col gap-4" key={title}>
                <ProductPreviewIconTile>
                  <Icon size={20} className="fg-accent-strong" />
                </ProductPreviewIconTile>
                <Stack gap="inline">
                  <h2 className="text-m font-semibold fg-primary">{title}</h2>

                  <p className="text-s fg-secondary">{body}</p>
                </Stack>
              </div>
            ))}
          </div>
        </Surface>

        <Showcases />

        <HowItWorks />

        <section className="mx-auto flex w-full max-w-6xl flex-col items-center gap-4 px-4 py-20 text-center sm:px-6 lg:px-8">
          <h2 className="text-2xl font-semibold sm:text-3xl">
            {autoActivateSignups && !pendingSession
              ? `Get started with ${productName}`
              : `Get early access to ${productName}`}
          </h2>
          <p className="max-w-md fg-secondary">
            {pendingSession
              ? "You're on the list — we let new accounts in as capacity opens up. Check back soon."
              : autoActivateSignups
                ? 'Up and running in minutes, on the AI subscriptions you already have.'
                : 'Log in to join the approval queue — we let new accounts in as capacity opens up.'}
          </p>
          <div className="flex w-full flex-col items-center gap-3 pt-2 sm:w-auto">
            <HeroCta
              pendingSession={pendingSession}
              autoActivateSignups={autoActivateSignups}
              releaseStream={releaseStream}
              internalReleasesUrl={internalReleasesUrl}
              brandDisplayName={brand.displayName}
              mobileApps={brand.web.mobileApps}
              windowsDownloadAvailable={windowsDownloadAvailable}
              initialHeroDestination={initialHeroDestination}
              platformDownloads={platformDownloads}
            />
          </div>
        </section>
      </main>

      <SiteFooter />
    </Surface>
  );
}
