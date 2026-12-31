---
description: Choose when agents review pull requests, what they check and how the sandbox works.
---

# Agent reviews

The Inbox can have an agent review pull requests before you look at them. You decide how much it does.

## Choose a policy

In the desktop app, open **Settings → Automation**:

| Policy               | What happens                                                                            |
| -------------------- | --------------------------------------------------------------------------------------- |
| **Monitor**          | Codiff follows pull requests and checks. No agent runs on its own.                      |
| **Review** (default) | An agent reviews new revisions and prepares feedback for you to edit.                   |
| **Automate**         | The agent also starts a private discussion when it finds a problem or needs a decision. |

With every policy, agents never submit a review or merge a pull request.

Without the desktop app, set the policy to `monitor`, `review` or `automate` on the command line:

```bash
echo '{"automation":"monitor"}' | codiff inbox settings --input -
```

> [!WARNING]
> **Use Codex for complete reviews**
>
> Only Codex checks out the code and runs tests. Reviews by other agents are a first assessment, so their pull requests always go to **Your decision** and never to **Ready to merge** or **Needs feedback**.

## Which pull requests are reviewed

Reviews use your agent's quota, so Codiff starts carefully. **Initial reviews** decides what happens to pull requests that were already open when you followed a repository:

- **New activity only** (default) waits until a pull request is opened or updated.
- **Last 24 hours** also reviews those updated in the day before.
- **All open PRs** reviews everything that is open.

Codiff skips drafts, snoozed and removed pull requests, and those you have already approved or rejected. To review any other one, open it in the desktop app and choose **Review with** your agent, or use [`codiff inbox triage`](./cli#review).

## How a Codex review works

1. Codiff fetches the pull request and its base into temporary folders. Your own checkout is not changed.
2. Codex reads the change and the discussion, then builds and tests what is affected.
3. Codiff checks the result. A finding needs evidence and a line in the change, and a clean review needs a successful test run. Anything else goes to **Your decision**.

A review can take up to 20 minutes, and Codiff runs one at a time.

> [!WARNING]
> **Reviews run code from the pull request**
>
> Codex runs in a sandbox without internet access or your credentials. On macOS, tests can still reach services on your own computer through localhost. Choose **Monitor** for repositories whose code you do not trust.

## Give Codex your guidelines

If you have a Codex skill named `<repository>-pr-reviews`, Codiff includes it in the reviews of that repository.

## Talk about a review

Reviews run in the background and save their findings to the Inbox. Choose **Discuss** on a pull request to talk about them with your agent.

Codex keeps these discussions in one conversation for each repository. To use a conversation you already have, choose it in **Settings → Inbox** in the desktop app. Reviews use the same model and reasoning effort as that conversation.

## Review from your own conversation

You can also ask your agent for a review in the conversation you are in. This needs the [Codiff skill](./agents#install-the-codiff-skill):

```text
Re-review changed PRs here and update Codiff Inbox.
```

The agent saves its findings to the Inbox and does not post anything to GitHub.
