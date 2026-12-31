export function formatCardBrand(brand: string): string {
  if (brand.length === 0) return brand;
  return brand.charAt(0).toUpperCase() + brand.slice(1);
}

export function formatExpiry(month: number, year: number): string {
  return `${String(month).padStart(2, '0')}/${year}`;
}

export function formatCardLabel(brand: string, last4: string): string {
  return `${formatCardBrand(brand)} ····${last4}`;
}
