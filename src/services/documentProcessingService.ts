import {
  Allergy,
  ConsentPermission,
  DemographicFact,
  DemographicField,
  DiagnosisFact,
  DiagnosisPolarity,
  Medication,
  MedicationStatus,
  Observation,
  store,
  utcNowIso,
} from "../store.js";
import {
  ALLERGY_SUBSTANCE_ALIASES,
  CONDITION_VOCABULARY,
  DRUG_NAME_ALIASES,
} from "../data/clinicalVocabularies.js";
import {
  AuthorizedRecordView,
  getAuthorizedRecord,
  getAuthorizedRecords,
} from "./recordService.js";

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
    hospital_name: string;
    record_title: string;
    record_type: string;
    record_date: string | null;
    chunk_index: number;
  };
  word_count: number;
}

export interface ExtractedObservationInput {
  name: string;
  value: number;
  unit: string | null;
  reference_low: number | null;
  reference_high: number | null;
  source_page: number;
  source_snippet: string;
}

export interface ExtractedMedicationInput {
  drug_name: string;
  dose_value: number | null;
  dose_unit: string | null;
  frequency: string | null;
  status: MedicationStatus;
  source_page: number;
  source_snippet: string;
}

export interface ExtractedAllergyInput {
  substance: string;
  is_nkda: boolean;
  reaction: string | null;
  source_page: number;
  source_snippet: string;
}

export interface ExtractedDemographicInput {
  field: DemographicField;
  value: string;
  source_page: number;
  source_snippet: string;
}

export interface ExtractedDiagnosisInput {
  condition: string;
  polarity: DiagnosisPolarity;
  source_page: number;
  source_snippet: string;
}

/**
 * Common laboratory test name aliases mapped to a single normalized canonical key.
 * Rule-based: unrecognized formats or non-standard names without known units are skipped.
 */
const LAB_NAME_ALIASES: Record<string, string> = {
  hb: "hemoglobin",
  hgb: "hemoglobin",
  haemoglobin: "hemoglobin",
  hemoglobin: "hemoglobin",
  creatinine: "creatinine",
  "serum creatinine": "creatinine",
  scr: "creatinine",
  "fasting glucose": "fasting glucose",
  glucose: "fasting glucose",
  "blood glucose": "fasting glucose",
  fbg: "fasting glucose",
  hba1c: "hba1c",
  a1c: "hba1c",
  "hemoglobin a1c": "hba1c",
  "haemoglobin a1c": "hba1c",
  "glycated hemoglobin": "hba1c",
  wbc: "white blood cell count",
  "white blood cell": "white blood cell count",
  "white blood cell count": "white blood cell count",
  leukocytes: "white blood cell count",
  platelets: "platelet count",
  "platelet count": "platelet count",
  plt: "platelet count",
  tsh: "tsh",
  "thyroid stimulating hormone": "tsh",
  "total cholesterol": "total cholesterol",
  cholesterol: "total cholesterol",
  ldl: "ldl cholesterol",
  "ldl cholesterol": "ldl cholesterol",
  "ldl-c": "ldl cholesterol",
  hdl: "hdl cholesterol",
  "hdl cholesterol": "hdl cholesterol",
  "hdl-c": "hdl cholesterol",
  triglycerides: "triglycerides",
  potassium: "potassium",
  "serum potassium": "potassium",
  sodium: "sodium",
  "serum sodium": "sodium",
  egfr: "egfr",
  gfr: "egfr",
  "vitamin d": "vitamin d",
  "25-oh vitamin d": "vitamin d",
  alt: "alt",
  sgpt: "alt",
  ast: "ast",
  sgot: "ast",
  bun: "bun",
  "blood urea nitrogen": "bun",
  ferritin: "ferritin",
};

const KNOWN_MEDICAL_UNITS = new Set([
  "g/dl",
  "g/l",
  "mg/dl",
  "mg/l",
  "mmol/l",
  "meq/l",
  "u/l",
  "iu/l",
  "miu/l",
  "uiu/ml",
  "ng/ml",
  "nmol/l",
  "pg/ml",
  "k/ul",
  "k/mcl",
  "cells/mcl",
  "cells/ul",
  "10^9/l",
  "10^12/l",
  "%",
  "ml/min/1.73m2",
  "umol/l",
  "µmol/l",
  "fl",
  "pg",
]);

