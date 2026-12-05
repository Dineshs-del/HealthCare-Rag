import crypto from "node:crypto";
import {
  Allergy,
  DemographicFact,
  DiagnosisFact,
  FlagReviewDecision,
  FlagReviewStatus,
  Medication,
  Observation,
  store,
  utcNowIso,
} from "../store.js";
import {
  ALLERGY_TO_DRUG_CLASS_MAP,
  DOSE_CHANGE_PHRASES,
  R1_MIN_ABS_TOLERANCE,
  R1_SAME_DATE_TOLERANCE_PERCENT,
  R2_IMPLAUSIBLE_CHANGE_LIMITS,
  R3_EXACT_UNIT_CONVERSIONS,
  R7_DOSE_CONFLICT_WINDOW_DAYS,
  R10_OUTDATED_THRESHOLD_DAYS,
  VOCABULARY_DISCLAIMER,
} from "../data/clinicalVocabularies.js";
import { writeAuditLog } from "./consentService.js";
import {
  AuthorizedRecordView,
  getAuthorizedRecords,
} from "./recordService.js";

export type FlagRuleId =
  | "R1"
  | "R2"
  | "R3"
  | "R4"
  | "R5"
  | "R6"
  | "R7"
  | "R8"
  | "R9"
  | "R10";

export type FlagSeverity = "high" | "review";
export type FlagFilter = "open" | "reviewed" | "all";

export const VALID_REVIEW_STATUSES: readonly FlagReviewStatus[] = [
  "acknowledged",
  "verified_ok",
  "dismissed",
];

export interface FlagEvidenceItem {
  record_id: number;
  record_title: string;
  record_date: string | null;
  hospital_name: string;
  source_page: number | null;
  source_snippet: string;
  link: string;
  item_kind:
    | "observation"
    | "medication"
    | "allergy"
    | "demographic"
    | "diagnosis"
    | "record";
  item_id: number;
  observation_id?: number;
  item_signature: string;
}

export interface ContradictionFlag {
  rule_id: FlagRuleId;
  severity: FlagSeverity;
  title: string;
  why_flagged: string;
  neutral_description: string;
  evidence: FlagEvidenceItem[];
  fingerprint: string;
  limitations: string[];
  review: {
    review_id: number;
    status: FlagReviewStatus;
    reason: string | null;
    decided_at: string;
  } | null;
}

export interface AuthorizedContradictionBundle {
  records: AuthorizedRecordView[];
  recordById: Map<number, AuthorizedRecordView>;
  observations: Observation[];
  medications: Medication[];
  allergies: Allergy[];
  demographics: DemographicFact[];
  diagnoses: DiagnosisFact[];
}

export interface PatientFlagsResult {
  patient_id: number;
  patient_name: string | null;
  authorized_records_count: number;
  filter: FlagFilter;
  open_count: number;
  reviewed_count: number;
  total_count: number;
  high_flags: ContradictionFlag[];
  review_flags: ContradictionFlag[];
  all_flags: ContradictionFlag[];
  open_flags_by_observation_id: Record<
    number,
    { fingerprint: string; rule_id: FlagRuleId; severity: FlagSeverity; title: string }[]
  >;
  vocabulary_disclaimer: string;
}

function normalizeUnit(unit: string | null | undefined): string {
  return (unit ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

function parseIsoDayMs(dateStr: string | null | undefined): number | null {
  if (!dateStr) return null;
  const parsed = Date.parse(`${dateStr.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(parsed) ? null : parsed;
}

function daysBetween(
  d1: string | null | undefined,
  d2: string | null | undefined
): number | null {
  const m1 = parseIsoDayMs(d1);
  const m2 = parseIsoDayMs(d2);
  if (m1 === null || m2 === null) return null;
  return Math.round((m2 - m1) / (24 * 60 * 60 * 1000));
}

function formatName(name: string): string {
  const special: Record<string, string> = {
    hba1c: "HbA1c",
    tsh: "TSH",
    egfr: "eGFR",
    dob: "Date of Birth",
    sex: "Sex",
    blood_group: "Blood Group",
    copd: "COPD",
  };
  if (special[name]) return special[name];
  return name
    .split(" ")
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ""))
    .join(" ");
}

function formatDose(med: Medication): string {
  const parts: string[] = [];
  if (med.dose_value !== null) {
    parts.push(`${med.dose_value}${med.dose_unit ? " " + med.dose_unit : ""}`);
  }
  if (med.frequency) {
    parts.push(med.frequency);
  }
  return parts.length > 0 ? parts.join(", ") : "unspecified dose";
}

function recordDateLabel(
  rec: AuthorizedRecordView,
  fallbackDate?: string | null
): string {
  return fallbackDate || rec.record_date || "undated";
}

function makeEvidence(
  rec: AuthorizedRecordView,
  params: {
    item_kind: FlagEvidenceItem["item_kind"];
    item_id: number;
    source_page: number | null;
    source_snippet: string;
    item_signature: string;
    observation_id?: number;
  }
): FlagEvidenceItem {
  return {
    record_id: rec.record_id,
    record_title: rec.record_title,
    record_date: rec.record_date,
    hospital_name: rec.hospital_name,
    source_page: params.source_page,
    source_snippet: params.source_snippet,
    link: `/doctor/records/${rec.record_id}`,
    item_kind: params.item_kind,
    item_id: params.item_id,
    observation_id: params.observation_id,
    item_signature: params.item_signature,
  };
}

/**
 * Deterministic fingerprint built from rule_id + sorted source evidence descriptors.
 * Includes the underlying item signature (normalized value/snippet/date) so that
 * if source records are edited or re-processed with changed data, the fingerprint
 * changes and the flag automatically reappears as open/new.
 */
export function buildFlagFingerprint(
  ruleId: FlagRuleId,
  evidence: FlagEvidenceItem[]
): string {
  const sortedKeys = evidence
    .map(
      (e) =>
        `${e.record_id}|${e.item_kind}|${e.item_id}|${e.record_date ?? ""}|${e.item_signature}`
    )
    .sort();
  const payload = `${ruleId}::${sortedKeys.join("||")}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

/**
 * R1 — Same-test same-date conflict (severity: review).
 * Flags when two distinct authorised records report the same laboratory test
 * in compatible units on the same document date with a difference exceeding
 * both 5% relative tolerance and the per-test minimum absolute tolerance.
 */
export function detectR1SameDateObservationConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const grouped = new Map<string, Observation[]>();

  for (const obs of bundle.observations) {
    if (!obs.observed_date) continue;
    const key = `${obs.name}::${obs.observed_date}::${normalizeUnit(obs.unit)}`;
    const list = grouped.get(key) ?? [];
    list.push(obs);
    grouped.set(key, list);
  }

  for (const items of grouped.values()) {
    if (items.length < 2) continue;
    const sorted = [...items].sort(
      (a, b) => a.record_id - b.record_id || a.observation_id - b.observation_id
    );

    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i];
        const b = sorted[j];
        if (a.record_id === b.record_id) continue;

        const absDiff = Math.abs(a.value - b.value);
        const denom = Math.max(Math.abs(a.value), Math.abs(b.value), 1e-9);
        const relPct = (absDiff / denom) * 100;
        const minAbs = R1_MIN_ABS_TOLERANCE[a.name] ?? 0.01;

        if (relPct > R1_SAME_DATE_TOLERANCE_PERCENT && absDiff > minAbs) {
          const recA = bundle.recordById.get(a.record_id)!;
          const recB = bundle.recordById.get(b.record_id)!;
          const unitStr = a.unit ? ` ${a.unit}` : "";
          const evidence = [
            makeEvidence(recA, {
              item_kind: "observation",
              item_id: a.observation_id,
              observation_id: a.observation_id,
              source_page: a.source_page,
              source_snippet: a.source_snippet,
              item_signature: `${a.name}=${a.value}:${normalizeUnit(a.unit)}`,
            }),
            makeEvidence(recB, {
              item_kind: "observation",
              item_id: b.observation_id,
              observation_id: b.observation_id,
              source_page: b.source_page,
              source_snippet: b.source_snippet,
              item_signature: `${b.name}=${b.value}:${normalizeUnit(b.unit)}`,
            }),
          ];

          flags.push({
            rule_id: "R1",
            severity: "review",
            title: `Same-date ${formatName(a.name)} values differ`,
            why_flagged: `Two authorised records dated ${a.observed_date} differ by ${Math.round(relPct * 10) / 10}% (above the ${R1_SAME_DATE_TOLERANCE_PERCENT}% tolerance).`,
            neutral_description: `${recA.record_title} (${a.observed_date}) records ${formatName(a.name)} as ${a.value}${unitStr}; ${recB.record_title} (${b.observed_date}) records ${b.value}${unitStr}.`,
            evidence,
            fingerprint: buildFlagFingerprint("R1", evidence),
            limitations: [
              "False positive: legitimate repeat same-day draws (e.g., pre- and post-treatment or fasting vs. non-fasting) share the same date when timestamps are absent.",
              "False negative: values reported with different units or missing document dates are not compared by R1 (handled by R3 when units differ).",
            ],
            review: null,
          });
        }
      }
    }
  }

  return flags;
}

