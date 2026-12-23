import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, test } from 'vite-plus/test';
import { getGitTestEnvironmentForSubprocess } from '../../core/__tests__/helpers/git.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';
import type {
  NarrativeWalkthroughResult,
  RepositoryHistory,
  RepositoryState,
} from '../../core/types.ts';

const require = createRequire(import.meta.url);
const { readRepositoryState } = require('../git-state.cjs');
const { walkthroughKey, writeSharedWalkthrough } = require('../review-state.cjs');

const cli = resolve('bin/codiff.js');
const env = {
  ...process.env,
  CLAUDE_CODE_MESSAGING_SOCKET: undefined,
  CODEX_THREAD_ID: undefined,
  CODIFF_DESKTOP_CLI: '1',
};

async function createReview(root: string) {
  const repo = join(root, 'repo');
  await mkdir(repo);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env: getGitTestEnvironmentForSubprocess() });
  const commit = async (file: string, contents: string) => {
    await writeFile(join(repo, file), contents);
    git('add', '.');
    git('commit', '-qm', file);
  };
  git('init', '-qb', 'main');
  await commit('value.txt', 'before\n');
  return { commit, git, repo };
}

async function writeCli(path: string, source: string) {
  await writeFile(path, `#!/usr/bin/env node\n${source}`);
  await chmod(path, 0o755);
  return path;
}

async function startPanel(root: string, args: string[], environment: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [cli, '--web', ...args], {
    cwd: join(root, 'repo'),
    env: { ...env, CODIFF_CONFIG_DIR: join(root, 'config'), ...environment },
  });
  const exit = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (chunk) => (errors += chunk));
  const [url] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    exit.then(() => Promise.reject(new Error(errors))),
  ]);
  const { origin, hash } = new URL(url);
  // An unreferenced response body is cancelled, which would disconnect the panel.
  const streams: Response[] = [];
  return {
    async connect() {
      const headers = new Headers({ authorization: `Bearer ${hash.slice(1)}`, origin });
      const stream = await fetch(`${origin}/connect`, { headers, method: 'POST' });
      streams.push(stream);
      headers.set('x-codiff-client', stream.headers.get('x-codiff-client')!);
      return async <T>(name: string, ...params: unknown[]): Promise<T> => {
        const response = await fetch(`${origin}/api/${name}`, {
          body: JSON.stringify(params),
          headers,
          method: 'POST',
        });
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        return body as T;
      };
    },
    disconnect: () => streams.pop()!.body!.cancel(),
    origin,
    async [Symbol.asyncDispose]() {
      child.kill('SIGINT');
      await exit;
    },
  };
}

const question = (state: RepositoryState) => ({
  comment: {
    body: 'Explain this change',
    filePath: state.files[0].path,
    id: 'comment',
    lineNumber: 1,
    sectionId: state.files[0].sections[0].id,
    side: 'additions',
  },
  source: state.source,
});

const tour = (hunkId: string) => ({
  chapters: [
    {
      blurb: 'One change.',
      icon: 'wrench',
      id: 'c1',
      stops: [
        {
          hunkIds: [hunkId],
          id: 's1',
          importance: 'normal',
          prose: 'The value changed.',
          title: 'New value',
        },
      ],
      title: 'Value',
    },
  ],
  focus: 'Review the changed value.',
  kind: 'narrative',
  support: [],
  title: 'Mock tour',
  version: 4,
});

test.each([
  ['--web', '--share'],
  ['--web', '--inbox'],
  ['--web', '--codex-session', 'private'],
  ['--web', 'https://github.com/example/project/pull/1'],
])('rejects incompatible arguments %s %s', (...args) => {
  expect(() =>
    execFileSync(process.execPath, [cli, ...args], { env, stdio: 'pipe', timeout: 3000 }),
  ).toThrow(/--web (only supports local Git reviews|does not attach)/);
});

