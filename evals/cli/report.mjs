import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const count = (rows, predicate) => rows.filter(predicate).length;
const correct = (row) => row.status === 'correct';
const infra = (row) => row.status === 'infrastructure_error';

function median(values) {
  if (!values.length) {
    return '—';
  }
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(values.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

const line = (cells) => '| ' + cells.join(' | ') + ' |';

function table(header, rows) {
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

async function load(label) {
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(label)) {
    throw new Error('Invalid run label.');
  }
  const dir = resolve(import.meta.dirname, '../runs', label);
  const { cases } = await read(join(dir, 'snapshot.json'));
  const config = await read(join(dir, 'config.json'));
  const drift = await read(join(dir, 'drift.json')).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  });
  const results = join(dir, 'results');
  const names = (await readdir(results))
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));
  return {
    cases,
    config,
    drift,
    label,
    rows: await Promise.all(names.map((name) => read(join(results, name)))),
  };
}

// Count missing attempts separately from a failed answer, including runs
// interrupted before the first result for an arm or model was saved.
function missingAttempts({ cases, config, rows }) {
  const seen = new Set(rows.map(({ arm, id, model, rep }) => [model, arm, id, rep].join('/')));
  const models = config.raw ? ['raw'] : config.models.split(',');
  const arms = config.arms.split(',').filter((arm) => !config.raw || arm !== 'both');
  const ids = config.cases?.split(',') ?? cases.map(({ id }) => id);
  const missing = new Set();
  let count = 0;
  for (const id of ids) {
    for (const arm of arms) {
      for (const model of models) {
        for (let rep = 1; rep <= Number(config.repetitions); rep++) {
          if (!seen.has([model, arm, id, rep].join('/'))) {
            missing.add(id);
            count++;
          }
        }
      }
    }
  }
  return { count, missing };
}

function checkedRows(run, sections) {
  const { config, drift, label, rows } = run;
  const warn = (message) => sections.push('> **' + label + '** ' + message);
  if (config) {
    const { count, missing } = missingAttempts(run);
    if (count) {
      warn(
        'Incomplete run. Missing ' +
          count +
          (count === 1 ? ' attempt across ' : ' attempts across ') +
          [...missing].join(', ') +
          '.',
      );
    }
  }
  if (!drift) {
    warn('Evidence has not been verified. Results are provisional.');
    return rows;
  }
  const excluded = new Set(drift.changed);
  if (Object.hasOwn(drift, 'error')) {
    warn('Evidence verification failed. All attempts are excluded as infrastructure errors.');
    return rows.map((r) => ({ ...r, status: 'infrastructure_error' }));
  }
  if (excluded.size) {
    warn(
      'GitHub evidence changed for ' +
        [...excluded].join(', ') +
        '. These attempts are excluded as infrastructure errors.',
    );
  }
  return rows.map((r) => (excluded.has(r.id) ? { ...r, status: 'infrastructure_error' } : r));
}

// This diagnostic never changes the strict score or supplies a latency pair.
function facts(row, cases) {
  if (correct(row)) {
    return true;
  }
  if (
    row.status !== 'incorrect' ||
    !row.answer ||
    !row.calls.some((call) => call.code === 0 || (call.code === 8 && call.output))
  ) {
    return false;
  }
  const expected = cases.find((item) => item.id === row.id)?.expected;
  const answer = { ...row.answer };
  if (!expected || isDeepStrictEqual(answer, expected)) {
    return false;
  }
  if (row.id === 'change-scope') {
    for (const key of ['implementation', 'test']) {
      if (
        Array.isArray(answer[key]) &&
        answer[key].length === 1 &&
        typeof answer[key][0] === 'string'
      ) {
        answer[key] = answer[key][0];
      }
    }
  } else if (
    row.id === 'merge-shortlist' &&
    answer.blockers &&
    typeof answer.blockers === 'object' &&
    !Array.isArray(answer.blockers)
  ) {
    delete answer.blockers;
  }
  return isDeepStrictEqual(answer, expected);
}