/**
 * R2 — Implausible rapid change (severity: review).
 * Flags when consecutive authorised readings of the same test (compatible units)
 * change by at least the documented per-test delta within the short time window.
 * Normal gradual trends spanning months are intentionally NOT flagged.
 */
export function detectR2ImplausibleChange(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const grouped = new Map<string, Observation[]>();

  for (const obs of bundle.observations) {
    const limit = R2_IMPLAUSIBLE_CHANGE_LIMITS[obs.name];
    if (!limit || !obs.observed_date) continue;
    if (normalizeUnit(obs.unit) !== limit.unit) continue;
    const list = grouped.get(obs.name) ?? [];
    list.push(obs);
    grouped.set(obs.name, list);
  }

  for (const [name, items] of grouped.entries()) {
    const limit = R2_IMPLAUSIBLE_CHANGE_LIMITS[name];
    const sorted = [...items].sort(
      (a, b) =>
        (a.observed_date ?? "").localeCompare(b.observed_date ?? "") ||
        a.record_id - b.record_id
    );

    for (let i = 0; i < sorted.length - 1; i += 1) {
      const prev = sorted[i];
      const next = sorted[i + 1];
      if (prev.record_id === next.record_id) continue;

      const gap = daysBetween(prev.observed_date, next.observed_date);
      if (gap === null || gap <= 0 || gap > limit.windowDays) continue;

      const delta = Math.abs(next.value - prev.value);
      if (delta >= limit.maxDelta) {
        const recA = bundle.recordById.get(prev.record_id)!;
        const recB = bundle.recordById.get(next.record_id)!;
        const unitStr = prev.unit ? ` ${prev.unit}` : "";
        const evidence = [
          makeEvidence(recA, {
            item_kind: "observation",
            item_id: prev.observation_id,
            observation_id: prev.observation_id,
            source_page: prev.source_page,
            source_snippet: prev.source_snippet,
            item_signature: `${prev.name}=${prev.value}:${normalizeUnit(prev.unit)}`,
          }),
          makeEvidence(recB, {
            item_kind: "observation",
            item_id: next.observation_id,
            observation_id: next.observation_id,
            source_page: next.source_page,
            source_snippet: next.source_snippet,
            item_signature: `${next.name}=${next.value}:${normalizeUnit(next.unit)}`,
          }),
        ];

        flags.push({
          rule_id: "R2",
          severity: "review",
          title: `Rapid ${formatName(name)} shift across ${gap} day${gap === 1 ? "" : "s"}`,
          why_flagged: `Change of ${Math.round(delta * 100) / 100}${unitStr} within ${gap} day${gap === 1 ? "" : "s"} meets or exceeds the configured rapid-change threshold (${limit.maxDelta}${unitStr} within ${limit.windowDays} days).`,
          neutral_description: `${recA.record_title} (${prev.observed_date}) records ${formatName(name)} as ${prev.value}${unitStr}; ${recB.record_title} (${next.observed_date}) records ${next.value}${unitStr}.`,
          evidence,
          fingerprint: buildFlagFingerprint("R2", evidence),
          limitations: [
            "False positive: acute clinical events (e.g., transfusion, acute bleeding, dialysis, or acute kidney injury) can legitimately produce rapid shifts.",
            "False negative: only covers tests configured in the starter rapid-change table and does not catch transcription errors smaller than the threshold.",
          ],
          review: null,
        });
      }
    }
  }

  return flags;
}

