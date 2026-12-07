// @ts-check

const IMPORTANCES = new Set(['critical', 'normal', 'context']);
const ICONS = new Set(['bug', 'wrench', 'path', 'flask', 'beaker', 'doc', 'gear']);
const AGENTS = new Set(['codex', 'claude', 'opencode', 'pi', 'agy']);
const CHANGE_TYPES = new Set([
  'fix',
  'feature',
  'refactor',
  'test',
  'generated',
  'lockfile',
  'snapshot',
  'i18n',
  'docs',
]);

const MAX_WALKTHROUGH_CHAPTERS = 6;
const MAX_WALKTHROUGH_STOPS = 14;
const MAX_HUNKS_PER_WALKTHROUGH_GROUP = 14;

const narrativeWalkthroughSchema = require('../core/walkthrough/narrative-walkthrough.schema.json');
const narrativeWalkthroughResponseSchema = require('../config/walkthrough-response.schema.json');

module.exports = {
  AGENTS,
  CHANGE_TYPES,
  ICONS,
  IMPORTANCES,
  MAX_WALKTHROUGH_CHAPTERS,
  MAX_WALKTHROUGH_STOPS,
  MAX_HUNKS_PER_WALKTHROUGH_GROUP,
  narrativeWalkthroughResponseSchema,
  narrativeWalkthroughSchema,
};
