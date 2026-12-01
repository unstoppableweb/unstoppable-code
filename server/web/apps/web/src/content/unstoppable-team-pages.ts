import type {
  ProductLongformStory,
  ProductPageDefinition,
} from './unstoppable-product-pages';
import { HOME_HERO_SUBTITLE } from '@/lib/landing-copy';

function demoIntro(
  eyebrow: string,
  title: string,
  description: string,
): ProductLongformStory['introCta'] {
  return {
    eyebrow,
    title,
    description,
    label: 'Book a demo',
    href: '/download',
    actionName: 'Book a demo',
    action: 'demo',
  };
}

function signUpFinal(
  description: string,
  note = 'See how the workspace fits the way your team already works.',
): ProductLongformStory['finalCta'] {
  return {
    description,
    note,
    primaryLabel: 'Get started',
    primaryHref: '/download',
    primaryActionName: 'Get started',
    secondaryLabel: 'Sign up',
    secondaryActionName: 'Sign up',
    secondaryAction: 'signup',
  };
}

function signUpIntro(
  eyebrow: string,
  title: string,
  description: string,
): ProductLongformStory['introCta'] {
  return {
    eyebrow,
    title,
    description,
    label: 'Sign up',
    href: '/login?callbackURL=%2Fchat&mode=signup',
    actionName: 'Sign up',
  };
}

