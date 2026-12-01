// @ts-check

const { spawn } = require('node:child_process');

/**
 * @typedef {{
 *   command?: string;
 *   spawn?: typeof spawn;
 * }} AgentCommandTransport
 */

/**
 * @param {AgentCommandTransport | undefined} transport
 * @param {() => string} getCommand
 */
const resolveAgentCommandTransport = (transport, getCommand) => ({
  command: transport?.command || getCommand(),
  spawn: transport?.spawn || spawn,
});

/**
 * Stop an agent process cleanly, escalating SIGTERM -> SIGKILL
 * and detaching stdio so lingering child server descriptors cannot stall exit.
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child
 */
const stopChildProcess = (child) => {
  try {
    child.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    child.stdout.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  try {
    child.stderr.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }, 250);
  killTimer.unref();
  child.once('close', () => clearTimeout(killTimer));
  try {
    child.kill('SIGTERM');
  } catch {
    // The process may already have exited.
  }
};

module.exports = { resolveAgentCommandTransport, stopChildProcess };
