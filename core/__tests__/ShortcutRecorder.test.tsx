// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { ShortcutRecorder } from '../app/components/ShortcutRecorder.tsx';

const reactEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
});

function Harness({
  initial = 'Mod+k',
  onChange = () => {},
  onCommit,
}: {
  initial?: string;
  onChange?: (value: string) => void;
  onCommit: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [recording, setRecording] = useState(false);
  return (
    <ShortcutRecorder
      label="Command bar"
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      onCommit={(next) => {
        setValue(next);
        onCommit(next);
      }}
      onRecordingChange={setRecording}
      recording={recording}
      value={value}
    />
  );
}

const renderHarness = async (element: React.ReactNode) => {
  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });

  return {
    container,
    async [Symbol.asyncDispose]() {
      await act(async () => root?.unmount());
      container.remove();
    },
  };
};

test('shows the play button only when focused, then records, clears, and confirms', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onCommit = vi.fn();
  await using view = await renderHarness(<Harness initial="Mod+k" onCommit={onCommit} />);

  const input = view.container.querySelector<HTMLInputElement>('input')!;
  expect(input.value).toBe('Mod+k');
  expect(view.container.querySelector('[aria-label="Record shortcut for Command bar"]')).toBeNull();

  // Focus reveals the play icon button.
  await act(async () => {
    input.focus();
  });
  const play = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Record shortcut for Command bar"]',
  );
  expect(play).not.toBeNull();

  // Clicking play enters recording mode.
  await act(async () => {
    play!.click();
  });
  expect(view.container.querySelector('.ib-rec-badge')?.textContent).toBe('REC');
  expect(view.container.querySelector('.ib-shortcut-preview')?.textContent).toBe('Mod+k');

  // Holding modifiers previews them live before a final key is pressed.
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'ShiftLeft',
        key: 'Shift',
        metaKey: true,
        shiftKey: true,
      }),
    );
  });
  expect(view.container.querySelector('.ib-shortcut-preview')?.textContent).toBe('Mod+Shift+…');

  // Pressing a combo records it without saving yet.
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'KeyP',
        key: 'p',
        metaKey: true,
        shiftKey: true,
      }),
    );
  });
  expect(view.container.querySelector('.ib-shortcut-preview')?.textContent).toBe('Mod+Shift+p');
  expect(onCommit).not.toHaveBeenCalled();

  // Clicking stop confirms and commits the recorded keybinding.
  await act(async () => {
    view.container.querySelector<HTMLButtonElement>('[aria-label="Confirm shortcut"]')!.click();
  });
  expect(onCommit).toHaveBeenCalledWith('Mod+Shift+p');
  expect(view.container.querySelector<HTMLInputElement>('input')?.value).toBe('Mod+Shift+p');
});

test('supports clearing with the backspace button and cancelling without saving', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const onCommit = vi.fn();
  await using view = await renderHarness(<Harness initial="Mod+Alt+Enter" onCommit={onCommit} />);

  // Enter recording, record Escape (must preventDefault), then cancel.
  await act(async () => {
    view.container.querySelector<HTMLInputElement>('input')!.focus();
  });
  await act(async () => {
    view.container
      .querySelector<HTMLButtonElement>('[aria-label="Record shortcut for Command bar"]')!
      .click();
  });

  const escapeEvent = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    code: 'Escape',
    key: 'Escape',
  });
  await act(async () => {
    window.dispatchEvent(escapeEvent);
  });
  expect(escapeEvent.defaultPrevented).toBe(true);
  expect(view.container.querySelector('.ib-shortcut-preview')?.textContent).toBe('Escape');

  await act(async () => {
    view.container.querySelector<HTMLButtonElement>('[aria-label="Cancel recording"]')!.click();
  });
  expect(onCommit).not.toHaveBeenCalled();
  expect(view.container.querySelector<HTMLInputElement>('input')?.value).toBe('Mod+Alt+Enter');

  // Enter recording again, clear via Backspace button, then confirm empty binding.
  await act(async () => {
    view.container.querySelector<HTMLInputElement>('input')!.focus();
  });
  await act(async () => {
    view.container
      .querySelector<HTMLButtonElement>('[aria-label="Record shortcut for Command bar"]')!
      .click();
  });
  await act(async () => {
    view.container.querySelector<HTMLButtonElement>('[aria-label="Clear shortcut"]')!.click();
  });
  expect(view.container.querySelector('.ib-shortcut-preview')?.textContent).toBe('Press keys…');

  await act(async () => {
    view.container.querySelector<HTMLButtonElement>('[aria-label="Confirm shortcut"]')!.click();
  });
  expect(onCommit).toHaveBeenCalledWith('');
  expect(view.container.querySelector<HTMLInputElement>('input')?.value).toBe('');
});
