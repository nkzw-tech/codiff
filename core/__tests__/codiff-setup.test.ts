import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import { createTemporaryDirectory } from './helpers/resources.ts';

const execFileAsync = promisify(execFile);
const codiff = resolve('bin/codiff.js');

// A home with Pi and Claude Code installed, and a stand-in for the terminal review that
// logs its arguments.
const createSetupHome = async () => {
  const directory = await createTemporaryDirectory('codiff-setup-');
  const home = join(directory.path, 'home');
  await mkdir(join(home, '.pi/agent'), { recursive: true });
  await mkdir(join(home, '.claude'), { recursive: true });
  const tui = join(directory.path, 'codiff-tui');
  const log = join(directory.path, 'tui-args');
  await writeFile(tui, `#!/bin/sh\nprintf "%s\\n" "$@" > '${log}'\n`);
  await chmod(tui, 0o755);
  const run = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    execFileAsync(process.execPath, [codiff, 'setup', ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODIFF_CONFIG_DIR: join(directory.path, 'config'),
        CODIFF_TUI_COMMAND: tui,
        HOME: home,
        ...env,
      },
    });
  return {
    home,
    readTuiArgs: async () => (await readFile(log, 'utf8')).trim().split('\n'),
    run,
    [Symbol.asyncDispose]: directory[Symbol.asyncDispose],
  };
};

const linkOf = async (path: string) => {
  expect((await lstat(path)).isSymbolicLink()).toBe(true);
  return readlink(path);
};

test('setup skill installs the skill for the agents that are installed', async () => {
  await using setup = await createSetupHome();
  const { stdout } = await setup.run(['skill']);
  expect(stdout).toContain('Installed the Codiff Pi Skill.');
  expect(await linkOf(join(setup.home, '.pi/agent/skills/codiff'))).toBe(
    resolve('pi/skills/codiff'),
  );
  expect(await linkOf(join(setup.home, '.claude/skills/codiff'))).toBe(
    resolve('claude/skills/codiff'),
  );
  await expect(lstat(join(setup.home, '.codex'))).rejects.toThrow();

  const again = await setup.run(['skill']);
  expect(again.stdout).toContain('The Codiff skill is installed for Claude Code and Pi.');
});

test('setup skill --agent installs the skill for that agent alone', async () => {
  await using setup = await createSetupHome();
  await setup.run(['skill', '--agent', 'codex']);
  expect(await linkOf(join(setup.home, '.codex/skills/codiff'))).toBe(
    resolve('codex/skills/codiff'),
  );
  await expect(lstat(join(setup.home, '.pi/agent/skills/codiff'))).rejects.toThrow();

  await expect(setup.run(['skill', '--agent=cursor'])).rejects.toMatchObject({
    stderr: expect.stringContaining('codex, claude, pi, opencode, agy'),
  });
});

test('setup skill leaves a skill directory that is not Codiff’s', async () => {
  await using setup = await createSetupHome();
  await mkdir(join(setup.home, '.pi/agent/skills/codiff'), { recursive: true });
  await expect(setup.run(['skill', '--agent', 'pi'])).rejects.toMatchObject({
    stderr: expect.stringContaining('already exists and is not a symlink'),
  });
});

test('setup rex sets up Rex through the terminal review with this launcher', async () => {
  await using setup = await createSetupHome();
  const { stdout } = await setup.run(['rex'], { CODIFF_LAUNCHER: '/opt/homebrew/bin/codiff' });
  expect(await setup.readTuiArgs()).toEqual(['--setup-rex', '/opt/homebrew/bin/codiff']);
  // Without a terminal to ask in, it says how to add the skill.
  expect(stdout).toContain('codiff setup skill');

  await setup.run(['skill', '--agent', 'pi']);
  const withSkill = await setup.run(['rex']);
  expect(await setup.readTuiArgs()).toEqual(['--setup-rex', codiff]);
  expect(withSkill.stdout).not.toContain('codiff setup skill');

  const removed = await setup.run(['rex', '--remove']);
  expect(await setup.readTuiArgs()).toEqual(['--remove-rex']);
  expect(removed.stdout).not.toContain('codiff setup skill');
});

test('setup stops when the terminal review fails or the command is unknown', async () => {
  await using setup = await createSetupHome();
  await expect(setup.run(['rex'], { CODIFF_TUI_COMMAND: '/bin/false' })).rejects.toMatchObject({
    code: 1,
  });
  for (const args of [[], ['rexx'], ['rex', '--force']]) {
    await expect(setup.run(args)).rejects.toMatchObject({
      stderr: expect.stringContaining('codiff setup rex [--remove]'),
    });
  }
});

test('the packaged launcher hands setup to the bundled runtime with the path it was run by', async () => {
  await using directory = await createTemporaryDirectory('codiff-setup-launcher-');
  const bin = join(directory.path, 'Codiff.app/Contents/Resources/app/bin');
  const macos = join(directory.path, 'Codiff.app/Contents/MacOS');
  await mkdir(bin, { recursive: true });
  await mkdir(macos, { recursive: true });
  await writeFile(join(bin, 'codiff-app'), await readFile(resolve('bin/codiff-app')));
  await chmod(join(bin, 'codiff-app'), 0o755);
  const log = join(directory.path, 'args');
  await writeFile(
    join(macos, 'Codiff'),
    `#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$CODIFF_LAUNCHER" "$@" > '${log}'\n`,
  );
  await chmod(join(macos, 'Codiff'), 0o755);
  const link = join(directory.path, 'codiff');
  await symlink(join(bin, 'codiff-app'), link);
  const { CODIFF_NODE_COMMAND: _, ...env } = process.env;

  await execFileAsync(link, ['setup', 'rex'], { env });
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
    '1',
    link,
    join(await realpath(bin), 'codiff.js'),
    'setup',
    'rex',
  ]);
});
