import assert from "node:assert/strict";
import {
  ALLERGY_SUBSTANCE_ALIASES,
  ALLERGY_TO_DRUG_CLASS_MAP,
  CONDITION_VOCABULARY,
  DOSE_CHANGE_PHRASES,
  DRUG_NAME_ALIASES,
  R1_MIN_ABS_TOLERANCE,
  R1_SAME_DATE_TOLERANCE_PERCENT,
  R2_IMPLAUSIBLE_CHANGE_LIMITS,
  R3_EXACT_UNIT_CONVERSIONS,
  R7_DOSE_CONFLICT_WINDOW_DAYS,
  R10_OUTDATED_THRESHOLD_DAYS,
  VOCABULARY_DISCLAIMER,
} from "../data/clinicalVocabularies.js";
import {
  extractAllergiesFromText,
  extractDiagnosesFromText,
  extractMedicationsFromText,
  normalizeAllergySubstance,
  normalizeDrugName,
} from "../services/documentProcessingService.js";

let passedSuites = 0;

function runSuite(name: string, fn: () => void) {
  try {
    fn();
    passedSuites += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exit(1);
  }
}

runSuite("1. Required clinicalVocabularies exports exist and have valid structures", () => {
  assert.equal(typeof DRUG_NAME_ALIASES, "object");
  assert.equal(typeof ALLERGY_SUBSTANCE_ALIASES, "object");
  assert.equal(typeof CONDITION_VOCABULARY, "object");
  assert.ok(Object.keys(DRUG_NAME_ALIASES).length > 0, "DRUG_NAME_ALIASES must not be empty");
  assert.ok(
    Object.keys(ALLERGY_SUBSTANCE_ALIASES).length > 0,
    "ALLERGY_SUBSTANCE_ALIASES must not be empty"
  );
  assert.ok(
    Object.keys(CONDITION_VOCABULARY).length > 0,
    "CONDITION_VOCABULARY must not be empty"
  );

  // Also verify contradiction service exports
  assert.equal(typeof ALLERGY_TO_DRUG_CLASS_MAP, "object");
  assert.equal(typeof R1_SAME_DATE_TOLERANCE_PERCENT, "number");
  assert.equal(typeof R1_MIN_ABS_TOLERANCE, "object");
  assert.equal(typeof R2_IMPLAUSIBLE_CHANGE_LIMITS, "object");
  assert.ok(Array.isArray(R3_EXACT_UNIT_CONVERSIONS));
  assert.equal(typeof R7_DOSE_CONFLICT_WINDOW_DAYS, "number");
  assert.equal(typeof R10_OUTDATED_THRESHOLD_DAYS, "number");
  assert.ok(DOSE_CHANGE_PHRASES instanceof RegExp);
  assert.equal(typeof VOCABULARY_DISCLAIMER, "string");
});

runSuite("2. Brand names resolve to canonical generic drug names (case-insensitive)", () => {
  // Direct lowercase dictionary keys
  assert.equal(DRUG_NAME_ALIASES["augmentin"], "amoxicillin");
  assert.equal(DRUG_NAME_ALIASES["amoxil"], "amoxicillin");
  assert.equal(DRUG_NAME_ALIASES["glucophage"], "metformin");
  assert.equal(DRUG_NAME_ALIASES["zestril"], "lisinopril");
  assert.equal(DRUG_NAME_ALIASES["lipitor"], "atorvastatin");
  assert.equal(DRUG_NAME_ALIASES["coumadin"], "warfarin");
  assert.equal(DRUG_NAME_ALIASES["bactrim"], "sulfamethoxazole");

  // Case-insensitive resolution through service normalizer & text extractor
  assert.equal(normalizeDrugName("AUGMENTIN"), "amoxicillin");
  assert.equal(normalizeDrugName("  Glucophage  "), "metformin");
  assert.equal(normalizeDrugName("Lipitor"), "atorvastatin");
  assert.equal(normalizeDrugName("Amoxicillin-Clavulanate"), "amoxicillin");
  assert.equal(normalizeDrugName("Metformin_HCl"), "metformin");

  const meds = extractMedicationsFromText(
    "Medications: Started AUGMENTIN 500 mg BID; Glucophage 1000 mg daily."
  );
  const drugNames = meds.map((m) => m.drug_name);
  assert.ok(drugNames.includes("amoxicillin"), "Should extract canonical amoxicillin from AUGMENTIN");
  assert.ok(drugNames.includes("metformin"), "Should extract canonical metformin from Glucophage");
});

runSuite("3. Allergy substances resolve to canonical class/substance keys (case-insensitive)", () => {
  // Direct lowercase dictionary keys
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["pcn"], "penicillin");
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["penicillins"], "penicillin");
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["sulfa"], "sulfonamides");
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["sulfa drugs"], "sulfonamides");
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["ibuprofen"], "nsaids");
  assert.equal(ALLERGY_SUBSTANCE_ALIASES["contrast dye"], "iodine contrast");

  // Cross-reactivity class lookup used by Rule R4
  assert.ok(ALLERGY_TO_DRUG_CLASS_MAP["penicillin"].includes("amoxicillin"));
  assert.ok(ALLERGY_TO_DRUG_CLASS_MAP["nsaids"].includes("ibuprofen"));
  assert.ok(ALLERGY_TO_DRUG_CLASS_MAP["sulfonamides"].includes("sulfamethoxazole"));

  // Case-insensitive resolution through service normalizer & text extractor
  assert.equal(normalizeAllergySubstance("PCN"), "penicillin");
  assert.equal(normalizeAllergySubstance("  Penicillins. "), "penicillin");
  assert.equal(normalizeAllergySubstance("SULFA DRUGS"), "sulfonamides");
  assert.equal(normalizeAllergySubstance("Ibuprofen"), "nsaids");

  const allergies = extractAllergiesFromText("Allergies: PCN (rash), SULFA DRUGS (hives)");
  const substances = allergies.map((a) => a.substance);
  assert.ok(substances.includes("penicillin"));
  assert.ok(substances.includes("sulfonamides"));
});

runSuite("4. Condition abbreviations and synonyms resolve to canonical condition names (case-insensitive)", () => {
  // Direct lowercase dictionary keys
  assert.equal(CONDITION_VOCABULARY["t2dm"], "diabetes");
  assert.equal(CONDITION_VOCABULARY["diabetes mellitus"], "diabetes");
  assert.equal(CONDITION_VOCABULARY["htn"], "hypertension");
  assert.equal(CONDITION_VOCABULARY["high blood pressure"], "hypertension");
  assert.equal(CONDITION_VOCABULARY["ckd"], "chronic kidney disease");
  assert.equal(CONDITION_VOCABULARY["afib"], "atrial fibrillation");
  assert.equal(CONDITION_VOCABULARY["a-fib"], "atrial fibrillation");
  assert.equal(CONDITION_VOCABULARY["anemia"], "anaemia");

  // Case-insensitive resolution with present/absent polarity through service extractor
  const diagnoses = extractDiagnosesFromText(
    "Diagnosis: T2DM and HTN. History of CKD. No evidence of AFib. Ruled out Anemia."
  );
  const byCondition = new Map(diagnoses.map((d) => [d.condition, d.polarity]));
  assert.equal(byCondition.get("diabetes"), "present");
  assert.equal(byCondition.get("hypertension"), "present");
  assert.equal(byCondition.get("chronic kidney disease"), "present");
  assert.equal(byCondition.get("atrial fibrillation"), "absent");
  assert.equal(byCondition.get("anaemia"), "absent");
});

console.log(`\nAll ${passedSuites} clinicalVocabularies test suites passed.`);
