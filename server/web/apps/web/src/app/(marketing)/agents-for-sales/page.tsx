import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agents-for-sales');

export const generateMetadata = route.generateMetadata;
export default route.Page;
