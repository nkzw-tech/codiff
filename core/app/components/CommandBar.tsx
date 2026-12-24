import { CommandPalette } from '@nkzw/design';
import { getShortcutLabel } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import type { Command } from '../../lib/command-registry.ts';

export function CommandBar({
  commands,
  keymap,
  onClose,
  visible,
}: {
  commands: ReadonlyArray<Command>;
  keymap: CodiffKeymap;
  onClose: () => void;
  visible: boolean;
}) {
  if (!visible) {
    return null;
  }

  return (
    <CommandPalette
      action={(id) => commands.find((command) => command.id === id)?.execute()}
      className="command-bar"
      commands={commands.map((command) => ({
        description: command.description?.() ?? undefined,
        label: command.title,
        shortcut: command.keymapAction ? getShortcutLabel(keymap, command.keymapAction) : undefined,
        value: command.id,
      }))}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      placeholder="Type a command…"
    />
  );
}
