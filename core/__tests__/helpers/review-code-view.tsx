import type { CodeViewItem } from '@pierre/diffs';
import React, { type ComponentProps } from 'react';
import { vi } from 'vite-plus/test';
import { ReviewCodeView } from '../../app/components/ReviewCodeView.tsx';
import { defaultKeymap } from '../../config/defaults.ts';
import type { ChangedFile, ReviewSource } from '../../types.ts';

export type { ReviewDiffBlock } from '../../app/components/ReviewCodeView.tsx';

const codeViewMockState = vi.hoisted(() => ({
  closeSearch: vi.fn(),
  hiddenAnnotationItemIds: new Set<string>(),
  lastItems: [] as ReadonlyArray<CodeViewItem<unknown>>,
  lastOptions: null as Record<string, unknown> | null,
  navigateSearch: vi.fn(),
  openSearch: vi.fn(),
  postRenderNodes: [] as Array<HTMLElement>,
  renderCount: 0,
  renderedElements: new Map<string, HTMLElement>(),
  scrollTo: vi.fn(),
  setSelectedLines: vi.fn(),
  unrenderedItemIds: new Set<string>(),
}));
export const codeViewMock = codeViewMockState;

export const resetCodeViewMock = () => {
  codeViewMock.closeSearch.mockClear();
  codeViewMock.hiddenAnnotationItemIds.clear();
  codeViewMock.lastItems = [];
  codeViewMock.lastOptions = null;
  codeViewMock.navigateSearch.mockClear();
  codeViewMock.openSearch.mockClear();
  codeViewMock.postRenderNodes = [];
  codeViewMock.renderedElements.clear();
  codeViewMock.renderCount = 0;
  codeViewMock.scrollTo.mockClear();
  codeViewMock.setSelectedLines.mockClear();
  codeViewMock.unrenderedItemIds.clear();
};

