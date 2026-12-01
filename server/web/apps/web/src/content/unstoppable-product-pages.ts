import {
  copyGroup,
  UNSTOPPABLE_PRODUCT_COPY,
  type CopyRecord,
  type CopyValue,
} from './unstoppable-product-copy';
import { UNSTOPPABLE_PRODUCT_SLUGS } from './unstoppable-product-slugs';
import { UNSTOPPABLE_TEAM_PRODUCT_PAGES } from './unstoppable-team-pages';
import { UNSTOPPABLE_PRIVACY_PAGE } from './unstoppable-privacy-page';
import { UNSTOPPABLE_CODING_PRODUCT_PAGES } from './unstoppable-coding-pages';
import {
  USAGE_DASHBOARD_PREVIEW_SRC,
  WORKFLOWS_PREVIEW_SRC,
} from './marketing-assets';
import { HOME_FEATURE_HEADING_LINES } from './unstoppable-home-feature-order';
import { WORK_FEATURE_COPY } from './unstoppable-work-features';
import { CONNECTORS_URL } from '@/lib/marketing-links';

export type ProductFeature = {
  label?: string;
  title: string;
  description: string;
  cta?: { label: string; href: string; newTab?: boolean };
};

export type ProductFaq = {
  question: string;
  answer: string;
};

export type ProductComposerExample = {
  title: string;
  description: string;
  prompt: string;
};

export type ProductComposer = {
  placeholder: string;
  examples: ProductComposerExample[];
  agent: 'aiSiteBuilder' | 'domainBroker' | 'socialMediaAgent';
};

export type ProductStoryDetail = {
  eyebrow: string;
  title: string;
  paragraphs: readonly string[];
  visual: {
    variant:
      | 'approvals'
      | 'chat'
      | 'connections'
      | 'history'
      | 'library'
      | 'notifications';
    title: string;
    status: string;
    items: readonly { label: string; meta: string }[];
  };
};

export type ProductLongformStory = {
  heroCta?: 'demo';
  introCta: {
    eyebrow: string;
    title: string;
    description: string;
    label: string;
    href: string;
    actionName: string;
    action?: 'demo';
  };
  detailsEyebrow: string;
  detailsTitle: string;
  details: readonly ProductStoryDetail[];
  audiencesEyebrow: string;
  audiencesTitle: string;
  audiences: readonly { title: string; description: string }[];
  faqTitle: string;
  finalCta: {
    description: string;
    note: string;
    primaryLabel: string;
    primaryHref: string;
    primaryActionName: string;
    primaryAction?: 'demo';
    secondaryLabel?: string;
    secondaryActionName?: string;
    secondaryAction?: 'demo' | 'none' | 'signup';
  };
};

export type ProductPageDefinition = {
  slug: string;
  eyebrow: string;
  seoTitle: string;
  seoDescription: string;
  title: string;
  subtitle: string;
  /** Skip custom panels; tools-first retains product FAQs and leads with tools. */
  bodyVariant?: 'homepage' | 'tools-first';
  /** Offer conditions or provider limits displayed beside the download CTA. */
  heroNote?: string;
  downloadCta: string;
  closingCta?: { title: string; description: string };
  featuresTitle: string;
  features: ProductFeature[];
  faqs: ProductFaq[];
  visualLabel: string;
  tone?: 'code' | 'work';
  composer?: ProductComposer;
  image?: string;
  /**
   * Intrinsic pixel size of `image`, so the rendered aspect ratio matches the
   * asset instead of a guessed one. A mismatched declaration makes the browser
   * reserve the wrong space and can shift layout once the real bitmap decodes.
   */
  imageWidth?: number;
  imageHeight?: number;
  secondaryImage?: string;
  imageAlt?: string;
  heroLabel?: string;
  heroPrimaryCta?: {
    action: 'demo';
    label: string;
    actionName: string;
  };
  longformStory?: ProductLongformStory;
};

const copy = UNSTOPPABLE_PRODUCT_COPY;

function text(value: CopyValue | undefined, fallback = ''): string {
  return typeof value === 'string'
    ? value.replaceAll('{{br}}', ' ').replace(/\s+/g, ' ').trim()
    : fallback;
}

function featuresFrom(record: CopyRecord, count: number): ProductFeature[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return {
      title: text(record[`tile${number}Title`]),
      description: text(record[`tile${number}Description`]),
    };
  }).filter(({ title }) => title.length > 0);
}

function faqsFrom(record: CopyRecord): ProductFaq[] {
  return Object.values(copyGroup(record.faq))
    .map((item) => {
      const entry = copyGroup(item);
      return {
        question: text(entry.question),
        answer: text(entry.answer),
      };
    })
    .filter(({ question, answer }) => question.length > 0 && answer.length > 0);
}

function composerFromFeatures(
  title: string,
  features: readonly ProductFeature[],
): Omit<ProductComposer, 'agent'> {
  const examples = features.slice(0, 4).map((feature) => ({
    title: feature.title,
    description: feature.description,
    prompt: `${feature.title}. ${feature.description}`,
  }));
  return {
    placeholder: `Describe what you want to create with ${title.replace(/[,.:].*$/, '').toLowerCase()}`,
    examples,
  };
}

const UNSTOPPABLE_COMPOSER_PRODUCT_SLUGS = [
  'ai-site-builder',
  'ai-social-media',
  'ai-outbound',
] as const;

const composerProductSlugs = new Set<string>(
  UNSTOPPABLE_COMPOSER_PRODUCT_SLUGS,
);

const composerAgentBySlug = {
  'ai-site-builder': 'aiSiteBuilder',
  'ai-social-media': 'socialMediaAgent',
  'ai-outbound': 'domainBroker',
} as const satisfies Record<
  (typeof UNSTOPPABLE_COMPOSER_PRODUCT_SLUGS)[number],
  ProductComposer['agent']
>;

/**
 * Widened view of {@link composerAgentBySlug} for lookups by an arbitrary slug.
 * The `satisfies` above keeps the literal map exhaustive over the composer slug
 * list; this alias lets a runtime slug index it without a cast.
 */
const composerAgentLookup: Readonly<
  Record<string, ProductComposer['agent'] | undefined>
> = composerAgentBySlug;

function composerForProduct(
  slug: string,
  title: string,
  features: readonly ProductFeature[],
): ProductComposer | undefined {
  if (!composerProductSlugs.has(slug)) return undefined;
  const agent = composerAgentLookup[slug];
  if (agent === undefined) return undefined;
  const composer = composerFromFeatures(title, features);
  return { ...composer, agent };
}

