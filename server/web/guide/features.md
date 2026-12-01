# Features

Back to [the README](../README.md).

What a self-hosted server offers, and what each feature needs. Settings are
described in [the configuration reference](configuration.md).

| Feature                                                   | On your server                | What it needs                                                                                     |
| --------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Accounts with email and password                          | Works                         | Nothing more. The first admin comes from the create-admin command.                                |
| Sign-up codes, invites and password resets                | Bring your own provider       | An SMTP server: the `CANOPY_SMTP_*` settings and `CANOPY_EMAIL_FROM_ADDRESS`.                     |
| Organizations, account and organization settings          | Works                         | Nothing more.                                                                                     |
| Remote Control of your desktop app                        | Works                         | A desktop app built for your server. From other computers, HTTPS and a `wss:` `DEVICE_RELAY_URL`. |
| Stored files, such as uploads                             | Works                         | The `storage` volume, or an S3-compatible store.                                                  |
| Scheduled jobs                                            | Works                         | The `scheduler` service.                                                                          |
| Shared artifacts                                          | Works                         | The same storage as stored files.                                                                 |
| The public website (home, blog, support)                  | Works                         | Nothing more. Set `CANOPY_WEB_MARKETING_SITE=off` to send visitors straight to sign-in instead.   |
| Sign-in with Google, GitHub or your own identity provider | Bring your own provider       | An OAuth app from that provider, set up for your server's address.                                |
| GitHub repositories for organizations                     | Bring your own provider       | Your own GitHub App: the `GITHUB_APP_*` settings.                                                 |
| Memory                                                    | Bring your own provider       | A model gateway key in `MEMORY_AI_GATEWAY_API_KEY`. Without it, the memory worker stays stopped.  |
| Models we host for you                                    | Unavailable without a gateway | A model gateway of your own in the `AI_GATEWAY_*` settings.                                       |
| Breached-password check                                   | Off unless you set it up      | A Pwned Passwords range API in `PWNED_PASSWORDS_API_URL`.                                         |
| Cloud chats                                               | Unavailable                   | They run on our hosted service. The server answers that the feature isn't available.              |
| Push notifications to the mobile app                      | Unavailable                   | The mobile app connects only to our hosted service.                                               |
| Email digests and shared containers                       | Unavailable                   | Off on self-hosted servers.                                                                       |
| Plans, billing and AI credits                             | Unavailable                   | Part of our hosted service only.                                                                  |

Visitors' browsers load the public website's artwork from our Google Cloud
Storage bucket. `CANOPY_WEB_MARKETING_SITE=off` avoids that.

## Turning a feature on

Add its settings to `.env`, then run `docker compose up -d` to restart the
services with the new values. A setting the server can't use stops it at
start-up with a message that names the setting.
