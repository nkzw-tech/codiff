/**
 * @vitest-environment jsdom
 */

import { CodeView, getHighlighterOptions, preloadHighlighter } from '@pierre/diffs';
import { act, useCallback, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, expect, test, vi } from 'vite-plus/test';
import { useReviewCommentDrafts } from '../app/hooks/useReviewCommentDrafts.ts';
import { useReviewFileState } from '../app/hooks/useReviewState.ts';
import type { ReviewComment, ReviewIdentity } from '../lib/app-types.ts';
import { workerHighlighterOptions } from '../lib/code-view-options.ts';
import {
  getWalkthroughReviewIdentity,
  updateReviewIdentityCollapsed,
  updateReviewIdentityViewed,
} from '../lib/review-identity.ts';
import type {
  ChangedFile,
  DefinitionSearchResult,
  PullRequestCodeQualityFinding,
  ReviewSource,
} from '../types.ts';
import { createChangedFile, createChangedFileWithPatch } from './helpers/fixtures.ts';
import { renderReact, setInputValue, waitFor } from './helpers/react.tsx';
import {
  codeViewMock,
  resetCodeViewMock,
  ReviewCodeViewHarness,
  type ReviewDiffBlock,
} from './helpers/review-code-view.tsx';

const markdownEditorMock = vi.hoisted(() => ({
  flush: vi.fn<() => Promise<boolean>>(async () => true),
  heightByAriaLabel: new Map<string, number>(),
  heightReportLimit: Number.POSITIVE_INFINITY,
  heightReports: 0,
  loadingPaths: new Set<string>(),
}));

vi.mock('../app/components/MarkdownDocumentEditor.tsx', async () => {
  const React = await import('react');

  return {
    RepositoryMarkdownEditor: React.forwardRef(function MockRepositoryMarkdownEditor(
      { onHeightChange, path }: { onHeightChange?: (height: number) => void; path: string },
      ref: React.ForwardedRef<{ flush: () => Promise<boolean> }>,
    ) {
      React.useImperativeHandle(ref, () => ({
        flush: markdownEditorMock.flush,
      }));
      const [loading, setLoading] = React.useState(() => markdownEditorMock.loadingPaths.has(path));
      React.useEffect(() => {
        const finishLoading = () => setLoading(markdownEditorMock.loadingPaths.has(path));
        window.addEventListener('markdown-loaded', finishLoading);
        return () => window.removeEventListener('markdown-loaded', finishLoading);
      }, [path]);
      React.useEffect(() => {
        if (!loading) {
          onHeightChange?.(markdownEditorMock.heightByAriaLabel.get(`Edit ${path}`) ?? 100);
        }
      }, [loading, onHeightChange, path]);
      if (loading) {
        return <div className="codiff-markdown-editor-message">Loading…</div>;
      }
      return <div aria-label={`Edit ${path}`}>Markdown editor</div>;
    }),
  };
});

vi.mock('../app/components/MarkdownEditor.tsx', async () => {
  const React = await import('react');
  type MockEditorProps = {
    ariaLabel?: string;
    className?: string;
    contentClassName?: string;
    onBlur?: () => void;
    onChange?: (value: string) => void;
    onFocus?: () => void;
    onHeightChange?: (height: number) => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
    placeholder?: string;
    readOnly?: boolean;
    value?: string;
  };

  return {
    MarkdownEditor: React.forwardRef<
      {
        focus: () => void;
      },
      MockEditorProps
    >((props, ref) => {
      const inputRef = React.useRef<HTMLTextAreaElement>(null);
      const { onHeightChange } = props;
      React.useImperativeHandle(ref, () => ({
        focus: () => inputRef.current?.focus(),
      }));
      React.useEffect(() => {
        if (
          onHeightChange &&
          markdownEditorMock.heightReports < markdownEditorMock.heightReportLimit
        ) {
          markdownEditorMock.heightReports += 1;
          onHeightChange(markdownEditorMock.heightByAriaLabel.get(props.ariaLabel ?? '') ?? 100);
        }
      }, [onHeightChange, props.ariaLabel]);
      return (
        <textarea
          aria-label={props.ariaLabel}
          className={props.contentClassName ?? props.className}
          onBlur={props.onBlur}
          onChange={(event) => props.onChange?.(event.currentTarget.value)}
          onDoubleClick={() => onHeightChange?.(200)}
          onFocus={props.onFocus}
          onKeyDown={(event) =>
            props.onKeyDown?.(event as unknown as React.KeyboardEvent<HTMLDivElement>)
          }
          placeholder={props.placeholder}
          readOnly={props.readOnly}
          ref={inputRef}
          value={props.value}
        />
      );
    }),
  };
});

beforeEach(() => {
  resetCodeViewMock();
  markdownEditorMock.flush.mockClear();
  markdownEditorMock.flush.mockResolvedValue(true);
  markdownEditorMock.heightByAriaLabel.clear();
  markdownEditorMock.heightReportLimit = Number.POSITIVE_INFINITY;
  markdownEditorMock.heightReports = 0;
  markdownEditorMock.loadingPaths.clear();
});

const getCodeViewItemVersion = (id: string) =>
  (codeViewMock.lastItems.find((item) => item.id === id) as { version?: number } | undefined)
    ?.version;

const getWalkthroughHeaderNode = (blockId: string) => {
  const index = codeViewMock.lastItems.findIndex(
    (item) => item.id === `${blockId}:walkthrough-header`,
  );
  expect(index).toBeGreaterThanOrEqual(0);
  return codeViewMock.postRenderNodes[index];
};

const createLoadedMarkdownFile = (contents: string, fingerprint: string) => {
  const file = createChangedFileWithPatch(
    'notes.md',
    `diff --git a/notes.md b/notes.md\n@@ -1 +1 @@\n-# Original\n+${contents}`,
  );
  return {
    ...file,
    fingerprint,
    sections: file.sections.map((section) => ({
      ...section,
      loadState: 'ready' as const,
      newFile: {
        contents,
        name: file.path,
      },
      oldFile: {
        contents: '# Original\n',
        name: file.path,
      },
    })),
  };
};

const createAddedMarkdownFile = (contents: string, fingerprint: string) => {
  const file = createLoadedMarkdownFile(contents, fingerprint);
  return {
    ...file,
    sections: file.sections.map((section) => ({ ...section, oldFile: undefined })),
    status: 'added' as const,
  };
};

const editMarkdown = async (container: HTMLElement) => {
  const button = container.querySelector<HTMLButtonElement>(
    '.codiff-file-header button[aria-label="Edit notes.md"]',
  );
  expect(button).not.toBeNull();
  await act(async () => button?.click());
};

const createCombinedFile = (contents: string, fingerprint: string) => {
  const file = createLoadedMarkdownFile(contents, fingerprint);
  const section = file.sections[0]!;
  return {
    ...file,
    sections: [
      {
        ...section,
        id: 'notes.md:commit',
        kind: 'commit' as const,
        newFile: {
          contents: '# Committed\n',
          name: file.path,
        },
        patch: 'diff --git a/notes.md b/notes.md\n@@ -1 +1 @@\n-# Original\n+# Committed\n',
      },
      {
        ...section,
        id: 'notes.md:unstaged',
        kind: 'unstaged' as const,
        oldFile: {
          contents: '# Committed\n',
          name: file.path,
        },
      },
    ],
  } satisfies ChangedFile;
};

test('generated files are collapsed by default and can be explicitly expanded per review', async () => {
  const file = createChangedFile('src/__generated__/api.ts');
  const reviewKey = 'walkthrough:generated-api';
  const blocks: ReadonlyArray<ReviewDiffBlock> = [
    {
      file,
      id: reviewKey,
      reviewIdentity: {
        fingerprint: file.fingerprint,
        key: reviewKey,
      },
    },
  ];
  await using view = await renderReact(<ReviewCodeViewHarness blocks={blocks} files={[]} />);

  await waitFor(() => {
    expect(
      view.container.querySelector('[aria-label="Expand file"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(view.container.querySelector('.codiff-generated-badge')?.textContent).toBe('Generated');
  });
  await view.rerender(
    <ReviewCodeViewHarness
      blocks={blocks}
      expandedReviewKeys={new Set([reviewKey])}
      files={[]}
      itemVersionByKey={{ [reviewKey]: 1 }}
    />,
  );
  await waitFor(() => {
    expect(
      view.container.querySelector('[aria-label="Collapse file"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(view.container.querySelector('.codiff-generated-badge')?.textContent).toBe('Generated');
  });
});

test('explicit generated metadata can keep generated-looking paths expanded', async () => {
  const file = {
    ...createChangedFile('src/__generated__/api.ts'),
    generated: false,
  };
  await using view = await renderReact(<ReviewCodeViewHarness files={[file]} />);

  await waitFor(() => {
    expect(
      view.container.querySelector('[aria-label="Collapse file"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(view.container.querySelector('.codiff-generated-badge')).toBeNull();
  });
});

test.each(['added', 'untracked'] as const)(
  'new %s Markdown opens as a document without change markup',
  async (status) => {
    const file = {
      ...createAddedMarkdownFile('# New document\n', `new-markdown:${status}`),
      status,
    };
    await using view = await renderReact(<ReviewCodeViewHarness files={[file]} />);
    await waitFor(() => {
      expect(view.container.querySelector('[aria-label="Preview notes.md"]')).not.toBeNull();
    });
    expect(view.container.querySelector('.codiff-markdown-diff')).toBeNull();
    expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
    expect(
      view.container.querySelector('.codiff-file-header button[aria-label="Edit notes.md"]'),
    ).not.toBeNull();
  },
);

test('modified Markdown opens as a rendered diff and source anchors navigate to exact old lines', async () => {
  const file = createLoadedMarkdownFile('# Updated\n', 'markdown-source-anchor');
  await using view = await renderReact(<ReviewCodeViewHarness files={[file]} />);
  expect(view.container.querySelector('del')?.textContent).toBe('Original');
  expect(view.container.querySelector('ins')?.textContent).toBe('Updated');
  expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('.codiff-markdown-source-anchor')?.click(),
  );
  await waitFor(() => {
    expect(view.container.querySelector('.codiff-markdown-diff')).toBeNull();
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'diff:notes.md:unstaged',
        lineNumber: 1,
        side: 'deletions',
        type: 'line',
      }),
    );
  });
});

const createPatchOnlyMarkdownFile = (path: string) => {
  const unloaded = createChangedFileWithPatch(
    path,
    `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-Old paragraph.\n+New paragraph.\n`,
  );
  return {
    file: {
      ...unloaded,
      sections: unloaded.sections.map((section) => ({ ...section, loadState: 'ready' as const })),
    },
    onLoadSectionContents: vi.fn(async () => ({
      newFile: { contents: 'New paragraph.\n', name: path },
      oldFile: { contents: 'Old paragraph.\n', name: path },
    })),
  };
};

test('renderMarkdownAs source opens Markdown as a text diff that toggles to the preview and back', async () => {
  const { file, onLoadSectionContents } = createPatchOnlyMarkdownFile('docs/plain.md');
  await using view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onLoadSectionContents={onLoadSectionContents}
      renderMarkdownAs="source"
    />,
  );
  const getButton = (title: 'View as Diff' | 'View as Markdown') =>
    view.container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
  await waitFor(() => expect(getButton('View as Markdown')).not.toBeNull());

  await act(async () => getButton('View as Markdown')?.click());
  await waitFor(() => expect(view.container.querySelector('ins')?.textContent).toBe('New'));

  await act(async () => getButton('View as Diff')?.click());
  await waitFor(() => expect(getButton('View as Markdown')).not.toBeNull());
});

test('Markdown loads both revisions for patch-only reviews before showing rendered changes', async () => {
  const unloaded = createChangedFileWithPatch(
    'docs/lazy.md',
    'diff --git a/docs/lazy.md b/docs/lazy.md\n@@ -1 +1 @@\n-Old paragraph.\n+New paragraph.\n',
  );
  const file = {
    ...unloaded,
    sections: unloaded.sections.map((section) => ({ ...section, loadState: 'ready' as const })),
  };
  const onLoadSectionContents = vi.fn(async () => ({
    newFile: { contents: 'New paragraph.\n', name: file.path },
    oldFile: { contents: 'Old paragraph.\n', name: file.path },
  }));
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onLoadSectionContents={onLoadSectionContents} />,
  );
  await waitFor(() => {
    expect(view.container.querySelector('del')?.textContent).toBe('Old');
    expect(view.container.querySelector('ins')?.textContent).toBe('New');
  });
  expect(onLoadSectionContents).toHaveBeenCalledOnce();
});

test('a failed Markdown load is retried once', async () => {
  const { file, onLoadSectionContents } = createPatchOnlyMarkdownFile('docs/retry.md');
  onLoadSectionContents.mockRejectedValueOnce(new Error('Load failed'));
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onLoadSectionContents={onLoadSectionContents} />,
  );
  await waitFor(() => expect(view.container.querySelector('ins')?.textContent).toBe('New'));
  expect(onLoadSectionContents).toHaveBeenCalledTimes(2);
});

test('a Markdown load that keeps failing is not retried on later renders', async () => {
  const { file, onLoadSectionContents } = createPatchOnlyMarkdownFile('docs/broken.md');
  onLoadSectionContents.mockRejectedValue(new Error('Too large'));
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onLoadSectionContents={onLoadSectionContents} />,
  );
  await waitFor(() => expect(onLoadSectionContents).toHaveBeenCalledTimes(2));
  await view.rerender(
    <ReviewCodeViewHarness files={[file]} onLoadSectionContents={onLoadSectionContents} />,
  );
  expect(onLoadSectionContents).toHaveBeenCalledTimes(2);
});

