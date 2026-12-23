// @ts-check

const { readFile } = require('node:fs/promises');
const { basename, join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { getImageMimeType } = require('./git-state/common.cjs');

/**
 * @typedef {import('../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../core/types.ts').DiffImageContentRequest} DiffImageContentRequest
 * @typedef {import('../core/types.ts').DiffImageContentResult} DiffImageContentResult
 * @typedef {import('../core/types.ts').DiffSection} DiffSection
 * @typedef {import('../core/types.ts').DiffSectionContentRequest} DiffSectionContentRequest
 * @typedef {import('../core/types.ts').HtmlExportPayload} HtmlExportPayload
 * @typedef {import('../core/types.ts').SharedWalkthroughSnapshot} SharedWalkthroughSnapshot
 */

const PAYLOAD_PLACEHOLDER = '__CODIFF_EXPORT_PAYLOAD__';
const READ_CONCURRENCY = 8;
const templatePath = join(__dirname, '../dist/export.html');

const readTemplate = async () => {
  try {
    return await readFile(templatePath, 'utf8');
  } catch {
    throw new Error('The HTML export viewer is missing. Build Codiff and try again.');
  }
};

/**
 * @template T, R
 * @param {ReadonlyArray<T>} items
 * @param {(item: T) => Promise<R>} read
 * @returns {Promise<Array<R>>}
 */
const mapConcurrently = async (items, read) => {
  /** @type {Array<R>} */
  const results = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await read(items[index]);
      }
    }),
  );
  return results;
};

/** @param {DiffSection} section @returns {DiffSection} */
const getUnavailableSection = (section) => ({
  ...section,
  loadState: 'error',
  summary: { canLoad: false, reason: 'This file could not be loaded for the export.' },
});

/** @param {SharedWalkthroughSnapshot} snapshot */
const getHtmlExportName = ({ branch, repository: { root, source } }) => {
  const label =
    source.type === 'pull-request'
      ? `pr-${source.number ?? 'review'}`
      : source.type === 'commit'
        ? source.ref.slice(0, 12)
        : source.type === 'range'
          ? source.head
          : branch;
  const name = [basename(root), label]
    .filter(Boolean)
    .join('-')
    .replaceAll(/[^\w.-]+/g, '-')
    .replaceAll(/^[.-]+|-+$/g, '');
  return `${name || 'codiff'}.html`;
};

/**
 * Resolves everything the viewer would otherwise request from Codiff, and drops
 * local details that should not leave this machine.
 *
 * @param {{
 *   codiffVersion: string;
 *   readImage: (request: DiffImageContentRequest) => Promise<DiffImageContentResult>;
 *   readSection: (request: DiffSectionContentRequest) => Promise<DiffSection>;
 *   snapshot: SharedWalkthroughSnapshot;
 * }} options
 * @returns {Promise<HtmlExportPayload>}
 */
const createHtmlExportPayload = async ({ codiffVersion, readImage, readSection, snapshot }) => {
  const { source } = snapshot.repository;
  const root = basename(snapshot.repository.root);
  /** @type {Record<string, DiffImageContentResult>} */
  const images = {};

  const sections = await mapConcurrently(
    snapshot.files.flatMap((file) => file.sections.map((section) => ({ file, section }))),
    async ({ file: { path }, section }) => {
      const request = { kind: section.kind, path, source };
      if (
        getImageMimeType(path) &&
        (section.binary || section.loadState === 'deferred' || section.loadState === 'too-large')
      ) {
        images[`${section.kind}:${path}`] = await readImage(request).catch((error) => ({
          reason: error instanceof Error ? error.message : String(error),
          status: /** @type {const} */ ('unavailable'),
        }));
        return section;
      }
      if (section.loadState !== 'deferred' || section.summary?.canLoad === false) {
        return section;
      }
      try {
        return await readSection({
          ...request,
          force: true,
          showWhitespace: snapshot.preferences.showWhitespace,
        });
      } catch {
        return getUnavailableSection(section);
      }
    },
  );

  let index = 0;
  const files = snapshot.files.map(({ sharedViewedHunks: _sharedViewedHunks, ...file }) => ({
    ...file,
    sections: file.sections.map(() => sections[index++]),
  }));
  // Session excerpts may contain private conversation, and absolute paths reveal the local user.
  const { context: _context, ...walkthrough } = snapshot.walkthrough;

  return {
    images,
    snapshot: {
      ...snapshot,
      codiffVersion,
      exportedAt: new Date().toISOString(),
      files,
      repository: { ...snapshot.repository, root },
      walkthrough: { ...walkthrough, repo: { ...walkthrough.repo, root } },
    },
  };
};

/** @param {string} template @param {HtmlExportPayload} payload */
const embedHtmlExportPayload = (template, payload) => {
  const start = template.lastIndexOf(PAYLOAD_PLACEHOLDER);
  if (start === -1) {
    throw new Error('The HTML export viewer is invalid. Build Codiff and try again.');
  }
  return (
    template.slice(0, start) +
    // Base64 also keeps any markup in the diff inert.
    gzipSync(JSON.stringify(payload)).toString('base64') +
    template.slice(start + PAYLOAD_PLACEHOLDER.length)
  );
};

/** @param {Parameters<typeof createHtmlExportPayload>[0]} options */
const renderHtmlExport = async (options) => {
  const template = await readTemplate();
  return embedHtmlExportPayload(template, await createHtmlExportPayload(options));
};

module.exports = {
  createHtmlExportPayload,
  embedHtmlExportPayload,
  getHtmlExportName,
  renderHtmlExport,
};
