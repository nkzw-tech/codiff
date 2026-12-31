import { useSyncExternalStore } from 'react';
import HomeGuide from './HomeGuide.tsx';
import SiteShell from './SiteShell.tsx';

function subscribeToSection(notify: () => void) {
  window.addEventListener('hashchange', notify);
  return () => window.removeEventListener('hashchange', notify);
}

export default function App() {
  const section = useSyncExternalStore(
    subscribeToSection,
    () => window.location.hash,
    () => '',
  );
  return (
    <SiteShell homeSection={section}>
      <HomeGuide />
    </SiteShell>
  );
}