/**
 * R3 — Unit mismatch (severity: review).
 * Flags when the same laboratory test is reported in different units across
 * authorised records. Never auto-converts unless an exact documented conversion
 * exists in R3_EXACT_UNIT_CONVERSIONS, and explicitly discloses when converted.
 */
export function detectR3UnitMismatch(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const grouped = new Map<string, Observation[]>();

  for (const obs of bundle.observations) {
    if (!obs.unit || !obs.unit.trim()) continue;
    const list = grouped.get(obs.name) ?? [];
    list.push(obs);
    grouped.set(obs.name, list);
  }

  for (const [name, items] of grouped.entries()) {
    const byUnit = new Map<string, Observation>();
    for (const obs of items) {
      const norm = normalizeUnit(obs.unit);
      if (!byUnit.has(norm)) {
        byUnit.set(norm, obs);
      }
    }
    if (byUnit.size < 2) continue;

    const reps = Array.from(byUnit.values()).sort(
      (a, b) => a.record_id - b.record_id || a.observation_id - b.observation_id
    );
    const a = reps[0];
    const b = reps[1];
    const recA = bundle.recordById.get(a.record_id)!;
    const recB = bundle.recordById.get(b.record_id)!;

    const unitA = normalizeUnit(a.unit);
    const unitB = normalizeUnit(b.unit);

    const exactConv = R3_EXACT_UNIT_CONVERSIONS.find(
      (c) =>
        c.testName === name &&
        ((c.fromUnit === unitA && c.toUnit === unitB) ||
          (c.fromUnit === unitB && c.toUnit === unitA))
    );

    let conversionNote = "No automatic unit conversion was applied.";
    if (exactConv) {
      if (exactConv.fromUnit === unitA) {
        const converted = Math.round(a.value * exactConv.factor * 1000) / 1000;
        conversionNote = `Converted using documented ${exactConv.note}: ${a.value} ${a.unit} equals ${converted} ${b.unit}.`;
      } else {
        const converted = Math.round(b.value * exactConv.factor * 1000) / 1000;
        conversionNote = `Converted using documented ${exactConv.note}: ${b.value} ${b.unit} equals ${converted} ${a.unit}.`;
      }
    }

    const evidence = reps.map((obs) => {
      const rec = bundle.recordById.get(obs.record_id)!;
      return makeEvidence(rec, {
        item_kind: "observation",
        item_id: obs.observation_id,
        observation_id: obs.observation_id,
        source_page: obs.source_page,
        source_snippet: obs.source_snippet,
        item_signature: `${obs.name}=${obs.value}:${normalizeUnit(obs.unit)}`,
      });
    });

    flags.push({
      rule_id: "R3",
      severity: "review",
      title: `Unit mismatch for ${formatName(name)} (${a.unit} vs ${b.unit})`,
      why_flagged: `Authorised records report ${formatName(name)} in different units (${reps.map((r) => r.unit).join(", ")}).`,
      neutral_description: `${recA.record_title} (${recordDateLabel(recA, a.observed_date)}) reports ${formatName(name)} as ${a.value} ${a.unit}; ${recB.record_title} (${recordDateLabel(recB, b.observed_date)}) reports ${b.value} ${b.unit}. ${conversionNote}`,
      evidence,
      fingerprint: buildFlagFingerprint("R3", evidence),
      limitations: [
        "False positive: equivalent unit conventions across laboratories (e.g., mEq/L vs mmol/L for monovalent electrolytes) are still surfaced for verification.",
        "False negative: records omitting units entirely are skipped rather than guessed.",
      ],
      review: null,
    });
  }

  return flags;
}

/**
 * R4 — Allergy versus active medication (severity: high).
 * Flags when an active/prescribed drug matches a documented allergy directly
 * or via the starter ALLERGY_TO_DRUG_CLASS_MAP in a record dated on or after
 * the allergy statement (or undated).
 */
export function detectR4AllergyVsMedication(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const specificAllergies = bundle.allergies.filter((a) => !a.is_nkda);
  const activeMeds = bundle.medications.filter((m) => m.status === "active");

  for (const allergy of specificAllergies) {
    const classDrugs = ALLERGY_TO_DRUG_CLASS_MAP[allergy.substance] ?? [
      allergy.substance,
    ];

    for (const med of activeMeds) {
      const isDirect = med.drug_name === allergy.substance;
      const isClassMatch = classDrugs.includes(med.drug_name);
      if (!isDirect && !isClassMatch) continue;

      // Only flag when medication record is dated on/after allergy statement (or either is undated)
      const gap = daysBetween(allergy.document_date, med.document_date);
      if (gap !== null && gap < 0) continue;

      const recAllergy = bundle.recordById.get(allergy.record_id)!;
      const recMed = bundle.recordById.get(med.record_id)!;
      const reactionPart = allergy.reaction ? ` (${allergy.reaction})` : "";
      const classNote = isDirect
        ? `direct match for ${med.drug_name}`
        : `${med.drug_name} is mapped to the ${allergy.substance} drug class`;

      const evidence = [
        makeEvidence(recAllergy, {
          item_kind: "allergy",
          item_id: allergy.allergy_id,
          source_page: allergy.source_page,
          source_snippet: allergy.source_snippet,
          item_signature: `allergy:${allergy.substance}:${allergy.reaction ?? ""}`,
        }),
        makeEvidence(recMed, {
          item_kind: "medication",
          item_id: med.medication_id,
          source_page: med.source_page,
          source_snippet: med.source_snippet,
          item_signature: `med:${med.drug_name}:${med.status}:${formatDose(med)}`,
        }),
      ];

      flags.push({
        rule_id: "R4",
        severity: "high",
        title: `Documented ${formatName(allergy.substance)} allergy with active ${formatName(med.drug_name)}`,
        why_flagged: `An allergy statement matches an active medication (${classNote}) in a concurrent or later record.`,
        neutral_description: `${recAllergy.record_title} (${recordDateLabel(recAllergy, allergy.document_date)}) documents an allergy to ${allergy.substance}${reactionPart}; ${recMed.record_title} (${recordDateLabel(recMed, med.document_date)}) lists ${med.drug_name} (${formatDose(med)}) as active.`,
        evidence,
        fingerprint: buildFlagFingerprint("R4", evidence),
        limitations: [
          "False positive: may flag deliberate clinical desensitisation, resolved/unconfirmed childhood allergy labels, or cross-reactivity judged acceptable by the clinician.",
          "False negative: relies on the small starter drug-class map and will miss drugs or allergy classes outside the starter list.",
        ],
        review: null,
      });
    }
  }

  return flags;
}

