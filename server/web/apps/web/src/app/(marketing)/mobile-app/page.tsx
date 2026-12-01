import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('mobile-app');

export const generateMetadata = route.generateMetadata;
export default route.Page;