const NON_OBSERVATION_PREFIXES = new Set([
  "patient",
  "hospital",
  "date",
  "record date",
  "dob",
  "date of birth",
  "age",
  "gender",
  "sex",
  "blood group",
  "blood type",
  "doctor",
  "physician",
  "assessment",
  "impression",
  "plan",
  "notes",
  "summary",
  "blood pressure",
  "bp",
  "resting heart rate",
  "heart rate",
  "pulse",
  "page",
  "medication",
  "medications",
  "allergy",
  "allergies",
  "diagnosis",
  "diagnoses",
]);

function splitDocumentPages(text: string): { page: number; lines: string[] }[] {
  if (!text || !text.trim()) {
    return [];
  }
  const normalizedText = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawPages = normalizedText.split("\f");
  const result: { page: number; lines: string[] }[] = [];

  for (let i = 0; i < rawPages.length; i += 1) {
    let currentPage = i + 1;
    let bucket: string[] = [];
    for (const rawLine of rawPages[i].split("\n")) {
      const trimmed = rawLine.trim();
      const marker = trimmed.match(/^-{2,}\s*page\s+(\d+)\s*-{2,}$/i);
      if (marker) {
        if (bucket.length > 0) {
          result.push({ page: currentPage, lines: bucket });
          bucket = [];
        }
        const parsed = Number(marker[1]);
        if (Number.isInteger(parsed) && parsed > 0) {
          currentPage = parsed;
        }
        continue;
      }
      bucket.push(trimmed);
    }
    if (bucket.length > 0) {
      result.push({ page: currentPage, lines: bucket });
    }
  }
  return result;
}

