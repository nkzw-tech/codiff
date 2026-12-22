import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify, isDeepStrictEqual } from 'node:util';
import { answer } from './agent.mjs';
import { capture } from './snapshot.mjs';
import { invoke } from './tools.mjs';

const {
  positionals: [label],
  values: opts,
} = parseArgs({
  allowPositionals: true,
  options: {
    arms: { default: 'gh,codiff,both', type: 'string' },
    binary: { default: 'target/release/codiff', type: 'string' },
    cases: { type: 'string' },
    models: { default: 'gpt-6.3-astra,gpt-6.2-sol', type: 'string' },
    parallel: { default: '3', type: 'string' },
    raw: { type: 'boolean' },
    repetitions: { default: '1', type: 'string' },
    seed: { type: 'string' },
    skill: { type: 'boolean' },
    snapshot: { type: 'string' },
  },
});
if (!/^[a-zA-Z0-9][\w.-]*$/.test(label ?? '')) {
  throw new Error('Provide a run label.');
}
const root = resolve(import.meta.dirname, '../..');
const dir = join(root, 'evals/runs', label);
const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
const save = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
const binary = resolve(opts.binary);
const snapshot = opts.snapshot ? await json(opts.snapshot) : await capture('voidzero-dev/void');
const { repo } = snapshot;
const models = opts.models.split(',');
const arms = opts.arms.split(',');
const count = Number(opts.repetitions);
const workers = Number(opts.parallel);
if (
  ![count, workers].every((n) => Number.isInteger(n) && n >= 1 && n <= 20) ||
  arms.some((x) => !['gh', 'codiff', 'both'].includes(x)) ||
  models.some((x) => !/^gpt-[\w.-]+$/.test(x)) ||
  repo !== 'voidzero-dev/void'
) {
  throw new Error('Invalid profile.');
}
const cases = snapshot.cases.filter((c) => !opts.cases || opts.cases.split(',').includes(c.id));
if (
  new Set(arms).size !== arms.length ||
  new Set(models).size !== models.length ||
  new Set(cases.map((c) => c.id)).size !== cases.length ||
  (opts.cases && cases.length !== opts.cases.split(',').length) ||
  (opts.raw && arms.every((a) => a === 'both')) ||
  !cases.length ||
  cases.some((c) => !/^[\w-]+$/.test(c.id))
) {
  throw new Error('No matching cases or invalid case ID.');
}
const guide = opts.skill
  ? (await readFile(join(root, 'codex/skills/codiff/SKILL.md'), 'utf8'))
      .split('## GitHub questions')[1]
      .split('## Narrative walkthroughs')[0]
      .trim()
  : '';
await mkdir(dir, { recursive: true });
const base = join(dir, 'seed');
const results = join(dir, 'results');
await mkdir(results);
await save(join(dir, 'snapshot.json'), snapshot);
const start = performance.now();
if (opts.seed) {
  await mkdir(base, { recursive: true });
  await copyFile(resolve(opts.seed, 'inbox.sqlite3'), join(base, 'inbox.sqlite3'));
} else {
  await mkdir(base);
  for (const args of [['subscribe', repo], ['sync']]) {
    await promisify(execFile)(binary, ['inbox', ...args, '--json'], {
      env: { ...process.env, CODIFF_CONFIG_DIR: base },
      maxBuffer: 32 * 1024 * 1024,
    });
  }
}
await save(join(dir, 'config.json'), {
  ...opts,
  binary,
  guide,
  repo,
  setupMs: Math.round(performance.now() - start),
  started: new Date(),
});
const tasks = [];
for (let rep = 1; rep <= count; rep++) {
  for (const [index, c] of cases.entries()) {
    for (let j = 0; j < arms.length; j++) {
      for (const model of opts.raw ? ['raw'] : models) {
        const arm = arms[(j + index + rep - 1) % arms.length];
        if (opts.raw && arm === 'both') {
          continue;
        }
        tasks.push({ arm, c, model, rep });
      }
    }
  }
}
async function run({ arm, c, model, rep }) {
  const path = join(results, [model, arm, c.id, rep, 'json'].join('.'));

  const cwd = await mkdtemp(join(tmpdir(), 'codiff-cli-'));
  try {
    await copyFile(join(base, 'inbox.sqlite3'), join(cwd, 'inbox.sqlite3'));
    const options = { arm, binary, cwd, guide: arm === 'gh' ? '' : guide, model, repo };
    let result;
    if (opts.raw) {
      const { recipe } = await import('./recipes.mjs');
      const calls = [];
      for (const argv of recipe(c, arm)) {
        calls.push(await invoke({ argv }, options));
      }
      result = {
        calls,
        ms: calls.reduce((s, x) => s + x.ms, 0),
        status: !calls.length ? 'unsupported' : calls.some((x) => x.code) ? 'error' : 'retrieved',
      };
    } else {
      result = await answer(c, options);
      if (result.status === 'answered') {
        const used = result.calls.some(
          (x) => !x.argv.includes('--help') && x.output && (x.code === 0 || x.code === 8),
        );
        const live =
          c.id !== 'live-merge' ||
          result.calls.some(
            (x) =>
              x.code === 0 &&
              !x.argv.includes('--help') &&
              (x.argv[0] === 'gh'
                ? ['pr', 'api'].includes(x.argv[1])
                : ['checks', 'context'].includes(x.argv[2])),
          );
        result.status =
          used && live && isDeepStrictEqual(result.answer, c.expected) ? 'correct' : 'incorrect';
      }
    }
    await save(path, { arm, id: c.id, model, rep, ...result });
    process.stdout.write(
      [model, arm, c.id, result.status, result.ms, result.calls.length, result.error ?? ''].join(
        ' ',
      ) + '\n',
    );
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}
await Promise.all(
  Array.from({ length: workers }, async () => {
    while (tasks.length) {
      await run(tasks.shift());
    }
  }),
);
