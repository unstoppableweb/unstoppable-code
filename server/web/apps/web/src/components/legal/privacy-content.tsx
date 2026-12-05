import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX, ReactNode } from 'react';
import { LegalDocument } from '@/components/landing/legal-document';
import { LEGAL_ENTITY } from '@/lib/landing-copy';

/**
 * This Privacy Policy mirrors the structure and tone of the Unstoppable Domains
 * privacy materials, adapted for an AI-powered development environment. The
 * product is a developer tool: there is intentionally NOTHING here about
 * blockchain, web3, crypto, NFTs, wallets, or domains.
 */

/**
 * The policy is shared by every brand. A paragraph that names the product is a
 * function of the resolved brand's display name, never a literal product name.
 */
type LegalParagraph = string | ((brandDisplayName: string) => string);

interface LegalSection {
  heading: string;
  body: LegalParagraph[];
}

const EFFECTIVE_DATE = 'December 1, 2026';
const COOKIES_HEADING = '10. Cookies and Similar Technologies';

const SECTIONS: LegalSection[] = [
  {
    heading: '1. Scope',
    body: [
      `This Privacy Policy explains how ${LEGAL_ENTITY} ("Company," "we," "us," or "our") collects, uses, and shares information in connection with our applications, websites, command-line tools, hosted services, and agent cloud (collectively, the "Service").`,
      'By using the Service, you agree to the practices described in this Policy. If you do not agree, do not use the Service.',
    ],
  },
  {
    heading: '2. Information We Collect',
    body: [
      'Account information: the details you provide when you create an account, such as your name, email address, and authentication identifiers.',
      'Usage telemetry: information about how you interact with the Service, such as feature usage, session activity, token and spend metrics, performance data, and diagnostics. Depending on your activity-sharing settings, this telemetry may be synced to our agent cloud (see "Activity Sharing and Sync Controls" below). You can turn off usage analytics, session recordings, error reports, and the active use count in the desktop app’s settings, and crash reports and usage analytics in the mobile app’s settings. An organization can also turn off the desktop settings for its members while they work in that organization.',
      'Agent content: the content you create or process through the Service, including source code, agent transcripts, plans, and pipelines. This content may be transmitted to your configured AI providers to deliver the Service and, depending on your activity-sharing settings, synced to our agent cloud, with secrets removed and transcripts and plans encrypted as described below.',
      'Device and log data: technical information such as device type, operating system, application version, IP address, and log events generated when you use the Service.',
      'Usage counts: to understand how many people use the Service, we count requests the apps already make to our servers, such as update checks and installer downloads, using the IP addresses in our server logs. We also count download clicks, first launches of the mobile app, and new desktop installs as daily totals by platform. We report only totals, which do not identify you, based on our legitimate interest in knowing how many people use the Service.',
    ],
  },
  {
    heading: '3. Activity Sharing and Sync Controls',
    body: [
      'Activity sharing syncs your agent activity — including transcripts, plans, and usage details — to our agent cloud so you can revisit and search past runs, continue work across machines, and share runs with your team.',
      'You choose what is shared for each type of activity from the following visibility levels: "Off" (nothing is uploaded and the activity stays on your device), "Just me" (uploaded but visible only to you), and "Organization" (uploaded and visible to members of your organization).',
      'Before any activity leaves your device, secrets such as API keys are removed, and uploaded transcripts and plans are encrypted in transit and at rest.',
      'Every activity type starts at "Off" on every plan. Unless an organization administrator requires a minimum (see below), nothing leaves your device until you choose "Just me" or "Organization" for that activity type. You can change these settings at any time in the Service.',
      'Organization administrators may set a required minimum visibility for members they manage, which can override an individual member’s choice for the affected activity types.',
    ],
  },
  {
    heading: '4. How We Use Information',
    body: [
      'We use information to provide, operate, maintain, secure, and improve the Service; to authenticate users and prevent abuse; to provide support; to surface usage and cost reporting; and to communicate with you about the Service.',
      'We may use aggregated or de-identified information, which does not identify you, for analytics and to improve the Service.',
    ],
  },
  {
    heading: '5. AI Providers and Third-Party Processing',
    body: [
      'The Service orchestrates AI models offered by third-party providers. When you run an agent, the relevant content is transmitted to the provider you have configured so it can generate a response. That provider’s handling of your content is governed by its own privacy policy and terms.',
      'We use service providers to host infrastructure, process payments, and support operations. These providers may process information on our behalf and are bound by obligations consistent with this Policy.',
    ],
  },
  {
    heading: '6. Sharing and Disclosure',
    body: [
      'We do not sell your personal information. We share information only as described in this Policy: according to your activity-sharing settings, with AI providers you configure, with service providers acting on our behalf, to comply with law or legal process, to protect the rights and safety of the Company and others, and in connection with a merger, acquisition, or sale of assets.',
    ],
  },
  {
    heading: '7. Data Retention',
    body: [
      'We retain information for as long as needed to provide the Service and for legitimate business or legal purposes. Certain artifacts, such as agent observability and transcript data, have configurable retention controls so you can limit how long they are kept.',
      'When information is no longer needed, we delete or de-identify it, subject to any legal retention obligations.',
    ],
  },
  {
    heading: '8. Security',
    body: [
      'We use technical and organizational measures designed to protect information against unauthorized access, loss, or misuse. No method of transmission or storage is completely secure, and we cannot guarantee absolute security.',
      (brandDisplayName) =>
        `${brandDisplayName} may request access to sensitive data (such as Google Calendar) solely to perform actions you explicitly request. Sensitive data is encrypted in transit and at rest, access is limited to the systems and personnel required to deliver the requested feature, data is not used to train AI models, is not sold or shared with third parties for advertising, and is retained only as long as needed to fulfill your request or as you configure in your account settings. You may revoke access at any time via your Google Account permissions.`,
    ],
  },
  {
    heading: '9. Your Rights',
    body: [
      'Depending on your location, you may have rights to access, export, correct, or delete your personal information, and to object to or restrict certain processing. You can exercise many of these directly in the Service or by contacting us.',
      'We will respond to verified requests as required by applicable law. We will not discriminate against you for exercising your rights.',
    ],
  },
  {
    heading: '10. Cookies and Similar Technologies',
    body: [
      'Our web surface uses cookies and similar technologies to keep you signed in, remember preferences, and understand usage. You can control cookies through your browser settings, though some features may not function properly without them.',
    ],
  },
  {
    heading: '11. International Transfers',
    body: [
      'We may process and store information in countries other than the one in which you reside. Where required, we use appropriate safeguards for cross-border transfers of personal information.',
    ],
  },
  {
    heading: '12. Children',
    body: [
      'The Service is not directed to children under 18, and we do not knowingly collect personal information from children. If you believe a child has provided us personal information, contact us so we can take appropriate action.',
    ],
  },
  {
    heading: '13. Changes to This Policy',
    body: [
      'We may update this Policy from time to time. When we make material changes, we will update the effective date above and, where appropriate, provide additional notice. Your continued use of the Service after changes take effect constitutes acceptance of the revised Policy.',
    ],
  },
];

