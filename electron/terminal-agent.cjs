// The terminal uses the desktop transports and session readers. One JSON request on
// stdin keeps conversation content and large prompts out of the process arguments.
const { readFileSync } = require('node:fs');
const { getAgent } = require('./agent.cjs');
const { readConfig, writeConfig } = require('./config.cjs');
const { mergeWalkthroughContexts, readWalkthroughContext } = require('./walkthrough-context.cjs');

async function run(request) {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const agent = getAgent(request.agent, request.agyExecutable || process.env.CODIFF_AGY_PATH);
  const supplied = request.context ? readWalkthroughContext(request.context) : null;
  const session = request.session
    ? await agent.readSessionContext(request.session, request.agyDataDir || '')
    : null;
  const context = mergeWalkthroughContexts(supplied, session);
  const prompt = context
    ? request.prompt + '\n\nConversation context for this review:\n' + JSON.stringify(context)
    : request.prompt;
  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  const answer = await agent.run(process.cwd(), prompt, request.schema, undefined, undefined, {
    fallbackModel: agent.fallbackModel,
    model: request.model || agent.defaultModel,
    reasoningEffort: request.effort || undefined,
    timeoutMs: request.timeoutMs,
    onProgress: (progress) => emit({ progress }),
    onModelFallback: (model, original, effort) => {
      const config = readConfig();
      const key = agent.reasoningEffortSettingKey;
      if (
        agent.agyExecutablePath ||
        config.settings[agent.modelSettingKey] !== original ||
        (key && (config.settings[key] || '') !== (request.effort || ''))
      )
        return;
      config.settings[agent.modelSettingKey] = model;
      if (key && effort !== undefined) config.settings[key] = effort;
      writeConfig(config);
    },
  });
  emit({ answer });
}
run(JSON.parse(readFileSync(0, 'utf8'))).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
