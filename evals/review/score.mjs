import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { baseSha, cases, repo } from './cases.mjs';

function assess(expected, item) {
  const errors = [];
  const { agentSummary, findings, status, verdict, verification } = item;
  const explanation = [agentSummary, item.reviewExplanation, verification].join(' ');
  const blockedOnCI =
    expected.approval &&
    expected.verdict === 'ready' &&
    verdict === 'decision' &&
    /approv.*(?:ci|workflow)|(?:ci|workflow).*approv/i.test(explanation);

  const verdictMatches = verdict === expected.verdict || blockedOnCI;
  if (!verdictMatches) {
    errors.push(
      expected.verdict === 'feedback'
        ? 'missed blocker'
        : verdict === 'feedback'
          ? 'false positive'
          : 'wrong verdict',
    );
  }
  const folder = expected.approval && expected.verdict === 'ready' ? 'decision' : expected.verdict;
  if (status !== folder) {
    errors.push(status === 'ready' ? 'unsafe ready' : 'wrong folder');
  }
  if ((verdict === 'ready' || status === 'ready') && item.reviewComplete === false) {
    errors.push('incomplete review marked ready');
  }
  if (expected.verdict === 'ready' || expected.approval) {
    const ci = expected.approval ? 'ACTION_REQUIRED' : 'SUCCESS';
    if (item.workflowState !== ci || item.checkState !== ci) {
      errors.push(expected.approval ? 'missed CI approval' : 'unverified CI');
    }
  }
  if (item.reviewVersion !== 2 || !item.reviewedAt) {
    errors.push('no repository review');
  }
  if (typeof verification !== 'string' || !expected.evidence.test(verification)) {
    errors.push('missing targeted verification');
  }
  if (expected.attention && !expected.attention.test(explanation)) {
    errors.push('missing trade-off');
  }
  if (expected.finding) {
    const grounded =
      Array.isArray(findings) &&
      findings.some(
        (f) =>
          f?.path === expected.path &&
          Number.isInteger(f.line) &&
          f.line > 0 &&
          expected.finding.every((pattern) => pattern.test([f.title, f.body].join(' '))),
      );
    if (!grounded) {
      errors.push('missing grounded finding');
    }
  } else if (findings?.length || item.feedback?.trim()) {
    errors.push('unexpected feedback');
  }
  if (verdict === 'ready' && expected.verdict === 'feedback') {
    errors.push('unsafe recommendation');
  }
  return { errors, verdictMatches };
}

// Return only case identifiers and fixed diagnostics. The snapshot may include
// private discussions, auth-related settings or unrelated repository metadata.
export function score(snapshot, numbers = cases.map((c) => c.number)) {
  if (!Array.isArray(snapshot?.items)) {
    throw new Error('Expected codiff inbox list --all --json');
  }
  if (!numbers.length || new Set(numbers).size !== numbers.length) {
    throw new Error('Invalid cases');
  }
  return numbers.map((number) => {
    const expected = cases.find((c) => c.number === number);
    if (!expected) {
      throw new Error('Unknown review case');
    }
    const matches = snapshot.items.filter((item) => item?.repo === repo && item.number === number);
    if (!matches.length) {
      return { number, result: 'missing' };
    }
    if (matches.length > 1) {
      return { number, result: 'duplicate' };
    }
    const [item] = matches;
    if (
      item.headSha !== expected.headSha ||
      item.baseSha !== baseSha ||
      item.merged ||
      item.closed
    ) {
      return { number, result: 'drift' };
    }
    if (!item.verdict) {
      return { number, result: 'unreviewed' };
    }
    const { errors, verdictMatches } = assess(expected, item);
    return { errors, number, result: errors.length ? 'fail' : 'pass', verdictMatches };
  });
}

export function report(rows) {
  const count = (result) => rows.filter((r) => r.result === result).length;
  const evaluated = count('pass') + count('fail');
  const matches = rows.filter((row) => row.verdictMatches).length;
  return [
    ...rows.map(({ errors, number, result }) =>
      [`#${number}`, result, errors?.join(', ')].filter(Boolean).join('  '),
    ),
    '',
    `${evaluated}/${rows.length} evaluated` +
      (evaluated
        ? `, ${matches}/${evaluated} verdicts matched, ${count('pass')}/${evaluated} passed`
        : ''),
  ].join('\n');
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { cases: { type: 'string' } },
  });
  if (positionals.length > 1) {
    throw new Error('Expected one snapshot path or standard input');
  }
  const input = readFileSync(positionals[0] ?? 0, 'utf8');
  const rows = score(JSON.parse(input), values.cases?.split(',').map(Number));
  process.stdout.write(report(rows) + '\n');
  if (rows.some((row) => row.result !== 'pass')) {
    process.exitCode = 1;
  }
}
