import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('ai-seo-articles');

export const generateMetadata = route.generateMetadata;
export default route.Page;