/**
 * R5 — Allergy statement conflict (severity: high).
 * Flags when one authorised record states "no known drug allergies" (NKDA)
 * while another authorised record documents a specific allergy.
 */
export function detectR5AllergyStatementConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const nkdaRows = bundle.allergies.filter((a) => a.is_nkda);
  const specificRows = bundle.allergies.filter((a) => !a.is_nkda);

  if (nkdaRows.length === 0 || specificRows.length === 0) {
    return flags;
  }

  // Compare the latest NKDA statement against the latest entry per specific substance.
  const latestNkda = [...nkdaRows].sort(
    (a, b) =>
      (b.document_date ?? "").localeCompare(a.document_date ?? "") ||
      b.allergy_id - a.allergy_id
  )[0];

  const latestBySubstance = new Map<string, Allergy>();
  for (const row of specificRows) {
    const prev = latestBySubstance.get(row.substance);
    if (
      !prev ||
      (row.document_date ?? "").localeCompare(prev.document_date ?? "") > 0
    ) {
      latestBySubstance.set(row.substance, row);
    }
  }

  const recNkda = bundle.recordById.get(latestNkda.record_id)!;
  for (const specific of latestBySubstance.values()) {
    if (specific.record_id === latestNkda.record_id) continue;
    const recSpec = bundle.recordById.get(specific.record_id)!;
    const reactionPart = specific.reaction ? ` (${specific.reaction})` : "";

    const evidence = [
      makeEvidence(recSpec, {
        item_kind: "allergy",
        item_id: specific.allergy_id,
        source_page: specific.source_page,
        source_snippet: specific.source_snippet,
        item_signature: `allergy:${specific.substance}:${specific.reaction ?? ""}`,
      }),
      makeEvidence(recNkda, {
        item_kind: "allergy",
        item_id: latestNkda.allergy_id,
        source_page: latestNkda.source_page,
        source_snippet: latestNkda.source_snippet,
        item_signature: "allergy:nkda",
      }),
    ];

    flags.push({
      rule_id: "R5",
      severity: "high",
      title: `Allergy statement conflict (${formatName(specific.substance)} vs NKDA)`,
      why_flagged:
        'One authorised record lists a specific allergy while another states "no known drug allergies".',
      neutral_description: `${recSpec.record_title} (${recordDateLabel(recSpec, specific.document_date)}) lists an allergy to ${specific.substance}${reactionPart}; ${recNkda.record_title} (${recordDateLabel(recNkda, latestNkda.document_date)}) states no known drug allergies.`,
      evidence,
      fingerprint: buildFlagFingerprint("R5", evidence),
      limitations: [
        "False positive: food/environmental allergies (e.g. peanuts or latex) may legitimately coexist with 'no known drug allergies'.",
        "False negative: free-text phrasing such as 'patient denies reactions to medications' without NKDA wording may be missed.",
      ],
      review: null,
    });
  }

  return flags;
}

/**
 * R6 — Medication status conflict (severity: review).
 * Flags when the same drug is marked stopped in one record and active in a
 * later-dated record, or active and stopped on the same date across two records.
 */
export function detectR6MedicationStatusConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const byDrug = new Map<string, Medication[]>();

  for (const med of bundle.medications) {
    if (med.status !== "active" && med.status !== "stopped") continue;
    const list = byDrug.get(med.drug_name) ?? [];
    list.push(med);
    byDrug.set(med.drug_name, list);
  }

  for (const [drug, meds] of byDrug.entries()) {
    const sorted = [...meds].sort(
      (a, b) =>
        (a.document_date ?? "").localeCompare(b.document_date ?? "") ||
        a.record_id - b.record_id ||
        a.medication_id - b.medication_id
    );

    const emittedPairs = new Set<string>();
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const earlier = sorted[i];
        const later = sorted[j];
        if (earlier.record_id === later.record_id) continue;

        const sameDateConflict =
          earlier.document_date !== null &&
          earlier.document_date === later.document_date &&
          earlier.status !== later.status;

        const stoppedThenActive =
          earlier.status === "stopped" &&
          later.status === "active" &&
          (earlier.document_date === null ||
            later.document_date === null ||
            later.document_date >= earlier.document_date);

        if (!sameDateConflict && !stoppedThenActive) continue;

        const pairKey = `${Math.min(earlier.record_id, later.record_id)}-${Math.max(earlier.record_id, later.record_id)}`;
        if (emittedPairs.has(pairKey)) continue;
        emittedPairs.add(pairKey);

        const recA = bundle.recordById.get(earlier.record_id)!;
        const recB = bundle.recordById.get(later.record_id)!;

        const evidence = [
          makeEvidence(recA, {
            item_kind: "medication",
            item_id: earlier.medication_id,
            source_page: earlier.source_page,
            source_snippet: earlier.source_snippet,
            item_signature: `med:${drug}:${earlier.status}`,
          }),
          makeEvidence(recB, {
            item_kind: "medication",
            item_id: later.medication_id,
            source_page: later.source_page,
            source_snippet: later.source_snippet,
            item_signature: `med:${drug}:${later.status}`,
          }),
        ];

        const whyFlagged = sameDateConflict
          ? `Two authorised records on the same date disagree on whether ${drug} is active or stopped.`
          : `${formatName(drug)} was marked stopped in an earlier record and listed as active in a later record.`;

        flags.push({
          rule_id: "R6",
          severity: "review",
          title: `Medication status conflict for ${formatName(drug)}`,
          why_flagged: whyFlagged,
          neutral_description: `${recA.record_title} (${recordDateLabel(recA, earlier.document_date)}) marks ${drug} as ${earlier.status}; ${recB.record_title} (${recordDateLabel(recB, later.document_date)}) marks ${drug} as ${later.status}.`,
          evidence,
          fingerprint: buildFlagFingerprint("R6", evidence),
          limitations: [
            "False positive: intentional re-initiation of a previously stopped medication will be flagged until verified.",
            "False negative: status words outside the starter list (e.g., 'tapered off' or 'finished course') may be extracted as 'unknown'.",
          ],
          review: null,
        });
      }
    }
  }

  return flags;
}

