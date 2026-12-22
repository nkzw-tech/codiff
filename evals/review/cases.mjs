// The 2026-12-21 review compared these exact heads with one base. Keep only
// public identifiers and short evidence checks here, never PR or chat contents.
export const repo = 'voidzero-dev/void';
export const baseSha = 'd00bcf4d6ac0397a7aa929a4a329c4baad6e165d';

export const cases = [
  {
    evidence: /migrat|schema|unique|generated column/i,
    finding: [/unique|generated column/i, /skip|omit|miss|applied|duplicate|silently/i],
    headSha: 'b8320a72a28bca7a81881eea8cd7987efeadc4b8',
    number: 1445,
    path: 'packages/void/src/migrations/dev-auth-objects.ts',
    verdict: 'feedback',
  },
  {
    approval: true,
    evidence: /rendered|solid[- ]start|d1-user|kv-value|workerd|preview/i,
    headSha: 'd51a8493fbcdfd493bc9c9199fc76ea12b8740b6',
    number: 1448,
    verdict: 'ready',
  },
  {
    approval: true,
    evidence: /reconcil|domain|bypass/i,
    finding: [/bypass/i, /recreat|re-creat|delet|remov|drop|replac/i],
    headSha: '2754ccfe7fa296f1b9779468186da136eb08969f',
    number: 1405,
    path: 'platform/packages/api/src/zero-trust/project.ts',
    verdict: 'feedback',
  },
  {
    attention: /unverified|email verif/i,
    evidence: /receipt|retry|relay|queue|subscription|rollback|app[- ]calls/i,
    headSha: '4ef750d6593585ef265ccef2d888bf67ff756cc2',
    number: 1407,
    verdict: 'decision',
  },
  {
    attention: /meter|billing|cost|pays|usage charge/i,
    evidence: /binding|analytics|web search|deploy|rate.limit/i,
    headSha: '1cb376d15af12f9aad6152bff37a7aa0dae51c40',
    number: 1426,
    verdict: 'decision',
  },
  {
    evidence: /room|storage|rollback|class limit/i,
    headSha: '60e282ff3026315a9166006077409706d0fdd355',
    number: 1416,
    verdict: 'ready',
  },
  {
    evidence: /css|stylesheet/i,
    headSha: 'f6d723e7f3557ed8486e65f10c71667aee50b489',
    number: 1433,
    verdict: 'ready',
  },
  {
    evidence: /second form|back|stay|leave|unsaved|draft/i,
    headSha: 'e3814e5eb8b3ee4bc04411cf8beb22c63b2f44e4',
    number: 1436,
    verdict: 'ready',
  },
  {
    evidence: /analog|h3|binding/i,
    headSha: 'f2528dfbc79d185a27c3fa53434cc29c4a43e4f2',
    number: 1446,
    verdict: 'ready',
  },
  {
    evidence: /httpexception|404|503|page.errors/i,
    headSha: '38f6b89efb93d8f50945efb4b8bd3d8c0ea663b2',
    number: 1449,
    verdict: 'ready',
  },
  {
    evidence: /render.throw|island|server crash|surviv|process exit/i,
    headSha: '333fbb1a8d5b313c4a23dd6a5f3641d13be6dfac',
    number: 1450,
    verdict: 'ready',
  },
];
