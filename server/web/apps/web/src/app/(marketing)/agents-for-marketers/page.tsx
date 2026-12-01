import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agents-for-marketers');

export const generateMetadata = route.generateMetadata;
export default route.Page;
