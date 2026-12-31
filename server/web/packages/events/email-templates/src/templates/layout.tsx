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

export const LOGO_URL =
  'https://app.unstoppable.ai/brand/unstoppable-code/web-icon.png';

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

export type EmailAccent = 'default' | 'success' | 'error';

export interface EmailLayoutProps {
  preview: string;
  greetingToken: string;
  brandDisplayName: string;
  logoUrl?: string | undefined;
  heading: string;
  accent?: EmailAccent;
  paragraphs: string[];
  detailRows: DetailRow[];
  metricCards?: MetricCard[];
  ctaLabel?: string;
  ctaHref?: string;
  content?: ReactNode;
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