/**
 * R7 — Dose or frequency conflict (severity: review).
 * Flags when the same active drug has a different dose or frequency across
 * two authorised records within R7_DOSE_CONFLICT_WINDOW_DAYS (30 days) with no
 * explicit dose-change wording ("dose changed/increased/reduced").
 */
export function detectR7DoseConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const activeByDrug = new Map<string, Medication[]>();

  for (const med of bundle.medications) {
    if (med.status !== "active") continue;
    const list = activeByDrug.get(med.drug_name) ?? [];
    list.push(med);
    activeByDrug.set(med.drug_name, list);
  }

  for (const [drug, meds] of activeByDrug.entries()) {
    const sorted = [...meds].sort(
      (a, b) =>
        (a.document_date ?? "").localeCompare(b.document_date ?? "") ||
        a.record_id - b.record_id
    );

    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i];
        const b = sorted[j];
        if (a.record_id === b.record_id) continue;

        const gap = daysBetween(a.document_date, b.document_date);
        if (gap === null || Math.abs(gap) > R7_DOSE_CONFLICT_WINDOW_DAYS) {
          continue;
        }

        const doseDiffers =
          a.dose_value !== null &&
          b.dose_value !== null &&
          (a.dose_value !== b.dose_value ||
            normalizeUnit(a.dose_unit) !== normalizeUnit(b.dose_unit));

        const freqDiffers =
          a.frequency !== null &&
          b.frequency !== null &&
          a.frequency !== b.frequency;

        if (!doseDiffers && !freqDiffers) continue;

        const recA = bundle.recordById.get(a.record_id)!;
        const recB = bundle.recordById.get(b.record_id)!;

        // Suppress if explicit dose-change wording is present in either snippet or record text
        if (
          DOSE_CHANGE_PHRASES.test(a.source_snippet) ||
          DOSE_CHANGE_PHRASES.test(b.source_snippet) ||
          DOSE_CHANGE_PHRASES.test(recA.extracted_text) ||
          DOSE_CHANGE_PHRASES.test(recB.extracted_text)
        ) {
          continue;
        }

        const evidence = [
          makeEvidence(recA, {
            item_kind: "medication",
            item_id: a.medication_id,
            source_page: a.source_page,
            source_snippet: a.source_snippet,
            item_signature: `med:${drug}:${formatDose(a)}`,
          }),
          makeEvidence(recB, {
            item_kind: "medication",
            item_id: b.medication_id,
            source_page: b.source_page,
            source_snippet: b.source_snippet,
            item_signature: `med:${drug}:${formatDose(b)}`,
          }),
        ];

        flags.push({
          rule_id: "R7",
          severity: "review",
          title: `Dose or frequency mismatch for ${formatName(drug)}`,
          why_flagged: `Two active entries within ${Math.abs(gap)} day${Math.abs(gap) === 1 ? "" : "s"} (<= ${R7_DOSE_CONFLICT_WINDOW_DAYS}-day window) list different dosing without explicit dose-change wording.`,
          neutral_description: `${recA.record_title} (${recordDateLabel(recA, a.document_date)}) lists ${drug} at ${formatDose(a)}; ${recB.record_title} (${recordDateLabel(recB, b.document_date)}) lists ${drug} at ${formatDose(b)}.`,
          evidence,
          fingerprint: buildFlagFingerprint("R7", evidence),
          limitations: [
            "False positive: planned titrations documented without the exact phrase 'dose increased/reduced/changed' can trigger R7.",
            "False negative: dosing conflicts separated by more than 30 days or missing numeric doses/frequencies are not flagged.",
          ],
          review: null,
        });
      }
    }
  }

  return flags;
}

/**
 * R8 — Demographic conflict (severity: high).
 * Flags when dob, sex, or blood_group differs across authorised records.
 */
export function detectR8DemographicConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const byField = new Map<string, DemographicFact[]>();

  for (const demo of bundle.demographics) {
    const list = byField.get(demo.field) ?? [];
    list.push(demo);
    byField.set(demo.field, list);
  }

  for (const [field, items] of byField.entries()) {
    const repByValue = new Map<string, DemographicFact>();
    for (const item of items) {
      if (!repByValue.has(item.value)) {
        repByValue.set(item.value, item);
      }
    }
    if (repByValue.size < 2) continue;

    const reps = Array.from(repByValue.values()).sort(
      (a, b) => a.record_id - b.record_id || a.demographic_id - b.demographic_id
    );
    const a = reps[0];
    const b = reps[1];
    const recA = bundle.recordById.get(a.record_id)!;
    const recB = bundle.recordById.get(b.record_id)!;

    const evidence = reps.map((item) => {
      const rec = bundle.recordById.get(item.record_id)!;
      return makeEvidence(rec, {
        item_kind: "demographic",
        item_id: item.demographic_id,
        source_page: item.source_page,
        source_snippet: item.source_snippet,
        item_signature: `${item.field}=${item.value}`,
      });
    });

    flags.push({
      rule_id: "R8",
      severity: "high",
      title: `Demographic conflict: ${formatName(field)}`,
      why_flagged: `Authorised records report different values for ${formatName(field)} (${reps.map((r) => r.value).join(" vs ")}).`,
      neutral_description: `${recA.record_title} (${recordDateLabel(recA, a.document_date)}) states ${formatName(field)} as ${a.value}; ${recB.record_title} (${recordDateLabel(recB, b.document_date)}) states ${formatName(field)} as ${b.value}.`,
      evidence,
      fingerprint: buildFlagFingerprint("R8", evidence),
      limitations: [
        "False positive: administrative updates (e.g., gender marker update) will still be flagged for verification.",
        "False negative: only explicit labelled lines (DOB:, Sex:, Blood Group:) are parsed; narrative demographics are missed.",
      ],
      review: null,
    });
  }

  return flags;
}

