import type { ProductPageDefinition } from './unstoppable-product-pages';

/** Shared by the homepage introduction and the privacy product hero copy. */
export const PRIVACY_HEADLINE = 'Private by default';
export const PRIVACY_SUBTITLE =
  "We don't collect your code or conversations by default, and we don't sell your personal information. Activity sharing is optional and off by default.";

export const UNSTOPPABLE_PRIVACY_PAGE: ProductPageDefinition = {
  slug: 'privacy',
  eyebrow: 'Privacy',
  seoTitle: 'Private by default',
  seoDescription: PRIVACY_SUBTITLE,
  title: PRIVACY_HEADLINE,
  subtitle: PRIVACY_SUBTITLE,
  downloadCta: 'Build your code factory with privacy included.',
  visualLabel: 'Sensitive content protected by default',
  featuresTitle: 'Your sensitive content stays private',
  features: [
    {
      title: 'No default collection of your content',
      description:
        'Your code and conversations stay out of activity sync by default. We don’t sell your personal information.',
    },
    {
      title: 'Activity sharing is your choice',
      description:
        'Opt into chat history, summaries, and work stats separately in Settings → Privacy. Choose who can see each type of activity, subject to the policy for organization-owned work.',
    },
    {
      title: 'Privacy is included on every plan',
      description:
        'New activity-sharing settings start Off, including on Free. You do not need a paid subscription to turn sharing off, and changing plans does not rewrite your saved choices.',
    },
  ],
  faqs: [
    {
      question: 'Is privacy included on the Free plan?',
      answer:
        'Yes. New activity-sharing settings start Off on every plan, including Free, and turning sharing off does not require a paid subscription.',
    },
    {
      question: 'Does private by default mean nothing leaves my computer?',
      answer:
        'No. Code and conversations stay out of activity sync by default, but AI requests still go to the model provider you select, connected plugins access the accounts you authorize, and hosted web tasks run in the cloud.',
    },
    {
      question: 'Can I turn off usage analytics and error reports?',
      answer:
        'Yes. In the desktop app, Settings → Privacy → Usage data has a switch for usage analytics, session recordings, error reports, the active use count, personalized feature rollouts, and the skill safety check. The mobile app has Crash reports and Usage analytics switches under Settings → App. An organization can turn these off for its members in the desktop app while they work in that organization.',
    },
    {
      question: 'Can my organization require activity sharing?',
      answer:
        'Yes. An organization can require sharing for work it owns. Those rules apply to that organization’s work; joining an organization does not send all your Personal activity to it or to every organization you belong to.',
    },
    {
      question: 'What happens to my existing sharing settings?',
      answer:
        'Your saved choices are preserved. If you enabled sharing before, it stays enabled until you change it in Settings → Privacy. The Off default applies to new or unset settings in current desktop versions.',
    },
    {
      question: 'Can I enable sharing when I need a connected feature?',
      answer:
        'Yes. Features that need synced activity can offer an opt-in explaining what data they need and who can see it. You can review and change your choices in Settings → Privacy, subject to the policy for organization-owned work.',
    },
  ],
};
