import { useEffect, useState } from 'react';
import { pickHomeHeading } from './homeHeadings';

let activeInstanceCount = 0;
let heldHeading: string | null = null;

export function useHomeHeading(): string {
  const [heading] = useState<string>(() => {
    if (heldHeading === null) {
      heldHeading = pickHomeHeading();
    }
    return heldHeading;
  });

  useEffect(() => {
    activeInstanceCount += 1;
    heldHeading = heading;

    return (): void => {
      activeInstanceCount -= 1;
      if (activeInstanceCount <= 0) {
        activeInstanceCount = 0;
        heldHeading = null;
      }
    };
  }, [heading]);

  return heading;
}
