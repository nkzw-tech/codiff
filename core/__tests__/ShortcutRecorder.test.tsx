// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { ShortcutRecorder } from '../app/components/ShortcutRecorder.tsx';
import { renderReact, setInputValue } from './helpers/react.tsx';

const reactEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderRecorder() {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onCommit = vi.fn();
  const view = await renderReact(
    <ShortcutRecorder label="Command bar" onCommit={onCommit} value={['Mod+k', 'Alt+Plus']} />,
  );
  const button = (label: string) =>
    view.container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  const click = (label: string) => act(async () => button(label).click());
  const preview = () => view.container.querySelector('.ib-shortcut-preview');
  return { ...view, button, click, onCommit, preview };
}

const key = async (key: string, options: KeyboardEventInit = {}, type = 'keydown') => {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, key, ...options });
  await act(async () => {
    document.activeElement!.dispatchEvent(event);
  });
  return event;
};

test.each(['a', 'Meta'])(
  'keeps the captured chord visible when %s is released first',
  async (first) => {
    await using view = await renderRecorder();
    const label = 'Record shortcut for Command bar';
    expect(view.button(label).textContent).toBe('⌘Kor⌥+');
    await view.click(label);
    expect(view.preview()?.textContent).toBe('Press keys…');
    await key('Meta', { metaKey: true });
    expect(view.preview()?.textContent).toBe('⌘');
    const press = await key('a', { code: 'KeyA', metaKey: true });
    expect(press.defaultPrevented).toBe(true);
    expect(view.preview()?.textContent).toBe('⌘A');
    const cap = view.preview()?.lastElementChild?.lastElementChild;
    await key(first, { metaKey: first === 'a' }, 'keyup');
    expect(view.preview()?.textContent).toBe('⌘A');
    await key(first === 'a' ? 'Meta' : 'a', {}, 'keyup');
    expect(view.preview()?.textContent).toBe('⌘A');
    expect(view.preview()?.lastElementChild?.lastElementChild).toBe(cap);
    expect(view.onCommit).not.toHaveBeenCalled();
    await view.click('Confirm shortcut');
    expect(view.onCommit).toHaveBeenCalledExactlyOnceWith('Mod+a');
    expect(document.activeElement).toBe(view.button(label));
  },
);

test('a modifier preview is transient and a new chord replaces the previous one', async () => {
  await using view = await renderRecorder();
  await view.click('Record shortcut for Command bar');
  await key('Shift', { shiftKey: true });
  await key('Shift', {}, 'keyup');
  expect(view.preview()?.textContent).toBe('Press keys…');
  await key('k');
  await key('Control', { ctrlKey: true });
  await key('Shift', { ctrlKey: true, shiftKey: true });
  await key('Shift', { ctrlKey: true }, 'keyup');
  expect(view.preview()?.textContent).toBe('⌃');
  await key('Control', {}, 'keyup');
  expect(view.preview()?.textContent).toBe('K');
  await key('p', { metaKey: true, shiftKey: true });
  await key('Shift', { metaKey: true }, 'keyup');
  expect(view.preview()?.textContent).toBe('⌘⇧P');
  await view.click('Confirm shortcut');
  expect(view.onCommit).toHaveBeenCalledExactlyOnceWith('Mod+Shift+p');
});

test('Escape cancels without dismissing Settings, and clearing requires confirmation', async () => {
  await using view = await renderRecorder();
  await view.click('Record shortcut for Command bar');
  await key('x');
  expect((await key('Escape')).defaultPrevented).toBe(true);
  expect(view.preview()).toBeNull();
  expect(view.onCommit).not.toHaveBeenCalled();
  await view.click('Record shortcut for Command bar');
  await view.click('Clear shortcut');
  expect(view.preview()?.textContent).toBe('Unassigned');
  await view.click('Confirm shortcut');
  expect(view.onCommit).toHaveBeenCalledExactlyOnceWith('');
});

test('manual editing preserves the raw shortcut list until confirmation', async () => {
  await using view = await renderRecorder();
  await view.click('Type shortcut for Command bar');
  const input = view.container.querySelector('input')!;
  expect(input.value).toBe('Mod+k, Alt+Plus');
  await setInputValue(input, 'Tab');
  await view.click('Cancel recording');
  expect(view.onCommit).not.toHaveBeenCalled();
  await view.click('Type shortcut for Command bar');
  await setInputValue(view.container.querySelector('input')!, 'Escape');
  await key('Enter');
  expect(view.onCommit).toHaveBeenCalledExactlyOnceWith('Escape');
});

test('Tab reaches controls and leaving the field releases the keyboard', async () => {
  await using view = await renderRecorder();
  const other = document.createElement('input');
  view.container.append(other);
  await view.click('Record shortcut for Command bar');
  expect(document.activeElement).toBe(view.preview());
  await key('k');
  expect((await key('Tab')).defaultPrevented).toBe(false);
  await act(async () => view.button('Confirm shortcut').focus());
  expect((await key('Enter')).defaultPrevented).toBe(false);
  await act(async () => other.focus());
  expect((await key('x')).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(other);
  expect(view.preview()).toBeNull();
  expect(view.onCommit).not.toHaveBeenCalled();
});
