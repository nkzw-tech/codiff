// @ts-check

const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { resolveAgentCommandTransport, stopChildProcess } = require('./agent-command.cjs');
const { oneLine } = require('./agent-shared.cjs');

/**
 * @param {{
 *   name: string; args: string[]; getEnvironment: () => Promise<NodeJS.ProcessEnv>;
 *   getCommand: (env: NodeJS.ProcessEnv) => string;
 *   commandTransport?: import('./agent-command.cjs').AgentCommandTransport;
 *   signal?: AbortSignal; timeoutMs?: number;
 * }} options
 * @returns {Promise<string>}
 */
const runModelDiscovery = async ({
  name,
  args,
  getEnvironment,
  getCommand,
  commandTransport,
  signal,
  timeoutMs = 30_000,
}) => {
  const cancelled = () => new Error(`${name} model discovery was cancelled.`);
  if (signal?.aborted) throw cancelled();
  const env = await getEnvironment();
  if (signal?.aborted) throw cancelled();
  const transport = resolveAgentCommandTransport(commandTransport, () => getCommand(env));
  // Some CLIs load project extensions at startup, even when only listing models.
  const cwd = mkdtempSync(join(tmpdir(), 'codiff-models-'));
  const cleanup = () => {
    try {
      rmSync(cwd, { force: true, recursive: true });
    } catch {
      // Best-effort cleanup.
    }
  };
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
  let child;
  try {
    child = transport.spawn(transport.command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    cleanup();
    throw error;
  }

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let stopped = false;
    const timer = setTimeout(
      () => stop(new Error(`${name} model discovery timed out.`)),
      timeoutMs,
    );
    const onAbort = () => stop(cancelled());
    const clear = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    /** @param {Error} error */
    const stop = (error) => {
      if (stopped) return;
      stopped = true;
      clear();
      reject(error);
      stopChildProcess(child);
    };

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdin.on('error', stop);
    child.on('error', stop);
    child.once('close', (code, terminationSignal) => {
      clear();
      cleanup();
      if (stopped) return;
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(
          new Error(
            oneLine(
              stderr.trim() || stdout,
              terminationSignal
                ? `${name} was terminated by ${terminationSignal}.`
                : `${name} exited with code ${code}.`,
            ),
          ),
        );
      }
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdin.end();
  });
};

module.exports = { runModelDiscovery };
