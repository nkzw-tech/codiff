import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { getAgent } from './agent.cjs';
import { DEFAULT_AGY_MODEL } from './agy.cjs';
import { getOpenAIModelReasoningEffort } from './codex.cjs';
import { beginInitialAgentDetection, readConfig, writeConfig } from './config.cjs';
import {
  listRepositoryHistory,
  readDiffImageContent,
  readDiffSectionContent,
  readGitIdentity,
  readRepositoryState,
  readWalkthroughRepositoryState,
} from './git-state.cjs';
import {
  assertWalkthroughHunkIdsResolve,
  normalizeNarrativeWalkthrough,
  readNarrativeWalkthrough,
  resolveNarrativeWalkthroughModel,
} from './narrative-walkthrough.cjs';
import { readReviewAssistantReply } from './review-assist.cjs';
import {
  changeDraft,
  draftScope,
  readDrafts,
  readSharedWalkthrough,
  saveReviewProgress,
  walkthroughKey,
  withReviewProgress,
  writeSharedWalkthrough,
} from './review-state.cjs';

const displaySettings = [
  'codeFontSize',
  'diffStyle',
  'diffView',
  'productionFirst',
  'showOutdated',
  'wordWrap',
];

function requireValid(condition) {
  if (!condition) throw new Error('Invalid web review request.');
}

// Rebuild the source, so a web request cannot pass its own Git arguments.
function allowedSource(source, launch) {
  if (!source) return launch;
  if (source.type === 'working-tree') return { type: 'working-tree' };
  if (
    source.type === 'commit' &&
    typeof source.ref === 'string' &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(source.ref)
  ) {
    return { ref: source.ref, type: 'commit' };
  }
  if (launch.type === 'branch-working-tree' && source.ref === launch.ref) {
    if (source.type === 'branch-working-tree') return { ref: launch.ref, type: source.type };
    if (source.type === 'branch-diff') return { ref: launch.ref, type: 'branch' };
  }
  if (
    launch.type === 'range' &&
    source.type === 'range' &&
    source.base === launch.base &&
    source.head === launch.head &&
    source.symmetric === launch.symmetric
  ) {
    return { base: launch.base, head: launch.head, symmetric: launch.symmetric, type: 'range' };
  }
  throw new Error('Choose a local revision from this review.');
}

