import { ListRowLinkFrame } from '@canopy/ui-shared/primitives/ListRow';
import { StatusIllustration } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import Link from 'next/link';
import { ArrowRight, Bot, UserCheck } from 'lucide-react';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';

/**
 * Admin overview: a card per Admin section. The admin layout owns the guard
 * and shared chrome; this page stays a simple, extensible index of the
 * sections that exist today without presenting unimplemented controls.
 * Pending accounts appears only under closed sign-up (CAN-8123).
 */
export default function AdminOverviewPage(): JSX.Element {
  const signUpClosed = isSignUpClosed();
  return (
    <section className="flex flex-col gap-4">
      <p className="text-s fg-secondary">
        Administrative tools for this deployment.
      </p>
      <ul className="flex flex-col gap-3">
        <li>
          <ListRowLinkFrame
            as={Link}
            layout="section-card"
            href="/admin/service-accounts"
            data-testid="admin-overview-service-accounts"
          >
            <div className="flex items-start gap-3">
              <StatusIllustration variant="section-heading" tone="accent">
                <Bot size={18} />
              </StatusIllustration>
              <span>
                <span className="block text-s font-semibold fg-primary">
                  Service accounts
                </span>
                <span className="pt-1 block max-w-md text-s fg-secondary">
                  API-only automation principals. Service accounts cannot sign
                  in; they authenticate exclusively with scoped API keys you
                  create and revoke here.
                </span>
              </span>
            </div>
            <span className="shrink-0 pt-1">
              <ArrowRight
                size={16}
                className="fg-secondary transition-transform group-hover:translate-x-0.5"
              />
            </span>
          </ListRowLinkFrame>
        </li>
        {signUpClosed && (
          <li>
            <ListRowLinkFrame
              as={Link}
              layout="section-card"
              href="/admin/pending-accounts"
              data-testid="admin-overview-pending-accounts"
            >
              <div className="flex items-start gap-3">
                <StatusIllustration variant="section-heading" tone="accent">
                  <UserCheck size={18} />
                </StatusIllustration>
                <span>
                  <span className="block text-s font-semibold fg-primary">
                    Pending accounts
                  </span>
                  <span className="pt-1 block max-w-md text-s fg-secondary">
                    Accounts waiting to be let in. Activate one to let that
                    person use this server without an invite.
                  </span>
                </span>
              </div>
              <span className="shrink-0 pt-1">
                <ArrowRight
                  size={16}
                  className="fg-secondary transition-transform group-hover:translate-x-0.5"
                />
              </span>
            </ListRowLinkFrame>
          </li>
        )}
      </ul>
    </section>
  );
}
