export function isInternalChatRequest(request: {
  managedDelegationDeliveryId?: string;
}): boolean {
  return (
    typeof request.managedDelegationDeliveryId === 'string' &&
    request.managedDelegationDeliveryId.length > 0
  );
}
