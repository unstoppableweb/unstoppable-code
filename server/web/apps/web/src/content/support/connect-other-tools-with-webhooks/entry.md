---
title: 'Connect other tools with webhooks'
description: 'Let Shortcuts, n8n, Zapier, Home Assistant, CI, or a script message Orchestrator on your computer or run a workflow there and get the results back.'
date: 2026-12-08
updated: 2027-01-01
author: drew-steadman
category: messaging-and-webhooks
keywords:
  - webhook token
  - start a workflow from another app
  - send a message to orchestrator from a script
  - zapier n8n integration
  - ios shortcuts
  - pipeline api
heroImage: /support/messaging-and-webhooks/connect-other-tools-with-webhooks/hero.png
draft: false
---

A webhook lets any tool that can send a web request put your computer to work. A phone shortcut, a smart home routine, a CI job, or a no-code tool such as n8n or Zapier can send a request, and the agents on your computer do the work and send back what they found.

There are two kinds, and you can use both:

- **Message webhooks** send a message to Orchestrator on your computer, the same as typing it there, and return Orchestrator's reply. Use one for open-ended requests: "summarize my open pull requests", "start a task to fix the failing login test".
- **Workflow webhooks** run one saved workflow with the inputs you send, and return the results you chose. Use one when the same steps should run every time, with typed inputs and a predictable answer.

## Before you start

- **Sign-in required.** Webhook tokens belong to your Unstoppable Code account.
- The computer that does the work needs the desktop app open and online. A message sent while it's offline isn't delivered: the reply says the computer is offline, so send it again later. A workflow webhook waits or refuses the request, as you choose when you set it up.
- A token works only on the computer you pick when you create it. Keep it secret, like a password: anyone holding it can send requests to that computer. A message token can only message that computer and read its own replies, but Orchestrator acts on those messages. A workflow token can only start its own webhook and read the runs it started.

Webhooks are in **Settings** under **Connections**, in the **Webhooks** section. You can set them up in the desktop app or at app.unstoppable.ai.

![The Webhooks section in Connections settings. Message webhooks lists a token named Phone shortcut on This computer, last used yesterday, and Workflow webhooks lists Incident triage, marked Enabled. Each type has an Add button, and each webhook has a Manage button](/support/messaging-and-webhooks/connect-other-tools-with-webhooks/webhooks-section.png)

## Send messages to Orchestrator

### Create a message token

1. Open **Settings** and go to **Connections**.
2. Under **Webhooks**, select **Add** on the **Message webhooks** row.
3. Give the token a **Name** after where you'll use it, such as "Phone shortcut" or "n8n".
4. Choose the **Computer** that should answer. In the desktop app, **This computer** sets up the computer you're on to receive webhook messages.
5. Select **Create**.
6. Select **Copy token** and save the token in the tool that will use it. It starts with `cwh_` and is not shown again. The **Example** under it shows a complete request. Select **Done** when you're finished.

