#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { openCodiff } from '../../../../bin/skill-launcher.mjs';

const sessionIdPattern = /^ses_[a-z0-9]{8,}$/i;

const isExecutableFile = (path) => {
  try {
    return statSync(path).isFile() && (accessSync(path, constants.X_OK), true);
  } catch {
    return false;
  }
};

const getExecutableNames = (command) => {
  if (process.platform !== 'win32') {
    return [command];
  }

  const extensions = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  return [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
};

const findExecutableOnPath = (command) => {
  for (const directory of (process.env.PATH || '').split(delimiter)) {
    if (!directory) {
      continue;
    }

    for (const executable of getExecutableNames(command)) {
      const candidate = join(directory, executable);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
};

const getOpenCodeCommand = () => {
  const override = process.env.CODIFF_OPENCODE_PATH?.trim();
  if (override) {
    return override;
  }

  return (
    findExecutableOnPath('opencode') ||
    [
      join(homedir(), '.opencode/bin/opencode'),
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
    ].find(isExecutableFile) ||
    'opencode'
  );
};

const findOpenCodeSessionIdForCwd = (cwd) => {
  const result = spawnSync(
    getOpenCodeCommand(),
    ['session', 'list', '--format', 'json', '--max-count', '20'],
    {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  if (result.error || result.status !== 0) {
    return null;
  }

  try {
    const sessions = JSON.parse(result.stdout);
    if (!Array.isArray(sessions)) {
      return null;
    }

    const resolvedCwd = resolve(cwd);
    const session = sessions.find((candidate) => {
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        candidate.title === 'Codiff review' ||
        typeof candidate.id !== 'string' ||
        !sessionIdPattern.test(candidate.id) ||
        typeof candidate.directory !== 'string'
      ) {
        return false;
      }

      const relativeCwd = relative(resolve(candidate.directory), resolvedCwd);
      return (
        relativeCwd === '' ||
        (!isAbsolute(relativeCwd) && relativeCwd !== '..' && !relativeCwd.startsWith(`..${sep}`))
      );
    });
    return session?.id || null;
  } catch {
    return null;
  }
};

await openCodiff({
  agent: 'opencode',
  getSessionId: (cwd) => {
    const id = process.env.OPENCODE_SESSION_ID || '';
    return sessionIdPattern.test(id) ? id : findOpenCodeSessionIdForCwd(cwd);
  },
});
