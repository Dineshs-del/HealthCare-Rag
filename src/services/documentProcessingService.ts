import { getAuthorizedRecord } from "./recordService.js";

export interface RawChunk {
  chunk_index: number;
  text: string;
  word_count: number;
}

export interface ProcessedChunk {
  chunk_id: string;
  text: string;
  metadata: {
    record_id: number;
    patient_id: number;
    hospital_id: number;
    record_title: string;
    record_type: string;
    record_date: string | null;
    chunk_index: number;
  };
  word_count: number;
}

export function cleanExtractedText(text: string): string {
  if (!text || !text.trim()) {
    return "";
  }

  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function splitIntoChunks(
  text: string,
  chunkSize = 180,
  overlap = 30
): RawChunk[] {
  if (chunkSize <= 0) {
    throw new Error("chunkSize must be greater than zero.");
  }
  if (overlap < 0 || overlap >= chunkSize) {
    throw new Error("overlap must be non-negative and smaller than chunkSize.");
  }

  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [];
  }

  const chunks: RawChunk[] = [];
  let start = 0;
  let chunkIndex = 0;

  while (start < words.length) {
    const end = Math.min(start + chunkSize, words.length);
    const slice = words.slice(start, end);
    chunks.push({
      chunk_index: chunkIndex,
      text: slice.join(" "),
      word_count: slice.length,
    });
    chunkIndex += 1;

    if (end === words.length) {
      break;
    }
    start = end - overlap;
  }

  return chunks;
}

export function processAuthorizedRecord(
  doctorUserId: number,
  recordId: number,
  chunkSize = 180,
  overlap = 30
): {
  success: boolean;
  allowed: boolean;
  message: string;
  reason?: string;
  record_id?: number;
  total_chunks?: number;
  chunks: ProcessedChunk[];
} {
  const result = getAuthorizedRecord(doctorUserId, recordId, "view_and_analyze");

  if (!result.success || !result.record) {
    return {
      success: false,
      allowed: result.allowed,
      message: result.message || "Record processing failed.",
      reason: result.reason,
      chunks: [],
    };
  }

  const record = result.record;
  const cleanedText = cleanExtractedText(record.extracted_text);

  if (!cleanedText) {
    return {
      success: false,
      allowed: true,
      message: "The record contains no readable text.",
      chunks: [],
    };
  }

  const rawChunks = splitIntoChunks(cleanedText, chunkSize, overlap);
  const processedChunks: ProcessedChunk[] = rawChunks.map((chunk) => ({
    chunk_id: `record_${record.record_id}_chunk_${chunk.chunk_index}`,
    text: chunk.text,
    metadata: {
      record_id: record.record_id,
      patient_id: record.patient_id,
      hospital_id: record.hospital_id,
      record_title: record.record_title,
      record_type: record.record_type,
      record_date: record.record_date,
      chunk_index: chunk.chunk_index,
    },
    word_count: chunk.word_count,
  }));

  return {
    success: true,
    allowed: true,
    message: "Authorized medical record processed successfully.",
    record_id: record.record_id,
    total_chunks: processedChunks.length,
    chunks: processedChunks,
  };
}
