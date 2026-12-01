import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('controls-and-governance');

export const generateMetadata = route.generateMetadata;
export default route.Page;
