// The terminal uses the desktop transports and session readers. One JSON request on
// stdin keeps conversation content and large prompts out of the process arguments.
const { readFileSync } = require('node:fs');
const { getAgent } = require('./agent.cjs');
const { readConfig, writeConfig } = require('./config.cjs');
const {
  buildWalkthroughContextInput,
  mergeWalkthroughContexts,
  readWalkthroughContext,
} = require('./walkthrough-context.cjs');

async function run(request) {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const agent = getAgent(request.agent, request.agyExecutable || process.env.CODIFF_AGY_PATH);
  const supplied = request.context ? readWalkthroughContext(request.context) : null;
  const reviewReply = request.schema?.properties?.reply != null;
  const session = request.session
    ? await Promise.resolve(
        agent.readSessionContext(request.session, request.agyDataDir || ''),
      ).catch((error) => {
        if (reviewReply) return null;
        throw error;
      })
    : null;
  const context = mergeWalkthroughContexts(supplied, session);
  const background = reviewReply
    ? session?.messages?.length
      ? 'Conversation messages:\n' + JSON.stringify(session.messages)
      : ''
    : buildWalkthroughContextInput(context, agent.label);
  const prompt = background ? request.prompt + '\n\n' + background : request.prompt;
  let usedFallback = false;
  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  const answer = await agent.run(process.cwd(), prompt, request.schema, undefined, undefined, {
    fallbackModel: agent.fallbackModel,
    model: request.model || agent.defaultModel,
    reasoningEffort: request.effort || undefined,
    timeoutMs: request.timeoutMs,
    onProgress: (progress) => emit({ progress }),
    onModelFallback: (model, original, effort) => {
      usedFallback = true;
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
  emit({ answer, usedFallback });
}
run(JSON.parse(readFileSync(0, 'utf8'))).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
