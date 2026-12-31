---
description: Review in a browser with codiff --web and send your comments to the agent.
---

# In the browser

`codiff --web` opens a review in a browser. Use it beside the chat in apps with a built-in browser, such as Codex and Claude, and send your comments to the agent without copying them. It works like the desktop app, but only for local changes.

## Open the panel

Install the [Codiff skill](./agents#install-the-codiff-skill) first. Then ask your agent to open the Codiff web panel. In Codex, you can type `$codiff web`, and in Claude Code `/codiff web`.

The agent writes a walkthrough of the change and opens it in the app's built-in browser. If the app does not have one, the agent gives you a URL to open in your own.

## Send feedback

1. Click the button beside a line and write a comment.
2. Click **Send** at the top. Your new and edited comments go to the agent, together with the code they are about.
3. When the agent has changed the code, refresh the review from the banner at the top and check the result.

> [!NOTE]
> **Using another agent?**
>
> Codex and Claude Code receive your comments as a message. With other agents, tell them that you sent feedback.

## Open it yourself

You do not need an agent to use the panel. Start it and open the printed URL in any browser:

```bash
codiff --web           # Uncommitted changes
codiff --web main      # The current branch compared with main
codiff --web -w HEAD   # With a walkthrough
```

Keep the command running while you review.

## Review code on another machine

If your code is on a server, connect to it with this command and start the panel there:

```bash
ssh -L 26343:127.0.0.1:26343 user@server
codiff --web
```

Open the printed URL in the browser on your own computer. If the URL has a different port, connect again with that number.
