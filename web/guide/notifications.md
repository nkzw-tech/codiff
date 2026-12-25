---
description: Bring GitHub notifications into Codiff, filter them and write rules for them.
---

# Notifications

Codiff can bring your GitHub notifications into the Inbox, filter out the noise and let you reply without opening GitHub.

## Turn them on

In the desktop app, open **Settings → Notifications** and choose what to import:

- **Mentions only**
- **Participating & mentions**
- **All notifications**

Importing is off by default. It uses the account you are signed in to with `gh` on github.com and includes repositories you do not follow in Codiff.

## Handle a notification

In the desktop app, open a notification to read the conversation and reply. Your reply is posted to GitHub.

- **Done** removes the current update. The conversation comes back when something new happens.
- **Ignore conversation** hides it, including future updates, until you restore it.
- **Snooze** hides it for an hour, a day or a week.
- **Unsubscribe on GitHub** stops GitHub from notifying you about it.

Use **✓** to mark one notification as done and **✓✓** for a whole group.

In the [terminal Inbox](./inbox#in-the-terminal), press <kbd>n</kbd> to switch to notifications. Press <kbd>x</kbd> for done, <kbd>i</kbd> to ignore, <kbd>z</kbd> to snooze for an hour and <kbd>u</kbd> to restore. To reply or change the settings below, use the desktop app.

## Decide what reaches you

### Filter by organization

Under **On this device**, choose the organizations whose notifications you want on this computer. **Always include** adds exceptions. Security alerts and direct mentions are included unless you turn them off.

### Write rules in plain language

Choose **Edit rules** in the settings, or **Teach Codiff** in the menu of a conversation, and describe what you want:

```text
Ignore all notifications from jestjs/jest.
Keep direct mentions in jestjs/jest.
Move comments on merge-ready PRs in voidzero-dev/void to Your decision.
```

**Preview** shows how the rules sort your recent notifications. **Apply** saves them.

Codex sorts new notifications by these rules and receives excerpts of their messages. To keep sorting on your computer, choose **Rules only**. It understands only the sentences that **Teach Codiff** creates.

Rules never hide GitHub security alerts.

## Sync with GitHub

By default, reading a notification or marking it as done in Codiff does not change it on GitHub. Turn on **Mark as read when opened** and **Mark as done on GitHub** to keep both in sync, for example when you use Codiff on two computers.
