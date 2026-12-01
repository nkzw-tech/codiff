import { createRequire } from 'node:module';
import { expect, test, vi } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const { readReviewAssistantReply } = require('../review-assist.cjs') as {
  readReviewAssistantReply: (
    state: unknown,
    request: unknown,
    agent: unknown,
    agentOptions: unknown,
    launchOptions?: unknown,
  ) => Promise<{ reply?: string; status: string }>;
};

const readReply = async (
  state: unknown,
  request: unknown,
  response: unknown = { reply: 'Done.', version: 1 },
  label = 'Codex',
) => {
  const run = vi.fn(async () => JSON.stringify(response));
  const result = await readReviewAssistantReply(
    state,
    request,
    {
      isNotFoundError: () => false,
      label,
      notFoundCode: 'NOT_FOUND',
      run,
    },
    {},
  );
  const prompt = run.mock.calls[0]?.[1] as string;
  const digest = JSON.parse(prompt.split('Repository change digest:\n')[1] ?? '{}') as {
    comment: {
      anchor?: 'file' | 'line';
      body: string;
      filePath: string;
      lineNumber?: number;
      side?: string;
    };
    focus: {
      patchExcerpt: string;
    } | null;
    source: Record<string, unknown>;
    walkthroughNote: unknown;
  };
  return { digest, prompt, result };
};

const createPullRequestAssistantState = (description: string) => ({
  branch: null,
  files: [
    {
      path: 'src/state.ts',
      sections: [
        {
          binary: false,
          id: 'src/state.ts:pull-request:42',
          kind: 'pull-request',
          patch: '+const synchronized = true;',
        },
      ],
      status: 'modified',
    },
  ],
  root: '/repo',
  source: {
    description,
    number: 42,
    provider: 'github' as const,
    type: 'pull-request' as const,
    url: 'https://github.com/nkzw-tech/codiff/pull/42',
  },
});

const pullRequestAssistantRequest = {
  comment: {
    body: 'why?',
    filePath: 'src/state.ts',
    lineNumber: 1,
    sectionId: 'src/state.ts:pull-request:42',
    side: 'additions',
  },
};

test('builds focused inline review assistant context', async () => {
  const { digest } = await readReply(
    {
      files: [
        {
          path: 'src/state.ts',
          sections: [
            {
              binary: false,
              id: 'src/state.ts:unstaged',
              kind: 'unstaged',
              patch: '+const duplicated = true;',
              summary: {
                reason: 'State handling changed.',
              },
            },
          ],
          status: 'modified',
        },
      ],
      root: '/repo',
      source: {
        type: 'working-tree',
      },
    },
    {
      comment: {
        body: 'this feels risky, why is this needed?',
        filePath: 'src/state.ts',
        lineNumber: 1,
        sectionId: 'src/state.ts:unstaged',
        side: 'additions',
      },
      walkthroughNote: {
        action: 'review',
        context: 'Check whether state stays synchronized.',
        groupReason: 'Shared state first.',
        groupTitle: 'Review carefully',
        impact: 'wide',
        reason: 'State contract affects multiple paths.',
      },
    },
  );

  expect(digest.comment.body).toBe('this feels risky, why is this needed?');
  expect(digest.focus?.patchExcerpt).toContain('+const duplicated = true;');
  expect(digest.walkthroughNote).toMatchObject({
    context: 'Check whether state stays synchronized.',
  });
});

test('builds file-level review assistant context without inventing a line', async () => {
  const { digest } = await readReply(
    {
      files: [
        {
          path: 'src/state.ts',
          sections: [
            {
              binary: false,
              id: 'src/state.ts:unstaged',
              kind: 'unstaged',
              patch: '+const synchronized = true;',
            },
          ],
          status: 'modified',
        },
      ],
      root: '/repo',
      source: { type: 'working-tree' },
    },
    {
      comment: {
        anchor: 'file',
        body: 'Why is this file organized this way?',
        filePath: 'src/state.ts',
        sectionId: 'src/state.ts:unstaged',
      },
    },
  );

  expect(digest.comment).toMatchObject({
    anchor: 'file',
    body: 'Why is this file organized this way?',
    filePath: 'src/state.ts',
  });
  expect(digest.comment.lineNumber).toBeUndefined();
  expect(digest.comment.side).toBeUndefined();
  expect(digest.focus?.patchExcerpt).toContain('+const synchronized = true;');
});

