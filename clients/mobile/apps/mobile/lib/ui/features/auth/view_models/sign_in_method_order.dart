import 'package:mobile/data/models/social_provider.dart';

/// One way to sign in: a provider, or email when [provider] is null.
typedef SignInMethod = ({SocialProvider? provider});

/// The sign-in methods in the order the welcome screen offers them: the
/// platform's own provider leads (Apple on iOS, Google elsewhere), the rest
/// keep the server's order, and email comes last.
///
/// The first [leading] methods show at once; the rest wait behind More
/// options. A More options that would hide a single method saves no space,
/// so then every method shows.
///
/// While the server hasn't said whether email is on ([emailPending]), the
/// split counts email as coming: when it arrives it joins More options
/// instead of pushing a button the person can already see behind it.
({List<SignInMethod> shown, List<SignInMethod> more}) arrangeSignInMethods({
  required List<SocialProvider> providers,
  required bool emailAvailable,
  required bool isIOS,
  bool emailPending = false,
  int leading = 3,
}) {
  final lead = isIOS ? SocialProvider.apple : SocialProvider.google;
  final methods = <SignInMethod>[
    if (providers.contains(lead)) (provider: lead),
    for (final provider in providers)
      if (provider != lead) (provider: provider),
    if (emailAvailable) (provider: null),
  ];
  final expected = methods.length + (emailPending && !emailAvailable ? 1 : 0);
  if (expected - leading < 2 || methods.length <= leading) {
    return (shown: methods, more: const []);
  }
  return (shown: methods.sublist(0, leading), more: methods.sublist(leading));
}
