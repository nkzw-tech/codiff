import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { createCommandTransport } from './helpers/command-transport.ts';

const require = createRequire(import.meta.url);
const { readPiModels } = require('../pi-models.cjs') as typeof import('../pi-models.cjs');

beforeEach(() => {
  const shell = process.env.SHELL;
  delete process.env.SHELL;
  return () => {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
  };
});

afterEach(() => vi.useRealTimers());

test('loads only Pi CLI table rows, including a provider named provider', async () => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(
        [
          'Pi login helper      /Users/example with two spaces in its path',
          'provider        model                       context  max-out  thinking  images',
          'provider        custom-model                64K      16K      no        no',
          'github-copilot  gpt-6.1-terra               272K     128K     yes       yes',
          'openrouter      openai/gpt-6.1-terra        272K     128K     yes       yes',
        ].join('\n'),
      );
      close();
    });
  });

  await expect(readPiModels({ commandTransport: transport })).resolves.toEqual([
    { id: 'pi-default', label: 'Pi default' },
    { id: 'provider/custom-model', label: 'provider/custom-model' },
    { id: 'github-copilot/gpt-6.1-terra', label: 'github-copilot/gpt-6.1-terra' },
    { id: 'openrouter/openai/gpt-6.1-terra', label: 'openrouter/openai/gpt-6.1-terra' },
  ]);
  expect(calls[0].args).toContain('--no-approve');
  expect(calls[0].args).toContain('--list-models');
  const workingDirectory = calls[0].options.cwd;
  expect(typeof workingDirectory).toBe('string');
  if (typeof workingDirectory !== 'string') {
    throw new Error('Pi model discovery must use an isolated working directory.');
  }
  const pathFromRepository = relative(process.cwd(), workingDirectory);
  expect(
    pathFromRepository === '..' ||
      pathFromRepository.startsWith(`..${sep}`) ||
      isAbsolute(pathFromRepository),
  ).toBe(true);
  expect(existsSync(workingDirectory)).toBe(false);
});

test("waits for a model list that takes longer than Pi's 15-second lookup window", async () => {
  vi.useFakeTimers();
  const { transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      setTimeout(() => {
        stdout('provider        model\nslow-provider  slow-model');
        close();
      }, 16_000);
    });
  });

  const models = readPiModels({ commandTransport: transport });
  await vi.advanceTimersByTimeAsync(16_000);

  await expect(models).resolves.toContainEqual({
    id: 'slow-provider/slow-model',
    label: 'slow-provider/slow-model',
  });
});

test('cancels pending Pi model discovery when requested', async () => {
  const controller = new AbortController();
  const { calls, transport } = createCommandTransport(({ close, stdin }) => {
    stdin.on('finish', () => {
      controller.abort();
      close(1, 'SIGTERM');
    });
  });

  await expect(
    readPiModels({ commandTransport: transport, signal: controller.signal }),
  ).rejects.toThrow('cancelled');
  expect(calls[0].process.killed).toBe(true);
});
