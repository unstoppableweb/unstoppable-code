import { startRenderer } from './main';
import { AppAdvisorWindowApp } from './AppAdvisorWindowApp';
import { applyAppAdvisorBodyLayout } from '@/lib/appAdvisorBodyLayout';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { startHostedProductAnalytics } from '@/hosted/product-analytics';

applyAppAdvisorBodyLayout(useAppAdvisorStore.getState().layout);

startRenderer('app-advisor', AppAdvisorWindowApp);
const stopProductAnalytics = startHostedProductAnalytics();
import.meta.hot?.dispose(stopProductAnalytics);
