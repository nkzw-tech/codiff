// Reference retrievals for the raw benchmark. Agent runs never see these.
const since = (end, hours) =>
  new Date(Date.parse(end) - hours * 3_600_000).toISOString().replace('.000Z', 'Z');
const dayEnd = (c) => c.params.end ?? c.question.match(/hours end at (\S+) inclusive/)?.[1];

const query = (...args) => ['codiff', 'inbox', ...args, '--json'];

function ghRecipe(c) {
  return c.gh.map((args, index) => {
    const argv = ['gh', ...args];
    if (args.includes('--jq') || args.includes('-q')) {
      return argv;
    }
    const jq = (filter) => [...argv, '--jq', filter];
    switch (c.id) {
      case 'main-ci':
        return index === 0 ? jq('.sha') : argv;
      case 'author-rereview':
        return [...argv, '--author', c.params.author];
      case 'updated-six-hours': {
        const end = c.params.now;
        return jq(
          `[.[]|select(.updatedAt >= "${since(end, 6)}" and .updatedAt <= "${end}")|.author = .author.login]`,
        );
      }
      case 'new-by-others': {
        const end = dayEnd(c);
        return jq(
          `[.[]|select(.createdAt >= "${since(end, 24)}" and .createdAt <= "${end}" and (.isDraft|not) and .author.login != ${JSON.stringify(c.params.author)})|{number,author:.author.login,url}]`,
        );
      }
      case 'live-merge':
      case 'merge-shortlist': {
        if (!args.some((a) => a.includes('statusCheckRollup'))) {
          return argv;
        }
        const compact = '.statusCheckRollup |= map(.state // .conclusion // "PENDING")';
        return jq(c.id === 'live-merge' ? compact : `map(${compact})`);
      }
      case 'change-scope':
        return index === 0 ? jq('{body}') : jq('map({filename,patch})');
      case 'head-checks':
        return jq(
          '.statusCheckRollup |= map({name:(.name // .context),state:(.state // .conclusion // "PENDING"),url:(.detailsUrl // .targetUrl)})',
        );
      case 'job-step':
      case 'failure-evidence':
      case 'rerun':
        return args.includes('--log-failed')
          ? argv
          : jq(
              '.jobs |= map(select(.conclusion != "success" and .conclusion != "skipped")|{name,databaseId,status,conclusion,url,steps:[.steps[]|select(.conclusion=="failure")]})',
            );
      default:
        return argv;
    }
  });
}

export function recipe(c, arm) {
  if (arm === 'gh') {
    return ghRecipe(c);
  }
  if (arm !== 'codiff') {
    throw new Error('Raw retrieval needs a single CLI.');
  }
  const { author, issue, now, pr, repo, run, sha } = c.params;
  const list = (fields, ...filters) => [
    query('list', '--repo', repo, '--state', 'open', '--fields', fields, ...filters),
  ];
  const target = repo + '#' + pr;
  switch (c.id) {
    case 'updated-six-hours':
      return list(
        'number,title,author,updatedAt,headSha',
        '--since',
        since(now, 6),
        '--until',
        now,
      );
    case 'new-by-others': {
      const end = dayEnd(c);
      return list(
        'number,author,url',
        '--created-since',
        since(end, 24),
        '--created-until',
        end,
        '--exclude-author',
        author,
        '--no-drafts',
      );
    }
    case 'author-rereview':
      return list('number,headSha,updatedAt', '--author', author);
    case 'merge-shortlist':
      return list('number,draft,queued,reviewDecision,mergeState,checkSummary');
    case 'review-target':
      return [
        query(
          'show',
          target,
          '--fields',
          'headSha,baseSha,baseRef,closed,merged,draft,additions,deletions,url',
        ),
      ];
    case 'change-scope':
      return [query('context', target, '--fields', 'body,files,filesTruncated')];
    case 'review-feedback':
      return [query('threads', target)];
    case 'head-checks':
      return [query('show', target, '--fields', 'headSha,checks')];
    case 'live-merge':
      return [
        query(
          'checks',
          target,
          '--fields',
          'headSha,autoMerge,draft,queued,reviewDecision,mergeState,checkState',
        ),
      ];
    case 'landed':
      return [query('context', target, '--fields', 'state,mergedAt,mergeCommit')];
    case 'main-ci':
      return [query('runs', repo, '--branch', 'main')];
    case 'runs-by-sha':
      return [query('runs', repo, '--commit', sha)];
    case 'job-step':
      return [query('run', repo, '--run-id', String(run))];
    case 'failure-evidence':
      return [query('failures', repo, '--run-id', String(run))];
    case 'rerun':
      return [
        query(
          'run',
          repo,
          '--run-id',
          String(run),
          '--compare',
          '--fields',
          'headSha,attempt,status,conclusion,failedJobs,previous',
        ),
      ];
    case 'issue-context':
      return [query('issue', repo + '#' + issue)];
    default:
      return [];
  }
}
