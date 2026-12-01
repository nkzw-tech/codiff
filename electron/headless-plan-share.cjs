// @ts-check

const { existsSync, readFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { getAgent } = require('./agent.cjs');
const { readConfig } = require('./config.cjs');
const { readGitIdentity } = require('./git-state.cjs');
const { createSharedPlanSnapshot } = require('./shared-plan.cjs');
const { uploadSnapshot } = require('./headless-walkthrough-share.cjs');
const { resolvePlanShareTarget } = require('./walkthrough-sharing.cjs');

/** @param {string} repositoryPath */
const hasGitMetadata = (repositoryPath) => {
  let current = resolve(repositoryPath);
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
};

/**
 * @param {{
 *   agent?: 'agy' | 'claude' | 'codex' | 'opencode' | 'pi';
 *   codiffVersion: string;
 *   forcePublic?: boolean;
 *   openExternal: (url: string) => Promise<void>;
 *   planFile: string;
 *   repositoryPath: string;
 *   serviceUrlOverride?: string;
 *   sessionIds: Partial<Record<import('./agent.cjs').Agent['sessionLaunchOptionKey'], string>>;
 * }} options
 */
const sharePlanFile = async ({
  agent,
  codiffVersion,
  forcePublic,
  openExternal,
  planFile,
  repositoryPath,
  serviceUrlOverride,
  sessionIds,
}) => {
  const config = readConfig();
  const backend = getAgent(agent ?? config.settings.agentBackend);
  const sessionId = sessionIds[backend.sessionLaunchOptionKey];
  const uploader = hasGitMetadata(repositoryPath) ? await readGitIdentity(repositoryPath) : {};
  const content = readFileSync(planFile, 'utf8');
  const review = {
    document: {
      id: `plan:${planFile}`,
      path: planFile,
      version: '',
    },
    threads: [],
    version: /** @type {const} */ (1),
  };

  return uploadSnapshot({
    codiffVersion,
    openExternal,
    serviceUrlOverride,
    snapshot: createSharedPlanSnapshot({
      agent: agent ?? (sessionId ? backend.id : undefined),
      codiffVersion,
      content,
      filePath: planFile,
      review,
      sessionId,
      theme: config.settings.theme,
    }),
    target: resolvePlanShareTarget({
      email: uploader.email,
      forcePublic,
      overrideUrl: serviceUrlOverride,
    }),
    uploader,
  });
};

module.exports = {
  sharePlanFile,
};
