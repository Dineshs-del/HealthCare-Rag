import { Observation, store } from "../store.js";
import {
  AuthorizedRecordView,
  getAuthorizedRecords,
} from "./recordService.js";

/**
 * Documented trend threshold:
 * Comparing earliest and latest observation values, a relative change strictly
 * smaller than 5% is classified as "stable".
 */
export const TREND_STABLE_THRESHOLD_PERCENT = 5;

export type RangeStatus = "in_range" | "low" | "high" | "unknown";
export type TrendLabel = "increasing" | "decreasing" | "stable" | "mixed_units";

export interface TimelinePoint {
  observation_id: number;
  record_id: number;
  record_title: string;
  hospital_name: string;
  observed_date: string;
  value: number;
  unit: string | null;
  reference_low: number | null;
  reference_high: number | null;
  range_status: RangeStatus;
  source_page: number | null;
  source_snippet: string;
}

export interface SvgChartPoint {
  x: number;
  y: number;
  label_x: number;
  label_y: number;
  date_label: string;
  value_label: string;
  range_status: RangeStatus;
  tooltip: string;
}

export interface SvgChartData {
  width: number;
  height: number;
  plot_left: number;
  plot_right: number;
  plot_top: number;
  plot_bottom: number;
  y_ticks: { y: number; label: string }[];
  band: { y: number; height: number; label: string } | null;
  polyline_points: string;
  points: SvgChartPoint[];
}

export interface LongitudinalSeries {
  name: string;
  display_name: string;
  unit_summary: string;
  has_mixed_units: boolean;
  distinct_units: string[];
  has_duplicate_dates: boolean;
  point_count: number;
  record_count: number;
  is_limited_data: boolean;
  trend_label: TrendLabel;
  trend_badge_text: string;
  percent_change: number | null;
  descriptive_summary: string;
  has_out_of_range: boolean;
  points: TimelinePoint[];
  chart: SvgChartData | null;
}

export interface PatientTimelineResult {
  patient_id: number;
  patient_name: string | null;
  authorized_records: {
    record_id: number;
    record_title: string;
    record_type: string;
    record_date: string | null;
    hospital_name: string;
    is_cross_hospital: boolean;
  }[];
  series: LongitudinalSeries[];
  total_authorized_observations: number;
  trend_rule_description: string;
}

function formatDisplayName(canonicalName: string): string {
  const specialLabels: Record<string, string> = {
    hba1c: "HbA1c",
    tsh: "TSH",
    egfr: "eGFR",
    alt: "ALT",
    ast: "AST",
    bun: "BUN",
    "ldl cholesterol": "LDL Cholesterol",
    "hdl cholesterol": "HDL Cholesterol",
  };
  if (specialLabels[canonicalName]) {
    return specialLabels[canonicalName];
  }
  return canonicalName
    .split(" ")
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ""))
    .join(" ");
}