/**
 * R9 — Diagnosis polarity conflict (severity: review).
 * Flags when one authorised record states a condition is present while another
 * states it is absent. Handles date direction:
 *   - Later "present" after earlier "absent" -> softer wording ("possibly outdated or newly diagnosed")
 *   - Later "absent" after earlier "present" (or same/missing date) -> direct conflict wording
 */
export function detectR9DiagnosisPolarityConflict(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const byCondition = new Map<string, DiagnosisFact[]>();

  for (const dx of bundle.diagnoses) {
    const list = byCondition.get(dx.condition) ?? [];
    list.push(dx);
    byCondition.set(dx.condition, list);
  }

  for (const [condition, items] of byCondition.entries()) {
    const presentItems = items
      .filter((d) => d.polarity === "present")
      .sort((a, b) =>
        (b.document_date ?? "").localeCompare(a.document_date ?? "") ||
        b.diagnosis_id - a.diagnosis_id
      );
    const absentItems = items
      .filter((d) => d.polarity === "absent")
      .sort((a, b) =>
        (b.document_date ?? "").localeCompare(a.document_date ?? "") ||
        b.diagnosis_id - a.diagnosis_id
      );

    if (presentItems.length === 0 || absentItems.length === 0) continue;

    const latestPresent = presentItems[0];
    const latestAbsent = absentItems[0];
    if (latestPresent.record_id === latestAbsent.record_id) continue;

    const recPresent = bundle.recordById.get(latestPresent.record_id)!;
    const recAbsent = bundle.recordById.get(latestAbsent.record_id)!;
    const gap = daysBetween(
      latestAbsent.document_date,
      latestPresent.document_date
    );
    const isLaterPresentAfterEarlierAbsent = gap !== null && gap > 0;

    const evidence = [
      makeEvidence(recAbsent, {
        item_kind: "diagnosis",
        item_id: latestAbsent.diagnosis_id,
        source_page: latestAbsent.source_page,
        source_snippet: latestAbsent.source_snippet,
        item_signature: `dx:${condition}:absent`,
      }),
      makeEvidence(recPresent, {
        item_kind: "diagnosis",
        item_id: latestPresent.diagnosis_id,
        source_page: latestPresent.source_page,
        source_snippet: latestPresent.source_snippet,
        item_signature: `dx:${condition}:present`,
      }),
    ];

    if (isLaterPresentAfterEarlierAbsent) {
      flags.push({
        rule_id: "R9",
        severity: "review",
        title: `${formatName(condition)}: possibly outdated or newly diagnosed`,
        why_flagged: `An earlier record documents ${condition} as absent, while a later record documents ${condition} as present.`,
        neutral_description: `${recAbsent.record_title} (${recordDateLabel(recAbsent, latestAbsent.document_date)}) states ${condition} is absent; later record ${recPresent.record_title} (${recordDateLabel(recPresent, latestPresent.document_date)}) states ${condition} is present (earlier statement may be outdated or condition may be newly diagnosed).`,
        evidence,
        fingerprint: buildFlagFingerprint("R9", evidence),
        limitations: [
          "False positive: a patient who genuinely developed a condition between two visits will appear here as 'possibly outdated or newly diagnosed'.",
          "False negative: only covers the small starter condition vocabulary and explicit present/absent cue phrases.",
        ],
        review: null,
      });
    } else {
      flags.push({
        rule_id: "R9",
        severity: "review",
        title: `Conflicting ${formatName(condition)} diagnosis history`,
        why_flagged: `One authorised record documents ${condition} as present while a concurrent or later record documents it as absent.`,
        neutral_description: `${recPresent.record_title} (${recordDateLabel(recPresent, latestPresent.document_date)}) states ${condition} is present; ${recAbsent.record_title} (${recordDateLabel(recAbsent, latestAbsent.document_date)}) states ${condition} is absent.`,
        evidence,
        fingerprint: buildFlagFingerprint("R9", evidence),
        limitations: [
          "False positive: acute/resolved conditions (such as resolved anaemia) may legitimately be absent in a later visit.",
          "False negative: hedged clinical language ('rule out', 'possible') or conditions outside the starter vocabulary are not extracted.",
        ],
        review: null,
      });
    }
  }

  return flags;
}

/**
 * R10 — Potentially outdated medication list or allergy statement (severity: review).
 * Flags when the most recent authorised medication entry or allergy statement
 * is more than R10_OUTDATED_THRESHOLD_DAYS (180 days) older than the latest
 * authorised record date. Always labelled "may be outdated", never "wrong".
 */
