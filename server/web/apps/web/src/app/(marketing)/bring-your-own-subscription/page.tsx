import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('bring-your-own-subscription');

export const generateMetadata = route.generateMetadata;
export default route.Page;
