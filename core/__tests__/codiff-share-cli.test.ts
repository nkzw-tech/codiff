import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import {
  bindDisposableHttpServer,
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from './helpers/resources.ts';

const require = createRequire(import.meta.url);
const { readRepositoryState } = require('../../electron/git-state.cjs') as {
  readRepositoryState: (
    path: string,
    source?: { ref: string; type: 'commit' },
  ) => Promise<{
    files: ReadonlyArray<{
      path: string;
      sections: ReadonlyArray<{ id: string; patch: string }>;
    }>;
  }>;
};
const { getSectionWalkthroughHunks } = require('../lib/narrative-walkthrough-diff.cjs') as {
  getSectionWalkthroughHunks: (
    file: { path: string },
    section: { id: string; patch: string },
  ) => ReadonlyArray<{ id: string }>;
};
const execFileAsync = promisify(execFile);

type UploadedBody = {
  snapshot: {
    kind: string;
    repository: {
      root: string;
      source: { ref?: string; type: string };
      title?: string;
    };
    version: number;
    walkthrough: {
      agent: string;
      title: string;
      version: number;
    };
  };
  uploader: {
    email: string;
    name: string;
  };
};

const git = (repositoryPath: string, args: ReadonlyArray<string>) =>
  execFileAsync('git', ['-c', 'commit.gpgsign=false', '-C', repositoryPath, ...args], {
    encoding: 'utf8',
  });

test('headless share uploads the canonical snapshot and prints its URL', async () => {
  await using directory = await createTemporaryDirectory('codiff-headless-share-');
  const repositoryPath = join(directory.path, 'repo');
  const walkthroughFile = join(directory.path, 'walkthrough.json');
  let uploadedBody: UploadedBody | null = null;
  let uploadHeaders: Record<string, string | Array<string> | undefined> = {};

  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (request.method === 'POST' && request.url === '/api/upload-intents') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          claimUrl: `${origin}/connect/CODE?secret=secret`,
          code: 'CODE',
          pollUrl: `${origin}/api/upload-intents/CODE?secret=secret`,
          secret: 'secret',
          status: 'claimed',
        }),
      );
      return;
    }

    if (request.method === 'POST' && request.url === '/api/uploads') {
      const chunks: Array<Buffer> = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        uploadedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as UploadedBody;
        uploadHeaders = request.headers;
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            status: 'uploaded',
            url: `${origin}/w/shared-walkthrough`,
          }),
        );
      });
      return;
    }

    response.statusCode = 404;
    response.end();
  });

  await mkdir(repositoryPath);
  await git(repositoryPath, ['init']);
  await git(repositoryPath, ['config', 'user.email', 'author@cloudflare.com']);
  await git(repositoryPath, ['config', 'user.name', 'Cloudflare Author']);
  await writeFile(join(repositoryPath, 'example.txt'), 'before\n');
  await git(repositoryPath, ['add', 'example.txt']);
  await git(repositoryPath, ['commit', '-m', 'Initial commit']);
  await writeFile(join(repositoryPath, 'example.txt'), 'after\n');

  const state = await readRepositoryState(repositoryPath);
  const file = state.files[0];
  const hunk = getSectionWalkthroughHunks(file, file.sections[0])[0];
  await writeFile(
    walkthroughFile,
    JSON.stringify({
      chapters: [
        {
          blurb: 'Review the behavior change.',
          icon: 'wrench',
          id: 'change',
          stops: [
            {
              hunkIds: [hunk.id],
              id: 's1',
              importance: 'normal',
              prose: 'The file now contains the updated value.',
            },
          ],
          title: 'Change',
        },
      ],
      focus: 'Update the example value.',
      kind: 'narrative',
      title: 'Example update',
      version: 4,
    }),
  );

  await using _server = await bindDisposableHttpServer(server);
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { stdout } = await execFileAsync(
    process.execPath,
    [resolve('bin/share-codiff.mjs'), '--file', walkthroughFile, repositoryPath],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODIFF_SHARE_SERVER_URL: origin,
        HOME: join(directory.path, 'home'),
      },
    },
  );

  const body = uploadedBody as unknown as UploadedBody;
  expect(stdout.trim()).toBe(`${origin}/w/shared-walkthrough`);
  expect(uploadHeaders.authorization).toBe('Bearer secret');
  expect(uploadHeaders['x-codiff-upload-code']).toBe('CODE');
  expect(body.uploader).toMatchObject({
    email: 'author@cloudflare.com',
    name: 'Cloudflare Author',
  });
  expect(body.snapshot).toMatchObject({
    kind: 'codiff-walkthrough-share',
    repository: {
      root: await realpath(repositoryPath),
      source: { type: 'working-tree' },
    },
    version: 1,
    walkthrough: {
      agent: 'codex',
      title: 'Example update',
      version: 4,
    },
  });
});

