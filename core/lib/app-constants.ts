import type { CodiffAgentBackend } from '../config/types.ts';
import type { AgentSkillStatus, CodiffLaunchOptions, TerminalHelperStatus } from '../types.ts';
import type { WalkthroughError } from './app-types.ts';

export const HISTORY_PAGE_SIZE = 30;

export const defaultLaunchOptions: CodiffLaunchOptions = {
  repositoryPathProvided: false,
  walkthrough: false,
};

export const defaultAgentSkillStatus: AgentSkillStatus = {
  installed: false,
  path: '',
};

const AGENT_LABELS: Record<CodiffAgentBackend, string> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
};

export const getAgentLabel = (backend: CodiffAgentBackend): string =>
  AGENT_LABELS[backend] ?? AGENT_LABELS.codex;

export const unavailableAgentByCode = {
  AGY_NOT_FOUND: 'agy',
  CLAUDE_NOT_FOUND: 'claude',
  CODEX_NOT_FOUND: 'codex',
  OPENCODE_NOT_FOUND: 'opencode',
  PI_NOT_FOUND: 'pi',
} satisfies Record<NonNullable<WalkthroughError['code']>, CodiffAgentBackend>;

export const defaultTerminalHelperStatus: TerminalHelperStatus = {
  command: 'codiff',
  installed: false,
  path: '',
};
