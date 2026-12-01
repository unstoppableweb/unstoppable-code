# Security policy

## Report a vulnerability

Please don't open a public issue for a security problem. Use **Report a
vulnerability** on this repository's **Security** tab, or go straight to
[the private report form](https://github.com/unstoppableweb/unstoppable-code/security/advisories/new).
Only you and our team can see the report.

Include as much of this as you can:

- The app version or source tag, for example `source-desktop/v1.15.0` or
  `source-web/v1.0.0`
- Your platform: macOS, Windows, iOS, Android, a build from source, or a server
  you run
- Steps to reproduce the problem
- What an attacker could do with it

## Supported versions

We fix security issues in the latest release. If you build from source, check
that the problem still happens on the newest `source-desktop/*`,
`source-mobile/*`, or `source-web/*` tag before you report it.

## The server

The server source in `server/` is in scope. Report a vulnerability in it the
same private way, whether it affects our hosted service or a server you run.

## Self-hosted servers

If you run a server, you secure it and keep it up to date. For a problem with
a server someone else runs, contact the people who run it.

- **Keep it up to date.** Install new releases as described in
  [Upgrading](server/web/guide/upgrading.md).
- **Use HTTPS before other computers connect.** See
  [HTTPS with the tls profile](server/web/guide/operations.md#https-with-the-tls-profile).
- **Leave sign-up closed unless you mean to open it.** The Docker setup closes
  it, and people join by invite.
- **Turn guest sign-in on only behind an edge rate limit.** Guest sign-in
  creates accounts with no email address, and there's no bot check. It's off
  while sign-up is closed. Opening sign-up lets the desktop app create guest
  accounts, so put an edge rate limit (a CDN or reverse proxy that limits
  requests per address) in front first.
- **Rate limits are per process.** Many of the server's rate limits,
  including the guest one, are counted in memory by each web process: they
  reset on restart, and each extra copy keeps its own count. Run one web
  process, as the Compose setup does.
- **Match the proxy setting to your proxy.** See
  [Reverse proxies](server/web/guide/operations.md#reverse-proxies).
- **Use your own name, logo, Terms, and Privacy Policy.** See
  [Trademarks](README.md#trademarks).

## Out of scope

This repository holds the desktop and mobile client source and the server
source. For a problem with our hosted service, like your account, billing, or
the website,
[contact support](https://unstoppable.ai/support/troubleshooting/contact-support)
instead.

To see which hosted services the apps use and what data reaches them, read
[What runs on our servers](HOSTED-SERVICES.md).