test('Markdown sections that cannot load are not fetched', async () => {
  const { file, onLoadSectionContents } = createPatchOnlyMarkdownFile('docs/unloadable.md');
  const unloadable = {
    ...file,
    sections: file.sections.map((section) => ({
      ...section,
      summary: { canLoad: false, reason: 'Codiff could not load full file context.' },
    })),
  };
  await using _view = await renderReact(
    <ReviewCodeViewHarness files={[unloadable]} onLoadSectionContents={onLoadSectionContents} />,
  );
  expect(onLoadSectionContents).not.toHaveBeenCalled();
});

test('Markdown outside the rendered viewport waits to load full revisions', async () => {
  const files = ['first.md', 'later.md'].map((path) => {
    const file = createChangedFile(path);
    return {
      ...file,
      sections: file.sections.map((section) => ({ ...section, loadState: 'ready' as const })),
    };
  });
  const laterItemId = `diff:${files[1].sections[0].id}`;
  codeViewMock.unrenderedItemIds.add(laterItemId);
  const onLoadSectionContents = vi.fn(async (file: ChangedFile) => ({
    newFile: { contents: 'New paragraph.\n', name: file.path },
    oldFile: { contents: 'Old paragraph.\n', name: file.path },
  }));
  const props = { files, onLoadSectionContents };
  await using view = await renderReact(<ReviewCodeViewHarness {...props} />);
  await waitFor(() => expect(view.container.querySelector('ins')?.textContent).toBe('New'));
  expect(onLoadSectionContents.mock.calls.map(([file]) => file.path)).toEqual(['first.md']);

  codeViewMock.unrenderedItemIds.delete(laterItemId);
  await view.rerender(
    <ReviewCodeViewHarness {...props} scrollTarget={{ path: 'later.md', request: 1 }} />,
  );
  await waitFor(() => expect(view.container.querySelectorAll('ins')).toHaveLength(2));
  expect(onLoadSectionContents.mock.calls.map(([file]) => file.path)).toEqual([
    'first.md',
    'later.md',
  ]);
});

test('deleted Markdown shows the removed document', async () => {
  const file = createLoadedMarkdownFile('', 'markdown-deleted');
  await using view = await renderReact(
    <ReviewCodeViewHarness
      files={[
        {
          ...file,
          sections: file.sections.map((section) => ({ ...section, newFile: undefined })),
          status: 'deleted',
        },
      ]}
    />,
  );
  expect(view.container.querySelector('.removed h1')?.textContent).toBe('Original');
  expect(view.container.querySelector('.codiff-markdown-after')).toBeNull();
});

test('Markdown line comments remain visible and deep links open their source lines', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-comment');
  const comment = {
    body: 'Please keep this heading.',
    filePath: file.path,
    id: 'markdown-line-comment',
    isReadOnly: true,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const props = { comments: [comment], files: [file] };
  await using view = await renderReact(<ReviewCodeViewHarness {...props} />);
  expect(view.container.querySelector('.codiff-markdown-diff')).not.toBeNull();
  expect(view.container.textContent).toContain(comment.body);
  await view.rerender(
    <ReviewCodeViewHarness {...props} scrollTarget={{ commentId: comment.id, request: 1 }} />,
  );
  await waitFor(() => {
    expect(view.container.querySelector('.codiff-markdown-diff')).toBeNull();
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ lineNumber: 1, side: 'additions', type: 'line' }),
    );
  });
});

test('Markdown search opens source to reveal the matching line', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-search');
  await using view = await renderReact(
    <ReviewCodeViewHarness
      activeSearchMatch={{
        filePath: file.path,
        itemId: `diff:${file.sections[0].id}`,
        lineNumber: 1,
        side: 'deletions',
      }}
      files={[file]}
      searchQuery="Original"
    />,
  );
  await waitFor(() => {
    expect(view.container.querySelector('.codiff-markdown-diff')).toBeNull();
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ lineNumber: 1, side: 'deletions', type: 'line' }),
    );
  });
});

test('hunk navigation visits rendered Markdown changes', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-hunks');
  const getRect = HTMLElement.prototype.getBoundingClientRect;
  using _geometry = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-markdown-change')
        ? new DOMRect(0, 300, 900, 100)
        : getRect.call(this);
    });
  await using view = await renderReact(<ReviewCodeViewHarness files={[file]} />);
  codeViewMock.scrollTo.mockClear();
  await view.rerender(
    <ReviewCodeViewHarness files={[file]} hunkNavigation={{ direction: 1, request: 1 }} />,
  );
  expect(codeViewMock.scrollTo).toHaveBeenLastCalledWith(
    expect.objectContaining({ position: expect.any(Number), type: 'position' }),
  );
});

test('later edits to a newly added Markdown file are still shown as diffs', async () => {
  const file = { ...createCombinedFile('# Updated\n', 'new-with-edits'), status: 'added' as const };
  const firstSection = { ...file.sections[0]!, oldFile: undefined };
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[{ ...file, sections: [firstSection, file.sections[1]!] }]} />,
  );
  expect(view.container.querySelectorAll('.codiff-markdown-diff')).toHaveLength(1);
  expect(view.container.querySelector('[aria-label="Preview notes.md"]')).not.toBeNull();
});

test('finishing explicit Markdown editing flushes and returns to rendered changes', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-finish');
  const onRefreshMarkdown = vi.fn(async () => true);
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onRefreshMarkdown={onRefreshMarkdown} />,
  );
  expect(view.container.querySelector('.codiff-markdown-review-actions')).toBeNull();
  expect(
    view.container.querySelector('.codiff-file-header button[aria-label="Edit notes.md"]')
      ?.textContent,
  ).toBe('Edit');
  await editMarkdown(view.container);
  const done = view.container.querySelector<HTMLButtonElement>(
    '.codiff-file-header button[aria-label="Done editing notes.md"]',
  );
  expect(done?.textContent).toBe('Done');
  expect(view.container.querySelector('.codiff-markdown-preview button')).toBeNull();
  await act(async () => done?.click());
  expect(markdownEditorMock.flush).toHaveBeenCalledOnce();
  expect(onRefreshMarkdown).toHaveBeenCalledWith(file, file.sections[0]);
  expect(view.container.querySelector('.codiff-markdown-diff')).not.toBeNull();
  expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
});

test('a failed Markdown flush keeps the editor open and skips refreshing', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-flush-failure');
  const onRefreshMarkdown = vi.fn(async () => true);
  markdownEditorMock.flush.mockResolvedValue(false);
  await using view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onRefreshMarkdown={onRefreshMarkdown} />,
  );
  await editMarkdown(view.container);
  const done = view.container.querySelector<HTMLButtonElement>(
    '.codiff-file-header button[aria-label="Done editing notes.md"]',
  );
  await act(async () => done?.click());
  expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).not.toBeNull();
  expect(onRefreshMarkdown).not.toHaveBeenCalled();
});

test('changing renderMarkdownAs keeps Markdown that is being edited open', async () => {
  const file = createLoadedMarkdownFile('# Changed\n', 'markdown-edit-render-as');
  await using view = await renderReact(<ReviewCodeViewHarness files={[file]} />);
  await editMarkdown(view.container);
  expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).not.toBeNull();

  await view.rerender(<ReviewCodeViewHarness files={[file]} renderMarkdownAs="source" />);
  expect(view.container.querySelector('[aria-label="Edit notes.md"]:not(button)')).not.toBeNull();
});

test('switching edited Markdown back to a diff flushes and refreshes it first', async () => {
  const order: Array<string> = [];
  const initialFile = createLoadedMarkdownFile('# Edited\n', 'notes.md:initial');
  const refreshedFile = {
    ...createLoadedMarkdownFile('# Saved\n', 'notes.md:refreshed'),
  };

  markdownEditorMock.flush.mockImplementation(async () => {
    order.push('flush');
    return true;
  });

  function Harness() {
    const [file, setFile] = useState(initialFile);
    return (
      <ReviewCodeViewHarness
        files={[file]}
        onRefreshMarkdown={async () => {
          order.push('refresh');
          setFile(refreshedFile);
          return true;
        }}
      />
    );
  }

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
    root.render(<Harness />);
  });
  await editMarkdown(container);
  expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).not.toBeNull();
  const diffButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    ({ textContent }) => textContent === 'View as Diff',
  );
  expect(diffButton).not.toBeUndefined();
  expect(diffButton?.classList.contains('codiff-button')).toBe(true);
  await act(async () => {
    diffButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
  });
  expect(order).toEqual(['flush', 'refresh']);
  expect(JSON.stringify(codeViewMock.lastItems)).toContain('# Saved');
});

test('combined branch Markdown edits only the final working-tree section', async () => {
  const order: Array<string> = [];
  const initialFile = createCombinedFile('# Edited\n', 'notes.md:combined-initial');
  const refreshedFile = createCombinedFile('# Saved\n', 'notes.md:combined-refreshed');
  const combinedSource = {
    baseRef: 'base123',
    headRef: 'head123',
    ref: 'main',
    type: 'branch-working-tree',
  } satisfies ReviewSource;

  markdownEditorMock.flush.mockImplementation(async () => {
    order.push('flush');
    return true;
  });

  function Harness() {
    const [file, setFile] = useState(initialFile);
    return (
      <ReviewCodeViewHarness
        files={[file]}
        onRefreshMarkdown={async () => {
          order.push('refresh');
          setFile(refreshedFile);
          return true;
        }}
        source={combinedSource}
      />
    );
  }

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
    root.render(<Harness />);
  });
  await editMarkdown(container);
  expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).not.toBeNull();
  const diffButton = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .filter(({ textContent }) => textContent === 'View as Diff')
    .at(-1);
  expect(diffButton).not.toBeUndefined();
  await act(async () => {
    diffButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => {
    expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
  });
  expect(order).toEqual(['flush', 'refresh']);
  expect(JSON.stringify(codeViewMock.lastItems)).toContain('# Saved');
});

test('combined branch-only Markdown sections remain read-only', async () => {
  const loadedFile = createLoadedMarkdownFile('# Committed\n', 'notes.md:commit-only');
  const file = {
    ...loadedFile,
    sections: loadedFile.sections.map((section) => ({
      ...section,
      id: 'notes.md:commit',
      kind: 'commit' as const,
    })),
  } satisfies ChangedFile;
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
    root.render(
      <ReviewCodeViewHarness
        files={[file]}
        source={{
          baseRef: 'base123',
          headRef: 'head123',
          ref: 'main',
          type: 'branch-working-tree',
        }}
      />,
    );
  });
  expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
  expect(container.querySelector('[aria-label="Changes to notes.md"]')).not.toBeNull();
  expect(container.querySelector('.codiff-markdown-review-actions')).toBeNull();
  expect(
    container.querySelector('.codiff-file-header button[aria-label="Edit notes.md"]'),
  ).toBeNull();
  expect(container.querySelector('[aria-label="Edit notes.md"]:not(button)')).toBeNull();
});

test('read-only Markdown previews render additions and deletions', async () => {
  const sectionId = 'README.md:unstaged';
  const file = {
    fingerprint: 'markdown-preview-added-lines',
    path: 'README.md',
    sections: [
      {
        binary: false,
        id: sectionId,
        kind: 'unstaged',
        loadState: 'ready',
        newFile: {
          contents: '# Title\n\nNew paragraph.\n',
          name: 'README.md',
        },
        oldFile: {
          contents: '# Title\n\nOld paragraph.\n',
          name: 'README.md',
        },
        patch: '',
      },
    ],
    status: 'modified',
  } satisfies ChangedFile;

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
    root.render(
      <ReviewCodeViewHarness
        files={[file]}
        initialMarkdownPreviewSectionIds={new Set([sectionId])}
        isReadOnly
      />,
    );
  });
  expect(container.querySelector('[aria-label="Changes to README.md"]')).not.toBeNull();
  expect(container.querySelector('del')?.textContent).toBe('Old');
  expect(container.querySelector('ins')?.textContent).toBe('New');
  expect(container.querySelector('.codiff-markdown-review-actions')).toBeNull();
});

test('scroll selection updates reuse the diff items and annotations', async () => {
  const firstFile = createChangedFile('src/first.ts');
  const secondFile = createChangedFile('README.md');
  const props = {
    collapsed: new Set<string>(),
    comments: [],
    files: [firstFile, secondFile],
    forceExpandedPaths: new Set<string>(),
    itemVersionByKey: {},
    viewed: {},
    walkthroughNotes: new Map(),
  };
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
    root.render(<ReviewCodeViewHarness {...props} selectedPath={firstFile.path} />);
  });
  const firstItems = codeViewMock.lastItems;
  expect(codeViewMock.postRenderNodes[0]?.classList.contains('codiff-selected-item')).toBe(true);
  expect(codeViewMock.postRenderNodes[1]?.classList.contains('codiff-selected-item')).toBe(false);
  await act(async () => {
    root?.render(<ReviewCodeViewHarness {...props} selectedPath={secondFile.path} />);
  });
  expect(codeViewMock.lastItems).toBe(firstItems);
  expect(codeViewMock.postRenderNodes[0]?.classList.contains('codiff-selected-item')).toBe(false);
  expect(codeViewMock.postRenderNodes[1]?.classList.contains('codiff-selected-item')).toBe(true);
});