const PRODUCT_DOWNLOAD_CTA_COPY = {
  'agents-for-designers': 'Give design work a faster path from brief to final.',
  'agents-for-agencies':
    'Every agency is figuring out AI right now. Most are doing it one copy-paste at a time.',
  'agents-for-marketers': 'Keep your next campaign moving in one workspace.',
  'agents-for-product-managers':
    'Turn the next product brief into shipped work.',
  'agents-for-sales': 'Give your sales team more time for the conversation.',
  'agents-for-small-business': 'Give your business one place to get work done.',
  'ai-automations': 'Put your next repeatable workflow on autopilot.',
  'ai-forms': 'Turn the next question into a working form.',
  'ai-landers': 'Take your next landing page from brief to live.',
  'ai-logos': 'Turn the next brand brief into a clear direction.',
  'ai-outbound': 'Build a better outbound workflow from the first account.',
  'ai-seo-articles': 'Turn the next search opportunity into a useful article.',
  'ai-social-media':
    'Keep your social calendar moving without losing your voice.',
  'bring-your-own-subscription':
    'Bring your subscriptions into one agentic workspace.',
  'browser-automations': 'Put the browser inside the agent workflow.',
  connectors: 'Bring the tools your work depends on into one place.',
  'parallel-agents': 'Give every task its own agent and worktree.',
  'remote-control': 'Keep every agent moving when you step away.',
  terminal: 'Give every task a terminal that keeps its context.',
  'controls-and-governance':
    'See where every agent minute and model dollar goes.',
  'ai-site-builder': 'Turn your next brief into a live website.',
  'mobile-app': 'Keep your agents moving from every screen.',
  teams: 'Give your team a clearer way to ship with agents.',
  'agent-agnostic-ide': 'Use the best agent for every task.',
  workflows: 'Make your next workflow repeatable.',
  'code-review': 'Give every change a more complete review.',
  'bug-investigation': 'Give the next bug a shorter path to root cause.',
  'code-planning': 'Turn the next request into a plan your team can trust.',
  'talk-to-your-data': 'Ask a better question of the data you already have.',
  spreadsheets: 'Turn the next spreadsheet into a clear decision.',
  slides: 'Turn the next brief into a presentation worth sharing.',
  'financial-reports': 'Make the next reporting cycle easier to review.',
  'blog-writing': 'Turn the next useful idea into a sourced draft.',
  'seo-analysis': 'Find the next search opportunity worth pursuing.',
  dashboarding: 'Put the numbers that matter in one clear view.',
  'socials-automation':
    'Keep the next campaign moving without losing your voice.',
  'outbound-automation': 'Start the next conversation with better research.',
  'ai-crm': 'Keep every relationship and next step current.',
  'lead-scraping': 'Build the next prospect list around fit, not volume.',
} as const;

/**
 * Widened view of {@link PRODUCT_DOWNLOAD_CTA_COPY} so a runtime slug can index
 * it. Kept separate from the literal map above so the copy keeps its literal
 * types for anything that needs them.
 */
const productDownloadCtaLookup: Readonly<Record<string, string | undefined>> =
  PRODUCT_DOWNLOAD_CTA_COPY;

function downloadCtaFor(slug: string): string {
  return (
    productDownloadCtaLookup[slug] ??
    'Bring your next task into one Unstoppable workspace.'
  );
}

const LEGACY_AI_PAGES = [
  ['agents-for-designers', 'agentsDesigners', 'For designers'],
  ['agents-for-marketers', 'agentsMarketers', 'For marketers'],
  ['agents-for-product-managers', 'agentsProductManagers', 'For product teams'],
  ['agents-for-sales', 'agentsSales', 'For sales teams'],
  ['agents-for-small-business', 'agentsSmallBusiness', 'For small businesses'],
  ['ai-automations', 'aiAutomations', 'Automations'],
  ['ai-forms', 'aiForms', 'Forms'],
  ['ai-landers', 'aiLanders', 'Landing pages'],
  ['ai-logos', 'aiLogos', 'Design tools'],
  ['ai-outbound', 'aiOutbound', 'Outbound'],
  ['ai-seo-articles', 'aiSeoArticles', 'SEO'],
  ['ai-social-media', 'aiSocialMedia', 'Social media'],
] as const;

const legacyPages = LEGACY_AI_PAGES.map(([slug, key, eyebrow]) => {
  const source = copyGroup(copy[key]);
  const title = text(source.title);
  const features = featuresFrom(source, 6);
  return {
    slug,
    eyebrow,
    seoTitle: text(source.seoTitle),
    seoDescription: text(source.seoDescription),
    title,
    subtitle: text(source.subtitle),
    downloadCta: downloadCtaFor(slug),
    featuresTitle: text(source.tilesTitle, 'What your agents can do'),
    features,
    faqs: faqsFrom(source),
    visualLabel: `workspace / ${slug}`,
    tone: 'work',
    composer: composerForProduct(slug, title, features),
  } satisfies ProductPageDefinition;
});

const agencyFeatures: ProductFeature[] = [
  {
    label: 'Separate clients',
    title: 'One workspace per client. Nothing bleeds between them.',
    description:
      'Keep each client’s connected tools, logins, context, and history together, then switch accounts without reconnecting or risking cross-client data.',
  },
  {
    label: 'Standardize work',
    title: 'Start with a conversation. Then systematize it.',
    description:
      'Ask for the client work you need with the right connectors, files, and history already in scope. Save repeatable work to the shared library.',
  },
  {
    label: 'Run autonomously',
    title: 'Work that runs on its own—and waits for you when it matters.',
    description:
      'Start automations on a schedule or trigger, pause at approval steps, and keep a full record of what changed and who signed off.',
  },
  {
    label: 'Onboard faster',
    title: 'Productive with any client from day one.',
    description:
      'Give new teammates the connected tools, decisions, history, and approved blueprints they need to contribute without a long account ramp-up.',
  },
  {
    label: 'Empower clients',
    title: 'Empowered clients are long-term clients.',
    description:
      'Invite clients into a workspace that already knows their brand, data, past work, and the automations you have approved for them.',
  },
  {
    label: 'Update once',
    title: 'Improve a blueprint once. Every client gets the new version.',
    description:
      'Turn the way your agency works into a reusable library, then control which versions stay internal, reach clients, or can be adapted.',
  },
];

