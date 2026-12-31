enum SocialProvider {
  google('google', 'Google'),
  github('github', 'GitHub'),
  apple('apple', 'Apple');

  const SocialProvider(this.wire, this.label);

  final String wire;

  final String label;
}
