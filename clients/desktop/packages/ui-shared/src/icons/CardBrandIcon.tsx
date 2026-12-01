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

/**
 * The card networks a payment provider reports, by the lowercase brand id it
 * sends (`visa`, `mastercard`, `amex`, …).
 */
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

/** Spellings a brand id arrives in besides its canonical one. */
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

/** The known network for a reported brand, or `null` for an unknown one. */
export function resolveCardBrand(brand: string | null): CardBrand | null {
  if (brand === null) return null;
  const id = brand.trim().toLowerCase();
  return (
    CARD_BRANDS.find((candidate) => candidate === id) ??
    BRAND_ALIASES.get(id) ??
    null
  );
}

/**
 * The networks with a mark of their own, each with the size its artwork is
 * drawn at. Every mark sits in a square box and fills its width, so a
 * wordmark (Visa, JCB, Discover) is drawn wide and a compact mark (American
 * Express, Diners Club) small: they then carry about the same weight in a
 * row, and none is wider than the 32px mark column.
 */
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
  /** The brand id the payment provider reports, in any casing. */
  readonly brand: string | null;
}

/**
 * A card network's own mark, for a payment method row: the real artwork in
 * the row's ink, with no card drawn behind it. A network with no mark here
 * (or no brand at all) draws the plain card icon, so the row always leads
 * with something. Pass it to a `SettingsMarkLabel` with `markFit="wide"`.
 */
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
