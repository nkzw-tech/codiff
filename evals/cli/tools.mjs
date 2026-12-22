import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const reads = new Set([
  'pr list',
  'pr view',
  'pr checks',
  'pr diff',
  'run list',
  'run view',
  'issue view',
]);
const inbox = new Set([
  'list',
  'show',
  'checks',
  'status',
  'context',
  'issue',
  'threads',
  'runs',
  'run',
  'failures',
  '--help',
]);
const ghFlags = new Set(
  'repo R json jq q help limit L state s author A head H base B search S draft d label l comments c name-only patch color required branch b commit event workflow w user u status created exclude-pull-requests all a attempt job j log log-failed verbose v exit-status'.split(
    ' ',
  ),
);
// gh accepts options on either side of the endpoint. A field normally
// switches REST to POST, so only permit it with an explicit GET.
function validateApi(args, repo) {
  const fields = [];
  let endpoint;
  let get = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--slurp', '--paginate', '--help'].includes(arg)) {
      continue;
    }
    if (!arg.startsWith('-')) {
      if (endpoint) {
        throw new Error('Use one endpoint per invocation.');
      }
      endpoint = arg.replace(/^\//, '');
      continue;
    }
    const flag = arg.split('=')[0];
    const value = flag === arg ? args[++i] : arg.slice(flag.length + 1);
    if (!value || value.startsWith('-')) {
      throw new Error('Expected value for ' + flag);
    }
    if (['--jq', '-q'].includes(flag)) {
      continue;
    }
    if (['--method', '-X'].includes(flag)) {
      if (value !== 'GET') {
        throw new Error('Only GET.');
      }
      get = true;
    } else if (['--field', '--raw-field', '-f', '-F'].includes(flag)) {
      if (!/^\w+=/.test(value) || value.includes('=@')) {
        throw new Error('Only literal fields.');
      }
      fields.push(value);
    } else {
      throw new Error('Unsupported option ' + flag);
    }
  }
  const [owner, name] = repo.split('/');
  if (endpoint === 'graphql') {
    const queries = fields.filter((x) => x.startsWith('query='));
    const q = queries[0]?.slice(6) ?? '';
    const root = q.match(/^\s*(?:query[^{]*)?\{\s*repository\s*\(([^)]*)\)\s*\{/);
    const target = root?.[1].replaceAll(/\s/g, '');
    const allowed = [
      'owner:"' + owner + '",name:"' + name + '"',
      'name:"' + name + '",owner:"' + owner + '"',
    ];
    if (
      queries.length !== 1 ||
      !allowed.includes(target) ||
      /\b(?:mutation|subscription|fragment)\b|[#\\]/i.test(q)
    ) {
      throw new Error('Use one read-only repository query with literal owner/name.');
    }
    // Permit nested selections, but no other root fields or operations.
    let depth = 0;
    for (const ch of q
      .slice(root[0].length - 1)
      .replaceAll(/"[^"]*"/g, '""')
      .replaceAll(/\s/g, '')
      .slice(0, -1)) {
      if (depth === 0 && ch !== '{') {
        throw new Error('Only repository fields are allowed.');
      }
      if (ch === '{') {
        depth++;
      }
      if (ch === '}') {
        depth--;
      }
    }
    if (depth !== 0) {
      throw new Error('Incomplete repository query.');
    }
    return;
  }
  const path = endpoint?.replace('{owner}', owner).replace('{repo}', name);
  if (
    !path?.startsWith('repos/' + repo + '/') ||
    /\.\.|%2e|\\/i.test(path) ||
    (fields.length && !get)
  ) {
    throw new Error('Only GET endpoints under repos/' + repo + '/ are allowed.');
  }
}

// Pass argument vectors to a small allowlist of read commands. Never run model-written shell.
export function validate(argv, repo, arm) {
  if (
    !Array.isArray(argv) ||
    argv.length > 96 ||
    !argv.every((x) => typeof x === 'string' && !x.includes('\0')) ||
    argv.join(' ').length > 12_000
  ) {
    throw new Error('Expected an argument array.');
  }
  const [tool, cmd, ...tail] = argv;
  const [sub, ...rest] = tail;
  if (!['codiff', 'gh'].includes(tool) || (arm !== 'both' && tool !== arm)) {
    throw new Error(
      'Start argv with ' + (arm === 'both' ? 'codiff or gh' : arm) + '. GH_REPO is already set.',
    );
  }
  if (argv.some((v) => /\$ENV\b|\benv\s*(?:$|[.|[])/.test(v))) {
    throw new Error('Environment access is unavailable.');
  }
  if (tool === 'codiff') {
    if (
      cmd !== 'inbox' ||
      (sub !== undefined && !inbox.has(sub)) ||
      rest.some((s) => s.startsWith('--input'))
    ) {
      throw new Error('Only read-only codiff inbox commands are allowed.');
    }
    for (const part of rest) {
      if (
        part.includes('/') &&
        !(part === repo || part.startsWith(repo + '#') || part === '--repo=' + repo)
      ) {
        throw new Error('Outside benchmark repository.');
      }
    }
    return;
  }
  if (cmd === 'api') {
    return validateApi(tail, repo);
  }
  if (!reads.has(cmd + ' ' + sub)) {
    throw new Error(
      'Only gh pr list/view/diff/checks, issue view, run list/view or read-only api.',
    );
  }
  for (const [i, arg] of rest.entries()) {
    if (arg.startsWith('-') && !ghFlags.has(arg.split('=')[0].replace(/^--?/, ''))) {
      throw new Error('Unsupported option ' + arg.split('=')[0]);
    }
    if (/^(-R|--repo)(=|$)/.test(arg) && (arg.split('=')[1] ?? rest[i + 1]) !== repo) {
      throw new Error('Outside benchmark repository.');
    }
    if (/^https?:/.test(arg) && !arg.startsWith('https://github.com/' + repo + '/')) {
      throw new Error('Outside benchmark repository.');
    }
  }
}
async function processOutput(executable, args, options, stdin) {
  try {
    const action = exec(executable, args, {
      ...options,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    });
    if (stdin !== undefined) {
      action.child.stdin.on('error', () => {});
      action.child.stdin.end(stdin);
    }
    return { code: 0, ...(await action) };
  } catch (error) {
    return {
      code: error.code ?? 1,
      stderr: error.stderr || error.message,
      stdout: error.stdout ?? '',
    };
  }
}
export async function invoke({ argv, jq }, { arm, binary, cwd, repo }, signal) {
  const start = performance.now();
  try {
    validate(argv, repo, arm);
    if (
      jq &&
      (typeof jq !== 'string' ||
        jq.length > 3000 ||
        jq.startsWith('-') ||
        /\b(?:env|ENV|include|import|module)\b/.test(jq))
    ) {
      throw new Error('Use a local jq filter only.');
    }
    const options = {
      cwd,
      env: {
        ...process.env,
        CODIFF_CONFIG_DIR: cwd,
        GH_HOST: 'github.com',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_PAGER: 'cat',
        GH_PROMPT_DISABLED: '1',
        GH_REPO: repo,
        NO_COLOR: '1',
      },
      signal,
    };
    let { code, stderr, stdout } = await processOutput(
      argv[0] === 'codiff' ? binary : 'gh',
      argv.slice(1),
      options,
    );
    const bytes = Buffer.byteLength(stdout);
    if (jq && stdout) {
      const result = await processOutput(
        'jq',
        argv.includes('--log-failed') ||
          argv.includes('--log') ||
          argv.some((x) => x.endsWith('/logs'))
          ? ['-Rc', jq]
          : ['-c', jq],
        { cwd, env: { PATH: process.env.PATH }, signal },
        stdout,
      );
      stdout = result.stdout;
      stderr += result.stderr;
      if (result.code) {
        code = result.code;
      }
    }
    const output = (stderr + '\n' + stdout).trim();
    return {
      argv,
      bytes,
      code,
      jq,
      ms: Math.round(performance.now() - start),
      output:
        output.length > 18_000
          ? output.slice(0, 9000) +
            '\n[truncated, narrow the query or use jq]\n' +
            output.slice(-9000)
          : output,
    };
  } catch (error) {
    return { argv, bytes: 0, code: 1, jq, ms: 0, output: error.message };
  }
}
