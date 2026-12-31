'use client';

import { useTheme } from 'next-themes';
import { Button } from '@canopy/ui-shared/components';
import { Sun, Moon } from '@canopy/ui-shared/icons/AppIcons';
import { useHasMounted } from '@/hooks/use-has-mounted';

export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = useHasMounted();

  if (!mounted) {
    return <div className="h-9 w-9" />;
  }

  const isDark = resolvedTheme === 'dark';

  return (
    <Button
      variant="ghost"
      size="lg"
      iconOnly
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      aria-label={`Switch to ${isDark ? 'light' : 'dark'} mode`}
    >
      {isDark ? <Sun size={18} /> : <Moon size={18} />}
    </Button>
  );
}
