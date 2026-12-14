export {
  MemoryError,
  lexicalScore,
  typedRecencyScore,
  provenanceScore,
  dedupeHits,
  scopeMatches,
  escapeLikePattern,
  fetchTimeline
} from "./scoring.js";

export type {
  ScopeFilter,
  StructuredHit,
  VectorHit,
  RetrievalHit
} from "./scoring.js";

export {
  hybridRetrieve,
  hybridSearch,
  compileCandidateSet
} from "./retrieval.js";
