import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import { LegalDocument } from '@/components/landing/legal-document';
import { LEGAL_ENTITY } from '@/lib/landing-copy';

/**
 * This Terms of Service mirrors the structure and tone of the Unstoppable
 * Domains terms, adapted for an AI-powered development environment. The product
 * is a developer tool: there is intentionally NOTHING here about blockchain,
 * web3, crypto, NFTs, wallets, or domains.
 */

interface LegalSection {
  heading: string;
  body: string[];
}

const EFFECTIVE_DATE = 'October 6, 2026';

/** The entity's name ends in "Inc.", which closes the sentence too. */
const INTRO = `Please read these Terms carefully. They govern your use of the Service provided by ${LEGAL_ENTITY}${LEGAL_ENTITY.endsWith('.') ? '' : '.'}`;

const SECTIONS: LegalSection[] = [
  {
    heading: '1. Agreement to Terms',
    body: [
      `These Terms of Service ("Terms") form a binding agreement between you and ${LEGAL_ENTITY} ("Company," "we," "us," or "our") governing your access to and use of our applications, websites, command-line tools, hosted services, and agent cloud (collectively, the "Service"). By accessing or using the Service, you agree to be bound by these Terms.`,
      'If you do not agree to these Terms, do not access or use the Service. If you use the Service on behalf of an organization, you represent that you have authority to bind that organization to these Terms.',
    ],
  },
  {
    heading: '2. Eligibility and Accounts',
    body: [
      'You must be at least 18 years old, or the age of majority in your jurisdiction, to use the Service. You are responsible for the accuracy of the information you provide and for maintaining the confidentiality of your account credentials.',
      'You are responsible for all activity that occurs under your account. Notify us promptly of any unauthorized use of your account or any other breach of security.',
    ],
  },
  {
    heading: '3. The Service',
    body: [
      'The Service provides an environment for orchestrating AI coding agents across a desktop application, a web surface, a command-line interface, and an optional agent cloud. It lets you create isolated workspaces, run agents and pipelines, review plans, and track usage.',
      'We may add, modify, or remove features at any time. We may also impose limits on certain features or restrict access to parts of the Service without notice or liability.',
    ],
  },
  {
    heading: '4. Acceptable Use and Prohibited Activities',
    body: [
      'You agree to use the Service only for lawful purposes and in compliance with these Terms. You will not use the Service to violate any law, infringe the rights of others, or transmit malicious code.',
      'You will not attempt to gain unauthorized access to the Service or its related systems, interfere with or disrupt the integrity or performance of the Service, reverse engineer any part of the Service except as permitted by law, or use the Service to build a competing product.',
      'You are solely responsible for the code your agents generate and execute and for ensuring you have the rights to operate on any repositories or data you connect to the Service.',
    ],
  },
  {
    heading: '5. Your Content and License Grant',
    body: [
      'You retain all rights to the content you provide to or generate through the Service, including source code, agent transcripts, plans, and pipelines ("Your Content"). We do not claim ownership of Your Content.',
      'You grant us a limited, non-exclusive, worldwide, royalty-free license to host, store, process, transmit, and display Your Content solely as necessary to operate, maintain, and improve the Service and to provide it to you. This license ends when Your Content is deleted, except where retention is required by law or these Terms.',
    ],
  },
  {
    heading: '6. AI Agents and Third-Party Providers',
    body: [
      'The Service orchestrates AI models offered by third-party providers. You connect your own provider accounts or subscriptions, and your use of those models is governed by the applicable provider’s terms and policies in addition to these Terms.',
      'We do not control and are not responsible for the output of third-party models. AI output may be inaccurate, incomplete, or unsuitable for your purpose. You are responsible for reviewing and verifying any output before relying on it.',
    ],
  },
  {
    heading: '7. Fees and Subscriptions',
    body: [
      'Some features of the Service require a paid subscription. Fees, billing cycles, and plan details are described at the point of purchase. Unless otherwise stated, fees are non-refundable and exclusive of taxes.',
      'Certain features are available only with an active subscription. If your subscription lapses, those subscription-gated features may no longer be available.',
      'We may change subscription pricing on a prospective basis. We will provide notice of material price changes, and continued use after a price change takes effect constitutes acceptance of the new pricing.',
    ],
  },
  {
    heading: '8. Intellectual Property',
    body: [
      'The Service, including its software, design, and trademarks, is owned by the Company and its licensors and is protected by intellectual property laws. Except for the rights expressly granted to you in these Terms, we reserve all rights in and to the Service.',
    ],
  },
  {
    heading: '9. Privacy',
    body: [
      'Our collection and use of information in connection with the Service is described in our Privacy Policy, which is incorporated into these Terms by reference. By using the Service, you consent to the practices described in the Privacy Policy.',
    ],
  },
  {
    heading: '10. Disclaimers',
    body: [
      'THE SERVICE IS PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, WHETHER EXPRESS, IMPLIED, OR STATUTORY, INCLUDING IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, AND NON-INFRINGEMENT. WE DO NOT WARRANT THAT THE SERVICE WILL BE UNINTERRUPTED, SECURE, OR ERROR-FREE.',
    ],
  },
  {
    heading: '11. Limitation of Liability',
    body: [
      'TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE COMPANY WILL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR ANY LOSS OF PROFITS, DATA, OR GOODWILL, ARISING OUT OF OR RELATED TO YOUR USE OF THE SERVICE.',
      'OUR TOTAL LIABILITY FOR ALL CLAIMS RELATING TO THE SERVICE WILL NOT EXCEED THE GREATER OF THE AMOUNTS YOU PAID US FOR THE SERVICE IN THE TWELVE MONTHS BEFORE THE CLAIM OR ONE HUNDRED U.S. DOLLARS.',
    ],
  },
  {
    heading: '12. Indemnification',
    body: [
      'You agree to indemnify and hold harmless the Company and its officers, directors, employees, and agents from any claims, damages, liabilities, and expenses arising out of your use of the Service, Your Content, or your violation of these Terms or applicable law.',
    ],
  },
  {
    heading: '13. Term and Termination',
    body: [
      'These Terms remain in effect while you use the Service. You may stop using the Service at any time. We may suspend or terminate your access at any time if you violate these Terms or if we discontinue the Service.',
      'Upon termination, your right to use the Service ceases. Provisions that by their nature should survive termination will survive, including ownership, disclaimers, limitations of liability, and dispute resolution.',
    ],
  },
  {
    heading: '14. Governing Law',
    body: [
      'These Terms are governed by the laws of the State of Delaware, without regard to its conflict-of-laws principles, except to the extent preempted by federal law.',
    ],
  },
  {
    heading: '15. Dispute Resolution and Arbitration',
    body: [
      'Before initiating any formal proceeding, you agree to first contact us and attempt to resolve the dispute informally for a period of at least sixty (60) days.',
      'If the dispute is not resolved informally, you and the Company agree to resolve any dispute arising out of or relating to these Terms or the Service through binding arbitration administered by the American Arbitration Association (AAA) under its rules then in effect, rather than in court, except that either party may bring an individual claim in small-claims court.',
      'YOU AND THE COMPANY AGREE THAT DISPUTES WILL BE RESOLVED ONLY ON AN INDIVIDUAL BASIS AND NOT AS A PLAINTIFF OR CLASS MEMBER IN ANY CLASS, COLLECTIVE, OR REPRESENTATIVE PROCEEDING. THE ARBITRATOR MAY NOT CONSOLIDATE MORE THAN ONE PERSON’S CLAIMS.',
    ],
  },
  {
    heading: '16. Modifications to These Terms',
    body: [
      'We may update these Terms from time to time. When we make material changes, we will update the effective date above and, where appropriate, provide additional notice. Your continued use of the Service after changes take effect constitutes acceptance of the revised Terms.',
    ],
  },
];

