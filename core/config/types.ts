import type { DiffsTheme } from '@pierre/diffs';

export type CodeTheme = NonNullable<DiffsTheme['zed']>;
export type CodeThemeSetting = string | { dark?: string; light?: string };

export type CodiffDiffStyle = 'split' | 'unified';
export type CodiffDiffView = 'new' | 'classic';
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
  codeTheme: CodeThemeSetting;
  copyCommentsOnClose: boolean;
  defaultView: 'review' | 'inbox';
  diffStyle: CodiffDiffStyle;
  diffView: CodiffDiffView;
  editorCommand: string;
  expandUnchanged: boolean;
  interface?: 'app' | 'tui';
  lastRepositoryPath: string;
  openAIModel: string;
  openAIReasoningEffort: string;
  opencodeModel: string;
  piModel: string;
  productionFirst: boolean;
  renderMarkdownAs: 'preview' | 'source';
  reviewCommentsPrefix: string;
  showOutdated: boolean;
  showWhitespace: boolean;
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
  switchToInbox: KeyCombo;
  switchToReview: KeyCombo;
  toggleSidebar: KeyCombo;
  toggleViewed: string;
  toggleWordWrap: KeyCombo;
};

export type CodiffConfig = {
  /** Resolved desktop theme sent to the renderer, separate from persisted settings. */
  codeTheme?: CodeTheme;
  keymap: CodiffKeymap;
  settings: CodiffSettings;
};
