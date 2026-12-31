export function creditNoticeVisibility({
  creditHeld,
  noBillingSource = false,
  aiCreditsBannerVisible,
}: {
  readonly creditHeld: boolean;
  readonly noBillingSource?: boolean;
  readonly aiCreditsBannerVisible: boolean;
}): {
  readonly queuedCreditNoticeVisible: boolean;
  readonly aiCreditsBannerVisible: boolean;
} {
  return {
    queuedCreditNoticeVisible: creditHeld,
    aiCreditsBannerVisible:
      aiCreditsBannerVisible && !creditHeld && !noBillingSource,
  };
}
