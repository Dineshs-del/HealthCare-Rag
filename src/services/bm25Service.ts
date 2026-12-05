import { ConsentPermission } from "../store.js";
import {
  chunkAuthorizedRecordView,
  ProcessedChunk,
  processAuthorizedRecord,
} from "./documentProcessingService.js";
import {
  AuthorizedRecordView,
  getAuthorizedRecords,
} from "./recordService.js";

export interface RankedChunkResult {
  chunk_id: string;
  text: string;
  matched_snippet: string;
  metadata: ProcessedChunk["metadata"];
  relevance_score: number;
}

export interface PatientSearchResult {
  success: boolean;
  message: string;
  query: string;
  cache_hit: boolean;
  total_authorized_records: number;
  total_authorized_chunks: number;
  total_results: number;
  results: RankedChunkResult[];
}

interface CachedBm25Index {
  chunks: ProcessedChunk[];
  tokenizedDocuments: string[][];
  documentFrequency: Map<string, number>;
  averageDocumentLength: number;
}

/**
 * Bounded BM25 index cache keyed strictly by the exact sorted set of
 * currently authorized (record_id, updated_at) pairs.
 *
 * Why revocation cannot be bypassed by a stale cache:
 * 1. Every search FIRST calls getAuthorizedRecords(), which evaluates
 *    checkRecordAccess() live against current consents and current UTC time.
 * 2. The cache key is derived strictly from the returned authorized record IDs
 *    and their updated_at timestamps.
 * 3. If a consent is revoked or expires, that record ID disappears from the
 *    authorized list, generating a different cache key (or returning empty
 *    immediately). A revoked record can never be served from a prior entry.
 */
const MAX_CACHE_ENTRIES = 100;
const bm25IndexCache = new Map<string, CachedBm25Index>();

export function clearBm25IndexCache(): void {
  bm25IndexCache.clear();
}

export function getBm25CacheSize(): number {
  return bm25IndexCache.size;
}

export function buildBm25CacheKey(
  authorizedRecords: Pick<AuthorizedRecordView, "record_id" | "updated_at">[]
): string {
  return [...authorizedRecords]
    .sort((a, b) => a.record_id - b.record_id)
    .map((r) => `${r.record_id}:${r.updated_at}`)
    .join("|");
}

export function tokenize(text: string): string[] {
  if (!text) {
    return [];
  }
  return text.toLowerCase().match(/\b[a-z0-9]+\b/g) ?? [];
}

