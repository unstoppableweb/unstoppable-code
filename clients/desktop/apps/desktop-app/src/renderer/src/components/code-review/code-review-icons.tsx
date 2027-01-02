import type { JSX, SVGProps } from 'react';
import type { ReviewAnnotationKind } from '@canopy/desktop-shared/types';
import {
  ExplanationIcon as AppCatalogExplanationIcon,
  CautionIcon as AppCatalogCautionIcon,
  ContextIcon as AppCatalogContextIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export function annotationKindIcon(
  kind: ReviewAnnotationKind,
  props?: SVGProps<SVGSVGElement>,
): JSX.Element {
  switch (kind) {
    case 'explanation':
      return <AppCatalogExplanationIcon size="sm" {...props} />;
    case 'caution':
      return <AppCatalogCautionIcon size="sm" {...props} />;
    case 'context':
      return <AppCatalogContextIcon size="sm" {...props} />;
  }
}

export const ANNOTATION_KIND_TEXT_CLASS: Record<ReviewAnnotationKind, string> =
  {
    explanation: 'fg-info',
    caution: 'fg-warning',
    context: 'fg-secondary',
  };
