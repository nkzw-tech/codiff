import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import {
  getGitTestEnvironmentForSubprocess,
  withGitTestEnvironment,
} from '../../core/__tests__/helpers/git.ts';
import { createTemporaryDirectory } from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { readComparisonSectionContent, readComparisonState } =
  require('../git-state/comparison.cjs') as typeof import('../git-state/comparison.cjs');

const execFileAsync = promisify(execFile);

test('renames are patched as renames, with and without edits', async () => {
  await withGitTestEnvironment(async () => {
    await using directory = await createTemporaryDirectory('codiff-comparison-rename-');
    const root = directory.path;
    const git = (...args: ReadonlyArray<string>) =>
      execFileAsync('git', ['-C', root, ...args], { env: getGitTestEnvironmentForSubprocess() });
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join('');

    await git('init', '-q');
    await writeFile(join(root, 'pure.txt'), 'pure\n'.repeat(5));
    await writeFile(join(root, 'edited.txt'), lines);
    await git('add', '.');
    await git('commit', '-qm', 'base');
    await mkdir(join(root, 'moved'));
    await git('mv', 'pure.txt', 'moved/pure.txt');
    await git('mv', 'edited.txt', 'moved/edited.txt');
    // The old file path now selects a directory when passed to Git.
    await mkdir(join(root, 'edited.txt'));
    await writeFile(join(root, 'edited.txt/local'), 'unrelated\n');
    await writeFile(join(root, 'moved/edited.txt'), lines.replace('line 10\n', 'changed\n'));
    await git('add', '.');
    await git('commit', '-qm', 'move');

    const status = [
      { oldPath: 'edited.txt', path: 'moved/edited.txt', status: 'renamed' as const },
      { oldPath: 'pure.txt', path: 'moved/pure.txt', status: 'renamed' as const },
    ];
    const state = await readComparisonState({
      launchPath: root,
      newRef: 'HEAD',
      oldRef: 'HEAD~1',
      repoRoot: root,
      source: { ref: 'HEAD', type: 'commit' },
      status,
    });
    const [edited, pure] = state.files.map((file) => file.sections[0].patch);

    expect(edited).toContain('rename from edited.txt\nrename to moved/edited.txt\n');
    expect(edited).toContain('-line 10\n+changed\n');
    expect(edited).not.toContain('new file mode');
    expect(edited).not.toContain('edited.txt/local');
    expect(pure).toContain('rename from pure.txt\nrename to moved/pure.txt\n');
    expect(pure).not.toContain('@@');

    const section = await readComparisonSectionContent(
      root,
      'HEAD',
      'HEAD~1',
      status,
      'moved/edited.txt',
      'commit',
    );
    expect(section.patch.trimEnd()).toBe(edited.trimEnd());
  });
});