function normalizeUnitForComparison(unit: string | null): string {
  return (unit ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

export function evaluateRangeStatus(
  value: number,
  low: number | null,
  high: number | null
): RangeStatus {
  if (low !== null && value < low) {
    return "low";
  }
  if (high !== null && value > high) {
    return "high";
  }
  if (low !== null || high !== null) {
    return "in_range";
  }
  return "unknown";
}

export function computeTrendAssessment(params: {
  points: Pick<TimelinePoint, "value" | "unit" | "observed_date">[];
  hasMixedUnits: boolean;
  distinctUnits: string[];
}): {
  trend_label: TrendLabel;
  trend_badge_text: string;
  percent_change: number | null;
  is_limited_data: boolean;
  descriptive_summary: string;
} {
  const count = params.points.length;
  const isLimitedData = count === 2;

  if (params.hasMixedUnits) {
    return {
      trend_label: "mixed_units",
      trend_badge_text: "Mixed units — not compared",
      percent_change: null,
      is_limited_data: isLimitedData,
      descriptive_summary: `Mixed units detected (${params.distinctUnits.join(", ")}) across ${count} readings. Values are listed individually without automated trend comparison.`,
    };
  }

  const first = params.points[0];
  const last = params.points[count - 1];
  const unitSuffix = last.unit ? ` ${last.unit}` : "";

  let percentChange: number;
  if (first.value === 0) {
    if (last.value === 0) {
      percentChange = 0;
    } else {
      percentChange = last.value > 0 ? 100 : -100;
    }
  } else {
    percentChange =
      ((last.value - first.value) / Math.abs(first.value)) * 100;
  }

  const roundedPct = Math.round(percentChange * 10) / 10;
  const signedPct = roundedPct > 0 ? `+${roundedPct}%` : `${roundedPct}%`;
  const limitedSuffix = isLimitedData ? " (limited data)" : "";

  let trendLabel: TrendLabel;
  let trendBadgeText: string;
  let descriptiveSummary: string;

  if (Math.abs(percentChange) < TREND_STABLE_THRESHOLD_PERCENT) {
    trendLabel = "stable";
    trendBadgeText = isLimitedData ? "Stable (limited data)" : "Stable";
    descriptiveSummary = `Value remained stable from ${first.value}${unitSuffix} (${first.observed_date}) to ${last.value}${unitSuffix} (${last.observed_date}) (${signedPct} across ${count} readings)${limitedSuffix}.`;
  } else if (last.value > first.value) {
    trendLabel = "increasing";
    trendBadgeText = isLimitedData ? "Increasing (limited data)" : "Increasing";
    descriptiveSummary = `Value rose from ${first.value}${unitSuffix} (${first.observed_date}) to ${last.value}${unitSuffix} (${last.observed_date}) (${signedPct} across ${count} readings)${limitedSuffix}.`;
  } else {
    trendLabel = "decreasing";
    trendBadgeText = isLimitedData ? "Decreasing (limited data)" : "Decreasing";
    descriptiveSummary = `Value fell from ${first.value}${unitSuffix} (${first.observed_date}) to ${last.value}${unitSuffix} (${last.observed_date}) (${signedPct} across ${count} readings)${limitedSuffix}.`;
  }

  return {
    trend_label: trendLabel,
    trend_badge_text: trendBadgeText,
    percent_change: roundedPct,
    is_limited_data: isLimitedData,
    descriptive_summary: descriptiveSummary,
  };
}

function formatAxisNumber(n: number): string {
  if (Math.abs(n) >= 100) {
    return String(Math.round(n));
  }
  if (Math.abs(n) >= 10) {
    return Number(n.toFixed(1)).toString();
  }
  return Number(n.toFixed(2)).toString();
}

export function buildSvgChartData(points: TimelinePoint[]): SvgChartData | null {
  if (points.length < 2) {
    return null;
  }

  const width = 560;
  const height = 215;
  const plotLeft = 58;
  const plotRight = 532;
  const plotTop = 22;
  const plotBottom = 168;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;

  // Determine numeric Y bounds including reference range bounds if present.
  const latestWithRef = [...points]
    .reverse()
    .find((p) => p.reference_low !== null || p.reference_high !== null);
  const refLow = latestWithRef?.reference_low ?? null;
  const refHigh = latestWithRef?.reference_high ?? null;

  const yCandidates = points.map((p) => p.value);
  if (refLow !== null) yCandidates.push(refLow);
  if (refHigh !== null) yCandidates.push(refHigh);

  let minY = Math.min(...yCandidates);
  let maxY = Math.max(...yCandidates);

  if (minY === maxY) {
    const pad = Math.abs(minY) > 0 ? Math.abs(minY) * 0.15 : 1;
    minY -= pad;
    maxY += pad;
  } else {
    const pad = (maxY - minY) * 0.15;
    minY -= pad;
    maxY += pad;
  }

  const scaleY = (val: number): number => {
    const ratio = (val - minY) / (maxY - minY);
    return Math.round((plotBottom - ratio * plotHeight) * 10) / 10;
  };

  // Compute Y axis ticks (4 evenly spaced ticks)
  const yTicks: { y: number; label: string }[] = [];
  for (let i = 0; i <= 3; i += 1) {
    const val = minY + ((maxY - minY) * i) / 3;
    yTicks.push({
      y: scaleY(val),
      label: formatAxisNumber(val),
    });
  }

  // Reference band geometry (shaded band when low and/or high exist)
  let band: SvgChartData["band"] = null;
  if (refLow !== null && refHigh !== null) {
    const topY = scaleY(refHigh);
    const bottomY = scaleY(refLow);
    band = {
      y: topY,
      height: Math.max(2, Math.round((bottomY - topY) * 10) / 10),
      label: `Ref: ${refLow}–${refHigh}`,
    };
  } else if (refLow !== null) {
    const topY = plotTop;
    const bottomY = scaleY(refLow);
    band = {
      y: topY,
      height: Math.max(2, Math.round((bottomY - topY) * 10) / 10),
      label: `Ref: >= ${refLow}`,
    };
  } else if (refHigh !== null) {
    const topY = scaleY(refHigh);
    const bottomY = plotBottom;
    band = {
      y: topY,
      height: Math.max(2, Math.round((bottomY - topY) * 10) / 10),
      label: `Ref: <= ${refHigh}`,
    };
  }

  // Compute X positions: use even chronological slots so duplicate dates remain distinct & readable.
  const svgPoints: SvgChartPoint[] = points.map((p, idx) => {
    const x =
      points.length === 1
        ? plotLeft + plotWidth / 2
        : Math.round((plotLeft + (plotWidth * idx) / (points.length - 1)) * 10) / 10;
    const y = scaleY(p.value);
    const labelY = y - 10 < plotTop + 10 ? y + 16 : y - 10;
    const unitPart = p.unit ? ` ${p.unit}` : "";
    return {
      x,
      y,
      label_x: x,
      label_y: Math.round(labelY * 10) / 10,
      date_label: p.observed_date,
      value_label: `${p.value}`,
      range_status: p.range_status,
      tooltip: `${p.observed_date}: ${p.value}${unitPart} (${p.record_title})`,
    };
  });

  const polylinePoints = svgPoints.map((p) => `${p.x},${p.y}`).join(" ");

  return {
    width,
    height,
    plot_left: plotLeft,
    plot_right: plotRight,
    plot_top: plotTop,
    plot_bottom: plotBottom,
    y_ticks: yTicks,
    band,
    polyline_points: polylinePoints,
    points: svgPoints,
  };
}

/**
 * Build the consent-gated Longitudinal Patient Timeline.
 *
 * Permission model:
 *   - Requires at least `view` permission (via the single entry point getAuthorizedRecords).
 *   - Later AI summary features will require `view_and_analyze`.
 *
 * Security invariant:
 *   - Only observations belonging to records returned by getAuthorizedRecords()
 *     are read. Unauthorized records never enter calculations, counts, or output.
 */
export function buildPatientLongitudinalTimeline(
  doctorUserId: number,
  patientId: number
): PatientTimelineResult {
  const authorizedRecords: AuthorizedRecordView[] = getAuthorizedRecords(
    doctorUserId,
    patientId,
    "view",
    "timeline_retrieval"
  );

  const trendRuleDescription =
    `Compares the earliest and latest authorised readings. Relative changes under ${TREND_STABLE_THRESHOLD_PERCENT}% are labelled "stable"; increases of ${TREND_STABLE_THRESHOLD_PERCENT}% or more are "increasing"; decreases of ${TREND_STABLE_THRESHOLD_PERCENT}% or more are "decreasing". Series with only 2 readings are flagged as "limited data". Mixed units are flagged without automated comparison.`;

  if (authorizedRecords.length === 0) {
    return {
      patient_id: patientId,
      patient_name: null,
      authorized_records: [],
      series: [],
      total_authorized_observations: 0,
      trend_rule_description: trendRuleDescription,
    };
  }

  const recordById = new Map<number, AuthorizedRecordView>();
  for (const rec of authorizedRecords) {
    recordById.set(rec.record_id, rec);
  }

  const authorizedObservations: Observation[] = store.observations.filter(
    (obs) => obs.patient_id === patientId && recordById.has(obs.record_id)
  );

  const grouped = new Map<string, Observation[]>();
  for (const obs of authorizedObservations) {
    const list = grouped.get(obs.name) ?? [];
    list.push(obs);
    grouped.set(obs.name, list);
  }

  const series: LongitudinalSeries[] = [];

  for (const [name, obsList] of grouped.entries()) {
    // Only include observation names appearing in 2 or more distinct authorized records.
    const distinctRecordIds = new Set(obsList.map((o) => o.record_id));
    if (distinctRecordIds.size < 2) {
      continue;
    }

    const sortedPoints: TimelinePoint[] = obsList
      .map((obs) => {
        const rec = recordById.get(obs.record_id)!;
        const observedDate =
          obs.observed_date ||
          rec.record_date ||
          rec.uploaded_at.slice(0, 10);
        return {
          observation_id: obs.observation_id,
          record_id: obs.record_id,
          record_title: rec.record_title,
          hospital_name: rec.hospital_name,
          observed_date: observedDate,
          value: obs.value,
          unit: obs.unit,
          reference_low: obs.reference_low,
          reference_high: obs.reference_high,
          range_status: evaluateRangeStatus(
            obs.value,
            obs.reference_low,
            obs.reference_high
          ),
          source_page: obs.source_page,
          source_snippet: obs.source_snippet,
        };
      })
      .sort(
        (a, b) =>
          a.observed_date.localeCompare(b.observed_date) ||
          a.record_id - b.record_id ||
          a.observation_id - b.observation_id
      );

    // Check for mixed units (case-insensitive normalization)
    const unitBuckets = new Map<string, string>();
    for (const pt of sortedPoints) {
      const normalizedUnit = normalizeUnitForComparison(pt.unit);
      const displayUnit = pt.unit?.trim() || "(no unit)";
      if (!unitBuckets.has(normalizedUnit)) {
        unitBuckets.set(normalizedUnit, displayUnit);
      }
    }
    const distinctUnits = Array.from(unitBuckets.values());
    const hasMixedUnits = unitBuckets.size > 1;

    // Check for duplicate dates
    const seenDates = new Set<string>();
    let hasDuplicateDates = false;
    for (const pt of sortedPoints) {
      if (seenDates.has(pt.observed_date)) {
        hasDuplicateDates = true;
      }
      seenDates.add(pt.observed_date);
    }

    const assessment = computeTrendAssessment({
      points: sortedPoints,
      hasMixedUnits,
      distinctUnits,
    });

    const hasOutOfRange = sortedPoints.some(
      (p) => p.range_status === "low" || p.range_status === "high"
    );

    series.push({
      name,
      display_name: formatDisplayName(name),
      unit_summary: hasMixedUnits
        ? `Mixed (${distinctUnits.join(", ")})`
        : distinctUnits[0] === "(no unit)"
          ? "—"
          : distinctUnits[0],
      has_mixed_units: hasMixedUnits,
      distinct_units: distinctUnits,
      has_duplicate_dates: hasDuplicateDates,
      point_count: sortedPoints.length,
      record_count: distinctRecordIds.size,
      is_limited_data: assessment.is_limited_data,
      trend_label: assessment.trend_label,
      trend_badge_text: assessment.trend_badge_text,
      percent_change: assessment.percent_change,
      descriptive_summary: assessment.descriptive_summary,
      has_out_of_range: hasOutOfRange,
      points: sortedPoints,
      chart: hasMixedUnits ? null : buildSvgChartData(sortedPoints),
    });
  }

  series.sort((a, b) => a.display_name.localeCompare(b.display_name));

  return {
    patient_id: patientId,
    patient_name: authorizedRecords[0].patient_name,
    authorized_records: authorizedRecords.map((r) => ({
      record_id: r.record_id,
      record_title: r.record_title,
      record_type: r.record_type,
      record_date: r.record_date,
      hospital_name: r.hospital_name,
      is_cross_hospital: r.is_cross_hospital,
    })),
    series,
    total_authorized_observations: authorizedObservations.length,
    trend_rule_description: trendRuleDescription,
  };
}