const agencyPage = {
  slug: 'agents-for-agencies',
  eyebrow: 'For agencies',
  seoTitle: 'Multi AI Agent Workspace for Agencies',
  seoDescription:
    'AI workspace for agencies managing multiple clients. Reuse proven processes, keep client context separate, and deliver work from one workspace.',
  title: 'Build it once. Deploy it to every client.',
  subtitle:
    'Package one AI solution, roll it out across your whole book of clients, and run all of it from a single console. White-label it, keep the margin, and build your first blueprint with a Partner Solutions Engineer.',
  downloadCta: 'See Unstoppable in your delivery process',
  featuresTitle: 'Turn Your Best Delivery Process Into a System',
  features: [
    {
      label: 'Client workspaces',
      title: 'One Workspace Per Client',
      description:
        "We're building a dedicated workspace to keep each client's files, tools, instructions, conversations, and work together, so your team can move between accounts without rebuilding context.",
    },
    {
      label: 'Reusable workflows',
      title: 'Reusable Agency Workflows',
      description:
        'Save the processes that work, then bring them into the next client workspace. Keep the structure and tailor the inputs, tools, and review steps for each new account.',
    },
    {
      label: 'Task context',
      title: 'The Right Context on Every Task',
      description:
        'Attach brand guidance, past decisions, reference work, and connected sources to the work itself, so agents and teammates can pick it up with the foundation already in place.',
    },
    {
      label: 'Human review',
      title: 'Human Review Built Into Delivery',
      description:
        'Add a review point before work reaches the client. Your team can inspect the plan and refine the output before it goes out.',
    },
    {
      label: 'Repeatable systems',
      title: 'Repeatable, Reviewable Client Work',
      description:
        'Use our AI workspace for agencies to make business process automation repeatable and reviewable across client accounts.',
    },
  ],
  faqs: [
    {
      question: 'What kinds of agencies is Unstoppable AI built for?',
      answer:
        "The agency experience is built for any agency managing repeated work across several client accounts: marketing, web, sales, creative, PR, email, or otherwise. During the demo, we'll focus on the services and client workflows your team runs most often.",
    },
    {
      question: 'How does Unstoppable keep client work separate?',
      answer:
        'The agency experience is being built around dedicated client workspaces. Each workspace holds its own context, tools, workflows, and access settings so the team can work across accounts with clear boundaries.',
    },
    {
      question: 'Can we reuse a workflow for another client?',
      answer:
        "Yes. Save a workflow that works, then bring it into your next project and adjust the context, tools, and review steps for that client. Dedicated, fully separated client workspaces are the model we're building toward.",
    },
    {
      question: 'Which tools does it connect to?',
      answer:
        'Unstoppable connects to Instagram, Facebook, and LinkedIn today, with more platforms rolling out, and supports MCP-based tools for the rest of your stack. An embedded browser is included and improving fast.',
    },
  ],
  visualLabel: 'workspace / client-delivery',
  tone: 'work',
  heroLabel: 'Agency partner program',
  heroPrimaryCta: {
    action: 'demo',
    label: 'Talk to the partner team',
    actionName: 'Talk to the partner team',
  },
  longformStory: {
    heroCta: 'demo',
    introCta: demoIntro(
      'The problem',
      'Every New Client Comes With Another Setup',
      'New client setup can consume hours before the work starts. Then the same process starts again with the next client.',
    ),
    detailsEyebrow: 'A repeatable agency system',
    detailsTitle: 'Keep Client Context, Workflows, and Review Connected',
    details: [
      {
        eyebrow: 'Scattered context',
        title: 'Client Context Lives Everywhere',
        paragraphs: [
          'Brand assets sit in a folder, prompts are set up in personal accounts, and campaign analytics history is buried in Slack. Your team spends too much time finding the context and background before any work actually begins.',
        ],
        visual: {
          variant: 'connections',
          title: 'Client workspace',
          status: 'Context connected',
          items: [
            { label: 'Brand files', meta: 'Approved guidance and assets' },
            { label: 'Account history', meta: 'Decisions and prior work' },
            { label: 'Connected tools', meta: 'The client stack in one place' },
          ],
        },
      },
      {
        eyebrow: 'Shared process',
        title: 'Strong Workflows Should Not Stay Stuck With One Person',
        paragraphs: [
          'Your best operator knows the whole process, but the rest of the team depends on handoffs, documents, and memory to recreate that same process.',
          'Different clients use different tools, models, and approval paths. Without a shared system, each account becomes another one-off pile of automations.',
        ],
        visual: {
          variant: 'library',
          title: 'Agency workflow library',
          status: 'Ready to reuse',
          items: [
            { label: 'Client kickoff', meta: 'Shared workflow' },
            { label: 'Campaign launch', meta: 'Shared workflow' },
            { label: 'Monthly report', meta: 'Shared workflow' },
            { label: 'Editorial review', meta: 'Shared workflow' },
          ],
        },
      },
      {
        eyebrow: 'Agency judgment',
        title: 'AI Output Still Needs Agency Judgment',
        paragraphs: [
          'Client work needs review and context before anyone sees it. A fast first draft saves little time when the team still has to fix all the mistakes before delivery.',
        ],
        visual: {
          variant: 'approvals',
          title: 'Client delivery',
          status: 'Review required',
          items: [
            { label: 'Prepare the work', meta: 'Complete' },
            { label: 'Check client context', meta: 'Complete' },
            { label: 'Agency review', meta: 'Waiting' },
          ],
        },
      },
      {
        eyebrow: 'How it works',
        title: 'A Repeatable Path for Every Client',
        paragraphs: [
          "Create a clean workspace for the account and add only the team members who need access. Bring in the client's brand files, project history, instructions, and tools.",
          "Start from one of your agency's proven workflows, adjust the brief, agents, tools, and checkpoints, then follow the work in one place until it is ready to deliver.",
        ],
        visual: {
          variant: 'approvals',
          title: 'Client delivery workflow',
          status: 'Reusable workflows and review are ready today',
          items: [
            { label: 'Create the workspace', meta: 'Complete' },
            { label: 'Add client context', meta: 'Complete' },
            { label: 'Bring in a workflow', meta: 'Complete' },
            { label: 'Run, review, deliver', meta: 'Waiting' },
          ],
        },
      },
      {
        eyebrow: 'Scale delivery',
        title: 'Take on More Client Work Without Rebuilding Every Account',
        paragraphs: [
          'New people can follow the process, great work becomes reusable, and account context stays with the work.',
          'Shorten setup for new clients, improve handoffs across the team, keep review consistent before delivery, and track tools, work, and usage in one place.',
        ],
        visual: {
          variant: 'history',
          title: 'Agency operating system',
          status: 'Built to scale across accounts',
          items: [
            { label: 'Setup', meta: 'Shorter for every new client' },
            { label: 'Handoffs', meta: 'Clear across the team' },
            { label: 'Review', meta: 'Consistent before delivery' },
            { label: 'Usage', meta: 'Visible by workspace' },
          ],
        },
      },
    ],
    audiencesEyebrow: 'Use cases',
    audiencesTitle: 'Move Client Work Through One Workspace',
    audiences: [
      {
        title: 'Website production',
        description:
          'Turn a client brief into a working website, review the result, connect the domain, and publish from the same workspace.',
      },
      {
        title: 'Research and content',
        description:
          "Research the market, draft the piece, apply the client's voice, and route it through editorial review.",
      },
      {
        title: 'Outbound and lead operations',
        description:
          "Build prospect lists, check the data, prepare outreach, and keep the account's targeting rules attached to the workflow.",
      },
      {
        title: 'Reporting and client updates',
        description:
          'Pull the latest account information, prepare the analysis, and turn it into a client-ready report or presentation.',
      },
      {
        title: 'Client support',
        description:
          "Handle questions with the same context and review standards, and hand off anything that needs an account lead's judgment.",
      },
    ],
    faqTitle: 'Frequently Asked Questions',
    finalCta: {
      description:
        "Book a demo and show us how your team runs client work. We'll walk through the most relevant workflows, answer product questions, and discuss what an agency setup could look like for your team.",
      note: 'See how the workspace fits the way your team already works.',
      primaryLabel: 'Talk to the partner team',
      primaryHref: '/download',
      primaryActionName: 'Talk to the partner team',
      primaryAction: 'demo',
      secondaryAction: 'none',
    },
  },
} satisfies ProductPageDefinition;

