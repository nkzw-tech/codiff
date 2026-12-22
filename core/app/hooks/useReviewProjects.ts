import { useCallback, useEffect, useState } from 'react';
import { type EntityOf, view, useView } from 'react-fate';
import type { ReviewProject } from '../../types.ts';
import { type CodiffClient, useCodiffClient } from '../data/client.ts';
import type { ReviewProjectResult } from '../data/review.ts';

const ProjectView = view<EntityOf<CodiffClient, 'ReviewWorkspace'>>()({ projects: true });
const emptyProjects: ReadonlyArray<ReviewProject> = [];

export function useReviewProjects(root: string | undefined) {
  const client = useCodiffClient();
  const { projects: result } = useView(
    ProjectView,
    client.ref('ReviewWorkspace', 'main', ProjectView),
  );
  const setResult = useCallback(
    (projects: ReviewProjectResult | null) => {
      void client.mutations.review.projects({ input: { projects } });
    },
    [client],
  );
  const [selection, setSelection] = useState<{ id: string; root: string }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!root) {
      return;
    }
    let canceled = false;
    void window.codiff.getReviewProjects().then(
      (projects) => {
        if (!canceled) {
          setResult({ projects, root });
        }
      },
      (error: unknown) => {
        if (!canceled) {
          setResult({ error: error instanceof Error ? error.message : String(error), root });
        }
      },
    );
    return () => {
      canceled = true;
    };
  }, [attempt, root, setResult]);

  const current = result?.root === root ? result : undefined;
  const projects = current?.projects ?? emptyProjects;
  const project =
    (selection?.root === root && projects.find(({ id }) => selection?.id === id)) || projects[0];

  return {
    error: current?.error,
    loading: !current || !!current.loading,
    project,
    projects,
    retry: () => {
      if (!current || current.loading) {
        return;
      }
      setResult({ ...current, loading: true });
      setAttempt((value) => value + 1);
    },
    select: (id: string) => {
      if (root) {
        setSelection({ id, root });
      }
    },
  };
}