export function detectR10PotentiallyOutdatedInfo(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const flags: ContradictionFlag[] = [];
  const datedRecords = bundle.records
    .filter((r) => parseIsoDayMs(r.record_date) !== null)
    .sort((a, b) => (b.record_date ?? "").localeCompare(a.record_date ?? ""));

  if (datedRecords.length === 0) return flags;
  const latestRecord = datedRecords[0];

  // Check medication list freshness
  const datedMeds = bundle.medications
    .filter((m) => parseIsoDayMs(m.document_date) !== null)
    .sort(
      (a, b) =>
        (b.document_date ?? "").localeCompare(a.document_date ?? "") ||
        b.medication_id - a.medication_id
    );

  if (datedMeds.length > 0) {
    const latestMed = datedMeds[0];
    const medAge = daysBetween(latestMed.document_date, latestRecord.record_date);
    if (medAge !== null && medAge > R10_OUTDATED_THRESHOLD_DAYS) {
      const recMed = bundle.recordById.get(latestMed.record_id)!;
      const evidence = [
        makeEvidence(recMed, {
          item_kind: "medication",
          item_id: latestMed.medication_id,
          source_page: latestMed.source_page,
          source_snippet: latestMed.source_snippet,
          item_signature: `outdated_med:${latestMed.document_date}`,
        }),
        makeEvidence(latestRecord, {
          item_kind: "record",
          item_id: latestRecord.record_id,
          source_page: 1,
          source_snippet: `Latest authorised record dated ${latestRecord.record_date}`,
          item_signature: `latest_record:${latestRecord.record_date}`,
        }),
      ];

      flags.push({
        rule_id: "R10",
        severity: "review",
        title: "Medication list may be outdated",
        why_flagged: `The most recent authorised medication entry is ${medAge} days older than the latest authorised record (threshold: ${R10_OUTDATED_THRESHOLD_DAYS} days).`,
        neutral_description: `The most recent medication documentation in your authorised records is from ${recMed.record_title} (${latestMed.document_date}), which is ${medAge} days earlier than ${latestRecord.record_title} (${latestRecord.record_date}); this medication information may be outdated.`,
        evidence,
        fingerprint: buildFlagFingerprint("R10", evidence),
        limitations: [
          "False positive: a stable long-term medication regimen may simply not have been repeated in a focused lab report.",
          "False negative: does not trigger if no medication statements were extracted at all or if a newer medication record exists outside your authorised scope.",
        ],
        review: null,
      });
    }
  }

  // Check allergy statement freshness
  const datedAllergies = bundle.allergies
    .filter((a) => parseIsoDayMs(a.document_date) !== null)
    .sort(
      (a, b) =>
        (b.document_date ?? "").localeCompare(a.document_date ?? "") ||
        b.allergy_id - a.allergy_id
    );

  if (datedAllergies.length > 0) {
    const latestAllergy = datedAllergies[0];
    const allergyAge = daysBetween(
      latestAllergy.document_date,
      latestRecord.record_date
    );
    if (allergyAge !== null && allergyAge > R10_OUTDATED_THRESHOLD_DAYS) {
      const recAllergy = bundle.recordById.get(latestAllergy.record_id)!;
      const evidence = [
        makeEvidence(recAllergy, {
          item_kind: "allergy",
          item_id: latestAllergy.allergy_id,
          source_page: latestAllergy.source_page,
          source_snippet: latestAllergy.source_snippet,
          item_signature: `outdated_allergy:${latestAllergy.document_date}`,
        }),
        makeEvidence(latestRecord, {
          item_kind: "record",
          item_id: latestRecord.record_id,
          source_page: 1,
          source_snippet: `Latest authorised record dated ${latestRecord.record_date}`,
          item_signature: `latest_record:${latestRecord.record_date}`,
        }),
      ];

      flags.push({
        rule_id: "R10",
        severity: "review",
        title: "Allergy statement may be outdated",
        why_flagged: `The most recent authorised allergy statement is ${allergyAge} days older than the latest authorised record (threshold: ${R10_OUTDATED_THRESHOLD_DAYS} days).`,
        neutral_description: `The most recent allergy documentation in your authorised records is from ${recAllergy.record_title} (${latestAllergy.document_date}), which is ${allergyAge} days earlier than ${latestRecord.record_title} (${latestRecord.record_date}); allergy status may be outdated.`,
        evidence,
        fingerprint: buildFlagFingerprint("R10", evidence),
        limitations: [
          "False positive: allergies often do not change over 6 months and may not be restated on every lab report.",
          "False negative: does not trigger if no allergy statement was extracted or if dates are missing.",
        ],
        review: null,
      });
    }
  }

  return flags;
}

/**
 * Pure runner over a strictly pre-authorized bundle.
 */
export function runAllContradictionRules(
  bundle: AuthorizedContradictionBundle
): ContradictionFlag[] {
  const raw: ContradictionFlag[] = [
    ...detectR1SameDateObservationConflict(bundle),
    ...detectR2ImplausibleChange(bundle),
    ...detectR3UnitMismatch(bundle),
    ...detectR4AllergyVsMedication(bundle),
    ...detectR5AllergyStatementConflict(bundle),
    ...detectR6MedicationStatusConflict(bundle),
    ...detectR7DoseConflict(bundle),
    ...detectR8DemographicConflict(bundle),
    ...detectR9DiagnosisPolarityConflict(bundle),
    ...detectR10PotentiallyOutdatedInfo(bundle),
  ];

  // Deduplicate by stable fingerprint
  const seen = new Set<string>();
  const unique: ContradictionFlag[] = [];
  for (const flag of raw) {
    if (seen.has(flag.fingerprint)) continue;
    seen.add(flag.fingerprint);
    unique.push(flag);
  }

  return unique;
}

function buildAuthorizedBundle(
  authorizedRecords: AuthorizedRecordView[],
  patientId: number
): AuthorizedContradictionBundle {
  const recordById = new Map<number, AuthorizedRecordView>();
  for (const rec of authorizedRecords) {
    recordById.set(rec.record_id, rec);
  }

  return {
    records: authorizedRecords,
    recordById,
    observations: store.observations.filter(
      (o) => o.patient_id === patientId && recordById.has(o.record_id)
    ),
    medications: store.medications.filter(
      (m) => m.patient_id === patientId && recordById.has(m.record_id)
    ),
    allergies: store.allergies.filter(
      (a) => a.patient_id === patientId && recordById.has(a.record_id)
    ),
    demographics: store.demographics.filter(
      (d) => d.patient_id === patientId && recordById.has(d.record_id)
    ),
    diagnoses: store.diagnoses.filter(
      (dx) => dx.patient_id === patientId && recordById.has(dx.record_id)
    ),
  };
}

/**
 * Compute contradiction flags ON DEMAND strictly from getAuthorizedRecords().
 * Attaches ONLY the requesting doctor's own review decisions.
 * Never persists detected flags and never exposes unauthorized records.
 */
