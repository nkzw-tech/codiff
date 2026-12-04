import { createRequire } from 'node:module';
import { expect, test, vi } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const { readPartialReply, readReviewChatReply } = require('../review-chat.cjs') as {
  readPartialReply: (partialOutput: string) => string;
  readReviewChatReply: (
    state: unknown,
    request: unknown,
    agent: unknown,
    agentOptions: unknown,
    launchOptions?: unknown,
    onReplyText?: (replySoFar: string) => void,
  ) => Promise<{ reply?: string; status: string }>;
};

const readReply = async (
  state: unknown,
  request: unknown,
  response: unknown = { reply: 'Done.', version: 1 },
  label = 'Codex',
) => {
  const run = vi.fn(async () => JSON.stringify(response));
  const result = await readReviewChatReply(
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
    conversation: ReadonlyArray<{ question: string; reply: string }>;
    focus: ReadonlyArray<{ file: { path: string }; patchExcerpt: string }>;
    question: { anchoredLines: string | null; body: string; location: unknown };
    source: Record<string, unknown>;
    walkthrough: { stopOnScreen?: { title: string } } | null;
  };
  return { digest, prompt, result };
};

const createPullRequestState = (description: string) => ({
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

const pullRequestQuestion = {
  anchor: {
    filePath: 'src/state.ts',
    lineNumber: 1,
    sectionId: 'src/state.ts:pull-request:42',
    side: 'additions',
  },
  history: [],
  question: 'why?',
  turnId: 'turn-1',
};

const twoFrameState = {
  files: [
    {
      path: 'src/frames.tsx',
      sections: [
        {
          binary: false,
          id: 'src/frames.tsx:unstaged',
          kind: 'unstaged',
          patch: [
            '@@ -10,3 +10,5 @@ export function Frames() {',
            ' const first = 1;',
            '+const AnalyticsExtras = lazy(loadAnalytics);',
            '+const StandalonePlainFrame = lazy(loadFrame);',
            ' const second = 2;',
            ' const third = 3;',
          ].join('\n'),
        },
      ],
      status: 'modified',
    },
  ],
  root: '/repo',
  source: { type: 'working-tree' },
};

test('marks the exact line a question points at, so the agent need not count from the hunk header', async () => {
  const { digest } = await readReply(twoFrameState, {
    anchor: {
      filePath: 'src/frames.tsx',
      lineNumber: 12,
      sectionId: 'src/frames.tsx:unstaged',
      side: 'additions',
    },
    history: [],
    question: 'why is this lazy?',
    turnId: 'turn-1',
  });

  expect(digest.question.anchoredLines?.split('\n')).toEqual([
    '  10  const first = 1;',
    '  11 +const AnalyticsExtras = lazy(loadAnalytics);',
    '> 12 +const StandalonePlainFrame = lazy(loadFrame);',
    '  13  const second = 2;',
    '  14  const third = 3;',
  ]);
});

test('sends earlier turns with each question, because agent runs keep no memory', async () => {
  const { digest } = await readReply(twoFrameState, {
    history: [{ question: 'What does Frames render?', reply: 'Two lazy frames.' }],
    question: 'and why two?',
    turnId: 'turn-2',
  });

  expect(digest.conversation).toMatchObject([
    { question: 'What does Frames render?', reply: 'Two lazy frames.' },
  ]);
  expect(digest.question).toMatchObject({ anchoredLines: null, body: 'and why two?' });
});

test('a question typed in the chat is about the walkthrough stop on screen', async () => {
  const { digest } = await readReply(twoFrameState, {
    history: [],
    question: 'why does this stop matter?',
    turnId: 'turn-1',
    walkthrough: {
      chapters: [
        {
          id: 'chapter-1',
          stops: [
            {
              hunks: [{ anchor: { sectionId: 'src/frames.tsx:unstaged' } }],
              id: 'stop-1',
              prose: 'Frames load lazily.',
              title: 'Lazy frames',
            },
          ],
          title: 'Frames',
        },
      ],
      title: 'Lazy frames',
    },
    walkthroughStopId: 'stop-1',
  });

  expect(digest.walkthrough?.stopOnScreen?.title).toBe('Lazy frames');
  expect(digest.focus.map((focus) => focus.file.path)).toEqual(['src/frames.tsx']);
});

test('reads the reply out of structured output that is still being written', () => {
  expect(readPartialReply('{"version": 1')).toBe('');
  expect(readPartialReply('{"version": 1, "reply": "It says \\"hi\\"\\nto')).toBe(
    'It says "hi"\nto',
  );
  // A cut-off escape is held back until the rest of it arrives.
  expect(readPartialReply('{"reply": "caf\\u00e')).toBe('caf');
  expect(readPartialReply('{"reply": "done", "version": 1}')).toBe('done');
});

test('reports the growing reply while the agent writes it', async () => {
  const onReplyText = vi.fn();
  await readReviewChatReply(
    twoFrameState,
    { history: [], question: 'why?', turnId: 'turn-1' },
    {
      isNotFoundError: () => false,
      label: 'Codex',
      run: async (...args: Array<unknown>) => {
        const { onPartialText } = args[5] as { onPartialText: (delta: string) => void };
        onPartialText('{"reply": "Beca');
        onPartialText('use."');
        return '{"reply": "Because.", "version": 1}';
      },
    },
    {},
    undefined,
    onReplyText,
  );

  expect(onReplyText.mock.calls).toEqual([['Beca'], ['Because.']]);
});

test('an agent that can read files is told to look beyond the digest, and one that cannot is told not to', async () => {
  const prompts = await Promise.all(
    [true, false].map(async (canReadRepository) => {
      const run = vi.fn(async (..._args: Array<unknown>) => '{"reply":"ok","version":1}');
      await readReviewChatReply(
        twoFrameState,
        { history: [], question: 'where is lazy defined?', turnId: 'turn-1' },
        { canReadRepository, isNotFoundError: () => false, label: 'Codex', run },
        {},
      );
      return { options: run.mock.calls[0]?.[5], prompt: run.mock.calls[0]?.[1] as string };
    }),
  );

  expect(prompts[0]?.prompt).toContain('read-only access to the repository');
  expect(prompts[0]?.options).toMatchObject({ readRepository: true });
  expect(prompts[1]?.prompt).toContain('do not inspect the repository');
  expect(prompts[1]?.options).toMatchObject({ readRepository: false });
});

test('passes PR descriptions as orientation only', async () => {
  const state = {
    ...createPullRequestState('## Intent\n\nKeep reviewers oriented.'),
    descriptionAssetUrls: {
      '013867d7-8788-4446-9c66-75d6ba74a91a':
        'https://private-user-images.githubusercontent.com/1/2-013867d7-8788-4446-9c66-75d6ba74a91a.webm?jwt=preview-only',
    },
  };

  const { digest, prompt } = await readReply(state, pullRequestQuestion);

  expect(digest.source.description).toBe('## Intent\n\nKeep reviewers oriented.');
  expect(prompt).not.toContain('jwt=');
});

test('truncates long PR descriptions', async () => {
  const state = createPullRequestState(`${'A'.repeat(4100)}UNTRUNCATED_TAIL`);

  const { digest, prompt } = await readReply(state, pullRequestQuestion);

  expect(digest.source.description).toContain('...[truncated]');
  expect(prompt).not.toContain('UNTRUNCATED_TAIL');
});

test('keeps reply markdown without flattening it', async () => {
  const { result } = await readReply(createPullRequestState(''), pullRequestQuestion, {
    reply: 'Likely reason:\n\n- Keep state local\n\nSuggested comment: **Why here?**',
    version: 1,
  });

  expect(result).toEqual({
    reply: 'Likely reason:\n\n- Keep state local\n\nSuggested comment: **Why here?**',
    status: 'ready',
  });
});

test('reports a malformed reply as a failed turn without exposing the raw payload', async () => {
  const { result } = await readReply(
    createPullRequestState(''),
    pullRequestQuestion,
    { text: 'raw model text', version: 1 },
    'Pi',
  );

  expect(result).toEqual({
    reason: 'Pi could not produce a useful reply.',
    status: 'unavailable',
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
  const ready = await readReviewChatReply(createPullRequestState(''), pullRequestQuestion, agent, {
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  expect(ready).toEqual({ reply: 'Check nullability.', status: 'ready' });
  expect(run.mock.calls[0]?.[5]).toMatchObject({
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });

  const missingRun = vi.fn<import('../agent.cjs').Agent['run']>(async () => {
    throw Object.assign(new Error('Antigravity CLI was not found.'), { code: 'AGY_NOT_FOUND' });
  });
  const unavailable = await readReviewChatReply(
    createPullRequestState(''),
    pullRequestQuestion,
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
  const state = createPullRequestState('');
  await readReviewChatReply(state, pullRequestQuestion, agent, {}, options);
  expect(readSessionContext).toHaveBeenCalledWith('active-session', '/active/profile');
  expect(run.mock.calls[0][1]).toContain(messages[0].text);
  expect(run.mock.calls[0][1]).not.toContain('private-thread-id');

  await readReviewChatReply(state, pullRequestQuestion, agent, {});
  await readReviewChatReply(state, pullRequestQuestion, { ...agent, id: 'codex' }, {}, options);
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
  const original = createPullRequestState('Original description');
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
  for (const review of [original, other, createPullRequestState('Updated description')]) {
    const session = await getReviewHandoffOptions(agent, options, keys, review);
    await readReviewChatReply(
      review,
      pullRequestQuestion,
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
  const first = createPullRequestState('First review');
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
    const first = createPullRequestState('First review');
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
