import { useId } from 'react';
import { NakazawaTechLogo } from '../NakazawaTechLogo.tsx';

function FateWordmark() {
  const id = useId();
  return (
    <svg aria-hidden className="ib-fate" height="22" viewBox="0 0 204 110" width="41">
      <g transform="translate(0 9) scale(1.05)">
        <linearGradient id={`front-${id}`} x1=".15" x2=".8" y2="1">
          <stop stopColor="light-dark(#389fff, #62e5ff)" />
          <stop offset="1" stopColor="light-dark(#5444fe, #797bff)" />
        </linearGradient>
        <linearGradient id={`back-${id}`} x1=".8" x2="0" y2="1">
          <stop stopColor="light-dark(#9777ff, #bcaaff)" />
          <stop offset="1" stopColor="light-dark(#5444fe, #797bff)" />
        </linearGradient>
        <path
          d="M17 95C8 95 4 91 4 85C4 80 8 76 13 76C20 76 22 82 20 89C28 87 31 72 34 58L40 31C44 14 56 4 75 4C86 4 92 9 92 16C92 22 88 26 82 26C74 26 72 20 75 10C65 10 61 19 58 32L51 63C47 82 35 95 17 95Z"
          fill={`url(#front-${id})`}
        />
        <path d="M39 36H57L53 53L37 45Z" fill="#1c26a8" opacity=".48" />
        <path d="M21 45L24 35H76L73 45Z" fill={`url(#back-${id})`} />
      </g>
      <g fill="currentColor">
        <path
          d="M130 42 122 77Q120 86 126 86L131 85 130 89Q126 92 120 92Q113 92 112 85Q104 92 96 92C86 92 81 85 81 73C81 55 95 41 109 41Q115 41 121 44L128 41ZM118 53Q118 45 108 45C98 45 91 60 91 75Q91 86 99 86Q105 86 113 79Z"
          fillRule="evenodd"
        />
        <path d="M145 28H154L151 43H165L164 48H150L144 76Q141 86 150 86Q153 86 156 85L155 89Q152 92 145 92Q132 92 135 79L141 48H132L133 43H142Z" />
        <path
          d="M197 78 199 81Q190 92 177 92C164 92 157 85 157 72C157 55 170 41 186 41Q200 41 200 51C200 63 184 69 167 71Q166 86 179 86Q188 86 197 78ZM167 67C180 65 191 61 191 51Q191 45 185 45C176 45 169 57 167 67Z"
          fillRule="evenodd"
        />
      </g>
    </svg>
  );
}

function ApolloWordmark() {
  const id = useId();
  return (
    <>
      <svg aria-hidden fill="currentColor" height="18" viewBox="0 0 64 64" width="18">
        <linearGradient id={id} x1="0%" x2="100%" y1="80%" y2="20%">
          <stop stopColor="#368bff" />
          <stop offset=".55" stopColor="#9055fa" />
          <stop offset="1" stopColor="#da43e9" />
        </linearGradient>
        <path d="M1 57 28 12C34 2 49 4 51 16L59 57H46L39 18 16 57Z" />
        <path d="M24 55C29 34 46 44 63 28 58 46 43 39 24 55Z" fill={`url(#${id})`} />
      </svg>
      pollo
    </>
  );
}

export function SettingsCredits() {
  return (
    <footer className="ib-credits">
      <span>
        Built using{' '}
        <a aria-label="fate" href="https://fate.technology" rel="noreferrer" target="_blank">
          <FateWordmark />
        </a>{' '}
        and{' '}
        <a aria-label="Apollo" href="https://design.nakazawa.tech" rel="noreferrer" target="_blank">
          <ApolloWordmark />
        </a>
      </span>
      <a aria-label="Nakazawa Tech" href="https://nakazawa.tech" rel="noreferrer" target="_blank">
        <NakazawaTechLogo />
      </a>
    </footer>
  );
}
