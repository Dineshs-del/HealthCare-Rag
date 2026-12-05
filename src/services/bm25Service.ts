import {
  ProcessedChunk,
  processAuthorizedRecord,
} from "./documentProcessingService.js";

export interface RankedChunkResult {
  chunk_id: string;
  text: string;
  metadata: ProcessedChunk["metadata"];
  relevance_score: number;
}

export function tokenize(text: string): string[] {
  if (!text) {
    return [];
  }
  return text.toLowerCase().match(/\b[a-z0-9]+\b/g) ?? [];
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

export function rankChunks(
  query: string,
  chunks: ProcessedChunk[],
  topK = 3
): RankedChunkResult[] {
  if (!query || !query.trim() || chunks.length === 0 || topK <= 0) {
    return [];
  }

  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    return [];
  }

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

  const ranked: RankedChunkResult[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const score = calculateBm25Score({
      queryTokens,
      documentTokens: tokenizedDocuments[i],
      documentFrequency,
      totalDocuments,
      averageDocumentLength,
    });
    if (score > 0) {
      ranked.push({
        chunk_id: chunks[i].chunk_id,
        text: chunks[i].text,
        metadata: chunks[i].metadata,
        relevance_score: Math.round(score * 10000) / 10000,
      });
    }
  }

  ranked.sort((a, b) => b.relevance_score - a.relevance_score);
  return ranked.slice(0, topK);
}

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
