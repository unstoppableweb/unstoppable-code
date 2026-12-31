import type { JSX } from 'react';
import { ChevronLeftMediumIcon as AppCatalogChevronLeftMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Button } from '@/components/shared/Button';

interface DetailBackButtonProps {
  onNavigateBack: () => void;
}

export function DetailBackButton({
  onNavigateBack,
}: DetailBackButtonProps): JSX.Element {
  return (
    <div className="pb-2 shrink-0">
      <Button
        variant="ghost"
        size="compact"
        onClick={onNavigateBack}
        data-testid="plugins-entry-detail-back"
        className="-ml-3"
      >
        <AppCatalogChevronLeftMediumIcon size="sm" />
        Back
      </Button>
    </div>
  );
}
