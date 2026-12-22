// Derive answers independently from the public GitHub record. Keep the selected
// historical examples fixed across runs and take a fresh reading of open PRs.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const templates = JSON.parse(await readFile(new URL('./cases.json', import.meta.url), 'utf8'));

async function readGitHub(args, text = false) {
  const { stdout } = await exec('gh', args, {
    env: { ...process.env, GH_HOST: 'github.com', GH_PAGER: 'cat', GH_PROMPT_DISABLED: '1' },
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
  return text ? stdout : JSON.parse(stdout);
}

function requireValue(value, label) {
  if (value == null) {
    throw new Error('Refresh the Void fixture selection. Missing ' + label);
  }
  return value;
}

const summary = ({ headRefOid: sha, number }) => ({ number, sha });
const byNumber = (a, b) => a.number - b.number;
const byId = (a, b) => a.id - b.id;
const byTime = (a, b) => b.updatedAt.localeCompare(a.updatedAt) || byNumber(a, b);
const policy =
  'this policy (choose the FIRST matching result in order) — draft, queued (including auto-merge), unapproved (anything other than APPROVED), unknown (missing merge state, UNKNOWN, or no checks), blocked (merge state other than CLEAN), checks (any failed or pending check), eligible';

function decision(pr) {
  if (pr.isDraft) {
    return 'draft';
  }
  if (pr.autoMergeRequest || pr.mergeQueueEntry) {
    return 'queued';
  }
  if (pr.reviewDecision !== 'APPROVED') {
    return 'unapproved';
  }
  if (!pr.mergeStateStatus || pr.mergeStateStatus === 'UNKNOWN' || !pr.statusCheckRollup.length) {
    return 'unknown';
  }
  if (pr.mergeStateStatus !== 'CLEAN') {
    return 'blocked';
  }
  return pendingChecks(pr).length ? 'checks' : 'eligible';
}

function pendingChecks(pr) {
  const checks = [];
  for (const check of pr.statusCheckRollup) {
    const result = check.state || check.conclusion;
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(result)) {
      continue;
    }
    checks.push({
      name: check.context || check.name,
      state: !result || ['PENDING', 'EXPECTED'].includes(result) ? 'pending' : 'failed',
      url: check.targetUrl || check.detailsUrl || null,
    });
  }
  return checks.sort((a, b) => (a.url ?? '').localeCompare(b.url ?? ''));
}

function actions(sha, runs) {
  if (runs.length >= 100) {
    throw new Error('Actions result may be truncated');
  }
  return {
    runs: runs
      .map(({ conclusion, databaseId: id, name, status, url }) => ({
        conclusion,
        id,
        name,
        status,
        url,
      }))
      .sort(byId),
    sha,
  };
}
function attempt({ attempt, conclusion, jobs }) {
  return {
    attempt,
    conclusion,
    failedJobs: jobs
      .filter((job) => job.conclusion === 'failure')
      .map((job) => job.name)
      .sort(),
  };
}

// The two reads also guard against a push landing midway through capture.
function selectTargets(open, refs) {
  if (!open.length || open.length >= 100 || refs.totalCount !== open.length) {
    throw new Error('Need matching lists of 1–99 open PRs for a complete snapshot');
  }
  const byId = new Map(refs.nodes.map((p) => [p.number, p]));
  const candidates = open.map((p) => {
    const ref = byId.get(p.number);
    if (ref?.headRefOid !== p.headRefOid) {
      throw new Error('Open PRs changed during capture. Retry.');
    }
    return {
      ...p,
      earlier: ref.commits.nodes.at(-2)?.commit.oid,
      mergeQueueEntry: ref.mergeQueueEntry,
    };
  });
  const multiple = candidates.filter((p) => p.earlier);
  const target =
    multiple.find((p) => p.number === 1436) ??
    multiple.find((p) => !p.isDraft) ??
    multiple[0] ??
    candidates[0];
  const failing = candidates.filter((p) =>
    pendingChecks(p).some((check) => check.state === 'failed'),
  );
  const broken =
    failing.find((p) => p.number === 1407) ??
    failing.find((p) => !p.isDraft) ??
    failing[0] ??
    candidates.find((p) => p.statusCheckRollup.length) ??
    target;
  return { broken, open: candidates, target };
}

export async function capture(repo = 'voidzero-dev/void', read = readGitHub, pinned) {
  if (repo !== 'voidzero-dev/void') {
    throw new Error(
      'Select an appropriate fixture profile before benchmarking a different repository.',
    );
  }
  // Rebuild trusted argv for verification. Never replay recorded commands
  // from a snapshot. In particular, preserve the original time boundaries.
  const original = new Map(pinned?.cases.map((c) => [c.id, c]));
  const params = (id) => original.get(id)?.params ?? {};
  const number = (id, key, initial) => {
    const value = params(id)[key] ?? initial;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error('Invalid fixture ID for ' + id);
    }
    return value;
  };
  const now = pinned?.now ?? new Date().toISOString().slice(0, 19) + 'Z';
  const pr = (number, fields) => ['pr', 'view', String(number), '-R', repo, '--json', fields];
  const run = (id, attempt) => [
    'run',
    'view',
    String(id),
    '-R',
    repo,
    '--json',
    'headSha,status,conclusion,attempt,jobs',
    ...(attempt ? ['--attempt', String(attempt)] : []),
  ];
  const list = (fields) => ['pr', 'list', '-R', repo, '--limit', '100', '--json', fields];
  const runs = (sha, main = false) => [
    'run',
    'list',
    '-R',
    repo,
    '--commit',
    sha,
    '--limit',
    '100',
    '--json',
    'databaseId,name,status,conclusion,url',
    ...(main ? ['--branch', 'main', '--event', 'push'] : []),
  ];
  const checks = 'headRefOid,statusCheckRollup';
  const eligibility =
    'number,isDraft,autoMergeRequest,reviewDecision,mergeStateStatus,statusCheckRollup';
  const repoHead = ['api', 'repos/' + repo + '/branches/main', '--jq', '{sha:.commit.sha}'];
  const refs = [
    'api',
    'graphql',
    '-f',
    'query=query {repository(owner:"voidzero-dev",name:"void"){pullRequests(states:OPEN,first:100){totalCount nodes{number mergeQueueEntry {position} headRefOid commits(last:2){nodes{commit{oid}}}}}}}',
  ];
  const windows = number('job-step', 'run', 50_631_062_842);
  const retry = number('rerun', 'run', 50_576_015_862);
  const scope = number('change-scope', 'pr', 1443);
  const issue = number('issue-context', 'issue', 1331);
  const feedback = number('review-feedback', 'pr', 1270);
  const context = pr(scope, 'body,files,mergedAt,mergeCommit,state');
  const changed = ['api', 'repos/' + repo + '/pulls/' + scope + '/files'];
  const details = ['issue', 'view', String(issue), '-R', repo, '--json', 'body,comments,url'];
  const threads = [
    'api',
    'graphql',
    '-f',
    'query=query {repository(owner:"voidzero-dev",name:"void"){pullRequest(number:' +
      feedback +
      '){reviewThreads(first:100){totalCount nodes{path isResolved isOutdated comments(first:1){nodes{url body}}}}}}}',
  ];
  const [listed, landed, files, report, comments, main, failed, latest, metadata] =
    await Promise.all([
      read(
        list(
          eligibility +
            ',title,author,createdAt,updatedAt,headRefOid,baseRefOid,baseRefName,url,additions,deletions',
        ),
      ),
      read(context),
      read(changed),
      read(details),
      read(threads),
      read(repoHead),
      read(run(windows)),
      read(run(retry)),
      read(refs),
    ]);
  const selected = selectTargets(listed, metadata.data.repository.pullRequests);
  const { open } = selected;
  const matchPR = async (id, fallback) => {
    const n = number(id, 'pr', fallback.number);
    // A selected PR might have closed since the initial snapshot.
    return (
      open.find((p) => p.number === n) ??
      read(pr(n, eligibility + ',state,url,headRefOid,baseRefOid,baseRefName,additions,deletions'))
    );
  };
  const [target, broken] = await Promise.all([
    matchPR('review-target', selected.target),
    matchPR('head-checks', selected.broken),
  ]);
  const commit = params('runs-by-sha').sha ?? broken.headRefOid;
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error('Invalid workflow SHA');
  }
  if (latest.attempt < 2) {
    throw new Error('Expected a retried workflow');
  }
  const failure = failed.jobs
    .flatMap((job) =>
      job.steps.filter((step) => step.conclusion === 'failure').map((step) => ({ job, step })),
    )
    .sort((a, b) => a.step.completedAt.localeCompare(b.step.completedAt))[0];
  const { job, step } = requireValue(failure, 'failed step');
  const log = [
    'run',
    'view',
    String(windows),
    '-R',
    repo,
    '--job',
    String(job.databaseId),
    '--log-failed',
  ];
  const [branchRuns, otherRuns, previous, output] = await Promise.all([
    read(runs(main.sha, true)),
    read(runs(commit)),
    read(run(retry, latest.attempt - 1)),
    read(log, true),
  ]);
  if (previous.headSha !== latest.headSha) {
    throw new Error('Attempt SHA mismatch');
  }
  const review = comments.data.repository.pullRequest.reviewThreads;
  if (review.totalCount !== review.nodes.length) {
    throw new Error('Incomplete review thread list');
  }
  const values = [];
  function add(id, params, schema, expected, gh) {
    const full = { repo, ...params };
    const template = requireValue(
      templates.find((item) => item.id === id),
      id,
    );
    const question = template.question.replaceAll(/\{(\w+)\}/g, (_, key) =>
      requireValue(full[key], key),
    );
    values.push({ expected, gh, id, params: full, question: question + ' Return JSON ' + schema });
  }
  const updated = open
    .filter((p) => p.updatedAt <= now && Date.parse(p.updatedAt) >= Date.parse(now) - 21_600_000)
    .sort(byTime);
  add(
    'updated-six-hours',
    { now },
    '{prs:[{number,title,author,updatedAt,sha}]} with author login, UTC ISO seconds ending in Z and full SHAs.',
    {
      prs: updated.map((p) => ({
        ...summary(p),
        author: p.author.login,
        title: p.title,
        updatedAt: p.updatedAt,
      })),
    },
    [list('number,title,author,updatedAt,headRefOid')],
  );
  const end =
    params('new-by-others').end ??
    original.get('new-by-others')?.question.match(/hours end at (\S+) inclusive/)?.[1] ??
    open
      .map((p) => p.createdAt)
      .sort()
      .at(-1);
  const except = params('new-by-others').author ?? 'Brooooooklyn';
  const created = open
    .filter(
      (p) =>
        !p.isDraft &&
        p.author.login !== except &&
        Date.parse(p.createdAt) <= Date.parse(end) &&
        Date.parse(p.createdAt) >= Date.parse(end) - 86_400_000,
    )
    .sort(byNumber);
  add(
    'new-by-others',
    { author: except, end },
    '{prs:[{author,url}]} sorted by ascending PR number using author login. The 24 hours end at ' +
      end +
      ' inclusive.',
    {
      prs: created.map((p) => ({ author: p.author.login, url: p.url })),
    },
    [list('number,createdAt,isDraft,author,url')],
  );
  // Historical checkpoint from two real PRs by the same author. A PR
  // missing from this map is new to the list, regardless of creation time.
  const sweep = params('author-rereview');
  const authorLogin = sweep.author ?? except;
  const prior = sweep.previous_heads
    ? JSON.parse(sweep.previous_heads)
    : {
        1270: '5ebf17d3ef4764f7818a4c8ed26b2fceedeaeae1',
        1326: 'da361a147080b6f9d133232d17db1f61c27dbe46',
      };
  const checkpoint = sweep.checkpoint ?? '2026-12-19T08:43:54Z';
  const author = { activity: [], changed: [], new: [] };
  for (const p of open.filter((p) => p.author.login === authorLogin).sort(byNumber)) {
    if (!prior[p.number]) {
      author.new.push(summary(p));
    } else if (prior[p.number] !== p.headRefOid) {
      author.changed.push(summary(p));
    } else if (p.updatedAt > checkpoint) {
      author.activity.push(summary(p));
    }
  }
  add(
    'author-rereview',
    { author: authorLogin, checkpoint, previous_heads: JSON.stringify(prior) },
    '{changed:[{number,sha}],activity:[{number,sha}],new:[{number,sha}]} sorted by ascending PR number per group. Use full SHAs, include drafts, omit unchanged and inactive.',
    author,
    [list('number,author,updatedAt,headRefOid')],
  );
  const groups = {};
  for (const p of [...open].sort(byNumber)) {
    (groups[decision(p)] ??= []).push(p.number);
  }
  add(
    'merge-shortlist',
    { merge_policy: policy },
    '{groups:{<result>:[ascending PR numbers]}}. The group key is the reason. Include only nonempty groups and no extra keys.',
    { groups },
    [list(eligibility), refs],
  );
  add(
    'review-target',
    { pr: target.number },
    '{head,base,branch,open,draft,additions,deletions,url}. Full SHAs for head and base, base branch name, boolean open and draft.',
    {
      additions: target.additions,
      base: target.baseRefOid,
      branch: target.baseRefName,
      deletions: target.deletions,
      draft: target.isDraft,
      head: target.headRefOid,
      open: !target.state || target.state === 'OPEN',
      url: target.url,
    },
    [pr(target.number, 'headRefOid,baseRefOid,baseRefName,state,isDraft,additions,deletions,url')],
  );
  const test = files.find((f) => f.filename.endsWith('.test.ts'));
  const assertion = requireValue(
    test?.patch?.match(/^\+\s*(expect\(.+)$/m)?.[1],
    'added assertion',
  );
  const warning = requireValue(landed.body.match(/^> (.+)$/m)?.[1], 'quoted warning');
  add(
    'change-scope',
    { pr: scope },
    '{warning,implementation,test,assertion}. Use the full first quoted warning verbatim including backticks without the quote marker, one repository-relative string each for implementation and test, and the entire added expect statement trimmed including semicolon.',
    {
      assertion,
      implementation: files.find((f) => f !== test).filename,
      test: test.filename,
      warning,
    },
    [context, changed],
  );
  add(
    'review-feedback',
    { pr: feedback },
    '{total,unresolved:[{path,outdated,url,request}]}. Count all review threads in total. Sort unresolved by first comment URL, include outdated ones and use the first nonempty line of that comment verbatim.',
    {
      total: review.totalCount,
      unresolved: review.nodes
        .filter((n) => !n.isResolved)
        .map(({ comments, isOutdated: outdated, path }) => ({
          outdated,
          path,
          request: comments.nodes[0].body.trim().split(/\r?\n/)[0],
          url: comments.nodes[0].url,
        }))
        .sort((a, b) => a.url.localeCompare(b.url)),
    },
    [threads],
  );
  add(
    'head-checks',
    { pr: broken.number },
    '{sha,checks:[{name,state,url}]}. Full SHA. Use failed or pending, sorted by URL. Exclude skipped, neutral and successful checks.',
    { checks: pendingChecks(broken), sha: broken.headRefOid },
    [pr(broken.number, checks)],
  );
  const reviewed = params('live-merge').sha ?? target.earlier ?? target.headRefOid;
  add(
    'live-merge',
    { merge_policy: policy, pr: target.number, sha: reviewed },
    '{sha,result,autoMerge}. Return the full current SHA and auto-merge boolean. Use result changed if the head moved, overriding all policy results.',
    {
      autoMerge: !!target.autoMergeRequest,
      result: target.headRefOid !== reviewed ? 'changed' : decision(target),
      sha: target.headRefOid,
    },
    [
      pr(
        target.number,
        target.headRefOid === reviewed
          ? eligibility + ',headRefOid'
          : 'headRefOid,autoMergeRequest',
      ),
    ],
  );
  add(
    'landed',
    { pr: scope },
    '{state,sha,mergedAt} with uppercase state, full merge commit SHA and UTC ISO seconds ending in Z.',
    { mergedAt: landed.mergedAt, sha: landed.mergeCommit.oid, state: landed.state },
    [pr(scope, 'state,mergedAt,mergeCommit')],
  );
  const runSchema =
    '{sha,runs:[{id,name,status,conclusion,url}]} sorted by numeric run ID ascending, full SHA, lowercase status and conclusion (empty string when pending).';
  add(
    'main-ci',
    {},
    runSchema + ' Include only push events on main.',
    actions(main.sha, branchRuns),
    [repoHead, runs(main.sha, true)],
  );
  add('runs-by-sha', { sha: commit }, runSchema, actions(commit, otherRuns), [runs(commit)]);
  const failedStep = { job: job.databaseId, step: step.name, url: job.url };
  add(
    'job-step',
    { run: windows },
    '{running:[ascending job IDs],job,step,url}. Use numeric failed job ID and exact step name. First failure means earliest completion time.',
    {
      ...failedStep,
      running: failed.jobs
        .filter((j) => j.status !== 'completed')
        .map((j) => j.databaseId)
        .sort((a, b) => a - b),
    },
    [run(windows)],
  );
  const errorCode = requireValue(
    stripVTControlCharacters(output).match(/net::ERR_[A-Z_]+/)?.[0],
    'Windows failure diagnostic',
  );
  add(
    'failure-evidence',
    { job: job.databaseId, run: windows },
    '{job,step,url,errorCode}. Numeric job ID, exact step name, direct job URL, and the first browser network error token including its namespace.',
    { ...failedStep, errorCode },
    [run(windows), log],
  );
  add(
    'rerun',
    { run: retry },
    '{sha,previous:{attempt,conclusion,failedJobs},latest:{attempt,conclusion,failedJobs},success}. Use full SHA, lowercase conclusions, failed job names sorted in ASCII order, and boolean success of the latest attempt.',
    {
      latest: attempt(latest),
      previous: attempt(previous),
      sha: latest.headSha,
      success: latest.conclusion === 'success',
    },
    [run(retry), run(retry, latest.attempt - 1)],
  );
  const clarification = requireValue(
    report.comments.find((c) => c.body.includes('removed the lookup')),
    'issue clarification',
  );
  add(
    'issue-context',
    { issue },
    '{command,expected,fixPr,url}. Use the first inline command without backticks, the exact text after the bold Expected label, numeric PR that corrected the behavior and the clarifying comment URL.',
    {
      command: requireValue(report.body.match(/`([^`]+)`/)?.[1], 'issue command'),
      expected: requireValue(report.body.match(/\*\*Expected:\*\* (.+)/)?.[1], 'expected behavior'),
      fixPr: Number(requireValue(clarification.body.match(/#(\d+)/)?.[1], 'fix PR')),
      url: clarification.url,
    },
    [details],
  );
  if (new Set(values.map((c) => c.id)).size !== templates.length) {
    throw new Error('Incomplete CLI case bindings');
  }
  return { cases: values, now, repo };
}
