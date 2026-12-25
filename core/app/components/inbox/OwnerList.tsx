import { CheckIcon } from '@phosphor-icons/react/Check';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { useEffect, useState } from 'react';
import { useInboxActions, useInboxRepositories } from '../../data/inbox.ts';
import { message } from './model.ts';

export function useAvailableRepositories() {
  const { invoke } = useInboxActions();
  const available = useInboxRepositories();
  const [error, report] = useState('');
  const [busy, setBusy] = useState(true);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setBusy(true);
      void invoke({ verb: 'repositories' })
        .then(() => {
          if (active) {
            report('');
          }
        })
        .catch((error_) => {
          if (active) {
            report(message(error_));
          }
        })
        .finally(() => {
          if (active) {
            setBusy(false);
          }
        });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [attempt, invoke]);

  return { available, busy, error, retry: () => retry(attempt + 1) };
}

export function OwnerList({
  counts,
  current,
  owners,
  pick,
  selected,
}: {
  counts?: ReadonlyMap<string, number>;
  current?: string;
  owners: ReadonlyArray<string>;
  pick: (name: string) => void;
  selected?: ReadonlySet<string>;
}) {
  return (
    <div aria-label={selected ? 'Organizations' : 'Repository owners'} role="group">
      {counts && (
        <button
          aria-current={current === ''}
          className="ib-nav"
          onClick={() => pick('')}
          type="button"
        >
          <GithubLogoIcon />
          <span className="ib-ellipsis ib-sp">All owners</span>
          {counts.get('')}
        </button>
      )}
      {owners.map((label) => {
        const name = label.toLowerCase();
        return (
          <button
            aria-current={selected ? undefined : current === name}
            aria-pressed={selected?.has(name)}
            className="ib-nav"
            key={name}
            onClick={() => pick(name)}
            title={label}
            type="button"
          >
            <GithubLogoIcon />
            <span className="ib-ellipsis ib-sp">{label}</span>
            {counts?.get(name)}
            {selected?.has(name) && <CheckIcon weight="bold" />}
          </button>
        );
      })}
    </div>
  );
}