test('builds review assistant context with PR descriptions as orientation only', async () => {
  const state = {
    ...createPullRequestAssistantState('## Intent\n\nKeep reviewers oriented.'),
    descriptionAssetUrls: {
      '013867d7-8788-4446-9c66-75d6ba74a91a':
        'https://private-user-images.githubusercontent.com/1/2-013867d7-8788-4446-9c66-75d6ba74a91a.webm?jwt=preview-only',
    },
  };

  const { digest, prompt } = await readReply(state, pullRequestAssistantRequest);

  expect(digest.source.description).toBe('## Intent\n\nKeep reviewers oriented.');
  expect(prompt).not.toContain('jwt=');
  expect(prompt).toContain('author-written PR/MR intent and orientation');
  expect(prompt).toContain('not proof of behavior');
  expect(prompt).toContain(
    'The changed files and patch excerpt remain the source of truth for what changed.',
  );
});

test('truncates long PR descriptions in review assistant prompts', async () => {
  const state = createPullRequestAssistantState(`${'A'.repeat(4100)}UNTRUNCATED_TAIL`);

  const { digest, prompt } = await readReply(state, pullRequestAssistantRequest);

  expect(digest.source.description).toContain('...[truncated]');
  expect(prompt).toContain('...[truncated]');
  expect(prompt).not.toContain('UNTRUNCATED_TAIL');
});

test('normalizes review assistant markdown without flattening it', async () => {
  const { result } = await readReply(
    createPullRequestAssistantState(''),
    pullRequestAssistantRequest,
    {
      reply: 'Likely reason:\n\n- Keep state local\n\nSuggested comment: **Why here?**',
      version: 1,
    },
  );

  expect(result).toEqual({
    reply: 'Likely reason:\n\n- Keep state local\n\nSuggested comment: **Why here?**',
    status: 'ready',
  });
});

test('normalizes malformed review assistant replies without exposing raw payloads', async () => {
  const { result } = await readReply(
    createPullRequestAssistantState(''),
    pullRequestAssistantRequest,
    { text: 'raw model text', version: 1 },
    'Pi',
  );

  expect(result).toEqual({
    reply: 'Pi could not produce a useful reply.',
    status: 'ready',
  });
});

test('forwards Antigravity reasoning effort and preserves AGY_NOT_FOUND errors', async () => {
  const run = vi.fn<import('../agent.cjs').Agent['run']>(async () =>
    JSON.stringify({ reply: 'Check nullability.', version: 1 }),
  );
  const agent = {
    isNotFoundError: (error: unknown) =>
      Boolean(
        error && typeof error === 'object' && 'code' in error && error.code === 'AGY_NOT_FOUND',
      ),
    label: 'Antigravity',
    notFoundCode: 'AGY_NOT_FOUND',
    run,
  };
  const ready = await readReviewAssistantReply(
    createPullRequestAssistantState(''),
    pullRequestAssistantRequest,
    agent,
    { model: 'gemini-4-neon', reasoningEffort: 'high' },
  );
  expect(ready).toEqual({ reply: 'Check nullability.', status: 'ready' });
  expect(run.mock.calls[0]?.[5]).toEqual({ model: 'gemini-4-neon', reasoningEffort: 'high' });

  const missingRun = vi.fn<import('../agent.cjs').Agent['run']>(async () => {
    throw Object.assign(new Error('Antigravity CLI was not found.'), { code: 'AGY_NOT_FOUND' });
  });
  const unavailable = await readReviewAssistantReply(
    createPullRequestAssistantState(''),
    pullRequestAssistantRequest,
    { ...agent, run: missingRun },
    {},
  );
  expect(unavailable).toEqual({
    code: 'AGY_NOT_FOUND',
    reason: 'Antigravity CLI was not found.',
    status: 'unavailable',
  });
});

test('inline replies use only messages from the active Antigravity handoff', async () => {
  const messages = [{ role: 'user', text: 'We kept the cache local for offline use.' }];
  const readSessionContext = vi
    .fn()
    .mockResolvedValue({ messages, source: { threadId: 'private-thread-id' } });
  const run = vi.fn<import('../agent.cjs').Agent['run']>(async () =>
    JSON.stringify({ reply: 'Done.', version: 1 }),
  );
  const agent = {
    id: 'agy',
    label: 'Antigravity',
    isNotFoundError: () => false,
    readSessionContext,
    run,
  };
  const options = { agySessionId: 'active-session', agyDataDir: '/active/profile' };
  const state = createPullRequestAssistantState('');
  await readReviewAssistantReply(state, pullRequestAssistantRequest, agent, {}, options);
  expect(readSessionContext).toHaveBeenCalledWith('active-session', '/active/profile');
  expect(run.mock.calls[0][1]).toContain(messages[0].text);
  expect(run.mock.calls[0][1]).not.toContain('private-thread-id');

  await readReviewAssistantReply(state, pullRequestAssistantRequest, agent, {});
  await readReviewAssistantReply(
    state,
    pullRequestAssistantRequest,
    { ...agent, id: 'codex' },
    {},
    options,
  );
  expect(readSessionContext).toHaveBeenCalledTimes(1);
  for (const [, prompt] of run.mock.calls.slice(1)) {
    expect(prompt).not.toContain(messages[0].text);
  }
});

