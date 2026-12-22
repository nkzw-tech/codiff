import assert from 'node:assert/strict';
import test from 'node:test';
import { validate } from './tools.mjs';

const repo = 'voidzero-dev/void';
const endpoint = 'repos/' + repo + '/pulls';
const api = (...args) => validate(['gh', 'api', ...args], repo, 'gh');

test('gh permits flags on either side of an endpoint and explicit GET fields', () => {
  api('--paginate', '--slurp', endpoint);
  api('/' + endpoint, '--paginate', '--jq', '.[].number');
  api('-X', 'GET', '-f', 'state=open', endpoint);
  api(endpoint, '--field=per_page=100', '--method=GET');
  api('graphql', '-f', 'query=query {repository(owner:"voidzero-dev", name:"void"){name}}');
});

test('gh rejects writes, implicit POST and other repositories', () => {
  for (const args of [
    ['-f', 'state=open', endpoint],
    [endpoint, '-X', 'POST'],
    ['--method=DELETE', endpoint],
    [endpoint, '--input', '-'],
    ['repos/other/repo/pulls'],
    ['graphql', '-f', 'query=mutation {closePullRequest}'],
    ['graphql', '-f', 'query={repository(owner:"other",name:"repo"){name}}'],
    ['graphql', '-f', 'query={repository(owner:"voidzero-dev",name:"void"){name} viewer{login}}'],
  ]) {
    assert.throws(() => api(...args));
  }
  assert.throws(() => validate(['gh', 'pr', 'merge', '1'], repo, 'gh'));
  assert.throws(() => validate(['gh', 'pr', 'list', '-R', 'other/repo'], repo, 'gh'));
});

test('arm restrictions and Inbox read commands', () => {
  const read = ['codiff', 'inbox', 'checks', repo + '#1', '--json'];
  validate(read, repo, 'codiff');
  assert.throws(() => validate(read, repo, 'gh'));
  assert.throws(() => validate(['gh', 'pr', 'list'], repo, 'codiff'));
  for (const cmd of ['subscribe', 'sync', 'merge', 'review', 'discuss', 'triage']) {
    assert.throws(() => validate(['codiff', 'inbox', cmd, repo + '#1'], repo, 'both'));
  }
  assert.throws(() =>
    validate(['codiff', 'inbox', 'list', '--repo', 'someone/else'], repo, 'both'),
  );
});
