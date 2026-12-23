import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect as connectSocket } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { getCodexCommand } from './codex.cjs';
import { getCommandEnvironment } from './login-shell-environment.cjs';
import {
  createRepositoryWatcherCoordinator,
  readRepositoryWatcherSnapshot,
} from './repository-watcher.cjs';
import { prepareWebReview } from './web-review.mjs';

// Agents remember an approved address by its port, so reuse one unless other panels hold them all.
const ports = [26343, 26344, 26345, 0];
const dist = resolve(import.meta.dirname, '../dist');
const contentTypes = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

// Codex and Claude Code tell the commands they run how to reach the conversation they came from.
async function sendFeedback(agent, markdown) {
  const {
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    CLAUDE_CODE_MESSAGING_TOKEN: token,
    CODEX_THREAD_ID: thread,
  } = process.env;
  if (socket && agent !== 'codex') {
    const messages = [
      { token, type: 'auth' },
      { message: { content: markdown, role: 'user' }, type: 'user' },
    ];
    const connection = connectSocket(socket);
    // A socket write is a handoff, not confirmation that Claude started a turn.
    connection.setTimeout(15_000, () =>
      connection.destroy(new Error('Claude connection timed out.')),
    );
    connection.resume();
    connection.end(messages.map((message) => `${JSON.stringify(message)}\n`).join(''));
    try {
      await once(connection, 'finish');
    } finally {
      connection.destroy();
    }
    return 'Forwarded to Claude. Delivery unconfirmed.';
  }
  if (thread) {
    const { stderr } = await promisify(execFile)(
      getCodexCommand(),
      ['queue', '--thread', thread, `--message=${markdown}`, '--resume'],
      { env: await getCommandEnvironment(), timeout: 15_000 },
    );
    // queue exits successfully even when --resume warns. The message is already queued.
    return /resum/i.test(stderr)
      ? 'Queued for Codex. Open the thread to check whether it resumed.'
      : 'Queued for Codex';
  }
  await new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify({ type: 'feedback', markdown })}\n`, (error) =>
      error ? reject(error) : resolve(),
    );
  });
  return 'Sent to terminal';
}

function serveFile(url, response) {
  const file = url === '/' ? '/index.html' : url;
  const contentType = contentTypes[extname(file)];
  if (!contentType || (file !== '/index.html' && !/^\/assets\/[\w.-]+$/.test(file)))
    return response.writeHead(404).end();
  response.setHeader('Content-Type', contentType);
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'",
  );
  createReadStream(join(dist, file))
    .on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(404).end();
    })
    .pipe(response);
}

export async function startWebPanel(options) {
  await access(join(dist, 'index.html')).catch(() => {
    throw new Error('Build Codiff before running --web.');
  });
  const review = await prepareWebReview(options);
  const watcher = createRepositoryWatcherCoordinator({
    readSnapshot: readRepositoryWatcherSnapshot,
  });
  const token = randomBytes(32).toString('base64url');
  const clients = new Map();
  let subscriber = 0;
  let timeout;
  let host;

  function close() {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }

  async function connect(response) {
    const id = ++subscriber;
    const client = randomUUID();
    const notify = (root) => response.write(`${JSON.stringify({ root })}\n`);
    const methods = review.connect({
      feedback: (markdown) => sendFeedback(options.agentBackend, markdown),
      onProgress: (phase) => response.write(`${JSON.stringify({ phase })}\n`),
      resetWatcher: () => watcher.reset(id, review.root),
    });
    clients.set(client, methods);
    clearTimeout(timeout);
    response.on('close', () => {
      watcher.detach(id);
      clients.delete(client);
      if (!clients.size && server.listening) timeout = setTimeout(close, 30_000);
    });
    await watcher.attach({
      getState: () => ({ focused: true, visible: true }),
      id,
      notify,
      root: review.root,
    });
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'X-Codiff-Client': client });
    response.write('\n');
  }

  const server = createServer(async (request, response) => {
    const { headers, method, url } = request;
    if (headers.host !== host || (headers.origin && headers.origin !== `http://${host}`)) {
      return response.writeHead(403).end();
    }
    if (method === 'GET') return serveFile(url, response);
    if (
      method !== 'POST' ||
      headers.origin !== `http://${host}` ||
      headers.authorization !== `Bearer ${token}`
    ) {
      return response.writeHead(403).end();
    }
    response.setHeader('Content-Type', 'application/json');
    try {
      if (url === '/connect') {
        await connect(response);
        return;
      }
      const methods = clients.get(headers['x-codiff-client']);
      const action = /^\/api\/([a-zA-Z]+)$/.exec(url)?.[1];
      if (!methods || !action || !Object.hasOwn(methods, action))
        return response.writeHead(404).end();
      const result = await methods[action](...(await json(request)));
      response.end(JSON.stringify(result ?? null));
    } catch (error) {
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  });
  for (const port of ports) {
    server.listen(port, '127.0.0.1');
    try {
      await once(server, 'listening');
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  host = `127.0.0.1:${server.address().port}`;
  timeout = setTimeout(close, 300_000);
  return { close, url: `http://${host}/#${token}` };
}
