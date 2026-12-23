import {
  SHARE_LANDER_BUTTON_CLASS_NAME,
  SHARE_LANDER_SECONDARY_BUTTON_CLASS_NAME,
} from '../lib/share-lander';

export const WEB_CONTROL_RECIPES = {
  'share-lander-primary': SHARE_LANDER_BUTTON_CLASS_NAME,
  'share-lander-secondary': SHARE_LANDER_SECONDARY_BUTTON_CLASS_NAME,
  'marketing-prompt': 'focus-ring',
  'marketing-download-options': 'focus-ring',
  'marketing-chat-send': '',
  'marketing-hero-send': '',
  'marketing-site-build': '',
  'marketing-site-example': '',
  'marketing-site-examples-previous': '',
  'marketing-site-examples-next': '',
  'marketing-nav-menu': '',
  // The download page's copy-to-clipboard command block and its Scan QR
  // code row, and the changelog's Show all changes toggle (Daniil,
  // 2026-12-02): each page's sheet draws them.
  'marketing-download-command': '',
  'marketing-download-qr': '',
  'marketing-changelog-toggle': '',
  'blog-copy-link': '',
  'support-search': 'text-s font-medium',
} as const;