test('a linked transcript follows its review across navigation and refresh', async () => {
  const { getAgent, getReviewHandoffOptions } =
    require('../agent.cjs') as typeof import('../agent.cjs');
  const { getWindowIdentityForRepositoryState } =
    require('../window-identity.cjs') as typeof import('../window-identity.cjs');
  const agent = getAgent('agy');
  const original = createPullRequestAssistantState('Original description');
  const keys = { session: Promise.resolve(getWindowIdentityForRepositoryState(original)?.key) };
  const options = {
    agySessionId: 'private-session',
    walkthrough: true,
    repositoryPathProvided: true,
  };
  const readSessionContext = vi
    .fn()
    .mockResolvedValue({ messages: [{ role: 'user', text: 'Private conversation' }] });
  const run = vi.fn<typeof agent.run>(async () => '{"reply":"ok"}');
  const other = {
    ...original,
    source: { ...original.source, url: 'https://github.com/nkzw-tech/codiff/pull/43', number: 43 },
  };
  for (const review of [original, other, createPullRequestAssistantState('Updated description')]) {
    const session = await getReviewHandoffOptions(agent, options, keys, review);
    await readReviewAssistantReply(
      review,
      pullRequestAssistantRequest,
      { ...agent, readSessionContext, run },
      {},
      session,
    );
  }
  expect(readSessionContext).toHaveBeenCalledTimes(2);
  expect(run.mock.calls.map(([, prompt]) => prompt.includes('Private conversation'))).toEqual([
    true,
    false,
    true,
  ]);
  expect(
    (await getReviewHandoffOptions(agent, options, undefined, original))?.agySessionId,
  ).toBeUndefined();
});

test('relinking a conversation on a second review keeps the authored file on its original review', async () => {
  const { applyAgentLaunchOverride, getAgent, getReviewHandoffOptions } =
    require('../agent.cjs') as typeof import('../agent.cjs');
  const { getWindowIdentityForRepositoryState } =
    require('../window-identity.cjs') as typeof import('../window-identity.cjs');
  const first = createPullRequestAssistantState('First review');
  const second = {
    ...first,
    source: { ...first.source, number: 43, url: 'https://github.com/nkzw-tech/codiff/pull/43' },
  };
  const agent = getAgent('agy');
  const options = applyAgentLaunchOverride(
    {
      agentBackend: 'agy',
      agySessionId: 'a',
      repositoryPathProvided: true,
      walkthrough: true,
      walkthroughFile: '/tmp/a.json',
      source: second.source,
    },
    { agySessionId: 'b', repositoryPathProvided: true, walkthrough: false, source: second.source },
  );
  const keys = {
    file: Promise.resolve(getWindowIdentityForRepositoryState(first)?.key),
    session: Promise.resolve(getWindowIdentityForRepositoryState(second)?.key),
  };
  const onSecond = await getReviewHandoffOptions(agent, options, keys, second);
  expect(onSecond?.agySessionId).toBe('b');
  expect(onSecond?.walkthroughFile).toBeUndefined();
  const onFirst = await getReviewHandoffOptions(agent, options, keys, first);
  expect(onFirst?.walkthroughFile).toBe('/tmp/a.json');
  expect(onFirst?.agySessionId).toBeUndefined();
});

test.each(['agy', 'claude', 'codex', 'opencode', 'pi'] as const)(
  '%s scopes both a linked session and standalone context to the originating review',
  async (backend) => {
    const { getAgent, getReviewHandoffOptions } =
      require('../agent.cjs') as typeof import('../agent.cjs');
    const { getWindowIdentityForRepositoryState } =
      require('../window-identity.cjs') as typeof import('../window-identity.cjs');
    const agent = getAgent(backend);
    const first = createPullRequestAssistantState('First review');
    const second = {
      ...first,
      source: { ...first.source, number: 43, url: 'https://github.com/nkzw-tech/codiff/pull/43' },
    };
    const session = Promise.resolve(getWindowIdentityForRepositoryState(first)?.key);
    for (const handoff of [
      { [agent.sessionLaunchOptionKey]: 'session' },
      {
        walkthroughContext: {
          decisions: ['Review-specific decision'],
          source: { generatedAt: '2026-11-01T00:00:00Z', type: `${backend}-session` },
          version: 1,
        } as const,
      },
    ]) {
      const options = { ...handoff, repositoryPathProvided: true, walkthrough: true };
      expect(await getReviewHandoffOptions(agent, options, { session }, first)).toEqual(options);
      const filtered = await getReviewHandoffOptions(agent, options, { session }, second);
      expect(filtered?.[agent.sessionLaunchOptionKey]).toBeUndefined();
      expect(filtered?.walkthroughContext).toBeUndefined();
    }
  },
);
