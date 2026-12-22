import type { ChangedFile } from '../types.ts';
import { getDiffLineCount, getTotalDiffLineCount } from './diff.ts';

export type DiffFileCategory = 'prod' | 'tests' | 'other';

const testDirectory =
  /^(?:__)?(?:tests?|specs?|fixtures?|snapshots?|mocks?)(?:__)?$|^(?:e2e|testdata|testutils|test-utils|testing|bench(?:es|marks?)?|evals|cypress|playwright)$|[-_]fixtures$/i;
const testFilename =
  /(?:(?:[._-](?:tests?|spec|bench)|\.specs)(?:[._-]|$)|^(?:test[._-]|conftest\.|Test[A-Z])|Tests?\.[^.]+$)/;
const supportDirectory =
  /^(?:docs?|documentation|examples?|scripts?|tooling|bin|ci|\.github|\.gitlab|\.circleci|\.husky|\.vscode|\.idea|vendor|vendors|third[-_]party|node_modules|dist|coverage|out)$/i;
// In application source, "tools" and "playground" can be shipped features.
// A top-level tools/ or playground/ still owns any nested src/ directories.
const isSupportPath = (directories: ReadonlyArray<string>) => {
  let inSource = false;
  for (const directory of directories) {
    if (
      supportDirectory.test(directory) ||
      (!inSource && /^(?:tools?|playgrounds?)$/i.test(directory))
    ) {
      return true;
    }
    inSource ||= /^(?:src|app|lib)$/i.test(directory);
  }
  return false;
};
const supportFilename =
  /(?:^\.|[._-]config(?:[._-]|$)|(?:^|[._-])lock(?:[._-]|b?$)|^(?:readme|changelog|license|licence|contributing|authors|codeowners|makefile|gnumakefile|justfile|dockerfile|containerfile|procfile|gemfile|rakefile|brewfile)(?:[._-]|$)|^(?:package\.json|cargo\.toml|go\.(?:mod|sum|work)|pyproject\.toml|requirements[^/]*\.txt|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradlew(?:\.bat)?|tsconfig[^/]*\.json|jsconfig[^/]*\.json|npm-shrinkwrap\.json)$)/i;
const sourceExtension =
  /\.(?:[cm]?[jt]sx?|[ch](?:pp|xx)?|cc|cs|fsx?|vb|go|rs|pyi?|rb|php|java|kt|kts|scala|swift|m|mm|dart|exs?|erl|hrl|hs|lhs|clj[cs]?|cljs|edn|elm|ml|mli|lua|pl|pm|r|jl|zig|nim|vue|svelte|astro|html?|css|scss|sass|less|styl|sql|graphql|gql|proto|prisma|sol|ex|eex|heex|erb|hbs|mustache|twig|jinja2?|liquid|razor|cshtml|xaml|wgsl|glsl|vert|frag)$/i;
const resourceExtension =
  /\.(?:svg|png|jpe?g|gif|webp|avif|ico|icns|woff2?|ttf|otf|mp[34]|wav|ogg|webm|pdf|po|pot|arb|strings|stringsdict|resx)$/i;
const runtimeDirectory =
  /^(?:src|app|lib|assets|resources|public|static|locales|translations|migrations|schemas)$/i;

/** File roles, rather than languages: specific test/tooling conventions win over source extensions. */
export const getDiffFileCategory = (path: string): DiffFileCategory => {
  const parts = path.replaceAll('\\', '/').split('/');
  const filename = parts.at(-1) ?? '';
  const directories = parts.slice(0, -1);

  if (
    directories.some((part) => testDirectory.test(part)) ||
    (sourceExtension.test(filename) && testFilename.test(filename)) ||
    /\.(?:snap|snapshot)$/i.test(filename)
  ) {
    return 'tests';
  }
  if (
    isSupportPath(directories) ||
    supportFilename.test(filename) ||
    /\.(?:mdx?|rst|adoc|sh|bash|zsh|fish|ps1|bat|cmd)$/i.test(filename)
  ) {
    return 'other';
  }
  if (
    sourceExtension.test(filename) ||
    resourceExtension.test(filename) ||
    (directories.some((part) => runtimeDirectory.test(part)) &&
      /\.(?:json|ya?ml|toml|xml|csv|tsv|txt|wasm)$/i.test(filename))
  ) {
    return 'prod';
  }
  return 'other';
};

export type ProductionSummary = {
  additions: number;
  deletions: number;
  files: number;
  largest: Array<{ changed: number; path: string }>;
};

export function productionSummary(): ProductionSummary {
  return { additions: 0, deletions: 0, files: 0, largest: [] };
}

// Keep the list selector bounded even for PRs with thousands of files.
export function addProductionFile(
  summary: ProductionSummary,
  path: string,
  additions: number,
  deletions: number,
) {
  summary.additions += additions;
  summary.deletions += deletions;
  summary.files++;
  const changed = additions + deletions;
  const { largest } = summary;
  if (largest.length < 4 || changed > largest[3].changed) {
    largest.push({ changed, path });
    largest.sort((a, b) => b.changed - a.changed);
    largest.length = Math.min(largest.length, 4);
  }
}

export const getDiffSummary = (files: ReadonlyArray<ChangedFile>, showWhitespace: boolean) => {
  const categories = {
    other: { additions: 0, countable: true, deletions: 0 },
    prod: { ...productionSummary(), countable: true },
    tests: { additions: 0, countable: true, deletions: 0 },
  };
  const lineCounts = files.map((file) => {
    const lineCount = getDiffLineCount(file, showWhitespace);
    if (lineCount.countable) {
      const role = getDiffFileCategory(file.path);
      if (role === 'prod') {
        addProductionFile(categories.prod, file.path, lineCount.additions, lineCount.deletions);
      } else {
        categories[role].additions += lineCount.additions;
        categories[role].deletions += lineCount.deletions;
      }
    }
    return lineCount;
  });
  return { categories, total: getTotalDiffLineCount(lineCounts) };
};
