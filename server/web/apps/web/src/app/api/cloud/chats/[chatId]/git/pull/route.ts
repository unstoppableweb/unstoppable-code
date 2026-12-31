import { cloudGitActionRoute } from '@/lib/cloud/cloud-git-action-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = cloudGitActionRoute('pull');
