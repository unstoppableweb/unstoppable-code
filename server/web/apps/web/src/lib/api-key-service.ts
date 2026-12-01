import {
  generateApiKey,
  hashApiKey,
  toUserApiKeyListItem,
  type UserApiKeyCreateResponse,
  type UserApiKeyListItem,
  type UserApiKeySource,
} from '@/lib/api-keys';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';

interface SessionUser {
  id: number;
}

export class ApiKeyServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiKeyServiceError';
  }
}

export async function listUserApiKeys(
  user: SessionUser,
): Promise<UserApiKeyListItem[]> {
  const userApiKeys = await prisma.userApiKey.findMany({
    where: {
      userId: user.id,
      source: {
        not: 'COWORK_SESSION',
      },
    },
    orderBy: {
      createdAt: 'desc',
    },
  });

  return userApiKeys.map(toUserApiKeyListItem);
}

export async function createUserApiKey(
  user: SessionUser,
  input: {
    name: string;
    source?: UserApiKeySource;
    createdIp?: string | null;
  },
): Promise<UserApiKeyCreateResponse> {
  const trimmedName = input.name.trim();
  const source = input.source ?? 'MANUAL';

  if (!trimmedName) {
    throw new ApiKeyServiceError(400, 'API key name is required');
  }

  if (trimmedName.length > 256) {
    throw new ApiKeyServiceError(
      400,
      'API key name must be at most 256 characters',
    );
  }

  if (source !== 'MANUAL' && source !== 'OAUTH_DESKTOP') {
    throw new ApiKeyServiceError(400, 'Invalid API key source');
  }

  const token = generateApiKey();
  const userApiKey = await prisma.userApiKey.create({
    data: {
      name: trimmedName,
      tokenHash: hashApiKey(token),
      source,
      createdIp: input.createdIp ?? null,
      userId: user.id,
    },
  });

  return {
    userApiKey: toUserApiKeyListItem(userApiKey),
    token,
  };
}

export async function deleteUserApiKey(
  user: SessionUser,
  apiKeyId: string,
): Promise<void> {
  if (!isUuid(apiKeyId)) {
    throw new ApiKeyServiceError(404, 'API key not found');
  }

  const result = await prisma.userApiKey.deleteMany({
    where: {
      externalId: apiKeyId,
      userId: user.id,
      source: { not: 'COWORK_SESSION' },
    },
  });

  if (result.count === 0) {
    throw new ApiKeyServiceError(404, 'API key not found');
  }
}
