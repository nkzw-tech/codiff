import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { capture } from './snapshot.mjs';

// Compare answer keys, not the argv that happened to retrieve them.
// A moving branch must not change the separate, commit-pinned runs case.
export async function verify(snapshot, read) {
  const { now, repo } = snapshot;
  if (!repo || !Number.isFinite(Date.parse(now)) || !snapshot.cases?.length) {
    throw new Error('Incomplete reference snapshot');
  }
  const fresh = await capture(repo, read, snapshot);
  const byId = new Map(fresh.cases.map((item) => [item.id, item]));
  const cases = snapshot.cases.map(({ expected, id, params }) => {
    const item = byId.get(id);
    if (!item) {
      throw new Error('Unrecognized case ' + id);
    }
    const changedKeys = Object.keys(params).filter(
      (key) => !isDeepStrictEqual(params[key], item.params[key]),
    );
    const stable = !changedKeys.length && isDeepStrictEqual(expected, item.expected);
    return stable ? { id, stable } : { changedKeys, current: item.expected, expected, id, stable };
  });
  return {
    cases,
    changed: cases.filter((item) => !item.stable).map((item) => item.id),
    checkedAt: new Date().toISOString(),
    now,
    repo,
  };
}

if (import.meta.main) {
  const label = process.argv[2];
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(label ?? '')) {
    throw new Error('Usage: node evals/cli/verify.mjs <run-label>');
  }
  const dir = resolve(import.meta.dirname, '../runs', label);
  const snapshot = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  let report;
  try {
    report = await verify(snapshot);
    if (report.changed.length) {
      process.stderr.write(
        'Inconclusive due to changing evidence — ' + report.changed.join(', ') + '\n',
      );
      process.exitCode = 1;
    } else {
      process.stdout.write('Verified ' + report.cases.length + ' answers against GitHub.\n');
    }
  } catch (error) {
    report = {
      cases: [],
      changed: [],
      checkedAt: new Date().toISOString(),
      error: error.message,
      now: snapshot.now,
      repo: snapshot.repo,
    };
    process.stderr.write('Could not verify GitHub evidence. ' + error.message + '\n');
    process.exitCode = 2;
  }
  await writeFile(join(dir, 'drift.json'), JSON.stringify(report, null, 2) + '\n');
}
