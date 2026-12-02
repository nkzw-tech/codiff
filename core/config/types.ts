export type CodiffDiffStyle = 'split' | 'unified';
export type CodiffDiffTheme = 'default' | 'colorblind';
export type CodiffTheme = 'system' | 'light' | 'dark';
export type CodiffAgentBackend = 'codex' | 'claude' | 'opencode' | 'pi' | 'agy';

export type CodiffSettings = {
  agentBackend: CodiffAgentBackend;
  agyModel: string;
  agyReasoningEffort: string;
  checkForUpdates: boolean;
  claudeModel: string;
  codeFontFamily: string;
  codeFontSize: number;
  copyCommentsOnClose: boolean;
  diffStyle: CodiffDiffStyle;
  diffTheme: CodiffDiffTheme;
  editorCommand: string;
  expandUnchanged: boolean;
  lastRepositoryPath: string;
  openAIModel: string;
  openAIReasoningEffort: string;
  opencodeModel: string;
  piModel: string;
  renderMarkdownAs: 'preview' | 'source';
  reviewCommentsPrefix: string;
  showOutdated: boolean;
  showWhitespace: boolean;
  sidebarPosition: 'left' | 'right';
  theme: CodiffTheme;
  walkthroughPrompt: string;
  wordWrap: boolean;
};

export type KeyCombo = string;

// A shortcut can be a single combo or a list of aliases that all trigger the action.
export type KeyComboBinding = KeyCombo | ReadonlyArray<KeyCombo>;

export type CodiffKeymap = {
  askAgent: KeyCombo;
  closeSearch: KeyCombo;
  commandBar: KeyCombo;
  diffSearch: KeyCombo;
  discardComment: KeyCombo;
  doneEditing: KeyCombo;
  editFile: KeyCombo;
  fileFilter: KeyCombo;
  nextHunk: KeyComboBinding;
  nextSearchMatch: KeyCombo;
  openFile: KeyCombo;
  prevHunk: KeyComboBinding;
  prevSearchMatch: KeyCombo;
  shortcutsHelp: KeyCombo;
  submitComment: KeyCombo;
  toggleSidebar: KeyCombo;
  toggleWordWrap: KeyCombo;
};

export type CodiffConfig = {
  keymap: CodiffKeymap;
  settings: CodiffSettings;
};
