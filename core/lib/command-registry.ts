import type { CodiffKeymap } from '../config/types.ts';

export type Command = {
  description?: () => string | null;
  execute: () => void;
  id: string;
  keymapAction?: keyof CodiffKeymap;
  title: string;
};

export type CommandRegistry = {
  commands: ReadonlyArray<Command>;
  register: (command: Command) => () => void;
};

export const createCommandRegistry = (): CommandRegistry => {
  let commands: Array<Command> = [];

  return {
    get commands() {
      return commands;
    },
    register(command: Command) {
      commands = [...commands, command];

      return () => {
        commands = commands.filter((c) => c.id !== command.id);
      };
    },
  };
};
