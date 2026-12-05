/**
 * Centralized starter clinical vocabularies and rule thresholds for
 * rule-based extraction and contradiction detection (Rules R1–R10).
 *
 * IMPORTANT: These are small, human-readable starter lists intended for
 * prototype demonstration and easy review/extension. They are NOT a
 * comprehensive clinical terminology database (such as RxNorm, SNOMED CT,
 * or LOINC) and will miss drugs, synonyms, drug classes, and conditions
 * outside these lists.
 */

export const VOCABULARY_DISCLAIMER =
  "Small starter vocabulary lists for rule-based extraction — not a clinical terminology database.";

/**
 * Common drug name variants/brand names mapped to a lowercase canonical name.
 */
export const DRUG_NAME_ALIASES: Record<string, string> = {
  amoxicillin: "amoxicillin",
  amoxil: "amoxicillin",
  augmentin: "amoxicillin",
  "amoxicillin-clavulanate": "amoxicillin",
  "amoxicillin clavulanate": "amoxicillin",
  penicillin: "penicillin",
  "penicillin v": "penicillin",
  "penicillin vk": "penicillin",
  ampicillin: "ampicillin",
  piperacillin: "piperacillin",
  metformin: "metformin",
  "metformin hcl": "metformin",
  glucophage: "metformin",
  lisinopril: "lisinopril",
  zestril: "lisinopril",
  prinivil: "lisinopril",
  atorvastatin: "atorvastatin",
  lipitor: "atorvastatin",
  aspirin: "aspirin",
  asa: "aspirin",
  "acetylsalicylic acid": "aspirin",
  ibuprofen: "ibuprofen",
  advil: "ibuprofen",
  motrin: "ibuprofen",
  naproxen: "naproxen",
  aleve: "naproxen",
  diclofenac: "diclofenac",
  warfarin: "warfarin",
  coumadin: "warfarin",
  losartan: "losartan",
  cozaar: "losartan",
  amlodipine: "amlodipine",
  norvasc: "amlodipine",
  omeprazole: "omeprazole",
  prilosec: "omeprazole",
  albuterol: "albuterol",
  salbutamol: "albuterol",
  levothyroxine: "levothyroxine",
  synthroid: "levothyroxine",
  clopidogrel: "clopidogrel",
  plavix: "clopidogrel",
  sulfamethoxazole: "sulfamethoxazole",
  bactrim: "sulfamethoxazole",
  "trimethoprim-sulfamethoxazole": "sulfamethoxazole",
  insulin: "insulin",
  "insulin glargine": "insulin",
};

/**
 * Common allergy substance names normalized to canonical lowercase keys.
 */
export const ALLERGY_SUBSTANCE_ALIASES: Record<string, string> = {
  penicillin: "penicillin",
  penicillins: "penicillin",
  pcn: "penicillin",
  amoxicillin: "amoxicillin",
  ampicillin: "ampicillin",
  sulfa: "sulfonamides",
  "sulfa drugs": "sulfonamides",
  sulfonamide: "sulfonamides",
  sulfonamides: "sulfonamides",
  bactrim: "sulfonamides",
  nsaid: "nsaids",
  nsaids: "nsaids",
  ibuprofen: "nsaids",
  naproxen: "nsaids",
  aspirin: "aspirin",
  asa: "aspirin",
  latex: "latex",
  "iodine contrast": "iodine contrast",
  "contrast dye": "iodine contrast",
  shellfish: "shellfish",
  peanuts: "peanuts",
  codeine: "codeine",
};

/**
 * Starter mapping from normalized allergy substance/class to canonical drugs
 * that belong to or cross-react with that class (used by Rule R4).
 */
export const ALLERGY_TO_DRUG_CLASS_MAP: Record<string, readonly string[]> = {
  penicillin: ["penicillin", "amoxicillin", "ampicillin", "piperacillin"],
  amoxicillin: ["amoxicillin", "penicillin", "ampicillin"],
  ampicillin: ["ampicillin", "amoxicillin", "penicillin"],
  nsaids: ["ibuprofen", "naproxen", "diclofenac", "aspirin"],
  aspirin: ["aspirin"],
  sulfonamides: ["sulfamethoxazole"],
};

/**
 * Starter clinical condition vocabulary mapped to normalized lowercase condition names.
 */