const agencyPages: ProductPageDefinition[] = [
  {
    slug: 'agents-for-agencies',
    eyebrow: 'For agencies',
    seoTitle: 'Unstoppable for Agencies | Build Once, Deploy to Every Client',
    seoDescription:
      'Package one AI solution, deploy it across every client, white-label the experience, and run your agency partner program from one console.',
    title: 'Build it once. Deploy it to every client.',
    subtitle:
      'Package one AI solution, roll it out across your whole book of clients, and run all of it from a single console. White-label it, keep the margin, and build your first blueprint with a Partner Solutions Engineer.',
    downloadCta: downloadCtaFor('agents-for-agencies'),
    featuresTitle: 'Designed for client work',
    features: agencyFeatures,
    faqs: [
      {
        question: 'We already pay for ChatGPT and Claude. Why do we need this?',
        answer:
          'Keep them. Connect the subscriptions you and your clients already have. You are adding the part those subscriptions do not provide: one place per client where the context, connected tools, blueprints, approvals, and history live, shared with the people who need them.',
      },
      {
        question: 'Is our client data kept separate?',
        answer:
          'Yes. Each client workspace has its own connections and history. Nothing crosses between clients unless you put it in the shared library, and you control what goes there.',
      },
      {
        question: 'How long does setup take?',
        answer:
          'You can connect one client’s tools and start a workspace in about 20 minutes. Turning your firm’s existing processes into a complete blueprint library can take longer, and the partner team can help with that first build.',
      },
      {
        question: 'Do we need a developer?',
        answer:
          'No. Your team can start in chat and turn useful work into reusable blueprints. Developers can use the same client workspaces with repositories, webhooks, triggers, and code-review workflows when you need them.',
      },
      {
        question: 'What if we leave?',
        answer:
          'Your client data remains in the systems you connect. Talk with the partner team about migration or export requirements before rollout so the operating plan is clear from day one.',
      },
      {
        question: 'What does it cost?',
        answer:
          'Every app feature is free when you sign in, including teammates, so start with one person using their own AI subscription and add people as you go. Buy AI credits when you want agents to run without a personal subscription. Usage stays visible by client so you can understand what each account costs.',
      },
    ],
    visualLabel: 'partner / blueprint-console',
    tone: 'work',
    heroLabel: 'Agency partner program',
    heroPrimaryCta: {
      action: 'demo',
      label: 'Talk to the partner team',
      actionName: 'Talk to the partner team',
    },
    longformStory: {
      introCta: {
        eyebrow: 'Start with one client',
        title: 'Create a sample client workspace',
        description:
          'Pick a client—or make one up—connect the tools they use, and try the first blueprint. It stays private until you decide who else should see it.',
        label: 'Create a sample workspace',
        href: '/chat',
        actionName: 'Start agency workspace',
      },
      detailsEyebrow: 'The agency operating system',
      detailsTitle: 'From one good process to a client-ready system',
      details: [
        {
          eyebrow: 'Data control',
          title: "Keep every client's tools and context in its own workspace.",
          paragraphs: [
            'Every client gets a workspace with its own connected tools, logins, and history. Switch from one client to the next and everything switches with you: the right CRM, the right Drive, and the right context.',
            'There is no need to reconnect tools, and no risk of running one client’s blueprint against another client’s data.',
          ],
          visual: {
            variant: 'connections',
            title: 'Client connections',
            status: 'Separated by workspace',
            items: [
              { label: 'Northstar', meta: 'HubSpot · Drive · Gmail' },
              { label: 'Meridian', meta: 'Salesforce · GitHub · Slack' },
            ],
          },
        },
        {
          eyebrow: 'Chat first',
          title:
            'Turn the best client conversations into a repeatable blueprint.',
          paragraphs: [
            'Open a client workspace and ask for what you need. Unstoppable already has that client’s connectors, files, and history in scope.',
            'When something is worth repeating, save it as a blueprint and make it available to the whole team.',
          ],
          visual: {
            variant: 'chat',
            title: 'Northstar / monthly summary',
            status: 'Draft ready to review',
            items: [
              {
                label: 'You',
                meta: 'Pull the last 30 days of HubSpot deals and draft the monthly summary.',
              },
              {
                label: 'Unstoppable',
                meta: 'Report drafted from the connected workflow and the approved monthly format.',
              },
            ],
          },
        },
        {
          eyebrow: 'Automations',
          title: 'Let recurring work run, then pause for approval.',
          paragraphs: [
            'Kick off work on a schedule or in response to a trigger. The blueprint does the work, then stops at the steps you marked for approval before anything reaches a client.',
            'Every run keeps a history of what it did, what changed, and who signed off.',
          ],
          visual: {
            variant: 'approvals',
            title: 'Monthly performance report',
            status: 'Account-lead approval required',
            items: [
              { label: 'Collect performance data', meta: 'Complete' },
              { label: 'Draft the client report', meta: 'Complete' },
              { label: 'Approve client delivery', meta: 'Waiting' },
            ],
          },
        },
        {
          eyebrow: 'Shared context',
          title: 'Give every teammate a complete client history from day one.',
          paragraphs: [
            'You handle the relationship; the workspace handles the ramp-up. What is connected, what was done, what was decided, and which blueprints run for the client all live together.',
            'When someone new joins the account, they can contribute from the same context instead of rebuilding it from scattered documents and conversations.',
          ],
          visual: {
            variant: 'history',
            title: 'Northstar / account history',
            status: 'Onboarding brief generated from approved sources',
            items: [
              { label: 'Brand playbook', meta: 'Updated 2 days ago' },
              { label: 'Q3 campaign decisions', meta: '6 approved decisions' },
              { label: 'Monthly reports', meta: '12 completed runs' },
            ],
          },
        },
        {
          eyebrow: 'Client acceleration',
          title: 'Give clients an assistant that gets more useful every month.',
          paragraphs: [
            'When you are ready, give clients a seat in their workspace. They get an assistant that already knows their brand, data, and the work you have done for them.',
            'Their general-purpose chat starts from zero. Your client workspace becomes more valuable every month you stay on the account.',
          ],
          visual: {
            variant: 'notifications',
            title: 'Client workspace / shared with you',
            status: 'The latest work is ready',
            items: [
              { label: 'Q3 campaign brief', meta: 'Shared by Priya' },
              { label: 'Monthly report', meta: 'Approved by Jordan' },
              { label: 'Launch blueprint', meta: 'Next run · Friday' },
            ],
          },
        },
        {
          eyebrow: 'Shared library',
          title: 'Update the playbook once and roll it out everywhere.',
          paragraphs: [
            'The way you run a campaign launch, monthly report, or client kickoff lives in the library as a blueprint. Anyone can run it in a client workspace with that client’s context filled in.',
            'You decide which blueprints clients can see, which stay internal, and which a client is allowed to adapt.',
          ],
          visual: {
            variant: 'library',
            title: 'Agency blueprint library',
            status: 'New version available',
            items: [
              {
                label: 'Campaign launch',
                meta: 'Available to active workspaces',
              },
              { label: 'Monthly report', meta: 'Updated 2 days ago' },
              { label: 'Client kickoff', meta: 'Internal only' },
              { label: 'Quarterly review', meta: 'Client visible' },
            ],
          },
        },
      ],
      audiencesEyebrow: 'One system, shared standards',
      audiencesTitle: 'Built for your whole team.',
      audiences: [
        {
          title: 'Account leads',
          description:
            'Every client’s context, tools, history, and approvals in one place.',
        },
        {
          title: 'Operations',
          description:
            'Coverage, onboarding, versioning, and handoffs without the scramble.',
        },
        {
          title: 'Finance',
          description:
            'Usage by client, so you know what each account really costs.',
        },
        {
          title: 'Developers',
          description:
            'Client repositories, webhooks, code reviews, release notes, and triggers.',
        },
        {
          title: 'Marketing',
          description:
            'Campaign blueprints, best practices, and brand voice—shared and per client.',
        },
      ],
      faqTitle: 'Questions agencies ask',
      finalCta: {
        description:
          'Create one client workspace today. Connect the tools they already use, run one blueprint, and see what it looks like when the work has a home.',
        note: 'No sales call required. Add clients and teammates whenever you are ready.',
        primaryLabel: 'Talk to the partner team',
        primaryHref: '/download',
        primaryActionName: 'Talk to the partner team',
        primaryAction: 'demo',
        secondaryAction: 'none',
      },
    },
  },
];