const developerPage = {
  slug: 'agents-for-developers',
  eyebrow: 'For developers',
  seoTitle: 'The #1 AI Coding Workspace for Running Claude Code and Codex',
  seoDescription:
    'AI coding workspace for Claude Code and Codex: run parallel worktrees, retain context across models, review plans and diffs, and track usage in one workspace.',
  title: 'The agent IDE for 10x developers.',
  subtitle: HOME_HERO_SUBTITLE,
  downloadCta: 'Keep Your AI Coding Tools Together',
  featuresTitle: 'One Agentic Development Environment for Every Agent',
  features: [
    {
      label: 'Choose any agent',
      title: 'Choose the Agent That Fits the Task',
      description:
        'Use either provider, run both on separate tasks, or launch another CLI agent from the same app without rebuilding your setup in another terminal.',
    },
    {
      label: 'Isolated worktrees',
      title: 'One Worktree Per Task',
      description:
        'Separate working directories keep each task scoped to its own branch and files.',
    },
    {
      label: 'Parallel work',
      title: 'Work in Parallel',
      description:
        'Start several coding agents against the same repository and keep each run visible from one place.',
    },
    {
      label: 'Review first',
      title: 'Review Before Merge',
      description:
        'Inspect plans, diffs, and pull requests before changes move into the branch you ship.',
    },
    {
      label: 'Task context',
      title: 'Keep Task Context With the Code',
      description:
        'Keep the worktree, agent thread, terminal output, files, diffs, browser activity, and pull request status attached to the task.',
    },
    {
      label: 'Usage visibility',
      title: 'Choose Agents and Track Usage',
      description:
        'Compare token usage, spend, status, and transcripts in one dashboard, attached to the session and model that produced them.',
    },
  ],
  faqs: [
    {
      question: 'Can I run Claude Code and Codex in the same workspace?',
      answer:
        'Yes. Unstoppable runs both alongside other CLI agents, with each task in its own isolated Git worktree.',
    },
    {
      question: 'How do parallel coding agents avoid conflicting changes?',
      answer:
        'Each agent works from a separate Git worktree with its own branch and working directory. You can review the plan, diff, and pull request for each task before merging it.',
    },
    {
      question: 'Can I use the subscriptions I already pay for?',
      answer:
        'Yes. Connect the Claude Code and Codex subscription you already use and run either provider from Unstoppable Code.',
    },
    {
      question: 'Can I track AI coding costs?',
      answer:
        'Yes. The usage dashboard tracks token usage, spend, status, and transcripts across sessions, models, and agents.',
    },
    {
      question: 'What is coming soon for teams?',
      answer:
        'Workspace and worktree sharing is coming soon. It will let teammates view shared work and the context around it.',
    },
  ],
  visualLabel: 'workspace / parallel-development',
  tone: 'code',
  longformStory: {
    introCta: {
      eyebrow: 'Claude Code · Codex · Any CLI agent',
      title: 'Bring the Agents You Already Use Into One Environment',
      description:
        'Your provider connection stays attached to the environment you use for real work. Pick a model for the task in front of you, then keep moving.',
      label: 'Download now',
      href: '/download',
      actionName: 'Download developer workspace',
    },
    detailsEyebrow: 'The full development trail',
    detailsTitle: 'Keep Every Agent Task on Its Own Path',
    details: [
      {
        eyebrow: 'Parallel worktrees',
        title: 'Run Parallel Coding Agents in Isolated Git Worktrees',
        paragraphs: [
          'Give every task its own worktree, branch, and working directory. A frontend change, an API fix, and a test pass can run at the same time while each agent works against its own checkout.',
          'The workspace shows active work, paused runs, and completed results together. Review every plan and pull request on its own path before you decide what should merge.',
        ],
        visual: {
          variant: 'history',
          title: 'Parallel worktrees',
          status: 'Three tasks moving independently',
          items: [
            { label: 'Frontend change', meta: 'Worktree · active' },
            { label: 'API fix', meta: 'Worktree · ready to review' },
            { label: 'Test pass', meta: 'Worktree · complete' },
          ],
        },
      },
      {
        eyebrow: 'Durable context',
        title: 'Return to the Task’s Actual Working State',
        paragraphs: [
          'An agent task has more than a prompt. It has the worktree, agent thread, terminal output, files, diffs, browser activity, and GitHub or pull request status around it.',
          'Unstoppable keeps that work together, so your agent has the context you already built and you have the record of what happened.',
        ],
        visual: {
          variant: 'connections',
          title: 'Task context',
          status: 'Attached to the work',
          items: [
            { label: 'Thread', meta: 'Plan and agent transcript' },
            { label: 'Files', meta: 'Branch and diff' },
            { label: 'Terminal', meta: 'Commands and test output' },
            { label: 'Pull request', meta: 'Status and review' },
          ],
        },
      },
      {
        eyebrow: 'Model and usage',
        title: 'Choose Agents and Track Usage',
        paragraphs: [
          'Run either provider with the subscriptions you already have, then compare token usage, spend, status, and transcripts in one usage dashboard.',
          'Choose a provider for a refactor, debugging pass, or code review based on the work and usage you can see.',
        ],
        visual: {
          variant: 'connections',
          title: 'Agent usage',
          status: 'Visible by session and model',
          items: [
            { label: 'Claude Code', meta: 'Sessions and usage' },
            { label: 'Codex', meta: 'Sessions and usage' },
          ],
        },
      },
      {
        eyebrow: 'Remote Control',
        title: 'Check Tasks From Anywhere',
        paragraphs: [
          'Remote Control mirrors an active desktop session to your phone and the web. Check progress, respond when an agent needs input, and review work while you are away from the desk.',
          'The desktop session remains the execution environment. Remote Control gives you a view and a way to direct the work already running there.',
        ],
        visual: {
          variant: 'notifications',
          title: 'Remote Control',
          status: 'Desktop session online',
          items: [
            { label: 'Plan ready', meta: 'Review from your phone' },
            { label: 'Agent question', meta: 'Respond from anywhere' },
            { label: 'Pull request', meta: 'Ready to inspect' },
          ],
        },
      },
      {
        eyebrow: 'Coming soon',
        title: 'Share Workspaces With Your Team',
        paragraphs: [
          'Invite a teammate into a workspace or worktree, keep a shared view of work in progress, and preserve the relevant task context as work moves between people.',
        ],
        visual: {
          variant: 'library',
          title: 'Shared workspace',
          status: 'Coming soon',
          items: [
            { label: 'Shared work', meta: 'Workspace and worktree access' },
            { label: 'Shared context', meta: 'Plans, diffs, and history' },
          ],
        },
      },
    ],
    audiencesEyebrow: 'Built for parallel development',
    audiencesTitle: 'Review Every Task on Its Own Path',
    audiences: [
      {
        title: 'One worktree per task',
        description:
          'Separate working directories keep each task scoped to its own branch and files.',
      },
      {
        title: 'Work in parallel',
        description:
          'Start several coding agents against the same repository and keep each run visible from one place.',
      },
      {
        title: 'Review before merge',
        description:
          'Inspect plans, diffs, and pull requests before changes move into the branch you ship.',
      },
    ],
    faqTitle: 'Frequently Asked Questions',
    finalCta: {
      description:
        'Run the agents you already use, keep each task in its own worktree, and keep the full development trail close to the code.',
      note: 'Claude Code, Codex, and other CLI agents in one desktop workspace.',
      primaryLabel: 'Get started',
      primaryHref: '/download',
      primaryActionName: 'Download developer workspace',
      secondaryLabel: 'Sign up',
      secondaryActionName: 'Sign up',
      secondaryAction: 'signup',
    },
  },
} satisfies ProductPageDefinition;