type PlanSnapshot = {
  document: { content: string; name: string; title: string };
  kind: string;
  review: { threads: ReadonlyArray<unknown>; version: number };
  source?: { agent?: string; sessionId?: string };
  version: number;
};
type PlanUploadedBody =
  | PlanSnapshot
  | { snapshot: PlanSnapshot; uploader: { email?: string; name: string } };

const createPlanShareServer = (onUpload: (body: PlanUploadedBody) => void) => {
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (request.method === 'POST' && request.url === '/api/upload-intents') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          claimUrl: `${origin}/connect/CODE?secret=secret`,
          code: 'CODE',
          pollUrl: `${origin}/api/upload-intents/CODE?secret=secret`,
          secret: 'secret',
          status: 'claimed',
        }),
      );
      return;
    }

    if (request.method === 'POST' && request.url === '/api/uploads') {
      const chunks: Array<Buffer> = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        onUpload(JSON.parse(Buffer.concat(chunks).toString('utf8')) as PlanUploadedBody);
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            status: 'uploaded',
            url: `${origin}/p/shared-plan`,
          }),
        );
      });
      return;
    }

    response.statusCode = 404;
    response.end();
  });
  return bindDisposableHttpServer(server);
};

test('headless plan share works outside Git without invoking it', async () => {
  await using directory = await createTemporaryDirectory('codiff-headless-plan-share-');
  const fakeBin = join(directory.path, 'bin');
  const gitMarker = join(directory.path, 'git-invoked');
  const planFile = join(directory.path, 'plan.md');
  let uploadedBody: PlanUploadedBody | null = null;

  await mkdir(fakeBin);
  await writeFile(join(fakeBin, 'git'), `#!/bin/sh\nprintf invoked > "${gitMarker}"\nexit 99\n`);
  await chmod(join(fakeBin, 'git'), 0o755);
  await writeFile(planFile, '# Ship plan sharing\n\nKeep walkthroughs stable.\n');
  await using server = await createPlanShareServer((body) => {
    uploadedBody = body;
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      resolve('bin/share-codiff.mjs'),
      '--plan',
      planFile,
      '--agent',
      'codex',
      '--codex-session',
      'thread-id',
    ],
    {
      cwd: directory.path,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODIFF_SHARE_SERVER_URL: origin,
        HOME: join(directory.path, 'home'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      },
    },
  );

  const body = uploadedBody as PlanUploadedBody | null;
  const snapshot = body && 'snapshot' in body ? body.snapshot : body;
  expect(stdout.trim()).toBe(`${origin}/p/shared-plan`);
  expect(body && 'uploader' in body ? body.uploader : undefined).toBeUndefined();
  expect(await readFile(gitMarker, 'utf8').catch(() => null)).toBeNull();
  expect(snapshot).toMatchObject({
    document: {
      content: '# Ship plan sharing\n\nKeep walkthroughs stable.\n',
      name: 'plan.md',
      title: 'Ship plan sharing',
    },
    kind: 'codiff-plan-share',
    review: {
      threads: [],
      version: 1,
    },
    source: {
      agent: 'codex',
      sessionId: 'thread-id',
    },
    version: 1,
  });
});

