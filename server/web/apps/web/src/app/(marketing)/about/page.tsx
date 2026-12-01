import { buildBrandMetadata } from '@/lib/metadata';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight, Check } from 'lucide-react';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import styles from './about.module.css';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildOrganizationJsonLd,
  buildWebPageJsonLd,
} from '@/lib/seo/structured-data';

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requireMarketingBrandForCurrentRequest();
  const productName = brand.web.title || brand.displayName;
  return buildBrandMetadata({
    brand,
    origin: new URL(siteCanonicalOrigin()),
    canonicalPath: '/about',
    absoluteTitle: true,
    title: `About ${productName}`,
    description:
      'We built an opinionated AI workspace for developers and knowledge workers so every team can put the best agents to work without chasing new best practices.',
  });
}

export default async function AboutPage(): Promise<JSX.Element> {
  const [brand, chrome] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
  ]);
  const productName = brand.web.title || brand.displayName;

  return (
    <UnstoppableMarketingShell
      autoActivateSignups={chrome.autoActivateSignups}
      pendingSession={chrome.pendingSession}
    >
      <RouteJsonLd
        entities={[
          buildWebPageJsonLd({
            canonicalPath: '/about',
            name: `About ${productName}`,
            type: 'AboutPage',
          }),
          buildOrganizationJsonLd(brand),
        ]}
      />
      <article className={styles.aboutPage}>
        <header className={styles.hero}>
          <p>Our mission</p>
          <h1>
            Bring the magic of getting things done with AI to <em>everyone.</em>
          </h1>
          <div className={styles.heroCopy}>
            <p>
              The biggest gains from AI should not be reserved for people who
              know which model, tool, prompt, or workflow changed this month. We
              are building one workspace where developers and knowledge workers
              can give work to AI and get real outcomes back.
            </p>
            <Link href="/download">
              Start with {productName}
              <ArrowRight aria-hidden size={18} />
            </Link>
          </div>
        </header>

        <section className={styles.origin}>
          <div>
            <p>Built for ourselves</p>
            <h2>We became an AI-native company before we built one.</h2>
          </div>
          <div className={styles.originStory}>
            <p>
              We first built these tools to change how our own company worked.
              Our teams needed a desktop agent IDE for serious development and a
              web app that could bring the same way of working to research,
              marketing, operations, and the rest of the business.
            </p>
            <p>
              Over a few months, our code output grew 6x. The result was bigger
              than an internal productivity project: it showed us what an
              AI-native company could become. We pivoted into AI to bring the
              products we depended on to market for everyone else.
            </p>
          </div>
          <div className={styles.metric}>
            <strong>6x</strong>
            <span>code output over a few months</span>
          </div>
        </section>

        <section className={styles.productVision}>
          <div className={styles.productVisionIntro}>
            <p>The product</p>
            <h2>One opinionated workspace for the whole team.</h2>
            <span>
              {productName} packages the practices that make agents useful,
              safe, and repeatable—then keeps those practices current for you.
            </span>
          </div>
          <div className={styles.productCards}>
            <article>
              <span>01</span>
              <h3>Desktop agent IDE</h3>
              <p>
                Developers can run the best coding agents in parallel with the
                repository, terminals, browser, worktrees, reviews, and context
                each task needs.
              </p>
            </article>
            <article>
              <span>02</span>
              <h3>Web app for knowledge work</h3>
              <p>
                Everyone else can delegate research, analysis, campaigns,
                documents, and operations through a familiar workspace connected
                to the tools the business already uses.
              </p>
            </article>
            <article>
              <span>03</span>
              <h3>Frontier practices, built in</h3>
              <p>
                Teams get shared standards for models, context, approvals,
                connectors, and repeatable workflows without reinventing best
                practices every few months.
              </p>
            </article>
          </div>
        </section>

        <section className={styles.future}>
          <div className={styles.futureStatement}>
            <p>Where work is going</p>
            <h2>In a few short years, most work will be done by AIs.</h2>
          </div>
          <div className={styles.futureCopy}>
            <p>
              People will still set direction, apply judgment, build
              relationships, and decide what matters. But the execution between
              an idea and an outcome will increasingly be carried by agents.
            </p>
            <p>
              That transition should feel like a superpower, not a permanent
              research project. An opinionated workspace gives every person and
              every team a durable way to stay at the frontier while the models
              underneath it keep changing.
            </p>
          </div>
        </section>

        <section className={styles.implementation}>
          <div>
            <p>AI at company scale</p>
            <h2>Radical modernization, delivered extremely cheaply.</h2>
            <span>
              Software alone is not transformation. We want to be the
              implementer that turns a company’s real processes into AI systems
              people can trust and use.
            </span>
          </div>
          <ul>
            <li>
              <Check aria-hidden size={18} />
              Find the work where agents create immediate leverage.
            </li>
            <li>
              <Check aria-hidden size={18} />
              Connect the tools, data, and context the work depends on.
            </li>
            <li>
              <Check aria-hidden size={18} />
              Turn the best process into reusable, governed workflows.
            </li>
            <li>
              <Check aria-hidden size={18} />
              Improve it once, then deploy the standard across the company.
            </li>
          </ul>
        </section>

        <section className={styles.finalCta}>
          <p>Everyone should be able to put AI to work.</p>
          <h2>
            Bring your next task. We will help make the new way of working real.
          </h2>
          <div>
            <Link href="/download">
              Download {productName}
              <ArrowRight aria-hidden size={18} />
            </Link>
            <Link href="/work">See how knowledge work changes</Link>
          </div>
        </section>
      </article>
    </UnstoppableMarketingShell>
  );
}
