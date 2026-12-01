import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agents-for-customer-service');

export const generateMetadata = route.generateMetadata;
export default route.Page;