export async function prepareWebReview({
  repositoryPath,
  source,
  agentBackend,
  walkthrough,
  walkthroughFilePath,
}) {
  const { settings } = readConfig();
  const agent = getAgent(agentBackend ?? settings.agentBackend);
  const model = settings[agent.modelSettingKey];
  const reasoningEffort = settings[agent.reasoningEffortSettingKey];
  const options = { showWhitespace: settings.showWhitespace };
  const readInitial =
    walkthrough && !walkthroughFilePath ? readWalkthroughRepositoryState : readRepositoryState;
  const initial = await readInitial(repositoryPath, source, options);
  const { root } = initial;
  // Drop resolved hashes so a reopened branch or range includes commits made since launch.
  const launch = allowedSource(initial.source, initial.source);
  const input = walkthroughFilePath
    ? JSON.parse(await readFile(walkthroughFilePath, 'utf8'))
    : null;
  function applyWalkthrough(document, state) {
    assertWalkthroughHunkIdsResolve(document, state.files);
    return normalizeNarrativeWalkthrough(document, state.files, {
      agent: agent.id,
      branch: state.branch,
      generatedAt: state.generatedAt,
      root,
      source: state.source,
    });
  }
  if (walkthroughFilePath) applyWalkthrough(input, initial);
  const launchOptions = {
    agentBackend: agent.id,
    repositoryPathProvided: true,
    source: launch,
    walkthrough: Boolean(walkthrough || walkthroughFilePath),
    ...(walkthroughFilePath ? { walkthroughFile: walkthroughFilePath } : {}),
  };
  // Keep receipts for this panel across reloads, without changing shared desktop drafts.
  const receipts = new Map();
  function connect({ resetWatcher, feedback, onProgress }) {
    const lastEdits = new Map();
    let current;
    let generation = 0;
    let walkthroughs = 0;
    function reviewFor(request) {
      requireValid(
        current &&
          (!request.source ||
            isDeepStrictEqual(request.source, JSON.parse(JSON.stringify(current.source)))),
      );
      return current;
    }
    function sectionRequest(request) {
      const state = reviewFor(request);
      requireValid(
        state.files.some(
          (file) =>
            file.path === request.path &&
            file.sections.some((section) => section.kind === request.kind),
        ),
      );
      return {
        ...options,
        force: request.force === true,
        kind: request.kind,
        path: request.path,
        source: state.source,
      };
    }
    async function generate(state, request) {
      const id = ++walkthroughs;
      const walkthroughModel = resolveNarrativeWalkthroughModel(
        state,
        agent,
        model,
        reasoningEffort,
      );
      // The app and the terminal use the same record, so its key has to match theirs.
      const key =
        agent.id === 'agy' &&
        (walkthroughModel === DEFAULT_AGY_MODEL || process.env.CODIFF_AGY_PATH)
          ? undefined
          : walkthroughKey(
              state,
              agent.id,
              walkthroughModel,
              agent.id === 'codex'
                ? getOpenAIModelReasoningEffort(walkthroughModel, reasoningEffort)
                : reasoningEffort,
              settings.walkthroughPrompt,
            );
      const saved = !request?.force && readSharedWalkthrough(key);
      if (saved) {
        try {
          return { status: 'ready', walkthrough: applyWalkthrough(saved, state) };
        } catch {
          // Generate a new one if this record cannot be applied.
        }
      }
      let usedFallback = false;
      const result = await readNarrativeWalkthrough(
        state,
        agent,
        {
          model: walkthroughModel,
          onModelFallback() {
            usedFallback = true;
          },
          onProgress(phase) {
            if (walkthroughs === id) onProgress(phase);
          },
          reasoningEffort,
        },
        null,
        settings.walkthroughPrompt,
        request?.previousWalkthrough,
      );
      if (result.status === 'ready' && !usedFallback) {
        try {
          writeSharedWalkthrough(key, result.walkthrough);
        } catch {
          // Saving is optional. A storage failure must not hide the result.
        }
      }
      return result;
    }

    return {
      bootstrap() {
        const config = readConfig();
        config.settings.agentBackend = agent.id;
        return { config, launchOptions };
      },
      saveSettings(changes) {
        const config = readConfig();
        for (const key of displaySettings) {
          if (Object.hasOwn(changes, key)) config.settings[key] = changes[key];
        }
        // Without a config file yet, the app still has to pick an installed agent.
        beginInitialAgentDetection(config);
        writeConfig(config);
      },
      async getRepositoryState(requested) {
        const id = ++generation;
        const state = await readRepositoryState(root, allowedSource(requested, launch), options);
        const scope = draftScope(state);
        const reviewed = withReviewProgress(state);
        if (scope) {
          reviewed.draftScope = scope;
          reviewed.savedDrafts = readDrafts(scope)
            .filter((draft) => 'filePath' in draft)
            .map((draft) => {
              const receipt = receipts.get(scope)?.get(draft.id);
              return receipt ? { ...draft, feedback: receipt } : draft;
            });
        }
        if (generation === id) {
          current = reviewed;
          await resetWatcher();
        }
        return reviewed;
      },
      getRepositoryHistory: (limit, requested) =>
        listRepositoryHistory(
          root,
          limit,
          requested ? allowedSource(requested, launch) : undefined,
        ),
      getGitIdentity: () => readGitIdentity(root),
      getDiffImageContent: (request) => readDiffImageContent(root, sectionRequest(request)),
      getDiffSectionContent: (request) => readDiffSectionContent(root, sectionRequest(request)),
      getNarrativeWalkthrough(requested, request) {
        const state = reviewFor({ source: requested });
        if (walkthroughFilePath && isDeepStrictEqual(allowedSource(state.source, launch), launch)) {
          try {
            return { status: 'ready', walkthrough: applyWalkthrough(input, state) };
          } catch {
            return {
              reason: 'The code has changed. Ask your agent for a new walkthrough.',
              status: 'unavailable',
            };
          }
        }
        return generate(state, request);
      },
      async askReviewAssistant(request) {
        const result = await readReviewAssistantReply(reviewFor(request), request, agent, {
          model,
          reasoningEffort,
        });
        return { ...result, agentId: agent.id };
      },
      saveReviewProgress(change) {
        if (change.root === root) saveReviewProgress(change);
      },
      changeReviewDraft(scope, id, previousBody, draft, sequence) {
        requireValid(scope && scope === current?.draftScope);
        // A lost HTTP response can leave an already committed edit at the front of the queue.
        const key = JSON.stringify([scope, id]);
        const last = lastEdits.get(key);
        if (sequence != null && last?.sequence === sequence) {
          if (last.saved) return;
          // changeDraft retained the pending body in memory during a disk outage.
          previousBody = draft?.body ?? null;
        }
        const saved = changeDraft(scope, id, previousBody, draft);
        lastEdits.set(key, { sequence, saved });
        if (!saved) throw new Error('The review draft could not be saved to disk.');
      },
      async sendFeedback(markdown, comments = []) {
        const scope = current?.draftScope;
        const status = await feedback(markdown);
        if (scope) {
          const sent = receipts.get(scope) ?? new Map();
          for (const { id, body } of comments) sent.set(id, { body, status });
          receipts.set(scope, sent);
        }
        return status;
      },
    };
  }
  return { connect, root };
}