test('serves an authenticated local review with ordered feedback and AI requests', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { repo } = await createReview(dir.path);
  const path = join(repo, 'value.txt');
  await writeFile(path, 'only in the diff\n');
  const fakePi = await writeCli(
    join(dir.path, 'pi'),
    `const assert = require('node:assert/strict');
const prompt = require('node:fs').readFileSync(0, 'utf8');
assert(prompt.includes('only in the diff'));
console.log(JSON.stringify(prompt.includes('Explain this change') ? { reply: 'Mock answer', version: 1 } : ${JSON.stringify(tour('h1'))}));`,
  );
  const child = spawn(process.execPath, [cli, '--web', '--agent', 'pi', repo], {
    env: { ...env, CODIFF_CONFIG_DIR: join(dir.path, 'config'), CODIFF_PI_PATH: fakePi },
  });
  const exit = once(child, 'exit');
  const lines: string[] = [];
  const output = createInterface({ input: child.stdout });
  output.on('line', (line) => lines.push(line));
  try {
    const [url] = await once(output, 'line');
    const { origin, hash, hostname } = new URL(url);
    expect(hostname).toBe('127.0.0.1');
    expect(hash.length).toBeGreaterThan(32);
    const headers = new Headers({ authorization: `Bearer ${hash.slice(1)}`, origin });
    const post = (endpoint: string, args: unknown[] = [], requestHeaders = headers) =>
      fetch(origin + endpoint, {
        body: JSON.stringify(args),
        headers: requestHeaders,
        method: 'POST',
      });
    expect((await post('/connect', [], new Headers({ origin }))).status).toBe(403);
    const foreign = new Headers(headers);
    foreign.set('origin', 'https://example.com');
    expect((await post('/connect', [], foreign)).status).toBe(403);
    const stream = await post('/connect');
    expect(stream.status).toBe(200);
    expect((await post('/api/bootstrap')).status).toBe(404);
    headers.set('x-codiff-client', stream.headers.get('x-codiff-client')!);
    const call = async <T>(name: string, ...args: unknown[]): Promise<T> => {
      const result = await post(`/api/${name}`, args);
      const body = await result.json();
      expect(result.status, JSON.stringify(body)).toBe(200);
      return body as T;
    };
    for (const method of [
      'constructor',
      'saveRepositoryFile',
      'createWalkthroughCommit',
      'shareWalkthrough',
      'submitPullRequestReview',
    ]) {
      expect((await post(`/api/${method}`)).status).toBe(404);
    }
    for (const source of [{ type: 'pull-request' }, { type: 'commit', ref: '--help' }]) {
      expect(await (await post('/api/getRepositoryState', [source])).json()).toEqual({
        error: 'Choose a local revision from this review.',
      });
    }
    const state = await call<RepositoryState>('getRepositoryState');
    const file = state.files[0];
    const section = file.sections[0];
    expect(file.path).toBe('value.txt');
    const outside = { kind: section.kind, path: '../secret' };
    expect(await (await post('/api/getDiffSectionContent', [outside])).json()).toEqual({
      error: 'Invalid web review request.',
    });
    const { comment: draft } = question(state);
    expect((await post('/api/changeReviewDraft', ['other', draft.id, null, draft])).status).toBe(
      400,
    );
    // A client can lose the acknowledgement and repeat the same request.
    await call('changeReviewDraft', state.draftScope, draft.id, null, draft, 1);
    await call('changeReviewDraft', state.draftScope, draft.id, null, draft, 1);
    expect(
      (await post('/api/changeReviewDraft', [state.draftScope, draft.id, 'stale', draft, 2]))
        .status,
    ).toBe(400);
    const id = `${section.id}:h1`;
    await call('saveReviewProgress', {
      fingerprint: file.reviewFingerprint,
      hunks: [{ changed: true, id, viewed: true }],
      path: file.path,
      root: state.root,
    });
    const history = await call<RepositoryHistory>('getRepositoryHistory', 10);
    const commit = await call<RepositoryState>('getRepositoryState', {
      type: 'commit',
      ref: history.entries[0].ref,
    });
    expect(commit.savedDrafts).toEqual([]);
    const restored = await call<RepositoryState>('getRepositoryState');
    expect(restored.savedDrafts).toEqual([draft]);
    expect(restored.files[0].sharedViewedHunks).toEqual([id]);
    expect(await call('getNarrativeWalkthrough', state.source)).toMatchObject({
      status: 'ready',
      walkthrough: { title: 'Mock tour' },
    });
    expect(
      await call('askReviewAssistant', { comment: draft, source: state.source }),
    ).toMatchObject({ reply: 'Mock answer', status: 'ready' });
    expect(lines).toEqual([url]);
    const markdown = '# Review\n\nExplain this change';
    await call('sendFeedback', markdown, [{ id: draft.id, body: draft.body }]);
    expect((await call<RepositoryState>('getRepositoryState')).savedDrafts).toEqual([
      { ...draft, feedback: { body: draft.body, status: 'Sent to terminal' } },
    ]);
    await expect.poll(() => lines.length).toBe(2);
    expect(JSON.parse(lines[1])).toEqual({ markdown, type: 'feedback' });
    expect(await readFile(path, 'utf8')).toBe('only in the diff\n');
    await stream.body?.cancel();
  } finally {
    child.kill('SIGINT');
    await exit;
  }
}, 15000);