function summarize({ arm, cases, label, model, rows }) {
  const valid = rows.filter((row) => !infra(row));
  const good = valid.filter(correct);
  const by = (seconds) => count(good, (row) => row.ms <= seconds * 1000);
  const mean = (get) =>
    valid.length
      ? Math.round(valid.reduce((total, row) => total + get(row), 0) / valid.length)
      : '—';
  const fallback = count(valid, ({ calls }) => calls.some((call) => call.argv?.[0] === 'gh'));
  return [
    label,
    model,
    arm,
    good.length + '/' + valid.length,
    count(valid, (r) => facts(r, cases)) + '/' + valid.length,
    by(10),
    by(30),
    by(60),
    count(rows, infra),
    median(good.map((row) => row.ms)),
    mean((row) => row.usage.input),
    mean((row) => row.usage.cached),
    mean((row) => row.usage.output),
    mean((row) => row.usage.reasoning),
    ...tools(valid),
    arm === 'both' ? fallback + '/' + valid.length : '—',
    count(valid, (row) => row.calls.length === 1),
  ];
}

function tools(rows) {
  const perAttempt = (get) =>
    median(rows.map(({ calls }) => calls.reduce((sum, c) => sum + get(c), 0)));
  return [
    perAttempt(() => 1),
    perAttempt((c) => c.ms),
    perAttempt((c) => c.bytes),
    perAttempt((c) => Buffer.byteLength(c.output)),
  ];
}

function rawSummary({ arm, label, rows }) {
  const retrieved = rows.filter((row) => row.status === 'retrieved');
  return [
    label,
    arm,
    retrieved.length + '/' + (rows.length - count(rows, infra)),
    count(rows, (row) => row.status === 'unsupported'),
    count(rows, (row) => row.status === 'error'),
    count(rows, infra),
    ...tools(retrieved),
  ];
}

// Match the exact question, expected evidence, model and repetition. Labels
// may use different captures, or only rerun a subset of a previous suite.
function paired(base, candidate) {
  const before = [];
  const after = [];
  for (const row of candidate.rows.filter(correct)) {
    const previous = base.rows.find(
      (r) => r.model === row.model && r.id === row.id && r.rep === row.rep && correct(r),
    );
    if (!previous) {
      continue;
    }
    const question = base.cases.find((c) => c.id === row.id);
    const other = candidate.cases.find((c) => c.id === row.id);
    if (
      !question ||
      question.question !== other?.question ||
      !isDeepStrictEqual(question.expected, other.expected)
    ) {
      continue;
    }
    before.push(previous.ms);
    after.push(row.ms);
  }
  return [
    candidate.model,
    base.label + '/' + base.arm,
    candidate.label + '/' + candidate.arm,
    before.length,
    median(before),
    median(after),
    median(after.map((ms, i) => ms - before[i])),
    after.filter((ms, i) => ms < before[i]).length,
  ];
}

function pairs(groups) {
  const comparisons = [];
  for (const group of groups) {
    const model = groups.filter((g) => g.model === group.model);
    const first = model.find((g) => g.arm === group.arm);
    const gh =
      model.find((g) => g.arm === 'gh' && g.label === group.label) ??
      model.find((g) => g.arm === 'gh');
    if (group.arm !== 'gh' && gh) {
      comparisons.push(paired(gh, group));
    }
    if (first !== group) {
      comparisons.push(paired(first, group));
    }
  }
  return comparisons;
}

function outcomes(groups) {
  const ids = new Set(groups.flatMap((g) => g.rows.map((r) => r.id)));
  return table(
    ['Case', ...groups.map((g) => g.label + '/' + g.arm)],
    [...ids]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => [
        id,
        ...groups.map(
          (g) =>
            g.rows
              .filter((r) => r.id === id)
              .sort((a, b) => a.rep - b.rep)
              .map((r) => r.status)
              .join(', ') || '—',
        ),
      ]),
  );
}

