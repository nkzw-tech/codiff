import type { ChangedFile } from '../types.ts';
import type { DiffSearchMatch, DiffSearchResult } from './app-types.ts';
import { getFirstVisibleSection, getItemId, getVisibleDiffSections } from './diff.ts';

export type DiffSearchOptions = {
  matchCase?: boolean;
  wholeWord?: boolean;
};

const isWordCharacter = (character: string | undefined): boolean =>
  character != null && /[\p{L}\p{N}_]/u.test(character);

export const findDiffSearchMatches = (
  text: string,
  query: string,
  options: DiffSearchOptions = {},
): Array<readonly [number, number]> => {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const { matchCase = false, wholeWord = false } = options;
  const haystack = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? trimmed : trimmed.toLowerCase();
  const checkStartBoundary = wholeWord && isWordCharacter(needle[0]);
  const checkEndBoundary = wholeWord && isWordCharacter(needle.at(-1));
  const ranges: Array<readonly [number, number]> = [];
  let index = haystack.indexOf(needle);

  while (index !== -1) {
    const end = index + needle.length;
    const validStart = !checkStartBoundary || !isWordCharacter(haystack[index - 1]);
    const validEnd = !checkEndBoundary || !isWordCharacter(haystack[end]);
    if (validStart && validEnd) {
      ranges.push([index, end]);
      index = haystack.indexOf(needle, end);
    } else {
      index = haystack.indexOf(needle, index + 1);
    }
  }

  return ranges;
};

const countOccurrences = (text: string, query: string, options: DiffSearchOptions) =>
  findDiffSearchMatches(text, query, options).length;

const lineContainsQuery = (text: string | undefined, query: string, options: DiffSearchOptions) =>
  text != null && countOccurrences(text, query, options) > 0;

export const getDiffSearchResult = (
  file: ChangedFile,
  showWhitespace: boolean,
  query: string,
  options: DiffSearchOptions = {},
): DiffSearchResult | null => {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return null;
  }

  const matches: Array<DiffSearchMatch> = [];
  let matchCount = 0;
  const seenLineMatches = new Set<string>();

  const pushMatch = (match: DiffSearchMatch, occurrences: number) => {
    matchCount += occurrences;
    const key = `${match.itemId}:${match.side ?? 'header'}:${match.lineNumber ?? 'header'}`;
    if (!seenLineMatches.has(key)) {
      seenLineMatches.add(key);
      matches.push(match);
    }
  };

  const headerOccurrences =
    countOccurrences(file.path, trimmedQuery, options) +
    (file.oldPath ? countOccurrences(file.oldPath, trimmedQuery, options) : 0);

  if (headerOccurrences > 0) {
    const section = getFirstVisibleSection(file, showWhitespace);
    if (section) {
      pushMatch(
        {
          filePath: file.path,
          itemId: getItemId(section),
        },
        headerOccurrences,
      );
    }
  }

  for (const { fileDiff, section } of getVisibleDiffSections(file, showWhitespace)) {
    const itemId = getItemId(section);

    for (const hunk of fileDiff.hunks) {
      let deletionLineNumber = hunk.deletionStart;
      let additionLineNumber = hunk.additionStart;

      for (const content of hunk.hunkContent) {
        if (content.type === 'context') {
          for (let index = 0; index < content.lines; index += 1) {
            const line = fileDiff.additionLines[content.additionLineIndex + index];
            const occurrences = countOccurrences(line ?? '', trimmedQuery, options);
            if (occurrences > 0) {
              pushMatch(
                {
                  filePath: file.path,
                  itemId,
                  lineNumber: additionLineNumber + index,
                  side: 'additions',
                },
                occurrences,
              );
            }
          }

          deletionLineNumber += content.lines;
          additionLineNumber += content.lines;
          continue;
        }

        for (let index = 0; index < content.deletions; index += 1) {
          const line = fileDiff.deletionLines[content.deletionLineIndex + index];
          const occurrences = countOccurrences(line ?? '', trimmedQuery, options);
          if (occurrences > 0) {
            pushMatch(
              {
                filePath: file.path,
                itemId,
                lineNumber: deletionLineNumber + index,
                side: 'deletions',
              },
              occurrences,
            );
          }
        }

        for (let index = 0; index < content.additions; index += 1) {
          const line = fileDiff.additionLines[content.additionLineIndex + index];
          const occurrences = countOccurrences(line ?? '', trimmedQuery, options);
          if (occurrences > 0) {
            pushMatch(
              {
                filePath: file.path,
                itemId,
                lineNumber: additionLineNumber + index,
                side: 'additions',
              },
              occurrences,
            );
          }
        }

        deletionLineNumber += content.deletions;
        additionLineNumber += content.additions;
      }
    }

    if (
      section.summary?.reason &&
      lineContainsQuery(section.summary.reason, trimmedQuery, options)
    ) {
      pushMatch(
        {
          filePath: file.path,
          itemId,
          lineNumber: 1,
          side: 'additions',
        },
        countOccurrences(section.summary.reason, trimmedQuery, options),
      );
    }
  }

  return matches.length > 0
    ? {
        file,
        matchCount,
        matches,
      }
    : null;
};
