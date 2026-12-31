export const APP_WINDOW_CORNER_RADIUS_PX = 16;

const HERO_WINDOW_TRIMS_CSS = [
  's-h:not([data-feature-demo]) [data-testid="chat-message-list-content"] > div:first-child:empty{display:none!important}',
  's-h:not([data-feature-demo]) [data-testid="chat-message-list-content"]{margin-top:3.5px!important}',
  's-h:not([data-feature-demo]) [data-s="e"]::before{content:"";flex:1 1 0;min-height:0}',
].join('');

export function withWindowTrims(markup: string): string {
  return markup === ''
    ? ''
    : `${markup}<style data-app-window-trims>${HERO_WINDOW_TRIMS_CSS}</style>`;
}