test('rejects an unknown range instead of reviewing other changes', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { commit, repo } = await createReview(dir.path);
  await commit('value.txt', 'committed\n');
  await writeFile(join(repo, 'value.txt'), 'uncommitted\n');
  for (const range of ['missing..HEAD', 'main...missing']) {
    await expect(startPanel(dir.path, [range], {})).rejects.toThrow(
      `Could not resolve range ${range}`,
    );
  }
  const review = async (...args: string[]) => {
    await using panel = await startPanel(dir.path, args, {});
    const call = await panel.connect();
    return (await call<RepositoryState>('getRepositoryState')).source;
  };
  expect(await review('HEAD~1..HEAD')).toMatchObject({ base: 'HEAD~1', head: 'HEAD' });
  expect(await review()).toEqual({ type: 'working-tree' });
}, 15_000);

test('rejects an empty walkthrough file instead of generating one', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  const walkthrough = join(dir.path, 'tour.json');
  await writeFile(walkthrough, 'null');
  await expect(startPanel(dir.path, ['--walkthrough-file', walkthrough], {})).rejects.toThrow(
    'Narrative walkthrough is not an object',
  );
});

test('sends feedback to the conversation that started the panel', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  const log = join(dir.path, 'log');
  const codex = await writeCli(
    join(dir.path, 'codex'),
    `require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`,
  );
  const socket = join(dir.path, 's');
  let received = '';
  const inbox = createServer((connection) => {
    connection.on('data', (chunk) => (received += chunk));
  }).listen(socket);
  const agents = {
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
    CODEX_THREAD_ID: 'thread',
    CODIFF_CODEX_PATH: codex,
  };
  const markdown = '- One\n- Two';
  try {
    {
      await using panel = await startPanel(dir.path, ['--agent', 'codex'], agents);
      expect(await (await panel.connect())('sendFeedback', markdown)).toBe('Queued for Codex');
    }
    expect(JSON.parse(await readFile(log, 'utf8'))).toEqual([
      'queue',
      '--thread',
      'thread',
      `--message=${markdown}`,
      '--resume',
    ]);
    expect(received).toBe('');
    {
      await using panel = await startPanel(dir.path, ['--agent', 'claude'], agents);
      expect(await (await panel.connect())('sendFeedback', markdown)).toBe(
        'Forwarded to Claude. Delivery unconfirmed.',
      );
    }
    await expect.poll(() => received.split('\n').length).toBe(3);
    expect(
      received
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { token: 'secret', type: 'auth' },
      { message: { content: markdown, role: 'user' }, type: 'user' },
    ]);
  } finally {
    inbox.close();
  }
}, 15_000);

test('a failed Codex resume leaves the message queued and surfaces the warning', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  const codex = await writeCli(
    join(dir.path, 'codex'),
    "console.error('warning: failed to resume thread');",
  );
  await using panel = await startPanel(dir.path, ['--agent', 'codex'], {
    CODEX_THREAD_ID: 'thread',
    CODIFF_CODEX_PATH: codex,
  });
  expect(await (await panel.connect())('sendFeedback', 'Try again')).toContain('Open the thread');
});

