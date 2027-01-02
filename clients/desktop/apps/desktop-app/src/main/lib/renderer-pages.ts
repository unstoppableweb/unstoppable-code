export const MAIN_WINDOW_RENDERER_PAGE = 'index.html';
export const APP_ADVISOR_RENDERER_PAGE = 'app-advisor.html';

export const APP_ADVISOR_RENDERER_SEARCH = '?surface=app-advisor';

export function appAdvisorDevServerUrl(devServerUrl: string): string {
  const url = new URL(APP_ADVISOR_RENDERER_PAGE, devServerUrl);
  url.search = APP_ADVISOR_RENDERER_SEARCH;
  return url.toString();
}