test.each(['bin/codiff.js', 'bin/share-codiff.mjs'])(
  '%s shares a plan with the configured agent’s session unless explicitly overridden',
  async (entry) => {
    await using directory = await createTemporaryDirectory('codiff-plan-session-');
    const plan = join(directory.path, 'plan.md');
    await writeFile(plan, '# Shared plan');
    await writeFile(
      join(directory.path, 'codiff.jsonc'),
      JSON.stringify({ settings: { agentBackend: 'agy' } }),
    );
    const sources: Array<PlanSnapshot['source']> = [];
    await using server = await createPlanShareServer((body) =>
      sources.push(('snapshot' in body ? body.snapshot : body).source),
    );
    const env = {
      ...process.env,
      CODIFF_CONFIG_DIR: directory.path,
      CODIFF_SHARE_SERVER_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
    const args = [
      resolve(entry),
      ...(entry === 'bin/codiff.js' ? ['--share'] : []),
      '--plan',
      plan,
      '--agy-session',
      'agy-thread',
      '--codex-session',
      'codex-thread',
    ];
    await execFileAsync(process.execPath, args, { cwd: directory.path, env });
    await execFileAsync(process.execPath, [...args, '--agent', 'codex'], {
      cwd: directory.path,
      env,
    });
    expect(sources).toEqual([
      { agent: 'agy', sessionId: 'agy-thread' },
      { agent: 'codex', sessionId: 'codex-thread' },
    ]);
  },
);

test('Antigravity shares a plan using the requested repository when its name matches a branch', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-plan-repo-');
  await git(directory.path, ['init', '-b', 'main']);
  await git(directory.path, [
    '-c',
    'user.name=Parent',
    '-c',
    'user.email=parent@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial commit',
  ]);
  await git(directory.path, ['init', 'main']);
  const child = join(directory.path, 'main');
  await git(child, ['config', 'user.email', 'child@cloudflare.com']);
  await git(child, ['config', 'user.name', 'Child']);
  await writeFile(join(directory.path, 'plan.md'), '# Test plan');

  const uploads: Array<PlanUploadedBody> = [];
  await using server = await createPlanShareServer((body) => uploads.push(body));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await execFileAsync(
    process.execPath,
    [resolve('agy/skills/codiff/scripts/open-codiff.mjs'), '--share', '--plan', 'plan.md', 'main'],
    {
      cwd: directory.path,
      env: { ...process.env, CODIFF_SHARE_SERVER_URL: origin, HOME: directory.path },
    },
  );
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatchObject({
    snapshot: { source: { agent: 'agy' } },
    uploader: { email: 'child@cloudflare.com', name: 'Child' },
  });
});

test('headless walkthrough share resolves GitHub PR branch targets', async () => {
  await using directory = await createTemporaryDirectory('codiff-headless-pr-branch-');
  const fakeBin = join(directory.path, 'bin');
  const ghArgsPath = join(directory.path, 'gh-args.txt');
  const repositoryPath = join(directory.path, 'repo');
  const walkthroughFile = join(directory.path, 'walkthrough.json');

  await mkdir(fakeBin);
  await mkdir(repositoryPath);
  await writeFile(walkthroughFile, '{}');
  await writeFile(
    join(fakeBin, 'gh'),
    '#!/bin/sh\nfor arg in "$@"; do\n  printf "%s\\n" "$arg" >> "$GH_ARGS_FILE"\ndone\nprintf "%s\\n" \'{"state":"MERGED","url":"https://github.com/nkzw-tech/codiff/pull/127"}\'\n',
  );
  await chmod(join(fakeBin, 'gh'), 0o755);

  using _environment = createTemporaryEnvironment({
    GH_ARGS_FILE: ghArgsPath,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
  });
  await expect(
    execFileAsync(
      process.execPath,
      [
        resolve('bin/share-codiff.mjs'),
        '--file',
        walkthroughFile,
        'pr',
        'owner:merged-branch',
        repositoryPath,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GH_ARGS_FILE: ghArgsPath,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      },
    ),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining(
      'Could not find an open GitHub pull request for branch "owner:merged-branch".',
    ),
  });
  expect(await readFile(ghArgsPath, 'utf8')).toContain('owner:merged-branch\n');
});

