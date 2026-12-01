import type { ProductPageDefinition } from './unstoppable-product-pages';
import { HOME_HERO_SUBTITLE } from '@/lib/landing-copy';

/** Focused acquisition pages; the shared template supplies the homepage story. */
export const UNSTOPPABLE_CODING_PRODUCT_PAGES: readonly ProductPageDefinition[] =
  [
    {
      slug: 'code-factory',
      eyebrow: 'Code factory',
      seoTitle: 'Build your code factory with the agent IDE',
      seoDescription:
        'Connect your agents and tools, then turn planning, implementation, tests, and review into repeatable workflows. You decide what ships.',
      title: 'Build your code factory with the agent IDE',
      bodyVariant: 'homepage',
      subtitle:
        'Connect your agents and tools, then automate your entire development lifecycle. Build custom workflows for triage, testing, and review, and trigger them with schedules or hooks.',
      downloadCta:
        'Turn your next ticket into a repeatable development workflow.',
      featuresTitle: 'Put your agents to work on useful outcomes',
      features: [],
      faqs: [],
      visualLabel: 'code factory / reviewed outcomes',
      tone: 'code',
    },
    {
      slug: 'ai-coding-setup',
      eyebrow: 'Guided AI coding setup',
      seoTitle: 'Stay on the frontier with the agent IDE',
      seoDescription:
        'Work with an agent to set up project-specific skills, instructions, and workflows for planning, coding, and review with Claude, Codex, and Cursor.',
      title: 'Stay on the frontier with the agent IDE',
      subtitle: HOME_HERO_SUBTITLE,
      downloadCta: 'Build a coding setup around your next real task.',
      featuresTitle: 'Turn useful practices into your project’s setup',
      features: [
        {
          title: 'Define best practices for your repo',
          description:
            'Ask the agent to help create or revise project instructions and skills around your conventions, tools, and acceptance criteria. Review the changes before adopting them.',
        },
        {
          title: 'Make a working process repeatable',
          description:
            'Start with planning, implementation, tests, or review that works for your project. Have the agent help turn it into a skill or workflow you can inspect and refine.',
        },
      ],
      faqs: [
        {
          question: 'Will every new best practice be applied automatically?',
          answer:
            'No. The agent helps you evaluate and configure practices for your project. You choose which skills, instructions, models, and workflows to adopt.',
        },
        {
          question: 'Can I keep the agents and subscriptions I use now?',
          answer:
            'Yes. Bring supported subscriptions and keep your project context and tools together while choosing an agent for each task. Provider terms and usage limits still apply.',
        },
      ],
      visualLabel: 'setup / skills and workflows',
      tone: 'code',
    },
    {
      slug: 'agent-ide-vs-terminal',
      eyebrow: 'Agent IDE vs. terminal CLIs',
      seoTitle: 'Agents need more than CLIs. Give them an agent IDE.',
      seoDescription:
        'Stop juggling agent terminal windows. Keep Claude, Codex, and Cursor organized by task with Git tracking, an integrated browser, and chat with attachments.',
      title: 'Agents need more than CLIs. Give them an agent IDE.',
      subtitle: HOME_HERO_SUBTITLE,
      bodyVariant: 'tools-first',
      downloadCta: 'Give your next coding task a complete agent IDE.',
      featuresTitle: 'Keep the whole task together',
      features: [],
      faqs: [
        {
          question: 'Do I have to stop using terminal commands?',
          answer:
            "No. You don't have to give up the flexibility of the terminal in Unstoppable. Use integrated terminals for commands, development servers, and CLI tools while keeping the surrounding task organized in the IDE.",
        },
        {
          question: 'Can I keep my current coding agents?',
          answer:
            'Yes. Bring supported Claude, Codex, or Cursor subscriptions and choose the agent for each task. Provider terms and usage limits still apply.',
        },
      ],
      visualLabel: 'agent IDE / complete task context',
      tone: 'code',
    },
  ];
