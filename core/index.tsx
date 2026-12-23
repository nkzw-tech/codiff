import './App.css';
import './Desktop.css';
import './Inbox.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { createDefaultConfig } from './config/defaults.ts';
import { trackKeyboardLayout } from './config/keyboard-layout.ts';
import type {} from './global.d.ts';
import { getCodeHighlighterOptions, preloadCodeView } from './lib/code-view-options.ts';

if (!window.codiff && location.protocol === 'http:') {
  try {
    const { connectWebPanel } = await import('./web-panel.ts');
    await connectWebPanel();
  } catch (error) {
    document.getElementById('root')!.textContent = `Could not connect to Codiff. ${String(error)}`;
    throw error;
  }
}

const [initialLaunchOptions, initialConfig] = await Promise.all([
  window.codiff.getLaunchOptions(),
  window.codiff.getConfig().catch(createDefaultConfig),
]);
preloadCodeView(getCodeHighlighterOptions(initialConfig.codeTheme));

// Reading the layout is asynchronous, so it starts here rather than blocking
// the first paint. Shortcuts resolve against US key positions until it lands.
trackKeyboardLayout();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App initialConfig={initialConfig} initialLaunchOptions={initialLaunchOptions} />
  </StrictMode>,
);