export const CONDITION_VOCABULARY: Record<string, string> = {
  diabetes: "diabetes",
  "diabetes mellitus": "diabetes",
  "type 2 diabetes": "diabetes",
  "type 1 diabetes": "diabetes",
  t2dm: "diabetes",
  dm: "diabetes",
  hypertension: "hypertension",
  htn: "hypertension",
  "high blood pressure": "hypertension",
  asthma: "asthma",
  "bronchial asthma": "asthma",
  anaemia: "anaemia",
  anemia: "anaemia",
  "iron deficiency anaemia": "anaemia",
  "iron deficiency anemia": "anaemia",
  "chronic kidney disease": "chronic kidney disease",
  ckd: "chronic kidney disease",
  "atrial fibrillation": "atrial fibrillation",
  afib: "atrial fibrillation",
  "a-fib": "atrial fibrillation",
  hyperlipidemia: "hyperlipidemia",
  dyslipidemia: "hyperlipidemia",
  "coronary artery disease": "coronary artery disease",
  cad: "coronary artery disease",
  hypothyroidism: "hypothyroidism",
  copd: "copd",
  "chronic obstructive pulmonary disease": "copd",
};

/**
 * Rule R1: Same-test same-date conflict tolerance.
 * Values must differ by more than BOTH the relative threshold (5%) AND
 * the per-test minimum absolute tolerance to avoid flagging trivial rounding.
 */
export const R1_SAME_DATE_TOLERANCE_PERCENT = 5;
export const R1_MIN_ABS_TOLERANCE: Record<string, number> = {
  hemoglobin: 0.4,
  creatinine: 0.1,
  "fasting glucose": 5,
  hba1c: 0.2,
  potassium: 0.2,
  sodium: 2,
  "platelet count": 15,
  "white blood cell count": 0.5,
};

/**
 * Rule R2: Per-test rapid implausible change limits.
 * Only flags abrupt jumps over short windows so gradual longitudinal trends
 * across months are NOT falsely flagged.
 */
export interface ImplausibleChangeLimit {
  unit: string; // normalized lowercase unit
  maxDelta: number;
  windowDays: number;
}

export const R2_IMPLAUSIBLE_CHANGE_LIMITS: Record<
  string,
  ImplausibleChangeLimit
> = {
  hemoglobin: { unit: "g/dl", maxDelta: 3.0, windowDays: 7 },
  creatinine: { unit: "mg/dl", maxDelta: 1.5, windowDays: 7 },
  hba1c: { unit: "%", maxDelta: 2.0, windowDays: 30 },
  "platelet count": { unit: "k/ul", maxDelta: 200, windowDays: 7 },
  sodium: { unit: "meq/l", maxDelta: 15, windowDays: 3 },
  potassium: { unit: "mmol/l", maxDelta: 2.0, windowDays: 3 },
  "fasting glucose": { unit: "mg/dl", maxDelta: 250, windowDays: 2 },
};

/**
 * Rule R3: Documented exact unit conversions (only exact mathematical factors).
 * All other unit mismatches are flagged WITHOUT automatic conversion.
 */
export interface ExactUnitConversion {
  testName: string;
  fromUnit: string; // lowercase normalized
  toUnit: string; // lowercase normalized
  factor: number; // value_in_toUnit = value_in_fromUnit * factor
  note: string;
}

export const R3_EXACT_UNIT_CONVERSIONS: readonly ExactUnitConversion[] = [
  {
    testName: "hemoglobin",
    fromUnit: "g/l",
    toUnit: "g/dl",
    factor: 0.1,
    note: "exact metric conversion (1 g/dL = 10 g/L)",
  },
  {
    testName: "potassium",
    fromUnit: "meq/l",
    toUnit: "mmol/l",
    factor: 1.0,
    note: "exact 1:1 conversion for monovalent potassium ions (1 mEq/L = 1 mmol/L)",
  },
  {
    testName: "sodium",
    fromUnit: "meq/l",
    toUnit: "mmol/l",
    factor: 1.0,
    note: "exact 1:1 conversion for monovalent sodium ions (1 mEq/L = 1 mmol/L)",
  },
];

/**
 * Rule R7: Dose/frequency conflict window (days) and explicit change wording.
 */
export const R7_DOSE_CONFLICT_WINDOW_DAYS = 30;
export const DOSE_CHANGE_PHRASES =
  /\b(?:dose\s+(?:changed|increased|decreased|reduced|adjusted|modified|titrated)|increased\s+to|decreased\s+to|reduced\s+to|titrated\s+to|changed\s+to|uptitrated|downtitrated)\b/i;

/**
 * Rule R10: Age threshold (days) relative to the latest authorized record date
 * beyond which medication lists or allergy statements are flagged as "may be outdated".
 */
export const R10_OUTDATED_THRESHOLD_DAYS = 180;
