import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agents-for-product-managers');

export const generateMetadata = route.generateMetadata;
export default route.Page;