test('walkthrough stop selection updates do not publish new header item versions', async () => {
  const firstFile = createChangedFile('src/first.ts');
  const secondFile = createChangedFile('src/second.ts');
  const blocks = (currentIndex: number): ReadonlyArray<ReviewDiffBlock> => [
    {
      file: firstFile,
      header: <div>Stop one</div>,
      headerSelected: currentIndex === 0,
      id: 'walkthrough:s1',
      itemIdPrefix: 'walkthrough:s1',
    },
    {
      file: secondFile,
      header: <div>Stop two</div>,
      headerSelected: currentIndex === 1,
      id: 'walkthrough:s2',
      itemIdPrefix: 'walkthrough:s2',
    },
  ];
  await using view = await renderReact(<ReviewCodeViewHarness blocks={blocks(0)} files={[]} />);

  const firstVersions = codeViewMock.lastItems.map((item) => item.version);
  expect(
    getWalkthroughHeaderNode('walkthrough:s1')?.classList.contains('codiff-selected-item'),
  ).toBe(true);
  expect(
    getWalkthroughHeaderNode('walkthrough:s2')?.classList.contains('codiff-selected-item'),
  ).toBe(false);
  await view.rerender(<ReviewCodeViewHarness blocks={blocks(1)} files={[]} />);
  expect(codeViewMock.lastItems.map((item) => item.version)).toEqual(firstVersions);
  expect(
    getWalkthroughHeaderNode('walkthrough:s1')?.classList.contains('codiff-selected-item'),
  ).toBe(false);
  expect(
    getWalkthroughHeaderNode('walkthrough:s2')?.classList.contains('codiff-selected-item'),
  ).toBe(true);
});

test('walkthrough header chrome does not leak inline styles onto reused diff nodes', async () => {
  const file = createChangedFile('src/reused.ts');
  const headerBlock: ReviewDiffBlock = {
    file,
    header: <div>Header</div>,
    id: 'walkthrough-stop',
  };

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
    root.render(<ReviewCodeViewHarness blocks={[headerBlock]} files={[file]} />);
  });
  expect(
    codeViewMock.postRenderNodes[0]?.classList.contains('codiff-walkthrough-header-item'),
  ).toBe(true);
  await act(async () => {
    root?.render(<ReviewCodeViewHarness files={[file]} />);
  });
  const reusedNode = codeViewMock.postRenderNodes[0];
  expect(reusedNode?.classList.contains('codiff-walkthrough-header-item')).toBe(false);
  expect(container.textContent).not.toContain('Header');
  expect(container.querySelector('.codiff-file-header')).not.toBeNull();
});

test('header-only walkthrough blocks render and can be scroll targets', async () => {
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
    root.render(
      <ReviewCodeViewHarness
        blocks={[
          {
            header: <div>Missing stop</div>,
            id: 'walkthrough:s1:missing',
            selected: true,
          },
        ]}
        files={[]}
        scrollTarget={{ blockId: 'walkthrough:s1:missing', request: 1 }}
      />,
    );
  });
  expect(container.textContent).toContain('Missing stop');
  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'walkthrough:s1:missing:walkthrough-header',
        type: 'item',
      }),
    );
  });
});

test('focused walkthrough blocks render only global comments visible in the focused patch', async () => {
  const file = createChangedFileWithPatch(
    'src/commented.ts',
    'diff --git a/src/commented.ts b/src/commented.ts\n@@ -1 +1 @@\n-old\n+focused\n',
  );
  const visibleComment = {
    body: 'Visible focused comment.',
    filePath: file.path,
    id: 'visible-comment',
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const offHunkComment = {
    ...visibleComment,
    body: 'Off-hunk comment should stay out.',
    id: 'off-hunk-comment',
    lineNumber: 20,
  } satisfies ReviewComment;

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
    root.render(
      <ReviewCodeViewHarness
        blocks={[{ file, id: 'walkthrough:s1:0', itemIdPrefix: 'walkthrough:s1:0' }]}
        comments={[visibleComment, offHunkComment]}
        files={[file]}
      />,
    );
  });
  const textareas = [...container.querySelectorAll<HTMLTextAreaElement>('textarea')];
  expect(textareas.map((textarea) => textarea.value)).toEqual([visibleComment.body]);
});

test('focused walkthrough blocks keep cross-side comments when their rendered anchor is visible', async () => {
  const file = createChangedFileWithPatch(
    'src/ranged-comment.ts',
    'diff --git a/src/ranged-comment.ts b/src/ranged-comment.ts\n@@ -8,3 +8,3 @@\n context\n-old\n+new\n trailing context\n',
  );
  const rangedComment = {
    body: 'Cross-side comment.',
    filePath: file.path,
    id: 'cross-side-comment',
    lineNumber: 10,
    sectionId: file.sections[0].id,
    side: 'additions',
    startLineNumber: 7,
    startSide: 'deletions',
  } satisfies ReviewComment;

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
    root.render(
      <ReviewCodeViewHarness
        blocks={[{ file, id: 'walkthrough:s1:0', itemIdPrefix: 'walkthrough:s1:0' }]}
        comments={[rangedComment]}
        files={[file]}
      />,
    );
  });
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
  expect(textarea?.value).toBe(rangedComment.body);
});

test('focused walkthrough blocks resolve active search matches to rendered item ids', async () => {
  const file = createChangedFileWithPatch(
    'src/search.ts',
    'diff --git a/src/search.ts b/src/search.ts\n@@ -1 +1 @@\n-old\n+needle\n',
  );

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
    root.render(
      <ReviewCodeViewHarness
        activeSearchMatch={{
          filePath: file.path,
          itemId: `diff:${file.sections[0].id}`,
          lineNumber: 1,
          side: 'additions',
        }}
        blocks={[{ file, id: 'walkthrough:s1:0', itemIdPrefix: 'walkthrough:s1:0' }]}
        files={[file]}
      />,
    );
  });
  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `walkthrough:s1:0:diff:${file.sections[0].id}`,
        lineNumber: 1,
        side: 'additions',
        type: 'line',
      }),
    );
  });
});

test('focused walkthrough blocks keep the scroll position when a comment opens during search', async () => {
  const file = createChangedFileWithPatch(
    'src/search.ts',
    'diff --git a/src/search.ts b/src/search.ts\n@@ -1,2 +1,2 @@\n-old\n-other\n+needle\n+other2\n',
  );
  const activeSearchMatch = {
    filePath: file.path,
    itemId: `diff:${file.sections[0].id}`,
    lineNumber: 1,
    side: 'additions',
  } as const;
  const blocks: ReadonlyArray<ReviewDiffBlock> = [
    { file, id: 'walkthrough:s1:0', itemIdPrefix: 'walkthrough:s1:0' },
  ];
  const comment = {
    body: '',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 2,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;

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
    root.render(
      <ReviewCodeViewHarness
        activeSearchMatch={activeSearchMatch}
        blocks={blocks}
        comments={[]}
        files={[file]}
      />,
    );
  });
  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ lineNumber: 1, type: 'line' }),
    );
  });
  codeViewMock.scrollTo.mockClear();

  await act(async () => {
    root?.render(
      <ReviewCodeViewHarness
        activeSearchMatch={activeSearchMatch}
        blocks={blocks}
        comments={[comment]}
        files={[file]}
      />,
    );
  });

  expect(container.querySelector('textarea')).not.toBeNull();
  expect(codeViewMock.scrollTo).not.toHaveBeenCalledWith(
    expect.objectContaining({ lineNumber: 1, type: 'line' }),
  );
});

test('review comment drafts resync clean external updates and reset on comment switch', async () => {
  const file = createChangedFile('src/draft.ts');
  const baseComment = {
    body: 'Original body',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const onUpdateComment = vi.fn();

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;
  const renderComment = (comment: ReviewComment) =>
    root?.render(
      <ReviewCodeViewHarness
        comments={[comment]}
        files={[file]}
        focusCommentId={comment.id}
        onUpdateComment={onUpdateComment}
      />,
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
    renderComment(baseComment);
  });
  const textarea = () => container.querySelector<HTMLTextAreaElement>('textarea')!;
  expect(textarea().value).toBe('Original body');
  await act(async () => {
    renderComment({ ...baseComment, body: 'Clean external body' });
  });
  expect(textarea().value).toBe('Clean external body');
  await setInputValue(textarea(), 'Unsaved local draft');
  expect(textarea().value).toBe('Unsaved local draft');
  await act(async () => {
    renderComment({ ...baseComment, body: 'Ignored while dirty' });
  });
  expect(textarea().value).toBe('Unsaved local draft');
  await act(async () => {
    renderComment({
      ...baseComment,
      body: 'Second comment body',
      id: 'comment-2',
    });
  });
  expect(textarea().value).toBe('Second comment body');
});

test('a collapsed bot comment keeps the human reply in its thread visible', async () => {
  const file = createChangedFile('src/review.ts');
  const note = {
    filePath: file.path,
    isReadOnly: true,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
    threadId: 'conversation',
  } as const;
  const comments = [
    { ...note, author: { isBot: true, login: 'ci' }, body: 'Automated message', id: 'github:1' },
    { ...note, author: { login: 'robotics-dev' }, body: 'Human reply', id: 'github:2' },
  ];
  await using view = await renderReact(
    <ReviewCodeViewHarness comments={comments} files={[file]} supportsReviewCommentActions />,
  );
  await waitFor(() => expect(view.container.textContent).toContain('Human reply'));
  expect(view.container.textContent).not.toContain('Automated message');
  const toggle = view.container.querySelector<HTMLButtonElement>('.bot-comments-toggle')!;
  expect(toggle.textContent).toBe('1 bot comment');
  await act(async () => toggle.click());
  await waitFor(() => expect(view.container.textContent).toContain('Automated message'));
});

test('read-only review comments render safe details blocks', async () => {
  const file = createChangedFile('src/review.ts');
  const comment = {
    author: { login: 'ai-reviewer', name: 'AI Code Reviewer' },
    body: '<details>\n<summary>Review rationale</summary>\n\nThis branch needs attention.\n\n</details>',
    filePath: file.path,
    id: 'comment-details',
    isReadOnly: true,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;

  await using view = await renderReact(
    <ReviewCodeViewHarness comments={[comment]} files={[file]} supportsReviewCommentActions />,
  );

  await waitFor(() => {
    expect(view.container.querySelector('.review-comment-thread details')).not.toBeNull();
  });
  const details = view.container.querySelector<HTMLDetailsElement>(
    '.review-comment-thread details',
  );
  expect(details?.open).toBe(false);
  expect(details?.querySelector('summary')?.textContent).toBe('Review rationale');
  expect(view.container.textContent).toContain('AI Code Reviewer');
});

test('resolved review threads collapse inline, expand when focused, and can be reopened', async () => {
  const file = createChangedFile('src/resolved.ts');
  const comments = [
    {
      author: { login: 'reviewer' },
      body: 'Please keep this explicit.',
      canResolveThread: true,
      filePath: file.path,
      id: 'gitlab:99',
      isReadOnly: true,
      isThreadResolved: true,
      lineNumber: 1,
      sectionId: file.sections[0].id,
      side: 'additions',
      threadId: 'discussion-1',
    },
    {
      author: { login: 'author' },
      body: 'Resolved in the latest update.',
      canResolveThread: true,
      filePath: file.path,
      id: 'gitlab:103',
      isReadOnly: true,
      isThreadResolved: true,
      lineNumber: 1,
      sectionId: file.sections[0].id,
      side: 'additions',
      threadId: 'discussion-1',
    },
  ] satisfies ReadonlyArray<ReviewComment>;
  let finishResolve: (() => void) | null = null;
  const onResolveThread = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishResolve = resolve;
      }),
  );
  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={comments}
      files={[file]}
      onResolveThread={onResolveThread}
      supportsReviewCommentActions
    />,
  );

  const toggle = () => view.container.querySelector<HTMLButtonElement>('.resolved-thread-toggle');
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(toggle()?.textContent).toContain('Resolved conversation');
  expect(toggle()?.textContent).toContain('2 comments');
  expect(toggle()?.querySelectorAll('svg')).toHaveLength(1);
  expect(view.container.textContent).not.toContain('Please keep this explicit.');

  await act(async () => toggle()?.click());
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(view.container.textContent).toContain('Please keep this explicit.');

  await view.rerender(
    <ReviewCodeViewHarness
      comments={comments}
      files={[file]}
      focusCommentId="gitlab:103"
      focusCommentRequest={1}
      onResolveThread={onResolveThread}
      supportsReviewCommentActions
    />,
  );
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');

  const reopen = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Reopen',
  );
  await act(async () => reopen?.click());
  expect(onResolveThread).toHaveBeenCalledWith('discussion-1', false);
  const pending = view.container.querySelector<HTMLButtonElement>(
    '.review-comment-thread-footer button',
  );
  expect(pending?.textContent).toBe('Reopen');
  expect(pending?.disabled).toBe(true);
  expect(view.container.querySelector('.resolved-thread-toggle')).toBeNull();
  expect(view.container.textContent).toContain('Please keep this explicit.');
  expect(
    [...view.container.querySelectorAll<HTMLButtonElement>('button')].some(
      (button) => button.textContent === 'Reply',
    ),
  ).toBe(false);

  await act(async () => finishResolve?.());
  expect(
    [...view.container.querySelectorAll<HTMLButtonElement>('button')].some(
      (button) => button.textContent === 'Reply',
    ),
  ).toBe(true);
});

