import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('ai-site-builder');

export const generateMetadata = route.generateMetadata;
export default route.Page;
