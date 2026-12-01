import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export default function NotFound() {
  return (
    <Surface as="main" variant="centered-page" padding="page-inline">
      <div className="flex flex-col text-center gap-2">
        <Heading level={1} variant="page">
          Not found
        </Heading>
        <p className="text-s fg-secondary">
          The requested page could not be found.
        </p>
      </div>
    </Surface>
  );
}