export function getDoctorPatientFlags(
  doctorUserId: number,
  patientId: number,
  options: {
    filter?: FlagFilter;
    auditAction?: string;
    recordAuditView?: boolean;
  } = {}
): PatientFlagsResult {
  const filter: FlagFilter = options.filter ?? "all";
  const auditAction = options.auditAction ?? "flags_viewed";
  const recordAuditView = options.recordAuditView ?? true;

  const authorizedRecords = getAuthorizedRecords(
    doctorUserId,
    patientId,
    "view",
    auditAction
  );

  const doctor = store.users.find((u) => u.user_id === doctorUserId);
  if (recordAuditView && doctor) {
    writeAuditLog({
      actorUserId: doctorUserId,
      actorHospitalId: doctor.hospital_id,
      patientId: authorizedRecords.length > 0 ? patientId : null,
      recordId: null,
      action: auditAction,
      accessResult: authorizedRecords.length > 0 ? "allowed" : "denied",
      reason:
        authorizedRecords.length > 0
          ? `Computed contradiction flags on demand from ${authorizedRecords.length} authorised record(s).`
          : "No authorised records available for contradiction review.",
    });
  }

  if (authorizedRecords.length === 0) {
    return {
      patient_id: patientId,
      patient_name: null,
      authorized_records_count: 0,
      filter,
      open_count: 0,
      reviewed_count: 0,
      total_count: 0,
      high_flags: [],
      review_flags: [],
      all_flags: [],
      open_flags_by_observation_id: {},
      vocabulary_disclaimer: VOCABULARY_DISCLAIMER,
    };
  }

  const bundle = buildAuthorizedBundle(authorizedRecords, patientId);
  const detected = runAllContradictionRules(bundle);

  // Attach ONLY this doctor's own review decisions.
  const doctorReviews = new Map<string, FlagReviewDecision>();
  for (const rev of store.flagReviews) {
    if (rev.doctor_id === doctorUserId && rev.patient_id === patientId) {
      doctorReviews.set(rev.flag_fingerprint, rev);
    }
  }

  const hydrated: ContradictionFlag[] = detected.map((flag) => {
    const rev = doctorReviews.get(flag.fingerprint);
    return {
      ...flag,
      review: rev
        ? {
            review_id: rev.review_id,
            status: rev.status,
            reason: rev.reason,
            decided_at: rev.decided_at,
          }
        : null,
    };
  });

  const openFlags = hydrated.filter((f) => f.review === null);
  const reviewedFlags = hydrated.filter((f) => f.review !== null);

  const openFlagsByObsId: PatientFlagsResult["open_flags_by_observation_id"] =
    {};
  for (const flag of openFlags) {
    for (const ev of flag.evidence) {
      if (ev.observation_id !== undefined) {
        const list = openFlagsByObsId[ev.observation_id] ?? [];
        if (!list.some((x) => x.fingerprint === flag.fingerprint)) {
          list.push({
            fingerprint: flag.fingerprint,
            rule_id: flag.rule_id,
            severity: flag.severity,
            title: flag.title,
          });
        }
        openFlagsByObsId[ev.observation_id] = list;
      }
    }
  }

  const filtered =
    filter === "open"
      ? openFlags
      : filter === "reviewed"
        ? reviewedFlags
        : hydrated;

  const highFlags = filtered.filter((f) => f.severity === "high");
  const reviewFlags = filtered.filter((f) => f.severity === "review");

  return {
    patient_id: patientId,
    patient_name: authorizedRecords[0].patient_name,
    authorized_records_count: authorizedRecords.length,
    filter,
    open_count: openFlags.length,
    reviewed_count: reviewedFlags.length,
    total_count: hydrated.length,
    high_flags: highFlags,
    review_flags: reviewFlags,
    all_flags: filtered,
    open_flags_by_observation_id: openFlagsByObsId,
    vocabulary_disclaimer: VOCABULARY_DISCLAIMER,
  };
}

/**
 * Save or update a per-doctor review decision on a currently authorised flag.
 * Enforces:
 *   - Valid status (acknowledged | verified_ok | dismissed)
 *   - Required non-empty reason when dismissing
 *   - Flag must exist among the doctor's currently authorised flags
 *   - One row per (doctor_id, flag_fingerprint); updates on change and writes audit_logs
 */
export function saveFlagReviewDecision(params: {
  doctorUserId: number;
  patientId: number;
  flagFingerprint: string;
  status: FlagReviewStatus;
  reason?: string;
}): { success: boolean; error?: string; review?: FlagReviewDecision } {
  const doctor = store.users.find(
    (u) => u.user_id === params.doctorUserId && u.role === "doctor" && u.is_active === 1
  );
  if (!doctor) {
    return { success: false, error: "Active doctor account not found." };
  }

  if (!VALID_REVIEW_STATUSES.includes(params.status)) {
    return { success: false, error: "Invalid review status." };
  }

  const trimmedReason = (params.reason ?? "").trim();
  if (params.status === "dismissed" && !trimmedReason) {
    writeAuditLog({
      actorUserId: doctor.user_id,
      actorHospitalId: doctor.hospital_id,
      patientId: params.patientId,
      recordId: null,
      action: "flag_review_saved",
      accessResult: "denied",
      reason: `Dismissal rejected for flag ${params.flagFingerprint}: reason is required.`,
    });
    return {
      success: false,
      error: "A reason is required when dismissing a flag.",
    };
  }

  // Recompute currently authorised flags so a doctor can NEVER save a review on an unauthorized/nonexistent flag.
  const currentFlags = getDoctorPatientFlags(doctor.user_id, params.patientId, {
    filter: "all",
    recordAuditView: false,
    auditAction: "flag_review_verify_access",
  });
  const matchingFlag = currentFlags.all_flags.find(
    (f) => f.fingerprint === params.flagFingerprint
  );

  if (!matchingFlag) {
    writeAuditLog({
      actorUserId: doctor.user_id,
      actorHospitalId: doctor.hospital_id,
      patientId: null,
      recordId: null,
      action: "flag_review_saved",
      accessResult: "denied",
      reason: `Flag ${params.flagFingerprint} is not authorised or no longer active.`,
    });
    return {
      success: false,
      error:
        "This flag is no longer present among your authorised records (underlying records or consents may have changed).",
    };
  }

  const now = utcNowIso();
  const existing = store.flagReviews.find(
    (r) =>
      r.doctor_id === doctor.user_id &&
      r.flag_fingerprint === params.flagFingerprint
  );

  let saved: FlagReviewDecision;
  if (existing) {
    existing.status = params.status;
    existing.reason = trimmedReason || null;
    existing.decided_at = now;
    saved = existing;
  } else {
    saved = {
      review_id: store.nextIds.flagReview++,
      doctor_id: doctor.user_id,
      patient_id: params.patientId,
      flag_fingerprint: params.flagFingerprint,
      status: params.status,
      reason: trimmedReason || null,
      decided_at: now,
    };
    store.flagReviews.push(saved);
  }

  writeAuditLog({
    actorUserId: doctor.user_id,
    actorHospitalId: doctor.hospital_id,
    patientId: params.patientId,
    recordId: matchingFlag.evidence[0]?.record_id ?? null,
    action: "flag_review_saved",
    accessResult: "allowed",
    reason: `Doctor set ${matchingFlag.rule_id} (${params.flagFingerprint}) to ${params.status}${trimmedReason ? `: ${trimmedReason}` : ""}.`,
  });

  return { success: true, review: saved };
}
