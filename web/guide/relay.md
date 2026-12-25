---
description: Run your own webhook relay for the Inbox instead of the one on codiff.dev.
---

# Self-Hosting the Relay

The relay receives webhooks from GitHub and tells the [Inbox](./background-updates#get-updates-faster-with-webhooks) which repositories have changed. codiff.dev provides one, and you can run your own if you do not want to depend on it.

You need a Cloudflare account and permission to create a GitHub App. The relay is part of the Codiff website, so you deploy the whole site.

## 1. Deploy the website

Follow [Deploy a Separate Instance](https://github.com/nkzw-tech/codiff/blob/main/CONTRIBUTING.md#deploy-a-separate-instance) in the contributing guide. The steps below use `https://codiff.example.org` as its address.

## 2. Configure the GitHub App

Use your own GitHub App with these settings:

| Setting                           | Value                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Callback URL                      | `https://codiff.example.org/api/auth/callback/github`                                                         |
| Webhook URL                       | `https://codiff.example.org/api/inbox/webhook`                                                                |
| Webhook content type              | JSON, with SSL verification                                                                                   |
| Webhook secret                    | A long random value that you use nowhere else                                                                 |
| Account permissions, read-only    | Email addresses                                                                                               |
| Repository permissions, read-only | Metadata, Pull requests, Issues, Checks, Commit statuses                                                      |
| Events                            | Pull request, Pull request review, Pull request review comment, Issue comment, Check run, Check suite, Status |

Install the app on the repositories you want to follow.

## 3. Add the webhook secret

Run this in the `web` folder and enter the same secret:

```bash
vp exec void secret put INBOX_WEBHOOK_SECRET
```

Without this secret, the relay is turned off and answers with HTTP 503.

## 4. Connect Codiff

```bash
echo '{"relayUrl":"https://codiff.example.org"}' | codiff inbox connect --input -
```

If Codiff is connected to another relay, run `codiff inbox disconnect` first. The address needs HTTPS unless it is on your own computer.
