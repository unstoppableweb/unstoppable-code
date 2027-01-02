export function isChangeReviewPageEnabled(): boolean {
  return __CANOPY_E2E__ || window.devInfo?.isDev === true;
}