test('resolving an open review thread collapses it in place', async () => {
  const file = createChangedFile('src/open-thread.ts');
  const comment = {
    author: { login: 'reviewer' },
    body: 'Please keep this explicit.',
    canResolveThread: true,
    filePath: file.path,
    id: 'gitlab:99',
    isReadOnly: true,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
    threadId: 'discussion-1',
  } satisfies ReviewComment;
  let finishResolve: (() => void) | null = null;
  const onResolveThread = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishResolve = resolve;
      }),
  );
  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={[comment]}
      files={[file]}
      onResolveThread={onResolveThread}
      supportsReviewCommentActions
    />,
  );

  const resolve = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Resolve',
  );
  await act(async () => resolve?.click());

  expect(onResolveThread).toHaveBeenCalledWith('discussion-1', true);
  const disclosure = view.container.querySelector<HTMLButtonElement>('.resolved-thread-toggle');
  expect(disclosure?.disabled).toBe(true);
  expect(disclosure?.textContent).toMatch(/^Resolved conversation/);
  expect(
    view.container
      .querySelector<HTMLButtonElement>('.resolved-thread-toggle')
      ?.getAttribute('aria-expanded'),
  ).toBe('false');
  expect(view.container.textContent).not.toContain('Please keep this explicit.');

  await act(async () => finishResolve?.());
  expect(disclosure?.disabled).toBe(false);
});

test('comment scroll targets navigate directly to their diff annotation', async () => {
  const file = createChangedFile('src/deep-link.ts');
  const comment = {
    author: { login: 'reviewer' },
    body: 'Linked review comment.',
    filePath: file.path,
    id: 'gitlab:99',
    isReadOnly: true,
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
    threadId: 'discussion-1',
  } satisfies ReviewComment;

  await using _view = await renderReact(
    <ReviewCodeViewHarness
      comments={[comment]}
      files={[file]}
      scrollTarget={{ commentId: comment.id, request: 1 }}
    />,
  );

  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `diff:${file.sections[0].id}`,
        lineNumber: 1,
        side: 'additions',
        type: 'line',
      }),
    );
  });
});

test('walkthrough hunk viewed state is keyed independently from file path', async () => {
  const filePath = 'src/shared.ts';
  const firstFile = {
    ...createChangedFile(filePath),
    fingerprint: 'first-hunk',
  };
  const secondFile = {
    ...createChangedFile(filePath),
    fingerprint: 'second-hunk',
  };
  const firstIdentity = {
    fingerprint: firstFile.fingerprint,
    key: 'walkthrough:s1:h1',
  };
  const secondIdentity = {
    fingerprint: secondFile.fingerprint,
    key: 'walkthrough:s2:h2',
  };

  function Harness() {
    const [viewed, setViewed] = useState<Record<string, string>>({});
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
    const [itemVersionByKey, setItemVersionByKey] = useState<Record<string, number>>({});
    const toggleViewed = (
      _file: ChangedFile,
      isViewed: boolean,
      reviewIdentity: ReviewIdentity,
    ) => {
      setViewed((current) => updateReviewIdentityViewed(current, reviewIdentity, isViewed));
      setCollapsed((current) => updateReviewIdentityCollapsed(current, reviewIdentity, isViewed));
      setItemVersionByKey((current) => ({
        ...current,
        [reviewIdentity.key]: (current[reviewIdentity.key] ?? 0) + 1,
      }));
    };
    return (
      <>
        <ReviewCodeViewHarness
          collapsed={collapsed}
          files={[firstFile]}
          itemVersionByKey={itemVersionByKey}
          onToggleViewed={toggleViewed}
          reviewIdentityByPath={new Map([[filePath, firstIdentity]])}
          viewed={viewed}
        />
        <ReviewCodeViewHarness
          collapsed={collapsed}
          files={[secondFile]}
          itemVersionByKey={itemVersionByKey}
          onToggleViewed={toggleViewed}
          reviewIdentityByPath={new Map([[filePath, secondIdentity]])}
          viewed={viewed}
        />
      </>
    );
  }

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
    root.render(<Harness />);
  });
  const viewedButtons = () => [
    ...container.querySelectorAll<HTMLButtonElement>('.codiff-viewed-button'),
  ];
  expect(viewedButtons()).toHaveLength(2);
  await act(async () => {
    viewedButtons()[0].click();
  });
  await waitFor(() => {
    expect(viewedButtons()[0].getAttribute('aria-pressed')).toBe('true');
    expect(viewedButtons()[1].getAttribute('aria-pressed')).toBe('false');
  });
});

test('read-only walkthroughs can opt into the viewed control', async () => {
  const file = createChangedFile('src/shared.ts');
  const onToggleViewed = vi.fn();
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
    root.render(
      <ReviewCodeViewHarness
        allowViewedToggle
        files={[file]}
        isReadOnly
        onToggleViewed={onToggleViewed}
      />,
    );
  });
  const viewedButton = container.querySelector<HTMLButtonElement>('.codiff-viewed-button');
  expect(viewedButton).not.toBeNull();
  expect([...container.querySelectorAll('.codiff-button')]).toEqual([viewedButton]);
  await act(async () => {
    viewedButton?.click();
  });
  expect(onToggleViewed).toHaveBeenCalledOnce();
});

test.each([
  [1, { align: 'center', lineNumber: 1, side: 'additions', type: 'line' }],
  [400, { type: 'item' }],
] as const)(
  'a finding on line %i scrolls to the diff line or falls back to the file',
  async (lineNumber, target) => {
    const path = 'src/second.ts';
    await using _view = await renderReact(
      <ReviewCodeViewHarness
        files={[createChangedFile('src/first.ts'), createChangedFile(path)]}
        scrollTarget={{ lineNumber, path, request: 1 }}
        selectedPath={path}
      />,
    );
    await waitFor(() =>
      expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ ...target, id: 'diff:src/second.ts:unstaged' }),
      ),
    );
    if (target.type === 'line') {
      expect(codeViewMock.setSelectedLines).toHaveBeenCalledWith({
        id: 'diff:src/second.ts:unstaged',
        range: { end: lineNumber, endSide: target.side, side: target.side, start: lineNumber },
      });
    } else {
      expect(codeViewMock.setSelectedLines).not.toHaveBeenCalled();
    }
  },
);

test('reload scroll target is retried until the selected item renders', async () => {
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
    root.render(
      <ReviewCodeViewHarness
        files={[createChangedFile('src/first.ts'), createChangedFile('src/second.ts')]}
        scrollTarget={{ path: 'src/second.ts', request: 1 }}
        selectedPath="src/second.ts"
      />,
    );
  });
  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(1);
  });
  expect(codeViewMock.scrollTo).toHaveBeenLastCalledWith(
    expect.objectContaining({
      behavior: 'instant',
      id: 'diff:src/second.ts:unstaged',
      type: 'item',
    }),
  );
});

test('scroll targets issue one command per request even before render visibility catches up', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;
  const scrollTarget = {
    behavior: 'smooth' as const,
    path: 'src/second.ts',
    request: 1,
  };

  const renderView = () => (
    <ReviewCodeViewHarness
      files={[createChangedFile('src/first.ts'), createChangedFile('src/second.ts')]}
      scrollTarget={scrollTarget}
    />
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
    root.render(renderView());
  });
  await waitFor(() => {
    expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(1);
  });
  await act(async () => {
    root?.render(renderView());
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(1);
});

test('hunk navigation skips stale requests when the review view remounts', async () => {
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
    root.render(
      <ReviewCodeViewHarness
        diffStyle="unified"
        files={[createChangedFile('src/first.ts')]}
        hunkNavigation={{ direction: 1, request: 1 }}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(codeViewMock.scrollTo).not.toHaveBeenCalled();
  await act(async () => {
    root?.render(
      <ReviewCodeViewHarness
        diffStyle="unified"
        files={[createChangedFile('src/first.ts')]}
        hunkNavigation={{ direction: 1, request: 2 }}
      />,
    );
  });
  expect(codeViewMock.scrollTo).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'diff:src/first.ts:unstaged',
      lineNumber: 1,
      side: 'additions',
      type: 'line',
    }),
  );
});

test('hunk navigation skips pull request description source context', async () => {
  const source = {
    description: '## Intent\n\nOrient the reviewer before the diff.',
    number: 12,
    provider: 'github',
    title: 'Review source context',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } satisfies ReviewSource;
  const file = createChangedFile('src/first.ts');
  await using app = await renderReact(
    <ReviewCodeViewHarness
      diffStyle="unified"
      files={[file]}
      hunkNavigation={{ direction: 1, request: 1 }}
      source={source}
    />,
  );

  codeViewMock.scrollTo.mockClear();
  await app.rerender(
    <ReviewCodeViewHarness
      diffStyle="unified"
      files={[file]}
      hunkNavigation={{ direction: 1, request: 2 }}
      source={source}
    />,
  );
  const target = codeViewMock.scrollTo.mock.lastCall?.[0];
  expect(target?.id).toBe('diff:src/first.ts:unstaged');
  expect(target).toEqual(
    expect.objectContaining({
      lineNumber: 1,
      side: 'additions',
      type: 'line',
    }),
  );
});

test('markdown preview files survive layout updates in the real virtualized renderer', async () => {
  await preloadHighlighter(getHighlighterOptions('text', workerHighlighterOptions));
  const file = createLoadedMarkdownFile('# Readme\n', 'markdown-layout');
  await using app = await renderReact(<ReviewCodeViewHarness files={[file]} />);
  const root = document.createElement('div');
  root.className = 'code-view';
  document.body.append(root);
  const viewer = new CodeView<unknown>({
    ...workerHighlighterOptions,
    disableErrorHandling: true,
    theme: 'Dunkel',
    themeType: 'dark',
  });
  try {
    viewer.setup(root);
    viewer.setItems(codeViewMock.lastItems);
    viewer.render(true);
    expect(viewer.getRenderedItems()).toHaveLength(1);
    await app.rerender(<ReviewCodeViewHarness collapsed={new Set([file.path])} files={[file]} />);
    expect(codeViewMock.lastItems[0]?.collapsed).toBe(true);
    viewer.setItems(codeViewMock.lastItems);
    expect(() => viewer.render(true)).not.toThrow();
    expect(viewer.getRenderedItems()).toHaveLength(1);
    await app.rerender(<ReviewCodeViewHarness files={[file]} />);
    viewer.setItems(codeViewMock.lastItems);
    expect(() => viewer.render(true)).not.toThrow();

    const updatedFile = createLoadedMarkdownFile('# Updated readme\n', 'markdown-updated');
    await app.rerender(<ReviewCodeViewHarness files={[updatedFile]} />);
    expect(codeViewMock.lastItems[0]?.annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metadata: expect.objectContaining({ contents: '# Updated readme\n' }),
        }),
      ]),
    );
    viewer.setItems(codeViewMock.lastItems);
    expect(() => viewer.render(true)).not.toThrow();
    expect(viewer.getRenderedItems()).toHaveLength(1);
  } finally {
    viewer.cleanUp();
    root.remove();
  }
});