const marketingPage = {
  slug: 'agents-for-marketers',
  eyebrow: 'For marketing teams',
  seoTitle: 'The #1 AI Workspace for Marketing Teams',
  seoDescription:
    'An AI workspace for marketing teams where campaign research, content, social posts, and review stay connected from brief through final approval.',
  title: 'The #1 AI Workspace for Marketing Teams',
  subtitle:
    'Unstoppable AI gives marketing leaders one place to research the market, shape the message, make content, and see what happened after launch. Source material, brand context, and working drafts stay close to each campaign.',
  downloadCta: 'Keep Campaign Processes in Team Reach',
  featuresTitle: 'The Agent Workspace for Marketing Teams',
  features: [
    {
      label: 'Find the angle',
      title: 'Find the Angle Before Writing the Asset',
      description:
        'Pull in source material and current information from the live web, then turn it into a clear brief your team can write from.',
    },
    {
      label: 'Use real context',
      title: 'Create Content From Your Company’s Real Context',
      description:
        'Give an agent the audience, point of view, source material, and brand guidance. Draft articles, campaign copy, emails, landing-page sections, and first versions your team can shape.',
    },
    {
      label: 'Ground the research',
      title: 'Make Search Work Practical',
      description:
        "Search and pull in live pages from the web, so your team's research and drafts stay grounded in current information.",
    },
    {
      label: 'Keep social moving',
      title: 'Keep Social Moving Without Losing the Voice',
      description:
        'Turn a launch, article, customer story, or product milestone into channel-ready posts, then prepare them for review before publishing.',
    },
  ],
  faqs: [
    {
      question: 'Who is Unstoppable AI for?',
      answer:
        'It is for marketing leaders and their teams, including content, demand generation, social, growth, and brand teams. It gives them one workspace for the work around a campaign, from the source material through the final report.',
    },
    {
      question: 'What can teams use Unstoppable for?',
      answer:
        'Marketing research grounded in the live web, content briefs and drafts, social content for review, and campaign planning are the core jobs this marketing workspace supports today.',
    },
    {
      question: 'Will the work use our brand context?',
      answer:
        'Yes. Add the source material, customer evidence, messaging, and guidance that make the work specific to your company. The goal is for your team to review material built from the right background.',
    },
    {
      question: 'Can teams review work before publishing?',
      answer:
        'Yes. The product pages for content and social workflows make review part of the process. Your team keeps control of the final decision.',
    },
    {
      question: 'Can Unstoppable AI help with SEO work?',
      answer:
        'Unstoppable can search the web and pull in current pages to ground your content research and keep the relevant sources with the work.',
    },
  ],
  visualLabel: 'workspace / campaign',
  tone: 'work',
  longformStory: {
    introCta: signUpIntro(
      'The problem',
      'Keep Campaign Context in One Place',
      'Customer conversations, brand guidance, performance data, and the latest brief are usually spread across too many places. Keep a shared working record of what the audience cares about, what the brand can say, which sources support the claim, and what the team learned after launch.',
    ),
    detailsEyebrow: 'How it works',
    detailsTitle: 'Turn Campaign Questions Into Work',
    details: [
      {
        eyebrow: 'From signal to launch',
        title: 'Build From Evidence and Keep Human Judgment in the Loop',
        paragraphs: [
          'Start with a campaign brief, launch notes, customer research, a product update, or the question the team needs to answer.',
          'Research the audience, keep useful sources with the task, make the brief, article, email, social posts, or content plan, then review and refine the work before it moves forward.',
        ],
        visual: {
          variant: 'approvals',
          title: 'Campaign workflow',
          status: 'Review stays in the loop',
          items: [
            { label: 'Start with the signal', meta: 'Complete' },
            { label: 'Build from evidence', meta: 'Complete' },
            { label: 'Make the campaign work', meta: 'Complete' },
            { label: 'Review and move forward', meta: 'Waiting' },
          ],
        },
      },
      {
        eyebrow: 'Campaign context',
        title: 'Start With What Your Team Knows',
        paragraphs: [
          'Your audience does not need another version of the same generic post. They need work shaped by the customer language, product knowledge, approved messaging, and decisions your team has built over time.',
          'Use that context when researching, writing, repurposing, planning, or preparing a campaign report.',
        ],
        visual: {
          variant: 'connections',
          title: 'Campaign sources',
          status: 'Attached to the work',
          items: [
            { label: 'Customer evidence', meta: 'Research and language' },
            { label: 'Product knowledge', meta: 'Launch and product notes' },
            { label: 'Approved messaging', meta: 'Brand guidance' },
            { label: 'Past decisions', meta: 'Campaign history' },
          ],
        },
      },
      {
        eyebrow: 'Point of view',
        title: 'Bring the Inputs That Make the Work Yours',
        paragraphs: [
          'Keep customer evidence, launch materials, style guidance, product notes, existing content, and the team’s editorial judgment close to the work.',
        ],
        visual: {
          variant: 'history',
          title: 'Editorial context',
          status: 'Ready for the next draft',
          items: [
            { label: 'Voice', meta: 'Style guidance' },
            { label: 'Proof', meta: 'Customer evidence' },
            { label: 'Product', meta: 'Approved launch notes' },
            { label: 'Editorial', meta: 'Team decisions' },
          ],
        },
      },
      {
        eyebrow: 'Team workspace',
        title: 'Keep Campaign Processes in Team Reach',
        paragraphs: [
          'Save the way a campaign gets done, then give the rest of the team the same starting point. The brief, source material, brand guidance, and review steps stay with the workflow.',
          'Research, content, and social can inform each other in one multi-agent workspace instead of passing context through a chain of disconnected tools.',
        ],
        visual: {
          variant: 'library',
          title: 'Marketing workflow library',
          status: 'Shared with the team',
          items: [
            { label: 'Campaign brief', meta: 'Reusable workflow' },
            { label: 'Article draft', meta: 'Reusable workflow' },
            { label: 'Social launch', meta: 'Reusable workflow' },
            { label: 'Campaign report', meta: 'Reusable workflow' },
          ],
        },
      },
    ],
    audiencesEyebrow: 'Use cases',
    audiencesTitle: 'Move Marketing Work Forward',
    audiences: [
      {
        title: 'Content leaders',
        description:
          'Find the real question, build a sourced brief, draft from approved material, and repurpose the finished work.',
      },
      {
        title: 'Demand generation leaders',
        description:
          'Bring campaign context together and prepare the plan and supporting content without losing the reasoning between steps.',
      },
      {
        title: 'Social leaders',
        description:
          'Turn existing work into posts for the channels that matter, with editorial review close to the source material.',
      },
      {
        title: 'Brand leaders',
        description:
          'Work from approved messaging, customer proof, and brand decisions while keeping the quality bar clear.',
      },
    ],
    faqTitle: 'Frequently Asked Questions',
    finalCta: signUpFinal(
      'Save the way a campaign gets done, then give the whole team the same starting point: the brief, source material, brand guidance, and review steps together in one workspace.',
    ),
  },
} satisfies ProductPageDefinition;