test('keeps its address between runs and moves on when it is taken', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  const origins: string[] = [];
  for (let run = 0; run < 2; run += 1) {
    await using panel = await startPanel(dir.path, [], {});
    await using other = await startPanel(dir.path, [], {});
    expect(other.origin).not.toBe(panel.origin);
    origins.push(panel.origin);
  }
  expect(origins[1]).toBe(origins[0]);
}, 15_000);

test('saves display settings where the app reads them, but not what it would run', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  const path = join(dir.path, 'config/codiff.jsonc');
  await mkdir(join(dir.path, 'config'));
  await writeFile(path, JSON.stringify({ settings: { editorCommand: 'code', interface: 'tui' } }));
  await using panel = await startPanel(dir.path, ['--agent', 'claude'], {});
  const call = await panel.connect();
  await call('saveSettings', { diffStyle: 'unified', editorCommand: 'evil' });
  expect(JSON.parse(await readFile(path, 'utf8')).settings).toMatchObject({
    agentBackend: 'codex',
    diffStyle: 'unified',
    editorCommand: 'code',
    interface: 'tui',
  });
  const reloaded = await panel.connect();
  expect(await reloaded('bootstrap')).toMatchObject({
    config: { settings: { agentBackend: 'claude', diffStyle: 'unified' } },
  });
});

test('serves only built files to the exact loopback host', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  await createReview(dir.path);
  await using panel = await startPanel(dir.path, [], {});
  const status = (path: string, host?: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      get(panel.origin, { headers: host ? { host } : {}, path }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
  const index = await (await fetch(panel.origin)).text();
  const asset = /\.(\/assets\/[\w.-]+\.js)/.exec(index)![1];
  expect(await status('/')).toBe(200);
  expect(await status(asset)).toBe(200);
  expect(await status('/assets/../../bin/codiff.js')).toBe(404);
  expect(await status('/', 'attacker.example')).toBe(403);
});

test('a reopened branch review includes new commits without replacing its walkthrough', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { commit, git } = await createReview(dir.path);
  git('switch', '-qc', 'feature');
  await commit('value.txt', 'after\n');
  const walkthrough = join(dir.path, 'tour.json');
  await writeFile(
    walkthrough,
    JSON.stringify(tour(`value.txt:${git('rev-parse', 'HEAD').toString().trim()}:h1`)),
  );
  const called = join(dir.path, 'called');
  const pi = await writeCli(
    join(dir.path, 'pi'),
    `require('node:fs').writeFileSync(${JSON.stringify(called)}, ''); process.exit(1);`,
  );
  await using panel = await startPanel(
    dir.path,
    ['--agent', 'pi', '--walkthrough-file', walkthrough, 'main'],
    { CODIFF_PI_PATH: pi },
  );
  const first = await panel.connect();
  const launched = await first<RepositoryState>('getRepositoryState');
  expect(launched.files).toHaveLength(1);
  expect(await first('getNarrativeWalkthrough', launched.source)).toMatchObject({
    status: 'ready',
    walkthrough: { title: 'Mock tour' },
  });
  await commit('later.txt', 'later\n');
  const reopened = await panel.connect();
  const state = await reopened<RepositoryState>('getRepositoryState');
  expect(state.files.map(({ path }) => path).toSorted()).toEqual(['later.txt', 'value.txt']);
  expect(await reopened('getNarrativeWalkthrough', state.source)).toMatchObject({
    reason: 'The code has changed. Ask your agent for a new walkthrough.',
    status: 'unavailable',
  });
  await expect(readFile(called)).rejects.toThrow('ENOENT');
}, 15_000);

