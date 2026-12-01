import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('terminal');

export const generateMetadata = route.generateMetadata;
export default route.Page;
