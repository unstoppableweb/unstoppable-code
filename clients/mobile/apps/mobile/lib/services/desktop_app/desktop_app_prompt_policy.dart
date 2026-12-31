enum DesktopPairing {
  unknown,

  none,

  paired;

  static DesktopPairing of({
    required bool settled,
    required bool hasComputers,
  }) {
    if (hasComputers) return paired;
    return settled ? none : unknown;
  }
}

bool canOfferDesktopApp({
  required String? accountScope,
  required DesktopPairing pairing,
}) => accountScope != null && pairing == DesktopPairing.none;