export function normalizeObservationName(rawName: string): string {
  const cleaned = rawName
    .toLowerCase()
    .replace(/[_*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return LAB_NAME_ALIASES[cleaned] ?? cleaned;
}

export function normalizeDrugName(rawName: string): string | null {
  const cleaned = rawName
    .toLowerCase()
    .replace(/[_*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return DRUG_NAME_ALIASES[cleaned] ?? null;
}

export function normalizeAllergySubstance(rawName: string): string {
  const cleaned = rawName
    .toLowerCase()
    .replace(/[_*.,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ALLERGY_SUBSTANCE_ALIASES[cleaned] ?? cleaned;
}

function parseReferenceRange(rawRange: string): {
  low: number | null;
  high: number | null;
} {
  const cleaned = rawRange
    .replace(/^ref(?:erence)?(?:\s*range)?\s*:?\s*/i, "")
    .trim();

  const betweenMatch = cleaned.match(
    /^(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)$/i
  );
  if (betweenMatch) {
    const low = Number(betweenMatch[1]);
    const high = Number(betweenMatch[2]);
    if (Number.isFinite(low) && Number.isFinite(high) && low <= high) {
      return { low, high };
    }
  }

  const upperMatch = cleaned.match(/^<=?\s*(\d+(?:\.\d+)?)$/);
  if (upperMatch) {
    const high = Number(upperMatch[1]);
    if (Number.isFinite(high)) {
      return { low: null, high };
    }
  }

  const lowerMatch = cleaned.match(/^>=?\s*(\d+(?:\.\d+)?)$/);
  if (lowerMatch) {
    const low = Number(lowerMatch[1]);
    if (Number.isFinite(low)) {
      return { low, high: null };
    }
  }

  return { low: null, high: null };
}

/**
 * Rule-based parser for common laboratory result lines in extracted text.
 */
export function extractObservationsFromText(
  text: string
): ExtractedObservationInput[] {
  const pages = splitDocumentPages(text);
  const results: ExtractedObservationInput[] = [];

  for (const { page, lines } of pages) {
    for (const snippet of lines) {
      if (!snippet || snippet.length < 4 || snippet.length > 220) {
        continue;
      }

      if (/\b\d{4}-\d{2}-\d{2}\b/.test(snippet) && !/[()]/.test(snippet)) {
        continue;
      }

      const linePattern =
        /^([A-Za-z][A-Za-z0-9\s\-/().]{0,44}?)(?:\s*[:=-]\s*|\s+)(\d+(?:\.\d+)?)(?!\s*\/\s*\d)(?:\s*(?:\(?[HL]\)?|High|Low)\b)?\s*([A-Za-z%µμ][A-Za-z0-9/^.%µμ-]*)?(?:\s*(?:\(?[HL]\)?|High|Low)\b)?(?:\s*(?:\(([^)]+)\)|\[([^\]]+)\]|(?:Ref(?:erence)?(?:\s*Range)?\s*[:=]?\s*([<>]=?\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?))))?(?:\s*(?:\(?[HL]\)?|High|Low)\b)?\s*$/i;

      const match = snippet.match(linePattern);
      if (!match) {
        continue;
      }

      const rawName = match[1].trim();
      const rawValue = match[2];
      let rawUnit = match[3] ? match[3].trim() : null;
      const rawRange = (match[4] ?? match[5] ?? match[6] ?? "").trim();

      if (rawUnit && /^(?:H|L|High|Low)$/i.test(rawUnit)) {
        rawUnit = null;
      }

      const loweredRawName = rawName.toLowerCase().replace(/\s+/g, " ");
      if (NON_OBSERVATION_PREFIXES.has(loweredRawName)) {
        continue;
      }

      const normalizedName = normalizeObservationName(rawName);
      const isKnownLab = Object.values(LAB_NAME_ALIASES).includes(normalizedName);
      const unitLower = rawUnit ? rawUnit.toLowerCase() : null;
      const isKnownUnit = unitLower !== null && KNOWN_MEDICAL_UNITS.has(unitLower);

      if (!isKnownLab && !(isKnownUnit && rawRange)) {
        continue;
      }

      if (rawUnit && !isKnownUnit) {
        continue;
      }

      const numericValue = Number(rawValue);
      if (!Number.isFinite(numericValue)) {
        continue;
      }

      const { low, high } = rawRange
        ? parseReferenceRange(rawRange)
        : { low: null, high: null };

      results.push({
        name: normalizedName,
        value: numericValue,
        unit: rawUnit,
        reference_low: low,
        reference_high: high,
        source_page: page,
        source_snippet: snippet,
      });
    }
  }

  return results;
}

function normalizeFrequency(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(?:four\s+times\s+daily|qid|q\.i\.d\.|4x\s*daily)\b/.test(lower)) {
    return "four times daily";
  }
  if (/\b(?:three\s+times\s+daily|tid|t\.i\.d\.|3x\s*daily)\b/.test(lower)) {
    return "three times daily";
  }
  if (/\b(?:twice\s+daily|bid|b\.i\.d\.|2x\s*daily|two\s+times\s+daily)\b/.test(lower)) {
    return "twice daily";
  }
  if (/\b(?:once\s+daily|daily|od|qd|every\s+day|1x\s*daily)\b/.test(lower)) {
    return "once daily";
  }
  if (/\b(?:at\s+bedtime|nightly|qhs)\b/.test(lower)) {
    return "nightly";
  }
  if (/\b(?:weekly|once\s+weekly)\b/.test(lower)) {
    return "weekly";
  }
  if (/\b(?:as\s+needed|prn)\b/.test(lower)) {
    return "as needed";
  }
  return null;
}

function detectMedicationStatus(
  line: string,
  inActiveMedSection: boolean
): MedicationStatus {
  const lower = line.toLowerCase();
  if (
    /\b(?:discontinued|stopped|stop\b|ceased|held|hold\b|withheld|off\s+|completed)\b/.test(
      lower
    )
  ) {
    return "stopped";
  }
  if (
    /\b(?:active|started|start\b|continue|continued|continuing|prescribed|initiated|taking|current|resumed)\b/.test(
      lower
    )
  ) {
    return "active";
  }
  return inActiveMedSection ? "active" : "unknown";
}

/**
 * Rule-based parser for medication statements.
 * Matches drugs from the starter DRUG_NAME_ALIASES vocabulary on medication lines
 * or inside a Medications section, extracting dose, unit, frequency, and status.
 * Skips allergy statements so allergies are never misclassified as medications.
 */
export function extractMedicationsFromText(
  text: string
): ExtractedMedicationInput[] {
  const pages = splitDocumentPages(text);
  const results: ExtractedMedicationInput[] = [];
  const sortedAliases = Object.keys(DRUG_NAME_ALIASES).sort(
    (a, b) => b.length - a.length
  );

  for (const { page, lines } of pages) {
    let inMedSection = false;
    let inAllergySection = false;

    for (const snippet of lines) {
      if (!snippet) {
        inMedSection = false;
        inAllergySection = false;
        continue;
      }

      if (/^(?:current\s+)?medications?\s*:?\s*$/i.test(snippet)) {
        inMedSection = true;
        inAllergySection = false;
        continue;
      }
      if (/^allerg(?:y|ies)\s*:?\s*$/i.test(snippet)) {
        inAllergySection = true;
        inMedSection = false;
        continue;
      }
      if (/^(?:notes|assessment|plan|diagnos(?:is|es)|labs?|demographics?)\s*:?\s*$/i.test(snippet)) {
        inMedSection = false;
        inAllergySection = false;
        continue;
      }

      // Never extract allergy lines as medications.
      if (
        inAllergySection ||
        /^(?:allerg(?:y|ies)|allergic\s+to|nkda|no\s+known\s+drug\s+allerg)/i.test(
          snippet
        ) ||
        /\ballerg(?:y|ic)\b/i.test(snippet)
      ) {
        continue;
      }

      const explicitMedLine =
        /^(?:medication|med|rx|prescribed|current\s+medication)\s*:/i.test(
          snippet
        ) ||
        /^[-*•]\s*/.test(snippet) && inMedSection ||
        /\b(?:started|prescribed|discontinued|stopped|continue|continued|dose\s+(?:changed|increased|reduced))\b/i.test(
          snippet
        );

      if (!inMedSection && !explicitMedLine) {
        continue;
      }

      // Allow semicolon-separated medications on a single "Medications: ..." line
      const body = snippet
        .replace(/^(?:current\s+)?(?:medications?|med|rx|prescribed)\s*:\s*/i, "")
        .replace(/^[-*•]\s*/, "");
      const segments = body.split(/\s*;\s*/).filter(Boolean);

      for (const segment of segments) {
        const lowerSeg = segment.toLowerCase();
        let matchedDrug: string | null = null;
        for (const alias of sortedAliases) {
          const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const re = new RegExp(`\\b${escaped}\\b`, "i");
          if (re.test(lowerSeg)) {
            matchedDrug = DRUG_NAME_ALIASES[alias];
            break;
          }
        }
        if (!matchedDrug) {
          continue;
        }

        const doseMatch = segment.match(
          /\b(\d+(?:\.\d+)?)\s*(mg|mcg|ug|µg|g|ml|units?|iu)\b/i
        );
        const doseValue = doseMatch ? Number(doseMatch[1]) : null;
        const doseUnit = doseMatch ? doseMatch[2].toLowerCase() : null;
        const frequency = normalizeFrequency(segment);
        const status = detectMedicationStatus(segment, inMedSection);

        results.push({
          drug_name: matchedDrug,
          dose_value: Number.isFinite(doseValue) ? doseValue : null,
          dose_unit: doseUnit,
          frequency,
          status,
          source_page: page,
          source_snippet: snippet,
        });
      }
    }
  }

  return results;
}

/**
 * Rule-based parser for allergy statements and explicit NKDA ("no known drug allergies").
 */
export function extractAllergiesFromText(text: string): ExtractedAllergyInput[] {
  const pages = splitDocumentPages(text);
  const results: ExtractedAllergyInput[] = [];

  for (const { page, lines } of pages) {
    let inAllergySection = false;

    for (const snippet of lines) {
      if (!snippet) {
        inAllergySection = false;
        continue;
      }

      if (/^allerg(?:y|ies)\s*:?\s*$/i.test(snippet)) {
        inAllergySection = true;
        continue;
      }
      if (/^(?:medications?|notes|assessment|plan|diagnos(?:is|es)|labs?)\s*:?\s*$/i.test(snippet)) {
        inAllergySection = false;
        continue;
      }

      // Explicit NKDA capture
      if (
        /\b(?:no\s+known\s+(?:drug\s+)?allergies|nkda|nka)\b/i.test(snippet) ||
        /^allerg(?:y|ies)\s*:\s*(?:none|nil|no\s+allergies)\b/i.test(snippet)
      ) {
        results.push({
          substance: "no_known_drug_allergies",
          is_nkda: true,
          reaction: null,
          source_page: page,
          source_snippet: snippet,
        });
        continue;
      }

      const prefixMatch = snippet.match(
        /^(?:allerg(?:y|ies)\s*:\s*|allergic\s+to\s+)(.+)$/i
      );
      const sectionItem = inAllergySection && /^[-*•]?\s*[A-Za-z]/.test(snippet);

      if (!prefixMatch && !sectionItem) {
        continue;
      }

      const rawBody = (prefixMatch ? prefixMatch[1] : snippet)
        .replace(/^[-*•]\s*/, "")
        .trim();
      const entries = rawBody.split(/\s*[;,]\s*/).filter(Boolean);

      for (const entry of entries) {
        if (/^(?:none|nil|unknown|not\s+documented)$/i.test(entry.trim())) {
          continue;
        }

        let rawSubstance = entry.trim();
        let reaction: string | null = null;

        const parenMatch = rawSubstance.match(/^([^(]+?)\s*\(([^)]+)\)\s*$/);
        if (parenMatch) {
          rawSubstance = parenMatch[1].trim();
          reaction = parenMatch[2].trim();
        } else {
          const dashMatch = rawSubstance.match(
            /^([^-–—]+?)\s*(?:-|–|—)\s*(?:reaction\s*:\s*)?(.+)$/i
          );
          if (dashMatch) {
            rawSubstance = dashMatch[1].trim();
            reaction = dashMatch[2].trim();
          }
        }

        const normalized = normalizeAllergySubstance(rawSubstance);
        if (!normalized || normalized.length < 2 || normalized.length > 60) {
          continue;
        }

        results.push({
          substance: normalized,
          is_nkda: false,
          reaction: reaction || null,
          source_page: page,
          source_snippet: snippet,
        });
      }
    }
  }

  return results;
}

function normalizeDateString(raw: string): string | null {
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    return `${iso[1]}-${iso[2]}-${iso[3]}`;
  }
  const dmy = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  }
  return null;
}

function normalizeSexValue(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "m" || lower === "male") return "male";
  if (lower === "f" || lower === "female") return "female";
  if (lower === "other" || lower === "non-binary") return "other";
  return null;
}