test('reuses the walkthrough the app saved until a new one is requested', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { repo } = await createReview(dir.path);
  await writeFile(join(repo, 'value.txt'), 'after\n');
  const config = join(dir.path, 'config');
  await mkdir(config);
  const configure = (settings: Record<string, string>) =>
    writeFile(join(config, 'codiff.jsonc'), JSON.stringify({ settings }));
  const bin = join(dir.path, 'bin');
  await mkdir(bin);
  const runs = join(dir.path, 'runs');
  await writeFile(runs, '');
  await writeCli(
    join(bin, 'agy'),
    `require('node:fs').appendFileSync(${JSON.stringify(runs)}, 'x');
console.log(${JSON.stringify(
      JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', structured_output: tour('h1') },
      }),
    )});`,
  );
  const open = async (request?: { force: boolean }) => {
    await using panel = await startPanel(dir.path, ['--agent', 'agy'], {
      CODIFF_AGY_PATH: undefined,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
    });
    const call = await panel.connect();
    const state = await call<RepositoryState>('getRepositoryState');
    const result = await call<NarrativeWalkthroughResult>(
      'getNarrativeWalkthrough',
      state.source,
      request,
    );
    return [
      result.status === 'ready' ? result.walkthrough.title : result.reason,
      (await readFile(runs, 'utf8')).length,
    ];
  };

  await configure({ agyModel: 'model', agyReasoningEffort: 'high' });
  const state = await readRepositoryState(repo);
  using _env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: config });
  writeSharedWalkthrough(walkthroughKey(state, 'agy', 'model', 'high', ''), {
    ...tour(`${state.files[0].sections[0].id}:h1`),
    title: 'Saved by the app',
  });
  expect(await open()).toEqual(['Saved by the app', 0]);
  expect(await open({ force: true })).toEqual(['Mock tour', 1]);
  expect(await open()).toEqual(['Mock tour', 1]);
  await configure({ agyModel: 'model', agyReasoningEffort: 'low' });
  expect(await open()).toEqual(['Mock tour', 2]);
  await writeFile(join(repo, 'value.txt'), 'changed\n');
  expect(await open()).toEqual(['Mock tour', 3]);

  // Antigravity can change its default model, so the app never saves its walkthroughs.
  await configure({});
  expect(await open()).toEqual(['Mock tour', 4]);
  expect(await open()).toEqual(['Mock tour', 5]);
}, 30_000);

test('does not save a walkthrough written by a fallback model as the requested one', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { repo } = await createReview(dir.path);
  await writeFile(join(repo, 'value.txt'), 'after\n');
  const models = join(dir.path, 'models');
  const claude = await writeCli(
    join(dir.path, 'claude'),
    `const fs = require('node:fs');
const model = process.argv[process.argv.indexOf('--model') + 1];
const first = !fs.existsSync(${JSON.stringify(models)}) ||
  fs.readFileSync(${JSON.stringify(models)}, 'utf8').startsWith(model + ' ');
fs.appendFileSync(${JSON.stringify(models)}, model + ' ');
if (first) {
  console.error('model_not_found');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'result', structured_output: ${JSON.stringify(tour('h1'))} }));`,
  );
  await using panel = await startPanel(dir.path, ['--agent', 'claude'], {
    CODIFF_CLAUDE_PATH: claude,
  });
  const call = await panel.connect();
  const state = await call<RepositoryState>('getRepositoryState');
  for (const runs of [2, 4]) {
    expect(await call('getNarrativeWalkthrough', state.source)).toMatchObject({ status: 'ready' });
    expect((await readFile(models, 'utf8')).trim().split(' ')).toHaveLength(runs);
  }
}, 15_000);

test('finishes and saves a walkthrough after its panel closes', async () => {
  await using dir = await createTemporaryDirectory('codiff-web-');
  const { repo } = await createReview(dir.path);
  await writeFile(join(repo, 'value.txt'), 'after\n');
  const runs = join(dir.path, 'runs');
  const pi = await writeCli(
    join(dir.path, 'pi'),
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(runs)}, 'started ');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(runs)}, 'finished ');
  console.log(${JSON.stringify(JSON.stringify(tour('h1')))});
}, 500);`,
  );
  await using panel = await startPanel(dir.path, ['--agent', 'pi'], { CODIFF_PI_PATH: pi });
  const closed = await panel.connect();
  const state = await closed<RepositoryState>('getRepositoryState');
  const generation = closed('getNarrativeWalkthrough', state.source);
  await expect.poll(() => readFile(runs, 'utf8').catch(() => '')).toBe('started ');
  await panel.disconnect();
  await generation;
  const reopened = await panel.connect();
  await reopened('getRepositoryState');
  expect(await reopened('getNarrativeWalkthrough', state.source)).toMatchObject({
    status: 'ready',
  });
  expect(await readFile(runs, 'utf8')).toBe('started finished ');
}, 15_000);
