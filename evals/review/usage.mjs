import { readFileSync } from 'node:fs';

// Compare like workloads. A missing counter must never appear as a free review.
export function summarize({ items }) {
  const groups = new Map();
  let missing = 0;
  for (const { reviewHistory } of items) {
    for (const { complete, run } of reviewHistory ?? []) {
      const {
        cached_input_tokens: cached,
        input_tokens: input,
        output_tokens: output,
      } = run?.usage ?? {};
      if (
        ![input, cached, output].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        cached > input
      ) {
        missing++;
        continue;
      }
      const { effort, focus, mode, model } = run;
      const key = JSON.stringify([mode, model, effort, focus]);
      const row = groups.get(key) ?? {
        cached: 0,
        effort,
        focus,
        fresh: 0,
        incomplete: 0,
        mode,
        model,
        output: 0,
        reviews: 0,
        total: 0,
      };
      row.reviews++;
      row.incomplete += Number(complete !== true);
      row.fresh += input - cached;
      row.cached += cached;
      row.output += output;
      row.total += input + output;
      groups.set(key, row);
    }
  }
  return {
    groups: [...groups.values()].map((row) => ({
      ...row,
      mean: Math.round(row.total / row.reviews),
    })),
    missing,
  };
}

if (import.meta.main) {
  const result = summarize(JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8')));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