function normalizeBloodGroup(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/\s+POSITIVE\b/, "+")
    .replace(/\s+POS\b/, "+")
    .replace(/\s+NEGATIVE\b/, "-")
    .replace(/\s+NEG\b/, "-")
    .replace(/\s+/g, "");
  if (/^(?:A|B|AB|O)[+-]$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

/**
 * Rule-based parser for demographics (dob, sex, blood_group).
 */
export function extractDemographicsFromText(
  text: string
): ExtractedDemographicInput[] {
  const pages = splitDocumentPages(text);
  const results: ExtractedDemographicInput[] = [];

  for (const { page, lines } of pages) {
    for (const snippet of lines) {
      if (!snippet || snippet.length > 180) {
        continue;
      }

      const dobMatch = snippet.match(
        /^(?:dob|date\s+of\s+birth)\s*[:=-]\s*(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})\b/i
      );
      if (dobMatch) {
        const normalized = normalizeDateString(dobMatch[1]);
        if (normalized) {
          results.push({
            field: "dob",
            value: normalized,
            source_page: page,
            source_snippet: snippet,
          });
        }
        continue;
      }

      const sexMatch = snippet.match(
        /^(?:sex|gender)\s*[:=-]\s*([A-Za-z-]+)\b/i
      );
      if (sexMatch) {
        const normalized = normalizeSexValue(sexMatch[1]);
        if (normalized) {
          results.push({
            field: "sex",
            value: normalized,
            source_page: page,
            source_snippet: snippet,
          });
        }
        continue;
      }

      const bloodMatch = snippet.match(
        /^(?:blood\s+(?:group|type))\s*[:=-]\s*((?:AB|A|B|O)\s*(?:[+-]|positive|negative|pos|neg))(?=\s|$|[.,;)])/i
      );
      if (bloodMatch) {
        const normalized = normalizeBloodGroup(bloodMatch[1]);
        if (normalized) {
          results.push({
            field: "blood_group",
            value: normalized,
            source_page: page,
            source_snippet: snippet,
          });
        }
      }
    }
  }

  return results;
}