test.each(['', 'high', 'ultra'])(
  'codiff --share uses configured effort %j, falls back to HEAD for a clean working tree, and prints only its URL',
  async (reasoningEffort) => {
    await using directory = await createTemporaryDirectory('codiff-generate-share-');
    const repositoryPath = join(directory.path, 'repo');
    const fakeCodexPath = join(directory.path, 'codex');
    const codexArgsPath = join(directory.path, 'codex-args.txt');
    const homePath = join(directory.path, 'home');
    await mkdir(join(homePath, '.codiff'), { recursive: true });
    await writeFile(
      join(homePath, '.codiff', 'codiff.jsonc'),
      JSON.stringify({
        settings: {
          agentBackend: 'codex',
          openAIModel: 'gpt-6.1-sol',
          openAIReasoningEffort: reasoningEffort,
        },
      }),
    );
    let uploadedBody: UploadedBody | null = null;

    const server = createServer((request, response) => {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (request.method === 'POST' && request.url === '/api/upload-intents') {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            claimUrl: `${origin}/connect/CODE?secret=secret`,
            code: 'CODE',
            pollUrl: `${origin}/api/upload-intents/CODE?secret=secret`,
            secret: 'secret',
            status: 'claimed',
          }),
        );
        return;
      }

      if (request.method === 'POST' && request.url === '/api/uploads') {
        const chunks: Array<Buffer> = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          uploadedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as UploadedBody;
          response.setHeader('content-type', 'application/json');
          response.end(
            JSON.stringify({
              status: 'uploaded',
              url: `${origin}/w/generated-walkthrough`,
            }),
          );
        });
        return;
      }

      response.statusCode = 404;
      response.end();
    });

    await mkdir(repositoryPath);
    await git(repositoryPath, ['init']);
    await git(repositoryPath, ['config', 'user.email', 'author@cloudflare.com']);
    await git(repositoryPath, ['config', 'user.name', 'Cloudflare Author']);
    await writeFile(join(repositoryPath, 'example.txt'), 'before\n');
    await git(repositoryPath, ['add', 'example.txt']);
    await git(repositoryPath, ['commit', '-m', 'Initial commit']);
    await writeFile(join(repositoryPath, 'example.txt'), 'after\n');
    await git(repositoryPath, ['add', 'example.txt']);
    await git(repositoryPath, ['commit', '-m', 'Update example']);
    const { stdout: headOutput } = await git(repositoryPath, ['rev-parse', 'HEAD']);
    const head = headOutput.trim();

    const state = await readRepositoryState(repositoryPath, { ref: 'HEAD', type: 'commit' });
    const file = state.files[0];
    const hunk = getSectionWalkthroughHunks(file, file.sections[0])[0];
    const generatedWalkthrough = JSON.stringify({
      chapters: [
        {
          blurb: 'Review the committed behavior change.',
          icon: 'wrench',
          id: 'change',
          stops: [
            {
              hunkIds: [hunk.id],
              id: 's1',
              importance: 'normal',
              prose: 'The committed file now contains the updated value.',
            },
          ],
          title: 'Change',
        },
      ],
      focus: 'Update the example value.',
      kind: 'narrative',
      title: 'Example update',
      version: 4,
    });
    await writeFile(
      fakeCodexPath,
      `#!/bin/sh
printf '%s\\n' "$@" > "$CODEX_ARGS_FILE"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    shift
    cat > "$1" <<'EOF'
${generatedWalkthrough}
EOF
    exit 0
  fi
  shift
done
exit 1
`,
    );
    await chmod(fakeCodexPath, 0o755);

    await using _server = await bindDisposableHttpServer(server);
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { stderr, stdout } = await execFileAsync(
      process.execPath,
      [resolve('bin/codiff.js'), '--share', repositoryPath],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          CODEX_ARGS_FILE: codexArgsPath,
          CODIFF_CODEX_PATH: fakeCodexPath,
          CODIFF_SHARE_SERVER_URL: origin,
          HOME: homePath,
        },
      },
    );

    const body = uploadedBody as unknown as UploadedBody;
    const codexArgs = (await readFile(codexArgsPath, 'utf8')).trimEnd().split('\n');
    expect(codexArgs[codexArgs.indexOf('-m') + 1]).toBe('gpt-6.1-sol');
    expect(codexArgs[codexArgs.indexOf('-c') + 1]).toBe(
      `model_reasoning_effort="${reasoningEffort || 'low'}"`,
    );
    expect(stderr).toBe('');
    expect(stdout).toBe(`${origin}/w/generated-walkthrough\n`);
    expect(body.snapshot.repository).toMatchObject({
      root: await realpath(repositoryPath),
      source: { ref: head, type: 'commit' },
      title: 'Update example',
    });
    expect(body.snapshot.walkthrough).toMatchObject({
      agent: 'codex',
      title: 'Example update',
      version: 4,
    });
  },
  15_000,
);