/**
 * The closing Contact section, named by the brand's `web.legalEmail`
 * (CAN-7958). A brand without one omits the section; it is the last one, so
 * no other heading's number shifts.
 */
function contactSection(contactEmail: string): LegalSection {
  return {
    heading: '17. Contact',
    body: [
      `If you have questions about these Terms, contact us at ${contactEmail}.`,
    ],
  };
}

/**
 * Readable Terms of Service body. Rendered inside the legal page layout
 * (shared header/footer). Token-styled typography via plain Tailwind, since the
 * repo has no typography plugin.
 */
export function TermsContent({
  contactEmail,
  layout = 'plain',
}: {
  /** The resolved brand's `web.legalEmail`; null omits the Contact section. */
  contactEmail: string | null;
  /** `landing` is the redesigned marketing page (see `LegalDocument`). */
  layout?: 'plain' | 'landing';
}): JSX.Element {
  const sections =
    contactEmail === null
      ? SECTIONS
      : [...SECTIONS, contactSection(contactEmail)];
  if (layout === 'landing') {
    return (
      <LegalDocument
        effectiveDate={EFFECTIVE_DATE}
        intro={INTRO}
        sections={sections.map(({ heading, body }) => ({
          heading,
          paragraphs: body,
        }))}
        title="Terms of Service"
      />
    );
  }
  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-16 sm:px-6 lg:px-8">
      <Stack gap="section">
        <Stack gap="item">
          <h1 className="text-3xl font-semibold text-balance sm:text-4xl">
            Terms of Service
          </h1>
          <p className="text-s fg-secondary">
            Effective date: {EFFECTIVE_DATE}
          </p>
        </Stack>
        <p className="text-m text-pretty fg-secondary">{INTRO}</p>
      </Stack>
      <div className="flex flex-col gap-8">
        {sections.map(({ heading, body }) => (
          <Stack as="section" gap="item" key={heading}>
            <h2 className="text-lg font-semibold text-pretty fg-primary">
              {heading}
            </h2>
            <div className="flex flex-col gap-3">
              {body.map((paragraph, index) => (
                <p
                  key={index}
                  className="text-s leading-relaxed text-pretty fg-secondary"
                >
                  {paragraph}
                </p>
              ))}
            </div>
          </Stack>
        ))}
      </div>
    </article>
  );
}
