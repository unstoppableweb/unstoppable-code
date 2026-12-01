import { createUnstoppableProductRoute } from '@/components/unstoppable-product-route';

const route = createUnstoppableProductRoute('agent-agnostic-ide');

export const generateMetadata = route.generateMetadata;
export default route.Page;
