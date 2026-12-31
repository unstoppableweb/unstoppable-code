/**
 * Entry module for the standalone App Advisor window (`app-advisor.html`). It
 * imports only {@link AppAdvisorWindowApp}, so this window never loads or
 * evaluates the main window's app.
 */
import { startRenderer } from './main';
import { AppAdvisorWindowApp } from './AppAdvisorWindowApp';
import { applyAppAdvisorBodyLayout } from '@/lib/appAdvisorBodyLayout';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

// The page shows before React mounts (a docked show has no paint wait), and
// its body starts on the dark theme's base. A docked or floating page paints
// nothing behind its panels from its first frame, not a black content area;
// AppAdvisorWindowApp keeps the body in step with the layout from then on.
applyAppAdvisorBodyLayout(useAppAdvisorStore.getState().layout);

startRenderer('app-advisor', AppAdvisorWindowApp);
