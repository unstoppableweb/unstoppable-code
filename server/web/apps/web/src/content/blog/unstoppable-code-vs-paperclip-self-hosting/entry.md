---
title: 'Unstoppable Code vs Paperclip (2026): Self-Hosting'
seoTitle: 'Unstoppable Code vs Paperclip: Self-Hosting'
description: 'Unstoppable Code vs Paperclip for self-hosting. Compare a private agent board with browser access to a coding task running on your desktop.'
date: 2026-12-15
updated: 2026-12-15
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paperclip',
    'paperclip self-hosting',
    'paperclip docker compose',
    'self-hosted coding agents',
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-self-hosting/cover.webp
draft: false
---

**Pick Paperclip to host an agent board that your team can open in a browser. Pick Unstoppable Code if you want to use a browser to check on an agent running on your desktop.** [Paperclip deployment modes](https://docs.paperclip.ing/reference/deploy/deployment-modes/) · [Unstoppable Code server features](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/guide/features.md)

## The Short Answer

| What do you want to do?            | Paperclip                                                                                                                                                                           | Unstoppable Code                                                                                                                                                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open the site on the server itself | The [Docker quickstart](https://docs.paperclip.ing/reference/deploy/docker/) uses port 3100 and requires login.                                                                     | The [web server](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md) starts on port 3000 by default. Create the first admin from the command line.                                               |
| Connect from a second computer     | Set the [private board address and trusted hostnames](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/docker/docker-compose.quickstart.yml). | For [Remote Control](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/guide/features.md), configure HTTPS and a secure WebSocket connection to the device relay.                                         |
| Run the coding task                | Supply credentials for an [agent inside Docker](https://docs.paperclip.ing/reference/deploy/docker/).                                                                               | Keep the [desktop app](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) running and use a [build for your server](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md). |

## What happens when you close your laptop?

Say you’ve got a shipping label that drops the leading zero from a ZIP code. You want an agent to fix it overnight. In the morning you’ll open a browser on a different machine and see how far it got.

I’d start with one question. Where did you leave the repository?

If it’s on a server that stays up all night, I’d put the board there too and give the agent access to that copy. If the interesting part of this bug is a failing test you’ve already written on your workstation, I’d want to get back to the agent that can see that test. Keep that workstation awake.

## Self-hosting the Paperclip board with Docker

Paperclip has a single-user mode called `local_trusted`. It skips login and listens only on the local machine. The [Docker Compose quickstart](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/docker/docker-compose.quickstart.yml) makes a different choice. It starts in [authenticated private mode](https://docs.paperclip.ing/reference/deploy/deployment-modes/), which suits the second computer on your office network.

Before the first start, set separate values for `BETTER_AUTH_SECRET` and `PAPERCLIP_TOOL_ACTION_SIGNING_SECRET` in `docker/.env`. Keep both values across restarts. Paperclip requires the first to start and uses the second to sign tool approvals. From the repository root, run the [quickstart command](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/docker/docker-compose.quickstart.yml).

```sh
docker compose -f docker/docker-compose.quickstart.yml up --build
```

Try `http://localhost:3100` on the host. Now switch computers. That same address points at the computer you just sat down at. Set `PAPERCLIP_PUBLIC_URL` to the address you’ll actually use on the private network and add any extra names to [the allowed hostnames](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/docker/docker-compose.quickstart.yml).

The [Docker image](https://docs.paperclip.ing/reference/deploy/docker/) includes coding tools such as Codex. Supply the provider credentials separately and check that the agent can open the label template. With the agent running in the container and the repository available there, you can shut down the laptop you used to assign the work.

One easy mistake here is to leave the failing test uncommitted on your laptop. Try asking the server agent to run that specific test before handing over the task. If it can’t find the test, commit the test, push the branch and check out that revision on the server.

## Self-hosting Unstoppable Code for browser access

I’d budget time for a desktop build here. The [desktop app you download](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md) connects to our hosted service. To connect to your own server, build the desktop app from the same release as the server and give it your server’s address at build time.

Start in `server/web` with Node.js and Docker Compose 2.17 or later installed. The [setup script](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md) generates the secrets in `.env`. Back up that file, set the server address and start the services with Docker Compose. Wait for the web service to report healthy before you run the [first admin command](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md#L50-L54). You can try the invitation flow locally with Mailpit before you set up email delivery.

For the second computer, set up [HTTPS and a secure device relay](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/guide/operations.md). Open the desktop app on the workstation with the failing test. Give the agent a concrete example. Ask it to check that the printed label shows 02139 when the input is 02139, then run the test. Now open [Remote Control in the browser](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) on the other computer and ask for the test result.

That last step is the one I’d check before leaving the office. Signing in to the website tells you very little about your ability to reach the workstation.

## Which one should you pick?

I’d pick [Paperclip](https://docs.paperclip.ing/reference/deploy/docker/) if everyone on the team takes their laptop home and the label fix needs to keep running on the office server. Put the agent there with the code.

I’d pick [Unstoppable Code](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/guide/features.md) if the workstation already has the right checkout and test setup and I want to keep working there from another room.

## Frequently Asked Questions

**Does Paperclip keep the board data outside the container?** Yes. The Docker quickstart stores the embedded database and agent workspaces under data/docker-paperclip in the repository by default.

**Can anyone sign up on my Unstoppable Code server?** Public sign-up is closed. An admin can invite people from server settings.

## Related reading

- [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)
- [Share an agent’s plan with your team](/blog/categories/ai-agents/article/share-an-agents-plan-with-your-team)

## Sources

- Paperclip (December 15, 2026) · [Deployment modes](https://docs.paperclip.ing/reference/deploy/deployment-modes/) · [Docker guide](https://docs.paperclip.ing/reference/deploy/docker/) · [Quickstart configuration](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/docker/docker-compose.quickstart.yml)
- Unstoppable Code v1.31.0 (December 15, 2026) · [Server setup](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md) · [Self-hosted features](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/guide/features.md)

## FAQ sources

- [Docker quickstart](https://docs.paperclip.ing/reference/deploy/docker/)
- [server settings](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/server/web/README.md)
