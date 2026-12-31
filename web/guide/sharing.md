---
description: Upload a walkthrough to codiff.dev, who can read it and how to delete it.
---

# Share a review

Sharing uploads a [walkthrough](./walkthroughs) to codiff.dev and gives you a link that opens in any browser.

> [!IMPORTANT]
> **Shared links are public**
>
> Anyone with the link can read the code without signing in. Do not share code that has to stay private.

## Create a link

```bash
codiff --share        # Uncommitted changes or the latest commit
codiff --share HEAD   # The latest commit
codiff --share pr 75  # A pull request
```

1. Your [agent](./agents) writes the walkthrough.
2. Your browser opens codiff.dev. Sign in with GitHub and authorize the upload.
3. Codiff prints the link.

In the desktop app, select **Share walkthrough** at the end of a walkthrough of a commit, a branch or a pull request. From a conversation, use `$codiff share` or `/codiff share`.

Codiff does not upload the conversation with your agent.

## Read and discuss

Readers see the walkthrough and the diff as you do. They can sign in with GitHub to leave comments.

The link shows the change as it was when you shared it. After changing the code, share it again to get a new link.

## Delete a shared walkthrough

Open the link while you are signed in with the account that shared it and choose the delete action at the top. The link stops working immediately.
