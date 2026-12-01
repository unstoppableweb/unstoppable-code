import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agents-for-small-business');

export const generateMetadata = route.generateMetadata;
export default route.Page;