// The original governance and team usage explanations. Controls and governance reuses
// the governance copy with its Unstoppable-subscription qualifier.
const TEAM_SPENDING_FEATURES: ProductFeature[] = [
  {
    title: 'Control team costs and permissions',
    description:
      'Set access to models, agents, automations, plugins, and skills while monitoring usage, activity, and compliance in one place.',
  },
  {
    title: 'A live feed for your team, and context for your agents',
    description:
      'Every plan, PR, workflow run, and worktree summary streams into one live feed: instant visibility for your team, and durable, structured context for your agents. Instead of starting cold, agents stop re-deriving settled decisions and pick up where the last run left off. Shared context is what turns a room of isolated agents into a coordinated team.',
  },
];

const desktopSource = copyGroup(copy.desktopAiPages);
const DESKTOP_AI_PAGES = [
  ['bring-your-own-subscription', 'bringYourOwnSubscription', 'Agent choice'],
  ['browser-automations', 'browserAutomations', 'Built-in browser'],
  ['connectors', 'connectors', 'Connected tools'],
  ['parallel-agents', 'parallelAgents', 'Parallel work'],
  ['remote-control', 'remoteControl', 'Remote Control'],
  ['terminal', 'terminal', 'Terminal'],
  ['controls-and-governance', 'usageDashboard', 'Controls and governance'],
] as const;

const desktopPages = DESKTOP_AI_PAGES.map(([slug, key, eyebrow]) => {
  const source = copyGroup(desktopSource[key]);
  const sourceFeatures = featuresFrom(source, 3).map((feature, index) =>
    slug === 'connectors' && index === 0
      ? {
          ...feature,
          cta: {
            label: 'Explore connectors',
            href: CONNECTORS_URL,
            newTab: true,
          },
        }
      : slug === 'browser-automations' && index === 0
        ? {
            ...feature,
            title: WORK_FEATURE_COPY.tools.headline.join(''),
            description: WORK_FEATURE_COPY.tools.body,
          }
        : feature,
  );
  const isBringYourOwnSubscription = slug === 'bring-your-own-subscription';
  return {
    slug,
    eyebrow,
    seoTitle: text(source.seoTitle),
    seoDescription: text(source.seoDescription),
    title: text(source.title),
    subtitle: text(source.subtitle),
    downloadCta: downloadCtaFor(slug),
    featuresTitle:
      slug === 'connectors' || slug === 'terminal'
        ? HOME_FEATURE_HEADING_LINES.join('')
        : text(source.tilesTitle),
    features:
      slug === 'controls-and-governance'
        ? TEAM_SPENDING_FEATURES.map((feature, index) =>
            index === 0
              ? {
                  ...feature,
                  description: `${feature.description} These controls work with Unstoppable subscriptions.`,
                }
              : feature,
          )
        : isBringYourOwnSubscription
          ? [
              sourceFeatures[0],
              sourceFeatures[1],
              {
                title: 'Run any CLI agent',
                description:
                  'Use first-class Claude Code, Codex, and Cursor support, with Copilot and OpenCode coming soon. Run other CLI coding agents in the integrated terminal.',
              },
              {
                title: 'Run Agents in Parallel',
                description:
                  'Give each agent an isolated worktree so several tasks can move at once without overwriting one another.',
              },
              sourceFeatures[2],
            ].filter((feature): feature is ProductFeature => Boolean(feature))
          : sourceFeatures,
    faqs: isBringYourOwnSubscription
      ? [
          {
            question: 'Can I run a coding agent that is not built in?',
            answer:
              'Yes. Claude Code and Codex have first-class integrations, and any CLI agent can run inside the same persistent development environment.',
          },
          {
            question: 'Can I run more than one agent at a time?',
            answer:
              'Yes. Parallel sessions can work in isolated worktrees while Unstoppable keeps their context, usage, and outcomes organized in one workspace.',
          },
        ]
      : [],
    ...(slug === 'controls-and-governance'
      ? {
          image: USAGE_DASHBOARD_PREVIEW_SRC,
          imageWidth: 2364,
          imageHeight: 1974,
          imageAlt:
            'Unstoppable statistics dashboard showing organization usage, subscription costs, savings, and an illustrative daily activity chart',
        }
      : {}),
    visualLabel: text(source.visualLabel, `workspace / ${slug}`),
    tone: 'code',
  } satisfies ProductPageDefinition;
});

const siteBuilderSource = copyGroup(copy.aiSiteBuilder);
const siteBuilderBenefits = copyGroup(siteBuilderSource.benefits);
const siteBuilderFeatures = featuresFrom(siteBuilderBenefits, 6);

