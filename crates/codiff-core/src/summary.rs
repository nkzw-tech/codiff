//! Line counts per file and per role, for the sidebar totals.

use std::sync::LazyLock;

use regex::Regex;

use crate::hunks::section_hunks;
use crate::repo::ChangedFile;

/// What a file is for, rather than its language: test and tooling conventions win
/// over source extensions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    Prod,
    Tests,
    Other,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LineCount {
    pub added: u32,
    pub deleted: u32,
}

impl std::ops::AddAssign for LineCount {
    fn add_assign(&mut self, other: Self) {
        self.added += other.added;
        self.deleted += other.deleted;
    }
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap()
}

static TEST_DIRECTORY: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)^(?:__)?(?:tests?|specs?|fixtures?|snapshots?|mocks?)(?:__)?$|^(?:e2e|testdata|testutils|test-utils|testing|benchmarks?|cypress|playwright)$",
    )
});
static TEST_FILENAME: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?:[._-](?:tests?|specs?|bench)(?:[._-]|$)|^(?:test[._-]|conftest\.|Test[A-Z])|Tests?\.[^.]+$)",
    )
});
static SUPPORT_DIRECTORY: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)^(?:docs?|documentation|examples?|scripts?|tools?|tooling|bin|ci|\.github|\.gitlab|\.circleci|\.husky|\.vscode|\.idea|vendor|vendors|third[-_]party|node_modules|dist|coverage|out)$",
    )
});
static SUPPORT_FILENAME: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)(?:^\.|[._-]config(?:[._-]|$)|(?:^|[._-])lock(?:[._-]|b?$)|^(?:readme|changelog|license|licence|contributing|authors|codeowners|makefile|gnumakefile|justfile|dockerfile|containerfile|procfile|gemfile|rakefile|brewfile)(?:[._-]|$)|^(?:package\.json|cargo\.toml|go\.(?:mod|sum|work)|pyproject\.toml|requirements[^/]*\.txt|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradlew(?:\.bat)?|tsconfig[^/]*\.json|jsconfig[^/]*\.json|npm-shrinkwrap\.json)$)",
    )
});
static SOURCE_EXTENSION: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)\.(?:[cm]?[jt]sx?|[ch](?:pp|xx)?|cc|cs|fsx?|vb|go|rs|pyi?|rb|php|java|kt|kts|scala|swift|m|mm|dart|exs?|erl|hrl|hs|lhs|clj[cs]?|cljs|edn|elm|ml|mli|lua|pl|pm|r|jl|zig|nim|vue|svelte|astro|html?|css|scss|sass|less|styl|sql|graphql|gql|proto|prisma|sol|ex|eex|heex|erb|hbs|mustache|twig|jinja2?|liquid|razor|cshtml|xaml|wgsl|glsl|vert|frag)$",
    )
});
static RESOURCE_EXTENSION: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)\.(?:svg|png|jpe?g|gif|webp|avif|ico|icns|woff2?|ttf|otf|mp[34]|wav|ogg|webm|pdf|po|pot|arb|strings|stringsdict|resx)$",
    )
});
static RUNTIME_DIRECTORY: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)^(?:src|app|lib|assets|resources|public|static|locales|translations|migrations|schemas)$",
    )
});
static SNAPSHOT: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\.(?:snap|snapshot)$"));
static SUPPORT_EXTENSION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\.(?:mdx?|rst|adoc|sh|bash|zsh|fish|ps1|bat|cmd)$"));
static RUNTIME_DATA: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\.(?:json|ya?ml|toml|xml|csv|tsv|txt|wasm)$"));

pub fn category(path: &str) -> Category {
    let normalized = path.replace('\\', "/");
    let mut parts: Vec<&str> = normalized.split('/').collect();
    let filename = parts.pop().unwrap_or_default();
    let in_directory = |pattern: &Regex| parts.iter().any(|part| pattern.is_match(part));

    if in_directory(&TEST_DIRECTORY)
        || (SOURCE_EXTENSION.is_match(filename) && TEST_FILENAME.is_match(filename))
        || SNAPSHOT.is_match(filename)
    {
        Category::Tests
    } else if in_directory(&SUPPORT_DIRECTORY)
        || SUPPORT_FILENAME.is_match(filename)
        || SUPPORT_EXTENSION.is_match(filename)
    {
        Category::Other
    } else if SOURCE_EXTENSION.is_match(filename)
        || RESOURCE_EXTENSION.is_match(filename)
        || (in_directory(&RUNTIME_DIRECTORY) && RUNTIME_DATA.is_match(filename))
    {
        Category::Prod
    } else {
        Category::Other
    }
}

/// Added and deleted lines across every section of a file.
pub fn line_count(file: &ChangedFile) -> LineCount {
    let mut count = LineCount::default();
    for hunk in file.sections.iter().flat_map(|section| section_hunks(file, section)) {
        count += LineCount { added: hunk.added, deleted: hunk.deleted };
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn categorizes_by_role() {
        let cases = [
            ("src/main.rs", Category::Prod),
            ("crates/core/src/lib.rs", Category::Prod),
            ("src/locales/en.json", Category::Prod),
            ("tests/repo.rs", Category::Tests),
            ("src/app.test.tsx", Category::Tests),
            ("web/__snapshots__/a.txt", Category::Tests),
            ("src/view.snap", Category::Tests),
            ("README.md", Category::Other),
            ("Cargo.toml", Category::Other),
            ("Cargo.lock", Category::Other),
            ("scripts/build.ts", Category::Other),
            ("notes.txt", Category::Other),
        ];
        for (path, expected) in cases {
            assert_eq!(category(path), expected, "{path}");
        }
    }
}