/**
 * The closing Contact section, named by the brand's `web.privacyEmail`
 * (CAN-7958). A brand without one omits the section; it is the last one, so
 * no other heading's number shifts.
 */
function contactSection(contactEmail: string): LegalSection {
  return {
    heading: '14. Contact',
    body: [
      `If you have questions about this Policy or our privacy practices, contact us at ${contactEmail}.`,
    ],
  };
}

/**
 * Readable Privacy Policy body. Rendered inside the legal page layout (shared
 * header/footer). Token-styled typography via plain Tailwind, since the repo
 * has no typography plugin.
 */
export function PrivacyContent({
  brandDisplayName,
  contactEmail,
  cookiesAction,
  layout = 'plain',
}: {
  /** The resolved brand's `displayName`, used wherever the policy names the product. */
  brandDisplayName: string;
  /** The resolved brand's `web.privacyEmail`; null omits the Contact section. */
  contactEmail: string | null;
  cookiesAction?: ReactNode;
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
        intro={`This Policy describes how ${LEGAL_ENTITY} handles information in connection with the Service.`}
        sections={sections.map(({ heading, body }) => ({
          heading,
          paragraphs: body.map((paragraph) =>
            typeof paragraph === 'function'
              ? paragraph(brandDisplayName)
              : paragraph,
          ),
          after: heading === COOKIES_HEADING ? cookiesAction : undefined,
        }))}
        title="Privacy Policy"
      />
    );
  }
  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-16 sm:px-6 lg:px-8">
      <Stack gap="section">
        <Stack gap="item">
          <h1 className="text-3xl font-semibold text-balance sm:text-4xl">
            Privacy Policy
          </h1>
          <p className="text-s fg-secondary">
            Effective date: {EFFECTIVE_DATE}
          </p>
        </Stack>
        <p className="text-m text-pretty fg-secondary">
          This Policy describes how {LEGAL_ENTITY} handles information in
          connection with the Service.
        </p>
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
                  {typeof paragraph === 'function'
                    ? paragraph(brandDisplayName)
                    : paragraph}
                </p>
              ))}
              {heading === COOKIES_HEADING ? cookiesAction : null}
            </div>
          </Stack>
        ))}
      </div>
    </article>
  );
}
