import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('remote-control');

export const generateMetadata = route.generateMetadata;
export default route.Page;