/**
 * Rule-based parser for condition polarity statements using the starter
 * CONDITION_VOCABULARY. Requires explicit present/absent phrases to avoid
 * guessing polarity from ambiguous prose.
 */
export function extractDiagnosesFromText(
  text: string
): ExtractedDiagnosisInput[] {
  const pages = splitDocumentPages(text);
  const results: ExtractedDiagnosisInput[] = [];
  const sortedConditions = Object.keys(CONDITION_VOCABULARY).sort(
    (a, b) => b.length - a.length
  );

  for (const { page, lines } of pages) {
    for (const snippet of lines) {
      if (!snippet || snippet.length < 6 || snippet.length > 260) {
        continue;
      }
      // Split a line into clauses on periods or semicolons so "History of anaemia. No history of diabetes." parses each clause cleanly.
      const clauses = snippet
        .split(/(?:\.\s+|\s*;\s*)/)
        .map((c) => c.trim())
        .filter(Boolean);

      for (const clause of clauses) {
        const seenInClause = new Set<string>();
        for (const phrase of sortedConditions) {
          const canonical = CONDITION_VOCABULARY[phrase];
          if (seenInClause.has(canonical)) {
            continue;
          }
          const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

          const absentRe = new RegExp(
            `\\b(?:no\\s+history\\s+of|denies|denied|negative\\s+for|ruled\\s+out|no\\s+evidence\\s+of|without|does\\s+not\\s+have|not\\s+known\\s+to\\s+have|absent)\\b[^.;]{0,30}\\b${escaped}\\b`,
            "i"
          );
          if (absentRe.test(clause)) {
            seenInClause.add(canonical);
            results.push({
              condition: canonical,
              polarity: "absent",
              source_page: page,
              source_snippet: snippet,
            });
            continue;
          }

          const presentRe = new RegExp(
            `(?:\\b(?:known\\s+case\\s+of|history\\s+of|diagnosed\\s+with|confirmed|presents\\s+with|active|chronic|pmh|past\\s+medical\\s+history|diagnosis|diagnoses)\\b\\s*:?[^.;]{0,30}\\b${escaped}\\b|\\b${escaped}\\b\\s*(?::|-)?\\s*(?:present|confirmed|diagnosed)\\b)`,
            "i"
          );
          if (presentRe.test(clause)) {
            seenInClause.add(canonical);
            results.push({
              condition: canonical,
              polarity: "present",
              source_page: page,
              source_snippet: snippet,
            });
          }
        }
      }
    }
  }

  return results;
}