const customPages: ProductPageDefinition[] = [
  {
    slug: 'ai-site-builder',
    eyebrow: 'Website builder',
    seoTitle: text(siteBuilderSource.seoTitle),
    seoDescription: text(siteBuilderSource.seoDescription),
    title: text(siteBuilderSource.title),
    subtitle:
      'Describe the site you need. Unstoppable’s AI website builder turns your brief into a custom, hosted website you can keep refining with your agent.',
    downloadCta: downloadCtaFor('ai-site-builder'),
    closingCta: {
      title: 'Your next website starts with an idea',
      description: 'Explore AI website design with our AI website builder.',
    },
    featuresTitle: text(
      siteBuilderBenefits.tilesTitle,
      'Build and publish without starting from a blank page',
    ),
    features: siteBuilderFeatures,
    faqs: faqsFrom(siteBuilderSource),
    visualLabel: 'builder / live-preview',
    tone: 'work',
    composer: {
      agent: 'aiSiteBuilder',
      placeholder: 'Build a modern website for my business.',
      examples: [
        {
          title: 'Launch a business site',
          description: 'Turn a short business brief into a complete website.',
          prompt:
            'Build a modern business website with services, proof, pricing, and a contact form.',
        },
        {
          title: 'Create a product launch page',
          description: 'Ship a focused landing page for a new product.',
          prompt:
            'Create a conversion-focused launch page with benefits, social proof, pricing, and FAQs.',
        },
        {
          title: 'Publish a portfolio',
          description: 'Present work, capabilities, and contact details.',
          prompt:
            'Design a clean portfolio with project case studies, an about page, and an inquiry form.',
        },
        {
          title: 'Start a content site',
          description: 'Create the structure for articles and subscribers.',
          prompt:
            'Build a publication with categories, article pages, search, and a newsletter signup.',
        },
      ],
    },
  },
  {
    slug: 'mobile-app',
    eyebrow: 'Mobile app',
    seoTitle: 'Mobile AI agents for code & knowledge work',
    seoDescription:
      'Dispatch, monitor, approve, and review AI agent work from your phone while execution continues on your desktop.',
    title: 'Keep your coding agents moving on mobile',
    subtitle:
      'Check progress, answer questions, review changes, and keep work moving when you leave your desk. Remote Control connects back to your online desktop so you can pick up the same work when you return.',
    downloadCta: downloadCtaFor('mobile-app'),
    closingCta: {
      title: 'Keep work moving wherever you are',
      description:
        'Bring AI agent monitoring and remote approvals to your phone with our AI assistant app.',
    },
    featuresTitle: 'Remote AI agent management wherever you go',
    features: [
      {
        title: 'See every active task',
        description:
          'Use AI agent monitoring to see what is running, blocked, waiting for approval, or ready to review without reopening your desktop setup.',
      },
      {
        title: 'Unblock agents from anywhere',
        description:
          'Remote Control for AI agents lets you answer questions, add direction, and approve plans from your phone while your local agents continue working on your computer. Manage mobile agents without interrupting their work.',
      },
      {
        title: 'Review the result, not a summary',
        description:
          'Follow the live transcript, inspect the outcome, and keep pull requests moving from your mobile AI workspace. Stay connected to the work and the context behind it.',
      },
      {
        title: 'Get actionable notifications',
        description:
          'Our AI assistant app brings you back when an agent needs a decision or has a result ready. Keep track of important updates without constantly checking a terminal.',
      },
      {
        title: 'Resume on desktop',
        description:
          'Remote AI agent management keeps your task, plan, transcript, and review context connected. Return to the same workspace when you sit back down, whether you started from your AI coding app or desktop.',
      },
    ],
    faqs: [
      {
        question: 'Does the agent run on my phone?',
        answer:
          'Your phone gives you access to your agents; it doesn’t run local coding tasks itself. Remote Control connects to agents working on your computer, which must stay online. Cloud-based web agents are available through the AI agent mobile app without a desktop connection.',
      },
      {
        question: 'Can I approve plans and answer agent questions remotely?',
        answer:
          'Yes. Remote Control for AI agents lets you respond to questions and approve plans while you are away, so tasks can continue once you provide the input they need.',
      },
      {
        question: 'Will my workspace still be there when I return?',
        answer:
          'Yes. Your mobile AI workspace keeps the task, transcript, worktree, and review context connected so you can continue from your desktop without starting over.',
      },
    ],
    visualLabel: 'mobile / remote-control',
    tone: 'work',
    // Served from `apps/web/public`, NOT from `https://unstoppable.ai/homepage/…`.
    // That apex is the one this surface is taking over: post-cutover
    // `/homepage/*` is not in the Canopy-owned route set, so it falls through
    // the storefront 301 fallback and 404s outright if the storefront ever
    // reorganizes the path. A same-origin asset also needs no `remotePatterns`
    // entry to pass through the Next image optimizer.
    image: '/mobile-app-hero.png',
    // Intrinsic size of the checked-in asset (verified with `sips`).
    imageWidth: 704,
    imageHeight: 1524,
    secondaryImage:
      'https://storage.googleapis.com/unstoppable-client-assets/images/products/phoneChat.png',
    imageAlt: 'Unstoppable mobile app controlling active agent work',
  },
  {
    slug: 'teams',
    eyebrow: 'For teams',
    seoTitle: 'Unstoppable for Teams | AI Agent Governance and Cost Control',
    seoDescription:
      'See what your team ships and spends, manage shared plugins and defaults, and control AI agent access with role-based permissions.',
    title: 'See What Your Team Ships and Spends',
    subtitle:
      'Give your team a shared development setup and see agent activity, model usage, and delivery in one place. Set plugin defaults and role-based controls as adoption grows.',
    downloadCta: downloadCtaFor('teams'),
    featuresTitle: 'One Operating View for Every Teammate and Agent',
    features: [
      ...TEAM_SPENDING_FEATURES,
      {
        title: 'Team Plugin Defaults',
        description:
          'Give each team an approved starting set of plugins, skills, MCP servers, and working conventions.',
      },
      {
        title: 'Role-Based Administration',
        description:
          'Control who can configure providers, team defaults, permissions, budgets, and organization-wide policies.',
      },
      {
        title: 'Privacy-Aware Visibility',
        description:
          'Use metadata and attribution for operating insight without exposing private conversation content by default.',
      },
      {
        title: 'Built-In Browser Testing',
        description:
          'Let agents test live interfaces in an isolated browser while teammates continue using their own Chrome sessions.',
      },
    ],
    faqs: [
      {
        question: 'What appears in the team activity feed?',
        answer:
          'The feed can roll up worktree, plan, workflow, pull-request, model, token, cost, and tool-use metadata for team-scoped work.',
      },
      {
        question: 'Can administrators set default plugins for a team?',
        answer:
          'Yes. Teams can start from an approved set of plugins, skills, and connected tools, with configuration reserved for the roles you authorize.',
      },
      {
        question: 'Does team visibility expose private prompts?',
        answer:
          'The operating view is designed around metadata, attribution, and explicit access. Private conversation content is not exposed by default.',
      },
    ],
    visualLabel: 'organization / team-activity',
    tone: 'code',
  },
  {
    slug: 'agent-agnostic-ide',
    eyebrow: 'Unstoppable for developers',
    seoTitle: 'The Agent-Agnostic IDE | Unstoppable',
    seoDescription:
      'Use Claude Code, Codex, and the agents that come next without rebuilding your setup, tools, or workflow.',
    title: 'Bring Your Agents. Keep Your Environment.',
    subtitle:
      'Standardize the development environment—not the agent. Keep your code, worktrees, terminal, browser, skills, workflows, and team context in one persistent place.',
    downloadCta: downloadCtaFor('agent-agnostic-ide'),
    featuresTitle: 'Your Workflow Survives the Model Cycle',
    features: [
      {
        title: 'Choose the Best Agent for Each Task',
        description:
          'Use first-class Claude Code and Codex workflows while keeping the surrounding environment consistent.',
      },
      {
        title: 'Keep Native Agent Strengths',
        description:
          'A shared environment does not reduce every integration to the lowest common denominator.',
      },
      {
        title: 'Carry Your Setup Forward',
        description:
          'Keep tools, worktrees, skills, plugins, workflows, artifacts, and team context when agents or models change.',
      },
    ],
    faqs: [],
    visualLabel: 'workspace / agent-choice',
    tone: 'code',
  },
  {
    slug: 'workflows',
    image: WORKFLOWS_PREVIEW_SRC,
    imageWidth: 3456,
    imageHeight: 2172,
    imageAlt:
      'Multi-agent code review in Unstoppable, with a conversation on the left and a connected review workflow and report on the right',
    eyebrow: 'Automations',
    seoTitle: 'Multi-Agent Workflows | Unstoppable',
    seoDescription:
      'Turn one-off agent chats into reusable workflows with quality gates, scripts, approvals, schedules, and connected tools.',
    title: 'Build multi-agent workflows with Claude, Codex, & Cursor',
    subtitle:
      'Chain prompts and scripts across agents, then run them on a schedule, when something happens, or manually. Set up recurring planning, bug triage, and PR review with the checks your project needs.',
    downloadCta: downloadCtaFor('workflows'),
    featuresTitle: HOME_FEATURE_HEADING_LINES.join(''),
    features: [
      {
        title: 'Multiple Agents, One Outcome',
        description:
          'Let Claude plan, Codex implement, hooks validate, and another agent review without losing the task context.',
      },
      {
        title: 'Quality Gates You Control',
        description:
          'Pause for tests, approvals, or human judgment before consequential work moves forward.',
      },
      {
        title: 'Run on the Event That Matters',
        description:
          'Start from CI, source-control events, schedules, webhooks, or a task in the workspace.',
      },
    ],
    faqs: [],
    visualLabel: 'automation / release.yaml',
    tone: 'code',
  },
];

