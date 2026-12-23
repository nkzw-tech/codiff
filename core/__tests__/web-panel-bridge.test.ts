/** @vitest-environment jsdom */
import { afterEach, expect, test, vi } from 'vite-plus/test';
import type { StoredReviewDraft } from '../types.ts';
import { connectWebPanel } from '../web-panel.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  location.hash = '';
});

const draft = (body: string): StoredReviewDraft => ({
  body,
  filePath: 'value.txt',
  id: 'comment',
  lineNumber: 1,
  sectionId: 'value.txt:unstaged',
  side: 'additions',
});

async function connect(respond: (method: string) => Response | Promise<Response>) {
  const calls: Array<string> = [];
  let events!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      events = controller;
    },
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/connect') {
      return new Response(stream, { headers: { 'X-Codiff-Client': 'client' } });
    }
    const method = url.replace('/api/', '');
    if (method === 'bootstrap') {
      return Response.json({ config: { settings: {} }, launchOptions: {} });
    }
    const response = await respond(method);
    calls.push(method === 'changeReviewDraft' ? JSON.parse(String(init.body))[3].body : method);
    return response;
  });
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  location.hash = 'token';
  await connectWebPanel();
  return {
    alert,
    calls,
    send: (text: string) => events.enqueue(new TextEncoder().encode(text)),
    warnsBeforeUnload: () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
  };
}

test('reloads for a new panel token but not for a heading link', async () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { hash: '', reload });
  await connect(() => Response.json(null));
  location.hash = '#heading';
  window.dispatchEvent(new Event('hashchange'));
  expect(reload).not.toHaveBeenCalled();
  location.hash = `#${'a'.repeat(43)}`;
  window.dispatchEvent(new Event('hashchange'));
  expect(reload).toHaveBeenCalled();
});

test('saves drafts in order before reading the repository and joins split events', async () => {
  let delay = 20;
  const panel = await connect(async () => {
    delay -= 5;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return Response.json(null);
  });
  window.codiff.changeReviewDraft!('scope', 'comment', null, draft('a'));
  window.codiff.changeReviewDraft!('scope', 'comment', 'a', draft('ab'));
  expect(panel.warnsBeforeUnload()).toBe(true);
  await window.codiff.getRepositoryState();
  expect(panel.calls).toEqual(['a', 'ab', 'getRepositoryState']);
  expect(panel.warnsBeforeUnload()).toBe(false);

  const changed = vi.fn();
  window.codiff.onRepositoryChanged(changed);
  panel.send('{"root":');
  panel.send('"/repo"}\n');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ root: '/repo' }));
});

test('reports a failed draft once and warns before closing until it is saved', async () => {
  let failing = true;
  const panel = await connect((method) =>
    failing && method === 'changeReviewDraft'
      ? Response.json({ error: 'Not saved.' }, { status: 400 })
      : Response.json(null),
  );
  window.codiff.changeReviewDraft!('scope', 'comment', null, draft('a'));
  window.codiff.changeReviewDraft!('scope', 'comment', 'a', draft('ab'));
  await window.codiff.getRepositoryState();
  expect(panel.alert).toHaveBeenCalledExactlyOnceWith('Error: Not saved.');
  expect(panel.warnsBeforeUnload()).toBe(true);

  failing = false;
  window.codiff.changeReviewDraft!('scope', 'comment', 'ab', draft('abc'));
  await window.codiff.getRepositoryState();
  expect(panel.calls).toContain('abc');
  expect(panel.warnsBeforeUnload()).toBe(false);
});