/**
 * Idempotently extract and store ALL structured facts (observations, medications,
 * allergies, demographics, diagnoses) for a single medical record.
 * Re-processing replaces that record's rows and never duplicates them.
 */
export function extractAndStoreRecordFacts(
  recordId: number,
  forceReextract = false
): {
  observations: Observation[];
  medications: Medication[];
  allergies: Allergy[];
  demographics: DemographicFact[];
  diagnoses: DiagnosisFact[];
} {
  const record = store.medicalRecords.find((r) => r.record_id === recordId);
  if (!record) {
    return {
      observations: [],
      medications: [],
      allergies: [],
      demographics: [],
      diagnoses: [],
    };
  }

  // If staff already reviewed, edited, and confirmed the structured rows during intake,
  // preserve those exact confirmed rows unless forceReextract is explicitly requested.
  if (record.staff_confirmed && !forceReextract) {
    return {
      observations: store.observations.filter((o) => o.record_id === recordId),
      medications: store.medications.filter((m) => m.record_id === recordId),
      allergies: store.allergies.filter((a) => a.record_id === recordId),
      demographics: store.demographics.filter((d) => d.record_id === recordId),
      diagnoses: store.diagnoses.filter((d) => d.record_id === recordId),
    };
  }

  // Replace existing rows for this record_id (idempotent).
  store.observations = store.observations.filter((o) => o.record_id !== recordId);
  store.medications = store.medications.filter((m) => m.record_id !== recordId);
  store.allergies = store.allergies.filter((a) => a.record_id !== recordId);
  store.demographics = store.demographics.filter((d) => d.record_id !== recordId);
  store.diagnoses = store.diagnoses.filter((d) => d.record_id !== recordId);

  const now = utcNowIso();

  const observations: Observation[] = [];
  for (const item of extractObservationsFromText(record.extracted_text)) {
    const row: Observation = {
      observation_id: store.nextIds.observation++,
      record_id: record.record_id,
      patient_id: record.patient_id,
      name: item.name,
      value: item.value,
      unit: item.unit,
      reference_low: item.reference_low,
      reference_high: item.reference_high,
      observed_date: record.record_date,
      source_page: item.source_page,
      source_snippet: item.source_snippet,
      extracted_at: now,
    };
    store.observations.push(row);
    observations.push(row);
  }

  const medications: Medication[] = [];
  for (const item of extractMedicationsFromText(record.extracted_text)) {
    const row: Medication = {
      medication_id: store.nextIds.medication++,
      record_id: record.record_id,
      patient_id: record.patient_id,
      drug_name: item.drug_name,
      dose_value: item.dose_value,
      dose_unit: item.dose_unit,
      frequency: item.frequency,
      status: item.status,
      document_date: record.record_date,
      source_page: item.source_page,
      source_snippet: item.source_snippet,
      extracted_at: now,
    };
    store.medications.push(row);
    medications.push(row);
  }

  const allergies: Allergy[] = [];
  for (const item of extractAllergiesFromText(record.extracted_text)) {
    const row: Allergy = {
      allergy_id: store.nextIds.allergy++,
      record_id: record.record_id,
      patient_id: record.patient_id,
      substance: item.substance,
      is_nkda: item.is_nkda,
      reaction: item.reaction,
      document_date: record.record_date,
      source_page: item.source_page,
      source_snippet: item.source_snippet,
      extracted_at: now,
    };
    store.allergies.push(row);
    allergies.push(row);
  }

  const demographics: DemographicFact[] = [];
  for (const item of extractDemographicsFromText(record.extracted_text)) {
    const row: DemographicFact = {
      demographic_id: store.nextIds.demographic++,
      record_id: record.record_id,
      patient_id: record.patient_id,
      field: item.field,
      value: item.value,
      document_date: record.record_date,
      source_page: item.source_page,
      source_snippet: item.source_snippet,
      extracted_at: now,
    };
    store.demographics.push(row);
    demographics.push(row);
  }

  const diagnoses: DiagnosisFact[] = [];
  for (const item of extractDiagnosesFromText(record.extracted_text)) {
    const row: DiagnosisFact = {
      diagnosis_id: store.nextIds.diagnosis++,
      record_id: record.record_id,
      patient_id: record.patient_id,
      condition: item.condition,
      polarity: item.polarity,
      document_date: record.record_date,
      source_page: item.source_page,
      source_snippet: item.source_snippet,
      extracted_at: now,
    };
    store.diagnoses.push(row);
    diagnoses.push(row);
  }

  return { observations, medications, allergies, demographics, diagnoses };
}