const salesPage = {
  slug: 'agents-for-sales',
  eyebrow: 'For sales teams',
  seoTitle: 'The Best AI Workspace for Sales Teams',
  seoDescription:
    'The AI workspace for sales teams to source and enrich prospects, launch campaigns, manage follow-up, and review work before it goes out.',
  title: 'The #1 AI Workspace for Sales Teams',
  subtitle:
    'Keep prospect research, campaign context, connected tools, reusable workflows, and review in one place. Run outbound and other repeatable sales work without losing the context behind it.',
  downloadCta: 'Give Every Seller a Better Starting Point',
  featuresTitle: 'Keep Outbound Work Connected',
  features: [
    {
      label: 'Source prospects',
      title: 'Source and Enrich Prospects',
      description:
        'Describe your ideal customer and Unstoppable sources a targeted list, then enriches each contact with the details that make outreach relevant instead of generic.',
    },
    {
      label: 'Manage lists',
      title: 'Build and Manage Prospect Lists',
      description:
        'Keep your lists in the same place you research and write from, so nothing gets lost between finding a prospect and reaching them.',
    },
    {
      label: 'Launch outreach',
      title: 'Launch an Outreach Campaign',
      description:
        'Spin up the sequence, copy, and targeting from a single prompt, and get a campaign running instead of a blank draft.',
    },
    {
      label: 'Run follow-up',
      title: 'Run Controlled Follow-Up Sequences',
      description:
        "Follow-ups go out on the sequence you set, so a prospect who doesn't reply on the first email isn't the end of the conversation.",
    },
    {
      label: 'Handle replies',
      title: 'Handle Replies in the Unstoppable UI',
      description:
        'Replies land where the rest of the work happens, and the agent loops your team in when a lead needs a person.',
    },
    {
      label: 'Review each step',
      title: 'Review or Approve Each Step',
      description:
        'Set the review points your team needs and keep people in control of the steps that matter.',
    },
  ],
  faqs: [
    {
      question: 'Who is Unstoppable AI for?',
      answer:
        'This AI workspace is for B2B sales leaders and their teams, including sales directors, VPs of Sales, SDR and BDR leaders, account executives, and sales managers.',
    },
    {
      question: 'What can sales teams use Unstoppable AI for?',
      answer:
        'Sales teams can use the workspace for prospect sourcing and enrichment, list management, email campaigns, sequence-controlled follow-up, reply handling, and review. The context, tools, and approvals stay connected throughout the workflow.',
    },
    {
      question: 'Can teams review outreach first?',
      answer:
        'Yes. Set review and approval points wherever your team wants oversight, and keep people in control of the final decision.',
    },
    {
      question: 'Can Unstoppable AI automate sales follow-up?',
      answer:
        'Yes. Unstoppable runs follow-ups automatically on the sequence you set for your email campaigns, with review points wherever your team wants oversight.',
    },
  ],
  visualLabel: 'workspace / outbound-campaign',
  tone: 'work',
  longformStory: {
    introCta: signUpIntro(
      'The problem',
      'Good Sales Work Starts Before the First Call',
      'Reps spend too much time looking for account details, piecing together prior conversations, and deciding what to do next. Find the right prospects, reach them with something relevant, and keep follow-up moving so sellers have more time for the conversations that count.',
    ),
    detailsEyebrow: 'One connected sales process',
    detailsTitle: 'Turn Ideal Customers Into Campaigns',
    details: [
      {
        eyebrow: 'Connected context',
        title: 'Sales Work Spans Too Many Tools',
        paragraphs: [
          'Prospect research, campaign context, messaging, follow-up, and review often live in different systems. Unstoppable brings that work into one workspace so the team can run a consistent process without rebuilding context at every step.',
        ],
        visual: {
          variant: 'connections',
          title: 'Sales workspace',
          status: 'Campaign context connected',
          items: [
            { label: 'Prospect research', meta: 'Accounts and signals' },
            { label: 'Messaging', meta: 'Campaign brief and copy' },
            { label: 'Follow-up', meta: 'Sequence and replies' },
            { label: 'Review', meta: 'Team approvals' },
          ],
        },
      },
      {
        eyebrow: 'How it works',
        title: 'From Ideal Prospect to Managed Follow-Up',
        paragraphs: [
          'Describe the industries, roles, and signals that make a prospect worth reaching. Unstoppable sources and enriches the list with details that make the outreach relevant.',
          'Draft the sequence, copy, and targeting from one brief. Follow-ups run on the sequence you set, replies stay in the Unstoppable UI, and your team can review any step it wants control over.',
        ],
        visual: {
          variant: 'approvals',
          title: 'Outbound campaign',
          status: 'Human review where you want it',
          items: [
            { label: 'Describe the prospect', meta: 'Complete' },
            { label: 'Source and enrich', meta: 'Complete' },
            { label: 'Draft and launch', meta: 'Complete' },
            { label: 'Manage replies', meta: 'Waiting' },
          ],
        },
      },
    ],
    audiencesEyebrow: 'Use cases',
    audiencesTitle: 'Keep Sales Work Moving',
    audiences: [
      {
        title: 'Sales leaders',
        description:
          'Give the team one workspace for prospect research, campaigns, follow-up, and review.',
      },
      {
        title: 'SDR and BDR leaders',
        description:
          'Source and enrich lists at scale, launch campaigns, and set review points before anything sends.',
      },
      {
        title: 'Account executives',
        description:
          'Get warmer conversations from campaigns sourced and enriched before the first reply reaches you.',
      },
      {
        title: 'Sales managers',
        description:
          'See how sourcing, campaigns, and replies are going, with oversight wherever the team needs it.',
      },
    ],
    faqTitle: 'Frequently Asked Questions',
    finalCta: signUpFinal(
      'Bring prospecting, outreach, and follow-up into a multi-agent workspace for sales teams, with review built in wherever you want it.',
    ),
  },
} satisfies ProductPageDefinition;

