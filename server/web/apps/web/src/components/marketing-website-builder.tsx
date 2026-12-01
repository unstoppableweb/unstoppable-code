'use client';

import { ControlButton } from '@canopy/ui-shared/components';

import { useEffect, useRef, useState, type JSX } from 'react';
import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Store,
  Tag,
  FileText,
  UserRound,
  Image as ImageIcon,
  Link2,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { useMarketingDestinations } from './marketing-destinations';
import { CyclingComposerPlaceholder } from './marketing-cycling-placeholder';
import styles from './unstoppable-code-landing.module.css';

const SITE_BUILDER_MAX_PROMPT_LENGTH = 2_000;
const SITE_BUILDER_CURSOR_PATH =
  'M5.9772 2.76754C3.98919 2.08778 2.08777 3.98917 2.76754 5.97719L7.68519 20.3592C8.43653 22.5565 11.5045 22.663 12.4064 20.523L14.7382 14.9899C14.786 14.8764 14.8764 14.786 14.9899 14.7382L20.523 12.4064C22.663 11.5045 22.5565 8.43653 20.3592 7.68519L5.9772 2.76754Z';

const SITE_BUILDER_PLACEHOLDERS = [
  'Build a SaaS landing page',
  'Build a photographer portfolio site',
  'Create a blog about sustainable living',
  'Build a handmade-crafts marketplace',
  'Create a hackathon event page',
  'Build a simple company homepage',
] as const;

type WebsiteBuilderExample = {
  title: string;
  description: string;
  prompt: string;
  Icon: LucideIcon;
};

const WEBSITE_BUILDER_EXAMPLES: readonly WebsiteBuilderExample[] = [
  {
    title: 'Storefront site',
    description: 'Showcase and sell your domains.',
    prompt:
      'Create a seller storefront website to showcase my domain portfolio for sale.',
    Icon: Store,
  },
  {
    title: 'For-sale lander',
    description: 'One domain, a pitch, and an offer form.',
    prompt:
      "Create a for-sale landing page for my domain. Include a prominent hero featuring the domain name, a clear 'Make an offer' call-to-action, a value proposition section highlighting the domain's strengths, trust signals for secure escrow and transfer, a comparable sales section, and an offer form capturing name, email, and bid amount. Make it clean and conversion-focused.",
    Icon: Tag,
  },
  {
    title: 'Personal blog',
    description: 'Posts, categories, and an about page.',
    prompt:
      'Create a personal blog website with a hero banner and short bio, a list of recent posts with cover images and summaries, individual post pages with readable typography and share buttons, categories or tags for filtering, an about page, a contact form, and social links in the footer. Support light and dark modes.',
    Icon: FileText,
  },
  {
    title: 'Digital resume',
    description: 'Timeline, skills, and a PDF download.',
    prompt:
      'Create a digital resume site with a professional hero featuring my name, title, and headshot, a summary/bio section, a work experience timeline with role descriptions and key achievements, a skills grid grouped by category, a projects showcase with links, education history, and a contact section. Include a downloadable PDF button and make it ATS-friendly.',
    Icon: UserRound,
  },
  {
    title: 'Art portfolio',
    description: 'A gallery with details and inquiries.',
    prompt:
      'Design an art portfolio site with a full-bleed hero image, a masonry or grid gallery of artworks with lightbox previews, individual artwork pages with details like medium, dimensions, year, and backstory, an artist statement/about page, a CV section with exhibitions and press, and a contact form for inquiries and commissions.',
    Icon: ImageIcon,
  },
  {
    title: 'Link-in-bio page',
    description: 'A tappable link stack for your bio.',
    prompt:
      'Build a link-in-bio page with my profile photo, display name, short bio, a vertical stack of tappable link buttons to my social profiles and external sites, a customizable color theme, mobile-first responsive layout, and an optional verified badge. Keep markup clean so link clicks are easy to track.',
    Icon: Link2,
  },
  {
    title: 'Photographer site',
    description: 'A minimalist photo portfolio.',
    prompt:
      'Build a minimalist portfolio site for a wedding photographer with a large hero image and a grid gallery',
    Icon: Sparkles,
  },
  {
    title: 'SaaS landing page',
    description: 'Pricing, logos, and a demo video.',
    prompt:
      'Create a landing page for a SaaS product with pricing tiers, customer logos, and a product demo video',
    Icon: Sparkles,
  },
  {
    title: 'Sustainable blog',
    description: 'A warm blog with a newsletter.',
    prompt:
      'Make a personal blog about sustainable living with a warm, earthy palette and a newsletter signup',
    Icon: Sparkles,
  },
  {
    title: 'Craft marketplace',
    description: 'Collections, sellers, and search.',
    prompt:
      'A marketplace homepage for handmade crafts with featured collections, seller spotlights, and a search bar',
    Icon: Sparkles,
  },
] as const;

