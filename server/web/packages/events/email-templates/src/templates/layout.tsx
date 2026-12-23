import {
  Body,
  Button,
  Column,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Img,
  Preview,
  Row,
  Section,
  Text,
} from '@react-email/components';
import type { CSSProperties, JSX, ReactNode } from 'react';

/** Brand logo shown at the top of every email. */
export const LOGO_URL =
  'https://app.unstoppable.ai/brand/unstoppable-code/web-icon.png';

/** The Email Presentation Contract color palette. */
export const EMAIL_PALETTE = {
  canvas: '#F5F5F4',
  card: '#FBFAFA',
  primaryText: '#000000',
  secondaryText: '#555555',
  cta: '#2264FF',
  ctaText: '#FFFFFF',
  error: '#D80318',
  success: '#308600',
} as const;

/**
 * Progressive-enhancement stylesheet emitted in `<head>`.
 *
 * INVARIANT: this stays a fully static module constant. Nothing derived from
 * runtime data may reach it — not payload strings, not a card count, not a
 * formatted amount. Anything dynamic belongs in an inline style instead.
 *
 * That rule is about keeping a `<style>` context free of caller-controlled
 * input, not about any single character. React escapes `</style` in style
 * children on this render path, so a break-out is not reachable today; the
 * renderer's `not.toContain('<')` assertion is one narrow belt-and-braces
 * check against a future change of render path, and it deliberately does not
 * try to prove the broader static-constant rule (a numeric interpolation
 * contains no `<` and would pass it untouched).
 *
 * Every rule here is an improvement on a baseline that is already acceptable:
 * clients that strip `<style>` (notably the Gmail app signed in to a non-Gmail
 * account) keep the inline-styled 4-across rendering, which is the accepted
 * tradeoff. Classic Outlook ignores `@media` entirely and keeps its correct
 * table layout.
 *
 * The `50%` metric width is a fixed 2-up mobile grid, independent of the card
 * count: four cards give a 2x2, three render 2+1, and any other count wraps at
 * two per row. Deriving it from the count would require interpolation, which
 * the static-constant rule above forbids.
 */
export const EMAIL_RESPONSIVE_CSS = `
@media only screen and (max-width: 600px) {
  .cn-card { padding: 20px !important; }
  .cn-heading { font-size: 20px !important; line-height: 28px !important; }
  .cn-metrics { padding-bottom: 0 !important; }
  .cn-metrics-row,
  .cn-metrics-row > tbody,
  .cn-metrics-row > tbody > tr {
    display: block !important;
    width: 100% !important;
  }
  .cn-metric {
    box-sizing: border-box !important;
    display: inline-block !important;
    padding: 0 6px 12px !important;
    width: 50% !important;
  }
  .cn-cta {
    box-sizing: border-box !important;
    display: block !important;
    text-align: center !important;
    width: 100% !important;
  }
}
`;

/** A labeled detail line (amount, dates, receipt reference, ...). */
export interface DetailRow {
  label: string;
  value: string;
}

export interface MetricCard {
  label: string;
  value: string;
  trend: {
    direction: 'up' | 'down' | 'flat';
    label: string;
  } | null;
}

/** Heading accent: receipts read `success`, failures read `error`. */
export type EmailAccent = 'default' | 'success' | 'error';

export interface EmailLayoutProps {
  /** Inbox preheader / preview line. */
  preview: string;
  /** Per-recipient greeting substitution token (HTML or text variant). */
  greetingToken: string;
  /** Runtime-injected product name shown in the header. */
  brandDisplayName: string;
  /** Header logo URL; unset means {@link LOGO_URL}. */
  logoUrl?: string | undefined;
  /** Primary heading. */
  heading: string;
  /** Heading accent color. */
  accent?: EmailAccent;
  /** Body paragraphs, in order. */
  paragraphs: string[];
  /** Labeled detail rows (may be empty). */
  detailRows: DetailRow[];
  /** Optional digest headline cards rendered in the details slot. */
  metricCards?: MetricCard[];
  /** Call-to-action label. */
  ctaLabel?: string;
  /** Call-to-action href (the injected `EMAIL_PUBLIC_BASE_URL`). */
  ctaHref?: string;
  content?: ReactNode;
  /** Rendered after the call to action, before the footer rule. */
  afterCta?: ReactNode;
  footer?: ReactNode;
}

