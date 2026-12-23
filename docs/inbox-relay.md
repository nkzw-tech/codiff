# Codiff Inbox relay

The relay receives GitHub webhooks while your Mac is asleep. When the Inbox worker is running, it asks which of your subscriptions changed and refreshes those repositories with your local `gh` account. Periodic full syncs cover missed deliveries. A sleeping Mac runs no agent jobs until it wakes.

## Connect your Mac

1. Sign in locally with `gh auth login` if needed.
2. [Install the Codiff GitHub App](https://github.com/apps/codiff-app/installations/new). Choose **Only select repositories**. For an existing installation, accept the new read permissions and check its repository selection.
3. Run `codiff inbox connect` and open the returned link. Sign in with GitHub. Confirm the code matches the one Codiff showed on your Mac before choosing **Connect device**.
4. From a local checkout, subscribe to an individual repository and start the background worker.

```sh
codiff inbox subscribe owner/repo --path .
codiff inbox start
codiff inbox status --json
```

The worker confirms the connection on its next poll. To subscribe to another repository, repeat the subscribe command in its checkout. Each subscription uses a full `owner/repo` name. The worker can also sync directly using `codiff inbox sync`.

`codiff inbox unsubscribe owner/repo` removes a local subscription. Change the GitHub App installation to stop sending webhooks for that repository. `codiff inbox disconnect` forgets the device key and attempts remote revocation. The worker can still poll GitHub locally. Run `codiff inbox stop` to stop the background worker.

## Host a relay

Use the [separate instance instructions](../CONTRIBUTING.md#deploy-a-separate-instance) to configure the Codiff web app, its own D1 database, bucket, Worker, HTTPS origin and GitHub sign-in. Use your own GitHub App for this origin. For Inbox, enable webhooks in addition to the sharing setup.

- Set the authorization callback to `https://codiff.example.org/api/auth/callback/github` and the webhook URL to `https://codiff.example.org/api/inbox/webhook`, replacing the example host with your `PUBLIC_ORIGIN`.
- Enable SSL verification and JSON delivery. Set a random webhook secret distinct from the OAuth client secret.
- Keep read access to account email addresses and repository metadata. Grant read-only repository access to Pull requests, Issues, Checks and Commit statuses.
- Subscribe to Pull request, Pull request review, Pull request review comment, Issue comment, Check run, Check suite and Status. The handler ignores comments on ordinary issues.
- Set the same webhook secret on the Worker from the linked `web` directory with `vp exec void secret put INBOX_WEBHOOK_SECRET`. Deploy your own instance and apply the pending migrations. The bundled hourly cron removes expired delivery markers and device links.
- Install your GitHub App on the selected repositories. Check that the webhook ping succeeds in GitHub and that the installation has accepted all requested permissions.

Connect to a custom origin using the CLI.

```sh
printf '%s\n' '{"relayUrl":"https://codiff.example.org"}' | codiff inbox connect --input -
```

Disconnect first to switch servers. Plain HTTP is supported only on loopback for local testing.

For the codiff.dev production workflow, the optional `INBOX_WEBHOOK_SECRET` environment secret is copied to the Worker with Void during deployment. Omitting it leaves any existing Worker secret in place. To disable an existing relay, disable webhook delivery, remove the CI secret and delete the Worker binding with `vp exec void secret delete INBOX_WEBHOOK_SECRET`. Without that binding, relay endpoints return HTTP 503.

## Data and access

GitHub sends the complete event to the relay. The handler verifies the signature, discards the payload and stores only a delivery ID, numeric repository ID and revision timestamp. Duplicate delivery IDs are ignored. Markers are readable for 24 hours and removed by the next hourly sweep.

The relay receives the names of the repositories the device asks about. It uses the signed-in user's server-side GitHub token to recheck the account identity and repository access on every poll. The response contains only requested repository names and a cursor. The device reads PR details locally and never forwards the local `gh` token. The relay checks the App’s active installations and selected repositories separately. It caches numeric coverage hints for three minutes. This cache only determines polling frequency. Any repository without confirmed coverage falls back to local polling every three minutes, even when other subscriptions use webhooks.

Codiff stores a random device key in the local Inbox database. The browser receives its digest, and the relay links that digest to the GitHub account for 90 days. Run `codiff inbox connect` again to renew. If revocation fails while offline, the remote link expires automatically.
