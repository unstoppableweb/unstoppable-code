import { startRenderer } from './main';
import { MainWindowApp } from './MainWindowApp';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { startHostedProductAnalytics } from '@/hosted/product-analytics';

startRenderer('main', MainWindowApp);
void Promise.all([
  import('./components/pages/HomePage'),
  import('./components/home/HomeSurface'),
]).catch((error: unknown) => {
  reportClientAppError(error);
});
const stopProductAnalytics = startHostedProductAnalytics();
import.meta.hot?.dispose(stopProductAnalytics);