function buildIndexFromChunks(chunks: ProcessedChunk[]): CachedBm25Index {
  const tokenizedDocuments = chunks.map((chunk) => tokenize(chunk.text));
  const totalDocuments = tokenizedDocuments.length;
  const totalWords = tokenizedDocuments.reduce(
    (sum, doc) => sum + doc.length,
    0
  );
  const averageDocumentLength =
    totalDocuments > 0 ? totalWords / totalDocuments : 0;

  const documentFrequency = new Map<string, number>();
  for (const doc of tokenizedDocuments) {
    for (const term of new Set(doc)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  return {
    chunks,
    tokenizedDocuments,
    documentFrequency,
    averageDocumentLength,
  };
}

function getOrBuildIndexForAuthorizedRecords(
  authorizedRecords: AuthorizedRecordView[]
): { index: CachedBm25Index; cacheHit: boolean } {
  const cacheKey = buildBm25CacheKey(authorizedRecords);
  const existing = bm25IndexCache.get(cacheKey);
  if (existing) {
    return { index: existing, cacheHit: true };
  }

  const chunks: ProcessedChunk[] = [];
  for (const record of authorizedRecords) {
    chunks.push(...chunkAuthorizedRecordView(record, 180, 30));
  }

  const built = buildIndexFromChunks(chunks);
  if (bm25IndexCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = bm25IndexCache.keys().next().value;
    if (oldestKey !== undefined) {
      bm25IndexCache.delete(oldestKey);
    }
  }
  bm25IndexCache.set(cacheKey, built);
  return { index: built, cacheHit: false };
}

export function extractMatchedSnippet(
  chunkText: string,
  queryTokens: string[],
  maxLength = 220
): string {
  if (!chunkText) {
    return "";
  }
  const uniqueTerms = Array.from(new Set(queryTokens)).filter(Boolean);
  if (uniqueTerms.length === 0) {
    return chunkText.slice(0, maxLength);
  }

  const lines = chunkText
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const lower = line.toLowerCase();
    if (uniqueTerms.some((term) => lower.includes(term))) {
      return line.length > maxLength ? `${line.slice(0, maxLength)}...` : line;
    }
  }

  const lowerText = chunkText.toLowerCase();
  let firstMatchIdx = -1;
  for (const term of uniqueTerms) {
    const idx = lowerText.indexOf(term);
    if (idx !== -1 && (firstMatchIdx === -1 || idx < firstMatchIdx)) {
      firstMatchIdx = idx;
    }
  }

  if (firstMatchIdx === -1) {
    return chunkText.length > maxLength
      ? `${chunkText.slice(0, maxLength)}...`
      : chunkText;
  }

  const start = Math.max(0, firstMatchIdx - 60);
  const end = Math.min(chunkText.length, start + maxLength);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < chunkText.length ? "..." : "";
  return `${prefix}${chunkText.slice(start, end).trim()}${suffix}`;
}

export function calculateBm25Score(params: {
  queryTokens: string[];
  documentTokens: string[];
  documentFrequency: Map<string, number>;
  totalDocuments: number;
  averageDocumentLength: number;
  k1?: number;
  b?: number;
}): number {
  const {
    queryTokens,
    documentTokens,
    documentFrequency,
    totalDocuments,
    averageDocumentLength,
    k1 = 1.5,
    b = 0.75,
  } = params;

  if (
    documentTokens.length === 0 ||
    totalDocuments === 0 ||
    averageDocumentLength <= 0
  ) {
    return 0;
  }

  const termFrequency = new Map<string, number>();
  for (const token of documentTokens) {
    termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
  }

  let score = 0;
  const uniqueQueryTerms = new Set(queryTokens);

  for (const term of uniqueQueryTerms) {
    const frequency = termFrequency.get(term) ?? 0;
    if (frequency === 0) {
      continue;
    }

    const df = documentFrequency.get(term) ?? 0;
    const idf = Math.log(1 + (totalDocuments - df + 0.5) / (df + 0.5));
    const numerator = frequency * (k1 + 1);
    const denominator =
      frequency +
      k1 * (1 - b + b * (documentTokens.length / averageDocumentLength));
    score += idf * (numerator / denominator);
  }

  return score;
}

function rankFromIndex(
  query: string,
  index: CachedBm25Index,
  topK = 10
): RankedChunkResult[] {
  if (!query || !query.trim() || index.chunks.length === 0 || topK <= 0) {
    return [];
  }

  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    return [];
  }

  const totalDocuments = index.tokenizedDocuments.length;
  const ranked: RankedChunkResult[] = [];

  for (let i = 0; i < index.chunks.length; i += 1) {
    const score = calculateBm25Score({
      queryTokens,
      documentTokens: index.tokenizedDocuments[i],
      documentFrequency: index.documentFrequency,
      totalDocuments,
      averageDocumentLength: index.averageDocumentLength,
    });
    if (score > 0) {
      ranked.push({
        chunk_id: index.chunks[i].chunk_id,
        text: index.chunks[i].text,
        matched_snippet: extractMatchedSnippet(index.chunks[i].text, queryTokens),
        metadata: index.chunks[i].metadata,
        relevance_score: Math.round(score * 10000) / 10000,
      });
    }
  }

  ranked.sort((a, b) => b.relevance_score - a.relevance_score);
  return ranked.slice(0, topK);
}

export function rankChunks(
  query: string,
  chunks: ProcessedChunk[],
  topK = 3
): RankedChunkResult[] {
  const index = buildIndexFromChunks(chunks);
  return rankFromIndex(query, index, topK);
}

