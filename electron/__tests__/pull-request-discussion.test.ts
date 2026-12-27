import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';
import type { PullRequestDiscussion, PullRequestThreadAction } from '../../core/types.ts';

const { readPullRequestDiscussion, actOnPullRequestThread } = createRequire(import.meta.url)(
  '../git-state/pull-request-discussion.cjs',
) as {
  readPullRequestDiscussion: (path: string, url: string) => Promise<PullRequestDiscussion>;
  actOnPullRequestThread: (path: string, request: PullRequestThreadAction) => Promise<void>;
};

test('GitHub discussion joins every page, preserves replies and scopes actions to the selected PR', async () => {
  await using dir = await createTemporaryDirectory('codiff-discussion-');
  const gh = join(dir.path, 'gh');
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const response=value=>process.stdout.write(JSON.stringify(value));
const page=(id,number,isResolved)=>({data:{viewer:{login:'alex'},repository:{pullRequest:{reviewThreads:{nodes:[{id,isResolved,viewerCanResolve:!isResolved,viewerCanReply:true,comments:{nodes:[{databaseId:number}]}}]}}}}});
if(args.includes('POST')){
  fs.appendFileSync('writes',args.join(' ')+fs.readFileSync(0,'utf8'));
  response({});
}else if(args.some(x=>x.includes('resolveReviewThread('))){
  fs.appendFileSync('writes',args.at(-1));
  response({data:{resolveReviewThread:{thread:{id:'B',isResolved:true}}}});
}else if(!args.includes('--paginate')||!args.includes('--slurp'))process.exit(1);
else if(args.includes('graphql')){
  if(args.includes('number=99'))process.exit(1);
  response([page('A',40,true),page('B',50,false)]);
}else if(args.at(-1).includes('/issues/'))response([[{id:1,created_at:'01',body:'Hello',user:{type:'Bot',login:'ci'}}],[{id:2,created_at:'05',body:'Follow up'}]]);
else if(args.at(-1).includes('/reviews?'))response([[{id:1,submitted_at:'03',body:'Changes here',user:{type:'Bot',login:'ci'},state:'CHANGES_REQUESTED'},{id:2,submitted_at:'04',state:'COMMENTED',body:'',user:{login:'Alex'}},{id:4,submitted_at:'06',state:'COMMENTED',body:'',user:{login:'alex'}},{id:3,submitted_at:'10',user:{login:'alex'},state:'PENDING',body:'Private'},{id:5,submitted_at:'07',state:'APPROVED',body:''}]]);
else response([[{id:40,user:{type:'Bot',login:'ci'},body:'Old',path:'a.ts',original_line:42,created_at:'02'},{id:50,pull_request_review_id:2,subject_type:'file',path:'b.ts',body:'New',created_at:'04'}],[{id:51,pull_request_review_id:4,in_reply_to_id:50,body:'Reply',path:'b.ts',created_at:'06'}]]);
`,
  );
  await chmod(gh, 0o755);
  await using _env = createTemporaryEnvironment({ CODIFF_GH_PATH: gh });
  const url = 'https://github.com/owner/project/pull/9';
  const { entries, unavailable, lastReviewedAt } = await readPullRequestDiscussion(dir.path, url);
  expect(lastReviewedAt).toBe('04');
  expect(unavailable).toEqual([]);
  expect(entries.map((e) => e.id)).toEqual([
    'issue:1',
    'github:40',
    'review:1',
    'github:50',
    'issue:2',
    'github:51',
    'review:5',
  ]);
  expect(entries.filter((entry) => entry.author.isBot).map((entry) => entry.id)).toEqual([
    'issue:1',
    'github:40',
    'review:1',
  ]);
  expect(entries[1].inline).toMatchObject({ resolved: true, outdated: true, line: 42 });
  expect(entries[2].review).toBe('requested changes');
  expect(entries[3].inline).toMatchObject({ outdated: false, canResolve: true });
  expect(entries[5].inline).toMatchObject({ rootId: 50, threadId: 'B' });
  const partial = await readPullRequestDiscussion(dir.path, url + '9');
  expect(partial.unavailable).toEqual(['thread status']);
  expect(partial.entries).toHaveLength(7);
  expect(partial.entries[3].inline?.canResolve).toBe(false);
  const thread = { url, rootId: 50, threadId: 'B' };
  await expect(
    actOnPullRequestThread(dir.path, { ...thread, action: 'resolve', threadId: 'A' }),
  ).rejects.toThrow('no longer');
  await actOnPullRequestThread(dir.path, { ...thread, action: 'resolve' });
  await actOnPullRequestThread(dir.path, { ...thread, action: 'reply', body: 'Good point.' });
  await actOnPullRequestThread(dir.path, { action: 'comment', body: '@alex Confirmed.', url });
  const writes = await readFile(join(dir.path, 'writes'), 'utf8');
  expect(writes).toContain('id=B');
  expect(writes).not.toContain('id=A');
  expect(writes).toContain('repos/owner/project/pulls/9/comments/50/replies');
  expect(writes).toContain('Good point.');
  expect(writes).toContain('repos/owner/project/issues/9/comments');
  expect(writes).toContain('@alex Confirmed.');
});