test('read-only markdown previews trigger CodeView layout remeasurement after height change', async () => {
  const markdownFile = createAddedMarkdownFile(
    '![diagram](https://example.com/diagram.png)\n',
    'markdown-image-layout',
  );
  const markdownSectionId = 'notes.md:unstaged';
  const source = {
    description: '![flow](https://example.com/flow.png)',
    number: 12,
    provider: 'github',
    title: 'Images in source context',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/12',
  } satisfies ReviewSource;
  await using app = await renderReact(
    <ReviewCodeViewHarness
      files={[markdownFile]}
      initialMarkdownPreviewSectionIds={new Set([markdownSectionId])}
      isReadOnly
      source={source}
    />,
  );

  const markdownItemId = `diff:${markdownSectionId}`;
  const initialMarkdownVersion = getCodeViewItemVersion(markdownItemId);
  const markdownPreview = app.container.querySelector<HTMLElement>(
    '[aria-label="Preview notes.md"]',
  );
  // The source description renders in CodeView's header region, where height
  // changes are observed by the viewer directly instead of item versions.
  const sourceDescription = app.container.querySelector<HTMLElement>(
    '[data-diffs-code-view-header] [aria-label="Preview source description"]',
  );
  expect(markdownPreview).not.toBeNull();
  expect(sourceDescription).not.toBeNull();
  expect(
    sourceDescription?.closest('[data-diffs-code-view-header]')?.closest('[slot="header-custom"]'),
  ).toBeNull();
  await act(async () => {
    markdownPreview?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
  await waitFor(() => {
    expect(getCodeViewItemVersion(markdownItemId)).not.toBe(initialMarkdownVersion);
  });
  const measuredVersion = getCodeViewItemVersion(markdownItemId);
  await act(async () => {
    markdownPreview?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
  expect(getCodeViewItemVersion(markdownItemId)).toBe(measuredVersion);
});

test('recycled Markdown previews retain their measured height during layout-only updates', async () => {
  await preloadHighlighter(getHighlighterOptions('text', workerHighlighterOptions));
  const file = createAddedMarkdownFile('# Long document\n', 'markdown-recycling');
  const props = {
    files: [file],
    initialMarkdownPreviewSectionIds: new Set(['notes.md:unstaged']),
    isReadOnly: true,
  };
  await using app = await renderReact(<ReviewCodeViewHarness {...props} />);

  // jsdom has no layout. Supply the browser measurement of a tall annotation,
  // but use Pierre's real renderer and height cache throughout this test.
  const getRect = HTMLElement.prototype.getBoundingClientRect;
  using _geometry = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-line-annotation')) {
        return new DOMRect(0, 0, 900, 5000);
      }
      return this.hasAttribute('data-line') ? new DOMRect(0, 0, 900, 20) : getRect.call(this);
    });
  const container = document.createElement('div');
  container.className = 'code-view';
  document.body.append(container);
  const viewer = new CodeView<unknown>({
    ...workerHighlighterOptions,
    disableErrorHandling: true,
    renderAnnotation: () => document.createElement('div'),
    theme: 'Dunkel',
    themeType: 'dark',
  });
  try {
    viewer.setup(container);
    viewer.setItems(codeViewMock.lastItems);
    viewer.render(true);
    const rendered = viewer.getRenderedItems()[0];
    if (rendered?.type !== 'file') {
      throw new Error('Expected a Markdown preview file.');
    }
    const height = rendered.instance.getVirtualizedHeight();
    expect(height).toBeGreaterThan(5000);

    // CodeView recycles the DOM when the document leaves its render window.
    rendered.instance.cleanUp(true);
    await act(async () => {
      app.container
        .querySelector('[aria-label="Preview notes.md"]')
        ?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const next = codeViewMock.lastItems.find(({ id }) => id === rendered.id);
    if (next?.type !== 'file') {
      throw new Error('Expected the updated preview item.');
    }
    expect(next.version).not.toBe(rendered.version);
    expect(rendered.instance.updateCodeViewLayout(next.file, 0, undefined, next.annotations)).toBe(
      height,
    );
  } finally {
    viewer.cleanUp();
    container.remove();
  }
});

test('Markdown previews reserve their last measured height while a recycled editor loads', async () => {
  const file = createLoadedMarkdownFile('# Document\n', 'markdown-loading');
  const itemId = 'diff:notes.md:unstaged';
  markdownEditorMock.heightByAriaLabel.set('Edit notes.md', 5000);
  await using app = await renderReact(<ReviewCodeViewHarness files={[file]} />);
  await editMarkdown(app.container);
  const rerender = () => app.rerender(<ReviewCodeViewHarness files={[file]} />);
  const remountLoadingEditor = async () => {
    codeViewMock.hiddenAnnotationItemIds.add(itemId);
    await rerender();
    markdownEditorMock.loadingPaths.add('notes.md');
    codeViewMock.hiddenAnnotationItemIds.delete(itemId);
    await rerender();
  };

  await remountLoadingEditor();
  expect(app.container.querySelector('.codiff-markdown-editor-message')?.textContent).toBe(
    'Loading…',
  );
  expect(
    app.container.querySelector('.codiff-markdown-preview')?.parentElement?.style.minHeight,
  ).toBe('5000px');

  // Once ready, a genuinely shorter document must be allowed to shrink.
  markdownEditorMock.heightByAriaLabel.set('Edit notes.md', 2000);
  markdownEditorMock.loadingPaths.clear();
  await act(async () => {
    window.dispatchEvent(new Event('markdown-loaded'));
  });
  expect(
    app.container.querySelector('.codiff-markdown-preview')?.parentElement?.style.minHeight,
  ).toBe('');
  await remountLoadingEditor();
  expect(
    app.container.querySelector('.codiff-markdown-preview')?.parentElement?.style.minHeight,
  ).toBe('2000px');
});

test('source description remains visible when a review has no diff items', async () => {
  const source = {
    description: 'No file changes are needed.',
    number: 13,
    provider: 'github',
    title: 'Empty pull request',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/13',
  } satisfies ReviewSource;
  await using app = await renderReact(
    <ReviewCodeViewHarness files={[]} isReadOnly source={source} />,
  );

  const sourceDescription = app.container.querySelector(
    '[data-diffs-code-view-header] [aria-label="Preview source description"]',
  );
  expect(sourceDescription).not.toBeNull();
  expect(
    sourceDescription?.closest('[data-diffs-code-view-header]')?.closest('[slot="header-custom"]'),
  ).toBeNull();
});

test('hunk navigation orders deletion comments before added rows in unified changes', async () => {
  const file = createChangedFileWithPatch(
    'src/first.ts',
    'diff --git a/src/first.ts b/src/first.ts\n@@ -1 +1 @@\n-old\n+new\n',
  );
  const comment = {
    body: 'Needs work.',
    filePath: 'src/first.ts',
    id: 'comment-1',
    lineNumber: 1,
    sectionId: 'src/first.ts:unstaged',
    side: 'deletions',
  } satisfies ReviewComment;

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const render = (request: number) =>
    root?.render(
      <ReviewCodeViewHarness
        comments={[comment]}
        diffStyle="unified"
        files={[file]}
        hunkNavigation={{ direction: 1, request }}
      />,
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
    render(0);
  });
  codeViewMock.scrollTo.mockClear();
  await act(async () => {
    render(1);
  });
  expect(codeViewMock.scrollTo).toHaveBeenLastCalledWith(
    expect.objectContaining({
      lineNumber: 1,
      side: 'deletions',
      type: 'line',
    }),
  );
  await act(async () => {
    render(2);
  });
  expect(codeViewMock.scrollTo).toHaveBeenLastCalledWith(
    expect.objectContaining({
      lineNumber: 1,
      side: 'additions',
      type: 'line',
    }),
  );
});

test('review comment typing stays local until a comment action commits it', async () => {
  const file = createChangedFile('src/comment.ts');
  const comment = {
    body: '',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: 'src/comment.ts:unstaged',
    side: 'additions',
  } satisfies ReviewComment;
  const onAskCodex = vi.fn();
  const onCommentDraftChange = vi.fn();
  const onUpdateComment = vi.fn();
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
    root.render(
      <ReviewCodeViewHarness
        comments={[comment]}
        diffStyle="unified"
        files={[file]}
        onAskCodex={onAskCodex}
        onCommentDraftChange={onCommentDraftChange}
        onUpdateComment={onUpdateComment}
      />,
    );
  });
  const textarea = container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  if (!textarea) {
    throw new Error('Expected review comment textarea.');
  }
  await setInputValue(textarea, 'Please check this.');
  expect(onUpdateComment).not.toHaveBeenCalled();
  expect(onCommentDraftChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: 'Please check this.', id: 'comment-1' }),
  );
  const askButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Ask',
  );
  if (!askButton) {
    throw new Error('Expected Ask button.');
  }
  await act(async () => {
    askButton.click();
  });
  expect(onUpdateComment).toHaveBeenCalledWith('comment-1', 'Please check this.');
  expect(onAskCodex).toHaveBeenCalledWith('comment-1');
});

const renderLocalReviewComment = async ({
  body,
  onAskCodex,
  onCommentDraftChange,
  onCreateComment,
  onDeleteComment,
  onUpdateComment,
}: {
  body: string;
  onAskCodex: () => void;
  onCommentDraftChange?: () => void;
  onCreateComment?: () => void;
  onDeleteComment?: () => void;
  onUpdateComment: () => void;
}) => {
  const file = createChangedFile('src/comment.ts');
  const comment = {
    body,
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const view = await renderReact(
    <ReviewCodeViewHarness
      comments={[comment]}
      files={[file]}
      onAskCodex={onAskCodex}
      onCommentDraftChange={onCommentDraftChange}
      onCreateComment={onCreateComment}
      onDeleteComment={onDeleteComment}
      onUpdateComment={onUpdateComment}
    />,
  );
  const textarea = view.container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  if (!textarea) {
    throw new Error('Expected review comment textarea.');
  }

  textarea.focus();
  return { textarea, view };
};

test('a blur in the same turn as the final inline edit commits the latest text', async () => {
  const onUpdateComment = vi.fn();
  const { textarea, view } = await renderLocalReviewComment({
    body: 'Previous',
    onAskCodex: vi.fn(),
    onCommentDraftChange: () => {
      const active = document.activeElement as HTMLTextAreaElement | null;
      if (active?.value === 'Latest') {
        active.blur();
      }
    },
    onUpdateComment,
  });
  await using _view = view;
  await setInputValue(textarea, 'Latest');
  await waitFor(() => expect(onUpdateComment).toHaveBeenCalledWith('comment-1', 'Latest'));
});

const pressCommentShortcut = async (textarea: HTMLTextAreaElement, altKey: boolean) => {
  await act(async () => {
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', {
        altKey,
        bubbles: true,
        cancelable: true,
        key: 'Enter',
        metaKey: true,
      }),
    );
  });
};

const dispatchTestPointerEvent = (type: 'pointerdown' | 'pointerup') => {
  const event = new Event(type);
  Object.defineProperty(event, 'pointerId', { value: 1 });
  window.dispatchEvent(event);
};

type StatefulReviewCommentState = ReturnType<typeof useReviewCommentDrafts> & {
  comments: ReadonlyArray<ReviewComment>;
};

const ignoreCommentFileChange = () => {};

function StatefulReviewCommentHarness({
  file,
  initialComment,
  onState,
  onUpdateComment,
}: {
  file: ChangedFile;
  initialComment: ReviewComment;
  onState: (state: StatefulReviewCommentState) => void;
  onUpdateComment: (commentId: string, body: string) => void;
}) {
  const [comments, setComments] = useState<ReadonlyArray<ReviewComment>>([initialComment]);
  const commentState = useReviewCommentDrafts({
    comments,
    onCommentFileChange: ignoreCommentFileChange,
    setComments,
  });
  const updateCommentState = commentState.updateComment;
  const updateComment = useCallback(
    (commentId: string, body: string) => {
      onUpdateComment(commentId, body);
      updateCommentState(commentId, body);
    },
    [onUpdateComment, updateCommentState],
  );
  onState({ ...commentState, comments });

  return (
    <ReviewCodeViewHarness
      comments={comments}
      files={[file]}
      focusCommentId={commentState.focusCommentId}
      focusCommentRequest={commentState.focusCommentRequest}
      onCommentDraftChange={commentState.updateActiveReviewCommentDraft}
      onCreateComment={commentState.createComment}
      onDeleteComment={commentState.deleteComment}
      onUpdateComment={updateComment}
    />
  );
}

test('pointer-driven comment blurs preserve each newly focused editor across repeated moves', async () => {
  const randomUUID = vi
    .spyOn(crypto, 'randomUUID')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000003')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000004');
  using _uuid = {
    [Symbol.dispose]() {
      randomUUID.mockRestore();
    },
  };
  const onUpdateComment = vi.fn();
  const file = createChangedFileWithPatch(
    'src/comment.ts',
    'diff --git a/src/comment.ts b/src/comment.ts\n@@ -1,4 +1,4 @@\n-old one\n-old two\n-old three\n-old four\n+new one\n+new two\n+new three\n+new four\n',
  );
  const initialComment = {
    body: '',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const stateRef: { current: StatefulReviewCommentState | null } = { current: null };
  const getState = () => {
    if (!stateRef.current) {
      throw new Error('Expected review comment state.');
    }
    return stateRef.current;
  };
  const view = await renderReact(
    <StatefulReviewCommentHarness
      file={file}
      initialComment={initialComment}
      onState={(state) => (stateRef.current = state)}
      onUpdateComment={onUpdateComment}
    />,
  );
  await using _view = view;
  const textarea = view.container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  if (!textarea) {
    throw new Error('Expected review comment textarea.');
  }
  await act(async () => textarea.focus());
  await setInputValue(textarea, 'Keep this draft.');
  const lineElement = document.createElement('span');

  const moveFocusedCommentToLine = async (lineNumber: number, expectedCommentId: string) => {
    const focusedEditor = document.activeElement;
    const activeDraftBeforeBlur = getState().activeReviewCommentDraftRef.current;
    const updateCountBeforeBlur = onUpdateComment.mock.calls.length;
    expect(focusedEditor).toBeInstanceOf(HTMLTextAreaElement);

    await act(async () => {
      dispatchTestPointerEvent('pointerdown');
      (focusedEditor as HTMLTextAreaElement).blur();
    });
    expect(getState().activeReviewCommentDraftRef.current).toEqual(activeDraftBeforeBlur);
    expect(onUpdateComment).toHaveBeenCalledTimes(updateCountBeforeBlur);

    const { item, onLineClick } = getReviewCodeViewHandlers();
    await act(async () => {
      dispatchTestPointerEvent('pointerup');
      onLineClick(
        {
          annotationSide: 'additions',
          event: nonInteractivePointerEvent,
          lineElement,
          lineNumber,
        },
        { item },
      );
      expect(onUpdateComment).toHaveBeenCalledTimes(updateCountBeforeBlur);
    });

    const destinationEditor = view.container.querySelector<HTMLTextAreaElement>(
      `[aria-label="Comment on src/comment.ts New line ${lineNumber}"]`,
    );
    expect(document.activeElement).toBe(destinationEditor);
    expect(getState().focusCommentId).toBe(expectedCommentId);
    expect(getState().activeReviewCommentDraftRef.current).toEqual({
      body: '',
      id: expectedCommentId,
    });

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // The deferred blur belongs to the previous editor. It must not clear the
    // destination editor's active draft after that editor has received focus.
    expect(getState().activeReviewCommentDraftRef.current).toEqual({
      body: '',
      id: expectedCommentId,
    });
  };

  await moveFocusedCommentToLine(2, '00000000-0000-4000-8000-000000000002');
  expect(onUpdateComment).toHaveBeenCalledOnce();
  expect(onUpdateComment).toHaveBeenCalledWith('comment-1', 'Keep this draft.');
  expect(getState().comments.map(({ body, lineNumber }) => ({ body, lineNumber }))).toEqual([
    { body: 'Keep this draft.', lineNumber: 1 },
    { body: '', lineNumber: 2 },
  ]);

  await moveFocusedCommentToLine(3, '00000000-0000-4000-8000-000000000003');
  expect(getState().comments.map(({ body, lineNumber }) => ({ body, lineNumber }))).toEqual([
    { body: 'Keep this draft.', lineNumber: 1 },
    { body: '', lineNumber: 3 },
  ]);

  await moveFocusedCommentToLine(4, '00000000-0000-4000-8000-000000000004');
  expect(getState().comments.map(({ body, lineNumber }) => ({ body, lineNumber }))).toEqual([
    { body: 'Keep this draft.', lineNumber: 1 },
    { body: '', lineNumber: 4 },
  ]);
  expect(onUpdateComment).toHaveBeenCalledOnce();
});