function createUseCasePage({
  slug,
  eyebrow,
  title,
  subtitle,
  featuresTitle,
  features,
  tone,
}: {
  slug: string;
  eyebrow: string;
  title: string;
  subtitle: string;
  featuresTitle: string;
  features: ProductFeature[];
  tone: 'code' | 'work';
}): ProductPageDefinition {
  return {
    slug,
    eyebrow,
    seoTitle: `${title} | Unstoppable`,
    seoDescription: subtitle,
    title,
    subtitle,
    downloadCta: downloadCtaFor(slug),
    featuresTitle,
    features,
    faqs: [
      {
        question: `What context does Unstoppable use for ${eyebrow.toLowerCase()}?`,
        answer:
          'You choose the files, workspaces, connected apps, and browser sessions available to the task. Sources and results stay attached so you can review how the agent reached its answer.',
      },
      {
        question: 'Can a person review the work before it moves forward?',
        answer:
          'Yes. Keep approvals at the steps that need judgment, then let the agent continue with the approved context instead of restarting the task.',
      },
    ],
    visualLabel: `use case / ${slug}`,
    tone,
    composer: composerForProduct(slug, title, features),
  };
}

const useCasePages: ProductPageDefinition[] = [
  createUseCasePage({
    slug: 'code-review',
    eyebrow: 'Code review',
    title: 'Automate code review with Claude, Codex, and Cursor',
    subtitle:
      "Have one agent review another's changes, verify findings, and send fixes through another review. Keep diffs, tests, and project context together before deciding what merges.",
    featuresTitle: 'A Review Loop That Goes Beyond the Diff',
    tone: 'code',
    features: [
      {
        title: 'Read the Whole Change',
        description:
          'Trace edited code into callers, schemas, tests, and related services instead of reviewing isolated lines.',
      },
      {
        title: 'Verify Every Finding',
        description:
          'Run focused tests, linters, type checks, and browser flows before turning a suspicion into a review comment. Send verified findings through fixes and another review.',
      },
      {
        title: 'Separate Building From Reviewing',
        description:
          'Let one agent implement and another review in an isolated worktree with the original plan and task context attached.',
      },
      {
        title: 'Keep Evidence With the Review',
        description:
          'Preserve commands, outputs, screenshots, and source locations so the author can act on each finding quickly.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'bug-investigation',
    eyebrow: 'Bug investigation',
    title: 'Automate bugfixes end-to-end with agents',
    subtitle:
      'Have agents investigate reports, inspect code and logs, reproduce failures, and prepare fixes for review. Put triage on a schedule so new issues keep moving without starting every investigation yourself.',
    featuresTitle: 'Give Every Bug a Complete Investigation Trail',
    tone: 'code',
    features: [
      {
        title: 'Reproduce the Failure',
        description:
          'Use the built-in browser, terminal, and runtime output to prove the issue before changing code.',
      },
      {
        title: 'Trace Across the Stack',
        description:
          'Follow the behavior through UI state, APIs, services, logs, and persistence without splitting context across tools.',
      },
      {
        title: 'Test Competing Causes',
        description:
          'Run focused experiments in an isolated worktree and record what each result rules in or out.',
      },
      {
        title: 'Verify the Fix End to End',
        description:
          'Repeat the original reproduction, run regressions, and capture the final result before the pull request is ready.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'code-planning',
    eyebrow: 'Code planning',
    title: 'Turn the Request Into a Plan You Can Review',
    subtitle:
      'Ask an agent to map the codebase, identify dependencies and risks, and propose the implementation sequence before a line of production code changes.',
    featuresTitle: 'Make the Plan a First-Class Part of the Work',
    tone: 'code',
    features: [
      {
        title: 'Ground the Plan in the Repository',
        description:
          'Inspect the actual modules, conventions, tests, and ownership boundaries that the change will touch.',
      },
      {
        title: 'Expose Decisions Early',
        description:
          'Call out assumptions, tradeoffs, migration steps, and risky dependencies while they are still cheap to change.',
      },
      {
        title: 'Approve Before Implementation',
        description:
          'Review and redirect the proposed sequence before the agent edits files or opens a pull request.',
      },
      {
        title: 'Carry Context Into the Build',
        description:
          'Keep the approved plan, source references, and acceptance criteria attached as implementation begins.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'talk-to-your-data',
    eyebrow: 'Talk to your data',
    title: 'Ask a Question Across All Your Business Data',
    subtitle:
      'Connect the sources your team already uses, ask in plain language, and get an answer that keeps its evidence, calculations, and follow-up work attached.',
    featuresTitle: 'Move From Scattered Sources to a Defensible Answer',
    tone: 'work',
    features: [
      {
        title: 'Connect the Right Sources',
        description:
          'Search approved files, spreadsheets, messages, project tools, and browser-accessible systems from one task.',
      },
      {
        title: 'Ask in Plain Language',
        description:
          'Describe the decision you need to make without translating it into a fragile chain of filters and formulas.',
      },
      {
        title: 'Trace Every Answer',
        description:
          'Keep source links, intermediate calculations, and caveats beside the conclusion for fast review.',
      },
      {
        title: 'Turn Insight Into Action',
        description:
          'Continue from the analysis into a brief, presentation, spreadsheet, message, or recurring workflow.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'spreadsheets',
    eyebrow: 'Spreadsheets',
    title: 'Clean, Analyze, and Explain the Sheet',
    subtitle:
      'Hand off messy exports, recurring analysis, and workbook updates while keeping formulas, source data, assumptions, and finished files reviewable.',
    featuresTitle: 'Delegate the Workbook, Not Just a Formula',
    tone: 'work',
    features: [
      {
        title: 'Clean Messy Data',
        description:
          'Normalize columns, reconcile duplicates, identify missing values, and preserve a clear record of each transformation.',
      },
      {
        title: 'Build the Analysis',
        description:
          'Create formulas, summaries, pivots, and charts around the business question you actually need answered.',
      },
      {
        title: 'Explain the Result',
        description:
          'Turn the finished workbook into a concise narrative with the drivers, caveats, and next actions called out.',
      },
      {
        title: 'Repeat It Reliably',
        description:
          'Save the process as a reusable workflow for the next export, reporting cycle, or connected data refresh.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'slides',
    eyebrow: 'Slides',
    title: 'Turn the Brief Into a Presentation',
    subtitle:
      'Research the subject, shape the narrative, draft the deck, and refine the final presentation in one continuous agent task.',
    featuresTitle: 'Go From Source Material to a Story People Can Use',
    tone: 'work',
    features: [
      {
        title: 'Research the Story',
        description:
          'Gather facts, examples, and source material before the deck commits to a point of view.',
      },
      {
        title: 'Structure the Narrative',
        description:
          'Build a clear arc for the audience, decision, and time available instead of filling a generic slide outline.',
      },
      {
        title: 'Create the Deck',
        description:
          'Draft concise slide copy, layouts, charts, and speaker-ready detail in a polished deliverable.',
      },
      {
        title: 'Revise With Context',
        description:
          'Apply feedback without losing the sources, positioning, or earlier decisions behind the presentation.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'financial-reports',
    eyebrow: 'Financial reports',
    title: 'Build Recurring Reports With the Trail Intact',
    subtitle:
      'Collect approved inputs, reconcile the period, calculate the metrics, and produce a review-ready report with sources and assumptions attached.',
    featuresTitle: 'Make Every Reporting Cycle Faster to Reproduce',
    tone: 'work',
    features: [
      {
        title: 'Collect the Inputs',
        description:
          'Pull approved data from files, spreadsheets, and connected systems into one traceable reporting task.',
      },
      {
        title: 'Reconcile the Period',
        description:
          'Flag missing records, mismatches, and unusual movements before they disappear into a summary number.',
      },
      {
        title: 'Explain the Drivers',
        description:
          'Pair tables and charts with a concise account of changes, assumptions, and items that need judgment.',
      },
      {
        title: 'Schedule the Workflow',
        description:
          'Reuse the approved process for the next weekly, monthly, or quarterly reporting cycle.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'blog-writing',
    eyebrow: 'Blog writing',
    title: 'Research, Draft, and Refine Every Post',
    subtitle:
      'Give an agent the audience, point of view, sources, and brand context, then move from research to a publish-ready draft without stitching together separate tools.',
    featuresTitle: 'Create Useful Content With the Evidence Attached',
    tone: 'work',
    features: [
      {
        title: 'Find the Real Question',
        description:
          'Research the audience, search intent, competing coverage, and primary sources before choosing the angle.',
      },
      {
        title: 'Draft in Your Voice',
        description:
          'Use your examples, product context, and editorial standards instead of generic fill-in-the-blank copy.',
      },
      {
        title: 'Keep Claims Traceable',
        description:
          'Attach sources and flag uncertainty so reviewers can verify the important claims quickly.',
      },
      {
        title: 'Repurpose the Finished Work',
        description:
          'Turn the approved post into social copy, email, sales enablement, and follow-up ideas without losing context.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'seo-analysis',
    eyebrow: 'SEO analysis',
    title: 'Find the Content Gaps Worth Closing',
    subtitle:
      'Research search results, compare competing coverage, connect performance data, and turn the opportunity into an evidence-backed content plan.',
    featuresTitle: 'Move From Rankings to a Prioritized Plan',
    tone: 'work',
    features: [
      {
        title: 'Map Search Intent',
        description:
          'Compare the questions, formats, and outcomes searchers expect across the result set.',
      },
      {
        title: 'Audit Competing Coverage',
        description:
          'Identify where existing pages are stronger, stale, repetitive, or missing primary evidence.',
      },
      {
        title: 'Prioritize the Opportunity',
        description:
          'Combine relevance, business value, difficulty, and current performance into a defensible roadmap.',
      },
      {
        title: 'Turn Analysis Into Content',
        description:
          'Carry the approved brief directly into an article, landing page, refresh, or internal-link update.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'dashboarding',
    eyebrow: 'Dashboarding',
    title: 'Turn Live Data Into a Decision-Ready View',
    subtitle:
      'Connect the relevant sources, define the metrics, build the view, and pair every chart with an explanation of what changed and why it matters.',
    featuresTitle: 'Build Dashboards That Answer the Next Question',
    tone: 'work',
    features: [
      {
        title: 'Unify the Inputs',
        description:
          'Bring approved campaign, sales, product, and operating data into a consistent model.',
      },
      {
        title: 'Define Metrics Clearly',
        description:
          'Document calculations, time windows, filters, and ownership so the team reads each number the same way.',
      },
      {
        title: 'Surface the Change',
        description:
          'Highlight meaningful movement, anomalies, and segments instead of adding another wall of charts.',
      },
      {
        title: 'Keep the View Current',
        description:
          'Refresh the workflow on a schedule and preserve the narrative behind each reporting period.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'socials-automation',
    eyebrow: 'Socials automation',
    title: 'Keep Social Content Moving Without Losing Your Voice',
    subtitle:
      'Turn launches, articles, milestones, and customer proof into channel-ready posts, then keep review and scheduling in the same workflow.',
    featuresTitle: 'Automate the Repetition, Keep the Editorial Judgment',
    tone: 'work',
    features: [
      {
        title: 'Find the Source Material',
        description:
          'Pull approved context from launches, blog posts, release notes, campaigns, and connected team updates.',
      },
      {
        title: 'Adapt for Each Channel',
        description:
          'Change the hook, length, format, and call to action without flattening every platform into the same post.',
      },
      {
        title: 'Review Before Publishing',
        description:
          'Keep brand, legal, and human approvals at the point where they add value.',
      },
      {
        title: 'Schedule the Campaign',
        description:
          'Coordinate the approved sequence and keep its source material attached for later iterations.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'outbound-automation',
    eyebrow: 'Outbound automation',
    title: 'Research the Account Before You Write the Message',
    subtitle:
      'Let agents build a qualified list, research each account, draft relevant outreach, and keep the follow-up sequence connected to the evidence.',
    featuresTitle: 'Make Outbound More Relevant and More Repeatable',
    tone: 'work',
    features: [
      {
        title: 'Define the Right Accounts',
        description:
          'Turn your ideal customer profile into concrete qualification rules the team can inspect and revise.',
      },
      {
        title: 'Research Every Prospect',
        description:
          'Gather current company, role, trigger, and fit context from approved sources before drafting outreach.',
      },
      {
        title: 'Write From the Evidence',
        description:
          'Generate messages around a real reason to reach out instead of superficial personalization tokens.',
      },
      {
        title: 'Coordinate the Follow-Up',
        description:
          'Keep replies, next steps, CRM context, and human approvals attached to the same campaign workflow.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'ai-crm',
    eyebrow: 'AI CRM',
    title: 'Keep Every Relationship and Next Step Current',
    subtitle:
      'Connect conversations, research, meetings, and workflow data so an agent can update the record, prepare the follow-up, and surface what needs attention.',
    featuresTitle: 'Turn the CRM Into an Active Working System',
    tone: 'work',
    features: [
      {
        title: 'Capture the Conversation',
        description:
          'Bring approved email, meeting, message, and note context into the account record without manual copying.',
      },
      {
        title: 'Prepare the Next Step',
        description:
          'Draft follow-ups, meeting briefs, and action items around the complete relationship history.',
      },
      {
        title: 'Keep the Workflow Honest',
        description:
          'Flag stale opportunities, missing owners, unlogged decisions, and deals whose stage no longer matches the evidence.',
      },
      {
        title: 'Surface What Needs Attention',
        description:
          'Create a focused daily view of replies, risks, commitments, and next actions across the team.',
      },
    ],
  }),
  createUseCasePage({
    slug: 'lead-scraping',
    eyebrow: 'Lead scraping',
    title: 'Build a Qualified List From the Open Web',
    subtitle:
      'Give an agent your market and qualification rules, then let it research browser-accessible sources, normalize the results, and preserve where every record came from.',
    featuresTitle: 'Collect Better Leads With a Verifiable Research Trail',
    tone: 'work',
    features: [
      {
        title: 'Start With Qualification',
        description:
          'Define industries, locations, roles, signals, and exclusions before collecting a large but unusable list.',
      },
      {
        title: 'Research With a Browser',
        description:
          'Navigate public sites and directories when the information is not available through an API or connector.',
      },
      {
        title: 'Normalize and Deduplicate',
        description:
          'Clean company names, roles, URLs, locations, and source fields into a consistent reviewable dataset.',
      },
      {
        title: 'Keep Source Provenance',
        description:
          'Attach the originating page and collection context so the team can verify, refresh, or remove a record.',
      },
    ],
  }),
];

const UNSTOPPABLE_PRODUCT_PAGES: Readonly<
  Record<string, ProductPageDefinition>
> = Object.fromEntries(
  [
    ...desktopPages,
    ...legacyPages,
    ...agencyPages,
    ...customPages,
    ...useCasePages,
    ...UNSTOPPABLE_TEAM_PRODUCT_PAGES,
    UNSTOPPABLE_PRIVACY_PAGE,
    ...UNSTOPPABLE_CODING_PRODUCT_PAGES,
  ].map((page): [string, ProductPageDefinition] => [page.slug, page]),
);

/**
 * NO `flatProductSlugs` HERE, ON PURPOSE. The flat compatibility slugs are a
 * request-path concern, and every consumer already reads them from the
 * copy-free leaf module `@/content/unstoppable-product-slugs`: `proxy.ts` (to
 * keep `/<slug>` anonymously reachable), `components/unstoppable-product-route`
 * (to resolve the flat route and emit its `rel=canonical`), and
 * `scripts/web/generate-owned-routes.mjs` (which parses that file's source with
 * bare node). Re-exposing the same array through this corpus only offered a
 * second path to it that pulls ~48 KB of copy JSON along — see the header of
 * `unstoppable-product-slugs.ts`.
 */
export type MarketingContent = {
  productPages: Readonly<Record<string, ProductPageDefinition>>;
  productSlugs: readonly string[];
  composerProductSlugs: readonly string[];
};

const MARKETING_CONTENT_BY_BRAND: Readonly<
  Record<string, MarketingContent | undefined>
> = {
  'unstoppable-code': {
    productPages: UNSTOPPABLE_PRODUCT_PAGES,
    productSlugs: UNSTOPPABLE_PRODUCT_SLUGS,
    composerProductSlugs: UNSTOPPABLE_COMPOSER_PRODUCT_SLUGS,
  },
};

/**
 * Resolve the marketing corpus explicitly owned by a brand, if any.
 *
 * The lookup consults OWN keys only. `MARKETING_CONTENT_BY_BRAND` is a plain
 * object literal, so a bare `[brandId]` index also resolves inherited
 * `Object.prototype` members (`constructor`, `toString`, `__proto__`) and hands
 * back a truthy value that is not a corpus.
 *
 * That matters more here than at the two `findProductPage` call sites that
 * already carry this guard: `requireMarketingBrandForCurrentRequest()`
 * (`@/lib/unstoppable-marketing-brand`) uses `getMarketingContent(brand.id) ===
 * undefined` as its FAIL-CLOSED gate for the whole marketing surface. Brand ids
 * are host-derived from a fixed set today, so no request reaches this — but a
 * fail-closed gate that opens on a prototype member is not one worth relying on
 * being unreachable.
 */
export function getMarketingContent(
  brandId: 'unstoppable-code',
): MarketingContent;
export function getMarketingContent(
  brandId: string,
): MarketingContent | undefined;
export function getMarketingContent(
  brandId: string,
): MarketingContent | undefined {
  return Object.hasOwn(MARKETING_CONTENT_BY_BRAND, brandId)
    ? MARKETING_CONTENT_BY_BRAND[brandId]
    : undefined;
}
