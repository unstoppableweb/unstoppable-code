/**
 * A Bot's image avatar in its owner's cloud account, for the Slack
 * attribution line: the desktop sends the image glyph's own fields
 * (`BotImageGlyph`) and gets back the picture's public https URL. The cloud
 * stores it as a PNG under the person's profile pictures, after the same
 * safety check as a profile picture. A repeat upload of the same picture
 * answers with the URL the first one stored.
 */

/** Where a signed-in person uploads a Bot's image avatar (POST). */
export const BOT_AVATAR_IMAGE_API_PATH = '/api/v1/bots/avatars';

/** The upload's body: the image glyph's media type and base64 data. */
export interface BotAvatarImageUploadBody {
  readonly mediaType: string;
  readonly data: string;
}

/** The stored picture: an absolute https URL. */
export interface BotAvatarImageUploadResponse {
  readonly url: string;
}

/** The error code of a picture the safety check refused (422). */
export const BOT_AVATAR_IMAGE_REFUSED = 'bot_avatar_refused';