const bodyStyle: CSSProperties = {
  backgroundColor: EMAIL_PALETTE.canvas,
  margin: 0,
  padding: '24px 0',
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
};

const containerStyle: CSSProperties = {
  backgroundColor: EMAIL_PALETTE.card,
  border: '1px solid #ECECEA',
  borderRadius: '12px',
  margin: '0 auto',
  maxWidth: '600px',
  padding: '32px',
  width: '100%',
};

const brandStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '18px',
  fontWeight: 700,
  margin: '12px 0 0',
};

const greetingStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '16px',
  lineHeight: '24px',
  margin: '24px 0 0',
};

const headingStyle: CSSProperties = {
  fontSize: '24px',
  fontWeight: 700,
  lineHeight: '32px',
  margin: '8px 0 16px',
};

const paragraphStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '16px',
  lineHeight: '24px',
  margin: '0 0 16px',
};

const detailsStyle: CSSProperties = {
  borderTop: `1px solid #ECECEA`,
  borderBottom: `1px solid #ECECEA`,
  margin: '8px 0 24px',
  padding: '16px 0',
};

const detailRowStyle: CSSProperties = {
  fontSize: '14px',
  lineHeight: '22px',
  margin: '0 0 4px',
};

const detailLabelStyle: CSSProperties = {
  color: EMAIL_PALETTE.secondaryText,
};

const detailValueStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontWeight: 600,
};

const metricCardsStyle: CSSProperties = {
  borderTop: `1px solid #ECECEA`,
  borderBottom: `1px solid #ECECEA`,
  margin: '8px 0 24px',
  padding: '16px 0',
};

const metricCardStyle: CSSProperties = {
  padding: '0 6px',
  verticalAlign: 'top',
};

const metricLabelStyle: CSSProperties = {
  color: EMAIL_PALETTE.secondaryText,
  fontSize: '12px',
  lineHeight: '18px',
  margin: 0,
};

const metricValueStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '18px',
  fontWeight: 600,
  lineHeight: '24px',
  margin: '2px 0 0',
  overflowWrap: 'break-word',
};

const metricTrendStyle: CSSProperties = {
  fontSize: '12px',
  lineHeight: '18px',
  margin: '2px 0 0',
};

const ctaSectionStyle: CSSProperties = {
  margin: '0 0 24px',
};

const ctaButtonStyle: CSSProperties = {
  backgroundColor: EMAIL_PALETTE.cta,
  borderRadius: '8px',
  color: EMAIL_PALETTE.ctaText,
  display: 'inline-block',
  fontSize: '16px',
  fontWeight: 600,
  padding: '12px 24px',
  textDecoration: 'none',
};

const hrStyle: CSSProperties = {
  border: 'none',
  borderTop: '1px solid #ECECEA',
  margin: '0 0 16px',
};

const footerStyle: CSSProperties = {
  color: EMAIL_PALETTE.secondaryText,
  fontSize: '12px',
  lineHeight: '18px',
  margin: 0,
};

/**
 * Metric column width derived from the card count, so `MetricCard[]` stays a
 * general contract instead of assuming four. The `Math.floor(1000 / n) / 10`
 * form keeps `4 -> '25%'` byte-identical to the hardcoded value it replaces.
 *
 * Two limits on how general that is. Widths are floored to a tenth of a
 * percent, so counts that do not divide 1000 evenly leave a small remainder
 * (`3 -> '33.3%'` sums to 99.9%) that the table layout redistributes. And this
 * only generalizes the *desktop* row: `.cn-metric` in `EMAIL_RESPONSIVE_CSS`
 * is a fixed 2-up mobile grid regardless of count.
 *
 * `EmailLayout` derives the width once per render from `metricCards?.length ??
 * 0`, so the `count <= 0` guard is reachable — but its `'100%'` result is
 * never rendered, because the metric section is omitted entirely when there
 * are no cards. The guard keeps the function total for any caller rather than
 * returning `Infinity%`.
 */
function metricColumnWidth(count: number): string {
  if (count <= 0) return '100%';
  return `${Math.floor(1000 / count) / 10}%`;
}