test('local review comments are added with Mod+Enter instead of asking the agent', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onAskCodex = vi.fn();
  const onCommentDraftChange = vi.fn();
  const onUpdateComment = vi.fn();
  const { textarea, view } = await renderLocalReviewComment({
    body: '',
    onAskCodex,
    onCommentDraftChange,
    onUpdateComment,
  });

  await using _view = view;
  await using _resource = {
    async [Symbol.asyncDispose]() {
      platform.mockRestore();
    },
  };
  await setInputValue(textarea, 'Please check this.');
  await pressCommentShortcut(textarea, false);
  expect(onUpdateComment).toHaveBeenCalledWith('comment-1', 'Please check this.');
  expect(onAskCodex).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(textarea);
  expect(onCommentDraftChange).toHaveBeenLastCalledWith(null);
});

test('local review comments ask the agent with Mod+Alt+Enter', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onAskCodex = vi.fn();
  const onUpdateComment = vi.fn();
  const { textarea, view } = await renderLocalReviewComment({
    body: '',
    onAskCodex,
    onUpdateComment,
  });

  await using _view = view;
  await using _resource = {
    async [Symbol.asyncDispose]() {
      platform.mockRestore();
    },
  };
  await setInputValue(textarea, 'Explain this change.');
  await pressCommentShortcut(textarea, true);
  expect(onAskCodex).toHaveBeenCalledWith('comment-1');
  expect(onUpdateComment).toHaveBeenCalledWith('comment-1', 'Explain this change.');
  expect(document.activeElement).toBe(textarea);
});

test('adding an empty local review comment with Mod+Enter discards it', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onAskCodex = vi.fn();
  const onDeleteComment = vi.fn();
  const onUpdateComment = vi.fn();
  const { textarea, view } = await renderLocalReviewComment({
    body: '',
    onAskCodex,
    onDeleteComment,
    onUpdateComment,
  });

  await using _view = view;
  await using _resource = {
    async [Symbol.asyncDispose]() {
      platform.mockRestore();
    },
  };
  await pressCommentShortcut(textarea, false);
  expect(onUpdateComment).not.toHaveBeenCalled();
  expect(onAskCodex).not.toHaveBeenCalled();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(onDeleteComment).toHaveBeenCalledTimes(1);
  expect(onDeleteComment).toHaveBeenCalledWith('comment-1');
});

test('a Codex reply does not repeatedly invalidate the diff item layout', async () => {
  const file = createChangedFile('src/comment.ts');
  const comment = {
    body: 'Please explain this change.',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: 'src/comment.ts:unstaged',
    side: 'additions',
  } satisfies ReviewComment;
  markdownEditorMock.heightByAriaLabel.set('Comment on src/comment.ts New line 1', 100);
  markdownEditorMock.heightByAriaLabel.set('Codex reply', 320);
  markdownEditorMock.heightReportLimit = 6;
  await using view = await renderReact(
    <ReviewCodeViewHarness comments={[comment]} files={[file]} />,
  );

  const renderCountBeforeReply = codeViewMock.renderCount;
  await view.rerender(
    <ReviewCodeViewHarness
      comments={[
        {
          ...comment,
          codexReply: {
            body: 'This reply is tall enough to use a different markdown measurement.',
            status: 'ready',
          },
        },
      ]}
      files={[file]}
    />,
  );
  expect(view.container.querySelector('[aria-label="Codex reply"]')).not.toBeNull();
  expect(codeViewMock.renderCount).toBe(renderCountBeforeReply + 1);
});

test('an inline reply keeps its author when the active agent changes', async () => {
  const file = createChangedFile('src/comment.ts');
  const comment: ReviewComment = {
    body: 'Explain this change.',
    codexReply: { agentId: 'codex', body: 'It reuses the parser.', status: 'ready' },
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    sectionId: 'src/comment.ts:unstaged',
    side: 'additions',
  };
  await using view = await renderReact(
    <ReviewCodeViewHarness comments={[comment]} files={[file]} />,
  );
  await view.rerender(
    <ReviewCodeViewHarness
      agentId="agy"
      agentLabel="Antigravity"
      comments={[comment]}
      files={[file]}
    />,
  );
  expect(view.container.querySelector('.review-comment-header.codex')?.textContent).toBe('Codex');
  expect(view.container.querySelector('[aria-label="Codex reply"]')).not.toBeNull();
});

test('review comment headers display single-line, range, and file labels', async () => {
  const file = createChangedFile('src/comment.ts', {
    patch:
      'diff --git a/src/comment.ts b/src/comment.ts\n@@ -1,2 +1,2 @@\n-old1\n-old2\n+new1\n+new2\n',
  });
  const comments: Array<ReviewComment> = [
    {
      body: 'Single line note.',
      filePath: file.path,
      id: 'comment-single',
      lineNumber: 1,
      sectionId: 'src/comment.ts:unstaged',
      side: 'additions',
    },
    {
      body: 'Multi-line note.',
      filePath: file.path,
      id: 'comment-range',
      lineNumber: 2,
      sectionId: 'src/comment.ts:unstaged',
      side: 'additions',
      startLineNumber: 1,
    },
    {
      body: 'Deleted line note.',
      filePath: file.path,
      id: 'comment-old',
      lineNumber: 1,
      sectionId: 'src/comment.ts:unstaged',
      side: 'deletions',
    },
    {
      body: 'Deleted range note.',
      filePath: file.path,
      id: 'comment-old-range',
      lineNumber: 2,
      sectionId: 'src/comment.ts:unstaged',
      side: 'deletions',
      startLineNumber: 1,
    },
    {
      body: 'Cross-side note.',
      filePath: file.path,
      id: 'comment-cross-side',
      lineNumber: 2,
      sectionId: 'src/comment.ts:unstaged',
      side: 'additions',
      startLineNumber: 1,
      startSide: 'deletions',
    },
    {
      anchor: 'file',
      body: 'File note.',
      filePath: file.path,
      id: 'comment-file',
      sectionId: 'src/comment.ts:unstaged',
    },
  ];
  await using view = await renderReact(
    <ReviewCodeViewHarness comments={comments} files={[file]} />,
  );

  const labels = [...view.container.querySelectorAll('.review-comment-line-label')].map(
    (element) => element.textContent,
  );
  expect(labels).toEqual(['L1', 'L1–L2', 'Old L1', 'Old L1–L2', 'Old L1 to L2', 'File']);
});

test('failed pull request comments keep their draft and can be retried', async () => {
  const file = createChangedFile('src/comment.ts');
  const comment = {
    body: 'Keep this comment.',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 1,
    remoteSubmit: {
      error:
        'You already have a pending GitHub review on this pull request. Submit or discard it on GitHub, then retry. Your comment draft is still here.',
      status: 'error' as const,
    },
    sectionId: 'src/comment.ts:unstaged',
    side: 'additions' as const,
  } satisfies ReviewComment;
  const onSubmitComment = vi.fn();
  const onUpdateComment = vi.fn();
  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={[comment]}
      files={[file]}
      onSubmitComment={onSubmitComment}
      onUpdateComment={onUpdateComment}
      supportsReviewCommentActions
    />,
  );

  const textarea = view.container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  expect(textarea?.value).toBe('Keep this comment.');
  expect(view.container.querySelector('.review-comment-error')?.textContent).toBe(
    comment.remoteSubmit.error,
  );
  const commentButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Comment',
  );
  if (!commentButton) {
    throw new Error('Expected Comment button.');
  }
  await act(async () => {
    commentButton.click();
  });
  expect(onUpdateComment).not.toHaveBeenCalled();
  expect(onSubmitComment).toHaveBeenCalledWith(comment.id);
  expect(textarea?.value).toBe(comment.body);
});

test('working-tree share comments support the Comment button and Mod+Enter', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const file = createChangedFile('src/shared-comment.ts');
  const comment = {
    body: 'Submit this shared comment.',
    filePath: file.path,
    id: 'shared-comment',
    lineNumber: 1,
    sectionId: file.sections[0].id,
    side: 'additions',
  } satisfies ReviewComment;
  const onSubmitComment = vi.fn();
  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={[comment]}
      files={[file]}
      onSubmitComment={onSubmitComment}
      supportsReviewCommentActions
    />,
  );

  await using _resource = {
    async [Symbol.asyncDispose]() {
      platform.mockRestore();
    },
  };
  const commentButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Comment',
  );
  expect(commentButton).not.toBeNull();
  await act(async () => commentButton?.click());
  expect(onSubmitComment).toHaveBeenLastCalledWith(comment.id);
  onSubmitComment.mockClear();
  const textarea = view.container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  expect(textarea).not.toBeNull();
  await act(async () => {
    textarea?.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Enter',
        metaKey: true,
      }),
    );
  });
  expect(onSubmitComment).toHaveBeenCalledWith(comment.id);
});

test('file comments can be created for GitLab merge requests but not GitHub pull requests', async () => {
  const file = createChangedFile('src/comment.ts');
  const onCreateComment = vi.fn();
  const gitLabSource = {
    provider: 'gitlab',
    type: 'pull-request',
    url: 'https://gitlab.example.com/group/project/-/merge_requests/1',
  } satisfies ReviewSource;
  const gitHubSource = {
    provider: 'github',
    type: 'pull-request',
    url: 'https://github.com/example/project/pull/1',
  } satisfies ReviewSource;
  await using view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onCreateComment={onCreateComment}
      source={gitLabSource}
      supportsReviewCommentActions
    />,
  );

  const fileCommentButton = view.container.querySelector<HTMLButtonElement>(
    '.codiff-file-comment-button',
  );
  expect(fileCommentButton).not.toBeNull();
  expect(fileCommentButton?.classList.contains('codiff-button')).toBe(true);
  await act(async () => fileCommentButton?.click());
  expect(onCreateComment).toHaveBeenCalledWith({
    anchor: 'file',
    filePath: 'src/comment.ts',
    sectionId: 'src/comment.ts:unstaged',
  });
  await view.rerender(
    <ReviewCodeViewHarness
      files={[file]}
      onCreateComment={onCreateComment}
      source={gitHubSource}
      supportsReviewCommentActions
    />,
  );
  expect(view.container.querySelector('.codiff-file-comment-button')).toBeNull();
});

test('file-level review comments render as measured file annotations', async () => {
  const file = createChangedFile('src/comment.ts');
  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={[
        {
          anchor: 'file',
          author: { login: 'reviewer' },
          body: 'Review this file as a whole.',
          filePath: file.path,
          id: 'gitlab:file',
          isReadOnly: true,
          sectionId: 'src/comment.ts:unstaged',
        },
      ]}
      files={[file]}
      source={{
        provider: 'gitlab',
        type: 'pull-request',
        url: 'https://gitlab.example.com/group/project/-/merge_requests/1',
      }}
      supportsReviewCommentActions
    />,
  );

  const fileComments = view.container.querySelector('.review-comment-thread');
  expect(fileComments?.textContent).toContain('Review this file as a whole.');
  expect(fileComments?.closest('.codiff-file-header')).toBeNull();
  const item = codeViewMock.lastItems.find(
    (candidate) => candidate.id === 'diff:src/comment.ts:unstaged',
  ) as
    | {
        annotations?: ReadonlyArray<{
          lineNumber: number;
          metadata: { commentIds?: ReadonlyArray<string>; type: string };
        }>;
      }
    | undefined;
  expect(item?.annotations).toContainEqual({
    lineNumber: 0,
    metadata: {
      commentIds: ['gitlab:file'],
      type: 'review-comment',
    },
    side: 'additions',
  });
});

test('code quality findings render as additions annotations', async () => {
  const file = createChangedFile('src/app.ts');
  const finding = {
    description: 'Avoid an unconditional storage lookup.',
    engineName: 'eslint',
    filePath: file.path,
    fingerprint: 'code-quality-1',
    lineNumber: 1,
    severity: 'major',
    status: 'new',
  } satisfies PullRequestCodeQualityFinding;
  await using view = await renderReact(
    <ReviewCodeViewHarness
      codeQualityFindings={[
        finding,
        { ...finding, fingerprint: 'resolved', status: 'resolved' },
        { ...finding, filePath: 'src/other.ts', fingerprint: 'other-file' },
        { ...finding, fingerprint: 'hidden-line', lineNumber: 99 },
      ]}
      files={[file]}
    />,
  );

  const renderedFinding = view.container.querySelector<HTMLElement>('.code-quality-finding');
  expect(renderedFinding?.dataset.severity).toBe('major');
  expect(renderedFinding?.dataset.status).toBe('new');
  expect(renderedFinding?.textContent).toContain('Code Quality');
  expect(renderedFinding?.textContent).toContain('Major');
  expect(renderedFinding?.textContent).toContain('New');
  expect(renderedFinding?.textContent).toContain(finding.description);
  expect(renderedFinding?.textContent).toContain('eslint');
  const item = codeViewMock.lastItems.find(
    (candidate) => candidate.id === 'diff:src/app.ts:unstaged',
  ) as
    | {
        annotations?: ReadonlyArray<{
          lineNumber: number;
          metadata: { finding?: PullRequestCodeQualityFinding; type: string };
          side: string;
        }>;
      }
    | undefined;
  expect(item?.annotations?.filter(({ metadata }) => metadata.type === 'code-quality')).toEqual([
    {
      lineNumber: 1,
      metadata: {
        finding,
        type: 'code-quality',
      },
      side: 'additions',
    },
  ]);
});

test('Enter on a focused review control is not converted into a hunk comment', async () => {
  const onCreateComment = vi.fn();
  const onOpenFile = vi.fn();
  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  const render = (request: number) =>
    root?.render(
      <ReviewCodeViewHarness
        diffStyle="unified"
        files={[createChangedFile('src/first.ts')]}
        hunkNavigation={{ direction: 1, request }}
        onCreateComment={onCreateComment}
        onOpenFile={onOpenFile}
      />,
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
    render(0);
  });
  await act(async () => {
    render(1);
  });
  const openButton = container.querySelector<HTMLButtonElement>('.codiff-open-file-button');
  if (!openButton) {
    throw new Error('Expected the open file button.');
  }
  openButton.focus();
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    key: 'Enter',
  });
  openButton.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(onCreateComment).not.toHaveBeenCalled();
});

