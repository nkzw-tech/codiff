import assert from 'node:assert/strict';
import test from 'node:test';
import { answer } from './agent.mjs';

const question = { question: 'What is the head?' };
const options = { arm: 'both', model: 'gpt-6.2-sol', repo: 'voidzero-dev/void' };
const command = {
  arguments: JSON.stringify({ argv: ['gh', 'pr', 'list'], jq: '' }),
  call_id: 'a',
  name: 'cli',
  type: 'function_call',
};

function gateway(t, ...outputs) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://localhost:49449/v1/responses');
    requests.push(JSON.parse(init.body));
    const response = { output: outputs.shift(), usage: { input_tokens: 12, output_tokens: 3 } };
    return new Response('data: ' + JSON.stringify({ response, type: 'response.completed' }) + '\n');
  });
  return requests;
}

test('Codiff-first sends a rejected first gh call back to the model and accounts for both turns', async (t) => {
  const requests = gateway(t, [command], [{ content: [{ text: '{"unknown":"no evidence"}' }] }]);
  const result = await answer(question, options);
  assert.equal(result.status, 'unsupported');
  assert.equal(result.usage.input, 24);
  assert.equal(result.usage.output, 6);
  assert.equal(result.calls[0].code, 1);
  const reply = requests[1].input.at(-1);
  assert.equal(reply.call_id, 'a');
  assert.match(JSON.parse(reply.output).output, /codiff/);
});

test('rejects oversized batches before running any command', async (t) => {
  gateway(
    t,
    Array.from({ length: 9 }, () => command),
  );
  const result = await answer(question, options);
  assert.equal(result.status, 'budget');
  assert.deepEqual(result.calls, []);
});

test('incomplete gateway responses are infrastructure errors', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('data: [DONE]\n'));
  const result = await answer(question, options);
  assert.equal(result.status, 'infrastructure_error');
});