const customerSupportPage = {
  slug: 'agents-for-customer-service',
  eyebrow: 'For customer service teams',
  seoTitle: 'The #1 Multi-Agent Workspace for Customer Service Teams',
  seoDescription:
    'The multi-agent workspace for customer service teams where knowledge, workflow context, and review steps stay connected.',
  title: 'The #1 Multi-Agent Workspace for Customer Service Teams',
  subtitle:
    'Give support leaders one place where agents can prepare response drafts from team-approved policies, knowledge, and context, organize case work, and hand off anything that needs a person without losing what has already been done.',
  downloadCta: 'Give Customers a Clearer Path',
  featuresTitle: 'The AI Workspace for Customer Service Teams',
  features: [
    {
      label: 'Consistent drafts',
      title: 'Prepare Consistent Response Drafts',
      description:
        'Use the policies and knowledge your team approves to prepare response drafts, suggest next steps, and collect the details a person needs to move the case forward.',
    },
    {
      label: 'Customer context',
      title: 'Keep Customer Context With the Work',
      description:
        'Bring the current question and the source material your team provides into the same task, so the next person can pick it up without asking the customer to start over.',
    },
    {
      label: 'Review workflows',
      title: 'Review Repeatable Workflows',
      description:
        'Use repeatable workflows to gather details, prepare updates, and move approved work forward. Set review points wherever a support lead wants them.',
    },
  ],
  faqs: [
    {
      question: 'Who is Unstoppable AI for?',
      answer:
        'It is for customer support and customer experience leaders and their teams, including Heads and VPs of Support, support managers, support operations leaders, and frontline agents.',
    },
    {
      question: 'What can customer service teams use Unstoppable for?',
      answer:
        'This multi-agent workspace supports case preparation, knowledge-backed response drafting, shared support workflows, review, and handoffs that preserve context.',
    },
    {
      question: 'How does the team stay in control?',
      answer:
        'Review is built into the workflow. Your team decides which tasks agents prepare, where review is required, and when a person takes over.',
    },
    {
      question: 'Can the team use its own policies and knowledge?',
      answer:
        'Yes. Save the workflow your team trusts, then share the support guidance, sources, and review steps with the people working the case.',
    },
  ],
  visualLabel: 'workspace / customer-case',
  tone: 'work',
  longformStory: {
    introCta: signUpIntro(
      'The problem',
      'Support Teams Lose Track of Context',
      'The answer may be in a policy document, a past conversation, a product update, or the memory of the person who handled the last case. Keep policies, help content, product context, and customer history together so customers do not have to repeat themselves.',
    ),
    detailsEyebrow: 'How it works',
    detailsTitle: 'Turn Questions Into Resolution Paths',
    details: [
      {
        eyebrow: 'Shared knowledge',
        title: 'Give Your Agents the Right Context',
        paragraphs: [
          'Add the knowledge, policies, product guidance, and customer information your team wants the agent to use. This is the foundation every response works from.',
          'Unstoppable can prepare a response draft, suggest the next step, or gather the details your team needs to resolve the issue.',
        ],
        visual: {
          variant: 'connections',
          title: 'Support case context',
          status: 'Approved sources connected',
          items: [
            { label: 'Policies', meta: 'Team-approved guidance' },
            { label: 'Knowledge', meta: 'Help and product content' },
            { label: 'Customer', meta: 'Current case background' },
          ],
        },
      },
      {
        eyebrow: 'Human handoff',
        title: 'Hand Off What Needs a Person',
        paragraphs: [
          'When an issue needs a person, hand off the task so the work already done carries forward instead of starting over.',
          'Review the questions that recur, refine the guidance, and update the shared process as the support team learns what customers need.',
        ],
        visual: {
          variant: 'approvals',
          title: 'Case resolution path',
          status: 'Context preserved through handoff',
          items: [
            { label: 'Gather case context', meta: 'Complete' },
            { label: 'Prepare response draft', meta: 'Complete' },
            { label: 'Human review', meta: 'Waiting' },
            { label: 'Improve the workflow', meta: 'Waiting' },
          ],
        },
      },
      {
        eyebrow: 'Shared support process',
        title: 'Keep Your Best Support Process in Reach of the Whole Team',
        paragraphs: [
          'Save the workflow that works, then share the policies, source material, and review steps with the people who handle the customer. Each person starts from the same support standard.',
          'One person can prepare the case and another can pick it up with the background already in place instead of starting over.',
        ],
        visual: {
          variant: 'library',
          title: 'Support workflow library',
          status: 'Shared with the team',
          items: [
            { label: 'Case preparation', meta: 'Shared workflow' },
            { label: 'Response review', meta: 'Shared workflow' },
            { label: 'Escalation handoff', meta: 'Shared workflow' },
          ],
        },
      },
      {
        eyebrow: 'Continuous improvement',
        title: 'Improve Your Support Process',
        paragraphs: [
          'As new issues surface, update the guidance and share the improved workflow. The next customer receives the benefit of what the team learned from the last one.',
        ],
        visual: {
          variant: 'history',
          title: 'Support process history',
          status: 'Latest guidance available',
          items: [
            { label: 'Recurring questions', meta: 'Reviewed by the team' },
            { label: 'Updated guidance', meta: 'Shared for the next case' },
          ],
        },
      },
    ],
    audiencesEyebrow: 'Use cases',
    audiencesTitle: 'Keep Customers Moving',
    audiences: [
      {
        title: 'Customer support leaders',
        description:
          'Turn policies and service standards into a workflow the whole team can use, with a clear view from question to resolution.',
      },
      {
        title: 'Customer experience leaders',
        description:
          'Keep source material close to the issue and give every handoff a clear owner and next step.',
      },
      {
        title: 'Support operations leaders',
        description:
          'Set review points for recurring work and keep source material and context with the case.',
      },
      {
        title: 'Frontline support teams',
        description:
          'Start each case with the relevant question, source material, customer background, and current next step.',
      },
    ],
    faqTitle: 'Frequently Asked Questions',
    finalCta: signUpFinal(
      'Bring the knowledge, policies, customer context, and team workflow behind every answer into one multi-agent workspace your support team can use together.',
    ),
  },
} satisfies ProductPageDefinition;

export const UNSTOPPABLE_TEAM_PRODUCT_PAGES = [
  agencyPage,
  developerPage,
  marketingPage,
  salesPage,
  customerSupportPage,
] as const satisfies readonly ProductPageDefinition[];
