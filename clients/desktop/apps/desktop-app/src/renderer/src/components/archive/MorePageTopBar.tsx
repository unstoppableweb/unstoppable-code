import type { JSX } from 'react';
import { PageTitlebar } from '@/components/shared/PageTitlebar';

export function MorePageTopBar(): JSX.Element {
  return <PageTitlebar dragRegion={false} />;
}
