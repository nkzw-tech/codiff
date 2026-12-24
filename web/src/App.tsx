import { GithubLogoIcon as GithubLogo } from '@phosphor-icons/react/GithubLogo';
import { NakazawaTechLogo } from '../../core/app/components/NakazawaTechLogo.tsx';
import Header from './Header.tsx';
import HomeGuide from './HomeGuide.tsx';

export default function App() {
  return (
    <div className="codiff-web-shell">
      <Header />
      <HomeGuide />

      <footer className="codiff-web-footer">
        <div className="codiff-web-footer-inner">
          <div className="codiff-web-footer-credit">
            <a
              aria-label="Open Nakazawa Tech"
              className="codiff-web-footer-brand"
              href="https://nakazawa.tech"
              rel="noreferrer"
              target="_blank"
            >
              <NakazawaTechLogo className="codiff-web-footer-logo" />
            </a>
            <p>
              Created by{' '}
              <a href="https://nakazawa.tech" rel="noreferrer" target="_blank">
                Nakazawa Tech
              </a>{' '}
              <span aria-hidden>•</span> Tokens sponsored by{' '}
              <a href="https://www.cloudflare.com" rel="noreferrer" target="_blank">
                Cloudflare
              </a>{' '}
              &amp;{' '}
              <a href="https://openai.com" rel="noreferrer" target="_blank">
                OpenAI
              </a>
            </p>
          </div>
          <a
            className="nkzw-button codiff-web-footer-github"
            data-size="small"
            href="https://github.com/nkzw-tech/codiff"
            rel="noreferrer"
            target="_blank"
          >
            <GithubLogo aria-hidden size={18} weight="regular" />
            Star on GitHub
          </a>
        </div>
      </footer>
    </div>
  );
}