![The Token created dialog for Phone shortcut, showing the token once with Copy it now. It won't be shown again, an Example curl request to the message webhook address, and the Copy token and Done buttons](/support/messaging-and-webhooks/connect-other-tools-with-webhooks/message-token-created.png)

In the desktop app, if **Message webhooks** says this computer isn't listening for webhook messages, select **Turn on**.

### Send a message

Send a `POST` request with the token and the message text. The **Example** in the app shows the exact address to use:

```sh
curl -X POST https://app.unstoppable.ai/api/v1/messaging/webhook/messages \
  -H "Authorization: Bearer cwh_..." \
  -H "Content-Type: application/json" \
  -d '{"text":"Summarize my open pull requests","conversationId":"daily"}'
```

The answer includes a `messageId`. Read the reply from `/api/v1/messaging/webhook/messages/<messageId>` with the same token, and check again until `status` is `replied` or `failed`. To also get the reply pushed to you, add a `callbackUrl` to the request. If there is no reply within 2 hours, `status` usually changes to `failed`. If Orchestrator replied but its task takes longer than that, the result isn't sent back and `status` usually reads `replied`. Stop checking after 2 hours whatever `status` says, and look in the app. For example, `status` can stay at `working` if you disconnect the computer. Messages with the same `conversationId` continue one conversation, so Orchestrator remembers what came before.

The conversation shows up in Orchestrator on your computer, where you can read along or reply. When the request needs your approval, its status reads `needs_approval` until you answer in the app.

### Ideas for message webhooks

- **Ask from your phone.** Build an iOS shortcut with a **Get Contents of URL** action that sends what you dictate. Say "Hey Siri, ask my agents" on a walk and read the answer when you're back.
- **Start the day with a briefing.** Have Home Assistant send "What did my agents finish overnight, and what needs me?" when your morning alarm goes off. Use the same `conversationId` every day to keep one running briefing.
- **Turn a bug report into a task.** In n8n or Zapier, when an email arrives with a "bug" label, send "Start a task in acme-web to reproduce and fix this report:" followed by the email text. Post the reply to your team chat with a callback.
- **Let a failed build ask for help.** Add a step to a nightly CI job that, on failure, sends "The nightly build failed. Look at this log and start a task with a fix:" and the log link. Store the token as a CI secret.
- **One button, one routine.** Map a Stream Deck key or a Raycast script to "Pull develop in every project and tell me what changed."

## Run a workflow from another tool

### Before you add a workflow webhook

- The workflow is saved on the computer that will run it, and its trigger includes **Manual**.
- To return results, the workflow declares job outputs. A webhook can return the ones you pick, as text or JSON.
- A shared workflow must be installed as your own copy first.

### Create a workflow webhook

1. Open **Settings** and go to **Connections**. Under **Webhooks**, select **Add** on the **Workflow webhooks** row. You can also start from the workflow itself: select **Workflows**, then **Library**, open the workflow, and go to its **Trigger** tab.
2. Name it in **Binding name**, choose the **Computer** (it must be online), the **Workflow**, and where it runs under **Run in**. Select **Continue**.
3. For each input, choose where its value comes from: **Request** lets the calling tool send it, and **Fixed value** sets it here so no request can change it. An input that has a default or isn't required also offers **Default value**, which keeps the workflow's own default.
4. Under **Results to return**, pick the outputs to send back and choose **Return as** **Text** or **JSON**. Select **Continue**.
5. Choose what happens **When a run is already active** (**Wait in a queue** or **Refuse new requests**) and **When the computer is offline** (**Refuse new requests** or **Wait until it reconnects**), and set the **Maximum time in queue**. Select **Continue**.
6. Review the summary, check the box to allow the binding to run the workflow automatically, and select **Enable binding**.
7. Under **Create a token for your tool**, enter a **Token name** and select **Create token**. Copy the token. The **Example request** shows the exact address and inputs for this workflow.

![Step 2 of Create workflow binding, Inputs & results. The service input uses a Fixed value of checkout, and incidentUrl comes from the Request. Under Results to return, summary is returned as Text and severity as JSON, both checked](/support/messaging-and-webhooks/connect-other-tools-with-webhooks/workflow-webhook-inputs-and-results.png)

### Start a run

```sh
curl -X POST https://app.unstoppable.ai/api/v1/webhook/workflows/<bindingId>/runs \
  -H "Authorization: Bearer cwh_..." \
  -H "Idempotency-Key: incident-4821" \
  -H "Content-Type: application/json" \
  -d '{"inputs":{"incidentUrl":"https://status.example.com/incidents/4821"}}'
```

The `Idempotency-Key` is required. Sending the same request with the same key again returns the first run instead of starting a second one, so a tool can retry safely. Use something unique to the event, such as an incident or ticket number.

The answer includes a `statusUrl`, a path on `https://app.unstoppable.ai`. Read it with the same token to follow the run from `queued` to `succeeded`, with the results under `outputs`. Add a `callbackUrl` to also receive each change as it happens.

Each workflow webhook runs one request at a time. If the workflow asks for an approval or a question, the run waits until you answer in the app. You can see recent requests and open each run from the webhook's **Manage** button. Runs also appear in **Workflows** on the **Runs** tab.

If you edit the workflow, its webhook shows **Needs review** and refuses new requests until you select **Review workflow changes** and approve the new version.

### Start a workflow that uses the browser

Version 1.36.x of the desktop app doesn't have the **Browser Actions** step. In versions after 1.36.x, a workflow with that step can post, fill in a form, or read a page on sites where you're signed in, and send back what it read. This one posts the text it receives and returns the link of the new post:

```yaml
name: Post an update
on:
  dispatch:
    inputs:
      text:
        type: string
        required: true
jobs:
  post:
    outputs:
      link: ${{ steps.publish.outputs.read_link }}
    steps:
      - id: publish
        uses: builtin/browser-actions
        with:
          sites: news.example.com
          signed_out_url: '*/login*'
          actions: |
            - type: browser.open
              url: https://news.example.com/new
            - type: browser.fill
              locator: '#text'
              text: ${{ inputs.text }}
            - type: browser.click
              locator: '#publish'
            - type: browser.read_elements
              locator: 'a.permalink'
              attributes: [href]
```

Set `text` to **Request**, return `link` as **Text**, and send:

```sh
curl -X POST https://app.unstoppable.ai/api/v1/webhook/workflows/<bindingId>/runs \
  -H "Authorization: Bearer cwh_..." \
  -H "Idempotency-Key: update-2026-12-29" \
  -H "Content-Type: application/json" \
  -d '{"inputs":{"text":"Version 2 is out"}}'
```

When `status` is `succeeded`, the link is in `outputs.link`.

- **Read the review before you allow it.** It lists the sites the workflow can use. Anyone with the token can start it, and it acts there as you. Editing the workflow, or one it calls, asks for a new review.
- **Choose where it runs.** Under **Run in**, pick a task to use that task's browser. A workflow that a Bot wrote uses that Bot's browser instead.
- **Uploads can wait for you.** When a Bot's workflow needs your approval to upload a file, `status` is `needs_approval` until you answer in the app.
- **Sign in again when asked.** If a site has signed you out, the run fails with the error code `needs_sign_in`. Sign in to that site in the same browser before you try again.
- **Check the site after any failure, including `needs_sign_in`.** A click may have gone through even though the run failed. A new `Idempotency-Key` runs every action again, so make sure the post isn't already there.

### Ideas for workflow webhooks

- **First look at an incident.** When your monitoring tool opens an incident, send its link to a triage workflow. The workflow reads the recent logs and commits and returns a `summary` and a JSON `severity`, which your incident tool posts to the on-call channel.
- **Reproduce a support ticket.** When a ticket gets a "bug" tag, an n8n flow sends the ticket number. The workflow tries to reproduce the problem in a new worktree (a separate copy of your repository on its own branch) and returns `reproduced` and a short write-up for the ticket.
- **Draft release notes on every tag.** A CI job sends the new tag name when you push it. The workflow reads the changes since the last tag and returns release notes, which the job adds to the release.
- **Research a new lead.** When a row is added to a spreadsheet, Zapier sends the company name to a workflow that runs with **No project** selected. It returns a JSON brief that Zapier writes back to your CRM.
- **Review before merge.** When a pull request opens, send its number to a review workflow that returns a score and comments. Set **When a run is already active** to **Wait in a queue** so a burst of pull requests takes turns.

Inputs come from whoever holds the token, so treat them as untrusted text in the workflow. When a `run` step uses one, pass it through `env:` and quote it, rather than writing `${{ inputs.name }}` into the script.

## Limits

- **Message webhooks:** up to 16,000 characters a message, and 20 messages a minute and 500 a day per token. An account can have 20 message tokens. Replies are kept for 24 hours.
- **Workflow webhooks:** 20 starts a minute and 500 a day per token, and one run at a time per webhook, with up to 100 waiting. An account can have 50 workflow webhooks that aren't disabled, each with up to 10 tokens. A request can wait in the queue from 1 minute to 24 hours (1 hour unless you change it). A request body and a run's results can each be up to 64 KiB. Results are kept for 24 hours after a run ends.
- **Callbacks** must be public `https` addresses. Each one carries `webhook-id`, `webhook-timestamp`, and `webhook-signature` headers. The signature is `v1,` followed by a base64 HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{body}`. Its key is the HMAC-SHA256 of the text `webhook-callback-v1` with your token as the key. Compute the same value from the raw request body, and ignore a callback that doesn't match or whose timestamp is more than five minutes old.

To stop a tool, open **Manage** and revoke its token. It stops working right away. Requests it sent that are still waiting in a workflow webhook's queue fail.

## Next steps

To run work on a timer instead of from another tool, see [Schedule recurring tasks in Work](/support/work-without-code/schedule-recurring-tasks-in-work). To choose what agents may do without asking, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode). To start work when a commit or pull request event happens in a project, use a hook instead of a webhook. See [React to code events with hooks](/support/workflows/react-to-code-events-with-hooks).