type ReviewLineClickHandler = (
  line: {
    annotationSide: 'additions' | 'deletions';
    event: unknown;
    lineElement?: HTMLElement;
    lineNumber: number;
  },
  context: { item: unknown },
) => void;

type ReviewLineRangeHandler = (
  range: { end: number; side: 'additions' | 'deletions'; start: number },
  context: { item: unknown },
) => void;

const getReviewCodeViewHandlers = () => {
  const options = codeViewMock.lastOptions;
  const item = codeViewMock.lastItems.find((candidate) => candidate.type === 'diff');
  if (!options || !item) {
    throw new Error('Expected CodeView options and a diff item.');
  }

  return {
    item,
    onGutterUtilityClick: options.onGutterUtilityClick as unknown as ReviewLineRangeHandler,
    onLineClick: options.onLineClick as unknown as ReviewLineClickHandler,
    onLineSelectionChange: options.onLineSelectionChange as unknown as ReviewLineRangeHandler,
    onLineSelectionEnd: options.onLineSelectionEnd as unknown as ReviewLineRangeHandler,
    onLineSelectionStart: options.onLineSelectionStart as unknown as ReviewLineRangeHandler,
    onPostRender: options.onPostRender as unknown as (
      node: HTMLElement,
      instance: unknown,
      phase: string,
      context: { item: unknown },
    ) => void,
  };
};

const nonInteractivePointerEvent = { composedPath: () => [] };

test('modifier-clicking an identifier finds and opens its definition without commenting', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  const onCreateComment = vi.fn();
  const onFindDefinitions = vi.fn(async () => ({
    candidates: [
      {
        canOpenInEditor: true,
        kind: 'function',
        line: 'export function formatGreeting() {}',
        lineNumber: 1,
        path: 'src/greeting.ts',
        side: 'additions' as const,
      },
    ],
    identifier: 'formatGreeting',
    status: 'ready' as const,
  }));
  const onOpenDefinition = vi.fn();
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using _view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onCreateComment={onCreateComment}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={onOpenDefinition}
    />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: true,
          metaKey: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });

  await waitFor(() => {
    expect(document.querySelector('.definition-popover-result')).not.toBeNull();
  });
  expect(onFindDefinitions).toHaveBeenCalledWith({
    identifier: 'formatGreeting',
    kind: 'unstaged',
    lineNumber: 1,
    path: 'src/main.ts',
    side: 'additions',
    source: { type: 'working-tree' },
  });
  expect(onCreateComment).not.toHaveBeenCalled();

  await act(async () => {
    document.querySelector<HTMLButtonElement>('.definition-popover-result')?.click();
  });
  expect(onOpenDefinition).toHaveBeenCalledWith(
    expect.objectContaining({ lineNumber: 1, path: 'src/greeting.ts' }),
  );
});

test('macOS Control-click keeps the context-menu gesture instead of finding a definition', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onFindDefinitions = vi.fn();
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using _view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onFindDefinitions={onFindDefinitions} />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: true,
          metaKey: false,
          preventDefault,
          stopPropagation,
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });

  expect(onFindDefinitions).not.toHaveBeenCalled();
  expect(preventDefault).not.toHaveBeenCalled();
  expect(stopPropagation).not.toHaveBeenCalled();
});

test('definition results inside the rendered diff jump in Codiff instead of opening an editor', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onFindDefinitions = vi.fn(async () => ({
    candidates: [
      {
        canOpenInEditor: false,
        kind: 'function',
        line: 'function formatGreeting() {}',
        lineNumber: 1,
        path: 'src/main.ts',
        side: 'additions' as const,
      },
    ],
    identifier: 'formatGreeting',
    status: 'ready' as const,
  }));
  const onOpenDefinition = vi.fn();
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using _view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={onOpenDefinition}
    />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: false,
          metaKey: true,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });

  await waitFor(() => {
    expect(document.querySelector('.definition-popover-result')).not.toBeNull();
  });
  expect(document.querySelector('[aria-label="Jump within diff"]')).not.toBeNull();

  await act(async () => {
    document.querySelector<HTMLButtonElement>('.definition-popover-result')?.click();
  });
  expect(codeViewMock.scrollTo).toHaveBeenCalledWith({
    align: 'center',
    behavior: 'smooth-auto',
    id: item.id,
    lineNumber: 1,
    offset: 11,
    side: 'additions',
    type: 'line',
  });
  expect(onOpenDefinition).not.toHaveBeenCalled();
});

test('historical definitions outside the diff do not open the current checkout', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onFindDefinitions = vi.fn(async () => ({
    candidates: [
      {
        canOpenInEditor: false,
        kind: 'function',
        line: 'function formatGreeting() {}',
        lineNumber: 20,
        path: 'src/greeting.ts',
        side: 'additions' as const,
      },
    ],
    identifier: 'formatGreeting',
    status: 'ready' as const,
  }));
  const onOpenDefinition = vi.fn();
  const file = createChangedFile('src/main.ts', {
    kind: 'commit',
    patch: 'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  });
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using _view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={onOpenDefinition}
      source={{ ref: 'abcdef0', type: 'commit' }}
    />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: false,
          metaKey: true,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });

  await waitFor(() => {
    expect(document.querySelector('.definition-popover-result')).not.toBeNull();
  });
  const result = document.querySelector<HTMLButtonElement>('.definition-popover-result');
  expect(result?.disabled).toBe(true);
  expect(
    document.querySelector('[aria-label="Unavailable outside this historical diff"]'),
  ).not.toBeNull();
  await act(async () => result?.click());
  expect(onOpenDefinition).not.toHaveBeenCalled();
});

test('definition search rejection becomes an unavailable result', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  const onFindDefinitions = vi.fn(async () => {
    throw new Error('IPC unavailable');
  });
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using _view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={() => {}}
    />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: true,
          metaKey: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });

  await waitFor(() => {
    expect(document.querySelector('.definition-popover-message')?.textContent).toBe(
      'Definition search is unavailable for this repository.',
    );
  });
});

test('definition result is invalidated when the review source changes', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  let resolveSearch: ((result: DefinitionSearchResult) => void) | undefined;
  const onFindDefinitions = vi.fn(
    () =>
      new Promise<DefinitionSearchResult>((resolve) => {
        resolveSearch = resolve;
      }),
  );
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  const lineElement = document.createElement('div');
  const token = document.createElement('span');
  token.textContent = 'formatGreeting';
  lineElement.append(token, '()');
  await using view = await renderReact(
    <ReviewCodeViewHarness
      files={[file]}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={() => {}}
    />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item, onLineClick } = getReviewCodeViewHandlers();

  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: {
          clientX: 120,
          clientY: 80,
          composedPath: () => [],
          ctrlKey: true,
          metaKey: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
          target: token,
        },
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });
  expect(document.querySelector('.definition-popover')).not.toBeNull();

  await view.rerender(
    <ReviewCodeViewHarness
      files={[createChangedFile('src/next.ts', { kind: 'commit' })]}
      onFindDefinitions={onFindDefinitions}
      onOpenDefinition={() => {}}
      source={{ ref: 'abcdef0', type: 'commit' }}
    />,
  );
  await act(async () => {
    resolveSearch?.({ candidates: [], identifier: 'formatGreeting', status: 'ready' });
  });
  expect(document.querySelector('.definition-popover')).toBeNull();
});

test('modifier navigation follows file hosts reused by CodeView virtualization', async () => {
  const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onFindDefinitions = vi.fn(async () => ({
    candidates: [],
    identifier: 'formatGreeting',
    status: 'ready' as const,
  }));
  const file = createChangedFileWithPatch(
    'src/main.ts',
    'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-old()\n+formatGreeting()\n',
  );
  await using _view = await renderReact(
    <ReviewCodeViewHarness files={[file]} onFindDefinitions={onFindDefinitions} />,
  );
  using _platform = {
    [Symbol.dispose]() {
      platform.mockRestore();
    },
  };
  const { item } = getReviewCodeViewHandlers();
  const onPostRender = codeViewMock.lastOptions?.onPostRender as
    | ((
        node: HTMLElement,
        instance: unknown,
        phase: 'update',
        context: { item: typeof item },
      ) => void)
    | undefined;
  const host = document.createElement('diffs-container');
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  document.body.append(host);

  using _host = {
    [Symbol.dispose]() {
      host.remove();
    },
  };
  const renderLine = (identifier: string) => {
    const line = document.createElement('div');
    line.dataset.line = '1';
    line.textContent = `${identifier}();`;
    root.replaceChildren(line);
    onPostRender?.(host, {}, 'update', { item });
  };

  await act(async () => {
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, metaKey: true }));
    renderLine('firstFileSymbol');
  });
  await waitFor(() => {
    expect(root.querySelector('[data-codiff-identifier]')?.textContent).toBe('firstFileSymbol');
  });

  await act(async () => renderLine('newlyVirtualizedFileSymbol'));
  await waitFor(() => {
    expect(root.querySelector('[data-codiff-identifier]')?.textContent).toBe(
      'newlyVirtualizedFileSymbol',
    );
  });
});

const renderIdentifierNavigationView = async () => {
  const view = await renderReact(
    <ReviewCodeViewHarness
      files={[createChangedFile('src/main.ts')]}
      onFindDefinitions={async ({ identifier }) => ({
        candidates: [],
        identifier,
        status: 'ready',
      })}
    />,
  );
  const { item } = getReviewCodeViewHandlers();
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const line = document.createElement('div');
  line.dataset.line = '1';
  line.textContent = 'formatGreeting(name);';
  root.append(line);
  view.container.append(host);
  codeViewMock.renderedElements.set(item.id, host);
  const onPostRender = codeViewMock.lastOptions?.onPostRender as (
    node: HTMLElement,
    instance: unknown,
    phase: 'update',
    context: { item: typeof item },
  ) => void;

  return {
    ...view,
    flushHighlights: async () => {
      await act(async () => {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      });
    },
    host,
    line,
    postRender: () => onPostRender(host, {}, 'update', { item }),
    root,
  };
};

test.each(['MacIntel', 'Win32'])(
  'modifier highlights preserve text selected before deferred updates and during copy on %s',
  async (platform) => {
    using _platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
    await using view = await renderIdentifierNavigationView();
    const isMac = platform === 'MacIntel';
    const modifier = { ctrlKey: !isMac, metaKey: isMac };
    const modifierKey = isMac ? 'Meta' : 'Control';
    const text = view.line.firstChild!;
    const range = document.createRange();
    const collapsedRange = document.createRange();
    using _selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      getComposedRanges: () => [range],
      getRangeAt: () => collapsedRange,
      isCollapsed: true,
      rangeCount: 1,
      toString: () => '',
    } as unknown as Selection);

    // Selection starts after keydown but before either scheduled highlight path.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: modifierKey, ...modifier }));
    view.postRender();
    range.setStart(text, 0);
    range.setEnd(text, 14);
    await view.flushHighlights();
    expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(false);
    expect(view.root.querySelector('[data-codiff-identifier]')).toBeNull();
    expect(range.toString()).toBe('formatGreeting');
    expect(text.isConnected).toBe(true);

    for (const type of ['keydown', 'keyup']) {
      const event = new KeyboardEvent(type, { cancelable: true, key: 'c', ...modifier });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    window.dispatchEvent(new KeyboardEvent('keyup', { key: modifierKey }));
    expect(range.toString()).toBe('formatGreeting');

    // Pressing the modifier with an existing selection is also harmless.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: modifierKey, ...modifier }));
    await view.flushHighlights();
    expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(false);
    expect(range.toString()).toBe('formatGreeting');

    // Clearing selection restores highlights without requiring another keypress.
    range.collapse();
    document.dispatchEvent(new Event('selectionchange'));
    await view.flushHighlights();
    expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(true);
    const identifierText = view.root.querySelector('[data-codiff-identifier]')!.firstChild!;
    range.selectNodeContents(identifierText);
    document.dispatchEvent(new Event('selectionchange'));
    await view.flushHighlights();
    expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(false);
    expect(range.toString()).toBe('formatGreeting');
    window.dispatchEvent(new KeyboardEvent('keyup', { key: modifierKey }));
    expect(range.toString()).toBe('formatGreeting');
    expect(range.startContainer).toBe(identifierText);
    expect(identifierText.isConnected).toBe(true);
  },
);

