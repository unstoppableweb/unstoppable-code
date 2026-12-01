import {
  findBrandThemeStylesheet,
  getBrandThemeStylesheets,
} from '@/lib/brand-theme-stylesheet';

export const dynamic = 'force-static';

export function generateStaticParams(): { file: string }[] {
  return getBrandThemeStylesheets().map(({ file }) => ({ file }));
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ file: string }> },
): Promise<Response> {
  const { file } = await context.params;
  const sheet = findBrandThemeStylesheet(file);
  if (!sheet) {
    return new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  return new Response(sheet.css, {
    headers: {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