function headingColor(accent: EmailAccent): string {
  switch (accent) {
    case 'error':
      return EMAIL_PALETTE.error;
    case 'success':
      return EMAIL_PALETTE.success;
    default:
      return EMAIL_PALETTE.primaryText;
  }
}

/**
 * The shared responsive 600px card.
 *
 * Styling contract: the inline styles are the correctness baseline that every
 * client gets, and the email must be acceptable with only those. The `<head>`
 * stylesheet (`EMAIL_RESPONSIVE_CSS`) is progressive enhancement only — every
 * rule in it must improve on an already-acceptable baseline. If a future rule
 * is load-bearing, meaning the email is *wrong* without it, it belongs inline
 * or the design is wrong.
 *
 * The greeting is emitted as the raw substitution token supplied by the
 * renderer — never an actual recipient name.
 */
export function EmailLayout({
  preview,
  greetingToken,
  brandDisplayName,
  logoUrl = LOGO_URL,
  heading,
  accent = 'default',
  paragraphs,
  detailRows,
  metricCards,
  ctaLabel,
  ctaHref,
  content,
  afterCta,
  footer,
}: EmailLayoutProps): JSX.Element {
  const metricColumnWidthValue = metricColumnWidth(metricCards?.length ?? 0);

  return (
    <Html lang="en">
      <Head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style type="text/css">{EMAIL_RESPONSIVE_CSS}</style>
      </Head>
      <Preview>{preview}</Preview>
      <Body style={bodyStyle}>
        <Container className="cn-card" style={containerStyle}>
          <Section>
            <Img src={logoUrl} width="40" height="40" alt={brandDisplayName} />
            <Text style={brandStyle}>{brandDisplayName}</Text>
          </Section>
          <Text style={greetingStyle}>{`Hi ${greetingToken},`}</Text>
          <Heading
            as="h1"
            className="cn-heading"
            style={{ ...headingStyle, color: headingColor(accent) }}
          >
            {heading}
          </Heading>
          {paragraphs.map((paragraph) => (
            <Text key={paragraph} style={paragraphStyle}>
              {paragraph}
            </Text>
          ))}
          {content}
          {metricCards && metricCards.length > 0 ? (
            <Section className="cn-metrics" style={metricCardsStyle}>
              <Row className="cn-metrics-row">
                {metricCards.map((card) => {
                  const glyph =
                    card.trend?.direction === 'up'
                      ? '▲'
                      : card.trend?.direction === 'down'
                        ? '▼'
                        : '—';
                  const color =
                    card.trend?.direction === 'up'
                      ? EMAIL_PALETTE.success
                      : card.trend?.direction === 'down'
                        ? EMAIL_PALETTE.error
                        : EMAIL_PALETTE.secondaryText;
                  return (
                    <Column
                      key={card.label}
                      className="cn-metric"
                      width={metricColumnWidthValue}
                      style={metricCardStyle}
                    >
                      <Text style={metricLabelStyle}>{card.label}</Text>
                      <Text style={metricValueStyle}>{card.value}</Text>
                      {card.trend ? (
                        <Text style={{ ...metricTrendStyle, color }}>
                          {`${glyph} ${card.trend.label}`}
                        </Text>
                      ) : null}
                    </Column>
                  );
                })}
              </Row>
            </Section>
          ) : null}
          {detailRows.length > 0 ? (
            <Section style={detailsStyle}>
              {detailRows.map((row) => (
                <Text key={row.label} style={detailRowStyle}>
                  <span style={detailLabelStyle}>{`${row.label}: `}</span>
                  <span style={detailValueStyle}>{row.value}</span>
                </Text>
              ))}
            </Section>
          ) : null}
          {ctaLabel && ctaHref ? (
            <Section style={ctaSectionStyle}>
              <Button className="cn-cta" href={ctaHref} style={ctaButtonStyle}>
                {ctaLabel}
              </Button>
            </Section>
          ) : null}
          {afterCta}
          <Hr style={hrStyle} />
          <Text style={footerStyle}>
            {footer ??
              `You received this email because it relates to billing for your ${brandDisplayName} account.`}
          </Text>
        </Container>
      </Body>
    </Html>
  );
}