test('pointer selection cancels pending modifier highlights and resumes after release', async () => {
  using _platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  await using view = await renderIdentifierNavigationView();
  const text = view.line.firstChild;

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
  view.postRender();
  window.dispatchEvent(new MouseEvent('pointerdown', { buttons: 1, metaKey: true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
  window.dispatchEvent(new MouseEvent('pointermove', { buttons: 1, metaKey: true }));
  view.postRender();
  await view.flushHighlights();
  expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(false);
  expect(view.root.querySelector('[data-codiff-identifier]')).toBeNull();
  expect(view.line.firstChild).toBe(text);

  window.dispatchEvent(new MouseEvent('pointerup', { buttons: 0, metaKey: true }));
  await view.flushHighlights();
  expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(true);
  expect(view.root.querySelector('[data-codiff-identifier]')?.textContent).toBe('formatGreeting');

  // Losing pointer capture or window focus must not leave dragging latched.
  for (const resetEvent of ['pointercancel', 'blur']) {
    window.dispatchEvent(new MouseEvent('pointerdown', { buttons: 1, metaKey: true }));
    window.dispatchEvent(new Event(resetEvent));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
    await view.flushHighlights();
    expect(view.host.hasAttribute('data-codiff-definition-mode')).toBe(true);
  }
});

test('line content clicks only ignore text selected on the clicked line', async () => {
  const onCreateComment = vi.fn();
  const file = createChangedFileWithPatch(
    'src/click.ts',
    'diff --git a/src/click.ts b/src/click.ts\n@@ -1,2 +1,2 @@\n-old one\n-old two\n+new one\n+new two\n',
  );
  const container = document.createElement('div');
  const shadowHost = document.createElement('div');
  const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
  const lineElement = document.createElement('span');
  const lineText = document.createTextNode('selected code');
  lineElement.append(lineText);
  const otherLineElement = document.createElement('span');
  otherLineElement.textContent = 'other code';
  shadowRoot.append(lineElement, otherLineElement);
  document.body.append(container, shadowHost);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      window.getSelection()?.removeAllRanges();
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
      shadowHost.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<ReviewCodeViewHarness files={[file]} onCreateComment={onCreateComment} />);
  });
  const { item, onGutterUtilityClick, onLineClick, onLineSelectionEnd } =
    getReviewCodeViewHandlers();
  const range = { end: 1, side: 'additions' as const, start: 1 };
  await act(async () => {
    onLineClick(
      {
        annotationSide: 'additions',
        event: nonInteractivePointerEvent,
        lineElement,
        lineNumber: 1,
      },
      { item },
    );
  });
  expect(onCreateComment).toHaveBeenCalledTimes(1);
  expect(onCreateComment).toHaveBeenLastCalledWith({
    filePath: 'src/click.ts',
    lineNumber: 1,
    sectionId: 'src/click.ts:unstaged',
    side: 'additions',
  });

  const getComposedRanges = vi.fn(() => [
    {
      collapsed: false,
      endContainer: lineText,
      endOffset: lineText.length,
      startContainer: lineText,
      startOffset: 0,
    } as StaticRange,
  ]);
  const selectedRange = document.createRange();
  selectedRange.selectNodeContents(lineElement);
  {
    using _selectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      getComposedRanges,
      getRangeAt: () => selectedRange,
      isCollapsed: true,
      rangeCount: 1,
      toString: () => '',
    } as unknown as Selection);

    await act(async () => {
      onLineClick(
        {
          annotationSide: 'additions',
          event: nonInteractivePointerEvent,
          lineElement,
          lineNumber: 1,
        },
        { item },
      );
    });
    expect(getComposedRanges).toHaveBeenCalledWith({ shadowRoots: [shadowRoot] });
    expect(onCreateComment).toHaveBeenCalledTimes(1);

    await act(async () => {
      onLineClick(
        {
          annotationSide: 'additions',
          event: nonInteractivePointerEvent,
          lineElement: otherLineElement,
          lineNumber: 2,
        },
        { item },
      );
    });
    expect(onCreateComment).toHaveBeenCalledTimes(2);
    expect(onCreateComment).toHaveBeenLastCalledWith({
      filePath: 'src/click.ts',
      lineNumber: 2,
      sectionId: 'src/click.ts:unstaged',
      side: 'additions',
    });
  }

  await act(async () => {
    onLineSelectionEnd(range, { item });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(onCreateComment).toHaveBeenCalledTimes(3);
  expect(onCreateComment).toHaveBeenLastCalledWith({
    filePath: 'src/click.ts',
    lineNumber: 1,
    sectionId: 'src/click.ts:unstaged',
    side: 'additions',
  });
  await act(async () => {
    onGutterUtilityClick(range, { item });
    // The pointer-up after a gutter drag also ends a line selection; only
    // the gutter callback may create the comment.
    onLineSelectionEnd(range, { item });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(onCreateComment).toHaveBeenCalledTimes(4);
});

test('line drag selection stays uniform in both directions and keeps the commented range highlighted', async () => {
  const file = createChangedFile('src/drag.ts', {
    patch:
      'diff --git a/src/drag.ts b/src/drag.ts\n@@ -1,3 +1,3 @@\n-old1\n-old2\n-old3\n+new1\n+new2\n+new3\n',
  });
  const onCreateComment = vi.fn();
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  for (const attr of ['data-deletions', 'data-additions'] as const) {
    const code = document.createElement('code');
    code.setAttribute('data-code', '');
    code.setAttribute(attr, '');
    for (const line of [1, 2, 3]) {
      const gutter = document.createElement('div');
      gutter.setAttribute('data-column-number', String(line));
      const content = document.createElement('div');
      content.setAttribute('data-line', String(line));
      code.append(gutter, content);
    }
    shadow.append(code);
  }

  const initialComment: ReviewComment = {
    body: 'Range note',
    filePath: file.path,
    id: 'comment-drag',
    lineNumber: 3,
    sectionId: 'src/drag.ts:unstaged',
    side: 'additions',
    startLineNumber: 2,
  };

  await using view = await renderReact(
    <ReviewCodeViewHarness
      comments={[initialComment]}
      files={[file]}
      onCreateComment={onCreateComment}
    />,
  );

  const { item, onLineSelectionChange, onLineSelectionEnd, onLineSelectionStart, onPostRender } =
    getReviewCodeViewHandlers();
  codeViewMock.renderedElements.set((item as { id: string }).id, host);

  const renderCountBeforeDrag = codeViewMock.renderCount;
  await act(async () => {
    onLineSelectionStart({ end: 2, side: 'additions', start: 2 }, { item });
  });
  expect(host.getAttribute('data-codiff-line-selecting')).toBe('');

  await act(async () => {
    onLineSelectionChange({ end: 1, side: 'additions', start: 2 }, { item });
  });
  expect(host.getAttribute('data-codiff-line-selecting')).toBe('');
  expect(codeViewMock.renderCount).toBe(renderCountBeforeDrag);

  await act(async () => {
    onLineSelectionChange({ end: 3, side: 'additions', start: 2 }, { item });
    onLineSelectionEnd({ end: 3, side: 'additions', start: 2 }, { item });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(host.hasAttribute('data-codiff-line-selecting')).toBe(false);

  const highlightedLines = () =>
    [...shadow.querySelectorAll<HTMLElement>('[data-line][data-codiff-comment-line]')].map(
      (element) =>
        `${element.closest('[data-additions]') ? 'add' : 'del'}:${element.getAttribute('data-line')}`,
    );
  expect(highlightedLines()).toEqual(['add:2', 'add:3']);

  for (const el of shadow.querySelectorAll('[data-codiff-comment-line]')) {
    el.removeAttribute('data-codiff-comment-line');
  }
  await act(async () => {
    onPostRender(host, null, 'render', { item });
  });
  expect(highlightedLines()).toEqual(['add:2', 'add:3']);

  const textarea = view.container.querySelector<HTMLTextAreaElement>('.review-comment-input');
  if (!textarea) {
    throw new Error('Expected comment textarea.');
  }
  await act(async () => {
    textarea.focus();
  });
  await act(async () => {
    textarea.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(highlightedLines()).toEqual([]);

  // Cancelled drag clears the selecting state via window pointercancel.
  await act(async () => {
    onLineSelectionStart({ end: 1, side: 'additions', start: 1 }, { item });
  });
  expect(host.getAttribute('data-codiff-line-selecting')).toBe('');
  await act(async () => {
    window.dispatchEvent(new Event('pointercancel'));
  });
  expect(host.hasAttribute('data-codiff-line-selecting')).toBe(false);
});

test('applyActiveCommentLineHighlight isolates sides in unified diff markup', async () => {
  const { applyActiveCommentLineHighlight } = await import('../lib/review-comments.ts');
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const code = document.createElement('code');
  code.setAttribute('data-code', '');
  code.setAttribute('data-unified', '');
  for (const [line, type] of [
    ['1', 'change-deletion'],
    ['2', 'change-deletion'],
    ['1', 'change-addition'],
    ['2', 'context'],
  ] as const) {
    const row = document.createElement('div');
    row.setAttribute('data-line', line);
    row.setAttribute('data-line-type', type);
    code.append(row);
  }
  shadow.append(code);

  applyActiveCommentLineHighlight([{ element: host, id: 'item-1' }], {
    endLine: 2,
    itemId: 'item-1',
    side: 'deletions',
    startLine: 1,
  });
  expect(
    [...shadow.querySelectorAll('[data-codiff-comment-line]')].map(
      (el) => `${el.getAttribute('data-line-type')}:${el.getAttribute('data-line')}`,
    ),
  ).toEqual(['change-deletion:1', 'change-deletion:2']);

  applyActiveCommentLineHighlight([{ element: host, id: 'item-1' }], {
    endLine: 2,
    itemId: 'item-1',
    side: 'additions',
    startLine: 1,
  });
  expect(
    [...shadow.querySelectorAll('[data-codiff-comment-line]')].map(
      (el) => `${el.getAttribute('data-line-type')}:${el.getAttribute('data-line')}`,
    ),
  ).toEqual(['change-addition:1', 'context:2']);

  applyActiveCommentLineHighlight([{ element: host, id: 'item-1' }], null);
  expect(shadow.querySelectorAll('[data-codiff-comment-line]')).toHaveLength(0);
});

test('viewed state and collapse synchronize when switching between tree and walkthrough', async () => {
  const file = createChangedFile('src/shared.ts', {
    patch: '@@ -1 +1 @@\n-old\n+new\n@@ -10 +10 @@\n-before\n+after\n',
  });
  const blocks = [1, 2].map((ordinal) => ({
    file,
    id: `block-${ordinal}`,
    itemIdPrefix: `block-${ordinal}`,
    reviewIdentity: getWalkthroughReviewIdentity(file, [`${file.sections[0].id}:h${ordinal}`]),
  }));
  function Harness({ walkthrough = false }: { walkthrough?: boolean }) {
    const {
      collapsed,
      expandedReviewKeys,
      itemVersionByKey,
      toggleCollapsed,
      toggleViewed,
      viewed,
    } = useReviewFileState();
    return (
      <ReviewCodeViewHarness
        blocks={walkthrough ? blocks : undefined}
        collapsed={collapsed}
        expandedReviewKeys={expandedReviewKeys}
        files={walkthrough ? [] : [file]}
        itemVersionByKey={itemVersionByKey}
        onToggleCollapsed={toggleCollapsed}
        onToggleViewed={toggleViewed}
        viewed={viewed}
      />
    );
  }
  await using view = await renderReact(<Harness />);
  const buttons = () => [
    ...view.container.querySelectorAll<HTMLButtonElement>('.codiff-viewed-button'),
  ];
  const collapsedCount = () => view.container.querySelectorAll('[aria-label="Expand file"]').length;
  await act(async () => buttons()[0].click());
  await view.rerender(<Harness walkthrough />);
  expect(buttons().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'true']);
  expect(collapsedCount()).toBe(2);
  // A viewed block can still be opened explicitly.
  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="Expand file"]')!.click(),
  );
  expect(collapsedCount()).toBe(1);
  await act(async () => buttons()[0].click());
  await view.rerender(<Harness />);
  expect(buttons()[0].getAttribute('aria-pressed')).toBe('false');
  expect(collapsedCount()).toBe(0);
  await view.rerender(<Harness walkthrough />);
  expect(buttons().map((button) => button.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
  await act(async () => buttons()[0].click());
  await view.rerender(<Harness />);
  expect(buttons()[0].getAttribute('aria-pressed')).toBe('true');
  expect(collapsedCount()).toBe(1);
  await act(async () => buttons()[0].click());
  await view.rerender(<Harness walkthrough />);
  expect(buttons().map((button) => button.getAttribute('aria-pressed'))).toEqual([
    'false',
    'false',
  ]);
  expect(collapsedCount()).toBe(0);
});

// Comparison sections are identified by the head they were read at.
const createComparisonFiles = (headRef: string) =>
  ['src/first.ts', 'src/second.ts'].map((path) => {
    const file = createChangedFile(path, { kind: 'commit' });
    return { ...file, sections: [{ ...file.sections[0], id: `${path}:${headRef}` }] };
  });

const createBranchSource = (headRef: string) =>
  ({ baseRef: 'base', headRef, ref: 'main', type: 'branch-diff' }) satisfies ReviewSource;

test('a refreshed comparison with a new head keeps the file being read in place', async () => {
  await using view = await renderReact(
    <ReviewCodeViewHarness
      files={createComparisonFiles('head1')}
      scrollTarget={{ path: 'src/second.ts', request: 1 }}
      selectedPath="src/second.ts"
      source={createBranchSource('head1')}
    />,
  );
  await waitFor(() => expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(1));
  const { offset } = codeViewMock.scrollTo.mock.lastCall![0];
  codeViewMock.renderedElements.set('diff:src/second.ts:head1', document.createElement('div'));

  await view.rerender(
    <ReviewCodeViewHarness
      files={createComparisonFiles('head2')}
      scrollTarget={{ path: 'src/second.ts', request: 1 }}
      selectedPath="src/second.ts"
      source={createBranchSource('head2')}
    />,
  );
  expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(2);
  expect(codeViewMock.scrollTo).toHaveBeenLastCalledWith({
    align: 'start',
    behavior: 'instant',
    id: 'diff:src/second.ts:head2',
    offset,
    type: 'item',
  });

  // Another comparison starts from its own top, even where it shares a path.
  await view.rerender(
    <ReviewCodeViewHarness
      files={createComparisonFiles('head3')}
      scrollTarget={{ path: 'src/second.ts', request: 1 }}
      selectedPath="src/second.ts"
      source={{ ref: 'head3', type: 'commit' }}
    />,
  );
  expect(codeViewMock.scrollTo).toHaveBeenCalledTimes(2);
});