/**
 * Backwards-compatible wrapper that idempotently extracts all structured facts
 * (observations, medications, allergies, demographics, diagnoses) for a record.
 */
export function extractAndStoreRecordObservations(recordId: number): Observation[] {
  return extractAndStoreRecordFacts(recordId).observations;
}

/**
 * Idempotently extract all structured facts for every medical record currently in the store.
 */
export function processAllMedicalRecords(): {
  recordsProcessed: number;
  observationsStored: number;
  medicationsStored: number;
  allergiesStored: number;
  demographicsStored: number;
  diagnosesStored: number;
} {
  let observationsStored = 0;
  let medicationsStored = 0;
  let allergiesStored = 0;
  let demographicsStored = 0;
  let diagnosesStored = 0;

  for (const record of store.medicalRecords) {
    const extracted = extractAndStoreRecordFacts(record.record_id);
    observationsStored += extracted.observations.length;
    medicationsStored += extracted.medications.length;
    allergiesStored += extracted.allergies.length;
    demographicsStored += extracted.demographics.length;
    diagnosesStored += extracted.diagnoses.length;
  }

  return {
    recordsProcessed: store.medicalRecords.length,
    observationsStored,
    medicationsStored,
    allergiesStored,
    demographicsStored,
    diagnosesStored,
  };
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

export function chunkAuthorizedRecordView(
  record: AuthorizedRecordView,
  chunkSize = 180,
  overlap = 30
): ProcessedChunk[] {
  const cleanedText = cleanExtractedText(record.extracted_text);
  if (!cleanedText) {
    return [];
  }

  const rawChunks = splitIntoChunks(cleanedText, chunkSize, overlap);
  return rawChunks.map((chunk) => ({
    chunk_id: `record_${record.record_id}_chunk_${chunk.chunk_index}`,
    text: chunk.text,
    metadata: {
      record_id: record.record_id,
      patient_id: record.patient_id,
      hospital_id: record.hospital_id,
      hospital_name: record.hospital_name,
      record_title: record.record_title,
      record_type: record.record_type,
      record_date: record.record_date,
      chunk_index: chunk.chunk_index,
    },
    word_count: chunk.word_count,
  }));
}

export function processAuthorizedRecord(
  doctorUserId: number,
  recordId: number,
  chunkSize = 180,
  overlap = 30,
  requiredPermission: ConsentPermission = "view_and_analyze"
): {
  success: boolean;
  allowed: boolean;
  message: string;
  reason?: string;
  record_id?: number;
  total_chunks?: number;
  chunks: ProcessedChunk[];
} {
  const result = getAuthorizedRecord(
    doctorUserId,
    recordId,
    requiredPermission,
    "document_processing"
  );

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
  extractAndStoreRecordFacts(record.record_id);
  const processedChunks = chunkAuthorizedRecordView(record, chunkSize, overlap);

  if (processedChunks.length === 0) {
    return {
      success: false,
      allowed: true,
      message: "The record contains no readable text.",
      chunks: [],
    };
  }

  return {
    success: true,
    allowed: true,
    message: "Authorized medical record processed successfully.",
    record_id: record.record_id,
    total_chunks: processedChunks.length,
    chunks: processedChunks,
  };
}

/**
 * Retrieve and chunk ONLY authorized records for a patient via the single
 * consent-gated entry point getAuthorizedRecords().
 */
export function processAuthorizedPatientRecords(
  doctorUserId: number,
  patientId: number,
  requiredPermission: ConsentPermission = "view",
  chunkSize = 180,
  overlap = 30
): {
  authorizedRecords: AuthorizedRecordView[];
  chunks: ProcessedChunk[];
} {
  const authorizedRecords = getAuthorizedRecords(
    doctorUserId,
    patientId,
    requiredPermission,
    "document_processing"
  );

  const chunks: ProcessedChunk[] = [];
  for (const record of authorizedRecords) {
    chunks.push(...chunkAuthorizedRecordView(record, chunkSize, overlap));
  }

  return { authorizedRecords, chunks };
}
