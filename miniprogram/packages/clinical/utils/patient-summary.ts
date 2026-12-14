import {BODY_VIEWS, bodyViewLabel, ClinicalView} from "../../../types/dermatome";
import type {AnnotationSession} from "../../../types/annotation";
import type {EvaluateResponse} from "../../../types/evaluate";
import {coverageText} from "../../../utils/matching-text";

export interface ViewBreakdown {
  readonly view: ClinicalView;
  readonly label: string;
  readonly coverageRatio: number;
  readonly ratioText: string;
}

export interface PatientDermatomeItem {
  readonly key: string;
  readonly label: string;
  readonly displayName: string;
  readonly side: "left" | "right" | "unspecified";
  readonly sideText: string;
  readonly fullName: string;
  readonly hitViewCount: number;
  readonly maxCoverageRatio: number;
  readonly viewBreakdowns: readonly ViewBreakdown[];
}

export interface AnnotatedViewSummary {
  readonly view: ClinicalView;
  readonly label: string;
  readonly lesionCount: number;
}

export interface PatientDermatomeSummary {
  readonly annotatedViews: readonly AnnotatedViewSummary[];
  readonly isMultiView: boolean;
  readonly viewsSummaryText: string;
  readonly dermatomes: readonly PatientDermatomeItem[];
}

function normalizeSide(side: string): "left" | "right" | "unspecified" {
  return side === "left" || side === "right" ? side : "unspecified";
}

function sideLabel(side: "left" | "right" | "unspecified"): string {
  return side === "left" ? "左侧" : side === "right" ? "右侧" : "未指定";
}

function shortViewLabel(view: ClinicalView): string {
  if (view === "front") return "正面";
  if (view === "back") return "背面";
  if (view === "left_lateral_torso") return "左侧面";
  return "右侧面";
}

/**
 * 汇总全患者跨视面受累皮节。
 * 严格遵循临床口径：正/背面与左右侧面属于不同投影平面、面积分母不同，
 * 严禁把不同平面的占比百分比直接相加；按 (partition_type, label, side) 归并并保留各视面明细。
 */
export function buildPatientSummary(
  session: AnnotationSession | null,
  wholeResponse: EvaluateResponse | null | undefined,
  lateralResponse: EvaluateResponse | null | undefined,
): PatientDermatomeSummary {
  const annotatedViews: AnnotatedViewSummary[] = session
    ? BODY_VIEWS
        .filter((view) => (session.views[view]?.completed.length || 0) > 0)
        .map((view) => ({
          view,
          label: bodyViewLabel(view),
          lesionCount: session.views[view].completed.length,
        }))
    : [];

  const responses: EvaluateResponse[] = [];
  if (wholeResponse) responses.push(wholeResponse);
  if (lateralResponse && lateralResponse !== wholeResponse) responses.push(lateralResponse);

  const grouped = new Map<
    string,
    {
      label: string;
      displayName: string;
      side: "left" | "right" | "unspecified";
      byView: Map<ClinicalView, number>;
    }
  >();

  for (const response of responses) {
    for (const viewCoverage of response.views || []) {
      const view = viewCoverage.view as ClinicalView;
      if (!BODY_VIEWS.includes(view)) continue;
      for (const candidate of viewCoverage.candidates || []) {
        const side = normalizeSide(candidate.side);
        const key = `${candidate.partition_type}:${candidate.label}:${side}`;
        let entry = grouped.get(key);
        if (!entry) {
          entry = {
            label: candidate.label,
            displayName: candidate.display_name || candidate.label,
            side,
            byView: new Map<ClinicalView, number>(),
          };
          grouped.set(key, entry);
        }
        const prev = entry.byView.get(view) ?? 0;
        if (candidate.lesion_coverage_ratio > prev) {
          entry.byView.set(view, candidate.lesion_coverage_ratio);
        }
      }
    }
  }

  const dermatomes: PatientDermatomeItem[] = [...grouped.entries()]
    .map(([key, entry]) => {
      const viewBreakdowns: ViewBreakdown[] = BODY_VIEWS
        .filter((view) => entry.byView.has(view))
        .map((view) => {
          const ratio = entry.byView.get(view)!;
          return {
            view,
            label: shortViewLabel(view),
            coverageRatio: ratio,
            ratioText: coverageText(ratio),
          };
        });
      const maxCoverageRatio = viewBreakdowns.reduce(
        (max, item) => (item.coverageRatio > max ? item.coverageRatio : max),
        0,
      );
      const sText = sideLabel(entry.side);
      const name = entry.displayName || entry.label;
      return {
        key,
        label: entry.label,
        displayName: name,
        side: entry.side,
        sideText: sText,
        fullName: entry.side === "unspecified" ? name : `${sText} ${name}`,
        hitViewCount: viewBreakdowns.length,
        maxCoverageRatio,
        viewBreakdowns,
      };
    })
    .sort((a, b) => {
      // 占比最高的皮节必须排在最前：跨视面命中数只作为同占比时的次级排序，
      // 否则多面命中的低占比项会把单面高占比项（如侧面 T9 21.34%）挤到列表下方。
      if (Math.abs(b.maxCoverageRatio - a.maxCoverageRatio) > 1e-9) {
        return b.maxCoverageRatio - a.maxCoverageRatio;
      }
      if (b.hitViewCount !== a.hitViewCount) return b.hitViewCount - a.hitViewCount;
      return a.label.localeCompare(b.label) || a.side.localeCompare(b.side);
    });

  return {
    annotatedViews,
    isMultiView: annotatedViews.length > 1,
    viewsSummaryText: annotatedViews.map((v) => shortViewLabel(v.view)).join(" + "),
    dermatomes,
  };
}
