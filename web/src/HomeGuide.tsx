import { Box, CopyButton, SegmentedControl } from '@nkzw/design';
import { Grid } from '@nkzw/design/layout';
import { DesktopIcon } from '@phosphor-icons/react/Desktop';
import { DownloadSimpleIcon } from '@phosphor-icons/react/DownloadSimple';
import { TerminalWindowIcon } from '@phosphor-icons/react/TerminalWindow';
import { useState } from 'react';
import darkPreview from './assets/codiff-dark.webp';
import lightPreview from './assets/codiff-light.webp';
import darkTerminal from './assets/codiff-tui-dark.webp';
import lightTerminal from './assets/codiff-tui-light.webp';
import CodiffLogo from './CodiffLogo.tsx';
import { github } from './SiteShell.tsx';

const previews = [
  {
    alt: 'Codiff Inbox showing a pull request and its review findings',
    dark: darkPreview,
    icon: DesktopIcon,
    label: 'Desktop app',
    light: lightPreview,
  },
  {
    alt: 'Codiff terminal showing a split diff with production files above tests',
    dark: darkTerminal,
    icon: TerminalWindowIcon,
    label: 'Terminal',
    light: lightTerminal,
  },
];

const cliCommands = [
  ['codiff', 'Review changes in the current repository.'],
  ['codiff -i', 'Open Inbox to follow repositories and review pull requests.'],
  ['codiff --tui', 'Review changes in your terminal.'],
  ['codiff -w', 'Generate a walkthrough and open it in Codiff.'],
  ['codiff pr 75', 'Open pull request 75 in the current repository.'],
  ['codiff --share pr 232', 'Create a walkthrough for pull request 232 and print its share URL.'],
];

function Command({ command, description }: { command: string; description?: string }) {
  return (
    <div className="codiff-web-command">
      <code>{command}</code>
      {description && <p>{description}</p>}
      <CopyButton iconOnly text={command} variant="quiet">
        {'Copy ' + command}
      </CopyButton>
    </div>
  );
}

function Preview() {
  const [preview, setPreview] = useState(previews[0]);

  return (
    <aside aria-label="Codiff preview" className="codiff-web-guide-preview">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcSet={preview.dark} />
        <img alt={preview.alt} draggable={false} src={preview.light} />
      </picture>
      <SegmentedControl
        label="Preview interface"
        onChange={(label) =>
          setPreview(previews.find((option) => option.label === label) ?? previews[0])
        }
        options={previews.map(({ icon: Icon, label }) => ({
          label: (
            <>
              <Icon aria-hidden size={16} />
              {label}
            </>
          ),
          value: label,
        }))}
        value={preview.label}
      />
    </aside>
  );
}

export default function HomeGuide() {
  return (
    <main className="codiff-web-page codiff-web-guide">
      <div className="codiff-web-guide-hero">
        <section className="codiff-web-guide-intro">
          <h1>
            <CodiffLogo size={72} />
            Codiff
          </h1>
          <p>Review code on your desktop or in the terminal and share walkthroughs on the web.</p>
          <div className="codiff-web-guide-actions">
            <a
              className="nkzw-button"
              data-nkzw-motion="subtle"
              data-size="large"
              href={github + '/releases/latest'}
            >
              <DownloadSimpleIcon aria-hidden size={18} weight="bold" />
              Download Codiff
            </a>
            <a className="nkzw-button" data-nkzw-motion="subtle" data-size="large" href="/guide/">
              Get started
            </a>
          </div>
        </section>
        <Preview />
      </div>

      <Grid columns={2} id="install">
        <Box as="section" className="codiff-web-setup">
          <h2>Install Codiff</h2>
          <p>Install the desktop app and command-line tool with Homebrew.</p>
          <p>
            If you downloaded the Mac app directly, choose{' '}
            <strong>Codiff → Install Terminal Helper</strong> to enable the <code>codiff</code>{' '}
            command.
          </p>
          <Command command="brew install --cask nkzw-tech/tap/codiff" />
        </Box>

        <Box as="section" className="codiff-web-setup">
          <h2>Use Codiff with your agent</h2>
          <p>
            Choose <strong>Codiff → Install Skill</strong> and select Codex, Claude Code, Pi,
            OpenCode or Antigravity.
          </p>
          <p>
            Run <code>$codiff</code> to open a local walkthrough or <code>$codiff share</code> to
            publish a snapshot on codiff.dev.
          </p>
          <Command command="$codiff share pr 131" />
        </Box>
      </Grid>

      <Box as="section" className="codiff-web-cli" id="commands">
        <h2>Command line</h2>
        <p>Run these commands inside a Git repository.</p>
        <div className="codiff-web-command-list">
          {cliCommands.map(([command, description]) => (
            <Command command={command} description={description} key={command} />
          ))}
        </div>
      </Box>
    </main>
  );
}