vi.mock('@pierre/diffs/react', async () => {
  const React = await import('react');

  return {
    CodeView: React.forwardRef(function MockCodeView(
      props: {
        className?: string;
        containerRef?: React.Ref<HTMLDivElement>;
        items: Array<CodeViewItem<unknown>>;
        onScroll?: (scrollTop: number, viewer: unknown) => void;
        options?: {
          onPostRender?: (
            node: HTMLElement,
            instance: unknown,
            phase: unknown,
            context: { item: CodeViewItem<unknown> },
          ) => void;
        };
        renderAnnotation?: (
          annotation: { metadata: unknown },
          fileOrDiff: unknown,
          item: CodeViewItem<unknown>,
        ) => React.ReactNode;
        renderCodeViewHeader?: () => React.ReactNode;
        renderCustomHeader?: (item: CodeViewItem<unknown>) => React.ReactNode;
        style?: React.CSSProperties;
      },
      ref: React.ForwardedRef<unknown>,
    ) {
      const itemsRef = React.useRef(props.items);
      const renderedIdsRef = React.useRef(new Set<string>());
      const scrollAttemptByIdRef = React.useRef(new Map<string, number>());
      const scrollTopRef = React.useRef(0);

      // Pierre also reports newly mounted items when scrolling without
      // replacing the items or their options.
      const viewport = JSON.stringify([...codeViewMock.unrenderedItemIds]);
      React.useLayoutEffect(() => {
        codeViewMock.renderCount += 1;
        itemsRef.current = props.items;
        codeViewMock.lastItems = props.items;
        codeViewMock.lastOptions = props.options ?? null;
        codeViewMock.postRenderNodes.length = props.items.length;
        props.items.forEach((item, index) => {
          if (codeViewMock.unrenderedItemIds.has(item.id)) {
            return;
          }
          const node = codeViewMock.postRenderNodes[index] ?? document.createElement('div');
          codeViewMock.postRenderNodes[index] = node;
          props.options?.onPostRender?.(node, {}, 'update', { item });
        });
      }, [props.items, props.options, viewport]);

      const viewer = React.useMemo(
        () => ({
          getRenderedItems: () =>
            itemsRef.current
              .filter(
                (item) =>
                  renderedIdsRef.current.has(item.id) || codeViewMock.renderedElements.has(item.id),
              )
              .map((item) => ({
                element:
                  codeViewMock.renderedElements.get(item.id) ?? document.createElement('div'),
                id: item.id,
                instance: { getNumericScrollAnchor: () => undefined },
                item,
                type: item.type,
                version: item.version,
              })),
          getScrollTop: () => scrollTopRef.current,
          getTopForItem: (id: string) => {
            const index = itemsRef.current.findIndex((item) => item.id === id);
            return index === -1 ? undefined : index * 200 + 20;
          },
        }),
        [],
      );

      React.useImperativeHandle(
        ref,
        () => ({
          clearSelectedLines: () => {},
          closeSearch: codeViewMock.closeSearch,
          getInstance: () => viewer,
          getItem: (id: string) => itemsRef.current.find((item) => item.id === id),
          isSearchOpen: () => false,
          navigateSearch: codeViewMock.navigateSearch,
          openSearch: codeViewMock.openSearch,
          scrollTo: (target: { behavior?: string; id: string; offset?: number }) => {
            codeViewMock.scrollTo(target);
            const attempts = (scrollAttemptByIdRef.current.get(target.id) ?? 0) + 1;
            scrollAttemptByIdRef.current.set(target.id, attempts);
            const itemTop = viewer.getTopForItem(target.id) ?? 0;
            scrollTopRef.current = Math.max(0, itemTop - (target.offset ?? 0));
            if (attempts >= 2) {
              renderedIdsRef.current.add(target.id);
            }
            props.onScroll?.(scrollTopRef.current, viewer);
          },
          setSelectedLines: codeViewMock.setSelectedLines,
        }),
        [props, viewer],
      );

      return React.createElement(
        'div',
        { className: props.className, ref: props.containerRef, style: props.style },
        props.renderCodeViewHeader
          ? React.createElement(
              'div',
              { 'data-diffs-code-view-header': '' },
              props.renderCodeViewHeader(),
            )
          : null,
        props.items.map((item) => {
          if (codeViewMock.unrenderedItemIds.has(item.id)) {
            return null;
          }
          const customHeader = props.renderCustomHeader?.(item);
          return React.createElement(
            'div',
            { key: item.id },
            customHeader == null
              ? null
              : React.createElement('div', { slot: 'header-custom' }, customHeader),
            !codeViewMock.hiddenAnnotationItemIds.has(item.id) &&
              'annotations' in item &&
              Array.isArray(item.annotations)
              ? item.annotations.map((annotation, index) =>
                  React.createElement(
                    React.Fragment,
                    { key: index },
                    props.renderAnnotation?.(
                      annotation,
                      'fileDiff' in item ? item.fileDiff : item.file,
                      item,
                    ),
                  ),
                )
              : null,
          );
        }),
      );
    }),
    EditProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    WorkerPoolContextProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

const source = { type: 'working-tree' } satisfies ReviewSource;

type ReviewCodeViewHarnessProps = Partial<ComponentProps<typeof ReviewCodeView>> & {
  files: ReadonlyArray<ChangedFile>;
};

export function ReviewCodeViewHarness({ files, ...overrides }: ReviewCodeViewHarnessProps) {
  return (
    <ReviewCodeView
      agentId="codex"
      agentLabel="Codex"
      collapsed={new Set()}
      comments={[]}
      commitMetadata={null}
      diffStyle="split"
      diffView="classic"
      files={files}
      focusCommentId={null}
      focusCommentRequest={0}
      gitIdentity={null}
      hunkNavigation={null}
      itemVersionByKey={{}}
      keymap={defaultKeymap}
      loadingSectionIds={new Set()}
      onAskCodex={() => {}}
      onCreateComment={() => {}}
      onDeleteComment={() => {}}
      onLoadSection={() => {}}
      onOpenFile={() => {}}
      onSaveCommentEdit={() => {}}
      onSelectPathFromScroll={() => {}}
      onSubmitComment={() => {}}
      onToggleCollapsed={() => {}}
      onToggleViewed={() => {}}
      onUpdateComment={() => {}}
      scrollTarget={null}
      selectedPath={null}
      showWhitespace={false}
      source={source}
      supportsReviewCommentActions={false}
      viewed={{}}
      walkthroughNotes={new Map()}
      wordWrap={false}
      {...overrides}
    />
  );
}
