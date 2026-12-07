import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { listAgentSkills } = require('../electron/agent-skills.cjs');
const { readConfig } = require('../electron/config.cjs');
const { createSkillInstaller } = require('../electron/main/agent-skill.cjs');
const { renderOpenCodeCommand } = require('../electron/opencode.cjs');

const USAGE =
  'Usage: codiff setup rex [--remove] | codiff setup skill [--agent <codex|claude|opencode|pi|agy>]';

/** @param {ReadonlyArray<string>} names */
const andList = (names) =>
  names.length < 3
    ? names.join(' and ')
    : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;

// The app's skill installer, which reports in dialogs, reports here instead.
const installers = new Map(
  listAgentSkills().map((skill) => [
    skill.id,
    createSkillInstaller({
      app: /** @type {any} */ ({ getPath: () => homedir(), isPackaged: false }),
      dialog: /** @type {any} */ ({
        showMessageBox: async (/** @type {any[]} */ ...args) => {
          const { detail, message, type } = args[args.length - 1];
          (type === 'error' ? console.error : console.log)(`${message}\n${detail}`);
        },
      }),
      renderManagedFile:
        skill.id === 'opencode'
          ? (_file, template) =>
              renderOpenCodeCommand(template, readConfig().settings.opencodeModel)
          : undefined,
      root,
      skill,
    }),
  ]),
);

const installed = (skill) => installers.get(skill.id).getStatus().installed;

// An agent is installed when the directory its skills go in is there, such as ~/.pi/agent.
const agentIsInstalled = (skill) =>
  existsSync(join(homedir(), skill.targets[0].targetSubdir.split('/skills/')[0]));

/** A yes-or-no question with yes as the default, or null when no one can answer. */
const terminalQuestion = () =>
  process.stdin.isTTY && process.stdout.isTTY
    ? (/** @type {string} */ question) =>
        new Promise((resolveAnswer) => {
          const lines = createInterface({ input: process.stdin, output: process.stdout });
          lines.once('close', () => resolveAnswer(false));
          lines.question(question, (answer) => {
            resolveAnswer(['', 'y', 'yes'].includes(answer.trim().toLowerCase()));
            lines.close();
          });
        })
    : null;

/** @param {{agent?: string; ask: ((question: string) => Promise<boolean>) | null}} options */
const setupSkill = async ({ agent, ask }) => {
  const skills = listAgentSkills();
  const chosen = agent
    ? skills.filter((skill) => skill.id === agent)
    : skills.filter(agentIsInstalled);
  if (agent && chosen.length === 0) {
    console.error(
      `codiff: unknown agent ${agent}. Use one of ${skills.map((s) => s.id).join(', ')}.`,
    );
    return 1;
  }
  if (chosen.length === 0) {
    const names = andList(skills.map((skill) => skill.agentLabel));
    console.error(`codiff: found none of ${names}. Name one with --agent.`);
    return 1;
  }
  const missing = chosen.filter((skill) => !installed(skill));
  if (missing.length === 0) {
    const names = andList(chosen.map((skill) => skill.agentLabel));
    console.log(`The Codiff skill is installed for ${names}.`);
    return 0;
  }
  const names = andList(missing.map((skill) => skill.agentLabel));
  if (!agent && ask && !(await ask(`Install the Codiff skill for ${names}? [Y/n] `))) {
    console.log(`Left ${names} without the Codiff skill.`);
    return 0;
  }
  let failed = false;
  for (const skill of missing) {
    failed = !(await installers.get(skill.id).install(undefined)) || failed;
  }
  return failed ? 1 : 0;
};

/** @param {{launcher: string; remove: boolean; ask: ((question: string) => Promise<boolean>) | null}} options */
const setupRex = async ({ launcher, remove, ask }) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    console.error('codiff: Rex runs the terminal review, which is available on macOS and Linux.');
    return 1;
  }
  // The launcher finds the terminal review as `codiff --tui` does.
  const [command, ...args] = process.env.CODIFF_TUI_COMMAND
    ? [process.env.CODIFF_TUI_COMMAND]
    : ['/bin/sh', join(root, 'bin/codiff-app'), '--tui'];
  const result = spawnSync(
    command,
    [...args, ...(remove ? ['--remove-rex'] : ['--setup-rex', launcher])],
    { stdio: 'inherit' },
  );
  if (result.error) {
    console.error(`codiff: ${result.error.message}`);
    return 1;
  }
  if (result.status !== 0) {
    return result.status ?? 1;
  }
  if (remove || listAgentSkills().some(installed)) {
    return 0;
  }
  // Agents open their walkthroughs in Rex through the skill.
  if (!ask) {
    console.log('Run `codiff setup skill` so that agents open their walkthroughs in Rex too.');
    return 0;
  }
  return setupSkill({ ask });
};

/**
 * `codiff setup rex [--remove]` and `codiff setup skill [--agent <id>]`.
 * @param {ReadonlyArray<string>} args the arguments after `setup`
 * @param {string} launcher the path the codiff command was run by
 */
export const runSetup = async (args, launcher) => {
  const [what, ...rest] = args;
  const ask = terminalQuestion();
  if (what === 'rex' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--remove'))) {
    return setupRex({ ask, launcher, remove: rest.length === 1 });
  }
  if (what === 'skill' && rest.length === 0) {
    return setupSkill({ ask });
  }
  if (what === 'skill' && rest.length === 2 && rest[0] === '--agent') {
    return setupSkill({ agent: rest[1], ask });
  }
  if (what === 'skill' && rest.length === 1 && rest[0].startsWith('--agent=')) {
    return setupSkill({ agent: rest[0].slice('--agent='.length), ask });
  }
  console.error(USAGE);
  return 1;
};