export function WebsiteBuilderSection(): JSX.Element {
  const { chatUrl } = useMarketingDestinations();
  const [prompt, setPrompt] = useState('');
  const [exampleRailEdges, setExampleRailEdges] = useState({
    canScrollLeft: false,
    canScrollRight: true,
  });
  const exampleRailRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const trimmedPrompt = prompt.trim();

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 48), 144);
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = textarea.scrollHeight > 144 ? 'auto' : 'hidden';
  }, [prompt]);

  const updateExampleRailEdges = (): void => {
    const rail = exampleRailRef.current;
    if (!rail) return;
    setExampleRailEdges({
      canScrollLeft: rail.scrollLeft > 1,
      canScrollRight: rail.scrollWidth - rail.clientWidth - rail.scrollLeft > 1,
    });
  };

  useEffect(() => {
    updateExampleRailEdges();
    window.addEventListener('resize', updateExampleRailEdges);
    return () => window.removeEventListener('resize', updateExampleRailEdges);
  }, []);

  const scrollExamples = (direction: -1 | 1): void => {
    const rail = exampleRailRef.current;
    if (!rail) return;
    rail.scrollBy({
      behavior: 'smooth',
      left: rail.clientWidth * 0.75 * direction,
    });
  };

  const fillExample = (nextPrompt: string): void => {
    textareaRef.current?.focus();
    setPrompt(nextPrompt.slice(0, SITE_BUILDER_MAX_PROMPT_LENGTH));
    window.setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }, 0);
  };

  return (
    <section className={styles.websiteBuilderShowcase}>
      <h2>
        <span aria-hidden>
          <svg fill="currentColor" viewBox="0 0 24 24">
            <path d={SITE_BUILDER_CURSOR_PATH} />
          </svg>
        </span>{' '}
        Website builder
      </h2>
      <div className={styles.websiteBuilderSection}>
        <h3>Build the website your business needs</h3>
        <p>
          Describe your business and get a full website with layout, copy, and
          images that feel right. Bring website creation into the same workspace
          you use for research, content, and planning.
        </p>
        <form
          action={chatUrl ?? undefined}
          className={styles.websiteBuilderComposer}
          method="get"
          onSubmit={(event) => {
            if (!trimmedPrompt || chatUrl === null) event.preventDefault();
          }}
        >
          <input name="prompt" type="hidden" value={trimmedPrompt} />
          <input name="autosubmit" type="hidden" value="1" />
          <input name="agent" type="hidden" value="aiSiteBuilder" />
          <div className={styles.workPrompt}>
            <div className={styles.websiteBuilderInputShell}>
              <textarea
                aria-label="Describe the website you want to build"
                maxLength={SITE_BUILDER_MAX_PROMPT_LENGTH}
                onChange={(event) =>
                  setPrompt(
                    event.currentTarget.value.slice(
                      0,
                      SITE_BUILDER_MAX_PROMPT_LENGTH,
                    ),
                  )
                }
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    if (trimmedPrompt)
                      event.currentTarget.form?.requestSubmit();
                  }
                }}
                placeholder={SITE_BUILDER_PLACEHOLDERS[0]}
                ref={textareaRef}
                rows={2}
                value={prompt}
              />
              {!prompt && (
                <CyclingComposerPlaceholder
                  placeholders={SITE_BUILDER_PLACEHOLDERS}
                  testId="website-builder-placeholder-current"
                />
              )}
            </div>
            <ControlButton
              presentation="marketing-site-build"
              aria-label="Build a website"
              disabled={!trimmedPrompt}
              type="submit"
            >
              <ArrowUp aria-hidden size={20} strokeWidth={2} />
            </ControlButton>
          </div>
          <div className={styles.websiteBuilderExamplesFrame}>
            {exampleRailEdges.canScrollLeft && (
              <ControlButton
                presentation="marketing-site-examples-previous"
                aria-label="Scroll website ideas left"
                onClick={() => scrollExamples(-1)}
                type="button"
              >
                <ChevronLeft aria-hidden size={20} strokeWidth={1.5} />
              </ControlButton>
            )}
            <div
              aria-label="Website ideas"
              className={styles.websiteBuilderExamples}
              onScroll={updateExampleRailEdges}
              ref={exampleRailRef}
            >
              {WEBSITE_BUILDER_EXAMPLES.map(
                ({ title, description, prompt: examplePrompt, Icon }) => (
                  <ControlButton
                    presentation="marketing-site-example"
                    key={title}
                    onClick={() => fillExample(examplePrompt)}
                    type="button"
                  >
                    <span className={styles.websiteBuilderExampleIcon}>
                      <Icon aria-hidden size={24} strokeWidth={1.8} />
                    </span>
                    <span className={styles.websiteBuilderExampleCopy}>
                      <strong>{title}</strong>
                      <small>{description}</small>
                    </span>
                  </ControlButton>
                ),
              )}
            </div>
            {exampleRailEdges.canScrollRight && (
              <ControlButton
                presentation="marketing-site-examples-next"
                aria-label="Scroll website ideas right"
                onClick={() => scrollExamples(1)}
                type="button"
              >
                <ChevronRight aria-hidden size={20} strokeWidth={1.5} />
              </ControlButton>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}
