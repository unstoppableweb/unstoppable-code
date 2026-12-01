import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('parallel-agents');

export const generateMetadata = route.generateMetadata;
export default route.Page;
