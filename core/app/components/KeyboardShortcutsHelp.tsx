import { formatShortcut, getShortcutLabel } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';

type ShortcutDescriptor = {
  action: keyof CodiffKeymap;
  label: string;
};

type ShortcutGroup = {
  shortcuts: ReadonlyArray<ShortcutDescriptor>;
  title: string;
};

const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    shortcuts: [
      { action: 'switchToInbox', label: 'Switch to Inbox' },
      { action: 'switchToReview', label: 'Switch to Review' },
      { action: 'commandBar', label: 'Command bar' },
      { action: 'fileFilter', label: 'Filter files' },
      { action: 'toggleViewed', label: 'Toggle viewed' },
      { action: 'nextHunk', label: 'Next hunk / comment' },
      { action: 'prevHunk', label: 'Previous hunk / comment' },
      { action: 'toggleSidebar', label: 'Toggle sidebar' },
      { action: 'toggleWordWrap', label: 'Toggle word wrap' },
      { action: 'openFile', label: 'Open file in editor' },
      { action: 'shortcutsHelp', label: 'Show this help' },
    ],
    title: 'Navigation',
  },
  {
    shortcuts: [
      { action: 'editFile', label: 'Edit highlighted file' },
      { action: 'doneEditing', label: 'Done editing' },
    ],
    title: 'Editing',
  },
  {
    shortcuts: [
      { action: 'diffSearch', label: 'Find in diffs' },
      { action: 'nextSearchMatch', label: 'Next match' },
      { action: 'prevSearchMatch', label: 'Previous match' },
      { action: 'closeSearch', label: 'Close search' },
    ],
    title: 'Search',
  },
  {
    shortcuts: [
      { action: 'submitComment', label: 'Submit comment or selected review action' },
      { action: 'askAgent', label: 'Ask the agent' },
      { action: 'discardComment', label: 'Discard comment' },
    ],
    title: 'Review & discuss',
  },
];

export function KeyboardShortcutsHelp({
  keymap,
  visible,
  walkthrough = false,
  web = false,
}: {
  keymap: CodiffKeymap;
  visible: boolean;
  walkthrough?: boolean;
  web?: boolean;
}) {
  if (!visible) {
    return null;
  }

  return (
    <div className="shortcuts-help-overlay">
      <div className="shortcuts-help">
        <div className="shortcuts-help-header">
          <span className="shortcuts-help-title">Review shortcuts</span>
          <span className="shortcuts-help-hint">Release to dismiss</span>
        </div>
        <ShortcutList keymap={keymap} walkthrough={walkthrough} web={web} />
      </div>
    </div>
  );
}

const webGroups = SHORTCUT_GROUPS.map((group) => ({
  ...group,
  shortcuts: group.shortcuts.filter(
    ({ action }) =>
      ![
        'askAgent',
        'openFile',
        'editFile',
        'doneEditing',
        'switchToInbox',
        'switchToReview',
      ].includes(action),
  ),
})).filter((group) => group.shortcuts.length);

export function ShortcutList({
  keymap,
  walkthrough = false,
  web = false,
}: {
  keymap: CodiffKeymap;
  walkthrough?: boolean;
  web?: boolean;
}) {
  const groups = web ? webGroups : SHORTCUT_GROUPS;
  return (
    <div className="shortcuts-help-grid">
      {groups.map((group) => (
        <section className="shortcuts-help-group" key={group.title}>
          <h2 className="shortcuts-help-group-title">{group.title}</h2>
          <ul className="shortcuts-help-list">
            {group.shortcuts.map((shortcut) => (
              <li className="shortcuts-help-row" key={shortcut.action}>
                <span className="shortcuts-help-label">
                  {walkthrough && shortcut.action === 'nextHunk'
                    ? 'Next step'
                    : walkthrough && shortcut.action === 'prevHunk'
                      ? 'Previous step'
                      : shortcut.label}
                </span>
                <span className="shortcuts-help-keys">
                  {[keymap[shortcut.action] ?? ''].flat().map((combo) => (
                    <kbd className="shortcuts-help-key" key={combo}>
                      {formatShortcut(combo).replaceAll('+', '')}
                    </kbd>
                  ))}
                </span>
              </li>
            ))}
            {!walkthrough && group.title === 'Navigation' && (
              <li className="shortcuts-help-row">
                <span className="shortcuts-help-label">Next unviewed file</span>
                <span className="shortcuts-help-keys">
                  <kbd className="shortcuts-help-key">
                    {getShortcutLabel(keymap, 'toggleViewed').replaceAll('+', '')}
                  </kbd>{' '}
                  then{' '}
                  <kbd className="shortcuts-help-key">
                    {formatShortcut([keymap.nextHunk].flat().at(-1) ?? '').replaceAll('+', '')}
                  </kbd>
                </span>
              </li>
            )}
          </ul>
        </section>
      ))}
    </div>
  );
}
