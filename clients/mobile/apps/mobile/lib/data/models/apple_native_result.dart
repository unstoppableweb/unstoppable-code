sealed class AppleNativeResult {
  const AppleNativeResult();
}

final class AppleNativeCode extends AppleNativeResult {
  const AppleNativeCode(this.code);

  final String code;
}

final class AppleNativeTwoFactor extends AppleNativeResult {
  const AppleNativeTwoFactor(this.challenge);

  final String challenge;
}
