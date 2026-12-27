// @ts-check
const { ghApi, githubOperation, parseGitHubPullRequestUrl } = require('./pull-request.cjs');

/**
 * @typedef {import('../../core/types.ts').PullRequestDiscussion} Discussion
 * @typedef {import('../../core/types.ts').PullRequestDiscussionEntry} Entry
 * @typedef {import('../../core/types.ts').PullRequestThreadAction} ThreadAction
 * @typedef {ReturnType<typeof parseGitHubPullRequestUrl>} PR
 * @typedef {{id: string, isResolved: boolean, viewerCanResolve: boolean, viewerCanReply: boolean, comments: {nodes: Array<{databaseId:number}>}}} Thread
 * @typedef {{id:number, body?:string, user?:{login?:string, avatar_url?:string, type?:string}, created_at?:string, submitted_at?:string, html_url?:string, state?:string, path?:string, line?:number, original_line?:number, subject_type?:string, in_reply_to_id?:number, pull_request_review_id?:number}} Comment
 */

// Only the root ID is needed here. REST paginates replies independently of
// thread count and includes file-level comments and outdated lines.
/** @param {string} root @param {PR} pr @returns {Promise<{ threads: Map<number,Thread>, viewer?: string }>} */
async function readThreads(root, pr) {
  const pages = JSON.parse(
    await ghApi(root, [
      'graphql',
      '--paginate',
      '--slurp',
      '-f',
      'query=' + githubOperation('discussion-threads'),
      '-f',
      'owner=' + pr.owner,
      '-f',
      'repo=' + pr.repo,
      '-F',
      'number=' + pr.number,
    ]),
  );
  const threads = new Map();
  for (const page of pages) {
    const connection = page.data?.repository?.pullRequest?.reviewThreads;
    if (!connection || page.errors?.length) throw new Error('Could not read review threads.');
    for (const thread of connection.nodes) {
      const id = thread.comments.nodes[0]?.databaseId;
      if (id) threads.set(id, thread);
    }
  }
  return { threads, viewer: pages[0]?.data?.viewer?.login };
}

/** @param {string} root @param {string} endpoint @returns {Promise<Array<Comment>>} */
async function comments(root, endpoint) {
  const pages = JSON.parse(
    await ghApi(root, ['--paginate', '--slurp', endpoint + '?per_page=100']),
  );
  return pages.flat();
}

/** @param {Comment} c @param {string} prefix @returns {Entry} */
function entry(c, prefix) {
  return {
    id: prefix + c.id,
    body: c.body || '',
    author: {
      login: c.user?.login || 'GitHub user',
      avatarUrl: c.user?.avatar_url,
      ...(c.user?.type === 'Bot' ? { isBot: true } : {}),
    },
    submittedAt: c.submitted_at || c.created_at,
    url: c.html_url,
  };
}

/** @param {string} root @param {string} url @returns {Promise<Discussion>} */
async function readPullRequestDiscussion(root, url) {
  const pr = parseGitHubPullRequestUrl(url);
  const repo = 'repos/' + pr.owner + '/' + pr.repo;
  const pull = repo + '/pulls/' + pr.number;
  const [general, reviews, inline, threads] = await Promise.allSettled([
    comments(root, repo + '/issues/' + pr.number + '/comments'),
    comments(root, pull + '/reviews'),
    comments(root, pull + '/comments'),
    readThreads(root, pr),
  ]);
  const viewer = threads.status === 'fulfilled' ? threads.value.viewer?.toLowerCase() : undefined;
  let lastReviewedAt;
  const unavailable = [];
  /** @type {Array<Entry>} */
  const entries = [];
  if (general.status === 'fulfilled') {
    for (const c of general.value) entries.push(entry(c, 'issue:'));
  } else unavailable.push('PR comments');
  if (reviews.status === 'fulfilled') {
    // Reply-only COMMENTED records must not hide other unanswered questions.
    const inlineReviews = new Set(
      inline.status === 'fulfilled'
        ? inline.value.filter((c) => !c.in_reply_to_id).map((c) => c.pull_request_review_id)
        : [],
    );
    for (const c of reviews.value) {
      if (c.state === 'PENDING') continue;
      // Even an inline-only review with no summary establishes the viewer's cutoff.
      if (
        (c.state !== 'COMMENTED' || c.body?.trim() || inlineReviews.has(c.id)) &&
        viewer &&
        c.user?.login?.toLowerCase() === viewer &&
        c.submitted_at &&
        (!lastReviewedAt || c.submitted_at > lastReviewedAt)
      ) {
        lastReviewedAt = c.submitted_at;
      }
      const review =
        c.state === 'APPROVED'
          ? 'approved'
          : c.state === 'CHANGES_REQUESTED'
            ? 'requested changes'
            : c.state === 'DISMISSED'
              ? 'dismissed'
              : undefined;
      if (review || c.body?.trim()) entries.push({ ...entry(c, 'review:'), review });
    }
  } else unavailable.push('reviews');
  if (inline.status === 'fulfilled') {
    if (threads.status === 'rejected' && inline.value.length) unavailable.push('thread status');
    for (const c of inline.value) {
      const rootId = c.in_reply_to_id ?? c.id;
      const thread = threads.status === 'fulfilled' ? threads.value.threads.get(rootId) : undefined;
      entries.push({
        ...entry(c, 'github:'),
        inline: {
          rootId,
          threadId: thread?.id,
          resolved: !!thread?.isResolved,
          canResolve: !!thread?.viewerCanResolve,
          canReply: !!thread?.viewerCanReply,
          filePath: c.path || '',
          line: c.line ?? c.original_line ?? undefined,
          outdated: c.subject_type !== 'file' && c.line == null,
        },
      });
    }
  } else unavailable.push('inline comments');
  entries.sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));
  return { entries, lastReviewedAt, unavailable };
}

/** @param {string} root @param {ThreadAction} request */
async function actOnPullRequestThread(root, request) {
  const pr = parseGitHubPullRequestUrl(request.url);
  if (request.action === 'comment') {
    if (!request.body?.trim()) throw new Error('A comment is required.');
    await ghApi(
      root,
      [
        '-X',
        'POST',
        'repos/' + pr.owner + '/' + pr.repo + '/issues/' + pr.number + '/comments',
        '--input',
        '-',
      ],
      { body: request.body.trim() },
    );
    return;
  }
  // A node ID alone is global. Match the root to this PR before writing.
  const thread = (await readThreads(root, pr)).threads.get(request.rootId);
  if (!thread || thread.id !== request.threadId)
    throw new Error('This thread is no longer available.');
  if (request.action === 'resolve') {
    if (thread.isResolved) return;
    if (!thread.viewerCanResolve) throw new Error('You cannot resolve this thread.');
    const result = JSON.parse(
      await ghApi(root, [
        'graphql',
        '-f',
        'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}',
        '-f',
        'id=' + thread.id,
      ]),
    );
    const resolved = result.data?.resolveReviewThread?.thread;
    if (!resolved?.isResolved || resolved.id !== thread.id)
      throw new Error('GitHub did not resolve this thread.');
    return;
  }
  if (request.action !== 'reply' || !thread.viewerCanReply || !request.body?.trim())
    throw new Error('Cannot reply to this thread.');
  await ghApi(
    root,
    [
      '-X',
      'POST',
      'repos/' +
        pr.owner +
        '/' +
        pr.repo +
        '/pulls/' +
        pr.number +
        '/comments/' +
        request.rootId +
        '/replies',
      '--input',
      '-',
    ],
    { body: request.body.trim() },
  );
}

module.exports = { readPullRequestDiscussion, actOnPullRequestThread };