test('Antigravity share fallbacks preserve preferences for executable overrides', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-generate-share-');
  const repositoryPath = join(directory.path, 'repo');
  const fakeAgyPath = join(directory.path, 'agy');
  const agyArgsPath = join(directory.path, 'agy-args.txt');
  const homePath = join(directory.path, 'home');
  const sessionId = '1e807545-aa93-4558-bb39-4014af89e368';
  const dataDir = join(directory.path, 'agy-profile');
  const logsDir = join(dataDir, 'brain', sessionId, '.system_generated', 'logs');
  const privateMessage = 'Private conversation excerpt for generation';
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript.jsonl'),
    JSON.stringify({ content: privateMessage, type: 'USER_INPUT' }),
  );
  await mkdir(join(homePath, '.codiff'), { recursive: true });
  await writeFile(
    join(homePath, '.codiff', 'codiff.jsonc'),
    JSON.stringify({
      settings: {
        agentBackend: 'agy',
        agyModel: 'gemini-4-neon',
        agyReasoningEffort: 'xhigh',
      },
    }),
  );
  let uploadedBody: UploadedBody | null = null;

  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (request.method === 'POST' && request.url === '/api/upload-intents') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          claimUrl: `${origin}/connect/CODE?secret=secret`,
          code: 'CODE',
          pollUrl: `${origin}/api/upload-intents/CODE?secret=secret`,
          secret: 'secret',
          status: 'claimed',
        }),
      );
      return;
    }

    if (request.method === 'POST' && request.url === '/api/uploads') {
      const chunks: Array<Buffer> = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        uploadedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as UploadedBody;
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            status: 'uploaded',
            url: `${origin}/w/agy-walkthrough`,
          }),
        );
      });
      return;
    }

    response.statusCode = 404;
    response.end();
  });

  await mkdir(repositoryPath);
  await git(repositoryPath, ['init']);
  await git(repositoryPath, ['config', 'user.email', 'author@cloudflare.com']);
  await git(repositoryPath, ['config', 'user.name', 'Cloudflare Author']);
  await writeFile(join(repositoryPath, 'example.txt'), 'before\n');
  await git(repositoryPath, ['add', 'example.txt']);
  await git(repositoryPath, ['commit', '-m', 'Initial commit']);
  await writeFile(join(repositoryPath, 'example.txt'), 'after\n');
  await git(repositoryPath, ['add', 'example.txt']);
  await git(repositoryPath, ['commit', '-m', 'Update example']);

  const state = await readRepositoryState(repositoryPath, { ref: 'HEAD', type: 'commit' });
  const file = state.files[0];
  const hunk = getSectionWalkthroughHunks(file, file.sections[0])[0];
  const generatedWalkthrough = {
    chapters: [
      {
        blurb: 'Example update.',
        icon: 'gear',
        id: 'chapter-1',
        stops: [
          {
            hunkIds: [hunk.id],
            id: 's1',
            importance: 'normal',
            prose: 'Updates example text.',
            title: 'Update example text',
          },
        ],
        title: 'Core',
      },
    ],
    commit: null,
    focus: 'Update example text.',
    kind: 'narrative',
    title: 'Example update',
    version: 4,
  };

  await writeFile(
    fakeAgyPath,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.AGY_ARGS_FILE, JSON.stringify(args) + '\\n');
let input = '';
process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  if (!JSON.parse(input).message.content.includes(${JSON.stringify(privateMessage)})) {
    throw new Error('Expected the linked conversation in the generation prompt');
  }
  if (args.includes('--model')) {
    process.stderr.write('unknown model');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      structured_output: ${JSON.stringify(generatedWalkthrough)},
    },
  }) + '\\n');
});
`,
  );
  await chmod(fakeAgyPath, 0o755);

  await using _server = await bindDisposableHttpServer(server);
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const share = (override: boolean) =>
    execFileAsync(
      process.execPath,
      [resolve('bin/codiff.js'), '--share', '--agy-session', sessionId, repositoryPath],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          AGY_ARGS_FILE: agyArgsPath,
          ANTIGRAVITY_APP_DATA_DIR: dataDir,
          CODIFF_AGY_PATH: override ? fakeAgyPath : undefined,
          CODIFF_SHARE_SERVER_URL: origin,
          HOME: homePath,
          PATH: [directory.path, process.env.PATH].join(delimiter),
        },
      },
    );

  await share(true);
  const configPath = join(homePath, '.codiff', 'codiff.jsonc');
  expect(JSON.parse(await readFile(configPath, 'utf8')).settings).toMatchObject({
    agyModel: 'gemini-4-neon',
    agyReasoningEffort: 'xhigh',
  });
  const { stderr, stdout } = await share(false);
  const body = uploadedBody as unknown as UploadedBody;
  const [agyArgs, retryArgs] = (await readFile(agyArgsPath, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Array<string>);
  expect(retryArgs).not.toContain('--model');
  expect(retryArgs).not.toContain('--effort');
  const savedConfig = await readFile(configPath, 'utf8');
  expect(savedConfig).toContain('"agyModel": "agy-default"');
  expect(savedConfig).toContain('"agyReasoningEffort": ""');
  expect(agyArgs[agyArgs.indexOf('--model') + 1]).toBe('gemini-4-neon');
  expect(agyArgs[agyArgs.indexOf('--effort') + 1]).toBe('xhigh');
  expect(stderr).toBe('');
  expect(stdout).toBe(`${origin}/w/agy-walkthrough\n`);
  expect(body.snapshot.walkthrough).not.toHaveProperty('context');
  expect(JSON.stringify(body)).not.toContain(privateMessage);
  expect(body.snapshot.walkthrough).toMatchObject({
    agent: 'agy',
    title: 'Example update',
    version: 4,
  });
}, 15_000);
