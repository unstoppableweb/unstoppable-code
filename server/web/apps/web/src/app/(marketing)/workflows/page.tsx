import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('workflows');

export const generateMetadata = route.generateMetadata;
export default route.Page;