/**
 * Consent-gated patient search built strictly on top of getAuthorizedRecords().
 * Unauthorized records never enter the BM25 index or cache key.
 */
export function searchAuthorizedPatientRecords(
  doctorUserId: number,
  patientId: number,
  query: string,
  topK = 10,
  requiredPermission: ConsentPermission = "view"
): PatientSearchResult {
  const trimmedQuery = (query ?? "").trim();
  const authorizedRecords = getAuthorizedRecords(
    doctorUserId,
    patientId,
    requiredPermission,
    "search_retrieval"
  );

  if (!trimmedQuery) {
    return {
      success: false,
      message: "Enter a search term to search authorised records.",
      query: "",
      cache_hit: false,
      total_authorized_records: authorizedRecords.length,
      total_authorized_chunks: 0,
      total_results: 0,
      results: [],
    };
  }

  if (authorizedRecords.length === 0) {
    return {
      success: false,
      message: "No authorised medical records are available to search.",
      query: trimmedQuery,
      cache_hit: false,
      total_authorized_records: 0,
      total_authorized_chunks: 0,
      total_results: 0,
      results: [],
    };
  }

  const { index, cacheHit } = getOrBuildIndexForAuthorizedRecords(authorizedRecords);
  if (index.chunks.length === 0) {
    return {
      success: false,
      message: "Authorised records contain no searchable text.",
      query: trimmedQuery,
      cache_hit: cacheHit,
      total_authorized_records: authorizedRecords.length,
      total_authorized_chunks: 0,
      total_results: 0,
      results: [],
    };
  }

  const rawResults = rankFromIndex(trimmedQuery, index, Math.max(topK * 3, 20));

  // Deduplicate to the highest-scoring chunk per record so search results list each record once cleanly.
  const bestByRecord = new Map<number, RankedChunkResult>();
  for (const item of rawResults) {
    if (!bestByRecord.has(item.metadata.record_id)) {
      bestByRecord.set(item.metadata.record_id, item);
    }
  }
  const results = Array.from(bestByRecord.values()).slice(0, topK);

  return {
    success: true,
    message:
      results.length > 0
        ? `Found ${results.length} matching authorised record${results.length === 1 ? "" : "s"}.`
        : "No matching passages found in your authorised records.",
    query: trimmedQuery,
    cache_hit: cacheHit,
    total_authorized_records: authorizedRecords.length,
    total_authorized_chunks: index.chunks.length,
    total_results: results.length,
    results,
  };
}

/**
 * Legacy helper retained for direct record-ID search calls, still strictly gated
 * through processAuthorizedRecord -> getAuthorizedRecord -> checkRecordAccess.
 */
export function searchAuthorizedRecords(
  doctorUserId: number,
  recordIds: number[],
  query: string,
  topK = 3
): {
  success: boolean;
  message: string;
  total_authorized_chunks?: number;
  total_results?: number;
  results: RankedChunkResult[];
} {
  if (!query || !query.trim()) {
    return {
      success: false,
      message: "Please provide a search question.",
      results: [],
    };
  }

  if (!recordIds || recordIds.length === 0) {
    return {
      success: false,
      message: "No medical records were selected.",
      results: [],
    };
  }

  const authorizedChunks: ProcessedChunk[] = [];
  for (const recordId of recordIds) {
    const processed = processAuthorizedRecord(doctorUserId, recordId, 180, 30);
    if (!processed.success) {
      continue;
    }
    authorizedChunks.push(...processed.chunks);
  }

  if (authorizedChunks.length === 0) {
    return {
      success: false,
      message: "No authorized medical records were available for analysis.",
      results: [],
    };
  }

  const results = rankChunks(query, authorizedChunks, topK);
  return {
    success: true,
    message:
      results.length > 0
        ? "Search completed."
        : "No relevant information found in the authorized records.",
    total_authorized_chunks: authorizedChunks.length,
    total_results: results.length,
    results,
  };
}
