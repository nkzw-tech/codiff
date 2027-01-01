/**
 * @vitest-environment jsdom
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, expect, test, vi } from 'vite-plus/test';
import App from '../App.tsx';
import { createDefaultConfig, defaultSettings } from '../config/defaults.ts';
import type { InboxRequest, InboxSnapshot } from '../inbox.ts';
import {
  consumeReloadSelection,
  getReloadSelectionPath,
  writeReloadSelection,
} from '../lib/reload-selection.ts';
import type {
  ChangedFile,
  CommitMetadata,
  NarrativeWalkthrough,
  RepositoryState,
  ReviewSource,
  WalkthroughProgressEvent,
} from '../types.ts';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact, setInputValue, waitFor } from './helpers/react.tsx';
import { createReviewDraftStore } from './helpers/review-drafts.ts';

const codeViewSpy = vi.hoisted(() => ({
  items: [] as ReadonlyArray<{ fileDiff?: unknown; type: string }>,
  loadDiffFiles: undefined as ((fileDiff: unknown) => Promise<unknown>) | undefined,
}));

// Passes through to the real CodeView and records what App hands it, so a test can call the
// `loadDiffFiles` option that @pierre/diffs invokes when a hunk expand arrow is clicked.
vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs/react')>();
  const { createElement, forwardRef } = await import('react');
  return {
    ...actual,
    CodeView: forwardRef(function SpiedCodeView(
      props: {
        items: ReadonlyArray<{ fileDiff?: unknown; type: string }>;
        options?: { loadDiffFiles?: (fileDiff: unknown) => Promise<unknown> };
      },
      ref,
    ) {
      if (props.items.some((item) => item.type === 'diff')) {
        codeViewSpy.items = props.items;
        codeViewSpy.loadDiffFiles = props.options?.loadDiffFiles;
      }
      return createElement(actual.CodeView as never, { ...props, ref });
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  ResizeObserver?: typeof ResizeObserver;
  Worker?: typeof Worker;
};
reactActEnvironment.ResizeObserver ??= class ResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
};
HTMLDialogElement.prototype.showModal ??= function showModal() {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function close() {
  this.open = false;
};
HTMLElement.prototype.scrollBy ??= function scrollBy() {};
HTMLElement.prototype.scrollIntoView ??= function scrollIntoView() {};
HTMLElement.prototype.scrollTo ??= function scrollTo() {};
class StubWorker extends EventTarget {
  constructor(_scriptURL: string | URL, _options?: WorkerOptions) {
    super();
  }
  onerror = null;
  onmessage = null;
  postMessage() {}
  terminate() {}
}
reactActEnvironment.Worker ??= StubWorker as unknown as typeof Worker;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.style.removeProperty('--font-diff-line-height');
  document.documentElement.style.removeProperty('--font-diff-mono');
  document.documentElement.style.removeProperty('--font-diff-size');
});

const repositoryState = {
  branch: 'main',
  files: [],
  generatedAt: 1,
  launchPath: '/repo',
  root: '/repo',
  source: { type: 'working-tree' },
} satisfies RepositoryState;

const createCommitMetadataFixture = (body: string): CommitMetadata => ({
  author: {
    date: '2026-01-01T12:00:00Z',
    email: 'author@example.com',
    gravatarUrl: 'https://www.gravatar.com/avatar/fallback',
    name: 'Author',
  },
  body,
  committer: {
    date: '2026-01-01T13:00:00Z',
    email: 'committer@example.com',
    name: 'Committer',
  },
  files: [
    {
      additions: 1,
      binary: false,
      deletions: 1,
      path: 'src/app.ts',
      status: 'modified',
    },
  ],
  parents: ['parent-sha'],
  ref: 'abc1234',
  refs: ['main'],
  shortRef: 'abc1234',
  signature: {
    key: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789',
    signer: 'signer@example.test',
    status: 'G',
  },
  stats: {
    additions: 1,
    binaryFiles: 0,
    deletions: 1,
    files: 1,
    renamedFiles: 0,
  },
  subject: 'Commit subject',
  trailers: [
    {
      key: 'Co-authored-by',
      value: 'Second Author <second@example.com>',
    },
  ],
});

const createCodiffMock = (overrides: Partial<Window['codiff']> = {}): Window['codiff'] => ({
  applyUpdate: vi.fn(async () => ({
    currentVersion: '1.9.2',
    phase: 'idle' as const,
  })),
  askReviewAssistant: vi.fn(async () => ({
    agentId: 'codex' as const,
    reason: 'Unavailable in tests.',
    status: 'unavailable' as const,
  })),
  createWalkthroughCommit: vi.fn(async () => ({
    hash: '0000000000000000000000000000000000000000',
    status: 'committed' as const,
  })),
  decreaseCodeFontSize: vi.fn(async () => {}),
  dismissUpdate: vi.fn(async () => ({
    currentVersion: '1.9.2',
    phase: 'idle' as const,
  })),
  findDefinitions: vi.fn(async (request) => ({
    candidates: [],
    identifier: request.identifier,
    status: 'ready' as const,
  })),
  findPullRequestAlternatives: vi.fn(async () => []),
  getAgentSkillStatus: vi.fn(async () => ({
    installed: true,
    path: '/Users/reviewer/.codex/skills/codiff',
  })),
  getConfig: vi.fn(async () => createDefaultConfig()),
  getDiffImageContent: vi.fn(async () => ({
    reason: 'Unavailable in tests.',
    status: 'unavailable' as const,
  })),
  getDiffSectionContent: vi.fn(async () => {
    throw new Error('Unexpected diff section load.');
  }),
  getFeatureFlags: vi.fn(async () => ({
    walkthroughSharing: false,
  })),
  getGitIdentity: vi.fn(async () => ({
    email: 'reviewer@example.com',
    name: 'Reviewer',
  })),
  getKeyboardLayout: vi.fn(async () => null),
  getLaunchOptions: vi.fn(async () => ({
    repositoryPathProvided: true,
    walkthrough: false,
  })),
  getMarkdownDocument: vi.fn(async ({ kind, path }) => ({
    content: '# Notes\n',
    id: `${kind}:${path}`,
    kind,
    path,
    version: 'version',
  })),
  getNarrativeWalkthrough: vi.fn(async () => ({
    reason: 'Unavailable in tests.',
    status: 'unavailable' as const,
  })),
  getPreferences: vi.fn(async () => ({
    agentBackend: 'codex' as const,
    agyModel: defaultSettings.agyModel,
    agyReasoningEffort: defaultSettings.agyReasoningEffort,
    claudeModel: defaultSettings.claudeModel,
    codeFontFamily: defaultSettings.codeFontFamily,
    codeFontSize: defaultSettings.codeFontSize,
    copyCommentsOnClose: true,
    diffStyle: 'split' as const,
    diffView: 'new' as const,
    editorCommand: '',
    expandUnchanged: false,
    lastRepositoryPath: '/repo',
    openAIModel: defaultSettings.openAIModel,
    openAIReasoningEffort: defaultSettings.openAIReasoningEffort,
    opencodeModel: defaultSettings.opencodeModel,
    piModel: defaultSettings.piModel,
    renderMarkdownAs: defaultSettings.renderMarkdownAs,
    reviewCommentsPrefix: defaultSettings.reviewCommentsPrefix,
    showOutdated: false,
    showWhitespace: false,
    theme: 'system' as const,
    walkthroughPrompt: defaultSettings.walkthroughPrompt,
    wordWrap: false,
  })),
  getPreviousCommit: vi.fn(async () => null),
  getRepositoryFile: vi.fn(async (path) => ({
    content: 'new\n',
    path,
    root: '/repo',
    version: 'version',
  })),
  getRepositoryHistory: vi.fn(async () => ({
    entries: [],
    root: '/repo',
  })),
  getRepositoryState: vi.fn(async () => repositoryState),
  getReviewProjects: vi.fn(async () => []),
  getTerminalHelperStatus: vi.fn(async () => ({
    command: 'codiff',
    installed: true,
    path: '/usr/local/bin/codiff',
  })),
  getUpdateStatus: vi.fn(async () => ({
    currentVersion: '1.9.2',
    phase: 'idle' as const,
  })),
  increaseCodeFontSize: vi.fn(async () => {}),
  installAgentSkill: vi.fn(async () => ({
    installed: true,
    path: '/Users/reviewer/.codex/skills/codiff',
  })),
  installTerminalHelper: vi.fn(async () => ({
    command: 'codiff',
    installed: true,
    path: '/usr/local/bin/codiff',
  })),
  isWindowFullScreen: vi.fn(async () => false),
  listReviewRequests: vi.fn(async () => ({ entries: [] })),
  markWindowReady: vi.fn(),
  onConfigChanged: vi.fn(() => () => {}),
  onCopyPendingCommentsRequest: vi.fn(() => () => {}),
  onFindInDiffs: vi.fn(() => () => {}),
  onKeyboardLayoutChanged: vi.fn(() => () => {}),
  onMarkdownDocumentChanged: vi.fn(() => () => {}),
  onOpenReviewSource: vi.fn(() => () => {}),
  onRefreshRequest: vi.fn(() => () => {}),
  onRepositoryChanged: vi.fn(() => () => {}),
  onUpdateStatusChanged: vi.fn(() => () => {}),
  onWalkthroughCommitOutput: vi.fn(() => () => {}),
  onWalkthroughProgress: vi.fn(() => () => {}),
  onWindowFullScreenChanged: vi.fn(() => () => {}),
  openConfigFile: vi.fn(async () => {}),
  openFile: vi.fn(async () => {}),
  openReleasePage: vi.fn(async () => {}),
  openRepositoryFolder: vi.fn(async () => {}),
  resetCodeFontSize: vi.fn(async () => {}),
  resolvePullRequestUrl: vi.fn(async () => 'https://github.com/owner/repo/pull/1'),
  saveMarkdownDocument: vi.fn(async (request) => ({
    document: {
      content: request.content,
      id: `${request.kind}:${request.path}`,
      kind: request.kind,
      path: request.path,
      version: 'next-version',
    },
    status: 'saved' as const,
  })),
  saveRepositoryFile: vi.fn(async (request) => ({
    document: { ...request, version: 'next-version' },
    status: 'saved' as const,
  })),
  selectRepositoryFolder: vi.fn(async () => undefined),
  setDiffStyle: vi.fn(async () => {}),
  setDiffView: vi.fn(async () => {}),
  setPullRequestFileViewed: vi.fn(async () => {}),
  setShowOutdated: vi.fn(async () => {}),
  setWordWrap: vi.fn(async () => {}),
  shareWalkthrough: vi.fn(async () => ({
    status: 'uploaded' as const,
    url: 'https://codiff.dev/w/test',
  })),
  showInFolder: vi.fn(async () => {}),
  submitPullRequestComment: vi.fn(async () => {
    throw new Error('Unexpected pull request comment submit.');
  }),
  submitPullRequestReview: vi.fn(async () => {}),
  updateWalkthroughCommitMessage: vi.fn(async () => ({
    reason: 'Unavailable in tests.',
    status: 'unavailable' as const,
  })),
  ...overrides,
});

const createNarrativeWalkthroughFixture = (
  hunks: ReadonlyArray<{
    added: number;
    path: string;
    status: ChangedFile['status'];
  }>,
) =>
  ({
    agent: 'codex',
    chapters: [
      {
        blurb: 'Review the implementation.',
        icon: 'gear',
        id: 'impl',
        stops: [
          {
            added: hunks.reduce((sum, hunk) => sum + hunk.added, 0),
            deleted: 1,
            hunkIds: hunks.map((hunk) => `${hunk.path}:unstaged:h1`),
            hunks: hunks.map((hunk) => ({
              added: hunk.added,
              anchor: {
                display: hunk.path,
                sectionId: `${hunk.path}:unstaged`,
                side: 'both',
              },
              deleted: hunk.path === 'src/app.ts' ? 1 : 0,
              id: `${hunk.path}:unstaged:h1`,
              path: hunk.path,
              status: hunk.status,
            })),
            id: 'implementation-path',
            importance: 'critical',
            prose: 'Review these changes.',
            title: 'Implementation path',
          },
        ],
        title: 'Implementation',
      },
    ],
    focus: 'Focus.',
    generatedAt: '2026-06-07T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'main', root: '/repo' },
    source: { type: 'working-tree' },
    support: [],
    title: 'Narrative',
    version: 4,
  }) satisfies NarrativeWalkthrough;

const dispatchModifiedKey = (key: string, shiftKey = false) => {
  const isMac = navigator.platform.toLowerCase().includes('mac');
  window.dispatchEvent(
    new KeyboardEvent('keydown', { ctrlKey: !isMac, key, metaKey: isMac, shiftKey }),
  );
};

const renderAppForOpenFileShortcut = async (file: ChangedFile) => {
  const openFile = vi.fn(async () => {});

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [file],
    })),
    openFile,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.querySelector('.codiff-file-header')).not.toBeNull();
  });

  return {
    container,
    openFile,
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

const openDiffSearch = async (container: HTMLElement) => {
  await act(async () => dispatchModifiedKey('f'));
  await waitFor(() => expect(container.querySelector('.diff-search-input')).not.toBeNull());
  return container.querySelector<HTMLInputElement>('.diff-search-input')!;
};

const pressSearchKey = async (input: HTMLInputElement, key: string, shiftKey = false) => {
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, shiftKey }),
    );
  });
};

test('find reopens immediately after Escape and after the close button', async () => {
  await using view = await renderAppForOpenFileShortcut(createChangedFile('app.ts'));
  const { container } = view;
  await pressSearchKey(await openDiffSearch(container), 'Escape');
  expect(container.querySelector('.diff-search-input')).toBeNull();
  await openDiffSearch(container);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Close search"]')!.click(),
  );
  expect(container.querySelector('.diff-search-input')).toBeNull();
  await openDiffSearch(container);
});

const searchSection = (path: string, kind: 'staged' | 'unstaged', contents: string) => ({
  ...createChangedFile(path, {
    kind,
    patch: `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-original\n+${contents}\n`,
  }).sections[0]!,
  loadState: 'ready' as const,
  newFile: { contents: contents + '\n', name: path },
  oldFile: { contents: 'original\n', name: path },
});

test('find reveals Markdown source and restores the preview when closed', async () => {
  const path = 'notes.md';
  await using view = await renderAppForOpenFileShortcut({
    ...createChangedFile(path),
    sections: [searchSection(path, 'unstaged', 'Changed')],
  });
  const { container } = view;
  const preview = () => container.querySelector('.codiff-markdown-diff');
  await waitFor(() => expect(preview()).not.toBeNull());
  const input = await openDiffSearch(container);
  await setInputValue(input, 'original');
  await waitFor(() =>
    expect(container.querySelector('.diff-search-count')?.textContent).toBe('1/1'),
  );
  expect(preview()).toBeNull();
  await setInputValue(input, 'Changed');
  await waitFor(() =>
    expect(container.querySelector('.diff-search-count')?.textContent).toBe('1/1'),
  );
  await pressSearchKey(input, 'Escape');
  await waitFor(() => expect(preview()).not.toBeNull());
});

test('find reveals a match in the second section of a viewed file', async () => {
  const path = 'app.ts';
  const file = createChangedFile(path);
  window.localStorage.setItem('codiff:viewed:/repo', JSON.stringify({ [path]: file.fingerprint }));
  await using view = await renderAppForOpenFileShortcut({
    ...file,
    sections: [searchSection(path, 'staged', 'first'), searchSection(path, 'unstaged', 'needle')],
  });
  const { container } = view;
  expect(container.querySelector('.codiff-file-header.collapsed')).not.toBeNull();
  await setInputValue(await openDiffSearch(container), 'needle');
  await waitFor(() => {
    expect(container.querySelector('.diff-search-count')?.textContent).toBe('1/1');
    expect(container.querySelector('.codiff-file-header.collapsed')).toBeNull();
  });
  expect(container.querySelector('.codiff-file-header.viewed')).not.toBeNull();
});

test('find includes current and former paths and cycles between content and headers', async () => {
  const path = 'src/Needle.ts';
  await using view = await renderAppForOpenFileShortcut({
    ...createChangedFile(path),
    oldPath: 'src/before.ts',
    sections: [searchSection(path, 'unstaged', 'needle')],
  });
  const { container } = view;
  const input = await openDiffSearch(container);
  const count = () => container.querySelector('.diff-search-count')?.textContent;
  await setInputValue(input, 'before');
  await waitFor(() => expect(count()).toBe('1/1'));
  expect(container.querySelector('.codiff-file-old-path.search-match')).not.toBeNull();
  await setInputValue(input, 'needle');
  await waitFor(() => expect(count()).toBe('1/2'));
  await pressSearchKey(input, 'Enter');
  expect(count()).toBe('2/2');
  expect(container.querySelector('.codiff-header-path.search-match')).not.toBeNull();
  await pressSearchKey(input, 'Enter', true);
  expect(count()).toBe('1/2');
  await act(async () => container.querySelector<HTMLButtonElement>('.diff-search-case')!.click());
  await waitFor(() => expect(count()).toBe('1/1'));
  expect(container.querySelector('.codiff-header-path.search-match')).toBeNull();
});

test('find wraps across file paths using both navigation buttons', async () => {
  const files = ['src/first.ts', 'src/second.ts'].map((path) => createChangedFile(path));
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({ ...repositoryState, files }),
  });
  await using view = await renderReact(<App />);
  const { container } = view;
  const count = () => container.querySelector('.diff-search-count')?.textContent;
  await setInputValue(await openDiffSearch(container), 'src/');
  await waitFor(() => expect(count()).toBe('1/2'));
  const click = async (direction: 'Next' | 'Previous') =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${direction} match"]`)!.click(),
    );
  await click('Previous');
  expect(count()).toBe('2/2');
  await click('Next');
  expect(count()).toBe('1/2');
});

test('typing during diff search keeps the current reads and loads each section once', async () => {
  const files = Array.from({ length: 15 }, (_, index) => {
    const file = createChangedFile('search-' + index + '.ts');
    return {
      ...file,
      sections: file.sections.map((section) => ({ ...section, loadState: 'ready' as const })),
    };
  });
  const gate = Promise.withResolvers<void>();
  const load = vi.fn(async ({ path }: { path: string }) => {
    await gate.promise;
    const section = files.find((file) => file.path === path)!.sections[0];
    return {
      ...section,
      newFile: { cacheKey: path + ':new', contents: 'needle\n', name: path },
      oldFile: { contents: 'old\n', name: path },
    };
  });
  window.codiff = createCodiffMock({
    getDiffSectionContent: load,
    getRepositoryState: async () => ({ ...repositoryState, files }),
  });
  await using view = await renderReact(<App />);
  // Rendering the Edit buttons must not fetch full file contents.
  expect(load).not.toHaveBeenCalled();
  const input = await openDiffSearch(view.container);
  await setInputValue(input, 'n');
  await setInputValue(input, 'needle');
  expect(load).toHaveBeenCalledTimes(3);
  await act(async () => gate.resolve());
  await waitFor(() =>
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('15'),
  );
  await pressSearchKey(input, 'Enter');
  await waitFor(() =>
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('1/15'),
  );
  expect(load).toHaveBeenCalledTimes(files.length);
  expect(new Set(load.mock.calls.map(([request]) => request.path)).size).toBe(files.length);

  const matchCase = view.container.querySelector<HTMLButtonElement>('.diff-search-case')!;
  expect(matchCase.getAttribute('aria-pressed')).toBe('false');
  await setInputValue(input, 'Needle');
  await waitFor(() =>
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('1/15'),
  );
  await act(async () => {
    matchCase.click();
  });
  await waitFor(() => {
    expect(matchCase.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('0/0');
  });
});

test('displays a diff while setup status and history are still pending', async () => {
  const getAgentSkillStatus = vi.fn(() => new Promise<never>(() => {}));
  const getRepositoryHistory = vi.fn(
    () => new Promise<Awaited<ReturnType<Window['codiff']['getRepositoryHistory']>>>(() => {}),
  );
  window.codiff = createCodiffMock({
    getAgentSkillStatus,
    getRepositoryHistory,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
    })),
    getTerminalHelperStatus: vi.fn(() => new Promise<never>(() => {})),
  });
  await using view = await renderReact(<App />);
  await waitFor(() => {
    expect(view.container.querySelector('.codiff-file-header')).not.toBeNull();
    expect(view.container.querySelector('.loading')).toBeNull();
  });
  await waitFor(() => {
    expect(getRepositoryHistory).toHaveBeenCalledOnce();
  });
  await waitFor(() => expect(getAgentSkillStatus).toHaveBeenCalledOnce());
  await waitFor(() => expect(window.codiff.markWindowReady).toHaveBeenCalledOnce());
});

test('the first review layout uses the loaded preferences', async () => {
  const config = Promise.withResolvers<ReturnType<typeof createDefaultConfig>>();
  const nextConfig = createDefaultConfig();
  nextConfig.settings.codeFontSize = 17;
  window.codiff = createCodiffMock({ getConfig: vi.fn(() => config.promise) });
  await using view = await renderReact(<App />);
  expect(view.container.querySelector('.app-shell')).toBeNull();
  expect(window.codiff.markWindowReady).not.toHaveBeenCalled();
  await act(async () => config.resolve(nextConfig));
  await waitFor(() => {
    expect(view.container.querySelector('.app-shell')).not.toBeNull();
    expect(document.documentElement.style.getPropertyValue('--font-diff-size')).toBe('17px');
    expect(window.codiff.markWindowReady).toHaveBeenCalledOnce();
  });
});

test('unavailable preferences still reveal the review with defaults', async () => {
  window.codiff = createCodiffMock({
    getConfig: vi.fn(async () => {
      throw new Error('Unavailable');
    }),
  });
  await using view = await renderReact(<App />);
  await waitFor(() => {
    expect(view.container.querySelector('.app-shell')).not.toBeNull();
    expect(window.codiff.markWindowReady).toHaveBeenCalledOnce();
  });
});

test('a failed background history request does not hide the diff', async () => {
  const getRepositoryHistory = vi.fn(async () => {
    throw new Error('History is unavailable');
  });
  window.codiff = createCodiffMock({
    getRepositoryHistory,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
    })),
  });
  await using view = await renderReact(<App />);
  await waitFor(() => expect(getRepositoryHistory).toHaveBeenCalledOnce());
  expect(view.container.querySelector('.codiff-file-header')).not.toBeNull();
  expect(view.container.textContent).not.toContain('History is unavailable');
});

test('displays the repository while its initial walkthrough is being generated', async () => {
  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough: vi.fn(() => new Promise<never>(() => {})),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
    })),
  });
  await using view = await renderReact(<App />);
  await waitFor(() => {
    expect(view.container.querySelector('.app-shell')).not.toBeNull();
    expect(view.container.querySelector('.loading')).toBeNull();
    expect(view.container.textContent).toContain('app.ts');
  });
});

test('code font preferences update root CSS variables', async () => {
  const nextConfig = createDefaultConfig();
  nextConfig.settings.codeFontFamily = 'JetBrains Mono';
  nextConfig.settings.codeFontSize = 14;
  window.codiff = createCodiffMock({
    getConfig: vi.fn(async () => nextConfig),
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    expect(document.documentElement.style.getPropertyValue('--font-diff-mono')).toBe(
      '"JetBrains Mono", monospace',
    );
    expect(document.documentElement.style.getPropertyValue('--font-diff-size')).toBe('14px');
    expect(document.documentElement.style.getPropertyValue('--font-diff-line-height')).toBe('22px');
  });

  await act(async () => root.unmount());
  container.remove();
});

test('empty code font family removes the root CSS variable', async () => {
  document.documentElement.style.setProperty('--font-diff-mono', 'stale');
  window.codiff = createCodiffMock();

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    expect(document.documentElement.style.getPropertyValue('--font-diff-mono')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--font-diff-size')).toBe('13px');
    expect(document.documentElement.style.getPropertyValue('--font-diff-line-height')).toBe('20px');
  });

  await act(async () => root.unmount());
  container.remove();
});

test('stale persisted collapsed sidebar state does not hide the sidebar on launch', async () => {
  window.localStorage.setItem('codiff:sidebar-collapsed', 'true');
  window.codiff = createCodiffMock();

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(app.container.querySelector('.app-shell')?.classList.contains('sidebar-collapsed')).toBe(
      false,
    );
    expect(app.container.querySelector('.sidebar')).not.toBeNull();
    expect(app.container.querySelector('.sidebar [role="tablist"]')).not.toBeNull();
  });

  const topBar = app.container.querySelector('.review-top-bar');
  expect(topBar?.querySelector(':scope > .review-mode-control')).toBeNull();
  const modeControl = app.container.querySelector('.sidebar .review-mode-control');
  const modes = modeControl?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [];
  expect([...modes].map((mode) => mode.textContent)).toEqual([
    'Walkthrough',
    'Tree',
    'History',
    'PRs',
  ]);
  const sidebarToggle = topBar?.querySelector<HTMLButtonElement>('.sidebar-toggle-button');
  await act(async () => sidebarToggle?.click());
  expect(app.container.querySelector('.app-shell')?.classList.contains('sidebar-collapsed')).toBe(
    true,
  );
  expect(app.container.querySelector('.review-top-bar')).toBe(topBar);
  expect(app.container.querySelector('.sidebar .review-mode-control')).toBeNull();
  const tree = topBar?.querySelector<HTMLButtonElement>(
    ':scope > .review-mode-control [aria-label="Tree"]',
  );
  expect(tree).toBeTruthy();
  await act(async () => tree?.click());
  expect(topBar?.querySelector(':scope > .review-mode-control')).toBeNull();
  expect(
    app.container.querySelector('.sidebar [aria-label="Tree"]')?.getAttribute('aria-selected'),
  ).toBe('true');
});

test('a missing PR offers a confirmed remote and opens its diff only on click', async () => {
  const url = 'https://github.com/react/react/pull/38904';
  const getRepositoryState = vi.fn(async (source?: ReviewSource) => {
    if (source?.type === 'pull-request' && source.url === url) {
      return { ...repositoryState, source };
    }
    throw new Error(
      "Error invoking remote method 'codiff:getRepositoryState': Error: PR #38904 not found on cpojer/react",
    );
  });
  const findPullRequestAlternatives = vi.fn(async () => [{ repo: 'react/react', url }]);
  window.codiff = createCodiffMock({ findPullRequestAlternatives, getRepositoryState });
  await using app = await renderReact(<App />);
  const button = () =>
    [...app.container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Open #38904 on react/react',
    );
  await waitFor(() => expect(button()).toBeTruthy());
  expect(app.container.textContent).toContain('PR #38904 not found on cpojer/react');
  expect(findPullRequestAlternatives).toHaveBeenCalledWith(
    'https://github.com/cpojer/react/pull/38904',
  );
  expect(getRepositoryState).toHaveBeenCalledTimes(1);
  await act(async () => button()!.click());
  await waitFor(() => expect(button()).toBeUndefined());
  expect(getRepositoryState).toHaveBeenLastCalledWith({
    provider: 'github',
    type: 'pull-request',
    url,
  });
  expect(app.container.querySelector('.empty-panel')).toBeNull();
});

test('keeps source-loading errors in the open-source dialog', async () => {
  const openReviewSourceListeners: Array<Parameters<Window['codiff']['onOpenReviewSource']>[0]> =
    [];
  const getRepositoryState = vi.fn(async (source?: ReviewSource) => {
    if (source?.type === 'branch-working-tree') {
      throw new Error(`Branch "${source.ref}" does not exist in this repository.`);
    }
    return repositoryState;
  });
  window.codiff = createCodiffMock({
    getRepositoryState,
    onOpenReviewSource: vi.fn((callback) => {
      openReviewSourceListeners.push(callback);
      return () => {};
    }),
  });

  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.app-shell')).not.toBeNull());

  await act(async () => openReviewSourceListeners[0]?.('branch'));
  const input = app.container.querySelector<HTMLInputElement>('#open-review-source-input');
  const form = app.container.querySelector('form.open-review-source-dialog');
  if (!input || !form) {
    throw new Error('Expected the open branch dialog.');
  }

  await setInputValue(input, 'missing-branch');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  await waitFor(() => {
    expect(app.container.querySelector('[role="alert"]')?.textContent).toBe(
      'Branch "missing-branch" does not exist in this repository.',
    );
  });
  expect(app.container.querySelector('.open-review-source-dialog')).not.toBeNull();
  expect(app.container.querySelector('.app-shell')).not.toBeNull();
  expect(app.container.textContent).not.toContain('Unable to read repository');
});

test('web review sends a saved comment only on request and hides desktop actions', async () => {
  const file = createChangedFile('src/app.ts');
  const sendFeedback = vi.fn(async (_text: string) => 'Codex');
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({
      ...repositoryState,
      files: [file],
      savedDrafts: [
        {
          body: 'Check the return value.',
          filePath: file.path,
          id: 'one',
          lineNumber: 1,
          sectionId: file.sections[0].id,
          side: 'additions',
        },
      ],
    }),
    sendFeedback,
    webPanel: true,
  });
  await using view = await renderReact(<App />);
  const send = () =>
    view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Send review comments to your agent"]',
    );
  await waitFor(() => expect(send()?.getAttribute('aria-disabled')).toBe('false'));
  expect(view.container.querySelector('[aria-label="Copy 1 review comment"]')).not.toBeNull();
  expect(view.container.querySelector('.review-commit-button')).toBeNull();
  expect(view.container.querySelector('[role="tab"][aria-label="PRs"]')).toBeNull();
  expect(view.container.querySelector('[role="tab"][aria-label="History"]')).not.toBeNull();
  expect(sendFeedback).not.toHaveBeenCalled();
  await act(async () => send()!.click());
  expect(sendFeedback).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('Check the return value.'),
    [{ body: 'Check the return value.', id: 'one' }],
  );
  expect(sendFeedback.mock.calls[0][0]).toContain(file.path);
  expect(send()?.getAttribute('aria-disabled')).toBe('true');
  expect(send()?.textContent).toBe('Send');
  await act(async () => send()!.click());
  expect(sendFeedback).toHaveBeenCalledTimes(1);
});

const emptyReviewActions = (container: HTMLElement) =>
  [...container.querySelectorAll('.empty-review-actions button')].map(
    (button) => button.textContent,
  );

test('web feedback skips delivered versions and keeps edits made during a send', async () => {
  const file = createChangedFile('src/app.ts');
  const draft = {
    filePath: file.path,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } as const;
  const deferred = Promise.withResolvers<string>();
  const sendFeedback = vi.fn(async (_text: string) => deferred.promise);
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({
      ...repositoryState,
      files: [file],
      savedDrafts: [
        { ...draft, body: 'Original', id: 'one' },
        {
          ...draft,
          body: 'Already queued',
          feedback: { body: 'Already queued', status: 'Queued for Codex' },
          id: 'two',
          lineNumber: 900,
        },
      ],
    }),
    sendFeedback,
    webPanel: true,
  });
  await using view = await renderReact(<App />);
  const editor = () =>
    view.container.querySelector<HTMLElement & { editor: Editor }>('.review-comment-input.tiptap');
  const button = () =>
    view.container.querySelector<HTMLButtonElement>(
      '[title="Send review comments to your agent"]',
    )!;
  await waitFor(() => expect(editor()).not.toBeNull());
  await act(async () => button().click());
  expect(button().disabled).toBe(true);
  expect(sendFeedback.mock.calls[0][0]).not.toContain('Already queued');
  await act(async () => {
    editor()!.focus();
    editor()!.editor.commands.setContent('Updated', { emitUpdate: true });
  });
  await act(async () => deferred.resolve('Queued for Codex'));
  await waitFor(() => expect(button().disabled).toBe(false));
  await act(async () => button().click());
  expect(sendFeedback).toHaveBeenLastCalledWith(expect.stringContaining('Updated'), [
    { body: 'Updated', id: 'one' },
  ]);
  expect(sendFeedback).toHaveBeenCalledTimes(2);
});

test('an empty web review offers the latest commit but not pull requests', async () => {
  window.codiff = createCodiffMock({ webPanel: true });
  await using web = await renderReact(<App />);
  await waitFor(() => expect(emptyReviewActions(web.container)).toEqual(['Latest commit']));
  window.codiff = createCodiffMock();
  await using desktop = await renderReact(<App />);
  await waitFor(() =>
    expect(emptyReviewActions(desktop.container)).toEqual(['Latest commit', 'Browse PRs']),
  );
});

test('web review lists drafts the diff no longer shows until they are discarded', async () => {
  const file = createChangedFile('src/app.ts');
  const sectionId = file.sections[0].id;
  const draft = { filePath: file.path, lineNumber: 1, sectionId, side: 'additions' } as const;
  const savedDrafts = [
    { ...draft, body: 'Still on its line.', id: 'shown' },
    { ...draft, body: 'Its line is gone.', id: 'line', lineNumber: 900 },
    { ...draft, body: 'Its commit is gone.', id: 'section', sectionId: 'src/app.ts:old' },
    { ...draft, body: 'Its file is gone.', filePath: 'src/gone.ts', id: 'file' },
  ];
  const sendFeedback = vi.fn(async (_text: string) => 'Codex');
  const mock = (options: Partial<Window['codiff']>) =>
    createCodiffMock({
      getRepositoryState: async () => ({ ...repositoryState, files: [file], savedDrafts }),
      ...options,
    });
  window.codiff = mock({ sendFeedback, webPanel: true });
  await using view = await renderReact(<App />);
  const list = () => view.container.querySelector<HTMLDetailsElement>('.earlier-review-drafts');
  const send = () =>
    act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('[title="Send review comments to your agent"]')!
        .click(),
    );
  await waitFor(() => expect(list()?.textContent).toContain('(3)'));
  expect(list()!.open).toBe(false);
  expect(list()!.textContent).not.toContain('Still on its line.');
  await send();
  expect(sendFeedback.mock.lastCall![0]).toContain('Its commit is gone.');

  for (let remaining = 3; remaining > 0; remaining -= 1) {
    await act(async () =>
      [...list()!.querySelectorAll('button')]
        .find((button) => button.textContent === 'Discard')!
        .click(),
    );
  }
  expect(list()).toBeNull();
  await send();
  expect(sendFeedback).toHaveBeenCalledTimes(1);

  window.codiff = mock({});
  await using desktop = await renderReact(<App />);
  await waitFor(() =>
    expect(desktop.container.querySelector('[aria-label="Copy 4 review comments"]')).not.toBeNull(),
  );
  expect(desktop.container.querySelector('.earlier-review-drafts')).toBeNull();
});

test.each([
  ['', 'pointer'],
  ['Old text.', 'pointer'],
  ['', 'accessibility'],
  ['Old text.', 'accessibility'],
])('web review sends text typed after "%s" on the first %s click', async (body, method) => {
  const file = createChangedFile('src/app.ts');
  const sendFeedback = vi.fn(async (_text: string) => 'Codex');
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({
      ...repositoryState,
      files: [file],
      savedDrafts: [
        {
          body,
          filePath: file.path,
          id: 'one',
          lineNumber: 1,
          sectionId: file.sections[0].id,
          side: 'additions',
        },
      ],
    }),
    sendFeedback,
    webPanel: true,
  });
  await using view = await renderReact(<App />);
  const input = () =>
    view.container.querySelector<HTMLElement & { editor: Editor }>('.review-comment-input.tiptap');
  await waitFor(() => expect(input()).not.toBeNull());
  await act(async () => {
    input()!.focus();
    input()!.editor.commands.setContent('Latest text.', { emitUpdate: true });
  });
  const send = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Send review comments to your agent"]',
  )!;
  expect(send.getAttribute('aria-disabled')).toBe('false');

  await act(async () => {
    if (method === 'accessibility') {
      send.focus();
      await Promise.resolve();
      send.click();
      return;
    }
    window.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 1 }));
    input()!.blur();
    window.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 1 }));
    send.click();
  });
  expect(sendFeedback).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Latest text.'), [
    { body: 'Latest text.', id: 'one' },
  ]);
});

test('top bar source menu opens the review source dialog', async () => {
  window.codiff = createCodiffMock();

  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.app-shell')).not.toBeNull());

  const trigger = app.container.querySelector<HTMLButtonElement>(
    '.review-top-bar .open-review-source-trigger',
  );
  if (!trigger) {
    throw new Error('Expected the open review source trigger in the top bar.');
  }
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  const pullRequestItem = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === 'Open PR');
  if (!pullRequestItem) {
    throw new Error('Expected an Open PR menu item.');
  }
  await act(async () => {
    pullRequestItem.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  const input = app.container.querySelector<HTMLInputElement>('#open-review-source-input');
  expect(input?.placeholder).toBe('PR number or URL');
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

test('local paths abbreviate the home directory and copy the absolute checkout without opening it', async () => {
  const root = '/Users/ada/Projects/engine';
  const openRepositoryFolder = vi.fn(async () => {});
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({ ...repositoryState, launchPath: root, root }),
    openRepositoryFolder,
  });

  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.app-shell')).not.toBeNull());

  const label = app.container.querySelector<HTMLElement>('.sidebar .review-repository-path');
  if (!label) {
    throw new Error('Expected the repository label in the sidebar.');
  }
  expect(label.tagName).toBe('SPAN');
  expect(label.textContent).toBe('~/Projects/engine');
  expect(label.getAttribute('aria-label')).toBe(root);
  expect(app.container.querySelector('.empty-panel .nkzw-path')?.textContent).toBe(
    '~/Projects/engine',
  );
  const setData = vi.fn();
  const copy = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copy, 'clipboardData', { value: { setData } });
  label.dispatchEvent(copy);
  expect(setData).toHaveBeenCalledWith('text/plain', root);
  expect(label.tabIndex).toBe(0);
  expect(app.container.querySelector('a.review-repository-path')).toBeNull();
  expect(app.container.querySelector('button.review-repository-path')).toBeNull();

  await act(async () => {
    label.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  expect(openRepositoryFolder).not.toHaveBeenCalled();
});

test('local reviews show the branch under the sidebar tabs and the source in the window bar', async () => {
  window.codiff = createCodiffMock();

  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.app-shell')).not.toBeNull());

  const branch = app.container.querySelector<HTMLElement>(
    '.sidebar .review-navigation .review-repository [title="main"]',
  );
  expect(branch?.textContent).toBe('main');
  expect(branch?.getAttribute('title')).toBe('main');
  expect(app.container.querySelector('.review-top-bar .review-source-title')?.textContent).toBe(
    'Local changes',
  );
});

test('empty repository state fills the review pane for centered layout', async () => {
  window.codiff = createCodiffMock();

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    const emptyState = container.querySelector<HTMLElement>('.review > .empty-state');
    expect(emptyState?.textContent).toContain('No local changes');
  });
  const css = readFileSync(resolve('core/App.css'), 'utf8');
  const emptyStateRule = css.match(/\.review > \.empty-state \{([^}]*)\}/)?.[1];
  expect(emptyStateRule).toContain('flex: 1;');
  expect(emptyStateRule).toContain('min-width: 0;');
  expect(emptyStateRule).toContain('width: 100%;');

  await act(async () => root.unmount());
  container.remove();
});

test('showWhitespace config changes reload the current repository state', async () => {
  let configListener: ((config: ReturnType<typeof createDefaultConfig>) => void) | null = null;
  const nextConfig = createDefaultConfig();
  nextConfig.settings.showWhitespace = true;
  const initialState = {
    ...repositoryState,
    files: [createChangedFile('src/initial.ts')],
  };
  const reloadedState = {
    ...repositoryState,
    files: [createChangedFile('src/reloaded.ts')],
  };
  const getRepositoryState = vi
    .fn<Window['codiff']['getRepositoryState']>()
    .mockResolvedValueOnce(initialState)
    .mockResolvedValueOnce(reloadedState);
  window.codiff = createCodiffMock({
    getRepositoryState,
    onConfigChanged: vi.fn((callback) => {
      configListener = callback;
      return () => {};
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    expect(container.textContent).toContain('src/initial.ts');
  });

  await act(async () => {
    configListener?.(nextConfig);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  await waitFor(() => {
    expect(container.textContent).toContain('src/reloaded.ts');
  });
  expect(getRepositoryState).toHaveBeenLastCalledWith({ type: 'working-tree' });

  await act(async () => root.unmount());
  container.remove();
});

test('the commit panel submits only selected files and refreshes the working tree', async () => {
  const a = createChangedFile('src/a.ts'),
    b = createChangedFile('src/b.ts');
  const getRepositoryState = vi.fn(async () => ({ ...repositoryState, files: [a, b] }));
  window.codiff = createCodiffMock({ getRepositoryState });
  await using app = await renderReact(<App />);
  const button = () => app.container.querySelector<HTMLButtonElement>('.review-commit-button');
  await waitFor(() => expect(button()).toBeTruthy());
  await act(async () => button()!.click());
  const input = app.container.querySelector<HTMLInputElement>('.wt-commit-subject-field')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'Keep the second file',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
    app.container.querySelector<HTMLButtonElement>('.wt-stage-file')!.click();
  });
  getRepositoryState.mockResolvedValue({ ...repositoryState, files: [a] });
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', metaKey: true }),
    );
  });
  expect(window.codiff.createWalkthroughCommit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ paths: [b.path], subject: 'Keep the second file' }),
  );
  await waitFor(() => expect(app.container.querySelector('.wt-commit')).toBeNull());
  expect(app.container.querySelector('.review-progress')?.textContent).toContain('0 of 1 viewed');
});

test('amend previews the previous message, keeps the new draft separate and submits the selected files', async () => {
  const previous = { body: 'Original summary', hash: 'abc123456789', subject: 'Previous subject' };
  window.codiff = createCodiffMock({
    getPreviousCommit: vi.fn(async () => previous),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/a.ts'), createChangedFile('src/b.ts')],
    })),
  });
  await using app = await renderReact(<App />);
  const button = (name: string) => app.container.querySelector<HTMLButtonElement>(name)!;
  const input = () => app.container.querySelector<HTMLInputElement>('.wt-commit-subject-field')!;
  const edit = async (subject: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input(),
        subject,
      );
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  await waitFor(() => expect(button('.review-commit-button')).toBeTruthy());
  await act(async () => button('.review-commit-button').click());
  expect(button('.wt-commit-btn').matches('[data-tone="success"]')).toBe(true);
  await edit('New draft');
  await act(async () => button('.wt-stage-file').click());
  await act(async () => button('.wt-commit-amend').click());
  expect(window.codiff.createWalkthroughCommit).not.toHaveBeenCalled();
  expect(input().value).toBe(previous.subject);
  expect(button('.wt-commit-btn').textContent).toContain('Amend');
  expect(button('.wt-commit-btn').matches('[data-tone="success"]')).toBe(true);
  await edit('Temporary edit');
  await act(async () => button('.wt-commit-amend').click());
  expect(input().value).toBe('New draft');
  await act(async () => button('.wt-commit-amend').click());
  await edit('Updated subject');
  await act(async () => button('.wt-commit-btn').click());
  expect(window.codiff.createWalkthroughCommit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      amendHead: previous.hash,
      body: previous.body,
      paths: ['src/b.ts'],
      subject: 'Updated subject',
    }),
  );
});

test('toolbar toggles the commit panel alongside the file tree', async () => {
  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/change.ts')],
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });

  await waitFor(() => {
    expect(container.querySelector('.review-commit-button')?.textContent).toBe('Commit');
  });

  await act(async () => {
    container.querySelector<HTMLButtonElement>('.review-commit-button')?.click();
  });

  await waitFor(() => {
    expect(container.querySelector('.wt-commit')).not.toBeNull();
    expect(container.querySelector('.review-commit-button')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(container.querySelector('.ib-side .wt-stage-files')).not.toBeNull();
    expect(container.querySelector('.sidebar .file-tree-shell')).not.toBeNull();
  });

  await act(async () => {
    container.querySelector<HTMLButtonElement>('.review-commit-button')?.click();
  });

  await waitFor(() => {
    expect(container.querySelector('.wt-commit')).toBeNull();
    expect(container.querySelector('.review-commit-button')?.textContent).toBe('Commit');
  });

  await act(async () => root.unmount());
  container.remove();
});

test('history summarizes the selected commit independently of file and history filters', async () => {
  let resolveCommit: ((state: RepositoryState) => void) | undefined;
  const commitSource = { ref: 'aaa1111', type: 'commit' } satisfies ReviewSource;
  const emptySource = { ref: 'bbb2222', type: 'commit' } satisfies ReviewSource;
  const files = [
    createChangedFile('src/app.ts', {
      patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1,3 @@\n-old\n+one\n+two\n+three\n',
    }),
    createChangedFile('tests/app.ts', {
      patch: 'diff --git a/tests/app.ts b/tests/app.ts\n@@ -1,2 +1 @@\n-old\n-extra\n+new\n',
    }),
    createChangedFile('README.md'),
  ];
  window.codiff = createCodiffMock({
    getRepositoryHistory: vi.fn(async () => ({
      entries: [
        {
          author: 'Reviewer',
          committedAt: Date.now(),
          parents: [],
          ref: commitSource.ref,
          subject: 'Update tests',
        },
        {
          author: 'Reviewer',
          committedAt: Date.now(),
          parents: [],
          ref: emptySource.ref,
          subject: 'Empty commit',
        },
      ],
      root: '/repo',
    })),
    getRepositoryState: vi.fn((source?: ReviewSource) => {
      if (source?.type === 'commit' && source.ref === commitSource.ref) {
        return new Promise<RepositoryState>((resolve) => {
          resolveCommit = resolve;
        });
      }
      return Promise.resolve({
        ...repositoryState,
        files: source?.type === 'commit' ? [] : files,
        source: source ?? repositoryState.source,
      });
    }),
  });
  await using app = await renderReact(<App />);
  const counts = () =>
    [...app.container.querySelectorAll('.sidebar-summary-footer .change-size b')].map(
      (n) => n.textContent,
    );
  await waitFor(() => expect(counts()).toEqual(['9', '+1', '4', '+2']));
  await setInputValue(app.container.querySelector<HTMLInputElement>('.sidebar-search')!, 'README');
  await waitFor(() => expect(counts()).toEqual(['2', '0', '0', '0']));
  await act(async () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((button) => button.textContent === 'History')!
      .click(),
  );
  await waitFor(() => expect(counts()).toEqual(['9', '+1', '4', '+2']));
  await setInputValue(app.container.querySelector<HTMLInputElement>('.sidebar-search')!, 'tests');
  expect(counts()).toEqual(['9', '+1', '4', '+2']);
  const breakdown = app.container.querySelector('.sidebar-summary-footer .change-size');
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>('.history-entry[title="Update tests"]')!.click(),
  );
  expect(counts()).toEqual(['—', '—', '—', '—']);
  expect(app.container.querySelector('.sidebar-summary-footer .change-size')).toBe(breakdown);
  expect(app.container.querySelector('.sidebar-summary-footer[aria-busy="true"]')).not.toBeNull();
  await act(async () =>
    resolveCommit!({ ...repositoryState, files: [files[1]], source: commitSource }),
  );
  await waitFor(() => expect(counts()).toEqual(['3', '−1', '0', '0']));
  await setInputValue(app.container.querySelector<HTMLInputElement>('.sidebar-search')!, '');
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>('.history-entry[title="Empty commit"]')!.click(),
  );
  await waitFor(() => expect(counts()).toEqual(['—', '—', '—', '—']));
  expect(app.container.querySelector('.sidebar-summary-footer')).not.toBeNull();
});

test('repository reload restores the selected file when it still exists', async () => {
  const firstFile = createChangedFile('src/first.ts');
  const secondFile = createChangedFile('src/second.ts');
  const nextState = {
    ...repositoryState,
    files: [firstFile, secondFile],
  } satisfies RepositoryState;

  writeReloadSelection(nextState, secondFile.path);
  const openFile = vi.fn(async () => {});

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => nextState),
    openFile,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
      window.sessionStorage.clear();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.querySelector('.codiff-file-header')).not.toBeNull();
  });
  await act(async () => {
    dispatchModifiedKey('O', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openFile).toHaveBeenCalledWith(secondFile.path);
});

test('repository reload restores the selected file from the previous source', async () => {
  const firstFile = createChangedFile('src/first.ts');
  const secondFile = createChangedFile('src/second.ts');
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const nextState = {
    ...repositoryState,
    files: [firstFile, secondFile],
    source,
  } satisfies RepositoryState;
  const getRepositoryState = vi.fn(async (requestedSource?: ReviewSource) =>
    requestedSource?.type === 'commit' ? nextState : repositoryState,
  );

  writeReloadSelection(nextState, secondFile.path);
  const openFile = vi.fn(async () => {});

  window.codiff = createCodiffMock({
    getRepositoryState,
    openFile,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.querySelector('.codiff-file-header')).not.toBeNull();
  });
  await act(async () => {
    dispatchModifiedKey('O', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(openFile).toHaveBeenCalledWith(secondFile.path);
  expect(getRepositoryState).toHaveBeenCalledWith(source);
});

test('repository reload preserves a branch diff source even without a selected file', async () => {
  const source = {
    baseRef: 'base123',
    headRef: 'head123',
    ref: 'main',
    type: 'branch-diff',
  } satisfies ReviewSource;
  const nextState = {
    ...repositoryState,
    files: [],
    source,
  } satisfies RepositoryState;
  const getRepositoryState = vi.fn(async (requestedSource?: ReviewSource) =>
    requestedSource?.type === 'branch-diff' ? nextState : repositoryState,
  );

  writeReloadSelection(nextState, null);

  window.codiff = createCodiffMock({
    getRepositoryState,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
  });
  expect(getRepositoryState).toHaveBeenCalledWith(source);
});

const historyReview = {
  headSha: 'head',
  number: 1513,
  title: 'Fix the watcher',
  type: 'pull-request',
  url: 'https://github.com/owner/project/pull/1513',
} satisfies ReviewSource;
const historyEntry = (ref: string, subject: string) => ({
  author: 'Reviewer',
  committedAt: Date.now(),
  parents: [],
  ref,
  subject,
});
async function openReviewHistory(container: HTMLElement) {
  const history = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'History',
    );
  await waitFor(() => expect(history()).toBeTruthy());
  await act(async () => history()!.click());
  const tab = (value: string) =>
    container.querySelector<HTMLInputElement>(`.history-tabs input[value="${value}"]`)!;
  return {
    filter: () => container.querySelector<HTMLInputElement>('.sidebar-search')!,
    list: () => container.querySelector<HTMLElement>('.history-list')!,
    switchTo: (value: string) => act(async () => tab(value).click()),
    tab,
  };
}

test('History tabs restore each selection and filter and read local HEAD independently of PR history', async () => {
  const getRepositoryHistory = vi.fn<Window['codiff']['getRepositoryHistory']>(
    async (_, source) => ({
      entries: source
        ? [historyEntry('abc1234', 'Original change')]
        : [historyEntry('ddd0000', 'Latest commit'), historyEntry('e999056', 'Watcher follow-up')],
      root: '/repo',
    }),
  );
  const getRepositoryState = vi.fn(async (source?: ReviewSource) => ({
    ...repositoryState,
    source: source ?? historyReview,
  }));
  window.codiff = createCodiffMock({ getRepositoryHistory, getRepositoryState });
  await using app = await renderReact(<App />);
  const { filter, list, switchTo, tab } = await openReviewHistory(app.container);
  await waitFor(() => expect(list().textContent).toContain('Original change'));
  expect(tab('review').checked).toBe(true);
  expect(list().textContent).not.toContain('Uncommitted changes');
  await setInputValue(filter(), 'Original');
  list().scrollTop = 44;
  await switchTo('local');
  await waitFor(() => expect(tab('local').checked).toBe(true));
  expect(getRepositoryState).toHaveBeenLastCalledWith({ ref: 'ddd0000', type: 'commit' });
  expect(list().textContent).toContain('Uncommitted changes');
  expect(list().textContent).not.toContain('Original change');
  expect(filter().value).toBe('');
  await setInputValue(filter(), 'Watcher');
  await act(async () => list().querySelector<HTMLButtonElement>('.history-entry')!.click());
  await switchTo('review');
  await waitFor(() => expect(tab('review').checked).toBe(true));
  expect(list().scrollTop).toBe(44);
  expect(filter().value).toBe('Original');
  expect(getRepositoryState).toHaveBeenLastCalledWith(historyReview);
  expect(getRepositoryHistory).toHaveBeenCalledTimes(2);
  await switchTo('local');
  await waitFor(() => expect(tab('local').checked).toBe(true));
  expect(getRepositoryState).toHaveBeenLastCalledWith({ ref: 'e999056', type: 'commit' });
  expect(filter().value).toBe('Watcher');
  expect(list().querySelector('.selected')?.textContent).toContain('Watcher follow-up');
  expect(getRepositoryHistory).toHaveBeenCalledTimes(3);
});

test('switching history ignores late review entries and keeps the current tab usable on failure', async () => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<Window['codiff']['getRepositoryHistory']>>>();
  const getRepositoryHistory = vi.fn<Window['codiff']['getRepositoryHistory']>(async (_, source) =>
    source ? pending.promise : { entries: [], root: '/repo' },
  );
  const getRepositoryState = vi.fn(async (source?: ReviewSource) => ({
    ...repositoryState,
    source: source ?? historyReview,
  }));
  window.codiff = createCodiffMock({ getRepositoryHistory, getRepositoryState });
  await using app = await renderReact(<App />);
  const { list, switchTo, tab } = await openReviewHistory(app.container);
  await waitFor(() => expect(getRepositoryHistory).toHaveBeenCalledOnce());
  getRepositoryHistory.mockRejectedValueOnce(new Error('Checkout unavailable'));
  await switchTo('local');
  await waitFor(() =>
    expect(app.container.querySelector('.history-error')?.textContent).toContain(
      'Checkout unavailable',
    ),
  );
  expect(tab('review').checked).toBe(true);
  await switchTo('local');
  await waitFor(() => expect(tab('local').checked).toBe(true));
  expect(getRepositoryState).toHaveBeenLastCalledWith({ type: 'working-tree' });
  await act(async () =>
    pending.resolve({ entries: [historyEntry('abc1234', 'Late review commit')], root: '/repo' }),
  );
  expect(list().textContent).not.toContain('Late review commit');
  expect(list().textContent).toContain('Uncommitted changes');
  getRepositoryState.mockRejectedValueOnce(new Error('Review unavailable'));
  await switchTo('review');
  await waitFor(() =>
    expect(app.container.querySelector('.history-error')?.textContent).toContain(
      'Review unavailable',
    ),
  );
  expect(tab('local').checked).toBe(true);
  await switchTo('review');
  await waitFor(() => expect(list().textContent).toContain('Late review commit'));
  expect(app.container.querySelector('.history-error')).toBeNull();
});

test('returning to a revised PR reloads its commits instead of restoring the previous head', async () => {
  const updated = { ...historyReview, headSha: 'new' };
  window.codiff = createCodiffMock({
    getRepositoryHistory: vi.fn(async (_, source?: ReviewSource) => ({
      entries: [
        source?.type === 'pull-request'
          ? source.headSha === 'new'
            ? historyEntry('new', 'Revised change')
            : historyEntry('old', 'Original change')
          : historyEntry('local', 'Local commit'),
      ],
      root: '/repo',
    })),
    getRepositoryState: vi.fn(async (source?: ReviewSource) => ({
      ...repositoryState,
      source: source?.type === 'pull-request' ? updated : (source ?? historyReview),
    })),
  });
  await using app = await renderReact(<App />);
  const { filter, list, switchTo, tab } = await openReviewHistory(app.container);
  await waitFor(() => expect(list().textContent).toContain('Original change'));
  await setInputValue(filter(), 'Original');
  await switchTo('local');
  await waitFor(() => expect(tab('local').checked).toBe(true));
  await switchTo('review');
  await waitFor(() => expect(list().textContent).toContain('Revised change'));
  expect(list().textContent).not.toContain('Original change');
  expect(filter().value).toBe('');
});

test('branch history keeps branch diff available after selecting uncommitted changes', async () => {
  const branchSource = {
    baseRef: 'base123',
    headRef: 'head123',
    ref: 'main',
    type: 'branch-diff',
  } satisfies ReviewSource;
  const branchState = {
    ...repositoryState,
    branch: 'fork',
    source: branchSource,
  } satisfies RepositoryState;
  const workingTreeState = {
    ...repositoryState,
    branch: 'fork',
    source: { type: 'working-tree' },
  } satisfies RepositoryState;
  const getRepositoryState = vi.fn(async (requestedSource?: ReviewSource) =>
    requestedSource?.type === 'working-tree' ? workingTreeState : branchState,
  );

  window.codiff = createCodiffMock({
    getRepositoryHistory: vi.fn(async () => ({
      entries: [
        {
          author: 'Reviewer',
          committedAt: Date.now(),
          parents: [],
          ref: '99e7b27',
          subject: 'Add branch diff review mode',
        },
      ],
      root: '/repo',
    })),
    getRepositoryState,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const findButton = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    );

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(findButton('Committed only vs main')).toBeTruthy();
    expect(findButton('All changes vs main')).toBeTruthy();
  });
  await act(async () => {
    findButton('Uncommitted')?.click();
  });
  await waitFor(() => {
    expect(getRepositoryState).toHaveBeenCalledWith({ type: 'working-tree' });
    expect(findButton('Committed only vs main')).toBeTruthy();
  });
  await act(async () => {
    findButton('Committed only vs main')?.click();
  });
  await waitFor(() => {
    expect(getRepositoryState).toHaveBeenCalledWith(branchSource);
  });
});

test('repository reload restores branch diff scope after selecting uncommitted changes', async () => {
  const branchSource = {
    baseRef: 'base123',
    headRef: 'head123',
    ref: 'main',
    type: 'branch-diff',
  } satisfies ReviewSource;
  const workingTreeState = {
    ...repositoryState,
    branch: 'fork',
    source: { type: 'working-tree' },
  } satisfies RepositoryState;
  const getRepositoryHistory = vi.fn(async () => ({
    entries: [
      {
        author: 'Reviewer',
        committedAt: Date.now(),
        parents: [],
        ref: '99e7b27',
        subject: 'Add branch diff review mode',
      },
    ],
    root: '/repo',
  }));
  const getRepositoryState = vi.fn(async () => workingTreeState);

  writeReloadSelection(workingTreeState, null, branchSource);

  window.codiff = createCodiffMock({
    getRepositoryHistory,
    getRepositoryState,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const findButton = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    );

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(findButton('Committed only vs main')).toBeTruthy();
  });
  expect(getRepositoryState).toHaveBeenCalledWith({ type: 'working-tree' });
  expect(getRepositoryHistory).toHaveBeenCalledWith(expect.any(Number), branchSource);
});

test('repository reload does not let stale selection override launch source', async () => {
  const launchSource = {
    ref: 'main',
    type: 'branch-working-tree',
  } satisfies ReviewSource;
  const staleState = {
    ...repositoryState,
    source: { type: 'working-tree' },
  } satisfies RepositoryState;
  const branchState = {
    ...repositoryState,
    source: launchSource,
  } satisfies RepositoryState;
  const getRepositoryState = vi.fn(async (requestedSource?: ReviewSource) =>
    requestedSource?.type === 'working-tree' ? staleState : branchState,
  );

  writeReloadSelection(staleState, null);

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source: launchSource,
      walkthrough: false,
    })),
    getRepositoryState,
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
  });
  expect(getRepositoryState).toHaveBeenCalledWith(undefined);
  expect(getRepositoryState).not.toHaveBeenCalledWith(staleState.source);
});

test('repository reload colors only git status glyphs for files changed after reload', async () => {
  const unchangedFile = createChangedFile('src/unchanged.ts', {
    fingerprint: 'same',
  });
  const changedFileBeforeReload = createChangedFile('src/changed.ts', {
    fingerprint: 'before',
  });
  const changedFileAfterReload = createChangedFile('src/changed.ts', {
    fingerprint: 'after',
  });
  const previousState = {
    ...repositoryState,
    files: [unchangedFile, changedFileBeforeReload],
  } satisfies RepositoryState;
  const nextState = {
    ...repositoryState,
    files: [unchangedFile, changedFileAfterReload],
  } satisfies RepositoryState;

  writeReloadSelection(previousState, changedFileBeforeReload.path);

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => nextState),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    const shadowRoot = container.querySelector('file-tree-container')?.shadowRoot;
    const styleText =
      shadowRoot?.querySelector('style[data-codiff-reload-delta-git-status]')?.textContent ?? '';
    expect(styleText).toContain('[data-item-path="src/changed.ts"][data-item-git-status]');
    expect(styleText).not.toContain('[data-item-path="src/unchanged.ts"][data-item-git-status]');
    expect(styleText).toContain("> [data-item-section='git']");
    expect(
      shadowRoot?.querySelector(
        '[data-item-path="src/changed.ts"][data-item-git-status] > [data-item-section="git"]',
      ),
    ).toBeTruthy();
    expect(
      shadowRoot?.querySelector(
        '[data-item-path="src/unchanged.ts"][data-item-git-status] > [data-item-section="git"]',
      ),
    ).toBeTruthy();
  });
});

test('walkthrough file reload keeps uncovered files in support', async () => {
  const unchangedFile = createChangedFile('src/unchanged.ts', {
    fingerprint: 'same',
  });
  const changedFileBeforeReload = createChangedFile('src/changed.ts', {
    fingerprint: 'before',
  });
  const changedFileAfterReload = createChangedFile('src/changed.ts', {
    fingerprint: 'after',
  });
  const addedFile = createChangedFile('src/added.ts', {
    fingerprint: 'added',
    status: 'added',
  });
  const previousState = {
    ...repositoryState,
    files: [unchangedFile, changedFileBeforeReload],
  } satisfies RepositoryState;
  const nextState = {
    ...repositoryState,
    files: [unchangedFile, changedFileAfterReload, addedFile],
  } satisfies RepositoryState;
  const narrativeWalkthrough = createNarrativeWalkthroughFixture([
    { added: 1, path: unchangedFile.path, status: 'modified' },
  ]);

  writeReloadSelection(previousState, changedFileBeforeReload.path);

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: false,
      walkthroughFile: '/tmp/walkthrough.json',
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      status: 'ready' as const,
      walkthrough: narrativeWalkthrough,
    })),
    getRepositoryState: vi.fn(async () => nextState),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.wt-stop-block')).not.toBeNull();
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.wt-upnext')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Support');
    expect(container.textContent).toContain('changed.ts');
    expect(container.textContent).toContain('added.ts');
    expect(container.textContent).not.toContain('Regenerate walkthrough');
    expect(container.textContent).not.toContain('Changed after the walkthrough was generated.');
    expect(container.textContent).not.toContain('unchanged.tsChanged');
  });
});

test('reload forces a new generated walkthrough when local files changed', async () => {
  const previousFile = createChangedFile('src/app.ts', {
    fingerprint: 'before',
  });
  const refreshedFile = createChangedFile('src/app.ts', {
    fingerprint: 'after',
  });
  const previousState = {
    ...repositoryState,
    files: [previousFile],
  } satisfies RepositoryState;
  const refreshedState = {
    ...repositoryState,
    files: [refreshedFile],
  } satisfies RepositoryState;
  const getNarrativeWalkthrough = vi.fn(async () => ({
    status: 'ready' as const,
    walkthrough: createNarrativeWalkthroughFixture([
      { added: 1, path: refreshedFile.path, status: 'modified' },
    ]),
  }));

  writeReloadSelection(previousState, previousFile.path);
  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => refreshedState),
  });

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledWith(refreshedState.source, {
      force: true,
    });
    expect(app.container.querySelector('.wt-stop-block')).not.toBeNull();
  });
});

test('V then J jumps to the next unviewed file in review order and preserves real paths', async () => {
  const first = createChangedFile('src/z.ts');
  const skipped = createChangedFile('src/zz.ts');
  const next = createChangedFile('src/a.test.ts');
  window.localStorage.setItem(
    'codiff:viewed:/repo',
    JSON.stringify({ [skipped.path]: skipped.fingerprint }),
  );
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({ ...repositoryState, files: [next, skipped, first] }),
  });
  await using app = await renderReact(<App />);
  const progress = () => app.container.querySelector('.review-progress')?.textContent;
  await waitFor(() => expect(progress()).toContain('1 of 3 viewed'));
  const press = async (key: string) =>
    act(async () => {
      app.container.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }));
    });
  await press('v');
  expect(progress()).toContain('2 of 3 viewed');
  await press('j');
  await act(async () => dispatchModifiedKey('o', true));
  expect(window.codiff.openFile).toHaveBeenLastCalledWith(next.path);
  await press('v');
  expect(progress()).toContain('3 of 3 viewed');
  expect(app.container.querySelector('.review-progress button')).toBeNull();
  await press('v');
  expect(progress()).toContain('2 of 3 viewed');
});

test('tree sidebar subtly mutes files currently marked viewed', async () => {
  const viewedFile = createChangedFile('src/viewed.ts', {
    fingerprint: 'viewed-current',
  });
  const staleViewedFile = createChangedFile('src/stale.ts', {
    fingerprint: 'stale-current',
  });
  const nextState = {
    ...repositoryState,
    files: [viewedFile, staleViewedFile],
  } satisfies RepositoryState;

  window.localStorage.setItem(
    'codiff:viewed:/repo',
    JSON.stringify({
      [staleViewedFile.path]: 'stale-previous',
      [viewedFile.path]: viewedFile.fingerprint,
    }),
  );
  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => nextState),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    const shadowRoot = container.querySelector('file-tree-container')?.shadowRoot;
    const styleText =
      shadowRoot?.querySelector('style[data-codiff-viewed-rows]')?.textContent ?? '';
    expect(styleText).toContain('[data-item-path="src/viewed.ts"]');
    expect(styleText).not.toContain('[data-item-path="src/stale.ts"]');
    expect(styleText).not.toContain('color-mix(in srgb, var(--viewed)');
    expect(styleText).toContain(
      "[data-item-path=\"src/viewed.ts\"] > [data-item-section='icon'] > :where(:not([data-icon-name='file-tree-icon-chevron']))",
    );
    expect(styleText).toContain("> [data-item-section='content']");
    expect(styleText).toContain('color: var(--muted)');
  });
});

test('recovers a draft from a removed PR file before approving the new revision', async () => {
  const source = {
    headSha: 'after',
    provider: 'github',
    title: 'Review',
    type: 'pull-request',
    url: 'https://github.com/example/repo/pull/1',
  } as const;
  const draft = {
    body: 'Check the removed file',
    filePath: 'removed.ts',
    id: 'orphan',
    lineNumber: 1,
    reviewedHead: 'before',
    sectionId: 'removed.ts:pr:1',
    side: 'additions',
  } as const;
  const submit = vi.fn(async () => {});
  const changeReviewDraft = vi.fn();
  window.codiff = createCodiffMock({
    changeReviewDraft,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      draftScope: 'pr',
      files: [createChangedFile('current.ts')],
      savedDrafts: [draft],
      source,
    })),
    submitPullRequestReview: submit,
  });
  using alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  await using app = await renderReact(<App />);
  const approve = () =>
    app.container.querySelector<HTMLButtonElement>('[aria-label="Approve review"]')!;
  await waitFor(() => expect(approve()).toBeTruthy());
  await act(async () => approve().click());
  expect(alert).toHaveBeenCalledWith(expect.stringContaining('earlier revision'));
  expect(submit).not.toHaveBeenCalled();
  const panel = app.container.querySelector('details.earlier-review-drafts')!;
  panel.querySelector('summary')!.click();
  expect(panel.textContent).toContain('removed.ts:1');
  expect(panel.textContent).toContain(draft.body);
  const discard = [...panel.querySelectorAll('button')].find(
    (button) => button.textContent === 'Discard',
  )!;
  await act(async () => discard.click());
  expect(changeReviewDraft).toHaveBeenCalledWith('pr', draft.id, draft.body, null);
  expect(app.container.querySelector('.earlier-review-drafts')).toBeNull();
  await act(async () => approve().click());
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({ comments: [], event: 'APPROVE', source }),
  );
});

test('GitHub Viewed state loads, saves checkbox changes, and reconciles on refresh', async () => {
  const file = createChangedFile('src/app.ts');
  const source = {
    provider: 'github',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } as const;
  const files = [file];
  let viewedFiles = { [file.path]: file.fingerprint } as Record<string, string>;
  let refresh: (() => void) | undefined;
  const setPullRequestFileViewed = vi.fn(async () => {});
  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [...files],
      source,
      viewedFiles,
    })),
    onRefreshRequest: (callback) => {
      refresh = callback;
      return () => {};
    },
    setPullRequestFileViewed,
  });
  await using app = await renderReact(<App />);
  const checkbox = () => app.container.querySelector<HTMLInputElement>('.codiff-viewed');
  await waitFor(() => expect(checkbox()?.checked).toBe(true));
  expect(setPullRequestFileViewed).not.toHaveBeenCalled();
  await act(async () => checkbox()?.click());
  expect(checkbox()?.checked).toBe(false);
  expect(setPullRequestFileViewed).toHaveBeenLastCalledWith({
    path: file.path,
    source,
    viewed: false,
  });
  await act(async () => checkbox()?.click());
  expect(checkbox()?.checked).toBe(true);
  expect(setPullRequestFileViewed).toHaveBeenLastCalledWith({
    path: file.path,
    source,
    viewed: true,
  });
  files.push(createChangedFile('src/pushed.ts'));
  vi.mocked(window.codiff.getRepositoryHistory).mockRejectedValue(new Error('History unavailable'));
  viewedFiles = {};
  await act(async () => refresh?.());
  await waitFor(() => expect(checkbox()?.checked).toBe(false));
  expect(app.container.textContent).toContain('pushed.ts');
  expect(app.container.querySelector('.codiff-file-header.viewed')).toBeNull();
  expect(setPullRequestFileViewed).toHaveBeenCalledTimes(2);
});

test('before unload saves the current source and selected file for any reload trigger', async () => {
  const changedFile = createChangedFile('src/app.ts');
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const nextState = {
    ...repositoryState,
    files: [changedFile],
    source,
  } satisfies RepositoryState;

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => nextState),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
  });
  window.dispatchEvent(new Event('beforeunload'));
  const selection = consumeReloadSelection();
  expect(selection?.source).toEqual(source);
  expect(getReloadSelectionPath(selection, nextState)).toBe(changedFile.path);
});

test('Mod+K opens the command bar', async () => {
  const changedFile = createChangedFile('src/app.ts');
  await using app = await renderAppForOpenFileShortcut(changedFile);

  await act(async () => {
    dispatchModifiedKey('k');
  });

  expect(document.querySelector('.nkzw-command-search input')).not.toBeNull();
  expect(app.container.querySelector('.app-shell')?.classList.contains('command-bar-open')).toBe(
    true,
  );
  expect(app.openFile).not.toHaveBeenCalled();
});

test('Mod+Shift+O opens the selected file in the editor', async () => {
  const changedFile = createChangedFile('src/app.ts');
  await using app = await renderAppForOpenFileShortcut(changedFile);

  await act(async () => {
    dispatchModifiedKey('O', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(app.openFile).toHaveBeenCalledWith(changedFile.path);
});

test('Mod+Shift+O does not open deleted files', async () => {
  const deletedFile = {
    ...createChangedFile('src/removed.ts'),
    status: 'deleted',
  } satisfies ChangedFile;
  await using app = await renderAppForOpenFileShortcut(deletedFile);

  await act(async () => {
    dispatchModifiedKey('O', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(app.openFile).not.toHaveBeenCalled();
});

test('commit messages use the shared source description presentation', async () => {
  const changedFile = createChangedFile('src/app.ts');
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const commitMetadata = createCommitMetadataFixture('## Details\n\nDetailed **commit** body.');
  const historyAvatarUrl = 'https://avatars.githubusercontent.com/u/1?v=4';

  window.codiff = createCodiffMock({
    getRepositoryHistory: vi.fn(async () => ({
      entries: [
        {
          author: commitMetadata.author.name,
          committedAt: Date.parse(commitMetadata.author.date),
          gravatarUrl: historyAvatarUrl,
          parents: commitMetadata.parents,
          ref: commitMetadata.ref,
          subject: commitMetadata.subject,
        },
      ],
      root: '/repo',
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      commitMetadata,
      files: [changedFile],
      source,
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.querySelector('.codiff-source-description-header')).not.toBeNull();
  });
  await waitFor(() => {
    expect(container.querySelector('.source-description-markdown')?.textContent).toContain(
      'Detailed commit body.',
    );
  });
  const header = container.querySelector<HTMLElement>('.codiff-source-description-header');
  expect(header?.querySelector('.source-description-title')?.textContent).toBe(
    commitMetadata.subject,
  );
  expect(container.querySelector('.source-description-author-header')?.textContent).toContain(
    commitMetadata.author.name,
  );
  expect(
    container.querySelector<HTMLImageElement>(
      '.source-description-comment > .nkzw-avatar[data-size="medium"]',
    )?.src,
  ).toBe(historyAvatarUrl);
  expect(container.querySelector('[aria-label="Preview commit message"]')).not.toBeNull();
  expect(container.querySelector('.codiff-commit-details-header')).toBeNull();
  expect(container.querySelector('.commit-details-panel')).toBeNull();
  expect(container.textContent).not.toContain('Verified signature');
  expect(container.textContent).not.toContain('Co-authored-by');
});

test('bodyless commits still render the author and profile image', async () => {
  const commitMetadata = createCommitMetadataFixture('');
  const source = {
    ref: commitMetadata.ref,
    type: 'commit',
  } satisfies ReviewSource;

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      commitMetadata,
      files: [createChangedFile('src/app.ts')],
      source,
    })),
  });

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(app.container.querySelector('.source-description-author-header')?.textContent).toContain(
      commitMetadata.author.name,
    );
  });
  expect(
    app.container.querySelector<HTMLImageElement>(
      '.source-description-comment > .nkzw-avatar[data-size="medium"]',
    )?.src,
  ).toBe(commitMetadata.author.gravatarUrl);
  expect(
    app.container.querySelector('.source-description-author-header.without-description'),
  ).not.toBeNull();
  expect(app.container.querySelector('.source-description-markdown')).toBeNull();
  expect(
    app.container
      .querySelector('.codiff-source-description-header')
      ?.querySelector('.source-description-title')?.textContent,
  ).toBe(commitMetadata.subject);
});

test('pull request descriptions render as provider-aware Markdown source context', async () => {
  const changedFile = createChangedFile('src/app.ts');
  const cases: ReadonlyArray<{
    label: string;
    source: Extract<ReviewSource, { type: 'pull-request' }>;
  }> = [
    {
      label: 'PR description',
      source: {
        author: {
          avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
          login: 'octocat',
          url: 'https://github.com/octocat',
        },
        description: '## Intent\n\nShip **review** context.',
        number: 12,
        provider: 'github',
        type: 'pull-request',
        url: 'https://github.com/nkzw-tech/codiff/pull/12',
      },
    },
    {
      label: 'MR description',
      source: {
        description: '## Intent\n\nShip **review** context.',
        number: 13,
        provider: 'gitlab',
        type: 'pull-request',
        url: 'https://gitlab.example.com/group/project/-/merge_requests/13',
      },
    },
    {
      label: 'Description',
      source: {
        description: '## Intent\n\nShip **review** context.',
        number: 14,
        type: 'pull-request',
        url: 'https://example.com/reviews/14',
      },
    },
  ];

  for (const { label, source } of cases) {
    window.codiff = createCodiffMock({
      getRepositoryState: vi.fn(async () => ({
        ...repositoryState,
        files: [changedFile],
        source,
      })),
    });
    await using app = await renderReact(<App />);

    await waitFor(() => {
      expect(app.container.querySelector('.codiff-source-description-header')).not.toBeNull();
    });
    const header = app.container.querySelector<HTMLElement>('.codiff-source-description-header');
    const body = app.container.querySelector<HTMLElement>('.source-description-markdown');
    expect(body?.textContent).toContain('Intent');
    expect(body?.textContent).toContain('Ship review context.');
    expect(header?.querySelector('.codiff-file-path')?.textContent).toBe(label);
    expect(header?.querySelector('.source-description-title')).toBeNull();
    if (source.author) {
      expect(header?.querySelector('.source-description-author')).toBeNull();
      expect(
        app.container.querySelector('.source-description-author-header')?.textContent,
      ).toContain(source.author.name ?? `@${source.author.login}`);
    } else {
      expect(header?.querySelector('.source-description-author')).toBeNull();
    }
    const toggle = header?.querySelector<HTMLButtonElement>('button.codiff-header-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.type).toBe('button');
  }
});

test('pull request description collapse button toggles the markdown body', async () => {
  const source = {
    description: '## Intent\n\nShip **review** context.',
    number: 12,
    provider: 'github',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } satisfies ReviewSource;

  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
      source,
    })),
  });

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(app.container.querySelector('.source-description-markdown')).not.toBeNull();
  });
  const repositoryLabel = app.container.querySelector<HTMLElement>(
    '.sidebar .review-repository-path',
  );
  const sourceLink = app.container.querySelector<HTMLAnchorElement>('.review-top-bar-source');
  expect(repositoryLabel).not.toBeNull();
  expect(sourceLink?.href).toBe(source.url);
  expect(sourceLink?.textContent).toBe('PR #12');
  expect(sourceLink?.querySelector('svg')).not.toBeNull();
  let toggle = app.container.querySelector<HTMLButtonElement>('button.codiff-header-toggle');
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  expect(app.container.querySelector('.source-description-markdown')?.textContent).toContain(
    'Ship review context.',
  );
  await act(async () => {
    toggle?.click();
  });
  await waitFor(() => {
    toggle = app.container.querySelector<HTMLButtonElement>('button.codiff-header-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(app.container.querySelector('.source-description-markdown')).toBeNull();
  });
  await act(async () => {
    toggle?.click();
  });
  await waitFor(() => {
    expect(
      app.container
        .querySelector<HTMLButtonElement>('button.codiff-header-toggle')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(app.container.querySelector('.source-description-markdown')?.textContent).toContain(
      'Ship review context.',
    );
  });
});

test('missing pull request descriptions do not render placeholder source context', async () => {
  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
      source: {
        description: '   ',
        number: 12,
        provider: 'github',
        type: 'pull-request',
        url: 'https://github.com/nkzw-tech/codiff/pull/12',
      } satisfies ReviewSource,
    })),
  });

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(app.container.querySelector('.codiff-file-header')).not.toBeNull();
  });
  expect(app.container.querySelector('.codiff-source-description-header')).toBeNull();
  expect(app.container.textContent).not.toContain('PR description');
});

test('title-only pull request source context renders as a collapsed static header', async () => {
  const cases: ReadonlyArray<Extract<ReviewSource, { type: 'pull-request' }>> = [
    {
      description: '   ',
      number: 12,
      provider: 'github',
      title: 'Title without a body',
      type: 'pull-request',
      url: 'https://github.com/nkzw-tech/codiff/pull/12',
    },
    {
      number: 13,
      provider: 'gitlab',
      title: 'Merge request title only',
      type: 'pull-request',
      url: 'https://gitlab.example.com/group/project/-/merge_requests/13',
    },
  ];

  for (const source of cases) {
    window.codiff = createCodiffMock({
      getRepositoryState: vi.fn(async () => ({
        ...repositoryState,
        files: [createChangedFile('src/app.ts')],
        source,
      })),
    });
    await using app = await renderReact(<App />);

    await waitFor(() => {
      expect(app.container.querySelector('.codiff-source-description-header')).not.toBeNull();
    });
    const header = app.container.querySelector<HTMLElement>('.codiff-source-description-header');
    expect(header?.classList.contains('collapsed')).toBe(true);
    expect(header?.querySelector('.source-description-title')?.textContent).toBe(source.title);
    expect(header?.querySelector('.codiff-header-toggle-static')).not.toBeNull();
    expect(header?.querySelector('button.codiff-header-toggle')).toBeNull();
    expect(header?.querySelector('.codiff-chevron-box')).toBeNull();
    expect(app.container.querySelector('.source-description-markdown')).toBeNull();
  }
});

test('narrative walkthrough stops show pull request descriptions once', async () => {
  const changedFile = createChangedFile('src/app.ts');
  const source = {
    description: '## Summary\n\nKeep the PR context visible.',
    number: 12,
    provider: 'github',
    title: 'Keep context visible in walkthrough',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } satisfies ReviewSource;
  const narrativeWalkthrough = {
    agent: 'codex',
    chapters: [
      {
        blurb: 'Review the implementation.',
        icon: 'gear',
        id: 'impl',
        stops: [
          {
            added: 1,
            deleted: 1,
            hunkIds: ['src/app.ts:unstaged:h1'],
            hunks: [
              {
                added: 1,
                anchor: {
                  display: 'src/app.ts',
                  sectionId: 'src/app.ts:unstaged',
                  side: 'both',
                },
                deleted: 1,
                id: 'src/app.ts:unstaged:h1',
                path: 'src/app.ts',
                status: 'modified',
              },
            ],
            id: 's1',
            importance: 'critical',
            prose: 'Review this file.',
            title: 'Implementation path',
          },
        ],
        title: 'Implementation',
      },
    ],
    focus: 'Focus.',
    generatedAt: '2026-06-07T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'main', root: '/repo' },
    source,
    support: [],
    title: 'Narrative',
    version: 4,
  } satisfies NarrativeWalkthrough;

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: true,
      walkthroughFile: '/tmp/walkthrough.json',
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      status: 'ready' as const,
      walkthrough: narrativeWalkthrough,
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [changedFile],
      source,
    })),
  });

  await using app = await renderReact(<App />);

  await waitFor(() => {
    expect(app.container.querySelector('.wt-stop-block')).not.toBeNull();
  });
  expect(app.container.querySelectorAll('.codiff-source-description-header')).toHaveLength(1);
  expect(app.container.querySelectorAll('.source-description-markdown')).toHaveLength(1);
  expect(app.container.textContent).toContain('Keep context visible in walkthrough');
  expect(app.container.textContent).toContain('Keep the PR context visible.');
});

test('walkthrough hunk expansion serves pull request contents from app state', async () => {
  codeViewSpy.items = [];
  codeViewSpy.loadDiffFiles = undefined;
  const path = 'src/app.ts';
  const base = createChangedFile(path, { kind: 'pull-request' });
  const section = {
    ...base.sections[0]!,
    loadState: 'ready' as const,
    newFile: { contents: 'new\n', name: path },
    oldFile: { contents: 'old\n', name: path },
  };
  const source = {
    number: 12,
    provider: 'github',
    title: 'Expand hunks',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } satisfies ReviewSource;
  const narrativeWalkthrough = {
    agent: 'codex',
    chapters: [
      {
        blurb: 'Review the implementation.',
        icon: 'gear',
        id: 'impl',
        stops: [
          {
            added: 1,
            deleted: 1,
            hunkIds: [`${section.id}:h1`],
            hunks: [
              {
                added: 1,
                anchor: { display: path, sectionId: section.id, side: 'both' },
                deleted: 1,
                id: `${section.id}:h1`,
                path,
                status: 'modified',
              },
            ],
            id: 's1',
            importance: 'critical',
            prose: 'Review this file.',
            title: 'Implementation path',
          },
        ],
        title: 'Implementation',
      },
    ],
    focus: 'Focus.',
    generatedAt: '2026-06-07T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'main', root: '/repo' },
    source,
    support: [],
    title: 'Narrative',
    version: 4,
  } satisfies NarrativeWalkthrough;

  window.codiff = createCodiffMock({
    getConfig: vi.fn(async () => {
      const config = createDefaultConfig();
      return {
        ...config,
        settings: { ...config.settings, diffView: 'classic' as const },
      };
    }),
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: true,
      walkthroughFile: '/tmp/walkthrough.json',
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      status: 'ready' as const,
      walkthrough: narrativeWalkthrough,
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [{ ...base, sections: [section] }],
      source,
    })),
  });

  await using _app = await renderReact(<App />);

  await waitFor(() => expect(codeViewSpy.items.some((item) => item.type === 'diff')).toBe(true));
  const focusedDiff = codeViewSpy.items.find((item) => item.type === 'diff')!.fileDiff;
  await expect(codeViewSpy.loadDiffFiles!(focusedDiff)).resolves.toEqual({
    newFile: section.newFile,
    oldFile: section.oldFile,
  });
  expect(window.codiff.getDiffSectionContent).not.toHaveBeenCalled();
});

test('narrative walkthrough stops do not repeat commit details', async () => {
  const changedFile = createChangedFile('src/app.ts');
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const commitMetadata = {
    author: {
      date: '2026-01-01T12:00:00Z',
      email: 'author@example.com',
      name: 'Author',
    },
    body: 'Detailed commit body.',
    committer: {
      date: '2026-01-01T13:00:00Z',
      email: 'committer@example.com',
      name: 'Committer',
    },
    files: [
      {
        additions: 1,
        binary: false,
        deletions: 1,
        path: 'src/app.ts',
        status: 'modified' as const,
      },
    ],
    parents: ['parent-sha'],
    ref: 'abc1234',
    refs: ['main'],
    shortRef: 'abc1234',
    signature: {
      status: 'N',
    },
    stats: {
      additions: 1,
      binaryFiles: 0,
      deletions: 1,
      files: 1,
      renamedFiles: 0,
    },
    subject: 'Commit subject',
    trailers: [],
  } satisfies CommitMetadata;
  const narrativeWalkthrough = {
    agent: 'codex',
    chapters: [
      {
        blurb: 'Review the implementation.',
        icon: 'gear',
        id: 'impl',
        stops: [
          {
            added: 1,
            deleted: 1,
            hunkIds: ['src/app.ts:unstaged:h1'],
            hunks: [
              {
                added: 1,
                anchor: {
                  display: 'src/app.ts',
                  sectionId: 'src/app.ts:unstaged',
                  side: 'both',
                },
                deleted: 1,
                id: 'src/app.ts:unstaged:h1',
                path: 'src/app.ts',
                status: 'modified',
              },
            ],
            id: 's1',
            importance: 'critical',
            prose: 'Review this file without repeating the commit header.',
            title: 'Implementation path',
          },
        ],
        title: 'Implementation',
      },
    ],
    focus: 'Focus.',
    generatedAt: '2026-06-07T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'main', root: '/repo' },
    source,
    support: [],
    title: 'Narrative',
    version: 4,
  } satisfies NarrativeWalkthrough;

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: true,
      walkthroughFile: '/tmp/walkthrough.json',
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      status: 'ready' as const,
      walkthrough: narrativeWalkthrough,
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      commitMetadata,
      files: [changedFile],
      source,
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(container.querySelector('.wt-stop-block')).not.toBeNull();
  });
  expect(container.querySelector('.codiff-source-description-header')).toBeNull();
  expect(container.querySelector('.source-description-markdown')).toBeNull();
  expect(container.querySelector('.wt-stage-title')?.textContent).toContain('Implementation path');
});

test('a walkthrough file loads even without the walkthrough launch flag', async () => {
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const narrativeWalkthrough = {
    agent: 'claude',
    chapters: [
      {
        blurb: 'Review the implementation.',
        icon: 'gear',
        id: 'impl',
        stops: [
          {
            added: 1,
            deleted: 1,
            hunkIds: ['src/app.ts:unstaged:h1'],
            hunks: [
              {
                added: 1,
                anchor: {
                  display: 'src/app.ts',
                  sectionId: 'src/app.ts:unstaged',
                  side: 'both',
                },
                deleted: 1,
                id: 'src/app.ts:unstaged:h1',
                path: 'src/app.ts',
                status: 'modified',
              },
            ],
            id: 'implementation-path',
            importance: 'critical',
            prose: 'Review this file.',
            summary: 'The implementation path.',
            title: 'Implementation path',
          },
        ],
        title: 'Implementation',
      },
    ],
    focus: 'Focus.',
    generatedAt: '2026-06-07T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'main', root: '/repo' },
    source,
    support: [],
    title: 'Narrative',
    version: 4,
  } satisfies NarrativeWalkthrough;

  const getNarrativeWalkthrough = vi.fn(async () => ({
    status: 'ready' as const,
    walkthrough: narrativeWalkthrough,
  }));
  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: false,
      walkthroughFile: '/tmp/walkthrough.json',
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
      source,
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.wt-stop-block')).not.toBeNull();
  });
  expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
  expect(container.querySelector('.walkthrough-error')).toBeNull();
});

test('a walkthrough file that no longer anchors surfaces a dismissible banner', async () => {
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: false,
      walkthroughFile: '/tmp/broken-walkthrough.json',
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      reason: 'These changes were committed since the walkthrough was authored.',
      status: 'unavailable' as const,
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
      source,
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.walkthrough-outdated-banner')).not.toBeNull();
  });
  const banner = container.querySelector('.walkthrough-outdated-banner');
  expect(banner?.textContent).toContain('committed since the walkthrough was authored');
  expect(banner?.textContent).toContain('Showing history instead.');
  await act(async () => {
    banner?.querySelector<HTMLButtonElement>('.nkzw-notification-dismiss')?.click();
  });
  expect(container.querySelector('.walkthrough-outdated-banner')).toBeNull();
});

test('repository changes show the update banner without refreshing the working tree', async () => {
  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  const getRepositoryState = vi.fn(async () => repositoryState);

  window.codiff = createCodiffMock({
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(onRepositoryChanged).not.toBeNull();
  });
  expect(container.querySelector('.nkzw-notification')).toBeNull();
  expect(getRepositoryState).toHaveBeenCalledTimes(1);
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.querySelector('.nkzw-notification')).not.toBeNull();
  expect(getRepositoryState).toHaveBeenCalledTimes(1);
});

test('Done accepts the edited diff without fetching the full working-tree section again', async () => {
  const { Editor } = await import('@pierre/diffs/edit');
  const attached = vi.spyOn(Editor.prototype, 'edit');
  const getEditor = () => attached.mock.contexts[0] as InstanceType<typeof Editor> | undefined;
  await using _attached = {
    async [Symbol.asyncDispose]() {
      attached.mockRestore();
    },
  };
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 8 }),
  } as unknown as CanvasRenderingContext2D);
  await using _canvas = {
    async [Symbol.asyncDispose]() {
      canvas.mockRestore();
    },
  };
  const file = createChangedFile('source.txt');
  const originalSection = {
    ...file.sections[0]!,
    loadState: 'ready' as const,
    newFile: { contents: 'new\n', name: file.path },
    oldFile: { contents: 'old\n', name: file.path },
  };
  const refreshedSection = { ...file.sections[0]!, loadState: 'ready' as const };
  const pending = Promise.withResolvers<RepositoryState>();
  let savedContent = '';
  window.codiff = createCodiffMock({
    getDiffSectionContent: vi.fn(async () => ({
      ...originalSection,
      newFile: { contents: savedContent, name: file.path },
    })),
    getRepositoryState: vi
      .fn()
      .mockResolvedValueOnce({
        ...repositoryState,
        files: [{ ...file, sections: [originalSection] }],
      })
      .mockImplementation(() => pending.promise),
    saveRepositoryFile: vi.fn(async (request) => {
      savedContent = request.content;
      return { document: { ...request, version: 'saved' }, status: 'saved' as const };
    }),
  });
  await using app = await renderReact(<App />);
  const findEditableContent = () =>
    [...app.container.querySelectorAll('*')].flatMap((element) => [
      ...(element.shadowRoot?.querySelectorAll<HTMLElement>('[role="textbox"]') ?? []),
    ])[0];
  await waitFor(() =>
    expect(app.container.querySelector(`[aria-label="Edit ${file.path}"]`)).not.toBeNull(),
  );
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>(`[aria-label="Edit ${file.path}"]`)!.click(),
  );
  await waitFor(() => expect(findEditableContent()).toBeDefined());
  await waitFor(() => expect(getEditor()?.getFile()).toBeDefined());
  await act(async () => {
    getEditor()!.applyEdits([
      {
        newText: 'updated ',
        range: { end: { character: 0, line: 0 }, start: { character: 0, line: 0 } },
      },
    ]);
    app.container
      .querySelector<HTMLButtonElement>(`[aria-label="Done editing ${file.path}"]`)!
      .click();
  });
  await waitFor(() => expect(window.codiff.getRepositoryState).toHaveBeenCalledTimes(2));
  expect(window.codiff.getDiffSectionContent).not.toHaveBeenCalled();
  expect(savedContent).toContain('updated ');
  await waitFor(() =>
    expect(app.container.querySelector(`[aria-label="Edit ${file.path}"]`)).not.toBeNull(),
  );
  expect(app.container.querySelector(`[aria-label="Done editing ${file.path}"]`)).toBeNull();
  await act(async () =>
    pending.resolve({
      ...repositoryState,
      files: [{ ...file, fingerprint: 'saved', sections: [refreshedSection] }],
    }),
  );
});

test('clicking the change banner refreshes the repository in place', async () => {
  const initialFile = {
    fingerprint: 'src/app.ts:1',
    path: 'src/app.ts',
    sections: [
      {
        binary: false,
        id: 'src/app.ts:unstaged',
        kind: 'unstaged',
        patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
    ],
    status: 'modified',
  } satisfies ChangedFile;
  const addedFile = {
    fingerprint: 'src/added.ts:1',
    path: 'src/added.ts',
    sections: [
      {
        binary: false,
        id: 'src/added.ts:unstaged',
        kind: 'unstaged',
        patch: 'diff --git a/src/added.ts b/src/added.ts\n@@ -0,0 +1 @@\n+created\n',
      },
    ],
    status: 'added',
  } satisfies ChangedFile;

  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let stateRequests = 0;
  const getRepositoryState = vi.fn<Window['codiff']['getRepositoryState']>(async () => {
    stateRequests += 1;
    return stateRequests === 1
      ? { ...repositoryState, files: [initialFile] }
      : {
          ...repositoryState,
          files: [
            addedFile,
            {
              ...initialFile,
              fingerprint: 'src/app.ts:2',
              sections: [
                {
                  binary: false,
                  id: 'src/app.ts:unstaged',
                  kind: 'unstaged',
                  patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+newer\n',
                },
              ],
            },
          ],
        };
  });

  window.codiff = createCodiffMock({
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(onRepositoryChanged).not.toBeNull();
  });
  expect(container.textContent).not.toContain('added.ts');
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const refreshButton = container.querySelector<HTMLButtonElement>('.nkzw-notification-action');
  expect(refreshButton).not.toBeNull();
  await act(async () => {
    refreshButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // New file appears without a window reload, and the banner clears.
  expect(getRepositoryState).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('added.ts');
  expect(container.querySelector('.nkzw-notification')).toBeNull();
  // The changed file must not appear twice (old + new version).
  const appOccurrences = container.textContent?.split('app.ts').length ?? 1;
  expect(appOccurrences - 1).toBeLessThanOrEqual(2);
  expect(container.textContent).not.toContain('-old\n+new\n');
});

test('refreshing all changes re-resolves the branch snapshot', async () => {
  const initialSource = {
    baseRef: 'base123',
    headRef: 'head123',
    ref: 'main',
    type: 'branch-working-tree',
  } satisfies ReviewSource;
  const refreshedSource = {
    baseRef: 'base123',
    headRef: 'head456',
    ref: 'main',
    type: 'branch-working-tree',
  } satisfies ReviewSource;
  const initialFile = createChangedFile('src/initial.ts', { kind: 'commit' });
  const addedFile = createChangedFile('src/added.ts', { kind: 'commit' });
  const initialState = {
    ...repositoryState,
    branch: 'feature',
    files: [initialFile],
    source: initialSource,
  } satisfies RepositoryState;
  const refreshedState = {
    ...initialState,
    files: [initialFile, addedFile],
    source: refreshedSource,
  } satisfies RepositoryState;
  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let branchWorkingTreeRequests = 0;
  const getRepositoryState = vi.fn<Window['codiff']['getRepositoryState']>(
    async (requestedSource) => {
      if (requestedSource?.type === 'branch-diff') {
        return {
          ...refreshedState,
          source: requestedSource,
        };
      }
      branchWorkingTreeRequests += 1;
      return branchWorkingTreeRequests === 1 ? initialState : refreshedState;
    },
  );
  const getRepositoryHistory = vi.fn(async () => ({
    entries: [],
    root: '/repo',
  }));

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source: { ref: 'main', type: 'branch-working-tree' as const },
      walkthrough: false,
    })),
    getRepositoryHistory,
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;
  const findButton = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    );

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
    expect(onRepositoryChanged).not.toBeNull();
  });
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.textContent).toContain('added.ts');
  });
  expect(getRepositoryState).toHaveBeenNthCalledWith(2, {
    ref: 'main',
    type: 'branch-working-tree',
  });
  expect(getRepositoryHistory).toHaveBeenLastCalledWith(expect.any(Number), {
    ref: 'main',
    type: 'branch-working-tree',
  });
  await act(async () => {
    findButton('History')?.click();
  });
  await waitFor(() => {
    expect(findButton('Committed only vs main')).toBeTruthy();
  });
  await act(async () => {
    findButton('Committed only vs main')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(getRepositoryState).toHaveBeenLastCalledWith({
    baseRef: refreshedSource.baseRef,
    headRef: refreshedSource.headRef,
    ref: refreshedSource.ref,
    type: 'branch-diff',
  });
});

test('refreshing changed viewed files expands them in place', async () => {
  const initialFile = createChangedFile('src/viewed.ts', {
    fingerprint: 'viewed:1',
  });
  const refreshedFile = createChangedFile('src/viewed.ts', {
    fingerprint: 'viewed:2',
    patch: 'diff --git a/src/viewed.ts b/src/viewed.ts\n@@ -1 +1 @@\n-old\n+newer\n',
  });
  window.localStorage.setItem(
    'codiff:viewed:/repo',
    JSON.stringify({ [initialFile.path]: initialFile.fingerprint }),
  );

  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let stateRequests = 0;
  const getRepositoryState = vi.fn<Window['codiff']['getRepositoryState']>(async () => {
    stateRequests += 1;
    return {
      ...repositoryState,
      files: [stateRequests === 1 ? initialFile : refreshedFile],
    };
  });

  window.codiff = createCodiffMock({
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    const header = container.querySelector('.codiff-file-header');
    expect(header).not.toBeNull();
    expect(header?.classList.contains('collapsed')).toBe(true);
  });
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const refreshButton = container.querySelector<HTMLButtonElement>('.nkzw-notification-action');
  expect(refreshButton).not.toBeNull();
  await act(async () => {
    refreshButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    const header = container.querySelector('.codiff-file-header');
    expect(header).not.toBeNull();
    expect(header?.classList.contains('collapsed')).toBe(false);
    expect(header?.querySelector<HTMLInputElement>('.codiff-viewed')?.checked).toBe(false);
  });
});

test.each(['launch', 'interactive'])(
  'keeps an in-flight %s walkthrough across an unchanged refresh',
  async (mode) => {
    const file = createChangedFile('src/app.ts');
    const pending = Promise.withResolvers<{ status: 'ready'; walkthrough: NarrativeWalkthrough }>();
    let refresh: (() => void) | undefined;
    const getRepositoryState = vi.fn(async () => ({ ...repositoryState, files: [file] }));
    const getNarrativeWalkthrough = vi.fn(() => pending.promise);
    window.codiff = createCodiffMock({
      getLaunchOptions: async () => ({
        repositoryPathProvided: true,
        walkthrough: mode === 'launch',
      }),
      getNarrativeWalkthrough,
      getRepositoryState,
      onRefreshRequest: (callback) => {
        refresh = callback;
        return () => {};
      },
    });
    await using app = await renderReact(<App />);
    if (mode === 'interactive') {
      const tab = [...app.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
        (button) => button.textContent === 'Walkthrough',
      );
      await act(async () => tab!.click());
    }
    expect(getNarrativeWalkthrough).toHaveBeenCalledOnce();
    await act(async () => refresh?.());
    expect(getRepositoryState).toHaveBeenCalledTimes(2);
    await act(async () => {
      pending.resolve({
        status: 'ready',
        walkthrough: createNarrativeWalkthroughFixture([
          { added: 1, path: file.path, status: 'modified' },
        ]),
      });
    });
    expect(getNarrativeWalkthrough).toHaveBeenCalledOnce();
    expect(app.container.querySelector('.wt-stop-block')).not.toBeNull();
  },
);

test('refreshing changed files automatically regenerates the walkthrough', async () => {
  const appFile = createChangedFile('src/app.ts');
  const addedFile = createChangedFile('src/added.ts', {
    fingerprint: 'src/added.ts:1',
    patch: 'diff --git a/src/added.ts b/src/added.ts\n@@ -0,0 +1 @@\n+created\n',
    status: 'added',
  });
  const laterFile = createChangedFile('src/later.ts', {
    fingerprint: 'src/later.ts:1',
    patch: 'diff --git a/src/later.ts b/src/later.ts\n@@ -0,0 +1 @@\n+later\n',
    status: 'added',
  });
  const initialWalkthrough = createNarrativeWalkthroughFixture([
    { added: 1, path: appFile.path, status: 'modified' },
  ]);
  const addedWalkthrough = {
    ...createNarrativeWalkthroughFixture([
      { added: 1, path: appFile.path, status: 'modified' },
      { added: 1, path: addedFile.path, status: 'added' },
    ]),
    focus: 'Review the added file.',
  };
  const laterWalkthrough = {
    ...createNarrativeWalkthroughFixture([
      { added: 1, path: appFile.path, status: 'modified' },
      { added: 1, path: addedFile.path, status: 'added' },
      { added: 1, path: laterFile.path, status: 'added' },
    ]),
    focus: 'Review the later file.',
  };

  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let stateRequests = 0;
  const getRepositoryState = vi.fn<Window['codiff']['getRepositoryState']>(async () => {
    stateRequests += 1;
    return {
      ...repositoryState,
      files:
        stateRequests === 1
          ? [appFile]
          : stateRequests === 2
            ? [appFile, addedFile]
            : [appFile, addedFile, laterFile],
    };
  });
  let walkthroughRequests = 0;
  const getNarrativeWalkthrough = vi.fn(async () => {
    walkthroughRequests += 1;
    return {
      status: 'ready' as const,
      walkthrough:
        walkthroughRequests === 1
          ? initialWalkthrough
          : walkthroughRequests === 2
            ? addedWalkthrough
            : laterWalkthrough,
    };
  });

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.wt-stop-block')).not.toBeNull();
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
  });
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Review the added file.');
    expect(container.textContent).toContain('added.ts');
    expect(container.textContent).not.toContain('Regenerate walkthrough');
    expect(container.textContent).not.toContain('Changed after the walkthrough was generated.');
  });
  expect(getNarrativeWalkthrough).toHaveBeenLastCalledWith(repositoryState.source, {
    force: true,
    previousWalkthrough: initialWalkthrough,
  });
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('Review the later file.');
    expect(container.textContent).toContain('added.ts');
    expect(container.textContent).toContain('later.ts');
  });
  expect(getNarrativeWalkthrough).toHaveBeenLastCalledWith(repositoryState.source, {
    force: true,
    previousWalkthrough: addedWalkthrough,
  });
});

test('drops automatic walkthrough regeneration when the same source refreshes again', async () => {
  const appFile = createChangedFile('src/app.ts', {
    fingerprint: 'src/app.ts:1',
    patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
  });
  const addedFile = createChangedFile('src/added.ts', {
    fingerprint: 'src/added.ts:1',
    patch: 'diff --git a/src/added.ts b/src/added.ts\n@@ -0,0 +1 @@\n+added\n',
    status: 'added',
  });
  const laterFile = createChangedFile('src/later.ts', {
    fingerprint: 'src/later.ts:1',
    patch: 'diff --git a/src/later.ts b/src/later.ts\n@@ -0,0 +1 @@\n+later\n',
    status: 'added',
  });
  const initialWalkthrough = createNarrativeWalkthroughFixture([
    { added: 1, path: appFile.path, status: 'modified' },
  ]);
  const staleRegeneration = {
    ...createNarrativeWalkthroughFixture([
      { added: 1, path: appFile.path, status: 'modified' },
      { added: 1, path: addedFile.path, status: 'added' },
    ]),
    focus: 'Stale regeneration.',
  };
  const latestRegeneration = {
    ...createNarrativeWalkthroughFixture([
      { added: 1, path: appFile.path, status: 'modified' },
      { added: 1, path: addedFile.path, status: 'added' },
      { added: 1, path: laterFile.path, status: 'added' },
    ]),
    focus: 'Latest regeneration.',
  };

  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let stateRequests = 0;
  const getRepositoryState = vi.fn<Window['codiff']['getRepositoryState']>(async () => {
    stateRequests += 1;
    return {
      ...repositoryState,
      files:
        stateRequests === 1
          ? [appFile]
          : stateRequests === 2
            ? [appFile, addedFile]
            : [appFile, addedFile, laterFile],
    };
  });
  let walkthroughRequests = 0;
  let resolveFirstRegeneration:
    | ((result: { status: 'ready'; walkthrough: NarrativeWalkthrough }) => void)
    | null = null;
  let resolveSecondRegeneration:
    | ((result: { status: 'ready'; walkthrough: NarrativeWalkthrough }) => void)
    | null = null;
  const getNarrativeWalkthrough = vi.fn(() => {
    walkthroughRequests += 1;
    if (walkthroughRequests === 1) {
      return Promise.resolve({
        status: 'ready' as const,
        walkthrough: initialWalkthrough,
      });
    }
    return new Promise<{ status: 'ready'; walkthrough: NarrativeWalkthrough }>((resolve) => {
      if (walkthroughRequests === 2) {
        resolveFirstRegeneration = resolve;
      } else {
        resolveSecondRegeneration = resolve;
      }
    });
  });

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState,
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const refresh = async () => {
    await act(async () => {
      onRepositoryChanged?.({ root: '/repo' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
  });
  await refresh();
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.wt-stop-block')).toBeNull();
    expect(container.textContent).toContain('Generating walkthrough');
    expect(container.textContent).not.toContain('Regenerate walkthrough');
  });
  await refresh();
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(3);
  });
  await act(async () => {
    resolveFirstRegeneration?.({
      status: 'ready',
      walkthrough: staleRegeneration,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.querySelector('.wt-stop-block')).toBeNull();
  expect(container.textContent).not.toContain('Stale regeneration.');
  await act(async () => {
    resolveSecondRegeneration?.({
      status: 'ready',
      walkthrough: latestRegeneration,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Latest regeneration.');
    expect(container.textContent).toContain('later.ts');
  });
});

test('committing and then editing again clears and regenerates the walkthrough', async () => {
  const appFile = createChangedFile('src/app.ts');
  const nextFile = createChangedFile('src/next.ts', {
    fingerprint: 'src/next.ts:1',
    patch: 'diff --git a/src/next.ts b/src/next.ts\n@@ -0,0 +1 @@\n+next\n',
    status: 'added',
  });
  const initialWalkthrough = {
    ...createNarrativeWalkthroughFixture([{ added: 1, path: appFile.path, status: 'modified' }]),
    focus: 'Initial walkthrough.',
  };
  const nextWalkthrough = {
    ...createNarrativeWalkthroughFixture([{ added: 1, path: nextFile.path, status: 'added' }]),
    focus: 'Fresh walkthrough.',
  };
  let onRepositoryChanged: ((change: { root: string }) => void) | null = null;
  let stateRequests = 0;
  let walkthroughRequests = 0;
  let resolveNextWalkthrough:
    | ((result: { status: 'ready'; walkthrough: NarrativeWalkthrough }) => void)
    | null = null;
  const getNarrativeWalkthrough = vi.fn(() => {
    walkthroughRequests += 1;
    if (walkthroughRequests === 1) {
      return Promise.resolve({
        status: 'ready' as const,
        walkthrough: initialWalkthrough,
      });
    }
    return new Promise<{ status: 'ready'; walkthrough: NarrativeWalkthrough }>((resolve) => {
      resolveNextWalkthrough = resolve;
    });
  });

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => {
      stateRequests += 1;
      return {
        ...repositoryState,
        files: stateRequests === 1 ? [appFile] : stateRequests === 2 ? [] : [nextFile],
      };
    }),
    onRepositoryChanged: vi.fn((callback) => {
      onRepositoryChanged = callback;
      return () => {
        onRepositoryChanged = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.wt-stop-block')).not.toBeNull();
  });
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.textContent).toContain('No local changes');
    expect(container.querySelector('.wt-stop-block')).toBeNull();
  });
  expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
  await act(async () => {
    onRepositoryChanged?.({ root: '/repo' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.nkzw-notification-action')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Generating walkthrough');
    expect(container.textContent).not.toContain('Initial walkthrough.');
    expect(container.querySelector('.wt-stop-block')).toBeNull();
  });
  expect(getNarrativeWalkthrough).toHaveBeenLastCalledWith(repositoryState.source, {
    force: true,
    previousWalkthrough: undefined,
  });
  await act(async () => {
    resolveNextWalkthrough?.({ status: 'ready', walkthrough: nextWalkthrough });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Fresh walkthrough.');
    expect(container.textContent).toContain('next.ts');
    expect(container.textContent).not.toContain('Regenerate walkthrough');
    expect(container.textContent).not.toContain('Changed after the walkthrough was generated.');
  });
});

test('walkthrough launch errors stay on the walkthrough tab without automatic retries', async () => {
  const changedFile = {
    fingerprint: 'src/app.ts:1',
    path: 'src/app.ts',
    sections: [
      {
        binary: false,
        id: 'src/app.ts:unstaged',
        kind: 'unstaged',
        patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
    ],
    status: 'modified',
  } satisfies ChangedFile;
  const getNarrativeWalkthrough = vi.fn(async () => ({
    reason: 'Codex walkthrough timed out.',
    status: 'unavailable' as const,
  }));

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [changedFile],
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const getTab = (label: string) =>
    Array.from(container.querySelectorAll('button[role="tab"]')).find((button) =>
      button.textContent?.includes(label),
    ) as HTMLButtonElement | undefined;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Walkthrough unavailable');
  });
  expect(getTab('Walkthrough')?.getAttribute('aria-selected')).toBe('true');
  expect(container.querySelector('.sidebar-walkthrough-status')).not.toBeNull();
  expect(container.querySelector('.sidebar .file-tree-shell')).toBeNull();
  expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
  await act(async () => {
    getTab('Tree')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    getTab('Walkthrough')?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('Walkthrough unavailable');
  expect(container.querySelector('.sidebar .file-tree-shell')).toBeNull();
  expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(1);
});

test('walkthrough progress events replace the loading line without exposing agent output', async () => {
  const changedFile = {
    fingerprint: 'src/app.ts:1',
    path: 'src/app.ts',
    sections: [
      {
        binary: false,
        id: 'src/app.ts:unstaged',
        kind: 'unstaged',
        patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
    ],
    status: 'modified',
  } satisfies ChangedFile;
  let onProgress: ((progress: WalkthroughProgressEvent) => void) | null = null;
  let resolveWalkthrough: ((result: { reason: string; status: 'unavailable' }) => void) | null =
    null;
  const getNarrativeWalkthrough = vi.fn(
    () =>
      new Promise<{ reason: string; status: 'unavailable' }>((resolve) => {
        resolveWalkthrough = resolve;
      }),
  );

  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [changedFile],
    })),
    onWalkthroughProgress: vi.fn((callback) => {
      onProgress = callback;
      return () => {
        onProgress = null;
      };
    }),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Generating walkthrough…');
  });
  await act(async () => {
    onProgress?.({ phase: 'agent-generation' });
  });
  expect(container.textContent).toContain('Analyzing changes…');
  expect(container.textContent).not.toContain('Generating walkthrough…');
  await act(async () => {
    onProgress?.({ phase: 'response-received' });
  });
  expect(container.textContent).toContain('Building walkthrough…');
  expect(container.querySelector('.wt-generation')).toBeNull();
  await act(async () => {
    resolveWalkthrough?.({
      reason: 'Stopped for test.',
      status: 'unavailable',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

test('history filter matches commits by author name', async () => {
  window.codiff = createCodiffMock({
    getRepositoryHistory: vi.fn(async () => ({
      entries: [
        {
          author: 'Ada Lovelace',
          committedAt: Date.now(),
          parents: [],
          ref: 'aaa1111',
          subject: 'Fix parser',
        },
        {
          author: 'Grace Hopper',
          committedAt: Date.now(),
          parents: [],
          ref: 'bbb2222',
          subject: 'Update docs',
        },
      ],
      root: '/repo',
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const findButton = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    );
  const historySubjects = () =>
    Array.from(container.querySelectorAll('.history-entry-subject')).map(
      (element) => element.textContent,
    );

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.querySelector('.loading')).toBeNull();
  });
  await act(async () => {
    findButton('History')?.click();
  });
  await waitFor(() => {
    expect(historySubjects()).toContain('Fix parser');
    expect(historySubjects()).toContain('Update docs');
  });
  const searchInput = container.querySelector<HTMLInputElement>('.sidebar-search');
  expect(searchInput).toBeTruthy();
  const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setInputValue?.call(searchInput, 'grace');
    searchInput?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitFor(() => {
    expect(historySubjects()).toContain('Update docs');
    expect(historySubjects()).not.toContain('Fix parser');
  });
});

test('Pi not-found walkthrough errors show the agent recovery panel', async () => {
  const config = createDefaultConfig();
  config.settings.agentBackend = 'pi';
  window.codiff = createCodiffMock({
    getConfig: vi.fn(async () => config),
    getLaunchOptions: vi.fn(async () => ({
      agentBackend: 'pi' as const,
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({
      code: 'PI_NOT_FOUND' as const,
      reason: 'Pi CLI was not found.',
      status: 'unavailable' as const,
    })),
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
    })),
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.textContent).toContain('Pi CLI not found');
  });
  expect(container.textContent).toContain('Pi CLI was not found.');
  expect(container.textContent).toContain('Review Files');
});

test('the reviewer follows backend changes after a window launched with --agent', async () => {
  const config = createDefaultConfig();
  config.settings.agentBackend = 'agy';
  let notifyConfig: ((nextConfig: typeof config) => void) | undefined;
  window.codiff = createCodiffMock({
    getAgentSkillStatus: vi.fn(async () => ({ installed: false, path: '' })),
    getRepositoryState: vi.fn(async () => {
      throw new Error('not a git repository');
    }),
    getTerminalHelperStatus: vi.fn(async () => ({ command: 'codiff', installed: false, path: '' })),
    onConfigChanged: (callback) => {
      notifyConfig = callback;
      return () => {};
    },
  });
  const rootElement = document.createElement('div');
  const root = createRoot(rootElement);
  try {
    await act(async () =>
      root.render(
        <App
          initialConfig={config}
          initialLaunchOptions={{
            agentBackend: 'agy',
            repositoryPathProvided: false,
            walkthrough: false,
          }}
        />,
      ),
    );
    expect(rootElement.textContent).toContain('Install Antigravity Skill');
    await act(async () => notifyConfig?.(createDefaultConfig()));
    expect(rootElement.textContent).toContain('Install Codex Skill');
  } finally {
    await act(async () => root.unmount());
  }
});

test.each([
  { backend: 'agy', missingCli: false },
  { backend: 'agy', missingCli: true },
  { backend: 'codex', missingCli: true },
])('retries $backend walkthrough (missing CLI: $missingCli)', async ({ backend, missingCli }) => {
  const config = createDefaultConfig();
  config.settings.agentBackend = 'agy';
  let notifyConfig: ((nextConfig: typeof config) => void) | undefined;
  const getNarrativeWalkthrough = vi
    .fn<Window['codiff']['getNarrativeWalkthrough']>()
    .mockResolvedValueOnce({
      agentId: 'agy',
      ...(missingCli ? { code: 'AGY_NOT_FOUND' as const } : {}),
      reason: missingCli ? 'Antigravity CLI was not found.' : 'Antigravity CLI is not logged in.',
      status: 'unavailable',
    })
    .mockResolvedValue({
      status: 'ready',
      walkthrough: createNarrativeWalkthroughFixture([
        { added: 1, path: 'src/app.ts', status: 'modified' },
      ]),
    });
  window.codiff = createCodiffMock({
    getConfig: vi.fn(async () => config),
    getLaunchOptions: vi.fn(async () => ({
      agentBackend: 'agy' as const,
      repositoryPathProvided: true,
      walkthrough: true,
    })),
    getNarrativeWalkthrough,
    getRepositoryState: vi.fn(async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
    })),
    onConfigChanged: (callback) => {
      notifyConfig = callback;
      return () => {};
    },
  });

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await waitFor(() => {
    expect(container.textContent).toContain(
      missingCli ? 'Antigravity CLI not found' : 'Antigravity CLI is not logged in.',
    );
  });
  if (backend === 'agy') {
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry Walkthrough',
    );
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
  } else {
    await act(async () => notifyConfig?.(createDefaultConfig()));
    expect(container.textContent).toContain('Antigravity CLI not found');
    expect(container.textContent).not.toContain('Codex CLI not found');
    expect(container.textContent).toContain('Antigravity CLI was not found.');
    const reviewFiles = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Review Files',
    );
    expect(reviewFiles).toBeDefined();
    await act(async () => reviewFiles!.click());
    const walkthroughTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Walkthrough',
    );
    expect(walkthroughTab).toBeDefined();
    await act(async () => walkthroughTab!.click());
  }
  expect(getNarrativeWalkthrough).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('Implementation path');
});

test('commit viewed progress synchronizes tree, walkthrough, and uncovered support without persistence', async () => {
  const file = createChangedFile('src/app.ts', {
    patch:
      'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n@@ -10 +10 @@\n-before\n+after\n',
  });
  const source = { ref: 'abc1234', type: 'commit' } satisfies ReviewSource;
  const walkthrough = {
    ...createNarrativeWalkthroughFixture([{ added: 1, path: file.path, status: file.status }]),
    source,
  };
  window.codiff = createCodiffMock({
    getLaunchOptions: vi.fn(async () => ({
      repositoryPathProvided: true,
      source,
      walkthrough: true,
    })),
    getNarrativeWalkthrough: vi.fn(async () => ({ status: 'ready' as const, walkthrough })),
    getRepositoryState: vi.fn(async () => ({ ...repositoryState, files: [file], source })),
  });
  await using app = await renderReact(<App />);
  const buttons = () => [...app.container.querySelectorAll<HTMLInputElement>('.codiff-viewed')];
  const collapsedCount = () => app.container.querySelectorAll('[aria-label="Expand file"]').length;
  const switchMode = async (label: string) => {
    const tab = [...app.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(
      (button) => button.textContent === label,
    );
    expect(tab).toBeDefined();
    await act(async () => tab!.click());
  };
  await waitFor(() => expect(buttons()).toHaveLength(2));
  expect(app.container.textContent).toContain('Not included in the generated walkthrough.');
  await act(async () => buttons()[0].click());
  await switchMode('Tree');
  await waitFor(() => expect(buttons()).toHaveLength(1));
  expect(buttons()[0].checked).toBe(false);
  expect(collapsedCount()).toBe(0);
  await switchMode('Walkthrough');
  await waitFor(() => expect(buttons()).toHaveLength(2));
  expect(buttons().map((button) => button.checked)).toEqual([true, false]);
  await act(async () => buttons()[1].click());
  await switchMode('Tree');
  await waitFor(() => expect(buttons()).toHaveLength(1));
  expect(buttons()[0].checked).toBe(true);
  expect(collapsedCount()).toBe(1);
  const tree = app.container.querySelector('file-tree-container')?.shadowRoot;
  expect(tree?.querySelector('style[data-codiff-viewed-rows]')?.textContent).toContain(
    'src/app.ts',
  );
  await act(async () => buttons()[0].click());
  await switchMode('Walkthrough');
  await waitFor(() => expect(buttons()).toHaveLength(2));
  expect(buttons().map((button) => button.checked)).toEqual([false, false]);
  expect(collapsedCount()).toBe(0);
  await switchMode('Tree');
  await act(async () => buttons()[0].click());
  await switchMode('Walkthrough');
  await waitFor(() => expect(buttons()).toHaveLength(2));
  expect(buttons().map((button) => button.checked)).toEqual([true, true]);
  expect(collapsedCount()).toBe(2);
  expect(window.localStorage.getItem('codiff:viewed:/repo')).toBeNull();
  await app.rerender(<App key="new-session" />);
  await waitFor(() => {
    expect(buttons()).toHaveLength(2);
    expect(buttons().map((button) => button.checked)).toEqual([false, false]);
  });
});

test('keeps repository and PR retries in place until the request completes', async () => {
  const repositories = Promise.withResolvers<void>();
  const requests = Promise.withResolvers<void>();
  const github = {
    host: 'github.com',
    id: 'github',
    path: 'test/repo',
    provider: 'github',
    remote: 'origin',
  } as const;
  window.codiff = createCodiffMock({
    getReviewProjects: vi
      .fn<Window['codiff']['getReviewProjects']>()
      .mockRejectedValueOnce(new Error('Cannot read remotes'))
      .mockImplementation(() => repositories.promise.then(() => [github])),
    listReviewRequests: vi
      .fn<Window['codiff']['listReviewRequests']>()
      .mockRejectedValueOnce(new Error('Could not fetch PRs'))
      .mockImplementation(() => requests.promise.then(() => ({ entries: [] }))),
  });

  await using app = await renderReact(<App />);
  const tab = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'PRs',
    );
  await waitFor(() => expect(tab()).toBeDefined());
  await act(async () => tab()!.click());
  const retry = () =>
    app.container.querySelector<HTMLButtonElement>('.review-requests-message button');
  for (const [message, request] of [
    ['Cannot read remotes', repositories],
    ['Could not fetch PRs', requests],
  ] as const) {
    await waitFor(() => expect(retry()?.parentElement?.textContent).toContain(message));
    const button = retry()!;
    await act(async () => button.click());
    expect(retry()).toBe(button);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Retry');
    await act(async () => request.resolve());
  }
  await waitFor(() => expect(retry()).toBeNull());
});

async function chooseMenuItem(container: HTMLElement, label: string, choice: string) {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}: "]`)!;
  await act(async () => trigger.click());
  const menu = container.querySelector(`[role="menu"][aria-label="${label}"]`)!;
  expect(menu.querySelector('[aria-checked="true"]')?.textContent).toBe(trigger.textContent);
  const item = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
    (option) => option.textContent === choice,
  )!;
  await act(async () => item.click());
  expect(container.querySelector(`button[aria-label^="${label}: "]`)?.textContent).toBe(choice);
  expect(document.activeElement).toBe(trigger);
}

test('keeps the review browser usable while opening requests and ignores stale reviews', async () => {
  const github = {
    host: 'github.com',
    id: 'github',
    path: 'test/repo',
    provider: 'github',
    remote: 'origin',
  } as const;
  const gitlab = {
    host: 'gitlab.example.com',
    id: 'gitlab',
    path: 'team/repo',
    provider: 'gitlab',
    remote: 'upstream',
  } as const;
  const first = {
    number: 1,
    provider: 'github',
    title: 'First PR',
    type: 'pull-request',
    url: 'https://github.com/test/repo/pull/1',
  } as const;
  const second = {
    ...first,
    number: 2,
    title: 'Second PR',
    url: 'https://github.com/test/repo/pull/2',
  } as const;
  const third = {
    number: 3,
    provider: 'gitlab',
    title: 'GitLab MR',
    type: 'pull-request',
    url: 'https://gitlab.example.com/team/repo/-/merge_requests/3',
  } as const;
  const summarize = (source: typeof first | typeof second | typeof third) => ({
    author: 'reviewer',
    draft: source.number === 2,
    source,
    state: 'open' as const,
    updatedAt: Date.now(),
  });
  const firstReview = Promise.withResolvers<RepositoryState>();
  const secondReview = {
    ...repositoryState,
    files: [],
    source: second,
  };
  const listReviewRequests = vi.fn<Window['codiff']['listReviewRequests']>(
    async ({ cursor, projectId }) =>
      projectId === gitlab.id
        ? { entries: [summarize(third)] }
        : cursor
          ? { entries: [summarize(second)] }
          : { entries: [summarize(first)], nextCursor: 'next' },
  );
  window.codiff = createCodiffMock({
    getRepositoryState: vi.fn(async (source) => {
      if (source?.type === 'pull-request' && source.number === 1) {
        return firstReview.promise;
      }
      if (source?.type === 'pull-request' && source.number === 3) {
        throw new Error('Request is no longer accessible.');
      }
      return source?.type === 'pull-request' ? secondReview : repositoryState;
    }),
    getReviewProjects: vi.fn(async () => [github, gitlab]),
    listReviewRequests,
  });

  await using app = await renderReact(<App />);
  const tab = (label: string) =>
    [...app.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === label,
    );
  const rows = () => [...app.container.querySelectorAll<HTMLButtonElement>('.review-request-row')];
  await waitFor(() => expect(tab('PRs')).toBeDefined());
  const navigation = app.container.querySelector('.sidebar .review-navigation');
  expect(navigation).toBeTruthy();
  expect(listReviewRequests).not.toHaveBeenCalled();
  await act(async () => tab('PRs')!.click());
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(rows()[0].querySelector('.review-request-title')?.textContent).toBe('#1 First PR');
  expect(listReviewRequests).toHaveBeenCalledWith(
    expect.objectContaining({
      filter: 'open',
      projectId: github.id,
      sort: 'updated',
    }),
  );
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>('.review-requests-more')!.click(),
  );
  await waitFor(() => expect(rows()).toHaveLength(2));
  await act(async () => rows()[0].click());
  expect(app.container.querySelector('.sidebar .review-navigation')).toBe(navigation);
  await act(async () => rows()[1].click());
  await waitFor(() =>
    expect(app.container.querySelector('.review-top-bar-source-label')?.textContent).toBe('PR #2'),
  );
  await act(async () => firstReview.resolve({ ...repositoryState, source: first }));
  expect(app.container.querySelector('.sidebar .review-navigation')).toBe(navigation);
  expect(app.container.querySelector('.review-top-bar-source-label')?.textContent).toBe('PR #2');
  expect(rows()[1].getAttribute('aria-current')).toBe('true');
  expect(app.container.querySelector('main.review')?.textContent).toContain('Second PR');
  expect(tab('PRs')?.getAttribute('aria-selected')).toBe('true');
  expect(window.codiff.getNarrativeWalkthrough).not.toHaveBeenCalled();

  await act(async () => tab('History')!.click());
  await waitFor(() =>
    expect(window.codiff.getRepositoryHistory).toHaveBeenCalledWith(expect.any(Number), second),
  );
  await act(async () => tab('PRs')!.click());
  expect(rows()).toHaveLength(2);
  expect(listReviewRequests).toHaveBeenCalledTimes(2);

  await chooseMenuItem(app.container, 'Sort reviews', 'Oldest');
  await waitFor(() =>
    expect(listReviewRequests).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: 'oldest' }),
    ),
  );
  await chooseMenuItem(app.container, 'Review repository', 'team/repo (upstream)');
  await waitFor(() => expect(document.activeElement?.textContent).toBe('team/repo (upstream)'));
  expect(app.container.querySelector('button[aria-label^="Sort reviews: "]')?.textContent).toBe(
    'Updated',
  );
  await waitFor(() =>
    expect(rows()[0]?.querySelector('.review-request-title')?.textContent).toBe('!3 GitLab MR'),
  );
  expect(tab('MRs')?.getAttribute('aria-selected')).toBe('true');
  await act(async () => rows()[0].click());
  await waitFor(() =>
    expect(app.container.querySelector('.review [role="alert"]')?.textContent).toContain(
      'Request is no longer accessible.',
    ),
  );
  expect(rows()).toHaveLength(1);
  expect(tab('MRs')?.getAttribute('aria-selected')).toBe('true');
});

const inboxPR = {
  author: 'sam',
  feedback: 'Handle empty filenames.',
  findings: [{ body: 'Check the parser', line: 1, path: 'src/app.ts', title: 'Empty filename' }],
  headSha: 'revision',
  id: 'owner/project#9',
  number: 9,
  repo: 'owner/project',
  status: 'feedback',
  title: 'Parse filenames',
  updatedAt: 123,
  url: 'https://github.com/owner/project/pull/9',
} as const;
const inboxSnapshot: InboxSnapshot = {
  items: [inboxPR],
  jobs: [],
  settings: { enabled: true, paused: false },
  subscriptions: [{ repo: inboxPR.repo }],
};
type InboxEditor = HTMLElement & { editor: Editor };
const inboxEditor = (container: HTMLElement, label = 'Review draft') =>
  container.querySelector<InboxEditor>('[role="textbox"][aria-label="' + label + '"]')!;
const editMarkdown = async (input: InboxEditor, html: string) => {
  await act(async () => {
    input.editor.commands.setContent(html);
  });
};

const submitEditor = async (input: InboxEditor, repeat = false) => {
  using platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'Enter',
        key: 'Enter',
        metaKey: true,
        repeat,
      }),
    );
  });
  expect(platform).toHaveBeenCalled();
};

const clickDetailAction = async (container: HTMLElement, label: string) => {
  const action = () =>
    [...container.querySelectorAll<HTMLButtonElement>('.ib-details footer button')].find(
      (button) => button.textContent === label,
    );
  await waitFor(() => expect(action()).toBeTruthy());
  await act(async () => action()!.click());
};

const launchInbox = async () => ({
  inbox: true,
  repositoryPathProvided: false,
  walkthrough: false,
});

test('Inbox separates the head commit, GitHub activity and current agent review', async () => {
  const now = Math.floor(Date.now() / 1000) - 5;
  const committedAt = now - 76 * 60;
  const reviewedAt = now - 50 * 60;
  const updatedAt = now - 55 * 60;
  const review = { headSha: inboxPR.headSha, reviewedAt, summary: 'Feedback', verdict: 'feedback' };
  const items = [
    {
      ...inboxPR,
      committedAt,
      reviewedAt,
      reviewHistory: [{ ...review, threadId: 'thread' }],
      updatedAt,
    },
    {
      ...inboxPR,
      headSha: 'new',
      id: 'owner/project#10',
      number: 10,
      reviewHistory: [review],
      updatedAt,
    },
    {
      ...inboxPR,
      committedAt,
      id: 'owner/project#11',
      number: 11,
      reviewedAt,
      reviewHistory: [{ ...review, agent: 'claude' as const }],
      updatedAt: now - 30 * 60,
    },
  ];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: vi.fn(async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const row = (id: number) =>
    app.container.querySelector<HTMLElement>('[aria-label="Show details for #' + id + '"]')!;
  const times = (id: number) =>
    [...row(id).querySelectorAll('time')].map((time) => time.textContent);
  const labels = () =>
    [...app.container.querySelectorAll('.ib-details .ib-review-timeline span')].map(
      (span) => span.textContent,
    );
  await waitFor(() => expect(row(9)).toBeTruthy());
  expect(times(9)).toEqual(['Commit 1h 16m', 'Codex reviewed 50m']);
  expect(row(9).querySelector('time')?.dateTime).toBe(new Date(committedAt * 1000).toISOString());
  expect(row(9).querySelector('time')?.title).toContain('Commit · ');
  expect(times(10)).toEqual(['Updated 55m']);
  expect(times(11)).toEqual(['Commit 1h 16m', 'Claude Code reviewed 50m']);
  await act(async () => row(9).click());
  await waitFor(() => expect(labels()).toEqual(['Last commit', 'PR updated', 'Codex reviewed']));
  await act(async () => row(11).click());
  await waitFor(() =>
    expect(labels()).toEqual(['Last commit', 'Claude Code reviewed', 'PR updated']),
  );
});

const decision = (number: number) => ({
  ...inboxPR,
  feedback: undefined,
  headSha: 'sha' + number,
  id: 'owner/project#' + number,
  number,
  status: 'decision' as const,
  title: 'Parser changes',
  url: 'https://github.com/owner/project/pull/' + number,
});

test('the neutral Inbox error banner lets you retry a failed load', async () => {
  const inbox = vi
    .fn()
    .mockRejectedValueOnce(new Error('Inbox offline'))
    .mockResolvedValue(inboxSnapshot);
  window.codiff = createCodiffMock({ getLaunchOptions: launchInbox, inbox });
  await using app = await renderReact(<App />);
  const banner = () => app.container.querySelector('.ib-change-banner:has([role="alert"])');
  await waitFor(() => expect(banner()?.textContent).toContain('Inbox offline'));
  expect(banner()?.getAttribute('data-tone')).toBe('neutral');
  await act(async () => banner()!.querySelector<HTMLButtonElement>('button')!.click());
  await waitFor(() => expect(app.container.querySelector('.ib-item')).toBeTruthy());
  expect(banner()).toBeNull();
});

test.each([
  ['Until PR author comments', 'author'],
  ['Until anyone comments', 'any'],
])('Inbox snooze menu sends %s for the selected PR', async (label, nextComment) => {
  const item = decision(1);
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const more = () =>
    app.container.querySelector<HTMLButtonElement>('[aria-label="More actions for #1"]');
  await waitFor(() => expect(more()).toBeTruthy());
  await act(async () => more()!.click());
  const choice = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-menu button')].find(
    (button) => button.textContent === label,
  );
  await act(async () => choice!.click());
  expect(inbox).toHaveBeenCalledWith({ id: item.id, nextComment, verb: 'snooze' });
  const banner = app.container.querySelector('.ib-change-banner[data-tone="neutral"]');
  expect(banner?.textContent).toContain('Snoozed');
  await act(async () =>
    banner!.querySelector<HTMLButtonElement>('.nkzw-notification-action')!.click(),
  );
  expect(inbox).toHaveBeenCalledWith({ id: item.id, verb: 'restore' });
  expect(app.container.querySelector('.ib-change-banner')).toBeNull();
});

test('Inbox shows total and production change size without treating partial data as zero', async () => {
  const changes = {
    additions: 162,
    changedFiles: 3,
    changedPaths: ['src/rollback.ts', 'tests/rollback.ts', 'README.md'],
    deletions: 34,
    fileAdditions: [10, 132, 20],
    fileNetLines: [-24, 132, 20],
  };
  const items = [
    { ...decision(1), ...changes },
    { ...decision(2), ...changes, fileAdditions: undefined },
    { ...decision(3), ...changes, changedFiles: 4 },
    { ...decision(4), ...changes, fileAdditions: [34, 128, 0], fileNetLines: [0, 128, 0] },
  ];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: vi.fn(async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await waitFor(() =>
    expect(app.container.querySelectorAll('.ib-entry-meta .change-size')).toHaveLength(4),
  );
  const rows = [...app.container.querySelectorAll('.ib-entry')];
  expect(
    rows.map((row) => [...row.querySelectorAll('.change-size b')].map((n) => n.textContent)),
  ).toEqual([
    ['196', '44'],
    ['196', '—'],
    ['196', '—'],
    ['196', '68'],
  ]);
  expect(rows[3].querySelector('.change-size')?.textContent).toContain('in 1 file');
  expect(rows[3].querySelectorAll('.change-scale [data-active="true"]')).toHaveLength(2);
});

test('Inbox separates unreviewed PRs, preloads a hovered diff and selects details without opening Review', async () => {
  const item = {
    ...decision(1),
    checks: [{ name: 'Windows unit tests', status: 'failure' as const }],
    description: 'A newly created project cannot build.',
    summary: 'Checks failed',
  };
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item, decision(2)] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  await waitFor(() => expect(query('.ib-entry-link .ib-title')).toBeTruthy());
  expect(query('.ib-entry-link .ib-pr-number').textContent).toBe('#1:');
  expect(query('.ib-heading').textContent).toContain('Needs review');
  expect(query('.ib-summary').textContent).toContain('Windows unit tests failed');
  expect(query('.ib-summary').textContent).toContain(item.description);
  await act(async () =>
    query('.ib-item').dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  await waitFor(() => expect(inbox).toHaveBeenCalledWith({ id: item.id, verb: 'preload' }));

  const second = query('.ib-entry + .ib-entry .ib-item');
  const current = () =>
    query('.ib-item[aria-current="true"]').closest('.ib-entry')?.querySelector('.ib-pr-number')
      ?.textContent;
  expect(current()).toBe('#1:');
  expect(query('.ib-details .ib-checks summary').textContent).toBe('1 failed');
  expect(query('.ib-details .ib-pr-number').textContent).toBe('#1:');
  expect(query('.ib-entry-link .ib-open-diff').textContent).toBe('Review');
  expect(query('.ib-entry + .ib-entry .ib-entry-link').getAttribute('href')).toBe(
    decision(2).url + '/files',
  );
  await act(async () => second.click());
  expect(current()).toBe('#2:');
  expect(query('.ib-details .ib-pr-number').textContent).toBe('#2:');
  await act(async () =>
    second.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' })),
  );
  expect(current()).toBe('#1:');
  expect(query('.ib-details .ib-pr-number').textContent).toBe('#1:');
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'no results',
  );
  expect(query('.ib-details')).toBeNull();
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'open' }));
});

test.each(['.ib-title', '.ib-pr-number', '.ib-open-diff'])(
  'Inbox %s opens its own PR and keeps it selected when returning to Inbox',
  async (targetSelector) => {
    const items = [decision(1), decision(2)];
    const target = items[1];
    const opening = Promise.withResolvers<void>();
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'open'
        ? opening.promise.then(() => ({ number: target.number, path: '/repo', url: target.url }))
        : { ...inboxSnapshot, items },
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      getRepositoryState: async (source) => ({
        ...repositoryState,
        files: [createChangedFile('src/app.ts')],
        source:
          source?.type === 'pull-request'
            ? { ...source, headSha: target.headSha, provider: 'github' }
            : repositoryState.source,
      }),
      inbox: inbox as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
    await waitFor(() => expect(query('.ib-details .ib-pr-number')?.textContent).toBe('#1:'));
    await act(async () => query('.ib-entry + .ib-entry .ib-entry-link ' + targetSelector).click());
    expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ id: target.id, verb: 'open' }));
    const link = query('.ib-entry + .ib-entry .ib-entry-link');
    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(link.getAttribute('aria-busy')).toBe('true');
    expect(link.hasAttribute('href')).toBe(false);
    expect(link.querySelector('.ib-open-diff')?.textContent).toBe('Review');
    expect(query('.ib-details .ib-open-diff:disabled')).toBeTruthy();
    await act(async () => opening.resolve());
    expect(query('.ib-workspace').hidden).toBe(true);
    await act(async () =>
      query('.app-shell:not(.ib-workspace) [role="tab"][aria-label="Inbox"]').click(),
    );
    expect(query('.ib-details .ib-pr-number').textContent).toBe('#2:');
  },
);

test('returning after merging a search result clears only the Inbox search', async () => {
  const item = { ...inboxPR, status: 'ready' as const };
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'open') {
      return { number: item.number, path: '/repo', url: item.url };
    }
    if (request.verb === 'checks') {
      return item;
    }
    const current = request.verb === 'merge' ? { ...item, status: 'merged' } : item;
    return { ...inboxSnapshot, items: [current, decision(1)] };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState: async (source) =>
      source?.type === 'pull-request'
        ? {
            ...repositoryState,
            source: { ...source, headSha: item.headSha, provider: 'github', title: item.title },
          }
        : repositoryState,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const click = (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-search-row input[role="combobox"]')).toBeTruthy());
  await click('.ib-nav [title="owner/project"]');
  const search = app.container.querySelector<HTMLInputElement>(
    '.ib-search-row input[role="combobox"]',
  )!;
  await setInputValue(search, '#9');
  await click('.ib-item');
  expect(search.value).toBe('#9');
  expect(app.container.querySelectorAll('.ib-entry')).toHaveLength(1);
  await click('.ib-entry-link .ib-title');
  const merge = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('.ib-pr-head button')].find(
      (button) => button.textContent === 'Merge',
    );
  await waitFor(() => expect(merge()).toBeTruthy());
  await act(async () => merge()!.click());
  await click('.ib-merge footer button:last-child');
  expect(query('.ib-pr-head [data-status="merged"]')).toBeTruthy();
  expect(query('.nkzw-notification').textContent).toBe('Merged · #9');
  expect(query('.ib-notice')).toBeNull();
  await click('.app-shell:not(.ib-workspace) [role="tab"][aria-label="Inbox"]');
  expect(search.value).toBe('');
  expect(query('.ib-nav[aria-current="true"] [title="owner/project"]')).toBeTruthy();
  expect(query('.ib-details .ib-pr-number')?.textContent).toBe('#1:');
});

test('Inbox keeps the selected PR across updates and reveals notifications outside the filter', async () => {
  const second = { ...decision(2), checkState: 'SUCCESS', workflowState: 'SUCCESS' as const };
  let items: InboxSnapshot['items'] = [decision(1), second];
  let changed: (() => void) | undefined;
  let reopen: ((id?: string) => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
    onInboxOpen: (callback) => {
      reopen = callback;
      return () => {
        reopen = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const current = () => query('.ib-details .ib-pr-number')?.textContent;
  await waitFor(() => expect(current()).toBe('#1:'));
  await act(async () => query('.ib-entry + .ib-entry .ib-item').click());
  expect(current()).toBe('#2:');
  expect(query('.ib-details .ib-checks')).toBeNull();
  expect(app.container.textContent).not.toContain('CI passed');
  items = [decision(3), decision(1), { ...second, description: 'Updated' }];
  await act(async () => changed?.());
  await waitFor(() => expect(query('.ib-details').textContent).toContain('Updated'));
  expect(current()).toBe('#2:');
  const search = app.container.querySelector<HTMLInputElement>(
    '.ib-search-row input[role="combobox"]',
  )!;
  await setInputValue(search, '#1');
  expect(current()).toBe('#1:');
  await act(async () => reopen?.(second.id));
  await waitFor(() => expect(current()).toBe('#2:'));
  expect(search.value).toBe('');
  expect(query('.ib-side')).toBeNull();
  items = [decision(1)];
  await act(async () => changed?.());
  await waitFor(() => expect(current()).toBe('#1:'));
});

async function addInboxFilter(container: HTMLElement, term: string, option: string) {
  const input = container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!;
  await act(async () => input.focus());
  await setInputValue(input, term);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
  });
  await waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toBe(option));
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  });
}

test('Inbox combines a repository selected in the sidebar with author and line tokens', async () => {
  const items = [
    { ...decision(1), additions: 90, author: 'mina', deletions: 9 },
    { ...decision(2), additions: 90, author: 'mina', deletions: 10 },
    { ...decision(3), additions: 2, deletions: 3 },
  ];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const repo = () =>
    app.container.querySelector<HTMLButtonElement>('.ib-sidebar .ib-nav[aria-haspopup="menu"]')!;
  const rows = () =>
    [...app.container.querySelectorAll('.ib-item')].map((row) => row.getAttribute('aria-label'));
  await waitFor(() => expect(rows()).toHaveLength(3));
  await act(async () => repo().click());
  expect(app.container.querySelector('.nkzw-filter-token')?.textContent).toContain('owner/project');
  await addInboxFilter(app.container, '@mina', 'Author is @mina');
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    '<100',
  );
  expect(rows()).toEqual(['Show details for #1']);
  await addInboxFilter(app.container, '<100', 'Lines < 100');
  expect(app.container.querySelectorAll('.nkzw-filter-token')).toHaveLength(3);
  expect(rows()).toEqual(['Show details for #1']);
  await act(async () =>
    app.container
      .querySelector<HTMLButtonElement>('.ib-search-row [aria-label="Clear search"]')!
      .click(),
  );
  expect(repo().getAttribute('aria-current')).toBe('false');
  expect(rows()).toHaveLength(3);
});

test('Inbox keeps merged PRs in the status filter and out of the sidebar', async () => {
  const items = [decision(1), { ...decision(2), status: 'merged' as const }];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const find = (selector: string, label: string) =>
    [...app.container.querySelectorAll<HTMLElement>(selector)].find(
      (element) => element.textContent === label,
    );
  const rows = () =>
    [...app.container.querySelectorAll('.ib-item')].map((row) => row.getAttribute('aria-label'));
  await waitFor(() => expect(rows()).toEqual(['Show details for #1']));
  expect(app.container.querySelector('.ib-sidebar')?.textContent).not.toContain('Merged');
  expect(find('.ib-sidebar .ib-nav', 'Pull requests1')).toBeTruthy();

  await chooseMenuItem(app.container, 'Sort by date', 'Oldest');
  await addInboxFilter(app.container, 'Merged', 'Status is Merged');
  expect(rows()).toEqual(['Show details for #2']);
  await act(async () =>
    app.container
      .querySelector<HTMLButtonElement>('.ib-search-row [aria-label="Clear search"]')!
      .click(),
  );
  expect(rows()).toEqual(['Show details for #1']);
});

test('Needs review matches the batch and separates queued and running PRs', async () => {
  const items = [
    decision(1),
    decision(2),
    { ...decision(3), status: 'waiting' as const },
    { ...decision(4), reviewedAt: 123, verdict: 'decision' },
  ];
  const inbox = vi.fn(async () => ({
    ...inboxSnapshot,
    items,
    jobs: items.map(({ id }, index) => ({
      id: 'review:' + id,
      itemId: id,
      label: 'Review ' + id,
      status: ['done', 'error', 'running', 'queued'][index],
      updatedAt: 123,
      waitingForThread: index === 3,
    })),
  }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const sections = () => [...app.container.querySelectorAll('.ib-scroller section')];
  const folder = (name: string) =>
    [...app.container.querySelectorAll<HTMLButtonElement>('.ib-sidebar .ib-nav')].find((button) =>
      button.textContent?.startsWith(name),
    )!;
  const rows = (index: number) =>
    [...sections()[index].querySelectorAll('.ib-item')].map((row) =>
      row.getAttribute('aria-label'),
    );
  await waitFor(() => expect(sections()).toHaveLength(2));
  const [pending, active] = sections();
  expect(pending.querySelector('.ib-heading')?.textContent).toBe('Needs review 2');
  expect(rows(0)).toEqual(['Show details for #1', 'Show details for #2']);
  const batch = pending.querySelector<HTMLButtonElement>('.ib-batch')!;
  expect(batch.textContent).toBe('Review 2 with Codex');
  expect(active.querySelector('.ib-heading')?.textContent).toBe('In review 2');
  expect(rows(1)).toEqual(['Show details for #3', 'Show details for #4']);
  expect(active.querySelector('.ib-batch')).toBeNull();
  expect(active.textContent).toContain('Waiting for thread');
  await act(async () => batch.click());
  expect(inbox).toHaveBeenLastCalledWith({
    items: items.slice(0, 2).map(({ headSha, id }) => ({ headSha, id })),
    verb: 'queue-reviews',
  });
  await act(async () => folder('In review').click());
  expect(sections()).toHaveLength(1);
  expect(rows(0)).toEqual(['Show details for #3', 'Show details for #4']);
  expect(app.container.querySelector('.ib-details .ib-pad > .ib-row')?.textContent).toContain(
    'In review',
  );
  await act(async () => folder('Needs review').click());
  expect(sections()).toHaveLength(1);
  expect(rows(0)).toEqual(['Show details for #1', 'Show details for #2']);
});

test('Inbox queues only unreviewed decisions in the filtered list and shows review progress', async () => {
  const items = [
    decision(1),
    { ...decision(2), conflicts: true },
    { ...decision(3), reviewedAt: 123 },
    { ...decision(4), title: 'Unrelated' },
    { ...decision(5), removed: true },
    { ...decision(6), snoozedUntil: 253_402_300_799 },
    { ...decision(7), draft: true },
    { ...decision(8), closed: true },
    { ...decision(9), queued: true },
  ];
  const inbox = vi.fn(async (request: InboxRequest) => ({
    ...inboxSnapshot,
    items,
    jobs:
      request.verb === 'queue-reviews'
        ? request.items.map(({ id }, index) => ({
            id: 'review:' + id,
            itemId: id,
            label: 'Review ' + id,
            status: index === 0 ? 'running' : 'queued',
            updatedAt: 123,
          }))
        : [],
  }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const button = (label: string) =>
    [...app.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === label,
    );
  await waitFor(() => expect(button('Review 3 with Codex')).toBeTruthy());
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'Parser',
  );
  expect(app.container.querySelector('.ib-sidebar')?.textContent).toContain('Needs review2');
  await act(async () => button('Review 2 with Codex')!.click());
  expect(inbox).toHaveBeenLastCalledWith({
    items: [
      { headSha: 'sha1', id: 'owner/project#1' },
      { headSha: 'sha2', id: 'owner/project#2' },
    ],
    verb: 'queue-reviews',
  });
  const headings = [...app.container.querySelectorAll('.ib-section-header .ib-heading')].map(
    (heading) => heading.textContent,
  );
  expect(headings).toContain('In review 2');
  expect(headings.some((label) => label?.startsWith('Needs review'))).toBe(false);
  const progress = [...app.container.querySelectorAll('.ib-entry-meta > .ib-sub')];
  expect(progress.map((node) => node.textContent)).toEqual(['Reviewing…', 'Queued']);
  await act(async () => progress[0].closest('.ib-entry')!.querySelector('button')!.click());
  expect(button('Reviewing…')?.disabled).toBe(true);
  expect(
    button('Reviewing…')?.querySelector('.ib-status-label')?.getAttribute('data-reserve'),
  ).toBe('Re-review with Codex');
  await act(async () => progress[1].closest('.ib-entry')!.querySelector('button')!.click());
  expect(button('Queued')?.disabled).toBe(true);
  expect(button('Queued')?.querySelector('.ib-status-label')?.getAttribute('data-reserve')).toBe(
    'Re-review with Codex',
  );
  expect(button('Review 2 with Codex')).toBeUndefined();
  expect(button('Discuss')).toBeTruthy();
});

test('Inbox search puts waiting matches in the regular list with a collapsible heading', async () => {
  const waiting = Array.from({ length: 6 }, (_, i) => ({
    ...decision(i + 2),
    status: 'waiting' as const,
    title: 'App-to-app calls ' + i,
    verdict: 'waiting',
  }));
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [decision(1), ...waiting] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector);
  await waitFor(() => expect(query('.ib-item')).toBeTruthy());
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'app-to-app',
  );
  const heading = query('.ib-scroller > section:first-child .ib-heading')!;
  expect(heading.textContent).toContain('Waiting 6');
  expect(query('.ib-scroller .ib-empty')).toBeNull();
  expect(app.container.querySelectorAll('.ib-scroller .ib-item')).toHaveLength(6);
  await act(async () => heading.click());
  expect(query('.ib-scroller .ib-item')).toBeNull();
  await act(async () => heading.click());
  expect(query('.ib-scroller .ib-item')).toBeTruthy();
});

test('a PR waiting for a quiet branch can still be reviewed immediately', async () => {
  const item = { ...decision(1), automaticReviewAfter: Math.floor(Date.now() / 1000) + 3600 };
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const details = () => app.container.querySelector('.ib-details')!;
  await waitFor(() => expect(details()?.textContent).toContain('Automatic review after'));
  const review = [...details().querySelectorAll('button')].find(
    (button) => button.textContent === 'Review with Codex',
  )!;
  await act(async () => review.click());
  expect(inbox).toHaveBeenCalledWith({
    items: [{ headSha: item.headSha, id: item.id }],
    verb: 'queue-reviews',
  });
});

test('batch actions queue only eligible PRs in their own visible section', async () => {
  const waiting = (number: number) => ({ ...decision(number), status: 'waiting' as const });
  const items = [
    {
      ...decision(1),
      reviewHistory: [{ headSha: 'sha1', reviewedAt: 1, summary: 'Looks good', verdict: 'ready' }],
      summary: 'Review needed',
    },
    decision(12),
    { ...waiting(2), automaticReviewAfter: Math.floor(Date.now() / 1000) + 3600 },
    waiting(13),
    { ...waiting(3), snoozedUntil: 253_402_300_799 },
    { ...waiting(4), draft: true },
    { ...waiting(5), removed: true },
    { ...waiting(6), closed: true },
    { ...waiting(7), queued: true },
    { ...waiting(8), reviewedAt: 1 },
    { ...waiting(9), title: 'Unrelated' },
    waiting(10),
    { ...waiting(11), verdict: 'waiting' },
  ];
  const inbox = vi.fn(async () => ({
    ...inboxSnapshot,
    items,
    jobs: [
      {
        id: 'review:owner/project#10',
        itemId: 'owner/project#10',
        label: 'Review',
        status: 'running',
        updatedAt: 123,
      },
    ],
  }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const headers = () => [...app.container.querySelectorAll<HTMLElement>('.ib-section-header')];
  const batch = (label: string) =>
    headers()
      .find((h) => h.textContent?.startsWith(label))
      ?.querySelector<HTMLButtonElement>('.ib-batch');
  await waitFor(() => expect(batch('Needs review')?.textContent).toBe('Review 2 with Codex'));
  expect(app.container.querySelector('.ib-search-row .ib-batch')).toBeNull();
  expect(batch('Waiting')).toBeUndefined();
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'Parser',
  );
  expect(batch('Waiting')?.textContent).toBe('Review 2 with Codex');
  await act(async () => batch('Needs review')!.click());
  expect(inbox).toHaveBeenLastCalledWith({
    items: [
      { headSha: 'sha1', id: 'owner/project#1' },
      { headSha: 'sha12', id: 'owner/project#12' },
    ],
    verb: 'queue-reviews',
  });
  await act(async () => batch('Waiting')!.click());
  expect(inbox).toHaveBeenLastCalledWith({
    items: [
      { headSha: 'sha2', id: 'owner/project#2' },
      { headSha: 'sha13', id: 'owner/project#13' },
    ],
    verb: 'queue-reviews',
  });
});

test('Your decision follows the live blocker in both the row and sidebar', async () => {
  let item: InboxSnapshot['items'][number] = {
    ...decision(1),
    agentSummary: 'Empty paths are now handled.',
    baseRef: 'trunk',
    findings: [],
    mergeState: 'BEHIND',
    summary: 'CI approval required',
    verdict: 'ready',
  };
  let changed: (() => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items: [item] })) as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector);
  const question = async (text: string) => {
    await waitFor(() => expect(query('.ib-summary')?.textContent).toBe(text));
    expect(query('.ib-details .ib-decision-guide strong')?.textContent).toBe(text);
  };
  await question('Approve workflow runs for @sam’s changes?');
  expect(query('.ib-decision-guide')?.textContent).toContain('build scripts');
  expect(query('.ib-decision-guide a')?.getAttribute('href')).toBe(item.url);
  item = { ...item, conflicts: true, summary: 'Merge conflicts' };
  await act(async () => changed?.());
  await question('Ask @sam to resolve conflicts with trunk?');
  expect(query('.ib-decision-guide')?.textContent).not.toContain('workflow');
  item = {
    ...item,
    checks: [{ name: 'Windows', status: 'failure', url: 'https://example.com/logs' }],
    conflicts: false,
    summary: 'Checks failed',
  };
  await act(async () => changed?.());
  await question('Retry Windows or request a fix?');
  expect(query('.ib-details .ib-checks button')).toBeNull();
  expect(query('.ib-details .ib-checks[open] a')?.getAttribute('href')).toBe(
    'https://example.com/logs',
  );
  item = {
    ...item,
    checks: [],
    reviewExplanation: 'The parser accepts empty paths without throwing.',
    status: 'ready',
    summary: 'Behind trunk · ' + item.agentSummary,
  };
  await act(async () => changed?.());
  await waitFor(() => expect(query('.ib-summary')?.textContent).toBe(item.summary));
  expect(query('.ib-decision-guide')).toBeNull();
  expect(query('.ib-details')?.textContent).toContain('Behind trunk');
  expect(query('.ib-details')?.textContent).toContain(item.reviewExplanation);
  expect(query('.ib-details')?.textContent).not.toContain('Ask @sam to update');
  item = { ...item, mergeState: 'CLEAN', summary: item.agentSummary };
  await act(async () => changed?.());
  await waitFor(() => expect(query('.ib-decision-guide')).toBeNull());
  expect(query('.ib-summary')?.textContent).toBe(item.agentSummary);
});

test('older decisions surface the blocked behavior and only link an unambiguous file', async () => {
  const item = {
    ...decision(1),
    agentSummary: 'Local tests passed; prerender binding remains sandbox-blocked.',
    changedPaths: ['src/prerender.ts', 'src/app.ts'],
    findings: [],
    verdict: 'decision',
  };
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items: [item] })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector(selector)?.textContent;
  await waitFor(() =>
    expect(query('.ib-summary')).toBe('Require a test for prerender binding before merging?'),
  );
  expect(query('.ib-decision-guide .ib-finding-link')).toBe('src/prerender.ts');
  expect(query('.ib-decision-guide')).toContain('passing run');
});

test('Inbox separates a one-line card from the assessment and each actionable issue', async () => {
  const agentSummary = 'Empty filenames still crash the parser.';
  const reviewExplanation =
    'The new parser accepts spaces in paths. Two malformed inputs still crash the import.';
  const item = {
    ...inboxPR,
    agentSummary,
    checks: [
      { name: 'Build', status: 'pending' as const },
      { name: 'Types', status: 'success' as const },
    ],
    checkState: 'PENDING',
    findings: [
      ...inboxPR.findings,
      {
        body: 'An invalid escape throws.',
        line: 42,
        path: 'src/path.ts',
        title: 'Handle invalid escapes',
      },
    ],
    reviewComplete: false,
    reviewExplanation,
    summary: 'Checks running',
    verification: 'PR Review · Dec 22, 06:35 JST. Reproduced both crashes in the parser tests.',
  };
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  await waitFor(() =>
    expect(query('.ib-details .ib-explanation')?.textContent).toBe(reviewExplanation),
  );
  expect(query('.ib-summary').textContent).toBe(agentSummary);
  expect(query('.ib-details').textContent).not.toContain(agentSummary);
  expect(app.container.textContent).not.toMatch(/Checks running|1 pending|1 passed/);
  const issues = app.container.querySelectorAll('.ib-details .ib-review-issues li');
  expect(issues).toHaveLength(2);
  expect(issues[0].textContent).toContain('Empty filename');
  expect(issues[1].textContent).toContain('An invalid escape throws.');
  expect(issues[1].textContent).toContain('src/path.ts:42');
  expect(query('.ib-verification').hasAttribute('open')).toBe(false);
  expect(query('.ib-verification summary svg')).toBeTruthy();
  expect(query('.ib-verification summary').textContent).toContain('Verification incomplete');
  const preview = query('.ib-verification summary small').textContent;
  expect(preview).toBe('Reproduced both crashes in the parser tests.');
  await act(async () => query('.ib-verification summary').click());
  expect(query('.ib-verification').hasAttribute('open')).toBe(true);
  expect(query('.ib-verification p').textContent).toBe(preview);
});

test('Inbox separates previous reviews and keeps GitHub in the discussion panel', async () => {
  const current = {
    headSha: inboxPR.headSha,
    reviewedAt: 200,
    summary: 'Missing error case',
    verdict: 'feedback',
    verification: 'Reproduced with the CLI',
  };
  const item = {
    ...inboxPR,
    ...current,
    reviewHistory: [
      { headSha: 'older-sha', reviewedAt: 100, summary: 'Looks good', verdict: 'ready' },
      current,
    ],
    threadAgent: 'codex' as const,
    threadId: '11111111-2222-4333-8444-555555555555',
  };
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  await waitFor(() => expect(query('.ib-summary')).toBeTruthy());
  await act(async () => query('.ib-summary').click());
  expect(query('.ib-verification summary small').textContent).toBe(current.verification);
  expect(query('.ib-verification p').textContent).toBe(current.verification);
  expect(query('.ib-history').textContent).not.toContain(current.verification);
  expect(query('.ib-history summary svg')).toBeTruthy();
  expect(query('.ib-history summary').textContent).toBe('Previous reviews · 1');
  expect(query('.ib-history').textContent).toContain('Unverified');
  expect(query('.ib-history').textContent).toContain('Looks good');
  const openDiff = query('.ib-details button.ib-open-diff');
  expect(openDiff.textContent).toBe('Review');
  expect(openDiff.querySelector('svg')).toBeNull();
  expect(query('.ib-details a.nkzw-button')).toBeNull();
  await clickDetailAction(app.container, 'Discuss');
  expect(app.container.querySelector<HTMLAnchorElement>('.ib-side a.nkzw-button')?.href).toBe(
    inboxPR.url,
  );
  expect(app.container.textContent).not.toContain('Open in Codex');
});

const dragDivider = async (shell: HTMLElement, rect: DOMRect, ...positions: Array<number>) => {
  const handle = shell.querySelector<HTMLElement>(':scope > .sidebar-resizer')!;
  handle.setPointerCapture = vi.fn();
  handle.releasePointerCapture = vi.fn();
  shell.getBoundingClientRect = () => rect;
  await act(async () => {
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    for (const clientX of positions) {
      handle.dispatchEvent(new MouseEvent('pointermove', { clientX }));
    }
    handle.dispatchEvent(new MouseEvent('pointerup'));
  });
};

test('Right panels resize independently of navigation and remember their width across panes', async () => {
  window.localStorage.removeItem('codiff:panel-width');
  window.localStorage.setItem('codiff:sidebar-width', '320');
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState: async () => ({
      ...repositoryState,
      source: {
        headSha: inboxPR.headSha,
        provider: 'github',
        title: inboxPR.title,
        type: 'pull-request',
        url: inboxPR.url,
      },
    }),
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  await waitFor(() => expect(query('.ib-details')).toBeTruthy());
  const panel = query('.ib-details');
  await dragDivider(panel, new DOMRect(820, 0, 380, 720), 690);
  expect(panel.style.getPropertyValue('--panel-width')).toBe('510px');
  expect(window.localStorage.getItem('codiff:sidebar-width')).toBe('320');
  await act(async () => query('.ib-workspace [aria-label="Review"]').click());
  await act(async () => query('.ib-pr-head [aria-label="Review & discuss"]').click());
  expect(query('aside.ib-review > .sidebar-resizer')).toBeTruthy();
  expect(query('aside.ib-review').style.getPropertyValue('--panel-width')).toBe('510px');
  const review = query('aside.ib-review');
  await dragDivider(review, new DOMRect(690, 0, 510, 720), 780);
  expect(panel.style.getPropertyValue('--panel-width')).toBe('420px');
  expect(window.localStorage.getItem('codiff:panel-width')).toBe('420');
  window.localStorage.removeItem('codiff:panel-width');
});

test('Inbox and Review share the left sidebar width', async () => {
  window.localStorage.setItem('codiff:sidebar-width', '320');
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const rect = new DOMRect(0, 0, 1000, 700);
  await waitFor(() => expect(query('.ib-sidebar')).toBeTruthy());
  const inbox = query('.ib-list');
  const review = query('.app-shell:not(.ib-workspace)');
  const checkWidth = (width: number) => {
    expect(inbox.style.gridTemplateColumns).toBe(review.style.gridTemplateColumns);
    expect(inbox.style.gridTemplateColumns.startsWith('min(' + width + 'px,')).toBe(true);
    expect(window.localStorage.getItem('codiff:sidebar-width')).toBe(String(width));
  };
  checkWidth(320);
  await dragDivider(inbox, rect, 390);
  checkWidth(390);
  await act(async () => query('.ib-workspace [role="tab"][aria-label="Review"]').click());
  await dragDivider(review, rect, 275);
  await act(async () =>
    query('.app-shell:not(.ib-workspace) [role="tab"][aria-label="Inbox"]').click(),
  );
  checkWidth(275);
  await dragDivider(inbox, rect, 190, 60);
  expect(query('.ib-sidebar')).toBeNull();
  expect(review.classList.contains('sidebar-collapsed')).toBe(false);
  await act(async () => query('.ib-workspace .sidebar-toggle-button').click());
  checkWidth(275);
});

test('Cmd+R refreshes only the active pane and switches update the window reload target', async () => {
  let refresh: () => void;
  const inbox = vi.fn(async () => inboxSnapshot);
  const getRepositoryState = vi.fn(async () => repositoryState);
  const setInboxVisible = vi.fn();
  window.codiff = createCodiffMock({
    getRepositoryState,
    inbox: inbox as Window['codiff']['inbox'],
    onRefreshRequest: (callback) => {
      refresh = callback;
      return () => {};
    },
    setInboxVisible,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  await waitFor(() => expect(query('[role="tab"][aria-label="Inbox"]')).toBeTruthy());
  await act(async () => query('[role="tab"][aria-label="Inbox"]').click());
  await waitFor(() => expect(query('.ib-sidebar')).toBeTruthy());
  expect(query('.ib-sidebar').textContent).not.toMatch(/Subscriptions|Automation/);
  expect(query('.ib-workspace [aria-label="Settings"]')).toBeTruthy();
  expect(setInboxVisible).toHaveBeenLastCalledWith(true);
  inbox.mockClear();
  getRepositoryState.mockClear();
  await act(async () => refresh());
  expect(inbox).toHaveBeenCalledWith({ all: true, verb: 'list' });
  expect(getRepositoryState).not.toHaveBeenCalled();
  expect(query('.ib-workspace').hidden).toBe(false);

  await act(async () => query('.ib-workspace [role="tab"][aria-label="Review"]').click());
  expect(setInboxVisible).toHaveBeenLastCalledWith(false);
  inbox.mockClear();
  await act(async () => refresh());
  expect(getRepositoryState).toHaveBeenCalledTimes(1);
  expect(inbox).not.toHaveBeenCalled();
  expect(query('.ib-workspace').hidden).toBe(true);
});

const reviewThread = { id: '11111111-2222-4333-8444-555555555555', name: 'PR Review' };
const threadOption = { ...reviewThread, cwd: '/project', updatedAt: 123 };

test('Inbox settings save and clear a repo thread immediately and roll back a busy switch', async () => {
  const repo = inboxPR.repo;
  const otherThread = { ...threadOption, id: 'other', name: 'PR feedback' };
  const save = Promise.withResolvers<void>();
  let blocked = false;
  let snapshot: typeof inboxSnapshot = {
    ...inboxSnapshot,
    subscriptions: [
      { repo, webhooks: true },
      { repo: 'owner/other', reviewThread: otherThread },
    ],
  };
  const previous = Promise.withResolvers<{ threads: Array<typeof threadOption> }>();
  const inbox = vi.fn(async (request: InboxRequest) => {
    switch (request.verb) {
      case 'review-threads':
        return request.query ? { threads: [threadOption, otherThread] } : previous.promise;
      case 'set-review-thread':
        await save.promise;
        if (blocked) {
          throw new Error('Wait for the current review to finish');
        }
        snapshot = {
          ...snapshot,
          subscriptions: [request.threadId ? { repo, reviewThread } : { repo }],
        };
        break;
      case 'open-review-thread':
        return;
    }
    return snapshot;
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const picker = '[aria-label="Review thread for owner/project"]';
  const open = async () => {
    await click('.ib-sidebar .ib-nav.ib-sub');
    if (snapshot.subscriptions.length === 2) {
      expect(query('.ib-subscription [title="Webhooks"]')).toBeTruthy();
      expect(query('.ib-subscription [title="Polling every 3 minutes"]')).toBeTruthy();
    }
    await click(picker);
  };
  await waitFor(() => expect(query('.ib-details')).toBeTruthy());
  await open();
  await waitFor(() =>
    expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ repo, verb: 'review-threads' })),
  );
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('[aria-label="Search Codex threads"]')!,
    'PR',
  );
  await waitFor(() =>
    expect(query('.ib-thread-options')?.textContent).toContain(reviewThread.name),
  );
  await act(async () => previous.resolve({ threads: [] }));
  expect(query('.ib-thread-options button:disabled').textContent).toContain(
    'Connected to owner/other',
  );
  await click('.ib-thread-options button');
  expect(query(picker).textContent).toContain(reviewThread.name);
  const apply = '.nkzw-settings > section > .nkzw-row button:not([data-variant="quiet"])';
  expect(query(apply)).toBeNull();
  expect(query(picker).disabled).toBe(true);
  await act(async () => save.resolve());
  expect(query(apply)).toBeNull();
  await click('.ib-settings [aria-label="Close"]');
  expect(inbox).toHaveBeenCalledWith({
    repo,
    threadId: reviewThread.id,
    verb: 'set-review-thread',
  });
  expect(query('.ib-details .ib-thread-link')?.textContent).toBe(reviewThread.name);
  await click('.ib-details .ib-thread-link');
  expect(inbox).toHaveBeenCalledWith({ repo, verb: 'open-review-thread' });
  await open();
  blocked = true;
  await click('.ib-thread-options button');
  expect(query('.ib-settings-notice').textContent).toContain('Wait for the current review');
  expect(query(picker).textContent).toContain(reviewThread.name);
  expect(query(apply)).toBeNull();
  blocked = false;
  await click(picker);
  await click('.ib-thread-options button');
  expect(query(apply)).toBeNull();
  expect(inbox).toHaveBeenCalledWith({ repo, threadId: null, verb: 'set-review-thread' });
  expect(query('.ib-details .ib-thread-link')).toBeNull();
  expect(query('.ib-details').textContent).toContain('Empty filename');
});

test('Inbox can connect a thread at first subscription before the daemon starts', async () => {
  const repo = inboxPR.repo;
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'repositories') {
      return { repositories: [{ repo }] };
    }
    if (request.verb === 'review-threads') {
      return { threads: [threadOption] };
    }
    return { ...inboxSnapshot, settings: { enabled: false, paused: false }, subscriptions: [] };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const click = async (selector: string) => {
    await waitFor(() => expect(app.container.querySelector(selector)).toBeTruthy());
    await act(async () => app.container.querySelector<HTMLButtonElement>(selector)!.click());
  };
  await click('.ib-setup input[aria-label="owner/project"]');
  await click('.ib-setup .ib-subscription button');
  await click('[role="dialog"] .ib-thread-options button:nth-child(2)');
  await click('.ib-setup-footer button:last-child');
  expect(inbox).toHaveBeenCalledWith({ repo, threadId: reviewThread.id, verb: 'subscribe' });
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'set-review-thread' }));
});

test.each(['Inbox', 'Review'])('Activity toggles its side panel from %s', async (mode) => {
  window.codiff = createCodiffMock({
    getLaunchOptions: async () => ({ ...(await launchInbox()), inbox: mode === 'Inbox' }),
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const toolbar = mode === 'Inbox' ? '.ib-workspace' : '.app-shell:not(.ib-workspace)';
  const button = () => app.container.querySelector<HTMLButtonElement>(toolbar + ' .ib-activity')!;
  const panel = () => app.container.querySelector('aside.ib-side');
  await waitFor(() => expect(button()?.getAttribute('aria-expanded')).toBe('false'));
  await act(async () => button().click());
  const titleId = panel()?.getAttribute('aria-labelledby');
  expect(titleId && document.getElementById(titleId)?.textContent).toBe('Activity');
  expect(button().getAttribute('aria-expanded')).toBe('true');
  await act(async () => button().click());
  expect(panel()).toBeNull();
  expect(button().getAttribute('aria-expanded')).toBe('false');
});

test('Activity badges outstanding work and excludes the background daemon', async () => {
  const job = { label: 'Review', status: 'running' as const, updatedAt: 123 };
  const jobs = [
    { ...job, id: 'daemon' },
    { ...job, id: 'review:1' },
    { ...job, id: 'review:2', status: 'queued' as const },
    { ...job, id: 'review:3', status: 'done' as const },
  ];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, jobs })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const activity = () => app.container.querySelector('.ib-workspace .ib-activity');
  await waitFor(() => expect(activity()?.textContent).toBe('2'));
  expect(activity()?.getAttribute('aria-description')).toBe('1 running, 1 queued');
  expect(activity()?.matches('[data-icon-only="true"]')).toBe(true);
  expect(activity()?.querySelector('svg.ib-ready')).toBeTruthy();
});

test('Activity reports queued revisions and Discuss queues a PR-specific message in the same thread', async () => {
  const job = {
    headSha: inboxPR.headSha,
    id: 'review:' + inboxPR.id,
    itemId: inboxPR.id,
    label: 'Review',
    status: 'queued' as const,
    updatedAt: 123,
    waitingForThread: true,
  };
  let jobs = [job];
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'discuss') {
      jobs = [job, { ...job, id: 'discuss:' + inboxPR.id + ':1' }];
      return { queued: true, text: '' };
    }
    return { ...inboxSnapshot, jobs, subscriptions: [{ repo: inboxPR.repo, reviewThread }] };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() =>
    expect(query('.ib-details .ib-thread-link')?.textContent).toBe(reviewThread.name),
  );
  expect(query('.ib-workspace .ib-activity-count').textContent).toBe('1');
  expect(query('.ib-workspace .ib-activity .ib-ready')).toBeNull();
  await click('.ib-workspace [aria-label="Activity"]');
  expect(query('.ib-side .ib-thread-link').textContent).toBe(reviewThread.name);
  expect(query('.ib-side').textContent).toContain('Waiting for Codex to release the thread');
  expect(query('.ib-side').textContent).not.toMatch(/Subscriptions|Automation/);
  expect(query('.ib-side .ib-activity-job').textContent).toContain(inboxPR.headSha);
  const handoff = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-side button')].find(
    (b) => b.textContent === 'Review in thread',
  )!;
  await act(async () => handoff.click());
  expect(inbox).toHaveBeenCalledWith({
    items: [{ headSha: inboxPR.headSha, id: inboxPR.id }],
    repo: inboxPR.repo,
    threadId: reviewThread.id,
    verb: 'review-in-thread',
  });
  await click('.ib-side [aria-label="Close"]');
  await clickDetailAction(app.container, 'Discuss');
  await waitFor(() => expect(inboxEditor(app.container, 'Ask agent')).toBeTruthy());
  expect(query('.ib-side .ib-thread-link').textContent).toBe(reviewThread.name);
  await editMarkdown(inboxEditor(app.container, 'Ask agent'), 'Did you check this?');
  expect(query('.ib-side [type="submit"]').textContent).toBe('Queue');
  await submitEditor(inboxEditor(app.container, 'Ask agent'));
  expect(inbox).toHaveBeenCalledWith({
    body: 'Did you check this?',
    id: inboxPR.id,
    verb: 'discuss',
  });
  await waitFor(() => expect(query('.ib-side').textContent).toContain('1 message queued'));
});

test('Settings writes individual preferences immediately and flushes typing on close', async () => {
  const config = createDefaultConfig();
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'preferences') {
      return { ...config, settings: { ...config.settings, ...request.settings } };
    }
    return request.verb === 'settings'
      ? { ...inboxSnapshot, settings: { ...inboxSnapshot.settings, ...request } }
      : inboxSnapshot;
  });
  window.codiff = createCodiffMock({
    getConfig: async () => config,
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-workspace .ib-activity')).toBeTruthy());
  expect(query('.ib-workspace .ib-activity').textContent).toBe('');
  await click('.ib-workspace [aria-label="Settings"]');
  expect(query('.ib-settings footer button')).toBeNull();
  expect(
    [...app.container.querySelectorAll<HTMLAnchorElement>('.ib-settings footer a')].map((link) => [
      link.getAttribute('aria-label'),
      link.href,
    ]),
  ).toEqual([
    ['fate', 'https://fate.technology/'],
    ['Apollo', 'https://design.nakazawa.tech/'],
    ['Nakazawa Tech', 'https://nakazawa.tech/'],
  ]);
  await click('.ib-settings [role="switch"]');
  expect(inbox).toHaveBeenCalledWith({
    settings: { checkForUpdates: !config.settings.checkForUpdates },
    verb: 'preferences',
  });
  await click('.ib-settings label:last-of-type [role="switch"]');
  expect(inbox).toHaveBeenCalledWith({ notifications: true, verb: 'settings' });
  const editor = app.container.querySelector<HTMLInputElement>('.ib-settings input')!;
  await setInputValue(editor, 'ze');
  await setInputValue(editor, 'zed');
  await click('.ib-settings [aria-label="Close"]');
  expect(inbox.mock.calls.filter(([r]) => r.verb === 'preferences')).toHaveLength(2);
  expect(inbox).toHaveBeenCalledWith({ settings: { editorCommand: 'zed' }, verb: 'preferences' });
});

test('Settings keeps unfinished hunk aliases editable and records a literal comma', async () => {
  const config = createDefaultConfig();
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'preferences') {
      return { ...config, keymap: { ...config.keymap, ...request.keymap } };
    }
    return inboxSnapshot;
  });
  window.codiff = createCodiffMock({
    getConfig: async () => config,
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const click = async (selector: string) =>
    act(async () => app.container.querySelector<HTMLButtonElement>(selector)!.click());
  await waitFor(() =>
    expect(app.container.querySelector('.ib-workspace .ib-activity')).toBeTruthy(),
  );
  await click('.ib-workspace [aria-label="Settings"]');
  const shortcuts = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-settings nav button'),
  ].find((button) => button.textContent === 'Shortcuts')!;
  await act(async () => shortcuts.click());
  await click('[aria-label="Type shortcut for Next hunk"]');
  const editor = app.container.querySelector<HTMLInputElement>('.ib-shortcut-field input')!;
  await setInputValue(editor, 'j, ');
  expect(editor.value).toBe('j, ');
  await setInputValue(editor, editor.value + 'n');
  await click('[aria-label="Confirm shortcut"]');
  expect(inbox).toHaveBeenCalledWith({
    keymap: { nextHunk: ['j', 'n'] },
    settings: {},
    verb: 'preferences',
  });
  await click('[aria-label="Record shortcut for Next hunk"]');
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'Comma',
        key: ',',
      }),
    );
  });
  await click('[aria-label="Confirm shortcut"]');
  expect(inbox).toHaveBeenCalledWith({
    keymap: { nextHunk: 'Comma' },
    settings: {},
    verb: 'preferences',
  });
});

test('failed settings writes revert the switch and show a dismissible notice outside the form', async () => {
  const config = createDefaultConfig();
  window.codiff = createCodiffMock({
    getConfig: async () => config,
    getLaunchOptions: launchInbox,
    inbox: (async (request: InboxRequest) => {
      if (request.verb === 'preferences') {
        throw new Error('Could not write settings');
      }
      return inboxSnapshot;
    }) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const toggle = '.ib-settings [role="switch"]';
  await waitFor(() => expect(query('.ib-workspace .ib-activity')).toBeTruthy());
  await click('.ib-workspace [aria-label="Settings"]');
  const before = query(toggle).matches(':checked');
  await click(toggle);
  expect(query(toggle).matches(':checked')).toBe(before);
  expect(query('.nkzw-settings [role="alert"]')).toBeNull();
  expect(query('.ib-settings .ib-change-banner:has([role="alert"])').textContent).toContain(
    'Could not write settings',
  );
  await click('.ib-settings [aria-label="Dismiss error"]');
  expect(query('.ib-settings .ib-change-banner')).toBeNull();
  expect(query(toggle)).toBeTruthy();
});

test('Done targets one notification, a repository or the expanded search results without opening a thread', async () => {
  const version = '2026-01-01T12:34:56Z';
  const notifications = ['first', 'second', 'third', 'fourth', 'ignored'].map((id, index) => ({
    author: 'sam',
    explanation: 'Mention',
    id,
    kind: 'Mentions' as const,
    number: index + 1,
    pr: false,
    reason: index === 3 ? 'team_mention' : 'mention',
    repo: index < 2 ? 'team/a' : 'team/b',
    state: index === 4 ? ('ignored' as const) : ('inbox' as const),
    summary: '',
    title: index === 3 ? 'unrelated' : 'Bindings ' + id,
    type: 'Issue',
    unread: true,
    url: inboxPR.url,
    version,
  }));
  const snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    items: [],
    notifications,
    settings: {
      ...inboxSnapshot.settings,
      notificationAccount: 'reader',
      notificationScope: 'all',
    },
    subscriptions: [],
  };
  const inbox = vi.fn(async (_request: InboxRequest) => snapshot);
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const toolbar = '.ib-search-row > .ib-notice-done:last-child';
  const check = (ids: Array<string>, action = 'done') => {
    expect(inbox).toHaveBeenCalledWith({
      account: 'reader',
      action,
      items: ids.map((id) => ({ id, version })),
      sync: false,
      verb: 'notification-action',
    });
    expect(inbox).not.toHaveBeenCalledWith(
      expect.objectContaining({ verb: 'notification-thread' }),
    );
    inbox.mockClear();
  };
  await waitFor(() => expect(query(toolbar)).toBeTruthy());
  expect(
    app.container.querySelectorAll('.ib-folder-heading > .ib-folder-toggle:first-child'),
  ).toHaveLength(2);
  await click('.ib-entry .ib-notice-done');
  check(['first']);
  await click('.ib-change-banner button.nkzw-notification-action');
  check(['first'], 'undo-done');
  await click('.ib-section-header .ib-notice-done');
  check(['first', 'second']);
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'Bindings',
  );
  await click(toolbar);
  check(['first', 'second', 'third']);
  await click('.ib-section-header .ib-heading');
  await click(toolbar);
  check(['third']);
  await setInputValue(
    app.container.querySelector<HTMLInputElement>('.ib-search-row input[role="combobox"]')!,
    'unrelated',
  );
  expect(query('.ib-section-header .ib-notice-done')).toBeNull();
  await click(toolbar);
  check(['fourth']);
  await addInboxFilter(app.container, 'team mention', 'GitHub reason is team mention');
  await click(toolbar);
  check(['fourth']);
});

test('Review requests show the PR assessment and the email filter is a local preview', async () => {
  const snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    items: [{ ...inboxPR, agentSummary: 'The parser drops empty filenames.' }],
    jobs: [
      {
        error: 'Offline',
        id: 'notifications',
        label: 'Sync notifications',
        status: 'error',
        updatedAt: 123,
      },
    ],
    notifications: [
      {
        author: 'sam',
        explanation: 'Your review was requested.',
        id: '22',
        kind: 'Review requests',
        number: inboxPR.number,
        pr: true,
        reason: 'review_requested',
        repo: inboxPR.repo,
        state: 'inbox',
        summary: '',
        title: inboxPR.title,
        type: 'PullRequest',
        unread: false,
        url: inboxPR.url,
        version: '2026-01-01T12:34:56Z',
      },
    ],
    settings: {
      ...inboxSnapshot.settings,
      notificationAccount: 'reader',
      notificationScope: 'all',
    },
  };
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'notification-thread' ? [] : snapshot,
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-nav .ib-n-Review-requests')).toBeTruthy());
  expect(query('[aria-label="Notification sync failed"]')).toBeTruthy();
  await act(async () => query('.ib-nav .ib-n-Review-requests').closest('button')!.click());
  await click('.ib-entry .ib-item');
  expect(query('.ib-notice-timeline .ib-triage-card').textContent).toContain(
    'The parser drops empty filenames.',
  );
  await click('.ib-notice-timeline .ib-triage-card button');
  await waitFor(() => expect(query('.ib-workspace .ib-entry')).toBeTruthy());
  await click('.ib-workspace [aria-label="Settings"]');
  const tab = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-settings nav button'),
  ].find((b) => b.textContent === 'Notifications')!;
  await act(async () => tab.click());
  inbox.mockClear();
  await click('.ib-email-filters summary');
  expect(query('.ib-email-filters code').textContent).toBe(
    'from:notifications@github.com list:project.owner.github.com cc:review_requested@noreply.github.com',
  );
  const select = app.container.querySelector<HTMLElement & { value: string }>(
    '[aria-label="Email filter type"]',
  )!;
  await act(async () => {
    select.value = 'repo';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(query('.ib-email-filters code').textContent).toContain(
    '-cc:security_alert@noreply.github.com',
  );
  expect(inbox).not.toHaveBeenCalled();
});

function notificationFixture() {
  const notification = {
    author: 'sam',
    excerpt: 'Still **crashing** :+1:',
    explanation: 'New concern',
    id: '22',
    kind: 'Replies',
    number: inboxPR.number,
    pr: true,
    reason: 'comment',
    repo: inboxPR.repo,
    state: 'inbox',
    summary: 'A crash is still reproducible',
    title: inboxPR.title,
    type: 'PullRequest',
    unread: false,
    url: inboxPR.url,
    version: '2026-01-01T12:34:56Z',
  } as const;
  const snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    items: [],
    notifications: [notification],
    settings: {
      ...inboxSnapshot.settings,
      notificationAccount: 'reader',
      notificationScope: 'all',
    },
    subscriptions: [],
  };
  return { notification, snapshot };
}

test('Notifications format the excerpt before GitHub responds and share the hover read with clicks', async () => {
  const { notification, snapshot } = notificationFixture();
  const read = Promise.withResolvers<unknown>();
  const thread = vi.fn(() => read.promise);
  const inbox = async (request: InboxRequest) =>
    request.verb === 'notification-thread' ? thread() : snapshot;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-entry .ib-item')).toBeTruthy());
  await act(async () => {
    query('.ib-entry').dispatchEvent(
      new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }),
    );
  });
  await waitFor(() => expect(thread).toHaveBeenCalledTimes(1));
  await click('.ib-entry .ib-item');
  const content = '.ib-notice-comment .codiff-markdown-content';
  await waitFor(() => expect(query(content + ' strong')?.textContent).toBe('crashing'));
  expect(query(content).textContent).toBe('Still crashing 👍');
  expect(query('.ib-notice-comment .ProseMirror')).toBeNull();
  expect(thread).toHaveBeenCalledTimes(1);
  const reply = {
    author: 'sam',
    body: 'Full **conversation**',
    bot: false,
    id: '1',
    time: notification.version,
  };
  await act(async () =>
    read.resolve([
      reply,
      { ...reply, author: 'checks', body: 'Bot **details**', bot: true, id: '2' },
    ]),
  );
  expect(query(content + ' strong').textContent).toBe('conversation');
  expect(query('details' + content)).toBeNull();
  await click('details.ib-notice-comment summary');
  await waitFor(() => expect(query('details' + content + ' strong')?.textContent).toBe('details'));
  await click('[aria-label="Close conversation"]');
  await click('.ib-entry .ib-item');
  expect(query(content + ' strong').textContent).toBe('conversation');
  expect(thread).toHaveBeenCalledTimes(1);
});

test('Unsubscribe acts immediately and restores the GitHub conversation on failure', async () => {
  const { notification, snapshot } = notificationFixture();
  const pending = Promise.withResolvers<InboxSnapshot>();
  const unsubscribe = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({
      ...snapshot,
      notifications: [{ ...notification, category: 'Manually ignored', state: 'ignored' }],
    });
  const inbox = async (request: InboxRequest) =>
    request.verb === 'notification-action' ? unsubscribe(request) : snapshot;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const unsubscribeFromMenu = async () => {
    await click('.ib-entry .ib-notice-more');
    const item = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-menu button')].find(
      (button) => button.textContent === 'Unsubscribe on GitHub',
    )!;
    await act(async () => item.click());
  };
  await waitFor(() => expect(query('.ib-entry .ib-notice-more')).toBeTruthy());
  await unsubscribeFromMenu();
  expect(query('.ib-menu')).toBeNull();
  expect(query('[role="dialog"]')).toBeNull();
  expect(query('.ib-entry .ib-item')).toBeNull();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      action: 'unsubscribe',
      id: notification.id,
      version: notification.version,
    }),
  );
  await act(async () => pending.reject(new Error('GitHub is unavailable.')));
  await waitFor(() =>
    expect(query('.ib-entry .ib-item')?.textContent).toContain(notification.title),
  );
  expect(app.container.textContent).toContain('GitHub is unavailable.');
  await unsubscribeFromMenu();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(query('.ib-entry .ib-item')).toBeNull();
  expect(app.container.textContent).toContain('Unsubscribed on GitHub');
});

test('A notification decision opens the original conversation and leaves a single PR in the queue', async () => {
  const notification = {
    author: 'sam',
    canRelease: true,
    comment: true,
    excerpt: 'Still crashing.',
    explanation: 'New concern',
    id: '22',
    kind: 'Replies',
    number: inboxPR.number,
    pr: true,
    reason: 'comment',
    repo: inboxPR.repo,
    state: 'decision',
    summary: 'A crash is still reproducible',
    title: inboxPR.title,
    type: 'PullRequest',
    unread: true,
    url: inboxPR.url,
    version: '2026-01-01T12:34:56Z',
  } as const;
  const snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    items: [{ ...inboxPR, notificationId: notification.id, status: 'decision' }],
    notifications: [notification],
    settings: { ...inboxSnapshot.settings, hideCollapsedCounts: true, notificationScope: 'all' },
  };
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'notification-thread' ? [] : snapshot,
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-details')?.textContent).toContain('Keep ready'));
  expect(query('.ib-folder-heading:last-of-type .ib-nav').textContent).toBe('Notifications0');
  await click('[aria-label="Toggle notifications"]');
  expect(query('.ib-folder-heading:last-of-type .ib-nav').textContent).toBe('Notifications');
  await click('.ib-details footer button:last-child');
  await waitFor(() => expect(query('.ib-details')?.textContent).toContain('Conversation'));
  expect(inbox).toHaveBeenCalledWith({
    id: notification.id,
    verb: 'notification-thread',
    version: notification.version,
  });
  expect(query('.ib-details .ib-open-diff').textContent).toBe('Review');
  expect(query('.ib-details').textContent).not.toContain('Suggest reply');
  await click('.ib-details .ib-notice-more');
  expect(query('.ib-details').textContent).toContain('Why am I seeing this?');
  expect(query('.ib-menu').textContent).not.toContain('Why am I seeing this?');
  const unsubscribe = [...app.container.querySelectorAll('.ib-menu button')].find(
    (button) => button.textContent === 'Unsubscribe on GitHub',
  );
  expect(unsubscribe?.querySelector('svg')).toBeTruthy();
});

test('Automation applies its policy separately from pending subscriptions', async () => {
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'repositories' ? { repositories: [{ repo: inboxPR.repo }] } : inboxSnapshot,
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-sidebar .ib-nav.ib-sub')).toBeTruthy());
  await click('.ib-sidebar .ib-nav.ib-sub');
  const sections = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-settings nav button'),
  ];
  expect(sections.slice(-3).map((button) => button.textContent)).toEqual([
    'Inbox',
    'Notifications',
    'Automation',
  ]);
  expect(query('.ib-settings nav [aria-current="page"]').textContent).toBe('Inbox');
  expect(query('.ib-settings').textContent).not.toContain('Subscriptions');
  expect(query('.nkzw-settings > section').textContent).not.toContain('Automation');
  expect(query('.nkzw-settings > section [aria-haspopup="dialog"]').textContent).toContain(
    'GitHub webhooks',
  );
  expect(query('.nkzw-settings > section .ib-subscription').textContent).toContain(inboxPR.repo);
  await click('.nkzw-settings > section > .nkzw-row button');
  await click('.ib-settings input[type="checkbox"]');
  const apply = '.nkzw-settings > section > .nkzw-row button:not([data-variant="quiet"])';
  expect(query(apply).textContent).toBe('Apply');
  await click('.ib-settings nav button:last-child');
  expect(query(apply)).toBeNull();
  await click('input[name="automation"][value="once"]');
  await act(async () => {
    const delay = query('.ib-settings select:has(option[value="120"])');
    delay.value = '120';
    delay.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('input[name="automation"][value="monitor"]');
  expect(query('.nkzw-settings > section').textContent).toContain('No automatic reviews');
  expect(query('.nkzw-settings > section').textContent).toContain('Agent for manual reviews');
  expect(query('.nkzw-settings > section').textContent).not.toMatch(
    /Wait after last push|On first sync|Start an agent discussion|Review new revisions/,
  );
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'settings' }));
  await click(apply);
  expect(inbox).toHaveBeenCalledWith({
    automation: 'monitor',
    verb: 'settings',
  });
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'unsubscribe' }));
  expect(query(apply)).toBeNull();
  await click('.ib-settings nav button:nth-last-child(3)');
  await click(apply);
  expect(inbox).toHaveBeenCalledWith({ repo: inboxPR.repo, verb: 'unsubscribe' });
});

test('Review frequency and automatic discussions are independent when leaving Monitor', async () => {
  let snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    settings: { ...inboxSnapshot.settings, automation: 'monitor', reviewDelayMinutes: 120 },
  };
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'settings') {
      const { verb: _verb, ...patch } = request;
      snapshot = { ...snapshot, settings: { ...snapshot.settings, ...patch } };
    }
    return snapshot;
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const settings = '.ib-workspace [aria-label="Settings"]';
  const apply = '.nkzw-settings > section > .nkzw-row button';
  const mode = 'input[name="automation"]';
  await waitFor(() => expect(query(settings)).toBeTruthy());
  await click(settings);
  await click('.ib-settings nav button:last-child');
  expect(query(mode + '[value="monitor"]:checked')).toBeTruthy();
  await click(mode + '[value="once"]');
  expect(query('.nkzw-settings > section').textContent).toContain('updated while Monitor was on');
  expect(query('.ib-settings select:has(option[value="120"])').value).toBe('120');
  await click(apply);
  expect(inbox).toHaveBeenCalledWith({
    automation: 'review',
    reviewNewRevisions: false,
    verb: 'settings',
  });
  await waitFor(() => expect(query(apply)).toBeNull());
  expect(query(mode + '[value="once"]:checked')).toBeTruthy();
  await click('.ib-settings [role="switch"]');
  await click(apply);
  expect(inbox).toHaveBeenCalledWith({ automation: 'automate', verb: 'settings' });
  await waitFor(() => expect(query(apply)).toBeNull());
  await click(mode + '[value="updates"]');
  await click(apply);
  expect(inbox).toHaveBeenCalledWith({ reviewNewRevisions: true, verb: 'settings' });
  expect(query(mode + '[value="updates"]:checked')).toBeTruthy();
  expect(snapshot.settings.automation).toBe('automate');
  expect(snapshot.settings.reviewDelayMinutes).toBe(120);
});

test('Inbox describes the local Codex sandbox when automated reviews are enabled', async () => {
  const config = createDefaultConfig();
  config.settings.agentBackend = 'codex';
  window.codiff = createCodiffMock({
    getConfig: async () => config,
    getLaunchOptions: launchInbox,
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const settings = () =>
    app.container.querySelector<HTMLButtonElement>('.ib-workspace [aria-label="Settings"]');
  await waitFor(() => expect(settings()).toBeTruthy());
  await act(async () => settings()!.click());
  const automation = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-settings nav button'),
  ].find((b) => b.textContent === 'Automation');
  await act(async () => automation!.click());
  const note = 'temporary sandbox without network access';
  const panel = () => app.container.querySelector('.nkzw-settings > section')?.textContent;
  expect(panel()).toContain(note);
  await act(async () =>
    app.container
      .querySelector<HTMLInputElement>('input[name="automation"][value="monitor"]')!
      .click(),
  );
  expect(panel()).not.toContain(note);
});

test.each(['finding', 'decision'])(
  'clicking a %s opens its file and reuses the loaded review from Discuss',
  async (kind) => {
    const item: InboxSnapshot['items'][number] =
      kind === 'finding'
        ? inboxPR
        : {
            ...inboxPR,
            agentSummary: 'Reject blank names or skip them?',
            decisionLocation: { line: 1, path: 'src/app.ts' },
            findings: [],
            reviewExplanation:
              'Reject blank names so callers can correct invalid input. Check the parser entry point.',
            status: 'decision',
            verdict: 'decision',
          };
    const source = {
      headSha: inboxPR.headSha,
      provider: 'github',
      type: 'pull-request',
      url: inboxPR.url,
    } as const;
    const openFile = vi.fn(async () => {});
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'open'
        ? { number: 9, path: '/repo', url: inboxPR.url }
        : { ...inboxSnapshot, items: [item] },
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      getRepositoryState: async (request) => {
        if (request?.type !== 'pull-request') {
          throw new Error('No repository');
        }
        return {
          ...repositoryState,
          files: [createChangedFile('src/a.ts'), createChangedFile('src/app.ts')],
          source,
        };
      },
      inbox: inbox as Window['codiff']['inbox'],
      openFile,
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
    const click = async (selector: string) => act(async () => query(selector).click());
    await waitFor(() =>
      expect(query('.ib-details .ib-finding-link')?.textContent).toContain('src/app.ts:1'),
    );
    if (kind === 'decision') {
      expect(query('.ib-summary').textContent).toBe(item.agentSummary);
      expect(query('.ib-decision-guide .ib-explanation').textContent).toBe(item.reviewExplanation);
    }
    await click('.ib-details .ib-finding-link');
    await waitFor(() => expect(query('.ib-pr-head')).toBeTruthy());
    expect(query('.ib-workspace').hidden).toBe(true);
    expect(openFile).not.toHaveBeenCalled();
    await act(async () => {
      dispatchModifiedKey('O', true);
    });
    expect(openFile).toHaveBeenCalledWith('src/app.ts');
    await click('.app-shell:not(.ib-workspace) [role="tab"][aria-label="Inbox"]');
    await click('.ib-details footer button');
    await click('.ib-side .ib-finding-link');
    expect(query('.ib-workspace').hidden).toBe(true);
    expect(query('.ib-side')).toBeNull();
    expect(inbox.mock.calls.filter(([r]) => r.verb === 'open')).toHaveLength(1);
  },
);

test.each([true, false])(
  'the PR title appears once and the description collapses (files %s)',
  async (withFiles) => {
    const source = {
      baseRef: 'release',
      description: 'Handle spaces in paths.',
      headSha: inboxPR.headSha,
      provider: 'github',
      title: inboxPR.title,
      type: 'pull-request',
      url: inboxPR.url,
    } as const;
    window.codiff = createCodiffMock({
      getRepositoryState: async () => ({
        ...repositoryState,
        files: withFiles ? [createChangedFile('src/app.ts')] : [],
        source,
      }),
      inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
    await waitFor(() =>
      expect(query('.source-description-markdown')?.textContent).toContain(source.description),
    );
    expect(query('.review-source-title .ib-title').textContent).toBe(source.title);
    expect(query('.review-repository').textContent).toContain(source.baseRef);
    expect(query('.review').textContent).not.toContain(source.title);
    await act(async () => query('[aria-label="Collapse description"]').click());
    await waitFor(() =>
      expect(query('[aria-label="Expand description"]')?.textContent).toBe('Description'),
    );
    expect(query('.source-description-markdown')).toBeNull();
    await act(async () => query('[aria-label="Expand description"]').click());
    await waitFor(() =>
      expect(query('.source-description-markdown')?.textContent).toContain(source.description),
    );
  },
);

test('Inbox repository menus change the checkout without changing the filter or opening a PR', async () => {
  const repo = inboxPR.repo;
  const path = '/work/My Project';
  const next = '/work/second checkout';
  const selectRepositoryFolder = vi
    .fn<Window['codiff']['selectRepositoryFolder']>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce('/other')
    .mockResolvedValueOnce(next);
  let saved = path;
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'open') {
      return { number: inboxPR.number, path: saved, url: inboxPR.url };
    }
    if (request.verb === 'set-checkout') {
      if (request.path === '/other') {
        throw new Error('No matching remote');
      }
      saved = request.path;
    }
    return { ...inboxSnapshot, subscriptions: [{ path: saved, repo }, { repo: 'owner/empty' }] };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState: async () => ({
      ...repositoryState,
      launchPath: saved,
      root: saved,
      source: {
        headSha: inboxPR.headSha,
        provider: 'github',
        type: 'pull-request',
        url: inboxPR.url,
      },
    }),
    inbox: inbox as Window['codiff']['inbox'],
    selectRepositoryFolder,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const rightClick = (name: string) =>
    act(async () => {
      query(`.ib-sidebar [title="${name}"]`).dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, button: 2, cancelable: true }),
      );
    });
  const choose = () => act(async () => query('.ib-menu [role="menuitem"]').click());
  await waitFor(() => expect(query('.ib-entry-link')).toBeTruthy());
  await rightClick('owner/empty');
  expect(query('.ib-menu').textContent).toContain('No checkout selected');
  expect(query('.ib-menu button').textContent).toBe('Choose folder…');
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    );
  });
  expect(query('.ib-menu')).toBeNull();
  await rightClick(repo);
  expect(query('.ib-menu .nkzw-path').getAttribute('aria-label')).toBe(path);
  expect(query('.ib-menu button').textContent).toBe('Change folder…');
  await choose();
  expect(selectRepositoryFolder).toHaveBeenCalledWith(path);
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'set-checkout' }));
  await rightClick(repo);
  await choose();
  expect(query('.ib-menu [role="alert"]').textContent).toBe('No matching remote');
  expect(query('.ib-menu .nkzw-path').getAttribute('aria-label')).toBe(path);
  await choose();
  expect(inbox).toHaveBeenCalledWith({ path: next, repo, verb: 'set-checkout' });
  expect(query('.ib-menu')).toBeNull();
  expect(query('.ib-sidebar [aria-current="true"] [title="owner/project"]')).toBeNull();
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'open' }));
  await rightClick(repo);
  expect(query('.ib-menu .nkzw-path').getAttribute('aria-label')).toBe(next);
  await act(async () => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
  expect(query('.ib-menu')).toBeNull();
  // Reopening the same revision must use the new checkout instead of the mounted Review.
  await act(async () => query('.ib-entry-link').click());
  expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ id: inboxPR.id, verb: 'open' }));
  expect(query('.ib-workspace').hidden).toBe(true);
});

test('a PR link opens Review from Inbox without requiring a subscription', async () => {
  const url = 'https://github.com/another/project/pull/42';
  let click: Parameters<NonNullable<Window['codiff']['onReviewLink']>>[0] | undefined;
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb !== 'open') {
      return inboxSnapshot;
    }
    if (request.id === 'missing/repo#12') {
      throw new Error('Locate or clone missing/repo');
    }
    return { number: 42, path: '/local/project', url };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
    onReviewLink: (callback) => {
      click = callback;
      return () => {
        click = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.ib-entry')).toBeTruthy());
  await act(async () => click!({ number: 42, repo: 'another/project' }));
  expect(inbox).toHaveBeenCalledWith({
    clone: false,
    id: 'another/project#42',
    path: undefined,
    verb: 'open',
  });
  expect(window.codiff.getRepositoryState).toHaveBeenCalledWith({ type: 'pull-request', url });
  expect(app.container.querySelector<HTMLElement>('.ib-workspace')?.hidden).toBe(true);
  await act(async () => click!({ number: 12, repo: 'missing/repo' }));
  expect(app.container.querySelector('[role="dialog"] p')?.textContent).toBe(
    'Locate or clone missing/repo',
  );
  expect(
    app.container.querySelector('[role="dialog"] .nkzw-dialog-footer button:last-child')
      ?.textContent,
  ).toBe('Clone repository');
  expect(
    inbox.mock.calls.some(([r]) => r.verb === 'subscribe' || (r.verb === 'open' && r.clone)),
  ).toBe(false);
});

test('Inbox lets you choose a checkout folder before opening the PR', async () => {
  const path = '/local/My Projects/project';
  const selectRepositoryFolder = vi
    .fn<Window['codiff']['selectRepositoryFolder']>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(path);
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb !== 'open') {
      return inboxSnapshot;
    }
    if (!request.path) {
      throw new Error('codiff: Locate or clone ' + inboxPR.repo);
    }
    if (request.path !== path) {
      throw new Error('codiff: Git could not read this folder as a repository.');
    }
    return { number: inboxPR.number, path, url: inboxPR.url };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
    selectRepositoryFolder,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  await waitFor(() => expect(query('.ib-entry-link')).toBeTruthy());
  await act(async () => query('.ib-entry-link').click());
  const input = app.container.querySelector<HTMLInputElement>('[aria-label="Local checkout"]')!;
  const choose = () => act(async () => query('[role="dialog"] .ib-pad button').click());
  const submit = query('[role="dialog"] .nkzw-dialog-footer button:last-child');
  expect(query('[role="dialog"] p').textContent).toBe('Locate or clone ' + inboxPR.repo);
  expect(submit.textContent).toBe('Clone repository');
  await setInputValue(input, '/local');
  await choose();
  expect(input.value).toBe('/local');
  await act(async () => submit.click());
  expect(query('[role="dialog"] [role="alert"]').textContent).toBe(
    'Git could not read this folder as a repository.',
  );
  expect(input.value).toBe('/local');
  await choose();
  expect(query('[role="dialog"] [role="alert"]')).toBeNull();
  expect(input.value).toBe(path);
  expect(submit.textContent).toBe('Open');
  expect(window.codiff.openRepositoryFolder).not.toHaveBeenCalled();
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'open')).toHaveLength(2);
  await act(async () => submit.click());
  expect(inbox).toHaveBeenCalledWith({ clone: false, id: inboxPR.id, path, verb: 'open' });
});

test('Inbox opens a PR outside a checkout and keeps the review and findings on mode changes', async () => {
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  const submit = vi.fn(async () => {});
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'open'
      ? { number: 9, path: '/repo', url: inboxPR.url }
      : request.verb === 'checks'
        ? inboxPR
        : inboxSnapshot,
  );
  let reopen: ((id?: string) => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState: async (request) => {
      if (request?.type !== 'pull-request') {
        throw new Error('No repository');
      }
      return { ...repositoryState, files: [createChangedFile('src/app.ts')], source };
    },
    inbox: inbox as Window['codiff']['inbox'],
    onInboxOpen: (callback) => {
      reopen = callback;
      return () => {
        reopen = undefined;
      };
    },
    submitPullRequestReview: submit,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  await waitFor(() => expect(query('.ib-entry-link .ib-title')).toBeTruthy());
  const title = `#9: ${inboxPR.title}`;
  expect(query('.ib-entry-link .ib-title').textContent).toBe(title);
  expect(
    query('.ib-workspace .sidebar-toggle-button + .review-mode-control [aria-label="Inbox"]'),
  ).toBeTruthy();
  expect(inbox).toHaveBeenCalledWith({ all: true, verb: 'list' });
  const checkGitHubAction = async (selector: string) => {
    await act(async () => query(selector).click());
    const link = app.container.querySelector<HTMLAnchorElement>('.ib-menu a.ib-nav')!;
    expect(link.textContent).toBe('Open on GitHub');
    expect(link.href).toBe(inboxPR.url);
    expect(link.target).toBe('_blank');
    link.addEventListener('click', (event) => event.preventDefault(), { once: true });
    await act(async () => link.click());
    expect(query('.ib-menu')).toBeNull();
  };
  await checkGitHubAction('[aria-label="More actions for #9"]');
  const list = query('.ib-scroller');
  list.scrollTop = 120;
  await act(async () => query('.ib-details .ib-open-diff').click());
  await waitFor(() => expect(query('.ib-pr-head')).toBeTruthy());
  const github = app.container.querySelector<HTMLAnchorElement>(
    '.review-source-title a.review-top-bar-source',
  )!;
  expect(github.textContent).toBe('#9');
  expect(github.classList.contains('nkzw-button')).toBe(false);
  expect(github.querySelector('svg')).toBeTruthy();
  expect(github.href).toBe(inboxPR.url);
  expect(github.target).toBe('_blank');
  expect(github.nextElementSibling?.textContent).toBe(inboxPR.title);
  await checkGitHubAction('.review-source-title [title="More actions"]');
  expect(query('.review-top-bar .review-top-bar-source')).toBe(github);
  expect(query('.review-top-bar .ib-pr-head')).toBeTruthy();
  expect(query('.review .ib-pr-head')).toBeNull();
  expect(query('.review .codiff-source-description-panel')).toBeNull();
  expect(query('.sidebar .review-repository').textContent).toBe(inboxPR.repo);
  const toggle = query('.app-shell:not(.ib-workspace) .sidebar-toggle-button');
  const modes = '.review-mode-control:has([aria-label="Review mode"])';
  expect(query('.sidebar ' + modes)).toBeTruthy();
  await act(async () => toggle.click());
  expect(query('.sidebar ' + modes)).toBeNull();
  expect(query('.review-top-bar > ' + modes)).toBeTruthy();
  await act(async () => query('.review-top-bar > ' + modes + ' [aria-label="Tree"]').click());
  expect(query('.sidebar ' + modes)).toBeTruthy();
  expect(query('.review-top-bar > ' + modes)).toBeNull();
  expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ id: inboxPR.id, verb: 'open' }));
  expect(query('.ib-workspace').hidden).toBe(true);
  expect(query('.ib-findings').textContent).toContain('Empty filename');
  expect(
    query(
      '.app-shell:not(.ib-workspace) .sidebar-toggle-button + .review-mode-control [aria-label="Review"]',
    ),
  ).toBeTruthy();
  const tabs = () => [
    ...app.container.querySelectorAll<HTMLButtonElement>(
      '.app-shell:not(.ib-workspace) [role="tab"]',
    ),
  ];
  expect(tabs().map((tab) => tab.textContent)).toEqual(
    expect.arrayContaining(['Walkthrough', 'Tree', 'History', 'Review']),
  );
  await act(async () => query('.ib-pr-head [aria-label="Review & discuss"]').click());
  expect(query('[role="dialog"].ib-review')).toBeNull();
  expect(query('aside.ib-review header strong').textContent).toBe('Review & discuss');
  expect(query('aside.ib-side.ib-review .ib-pad strong').textContent).toBe(title);
  expect(query('.ib-side.ib-review footer .ib-review-action').dataset.action).toBe(
    'REQUEST_CHANGES',
  );
  expect(query('.ib-side.ib-review footer .ib-approve')).toBeNull();
  await waitFor(() => expect(inboxEditor(app.container)?.textContent).toBe(inboxPR.feedback));
  await editMarkdown(inboxEditor(app.container), 'Reviewed');
  await submitEditor(inboxEditor(app.container), true);
  expect(submit).not.toHaveBeenCalled();
  await submitEditor(inboxEditor(app.container));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({ body: 'Reviewed', event: 'REQUEST_CHANGES', source }),
  );
  const approval = query('.ib-change-banner[data-tone="neutral"]');
  expect(approval.textContent).toBe('Changes requested · #9');
  await act(async () => query('.ib-change-banner .nkzw-notification-dismiss').click());
  expect(query('.ib-change-banner')).toBeNull();
  await act(async () => reopen?.());
  expect(query('.ib-scroller')).toBe(list);
  expect(list.scrollTop).toBe(120);
  expect(query('.ib-workspace').hidden).toBe(false);
  expect(query('.ib-details').textContent).toContain('Empty filename');
  await act(async () => query('.ib-workspace [role="tab"]:last-child').click());
  expect(query('.ib-workspace').hidden).toBe(true);
  expect(query('.review-source-title .ib-title').textContent).toBe(inboxPR.title);
});

const switchPane = async (key: string) =>
  act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'Digit' + key,
        key,
        metaKey: true,
      }),
    );
  });

test.each([false, true])(
  'Workspace stays interactive while a PR is loading (Inbox launch %s)',
  async (inbox) => {
    using platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const pending = Promise.withResolvers<RepositoryState>();
    const source = {
      headSha: inboxPR.headSha,
      provider: 'github',
      title: inboxPR.title,
      type: 'pull-request',
      url: inboxPR.url,
    } as const;
    window.codiff = createCodiffMock({
      getLaunchOptions: async () => ({ ...(await launchInbox()), inbox, source }),
      getRepositoryState: () => pending.promise,
      inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
    await waitFor(() => expect(window.codiff.markWindowReady).toHaveBeenCalledOnce());
    if (inbox) {
      await switchPane('2');
    }
    expect(query('.startup-loading-message').textContent).toBe('Thinking…');
    expect(query('.ib-fallback').hasAttribute('inert')).toBe(false);
    await act(async () => query('.ib-fallback [aria-label="Inbox"]').click());
    await waitFor(() => expect(query('.ib-item')).toBeTruthy());
    await switchPane('2');
    expect(query('.ib-workspace').hidden).toBe(true);
    await switchPane('1');
    expect(query('.ib-workspace').hidden).toBe(false);
    await act(async () => pending.resolve({ ...repositoryState, source }));
    await waitFor(() => expect(query('.ib-pr-head')).toBeTruthy());
    expect(query('.ib-workspace').hidden).toBe(false);
    expect(query('.ib-fallback')).toBeNull();
    expect(platform).toHaveBeenCalled();
  },
);

test('Workspace shortcuts switch panes and leave an open review dialog alone', async () => {
  using platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const setInboxVisible = vi.fn();
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
    setInboxVisible,
  });
  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.ib-item')).toBeTruthy());
  const pane = app.container.querySelector<HTMLElement>('.ib-workspace')!;
  expect(pane.querySelector('.review-top-bar-repository-slot')).toBeNull();
  expect(pane.querySelector('[aria-label="Inbox"]')?.getAttribute('title')).toContain('⌘+1');
  await switchPane('2');
  expect(pane.hidden).toBe(true);
  expect(setInboxVisible).toHaveBeenLastCalledWith(false);
  await switchPane('1');
  expect(pane.hidden).toBe(false);
  expect(setInboxVisible).toHaveBeenLastCalledWith(true);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
  await switchPane('2');
  expect(pane.hidden).toBe(false);
  expect(inboxEditor(app.container)).toBeTruthy();
  expect(platform).toHaveBeenCalled();
});

test.each([
  ['Comment', 'comment'],
  ['Approve', 'approve'],
])(
  'Selecting %s changes the prefilled review shortcut without submitting',
  async (label, action) => {
    const inbox = vi.fn(async (_request: InboxRequest) => inboxSnapshot);
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    await clickDetailAction(app.container, 'Write review');
    await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
    const editor = inboxEditor(app.container);
    const primary = () =>
      app.container.querySelector<HTMLButtonElement>('.ib-review-action > button')!;
    const menu = app.container.querySelector<HTMLButtonElement>(
      '[aria-label="Choose review action"]',
    )!;
    await editMarkdown(editor, '');
    expect(primary().disabled).toBe(true);
    await submitEditor(editor);
    await editMarkdown(editor, 'Ready for review');
    expect(primary().textContent).toContain('Request changes');
    await act(async () => menu.click());
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Request changes'));
    await act(async () =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
      ),
    );
    expect(document.activeElement).toBe(menu);
    await act(async () => menu.click());
    const option = [
      ...app.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ].find((b) => b.textContent === label)!;
    await act(async () => option.click());
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    expect(primary().textContent).toContain(label);
    expect(inbox.mock.calls.every(([req]) => req.verb !== 'review')).toBe(true);
    await submitEditor(editor);
    expect(inbox).toHaveBeenCalledWith(
      expect.objectContaining({ action, body: 'Ready for review', verb: 'review' }),
    );
  },
);

test.each(['approve', 'request_changes'])(
  'Inbox projects %s immediately and restores a rejected draft',
  async (action) => {
    const approval = action === 'approve';
    const item = {
      ...inboxPR,
      feedback: approval ? undefined : inboxPR.feedback,
      mergeState: 'CLEAN',
    };
    const result = Promise.withResolvers<InboxSnapshot>();
    let changed: (() => void) | undefined;
    let snapshot: InboxSnapshot = { ...inboxSnapshot, items: [item] };
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'review' ? result.promise : snapshot,
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
      onInboxChanged: (callback) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
    await clickDetailAction(app.container, 'Write review');
    await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
    await editMarkdown(inboxEditor(app.container), 'Keep this draft');
    const submit = query(approval ? '.ib-review .ib-approve' : '.ib-review-action > button');
    await act(async () => {
      submit.click();
      submit.click();
    });
    expect(query('.ib-review')).toBeNull();
    expect(inbox.mock.calls.filter(([r]) => r.verb === 'review')).toHaveLength(1);
    expect(query('.ib-details').textContent).toContain(approval ? 'Ready to merge' : 'Waiting');
    expect(query('.ib-details footer [aria-busy="true"]').disabled).toBe(true);
    expect(query('.ib-change-banner')).toBeNull();
    snapshot = { ...snapshot, items: [{ ...item, title: 'Updated while submitting' }] };
    await act(async () => changed?.());
    expect(query('.ib-details').textContent).toContain(approval ? 'Ready to merge' : 'Waiting');
    await act(async () => result.reject(new Error('GitHub refused the review')));
    expect(query('.ib-details').textContent).toContain('Needs feedback');
    expect(query('.ib-entry-link .ib-title').textContent).toContain('Updated while submitting');
    expect(query('.ib-change-banner').textContent).toContain('GitHub refused the review');
    await act(async () => query('.ib-change-banner .nkzw-notification-action').click());
    await waitFor(() => expect(inboxEditor(app.container)?.textContent).toBe('Keep this draft'));
    expect(inbox.mock.calls.filter(([r]) => r.verb === 'review')).toHaveLength(1);
  },
);

test('Independent reviews respect a new head and keep earlier failures visible', async () => {
  const first = Promise.withResolvers<InboxSnapshot>();
  const second = Promise.withResolvers<InboxSnapshot>();
  const another = {
    ...inboxPR,
    id: 'owner/project#10',
    number: 10,
    url: inboxPR.url.replace('/9', '/10'),
  };
  const updated = { ...inboxPR, headSha: 'new-head' };
  let snapshot: InboxSnapshot = { ...inboxSnapshot, items: [inboxPR, another] };
  let changed: (() => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async (request: InboxRequest) =>
      request.verb === 'review'
        ? request.id === inboxPR.id
          ? first.promise
          : second.promise
        : snapshot) as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const row = (number: number) => query('[aria-label="Show details for #' + number + '"]');
  await waitFor(() => expect(row(9)).toBeTruthy());
  await act(async () => row(9).click());
  for (const number of [9, 10]) {
    expect(row(number).getAttribute('aria-current')).toBe('true');
    await clickDetailAction(app.container, 'Write review');
    await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
    await submitEditor(inboxEditor(app.container));
  }
  snapshot = { ...snapshot, items: [updated, another] };
  await act(async () => changed?.());
  expect(row(9)).toBeTruthy();
  expect(row(10)).toBeNull();
  await act(async () => first.reject(new Error('Revision changed')));
  await act(async () =>
    second.resolve({ ...snapshot, items: [updated, { ...another, status: 'waiting' }] }),
  );
  expect(query('.ib-change-banner').textContent).toContain('Revision changed');
  await act(async () => query('.ib-change-banner .nkzw-notification-dismiss').click());
  expect(query('.ib-change-banner').textContent).toContain('Changes requested · #10');
});

test('Review closes while submitting and protects the next panel when GitHub replies', async () => {
  const result = Promise.withResolvers<void>();
  const checks = Promise.withResolvers<InboxSnapshot['items'][number]>();
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({ ...repositoryState, source }),
    inbox: (async (request: InboxRequest) =>
      request.verb === 'checks' ? checks.promise : inboxSnapshot) as Window['codiff']['inbox'],
    submitPullRequestReview: () => result.promise,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const review = () => query('.ib-pr-head [aria-label="Review & discuss"]');
  await waitFor(() => expect(review()).toBeTruthy());
  await act(async () => review().click());
  await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
  await submitEditor(inboxEditor(app.container));
  expect(query('.ib-review')).toBeNull();
  expect(review().getAttribute('aria-busy')).toBe('true');
  expect(query('.ib-pr-head [aria-label="Merge"]').disabled).toBe(true);
  await act(async () => query('.review-top-bar [aria-label="Settings"]').click());
  const settings = query('[role="dialog"]');
  expect(settings).toBeTruthy();
  await act(async () => result.resolve());
  expect(query('[role="dialog"]')).toBe(settings);
  expect(review().disabled).toBe(false);
  expect(query('.ib-pr-head [aria-label="Merge"]').disabled).toBe(false);
  await act(async () => checks.resolve({ ...inboxPR, status: 'waiting' }));
  expect(query('.ib-change-banner').textContent).toContain('Changes requested');
});

test('Inbox displays and submits AI findings in a GitHub blockquote', async () => {
  const feedback =
    'Here is some feedback from AI review:\n\n> **[P2] Empty filename**\n>\n> Check the `parser` before writing.\n>\n> `src/app.ts:1`';
  const item = {
    ...inboxPR,
    feedback,
    findings: [
      {
        body: 'Check the `parser` before writing.',
        line: 1,
        path: 'src/app.ts',
        title: '[P2] Empty filename',
      },
    ],
  };
  const inbox = vi.fn(async () => ({ ...inboxSnapshot, items: [item] }));
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() =>
    expect(inboxEditor(app.container)?.querySelector('strong')?.textContent).toBe(
      '[P2] Empty filename',
    ),
  );
  const editor = inboxEditor(app.container);
  expect(editor.firstElementChild?.textContent).toBe('Here is some feedback from AI review:');
  expect(editor.querySelectorAll('blockquote')).toHaveLength(1);
  const quote = editor.querySelector('blockquote')!;
  expect(quote.querySelector('strong')?.textContent).toBe('[P2] Empty filename');
  expect(quote.textContent).toContain('Check the parser before writing.');
  expect([...quote.querySelectorAll('code')].map((node) => node.textContent)).toEqual([
    'parser',
    'src/app.ts:1',
  ]);
  const requestChanges = app.container.querySelector<HTMLButtonElement>(
    '[role="dialog"] .nkzw-dialog-footer .ib-review-action > button',
  )!;
  expect(requestChanges.textContent).toContain('Request changes');
  await act(async () => requestChanges.click());
  expect(inbox).toHaveBeenCalledWith({
    action: 'request_changes',
    body: feedback,
    headSha: item.headSha,
    id: item.id,
    verb: 'review',
  });
});

test('Reopening an edited review preserves personal notes outside the AI quote', async () => {
  const item = {
    ...inboxPR,
    feedback: 'Here is some feedback from AI review:\n\n> Check the parser.',
  };
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items: [item] })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() => expect(inboxEditor(app.container)?.querySelector('blockquote')).toBeTruthy());
  await act(async () => {
    inboxEditor(app.container).editor.commands.insertContentAt(0, '<p>I reproduced this.</p>');
  });
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!.click(),
  );
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() =>
    expect(inboxEditor(app.container)?.firstElementChild?.textContent).toBe('I reproduced this.'),
  );
  const editor = inboxEditor(app.container);
  expect(editor.textContent?.match(/Here is some feedback from AI review:/g)).toHaveLength(1);
  expect(editor.querySelector('blockquote')?.textContent).toBe('Check the parser.');
});

test.each(['failure', 'success'])(
  'Inbox pins edited feedback and overrides directly from the merge panel with CI %s',
  async (ci) => {
    const item = {
      ...inboxPR,
      canOverride: true,
      checks: [{ name: 'CI', status: ci }],
      mergeState: 'BLOCKED',
      reviewDecision: ci === 'success' ? 'REVIEW_REQUIRED' : null,
      status: 'ready',
    };
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'checks' ? item : { ...inboxSnapshot, items: [item] },
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    const click = async (selector: string, label?: string) => {
      const button = [...app.container.querySelectorAll<HTMLButtonElement>(selector)].find(
        (button) => !label || button.textContent === label,
      )!;
      await act(async () => button.click());
    };
    await waitFor(() => expect(app.container.querySelector('.ib-item')).toBeTruthy());
    await click('[aria-label="More actions for #9"]');
    await click('.ib-menu button', 'Write review');
    await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
    const dialog = app.container.querySelector('[role="dialog"].ib-review')!;
    expect(dialog.querySelector('.ib-title')?.textContent).toContain(item.title);
    expect(dialog.querySelector('.ib-open-diff')).toBeNull();
    await editMarkdown(
      inboxEditor(app.container),
      '<p>Please <strong>validate</strong> the filename.</p>',
    );
    await click('[role="dialog"] .ib-review-action > button');
    expect(inbox).toHaveBeenCalledWith({
      action: 'request_changes',
      body: 'Please **validate** the filename.',
      headSha: item.headSha,
      id: item.id,
      verb: 'review',
    });
    await click('.ib-details footer button', 'Merge');
    expect(app.container.querySelector('.ib-side .ib-checks')?.textContent).toContain('CI');
    if (ci === 'success') {
      expect(app.container.querySelector('.ib-side')?.textContent).toContain('Approval required');
    }
    expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'merge' }));
    await click('.ib-side button', 'Override and merge');
    expect(app.container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    expect(inbox.mock.calls.filter(([request]) => request.verb === 'merge')).toHaveLength(1);
    expect(inbox).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'override',
        headSha: item.headSha,
        id: item.id,
        verb: 'merge',
      }),
    );
  },
);

test('Inbox appends newly discovered owners and repositories without moving existing rows', async () => {
  const pending = Promise.withResolvers<{ repositories: Array<{ repo: string }> }>();
  const snapshot = {
    items: [],
    jobs: [],
    settings: { enabled: false, paused: false },
    subscriptions: [{ repo: 'beta/two' }, { repo: 'zeta/last' }],
  };
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'repositories' ? pending.promise : snapshot,
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const owners = () => [...app.container.querySelectorAll<HTMLButtonElement>('.ib-picker .ib-nav')];
  const rows = () =>
    [...app.container.querySelectorAll('.ib-choice')].map((row) => row.textContent);
  await waitFor(() => expect(owners()).toHaveLength(3));
  await act(async () => owners()[2].click());
  expect(rows()).toEqual(['last']);
  const active = owners()[2];
  await act(async () => {
    pending.resolve({
      repositories: ['alpha/new', 'zeta/recent', 'beta/two', 'zeta/last', 'another/one'].map(
        (repo) => ({ repo }),
      ),
    });
  });
  await waitFor(() => expect(owners()).toHaveLength(5));
  expect(owners().map((button) => button.textContent)).toEqual([
    'All owners5',
    'beta1',
    'zeta2',
    'alpha1',
    'another1',
  ]);
  expect(owners()[2]).toBe(active);
  expect(active.getAttribute('aria-current')).toBe('true');
  expect(rows()).toEqual(['last', 'recent']);
  await act(async () => owners()[0].click());
  expect(rows()).toEqual(['beta/two', 'zeta/last', 'zeta/recent', 'alpha/new', 'another/one']);
  await act(async () =>
    app.container
      .querySelector<HTMLButtonElement>('.ib-picker [aria-label="Subscription"]')!
      .click(),
  );
  const available = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('.nkzw-filter-menu button')].find(
      (b) => b.textContent === 'Available',
    );
  await waitFor(() => expect(available()).toBeTruthy());
  await act(async () => available()!.click());
  expect(rows()).toEqual(['zeta/recent', 'alpha/new', 'another/one']);
});

test('Inbox setup subscribes only checked repositories, starts the daemon and filters locally', async () => {
  using platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const repositories = [{ repo: 'team/one' }, { repo: 'team/two' }, { repo: 'other/one' }];
  let active = false;
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'repositories') {
      return { repositories };
    }
    if (request.verb === 'start') {
      active = true;
    }
    return {
      items: [],
      jobs: [],
      settings: { enabled: active, paused: false },
      subscriptions: active ? [repositories[1]] : [],
    };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const input = (label: string) =>
    app.container.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!;
  const enable = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('.ib-setup button')].find(
      (button) => button.textContent === 'Enable Inbox',
    )!;
  await waitFor(() => expect(input('team/two')).toBeTruthy());
  const setup = app.container.querySelector('.ib-setup')!;
  expect(setup.querySelector('h2')?.textContent).toBe('Choose repositories');
  expect(setup.querySelector('details')).toBeNull();
  expect(app.container.querySelector('.ib-workspace .sidebar-toggle-button')).toBeNull();
  expect(app.container.querySelector('.ib-workspace .review-mode-count')).toBeNull();
  expect(
    app.container.querySelector('.ib-workspace > .review-top-bar .review-mode-control'),
  ).toBeTruthy();
  expect(setup.querySelector('[aria-live="polite"]')?.textContent).toBe('0 selected');
  const mode = [...setup.querySelectorAll('select')].find((select) =>
    select.querySelector('option[value="monitor"]'),
  )!;
  const changeMode = (value: string) =>
    act(async () => {
      mode.value = value;
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
  expect(mode.value).toBe('updates');
  await changeMode('monitor');
  expect(setup.textContent).toContain('Agent for manual reviews');
  expect(setup.textContent).not.toContain('Wait after last push');
  await changeMode('updates');
  const initialLabel = [...setup.querySelectorAll('label')].find(
    (label) => label.textContent === 'On first sync',
  )!;
  const initial = [...setup.querySelectorAll('select')].find(
    (select) => select.id === initialLabel.htmlFor,
  )!;
  expect(initial.value).toBe('new');
  const delayLabel = [...setup.querySelectorAll('label')].find(
    (label) => label.textContent === 'Wait after last push',
  )!;
  const delay = [...setup.querySelectorAll('select')].find(
    (select) => select.id === delayLabel.htmlFor,
  )!;
  expect(delay.value).toBe('240');
  await act(async () => {
    delay.value = '120';
    delay.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect([...initial.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    'New activity only',
    'Last 24 hours',
    'All open PRs',
  ]);
  await act(async () => {
    initial.value = '24h';
    initial.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(enable().disabled).toBe(true);
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'start' }));
  await setInputValue(input('Search repositories'), 'team/two');
  expect(input('team/one')).toBeNull();
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'repositories')).toHaveLength(1);
  await act(async () => input('team/two').click());
  expect(setup.querySelector('[aria-live="polite"]')?.textContent).toBe('1 selected');
  expect(enable().disabled).toBe(false);
  const webhooks = [
    ...setup.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]'),
  ].find((button) => button.textContent === 'GitHub webhooks')!;
  expect(webhooks.textContent).toBe('GitHub webhooks');
  await act(async () => webhooks.click());
  const dialog = app.container.querySelector('[role="dialog"][aria-modal="true"]')!;
  expect(dialog.querySelector('h2')?.textContent).toBe('GitHub webhooks');
  expect(dialog.textContent).toContain('Install GitHub App');
  expect(dialog.textContent).toContain('Connect GitHub');
  expect(dialog.querySelector('details')).toBeNull();
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(input('Search repositories').value).toBe('team/two');
  expect(input('team/two').checked).toBe(true);
  expect(initial.value).toBe('24h');
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'connect' }));
  await act(async () => enable().click());
  await waitFor(() => expect(app.container.querySelector('.ib-setup')).toBeNull());
  expect(app.container.querySelector('.ib-workspace .sidebar-toggle-button')).toBeTruthy();
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'subscribe')).toEqual([
    [{ repo: 'team/two', verb: 'subscribe' }],
  ]);
  expect(inbox).toHaveBeenCalledWith(
    expect.objectContaining({ initialReview: '24h', reviewDelayMinutes: 120, verb: 'settings' }),
  );
  expect(inbox.mock.calls.findIndex(([request]) => request.verb === 'settings')).toBeLessThan(
    inbox.mock.calls.findIndex(([request]) => request.verb === 'start'),
  );
  expect(inbox).toHaveBeenCalledWith({ verb: 'start' });
  expect(inbox).not.toHaveBeenCalledWith({ verb: 'sync' });
  expect(platform).toHaveBeenCalled();
});

test.each(['tracked', 'untracked', 'stale response', 'overlapping sync', 'new head', 'rejected'])(
  'Review follows the confirmed merge without reloading the open diff (%s)',
  async (scenario) => {
    const source = {
      headSha: scenario === 'new head' ? 'older' : inboxPR.headSha,
      provider: 'github',
      title: inboxPR.title,
      type: 'pull-request',
      url: inboxPR.url,
    } as const;
    const item = { ...inboxPR, status: 'ready' as const };
    const merged = { ...item, status: 'merged' as const };
    const state = { ...repositoryState, files: [createChangedFile('src/app.ts')], source };
    const getRepositoryState = vi.fn(async () => state);
    const pending = Promise.withResolvers<void>();
    let done = false;
    let changed: (() => void) | undefined;
    const inbox = vi.fn(async (request: InboxRequest) => {
      if (request.verb === 'checks') {
        return done ? merged : item;
      }
      if (request.verb === 'merge') {
        await pending.promise;
        done = true;
        if (scenario === 'overlapping sync') {
          changed?.();
        }
      }
      const stale =
        scenario === 'stale response' ||
        (scenario === 'overlapping sync' && request.verb !== 'merge');
      const current = done && !stale ? merged : item;
      return { ...inboxSnapshot, items: scenario === 'untracked' ? [] : [current] };
    });
    window.codiff = createCodiffMock({
      getRepositoryState,
      inbox: inbox as Window['codiff']['inbox'],
      onInboxChanged: (callback) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    });
    await using app = await renderReact(<App />);
    const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
    const merge = () =>
      [...app.container.querySelectorAll<HTMLButtonElement>('.ib-pr-head button')].find(
        (button) => button.textContent === 'Merge',
      );
    await waitFor(() => expect(merge()).toBeTruthy());
    const before = getRepositoryState.mock.calls.length;
    if (scenario === 'new head') {
      done = true;
      await act(async () => changed?.());
    } else {
      await act(async () => merge()!.click());
      const now = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-side button')].find(
        (button) => button.textContent === 'Merge now',
      )!;
      expect(now.matches('[data-tone="success"]')).toBe(true);
      await act(async () => now.click());
      expect(query('.ib-merge')).toBeNull();
      expect(merge()?.getAttribute('aria-busy')).toBe('true');
      expect(merge()?.disabled).toBe(true);
      expect(query('.ib-pr-head [data-status="merged"]')).toBeNull();
      expect(inbox.mock.calls.filter(([request]) => request.verb === 'merge')).toHaveLength(1);
      if (scenario === 'rejected') {
        await act(async () => pending.reject(new Error('Branch changed')));
        expect(merge()?.disabled).toBe(false);
        expect(merge()?.hasAttribute('aria-busy')).toBe(false);
        expect(query('.ib-change-banner').textContent).toContain('Branch changed');
        return;
      }
      await act(async () => pending.resolve());
    }
    expect(query('.ib-pr-head').textContent).toContain('Merged');
    await act(async () => changed?.());
    expect(merge()).toBeUndefined();
    expect(query('.ib-pr-head [data-status="merged"]')).toBeTruthy();
    const discussion = query('.ib-pr-head [aria-label="Discuss"]');
    expect(discussion.textContent).toBe('Discuss');
    await act(async () => discussion.click());
    expect(query('.ib-review header strong').textContent).toBe('Discuss');
    expect(query('.ib-review .ib-timeline')).toBeTruthy();
    expect(query('.ib-review .ib-approve').disabled).toBe(true);
    expect(query('.review-source-title .ib-title').textContent).toContain(inboxPR.title);
    expect(getRepositoryState).toHaveBeenCalledTimes(before);
  },
);

test('the PR browser only labels a matching Inbox revision', async () => {
  let changed: (() => void) | undefined;
  let headSha = inboxPR.headSha as string;
  const source = {
    number: inboxPR.number,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  window.codiff = createCodiffMock({
    getReviewProjects: async () => [
      {
        host: 'github.com',
        id: 'github',
        path: 'Owner/Project',
        provider: 'github',
        remote: 'origin',
      },
    ],
    inbox: (async () => ({
      ...inboxSnapshot,
      items: [{ ...inboxPR, headSha }],
    })) as Window['codiff']['inbox'],
    listReviewRequests: async () => ({
      entries: [
        { draft: false, headSha: inboxPR.headSha, source, state: 'open', updatedAt: Date.now() },
      ],
    }),
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const tab = () =>
    app.container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="PRs"]');
  await waitFor(() => expect(tab()).toBeTruthy());
  await act(async () => tab()!.click());
  const tag = () => app.container.querySelector('.review-request-status');
  await waitFor(() => expect(tag()?.textContent).toBe('Feedback'));
  headSha = 'new-revision';
  await act(async () => changed?.());
  await waitFor(() => expect(tag()).toBeNull());
});

test('the PR browser drops a merged PR from cached open results and marks it in all states', async () => {
  const source = {
    number: inboxPR.number,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  let changed: (() => void) | undefined;
  let merged = false;
  window.codiff = createCodiffMock({
    getReviewProjects: async () => [
      {
        host: 'github.com',
        id: 'github',
        path: 'Owner/Project',
        provider: 'github',
        remote: 'origin',
      },
    ],
    inbox: (async () =>
      merged
        ? { ...inboxSnapshot, items: [{ ...inboxPR, status: 'merged' }] }
        : inboxSnapshot) as Window['codiff']['inbox'],
    listReviewRequests: async () => ({
      entries: [{ draft: false, source, state: 'open', updatedAt: Date.now() }],
    }),
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const tab = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'PRs',
    );
  await waitFor(() => expect(tab()).toBeDefined());
  await act(async () => tab()!.click());
  const row = () => app.container.querySelector('.review-request-row');
  await waitFor(() => expect(row()).toBeTruthy());
  merged = true;
  await act(async () => changed?.());
  expect(row()).toBeNull();
  await chooseMenuItem(app.container, 'Review state', 'All states');
  await waitFor(() => expect(row()?.querySelector('[data-state="merged"]')).toBeTruthy());
});

test('merge options stay outside the scroller and keep their values across dismissal', async () => {
  const item = { ...inboxPR, status: 'ready' as const };
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'checks'
      ? item
      : {
          ...inboxSnapshot,
          items: [request.verb === 'merge' ? { ...item, status: 'merged' } : item],
        },
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Merge');
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  expect(query('.ib-merge .ib-title').textContent).toContain(item.title);
  expect(query('.ib-merge header [aria-label="Refresh checks"]')).toBeTruthy();
  const controls = query('.ib-merge-controls');
  expect(controls.closest('.ib-pad')).toBeNull();
  await chooseMenuItem(app.container, 'Merge method', 'Create merge commit');
  const toggle = query('.ib-merge-controls button[aria-haspopup="dialog"]');
  const title = () => app.container.querySelector<InboxEditor>('[aria-label="Commit title"]')!;
  await act(async () => {
    toggle.focus();
    toggle.click();
  });
  await waitFor(() => expect(title()).toBeTruthy());
  await act(async () => {
    title().editor.commands.setContent('Edited title');
    query('.ib-merge-options input').click();
  });
  await act(async () =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
    ),
  );
  await waitFor(() => expect(query('.ib-merge-options')).toBeNull());
  expect(query('.ib-merge-controls')).toBe(controls);
  expect(document.activeElement).toBe(toggle);
  await act(async () => toggle.click());
  expect(title().textContent).toBe('Edited title');
  expect(query('.ib-merge-options input:checked')).toBeTruthy();
  await act(async () => {
    const header = query('.ib-merge header');
    header.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
    header.click();
  });
  await waitFor(() => expect(query('.ib-merge-options')).toBeNull());
  await act(async () => query('.ib-merge footer button:last-child').click());
  expect(inbox).toHaveBeenCalledWith(
    expect.objectContaining({
      deleteBranch: true,
      method: 'merge',
      title: 'Edited title',
      verb: 'merge',
    }),
  );
});

test('Inbox shows the actual result when a queued PR merges immediately', async () => {
  let merged = false;
  const inbox = vi.fn(async (request: InboxRequest) => {
    const item = { ...inboxPR, status: merged ? 'merged' : 'ready' };
    if (request.verb === 'checks') {
      return item;
    }
    if (request.verb === 'merge' && request.action === 'queue') {
      merged = true;
    }
    return { ...inboxSnapshot, items: [item] };
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Merge');
  const queue = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-side button')].find(
    (button) => button.textContent === 'Queue merge',
  )!;
  await act(async () => queue.click());
  const banner = app.container.querySelector('.nkzw-notification');
  expect(banner?.textContent).toBe('Merged · #9');
  expect(banner?.getAttribute('data-tone')).toBe('success');
  expect(app.container.querySelector('.ib-notice')).toBeNull();
  await act(async () =>
    banner!.querySelector<HTMLButtonElement>('.nkzw-notification-dismiss')!.click(),
  );
  expect(app.container.querySelector('.nkzw-notification')).toBeNull();
  expect(app.container.querySelector('.ib-side')).toBeNull();
});

test('Inbox keeps review drafts separate across repositories and PRs on the same commit', async () => {
  const items = [
    inboxPR,
    {
      ...inboxPR,
      id: 'owner/other#9',
      repo: 'owner/other',
      url: 'https://github.com/owner/other/pull/9',
    },
    {
      ...inboxPR,
      id: 'owner/project#10',
      number: 10,
      url: 'https://github.com/owner/project/pull/10',
    },
  ];
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => ({ ...inboxSnapshot, items })) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const draft = () => inboxEditor(app.container);
  await waitFor(() =>
    expect(app.container.querySelectorAll('.ib-item')).toHaveLength(items.length),
  );
  const open = async (item: (typeof items)[number]) => {
    const row = app.container
      .querySelector('a[href="' + item.url + '/files"]')!
      .closest('.ib-entry')!;
    await act(async () => row.querySelector<HTMLButtonElement>('.ib-item')!.click());
    await clickDetailAction(app.container, 'Write review');
    await waitFor(() => expect(draft()).toBeTruthy());
  };
  const close = () =>
    act(async () =>
      app.container
        .querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!
        .click(),
    );
  for (const item of items) {
    await open(item);
    expect(draft().textContent).toBe(item.feedback);
    await editMarkdown(draft(), 'Draft for ' + item.id);
    await close();
  }
  for (const item of items) {
    await open(item);
    expect(draft().textContent).toBe('Draft for ' + item.id);
    await close();
  }
});

const refreshRevisionButton = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>('.ib-sheet button')].find(
    (button) => button.textContent === 'Refresh',
  );

test('Refresh in the Inbox review dialog keeps the draft but requires a new edit', async () => {
  let snapshot = inboxSnapshot;
  let changed: (() => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => snapshot) as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const draft = () => inboxEditor(app.container);
  const primary = () =>
    app.container.querySelector<HTMLButtonElement>('[role="dialog"] .ib-review-action > button')!;
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() => expect(draft()).toBeTruthy());
  await editMarkdown(draft(), 'Keep this draft');
  snapshot = {
    ...inboxSnapshot,
    items: [{ ...inboxPR, feedback: 'Replacement', headSha: 'new-sha' }],
  };
  await act(async () => changed?.());
  await waitFor(() => expect(refreshRevisionButton(app.container)).toBeTruthy());
  await act(async () => refreshRevisionButton(app.container)!.click());
  await waitFor(() =>
    expect(app.container.querySelector('[role="dialog"]')?.textContent).toContain('new-sha'),
  );
  expect(refreshRevisionButton(app.container)).toBeUndefined();
  expect(draft().textContent).toBe('Keep this draft');
  expect(primary().disabled).toBe(true);
  await editMarkdown(draft(), 'Updated draft');
  expect(primary().disabled).toBe(false);
});

test.each(['review', 'merge'])(
  'Refresh in the %s panel loads the latest PR diff in place',
  async (page) => {
    using store = createReviewDraftStore();
    const source = {
      headSha: inboxPR.headSha,
      provider: 'github',
      title: inboxPR.title,
      type: 'pull-request',
      url: inboxPR.url,
    } as const;
    let item: InboxSnapshot['items'][number] = inboxPR;
    let changed: (() => void) | undefined;
    const pending = Promise.withResolvers<RepositoryState>();
    const getRepositoryState = vi
      .fn<Window['codiff']['getRepositoryState']>()
      .mockResolvedValueOnce({ ...repositoryState, draftScope: 'review', source })
      .mockImplementationOnce(() => pending.promise);
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'checks' ? item : { ...inboxSnapshot, items: [item] },
    );
    window.codiff = createCodiffMock({
      ...store.bridge,
      getRepositoryState,
      inbox: inbox as Window['codiff']['inbox'],
      onInboxChanged: (callback) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    });
    await using app = await renderReact(<App />);
    const action = () =>
      [...app.container.querySelectorAll<HTMLButtonElement>('.ib-pr-head button')].find(
        (button) => button.textContent === (page === 'review' ? 'Review & discuss' : 'Merge'),
      );
    await waitFor(() => expect(action()).toBeTruthy());
    await act(async () => action()!.click());
    if (page === 'review') {
      await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
      await editMarkdown(inboxEditor(app.container), 'Keep my review');
    }
    item = { ...inboxPR, headSha: 'updated', title: 'Updated PR' };
    await act(async () => changed?.());
    const refresh = () => refreshRevisionButton(app.container);
    await waitFor(() => expect(refresh()).toBeTruthy());
    await act(async () => {
      refresh()!.click();
      refresh()!.click();
    });
    expect(refresh()?.disabled).toBe(true);
    expect(getRepositoryState).toHaveBeenCalledTimes(2);
    await act(async () =>
      pending.resolve({
        ...repositoryState,
        draftScope: 'review',
        source: { ...source, headSha: item.headSha, title: item.title },
      }),
    );
    await waitFor(() =>
      expect(app.container.querySelector('.review-source-title')?.textContent).toContain(
        'Updated PR',
      ),
    );
    expect(refresh()).toBeUndefined();
    expect(
      inbox.mock.calls.every(([request]) => request.verb === 'list' || request.verb === 'checks'),
    ).toBe(true);
    if (page === 'review') {
      expect(inboxEditor(app.container)?.textContent).toBe('Keep my review');
      expect(
        app.container.querySelector('.ib-review .ib-review-action > button:disabled'),
      ).toBeTruthy();
    } else {
      expect(app.container.querySelector('.ib-merge')).toBeNull();
    }
  },
);

test('Inbox notifications keep edited reviews pinned and update rows independently', async () => {
  let snapshot = inboxSnapshot;
  let changed: (() => void) | undefined;
  const inbox = vi.fn(async (_request: InboxRequest) => snapshot);
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const click = async (selector: string) =>
    act(async () => app.container.querySelector<HTMLButtonElement>(selector)!.click());
  const draft = () => inboxEditor(app.container);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() => expect(draft()).toBeTruthy());
  const input = draft();
  await editMarkdown(input, 'My draft');
  snapshot = { ...snapshot, items: [{ ...inboxPR, summary: 'More feedback' }] };
  await act(async () => changed?.());
  await waitFor(() =>
    expect(app.container.querySelector('.ib-summary')?.textContent).toBe('More feedback'),
  );
  expect(draft()).toBe(input);
  expect(input.textContent).toBe('My draft');
  snapshot = {
    ...snapshot,
    items: [{ ...inboxPR, feedback: 'New feedback', headSha: 'second' }],
  };
  await act(async () => changed?.());
  await waitFor(() =>
    expect(app.container.querySelector('[role="dialog"]')?.textContent).toContain(
      'A newer revision',
    ),
  );
  expect(draft()).toBe(input);
  expect(input.textContent).toBe('My draft');
  expect(
    app.container.querySelector<HTMLButtonElement>('[role="dialog"] .ib-review-action > button')
      ?.disabled,
  ).toBe(true);
  await submitEditor(input);
  expect(draft()).toBe(input);
  await click('[role="dialog"] [aria-label="Close"]');
  await clickDetailAction(app.container, 'Write review');
  expect(draft().textContent).toBe('New feedback');
  snapshot = { ...snapshot, items: [], subscriptions: [] };
  await act(async () => changed?.());
  await waitFor(() => expect(app.container.textContent).toContain('Pull request unavailable'));
  expect(app.container.querySelector('[role="dialog"] .ib-review-action')).toBeNull();
  expect(inbox.mock.calls.every(([request]) => request.verb === 'list')).toBe(true);
});

test('Inbox receives discussion replies from other windows without replacing the prompt', async () => {
  const item = { ...inboxPR, reviewedAt: 123, status: 'decision' } as const;
  let snapshot: InboxSnapshot = { ...inboxSnapshot, items: [item] };
  let changed: (() => void) | undefined;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: (async () => snapshot) as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Discuss');
  await waitFor(() => expect(inboxEditor(app.container, 'Ask agent')).toBeTruthy());
  const input = inboxEditor(app.container, 'Ask agent');
  await editMarkdown(input, 'Unsaved follow-up');
  snapshot = {
    ...snapshot,
    items: [{ ...item, discussion: [{ role: 'assistant', text: 'New discussion reply' }] }],
  };
  await act(async () => changed?.());
  await waitFor(() =>
    expect(app.container.querySelector('.ib-side')?.textContent).toContain('New discussion reply'),
  );
  expect(app.container.querySelector('[aria-label="Ask agent"]')).toBe(input);
  expect(input.textContent).toBe('Unsaved follow-up');
});

test('Inbox restores the row and badge if an optimistic removal fails', async () => {
  const pending = Promise.withResolvers<InboxSnapshot>();
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'remove' ? pending.promise : inboxSnapshot,
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const row = () => app.container.querySelector('.ib-item');
  const badge = () => app.container.querySelector('.ib-workspace .review-mode-count');
  await waitFor(() => expect(row()).toBeTruthy());
  await act(async () =>
    app.container.querySelector<HTMLButtonElement>('[aria-label="More actions for #9"]')!.click(),
  );
  const remove = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-menu button')].find(
    (button) => button.textContent === 'Remove from inbox',
  )!;
  await act(async () => remove.click());
  await waitFor(() => expect(row()).toBeNull());
  expect(badge()).toBeNull();
  await act(async () => pending.reject(new Error('Storage unavailable')));
  await waitFor(() => expect(row()).toBeTruthy());
  expect(badge()?.textContent).toBe('1');
  expect(app.container.querySelector('.ib-menu [role="alert"]')?.textContent).toContain(
    'Storage unavailable',
  );
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'list')).toHaveLength(1);
});

test('Review fills in a missing default branch from a live check for older Inbox rows', async () => {
  const item = { ...inboxPR, baseRef: 'release' };
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'checks'
      ? { ...item, defaultBranch: 'main' }
      : { ...inboxSnapshot, items: [item] },
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() =>
    expect(app.container.querySelector('.ib-target-warning')?.textContent).toBe(
      'Merges into release (default main)',
    ),
  );
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'checks')).toHaveLength(1);
});

test.each(['Write review', 'Merge'])(
  '%s warns only for a non-default target above the actions',
  async (action) => {
    let item = { ...inboxPR, baseRef: 'trunk', defaultBranch: 'trunk' };
    let changed: (() => void) | undefined;
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'checks' ? item : { ...inboxSnapshot, items: [item] },
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
      onInboxChanged: (callback) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    });
    await using app = await renderReact(<App />);
    await clickDetailAction(app.container, action);
    const warning = () => app.container.querySelector('.ib-target-warning');
    expect(warning()).toBeNull();
    item = { ...item, baseRef: 'main' };
    await act(async () => changed?.());
    await waitFor(() => expect(warning()?.textContent).toBe('Merges into main (default trunk)'));
    const content = warning()?.closest('.nkzw-dialog-content');
    if (action === 'Write review') {
      expect(content?.lastElementChild).toBe(warning());
      expect(content?.nextElementSibling?.matches('.nkzw-dialog-footer')).toBe(true);
    } else {
      expect(warning()?.nextElementSibling?.tagName).toBe('FOOTER');
    }
    expect(warning()?.querySelector('svg')).toBeTruthy();
    item = { ...item, defaultBranch: 'main' };
    await act(async () => changed?.());
    await waitFor(() => expect(warning()).toBeNull());
  },
);

test.each([
  'ready',
  'new head',
  'new target',
  'newer snapshot',
  'no permission',
  'conflict',
  'closed',
  'draft',
  'merged',
  'failed refresh',
  'dismissed',
])(
  'Override accepts one click during the live check and revalidates before merging (%s)',
  async (outcome) => {
    const item = { ...inboxPR, canOverride: true, mergeState: 'BLOCKED' };
    let snapshot: InboxSnapshot = { ...inboxSnapshot, items: [item] };
    let changed: (() => void) | undefined;
    const pending = Promise.withResolvers<InboxSnapshot['items'][number]>();
    const inbox = vi.fn(async (request: InboxRequest) =>
      request.verb === 'checks' ? pending.promise : snapshot,
    );
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
      onInboxChanged: (callback) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    });
    await using app = await renderReact(<App />);
    await clickDetailAction(app.container, 'Merge');
    const override = [...app.container.querySelectorAll<HTMLButtonElement>('.ib-side button')].find(
      (button) => button.textContent === 'Override and merge',
    )!;
    expect(override.matches('[data-tone="danger"]')).toBe(true);
    expect(override.disabled).toBe(false);
    await act(async () => {
      override.click();
      override.click();
    });
    expect(override.disabled).toBe(true);
    const merges = () => inbox.mock.calls.filter(([request]) => request.verb === 'merge');
    expect(merges()).toHaveLength(0);
    if (outcome === 'newer snapshot') {
      snapshot = { ...snapshot, items: [{ ...item, headSha: 'another commit' }] };
      await act(async () => changed?.());
      expect(app.container.querySelector('.ib-side')?.textContent).toContain(
        'A newer revision is available.',
      );
    }
    if (outcome === 'dismissed') {
      await act(async () =>
        app.container.querySelector<HTMLButtonElement>('.ib-side [aria-label="Close"]')!.click(),
      );
    }
    await act(async () => {
      if (outcome === 'failed refresh') {
        pending.reject(new Error('Checks unavailable'));
      } else {
        pending.resolve({
          ...item,
          baseRef: outcome === 'new target' ? 'release' : 'trunk',
          canOverride: outcome !== 'no permission',
          closed: outcome === 'closed',
          conflicts: outcome === 'conflict',
          defaultBranch: 'trunk',
          draft: outcome === 'draft',
          headSha: outcome === 'new head' ? 'changed' : item.headSha,
          status: outcome === 'merged' ? 'merged' : item.status,
        });
      }
    });
    if (outcome === 'ready') {
      expect(merges()).toEqual([
        [
          expect.objectContaining({
            action: 'override',
            baseRef: 'trunk',
            headSha: item.headSha,
            id: item.id,
          }),
        ],
      ]);
    } else {
      expect(merges()).toHaveLength(0);
      if (outcome === 'new target') {
        expect(app.container.querySelector('.ib-target-warning')?.textContent).toContain('release');
        await act(async () => override.click());
        expect(merges()).toEqual([
          [expect.objectContaining({ action: 'override', baseRef: 'release' })],
        ]);
        return;
      }
      if (outcome === 'dismissed') {
        expect(app.container.querySelector('.ib-side')).toBeNull();
      } else {
        expect(app.container.querySelector('.ib-side [aria-label="Close"]:enabled')).toBeTruthy();
      }
    }
  },
);

test.each(['Inbox', 'Merge'])(
  '%s retries failed Actions jobs inline and refreshes the PR',
  async (panel) => {
    const retry = Promise.withResolvers<{ errors: Array<string>; retried: number }>();
    let item: InboxSnapshot['items'][number] = {
      ...inboxPR,
      canRetryChecks: panel === 'Merge' ? true : undefined,
      checks: [
        {
          name: 'Unit tests',
          status: 'failure',
          url: 'https://github.com/owner/project/actions/runs/123/job/456',
        },
      ],
      workflowState: 'FAILURE',
    };
    const inbox = vi.fn(async (request: InboxRequest) => {
      if (request.verb === 'retry-failed') {
        return retry.promise;
      }
      return request.verb === 'checks' ? item : { ...inboxSnapshot, items: [item] };
    });
    window.codiff = createCodiffMock({
      getLaunchOptions: launchInbox,
      inbox: inbox as Window['codiff']['inbox'],
    });
    await using app = await renderReact(<App />);
    if (panel === 'Merge') {
      await clickDetailAction(app.container, 'Merge');
    }
    const selector = panel === 'Merge' ? '.ib-merge' : '.ib-details';
    const button = () =>
      app.container.querySelector<HTMLButtonElement>(selector + ' .ib-checks summary button');
    await waitFor(() => expect(button()?.disabled).toBe(false));
    const details = button()!.closest('details')!;
    const expanded = details.open;
    await act(async () => button()!.click());
    expect(details.open).toBe(expanded);
    expect(button()?.textContent).toBe('Retry failed');
    expect(button()?.disabled).toBe(true);
    expect(inbox).toHaveBeenCalledWith({
      headSha: item.headSha,
      id: item.id,
      verb: 'retry-failed',
    });
    item = {
      ...item,
      canRetryChecks: false,
      checks: [{ name: 'Unit tests', status: 'pending' }],
      workflowState: 'PENDING',
    };
    await act(async () => retry.resolve({ errors: [], retried: 1 }));
    await waitFor(() => expect(button()).toBeNull());
    expect(inbox).toHaveBeenLastCalledWith({ id: item.id, verb: 'checks' });
    expect(app.container.querySelector('.ib-change-banner')?.textContent).toContain(
      'Retry queued · #9',
    );
  },
);

test('Merge panel follows cached CI changes and blocks merging an unseen revision', async () => {
  let item: InboxSnapshot['items'][number] = {
    ...inboxPR,
    checks: [{ name: 'Build', status: 'pending' }],
    status: 'ready',
  };
  let changed: (() => void) | undefined;
  const inbox = vi.fn(async (request: InboxRequest) =>
    request.verb === 'open'
      ? { number: item.number, path: '/repo', url: item.url }
      : request.verb === 'checks'
        ? item
        : { ...inboxSnapshot, items: [item] },
  );
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState: async (source) =>
      source?.type === 'pull-request'
        ? {
            ...repositoryState,
            source: { ...source, headSha: item.headSha, provider: 'github', title: item.title },
          }
        : repositoryState,
    inbox: inbox as Window['codiff']['inbox'],
    onInboxChanged: (callback) => {
      changed = callback;
      return () => {
        changed = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const merge = () =>
    [...app.container.querySelectorAll<HTMLButtonElement>('.ib-side button')].find(
      (button) => button.textContent === 'Merge now',
    )!;
  await clickDetailAction(app.container, 'Merge');
  expect(merge().disabled).toBe(true);
  item = { ...item, checks: [{ name: 'Build', status: 'success' }] };
  await act(async () => changed?.());
  await waitFor(() => expect(merge().disabled).toBe(false));
  expect(app.container.querySelector('.ib-side .ib-checks summary')?.textContent).toBe('1 passed');
  item = { ...item, workflowState: 'ACTION_REQUIRED' };
  await act(async () => changed?.());
  await waitFor(() => expect(merge().disabled).toBe(true));
  expect(app.container.querySelector('.ib-side .ib-checks summary')?.textContent).toContain(
    'CI approval required',
  );
  item = { ...item, workflowState: 'UNKNOWN' };
  await act(async () => changed?.());
  await waitFor(() => expect(merge().disabled).toBe(false));
  expect(app.container.querySelector('.ib-side .ib-checks summary')?.textContent).toContain(
    'GitHub Actions unavailable',
  );
  item = { ...item, workflowState: 'NONE' };
  await act(async () => changed?.());
  await waitFor(() =>
    expect(app.container.querySelector('.ib-side .ib-checks summary')?.textContent).toContain(
      'No GitHub Actions runs',
    ),
  );
  expect(merge().disabled).toBe(false);
  item = { ...item, headSha: 'unseen-revision' };
  await act(async () => changed?.());
  await waitFor(() => expect(merge().disabled).toBe(true));
  expect(app.container.querySelector('.ib-side')?.textContent).toContain(
    'A newer revision is available.',
  );
  expect(inbox.mock.calls.filter(([request]) => request.verb === 'checks')).toHaveLength(1);
  await act(async () => refreshRevisionButton(app.container)!.click());
  await waitFor(() =>
    expect(app.container.querySelector('.review-source-title')?.textContent).toContain(item.title),
  );
  expect(app.container.querySelector('.ib-merge')).toBeNull();
  expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ id: item.id, verb: 'open' }));
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'merge' }));
});

test('Opening a notification loads a PR missed while the window was hidden', async () => {
  const pending = Promise.withResolvers<InboxSnapshot>();
  let reopen: ((id?: string) => void) | undefined;
  const inbox = vi
    .fn(async () => pending.promise)
    .mockResolvedValueOnce({ ...inboxSnapshot, items: [] });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
    onInboxOpen: (callback) => {
      reopen = callback;
      return () => {
        reopen = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  await waitFor(() => expect(app.container.querySelector('.ib-workspace')).toBeTruthy());
  await act(async () => reopen?.(inboxPR.id));
  expect(app.container.textContent).not.toContain('Pull request unavailable');
  await act(async () => pending.resolve(inboxSnapshot));
  await waitFor(() =>
    expect(app.container.querySelector('.ib-details')?.textContent).toContain('Empty filename'),
  );
});

test('the review sidebar stays open on refresh only for the same PR revision', async () => {
  let refresh: (() => void) | undefined;
  let headSha: string = inboxPR.headSha;
  window.codiff = createCodiffMock({
    getRepositoryState: async () => ({
      ...repositoryState,
      source: {
        headSha,
        provider: 'github',
        title: inboxPR.title,
        type: 'pull-request',
        url: inboxPR.url,
      },
    }),
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
    onRefreshRequest: (callback) => {
      refresh = callback;
      return () => {};
    },
  });
  await using app = await renderReact(<App />);
  const button = () =>
    app.container.querySelector<HTMLButtonElement>('.ib-pr-head [aria-label="Review & discuss"]');
  await waitFor(() => expect(button()).toBeTruthy());
  await act(async () => button()!.click());
  await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
  const editor = inboxEditor(app.container);
  await act(async () => refresh?.());
  expect(inboxEditor(app.container)).toBe(editor);
  headSha = 'new-head';
  await act(async () => refresh?.());
  await waitFor(() => expect(app.container.querySelector('.ib-review')).toBeNull());
});

test('Review & discuss opens the timeline, pending edits, and an independent review draft', async () => {
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  const author = { login: 'Riley' };
  let resolved = false;
  let replied = false;
  const read = vi.fn(async () => ({
    entries: [
      {
        author: { login: 'cloudflare-workers-and-pages[bot]' },
        body: '[cloudflare-bot-data]: #eyJ9\n\nPreview deployed',
        id: 'issue:2',
      },
      { author: { isBot: true, login: 'ci' }, body: 'Bot review', id: 'review:2' },
      { author, body: 'A **general** comment', id: 'issue:1' },
      { author, body: '', id: 'review:3', review: 'approved' as const },
      ...(replied ? [{ author, body: 'My reply', id: 'github:2' }] : []),
      { author, body: 'Review summary', id: 'review:1', review: 'approved' as const },
      {
        author,
        body: 'Line comment',
        id: 'github:1',
        inline: {
          canReply: true,
          canResolve: true,
          filePath: 'src/app.ts',
          line: 1,
          outdated: false,
          resolved,
          rootId: 1,
          threadId: 'thread',
        },
      },
    ],
    unavailable: [],
  }));
  const submit = vi.fn(async () => {});
  const action = vi.fn(async (request: { action: string }) => {
    if (request.action === 'resolve') {
      resolved = true;
    } else if (request.action === 'reply') {
      replied = true;
    }
  });
  window.codiff = createCodiffMock({
    actOnPullRequestThread: action,
    getRepositoryState: async () => ({
      ...repositoryState,
      files: [createChangedFile('src/app.ts')],
      savedDrafts: [
        {
          body: 'Pending thought',
          filePath: 'src/app.ts',
          id: 'mine',
          lineNumber: 1,
          sectionId: 'unstaged',
          side: 'additions',
        },
      ],
      source,
    }),
    inbox: (async () => ({
      ...inboxSnapshot,
      items: [{ ...inboxPR, feedback: undefined, status: 'ready' }],
    })) as Window['codiff']['inbox'],
    readPullRequestDiscussion: read,
    submitPullRequestReview: submit,
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  const trigger = '.ib-pr-head [aria-label="Review & discuss"]';
  const count = () => query(trigger + ' .ib-count')?.textContent;
  await waitFor(() => expect(count()).toBe('3'));
  expect(query(trigger).getAttribute('aria-description')).toBe('3 comments');
  expect(query('.ib-pr-head').textContent).not.toContain('Discussion');
  expect(read).toHaveBeenCalledExactlyOnceWith(source.url);
  await click(trigger);
  await waitFor(() => expect(query('.ib-timeline')?.textContent).toContain('Review summary'));
  expect(read).toHaveBeenCalledOnce();
  const labels = () =>
    [...app.container.querySelectorAll('.ib-review footer button')].map(
      (button) => button.textContent,
    );
  expect(labels()).toEqual(['Comment', 'Request changes', 'Approve']);
  expect(query('.ib-review footer .nkzw-button[data-tone="success"]').textContent).toBe('Approve');
  expect(query('.ib-review footer .nkzw-button[data-tone="danger"]').textContent).toBe(
    'Request changes',
  );
  const bots = '.ib-timeline .bot-comments-toggle';
  expect(query(bots).textContent).toBe('2 bot comments');
  expect(query(bots).getAttribute('aria-expanded')).toBe('false');
  expect(query('.ib-timeline').textContent).not.toContain('Preview deployed');
  expect(query('.ib-timeline').textContent).not.toContain('Bot review');
  await click(bots);
  await waitFor(() => expect(query('.ib-timeline').textContent).toContain('Preview deployed'));
  expect(query('.ib-timeline').textContent).not.toContain('cloudflare-bot-data');
  expect(query('.ib-timeline').textContent).toContain('Bot review');
  await click(bots);
  expect(query('.ib-timeline').textContent).toContain('A general comment');
  expect(query('.ib-timeline').textContent).toContain('Pending thought');
  expect(query('.ib-timeline-path').textContent).toBe('src/app.ts:1');
  expect(query('.ib-timeline-path').querySelector('[tabindex]')).toBeNull();
  expect(query('.ib-review-compose').parentElement).toBe(query('.ib-review'));
  await editMarkdown(inboxEditor(app.container), 'My draft');
  await click('[aria-label="Pop out review"]');
  expect(query('.ib-review-expanded')).toBeTruthy();
  await click('[aria-label="Dock review"]');
  await click('[aria-label="Edit pending comment"]');
  await editMarkdown(inboxEditor(app.container, 'Comment draft'), 'Revised comment');
  await submitEditor(inboxEditor(app.container, 'Comment draft'));
  expect(query('.ib-timeline-pending').textContent).toContain('Revised comment');
  const inline = '.ib-timeline-note:has(.ib-timeline-path)';
  await click(inline + ' .ib-timeline-link:last-child');
  await editMarkdown(inboxEditor(app.container, 'Comment draft'), 'My reply');
  await submitEditor(inboxEditor(app.container, 'Comment draft'));
  expect(action).toHaveBeenCalledWith({
    action: 'reply',
    body: 'My reply',
    rootId: 1,
    threadId: 'thread',
    url: source.url,
  });
  await waitFor(() => expect(count()).toBe('4'));
  await click(inline + ' .ib-timeline-link');
  expect(action).toHaveBeenCalledWith({
    action: 'resolve',
    rootId: 1,
    threadId: 'thread',
    url: source.url,
  });
  expect(query(inline).textContent).toContain('Resolved');
  expect(query(inline).textContent).toContain('Line comment');
  expect(inboxEditor(app.container).textContent).toBe('My draft');
  expect(labels()).toEqual(['Comment', 'Request changes', 'Approve']);
  expect(submit).not.toHaveBeenCalled();
  await submitEditor(inboxEditor(app.container));
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      body: 'My draft',
      comments: [expect.objectContaining({ body: 'Revised comment' })],
      event: 'APPROVE',
    }),
  );
});

test('submitting during the final Tiptap update publishes the exact saved review', async () => {
  using store = createReviewDraftStore();
  using _platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  const submit = vi.fn();
  window.codiff = createCodiffMock({
    ...store.bridge,
    getRepositoryState: async () => ({ ...repositoryState, draftScope: 'test', source }),
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
    submitPullRequestReview: (request) =>
      store.publishDrafts('test', request.drafts, () => submit(request)),
  });
  await using app = await renderReact(<App />);
  const button = () =>
    app.container.querySelector<HTMLButtonElement>('.ib-pr-head [aria-label="Review & discuss"]')!;
  await waitFor(() => expect(button()).toBeTruthy());
  await act(async () => button().click());
  await waitFor(() => expect(inboxEditor(app.container)).toBeTruthy());
  const input = inboxEditor(app.container);
  await editMarkdown(input, 'First');
  await act(async () => {
    input.editor.commands.setContent('Final');
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'Enter',
        key: 'Enter',
        metaKey: true,
      }),
    );
  });
  expect(store.bridge.readReviewSummary('test', 'summary:COMMENT')).toBeNull();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      body: 'Final',
      drafts: [expect.objectContaining({ body: 'Final', id: 'summary:COMMENT' })],
    }),
  );
});

test('Reopening a review prefers a newer persisted summary over a cached draft', async () => {
  using store = createReviewDraftStore();
  const id = 'summary:COMMENT';
  const summary = () => store.bridge.readReviewSummary('test', id)?.body;
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  window.codiff = createCodiffMock({
    ...store.bridge,
    getRepositoryState: async () => ({ ...repositoryState, draftScope: 'test', source }),
    inbox: (async () => inboxSnapshot) as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const click = async (selector: string) =>
    act(async () => app.container.querySelector<HTMLButtonElement>(selector)!.click());
  const draft = () => inboxEditor(app.container);
  const button = '.ib-pr-head [aria-label="Review & discuss"]';
  await waitFor(() => expect(app.container.querySelector(button)).toBeTruthy());
  await click(button);
  await waitFor(() => expect(draft()).toBeTruthy());
  // Tiptap can dispatch multiple updates before React commits the first save.
  await act(async () => {
    const { editor } = draft();
    editor.commands.setContent('First');
    editor.commands.setContent('First draft');
  });
  expect(summary()).toBe('First draft');
  await act(async () => {
    const { editor } = draft();
    editor.commands.clearContent();
    editor.commands.setContent('Rewritten');
  });
  expect(summary()).toBe('Rewritten');
  expect(app.container.querySelector('aside.ib-review .ib-error')).toBeNull();
  expect(app.container.querySelector('aside.ib-side.ib-review')).toBeTruthy();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(app.container.querySelector('.ib-review')).toBeNull();
  store.bridge.changeReviewDraft('test', id, 'Rewritten', null);
  await click(button);
  expect(draft().textContent).toBe(inboxPR.feedback);
  await click('.ib-review [aria-label="Close"]');
  store.bridge.changeReviewDraft('test', id, null, { body: 'Edited elsewhere', id });
  await click(button);
  expect(draft().textContent).toBe('Edited elsewhere');
  store.bridge.changeReviewDraft('test', id, 'Edited elsewhere', { body: 'Concurrent change', id });
  await editMarkdown(draft(), 'Local change');
  expect(draft().textContent).toBe('Local change');
  expect(
    app.container.querySelector<HTMLButtonElement>('aside.ib-review .ib-review-action > button')!
      .disabled,
  ).toBe(true);
  expect(summary()).toBe('Concurrent change');
});

test('opening a new Inbox head refreshes history even when preferences change during the switch', async () => {
  const source = {
    headSha: inboxPR.headSha,
    provider: 'github',
    title: inboxPR.title,
    type: 'pull-request',
    url: inboxPR.url,
  } as const;
  const previous = { ...source, headSha: 'previous' };
  const next = { ...repositoryState, files: [createChangedFile('src/app.ts')], source };
  const pending = Promise.withResolvers<RepositoryState>();
  const getRepositoryState = vi
    .fn<Window['codiff']['getRepositoryState']>()
    .mockResolvedValueOnce({ ...next, source: previous })
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue(next);
  let configChanged: ((config: ReturnType<typeof createDefaultConfig>) => void) | undefined;
  const inbox = async (request: InboxRequest) =>
    request.verb === 'open'
      ? { number: 9, path: '/repo', url: inboxPR.url }
      : request.verb === 'checks'
        ? inboxPR
        : inboxSnapshot;
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    getRepositoryState,
    inbox: inbox as Window['codiff']['inbox'],
    onConfigChanged: (callback) => {
      configChanged = callback;
      return () => {
        configChanged = undefined;
      };
    },
  });
  await using app = await renderReact(<App />);
  const title = () => app.container.querySelector<HTMLAnchorElement>('.ib-open-diff');
  await waitFor(() => expect(title()).toBeTruthy());
  await waitFor(() =>
    expect(window.codiff.getRepositoryHistory).toHaveBeenCalledWith(expect.any(Number), previous),
  );
  await act(async () => title()!.click());
  await waitFor(() => expect(getRepositoryState).toHaveBeenCalledTimes(2));
  const config = createDefaultConfig();
  config.settings.showWhitespace = true;
  await act(async () => configChanged?.(config));
  expect(getRepositoryState).toHaveBeenCalledTimes(2);
  await act(async () => pending.resolve(next));
  await waitFor(() => expect(getRepositoryState).toHaveBeenCalledTimes(3));
  const history = [...app.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (button) => button.textContent === 'History',
  );
  await act(async () => history!.click());
  await waitFor(() =>
    expect(window.codiff.getRepositoryHistory).toHaveBeenLastCalledWith(expect.any(Number), source),
  );
});

test('Device filters keep hidden threads out of counts, ordinary Done and triage', async () => {
  const row = {
    author: 'sam',
    explanation: 'Comment',
    id: '34',
    kind: 'Replies' as const,
    number: 1,
    pr: false,
    reason: 'comment',
    repo: 'team/project',
    state: 'inbox' as const,
    summary: '',
    title: 'Visible',
    type: 'Issue',
    unread: true,
    url: inboxPR.url,
    version: '2026-01-01T12:34:56Z',
  };
  const outside = {
    ...row,
    hiddenBy: 'organization' as const,
    id: '35',
    repo: 'other/project',
    title: 'Outside device',
  };
  const snapshot: InboxSnapshot = {
    ...inboxSnapshot,
    hiddenNotifications: [outside],
    items: [],
    notifications: [row],
    settings: {
      ...inboxSnapshot.settings,
      notificationAccount: 'reader',
      notificationOwners: ['team'],
      notificationScope: 'all',
    },
    subscriptions: [],
  };
  const inbox = vi.fn(async (request: InboxRequest) => {
    if (request.verb === 'repositories') {
      return {
        repositories: [{ repo: 'team/project' }, { repo: 'Other/second' }, { repo: 'third/new' }],
      };
    }
    return snapshot;
  });
  window.codiff = createCodiffMock({
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
  });
  await using app = await renderReact(<App />);
  const query = (selector: string) => app.container.querySelector<HTMLElement>(selector)!;
  const click = async (selector: string) => act(async () => query(selector).click());
  await waitFor(() => expect(query('.ib-entry .ib-item')).toBeTruthy());
  expect(app.container.querySelectorAll('.ib-entry')).toHaveLength(1);
  expect(query('.ib-entry .ib-item').textContent).toContain('Visible');
  const bulk = '.ib-search-row > .ib-notice-done:last-child';
  expect(query(bulk).title).toContain('1 notification ');
  inbox.mockClear();
  await chooseMenuItem(app.container, 'Temporary notification view', 'All organizations');
  expect(query(bulk).title).toContain('2 notifications ');
  await chooseMenuItem(app.container, 'Sort by date', 'Oldest');
  await chooseMenuItem(app.container, 'Temporary notification view', 'other');
  expect(query('.ib-entry .ib-item').textContent).toContain('Outside device');
  expect(inbox).not.toHaveBeenCalled();
  await click(bulk);
  expect(inbox).toHaveBeenCalledWith({
    account: 'reader',
    action: 'done',
    items: [{ hiddenBy: 'organization', id: '35', version: row.version }],
    sync: false,
    verb: 'notification-action',
  });
  await chooseMenuItem(app.container, 'Temporary notification view', 'This device');
  await click('.ib-workspace [aria-label="Settings"]');
  const tab = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-settings nav button'),
  ].find((b) => b.textContent === 'Notifications')!;
  await act(async () => tab.click());
  inbox.mockClear();
  expect(query('.ib-device-preview').textContent).toContain('1 in Inbox · 1 hidden');
  await click('.ib-device-preview');
  const hidden = [
    ...app.container.querySelectorAll<HTMLButtonElement>('.ib-device-groups button'),
  ].find((b) => b.textContent?.includes('Hidden'))!;
  await act(async () => hidden.click());
  expect(query('.ib-device-thread').textContent).toContain('Organization not selected');
  expect(inbox).not.toHaveBeenCalled();
  await click('[aria-label="Back to notifications"]');
  await click('.ib-device-card .ib-nav');
  await waitFor(() => expect(query('.ib-owners [title="third"]')).toBeTruthy());
  expect(app.container.querySelectorAll('.ib-owners .ib-nav')).toHaveLength(3);
  await click('.ib-owners [title="other"]');
  expect(inbox).toHaveBeenCalledWith({ notificationOwners: ['team', 'other'], verb: 'settings' });
  expect(inbox).not.toHaveBeenCalledWith(expect.objectContaining({ verb: 'notification-preview' }));
});

test('Inbox keeps replies since my GitHub review visible in Details and while writing feedback', async () => {
  const author = { login: 'sam' };
  const inline = {
    canReply: true,
    canResolve: true,
    filePath: 'src/app.ts',
    line: 1,
    outdated: false,
    resolved: false,
    rootId: 1,
    threadId: 'one',
  };
  const read = vi.fn(async () => ({
    entries: [
      ...Array.from({ length: 12 }, (_, i) => ({
        author,
        body: 'Old note ' + i,
        id: 'issue:' + i,
        submittedAt: '01',
      })),
      {
        author: { login: 'me' },
        body: 'Can this handle empty names?',
        id: 'github:1',
        inline,
        submittedAt: '02',
      },
      { author, body: 'Should we return zero?', id: 'github:2', inline, submittedAt: '04' },
      { author: { login: 'ci[bot]' }, body: 'Build succeeded', id: 'issue:77', submittedAt: '05' },
      { author: { login: 'leo' }, body: 'Do we need a test?', id: 'issue:78', submittedAt: '06' },
    ],
    lastReviewedAt: '03',
    unavailable: [],
  }));
  const action = vi.fn(async () => {});
  const inbox = vi.fn(async (_request: InboxRequest) => inboxSnapshot);
  window.codiff = createCodiffMock({
    actOnPullRequestThread: action,
    getLaunchOptions: launchInbox,
    inbox: inbox as Window['codiff']['inbox'],
    readPullRequestDiscussion: read,
  });
  await using app = await renderReact(<App />);
  const panel = () => app.container.querySelector<HTMLElement>('.ib-details')!;
  const notes = () => [...panel().querySelectorAll('article.ib-timeline-note')];
  const click = async (node: Element) => {
    expect(panel().contains(node)).toBe(true);
    await act(async () => (node as HTMLButtonElement).click());
  };
  await waitFor(() => expect(panel().textContent).toContain('Should we return zero?'));
  expect(panel().textContent).toContain('Do we need a test?');
  expect(panel().textContent).toContain('Can this handle empty names?');
  expect(panel().textContent).not.toContain('Build succeeded');
  expect(notes()).toHaveLength(3);
  expect(panel().querySelector('.ib-earlier')?.textContent).toContain('12');
  await click(panel().querySelector('.ib-earlier')!);
  expect(notes()).toHaveLength(8);
  expect(panel().textContent).toContain('Old note 7');
  expect(panel().textContent).not.toContain('Old note 6');
  await click(panel().querySelector('.ib-earlier')!);
  expect(notes()).toHaveLength(13);
  await click(panel().querySelector('[aria-expanded=true].ib-earlier')!);
  expect(notes()).toHaveLength(3);
  await click(notes()[1].querySelector('.ib-timeline-link')!);
  await waitFor(() => expect(inboxEditor(app.container, 'Comment draft')).toBeTruthy());
  expect(panel().textContent).toContain('Reply to sam');
  expect(read).toHaveBeenCalledTimes(1);
  const editor = inboxEditor(app.container, 'Comment draft');
  await editMarkdown(editor, 'Yes, return zero.');
  await submitEditor(editor);
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith({
      action: 'reply',
      body: 'Yes, return zero.',
      rootId: 1,
      threadId: 'one',
      url: inboxPR.url,
    }),
  );
  await waitFor(() => expect(inboxEditor(app.container)?.textContent).toBe(inboxPR.feedback));
  const review = inboxEditor(app.container);
  await editMarkdown(review, 'My changes');
  await click(notes()[2].querySelector('.ib-timeline-link')!);
  await waitFor(() => expect(inboxEditor(app.container, 'Comment draft')).toBeTruthy());
  const comment = inboxEditor(app.container, 'Comment draft');
  await editMarkdown(comment, 'Yes please');
  await submitEditor(comment);
  await waitFor(() =>
    expect(action).toHaveBeenCalledWith({
      action: 'comment',
      body: '@leo Yes please',
      url: inboxPR.url,
    }),
  );
  await waitFor(() => expect(inboxEditor(app.container)?.textContent).toBe('My changes'));
  expect(inbox.mock.calls.some(([r]) => r.verb === 'review' || r.verb === 'open')).toBe(false);
  await click(panel().querySelector('[aria-label="Close"]')!);
  await clickDetailAction(app.container, 'Write review');
  await waitFor(() => expect(inboxEditor(app.container)?.textContent).toBe('My changes'));
  expect(panel().textContent).toContain('Should we return zero?');
  expect(panel().textContent).toContain('Request changes');
});
