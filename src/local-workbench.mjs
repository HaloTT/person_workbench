import { join, resolve } from "node:path";
import { sharedAgentMemories } from "./agent/memory.mjs";
import { fileURLToPath } from "node:url";
import { extractPublicVideoUrl, resolvePublicVideo, transcribePublicVideo } from "./submissions/public-video-source.mjs";
import { openStore } from "./submissions/store.mjs";
import { createWorkbench } from "./submissions/workbench.mjs";
import { makeUploadRendition } from "./submissions/upload-rendition.mjs";
import { createKnowledgeWiki } from "./knowledge/wiki.mjs";
import { createTopicOrganizer } from "./knowledge/topics.mjs";
import { createLibrary } from "./knowledge/library.mjs";
import { createWikiService } from "./knowledge/wiki-service.mjs";
import { searchWechatWeb } from "./entries/wechat/web-search.mjs";
import { createKnowledgeSearch } from "./knowledge/search.mjs";
import { createPersonalizationContext } from "./knowledge/personalization.mjs";
import { createReadingFeedbackService } from "./knowledge/reading-exercises.mjs";
import { createGoalInterviewService } from "./knowledge/goal-interviews.mjs";
import { generateGoalInterviewTurn } from "./knowledge/codex-goal-interview.mjs";
import { recommendWithCodex } from "./video-notes/codex-personalization.mjs";

export function openLocalWorkbench(options = {}) {
  const defaultDirectory = fileURLToPath(new URL("../.workbench", import.meta.url));
  const configuredDirectory = resolve(process.env.WORKBENCH_DATA_DIR || defaultDirectory);
  try {
    process.loadEnvFile(join(configuredDirectory, "local.env"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const dataDirectory = resolve(process.env.WORKBENCH_DATA_DIR || defaultDirectory);
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  const wiki = createKnowledgeWiki({ dataDirectory, store });
  const searchKnowledge = createKnowledgeSearch({ wiki, store });
  const wikiService = createWikiService({ store, wiki, searchKnowledge, searchWeb: searchWechatWeb,
    generate: options.wikiGenerate, worker: options.wikiWorker });
  const workbench = createWorkbench({
    store, dataDirectory, personalizationContext: createPersonalizationContext({ goals: store.goals, wiki, store }),
    goalInterviews: createGoalInterviewService({ goals: store.goals, generateTurn: generateGoalInterviewTurn }),
    readingFeedback: createReadingFeedbackService({ store }), searchKnowledge, wiki: wikiService,
    library: createLibrary({ wiki, store }),
    rememberKnowledgeAnswer: wiki.rememberAnswer, forgetKnowledgeAnswer: wiki.forgetAnswer,
    recommend: recommendWithCodex,
    extractShareUrl: extractPublicVideoUrl, resolveSource: resolvePublicVideo, transcribe: transcribePublicVideo,
    enableDiscovery: true, makeUploadRendition, ...options
  });
  workbench.sharedAgentMemories = () => sharedAgentMemories(dataDirectory);
  workbench.agentWikiPage = name => wiki.read(name);
  workbench.topics = createTopicOrganizer({ wiki, store });
  return { workbench, dataDirectory };
}
