import type { JSX } from 'react';
import {
  type AppIcon,
  CardAmericanExpressIcon,
  CardDinersClubIcon,
  CardDiscoverIcon,
  CardJcbIcon,
  CardMastercardIcon,
  CardVisaIcon,
  CreditCard,
} from './AppIcons';

export const CARD_BRANDS = [
  'visa',
  'mastercard',
  'amex',
  'discover',
  'diners',
  'jcb',
  'unionpay',
  'cartes_bancaires',
  'eftpos_au',
  'link',
] as const;

export type CardBrand = (typeof CARD_BRANDS)[number];

const BRAND_ALIASES: ReadonlyMap<string, CardBrand> = new Map([
  ['american express', 'amex'],
  ['american_express', 'amex'],
  ['diners club', 'diners'],
  ['diners_club', 'diners'],
  ['master card', 'mastercard'],
  ['union pay', 'unionpay'],
  ['cb', 'cartes_bancaires'],
  ['cartes bancaires', 'cartes_bancaires'],
  ['eftpos', 'eftpos_au'],
]);

export function resolveCardBrand(brand: string | null): CardBrand | null {
  if (brand === null) return null;
  const id = brand.trim().toLowerCase();
  return (
    CARD_BRANDS.find((candidate) => candidate === id) ??
    BRAND_ALIASES.get(id) ??
    null
  );
}

const BRAND_MARKS: Partial<
  Readonly<Record<CardBrand, { readonly Icon: AppIcon; readonly px: number }>>
> = {
  visa: { Icon: CardVisaIcon, px: 30 },
  mastercard: { Icon: CardMastercardIcon, px: 26 },
  amex: { Icon: CardAmericanExpressIcon, px: 18 },
  discover: { Icon: CardDiscoverIcon, px: 32 },
  diners: { Icon: CardDinersClubIcon, px: 20 },
  jcb: { Icon: CardJcbIcon, px: 30 },
};

export interface CardBrandIconProps {
  readonly brand: string | null;
}

export function CardBrandIcon({ brand }: CardBrandIconProps): JSX.Element {
  const known = resolveCardBrand(brand);
  const mark = known === null ? undefined : BRAND_MARKS[known];
  if (mark === undefined) {
    return (
      <CreditCard
        size="lg"
        className="shrink-0"
        data-card-brand={known ?? 'unknown'}
      />
    );
  }
  const { Icon, px } = mark;
  return (
    <Icon
      width={px}
      height={px}
      className="shrink-0"
      data-card-brand={known ?? undefined}
    />
  );
}
