---
description: Keep the Inbox up to date while Codiff is closed, with polling or webhooks.
---

# Background updates

The Inbox can stay up to date and review pull requests while Codiff is closed.

## Turn them on

### macOS

In the desktop app, turn on **Run at login** when you set up the Inbox, or later in **Settings → General**. You can also use the command line:

```bash
codiff inbox start   # Start now and at every login
codiff inbox stop    # Stop and remove it from login
```

After updating Codiff, run `codiff inbox start` again so the background process uses the new version.

### Linux and Windows

Keep this command running after you have enabled the Inbox:

```bash
codiff inbox daemon
```

## How often Codiff checks

Codiff asks GitHub about each repository every three minutes. It checks notifications about once a minute, or less often when GitHub asks for it.

To update immediately, refresh the Inbox or run `codiff inbox sync`. In the terminal Inbox, press <kbd>r</kbd>.

## Get updates faster with webhooks

With webhooks, GitHub tells Codiff about a change as soon as it happens. This is optional and needs permission to install a GitHub App on the repository.

1. [Install the Codiff GitHub App](https://github.com/apps/codiff-app/installations/new) and choose **Only select repositories**.
2. Run `codiff inbox connect`, or open **GitHub webhooks** in **Settings → Inbox** in the desktop app.
3. Sign in with GitHub in your browser, check that the code matches the one in Codiff and choose **Connect device**.

The connection lasts 90 days. Run `codiff inbox connect` again to renew it and `codiff inbox disconnect` to remove it.

Hover over the icon beside a repository in **Settings → Inbox** to see whether it uses webhooks.

<details>
<summary>What codiff.dev receives</summary>

GitHub sends each event to codiff.dev, which keeps only an ID, the number of the repository and a time, for about a day. When Codiff asks for updates, it sends the names of the repositories you follow, and codiff.dev checks with your GitHub sign-in that you can access them.

Your computer reads the pull requests directly from GitHub with your own `gh` login, which is never sent to codiff.dev. You can also [host this service yourself](./relay).

</details>

## Check that it works

```bash
codiff inbox status --json
```

The output lists recent jobs and any errors. In the desktop app, open **Activity** in the top right. In the terminal Inbox, press <kbd>Shift</kbd> + <kbd>J</kbd>.
