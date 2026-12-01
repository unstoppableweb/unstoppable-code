export const CONTAINER_INCLUDE = {
  worktree: { select: { externalId: true } },
  cloudChat: {
    select: {
      externalId: true,
      title: true,
      provisioningState: true,
      archivedAt: true,
      purgedAt: true,
      workspace: {
        select: {
          externalId: true,
          name: true,
          archivedAt: true,
          purgedAt: true,
        },
      },
    },
  },
  ownerUser: {
    select: {
      externalId: true,
      name: true,
      image: true,
      status: true,
      role: true,
      isAnonymous: true,
    },
  },
  ownerMembership: {
    include: {
      user: {
        select: {
          externalId: true,
          status: true,
          role: true,
          isAnonymous: true,
        },
      },
      organization: { select: { externalId: true, name: true } },
    },
  },
} as const;
