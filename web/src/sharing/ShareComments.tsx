import type { ShareCommentMessage, ShareCommentThread } from '@nkzw/codiff-service/views';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { type ConnectionRef, type ViewRef, useListView, useView, useViews, view } from 'react-fate';

export const ShareCommentMessageView = view<ShareCommentMessage>()({
  authorImage: true,
  authorName: true,
  authorUsername: true,
  body: true,
  canEdit: true,
  createdAt: true,
  id: true,
  threadId: true,
  updatedAt: true,
});

export const ShareCommentMessageConnectionView = {
  items: { node: ShareCommentMessageView },
};

export const ShareCommentThreadView = view<ShareCommentThread>()({
  anchorJson: true,
  createdAt: true,
  filePath: true,
  id: true,
  kind: true,
  lineNumber: true,
  messages: ShareCommentMessageConnectionView,
  planId: true,
  resolvedAt: true,
  sectionId: true,
  side: true,
  startLineNumber: true,
  startSide: true,
  status: true,
  updatedAt: true,
  walkthroughId: true,
});

export const ShareCommentThreadConnectionView = {
  items: { node: ShareCommentThreadView },
};

export type ShareCommentMessageValue = ShareCommentMessage;
export type ShareCommentThreadValue = Omit<ShareCommentThread, 'messages'> & {
  messages: ReadonlyArray<ShareCommentMessageValue>;
};

const ThreadBridge = ({
  onChange,
  thread: threadRef,
}: {
  onChange: (thread: ShareCommentThreadValue) => void;
  thread: ViewRef<'ShareCommentThread'>;
}) => {
  const thread = useView(ShareCommentThreadView, threadRef);
  const [messageItems] = useListView(ShareCommentMessageConnectionView, thread.messages);
  const messages = useViews(
    ShareCommentMessageView,
    messageItems.map(({ node }) => node),
  );
  useEffect(() => onChange({ ...thread, messages }), [messages, onChange, thread]);
  return null;
};

export const ShareComments = ({
  children,
  connection,
}: {
  children: (threads: ReadonlyArray<ShareCommentThreadValue>) => ReactNode;
  connection: ConnectionRef<'ShareCommentThread'>;
}) => {
  const [threadItems] = useListView(ShareCommentThreadConnectionView, connection);
  const [threads, setThreads] = useState(() => new Map<string, ShareCommentThreadValue>());
  const ordered = threadItems.flatMap(({ node }) => {
    const thread = threads.get(String(node.id));
    return thread ? [thread] : [];
  });
  const handleThreadChange = useCallback((thread: ShareCommentThreadValue) => {
    setThreads((current) => {
      const next = new Map(current);
      next.set(thread.id, thread);
      return next;
    });
  }, []);

  return (
    <>
      {children(ordered)}
      {threadItems.map(({ node }) => (
        <ThreadBridge key={node.id} onChange={handleThreadChange} thread={node} />
      ))}
    </>
  );
};
