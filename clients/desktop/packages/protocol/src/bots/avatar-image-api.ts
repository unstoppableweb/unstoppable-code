export const BOT_AVATAR_IMAGE_API_PATH = '/api/v1/bots/avatars';

export interface BotAvatarImageUploadBody {
  readonly mediaType: string;
  readonly data: string;
}

export interface BotAvatarImageUploadResponse {
  readonly url: string;
}

export const BOT_AVATAR_IMAGE_REFUSED = 'bot_avatar_refused';
