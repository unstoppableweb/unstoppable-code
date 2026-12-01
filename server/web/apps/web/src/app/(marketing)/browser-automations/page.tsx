import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('browser-automations');

export const generateMetadata = route.generateMetadata;
export default route.Page;