export function report(runs) {
  const sections = ['# CLI evaluation'];
  const groups = [];
  for (const run of runs) {
    const { cases, label } = run;
    const rows = checkedRows(run, sections);
    for (const [model, attempts] of Map.groupBy(rows, (r) => r.model)) {
      for (const [arm, values] of Map.groupBy(attempts, (r) => r.arm)) {
        groups.push({ arm, cases, label, model, rows: values });
      }
    }
  }
  const agents = groups.filter((g) => g.model !== 'raw');
  for (const group of Map.groupBy([...agents], (g) => JSON.stringify([g.label, g.arm])).values()) {
    if (group.length > 1) {
      agents.push({ ...group[0], model: 'all', rows: group.flatMap((g) => g.rows) });
    }
  }
  const raw = groups.filter((g) => g.model === 'raw');
  const retrieval = ['Calls', 'CLI ms', 'Stdout B', 'Returned B'];
  if (agents.length) {
    sections.push(
      '## Agent answers',
      'Correct requires the exact expected JSON and the required evidence. Facts additionally accepts a single path wrapped in an array for change-scope and exact merge-shortlist groups with a separate blockers object. That diagnostic does not grade the extra explanations.',
      'Deadline columns and paired latencies use strict correctness. Infrastructure errors are excluded from the denominator. Timeouts and unavailable evidence count as unsolved. Wall time is the median for correct answers.',
      table(
        [
          'Run',
          'Model',
          'Arm',
          'Correct',
          'Facts',
          '≤10s',
          '≤30s',
          '≤60s',
          'Infra',
          'Wall ms',
          'Input',
          'Cached',
          'Output',
          'Reasoning',
          ...retrieval,
          'Used gh',
          'One call',
        ],
        agents.map(summarize),
      ),
      'Token counts are means across valid attempts. Cached tokens are part of input and reasoning tokens are part of output. Used gh counts attempts in the both arm that called gh directly.',
    );
    const comparisons = pairs(agents);
    if (comparisons.length) {
      sections.push(
        '## Paired correct answers',
        'Only identical questions and expected answers with matching model and repetition qualify. Times are medians. A negative paired difference favors the candidate.',
        table(
          [
            'Model',
            'Baseline',
            'Candidate',
            'Pairs',
            'Baseline ms',
            'Candidate ms',
            'Paired Δ ms',
            'Candidate faster',
          ],
          comparisons,
        ),
      );
    }
  }
  if (raw.length) {
    // Classify both tools by the Codiff recipe for each question.
    const local = new Set(
      raw.flatMap((g) =>
        g.rows
          .filter(
            (r) =>
              r.arm === 'codiff' &&
              r.calls.length > 0 &&
              r.calls.every((c) => ['list', 'show'].includes(c.argv?.[2])),
          )
          .map((r) => r.id),
      ),
    );
    const bySource = raw.flatMap((g) =>
      [...Map.groupBy(g.rows, (r) => (local.has(r.id) ? 'Local' : 'Live'))].map(
        ([source, rows]) => {
          const retrieved = rows.filter((r) => r.status === 'retrieved');
          return [g.label, g.arm, source, retrieved.length, median(retrieved.map((r) => r.ms))];
        },
      ),
    );
    sections.push(
      '## Raw CLI retrieval',
      'Successful command execution does not measure answer correctness. Retrieval metrics cover successful recipes only.',
      table(
        ['Run', 'Arm', 'Retrieved', 'Unsupported', 'Errors', 'Infra', ...retrieval],
        raw.map(rawSummary),
      ),
      ...(local.size
        ? [
            'Both tools are grouped by whether the Codiff recipe reads the Inbox locally or requests live GitHub data.',
            table(['Run', 'Arm', 'Codiff source', 'Retrieved', 'CLI ms'], bySource),
          ]
        : []),
    );
  }
  sections.push(
    'Calls, CLI time and bytes are medians of per-attempt totals. Stdout is measured before local filtering. Returned bytes count the resulting text, including any error messages.',
  );
  for (const [model, subset] of Map.groupBy(groups, (g) => g.model)) {
    sections.push('## Case outcomes for ' + model, outcomes(subset));
  }
  return sections.join('\n\n');
}

if (import.meta.main) {
  const labels = process.argv.slice(2);
  if (!labels.length) {
    throw new Error('Usage: node evals/cli/report.mjs <label> [label ...]');
  }
  process.stdout.write(report(await Promise.all(labels.map(load))) + '\n');
}
