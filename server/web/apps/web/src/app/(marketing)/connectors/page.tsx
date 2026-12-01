import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('connectors');

export const generateMetadata = route.generateMetadata;
export default route.Page;
