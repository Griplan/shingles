import { AnnotationSession, CompletedPolygon } from "../types/annotation";
import { BodyModelConfig, BodyView, ViewportTransform } from "../types/dermatome";

export interface HeightReferenceBand {
  readonly id: string;
  readonly minY: number;
  readonly maxY: number;
  readonly sourceView: BodyView;
}

export interface CrossViewGuide {
  readonly sessionId: string;
  readonly targetView: BodyView;
  readonly sourceView: BodyView;
  readonly bands: readonly HeightReferenceBand[];
  readonly offsetY: number;
}

type Canvas2D = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D;

let activeGuide: CrossViewGuide | null = null;

function clamp01(value: number): number {
  return Math.max(0.01, Math.min(0.99, value));
}

function readPointY(pt: unknown): number {
  if (!pt) return NaN;
  if (typeof pt === "object" && "y" in (pt as Record<string, unknown>)) {
    return Number((pt as { y: unknown }).y);
  }
  if (Array.isArray(pt) && pt.length >= 2) {
    return Number(pt[1]);
  }
  return NaN;
}

function polygonYRange(polygon: CompletedPolygon): { minY: number; maxY: number } | null {
  let minY = Infinity;
  let maxY = -Infinity;
  const pushY = (y: number) => {
    if (!Number.isFinite(y)) return;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  if (polygon.geometry?.coordinates?.length) {
    for (const part of polygon.geometry.coordinates) {
      if (!Array.isArray(part) || !part.length) continue;
      const outer = part[0];
      if (!Array.isArray(outer)) continue;
      for (const pt of outer) pushY(readPointY(pt));
    }
  }
  if (!Number.isFinite(minY) && polygon.ring?.length) {
    for (const pt of polygon.ring) pushY(readPointY(pt));
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY) || maxY <= minY) return null;
  return { minY: clamp01(minY), maxY: clamp01(maxY) };
}

/**
 * 提取对侧面（正面↔背面）所有已确认标注的归一化垂直高度区间。
 * 兼容 AI 放置多边形（BodyMultiPolygon 对象点 {x,y}）与手动多边形（ring）。
 */
export function extractOppositeHeightBands(
  session: AnnotationSession | null,
  currentView: BodyView,
  offsetY = 0,
): HeightReferenceBand[] {
  if (!session) return [];
  const sourceView: BodyView = currentView === "front" ? "back" : "front";
  const completed = session.views[sourceView]?.completed || [];
  const shift = Number.isFinite(offsetY) ? offsetY : 0;
  const bands: HeightReferenceBand[] = [];
  for (const polygon of completed) {
    const range = polygonYRange(polygon);
    if (!range) continue;
    const minY = clamp01(range.minY + shift);
    const maxY = clamp01(range.maxY + shift);
    if (maxY <= minY) continue;
    bands.push({ id: polygon.id, minY, maxY, sourceView });
  }
  return bands;
}

export function shiftHeightBands(
  bands: readonly HeightReferenceBand[],
  offsetY: number,
): HeightReferenceBand[] {
  const shift = Number.isFinite(offsetY) ? offsetY : 0;
  const result: HeightReferenceBand[] = [];
  for (const b of bands) {
    if (!Number.isFinite(b.minY) || !Number.isFinite(b.maxY)) continue;
    const minY = clamp01(b.minY + shift);
    const maxY = clamp01(b.maxY + shift);
    if (maxY <= minY) continue;
    result.push({ ...b, minY, maxY });
  }
  return result;
}

/** 持久化已确认的跨面引导线（跨 ai-annotate / placement / annotate 页面不丢失）。 */
export function setCrossViewGuide(guide: CrossViewGuide): void {
  activeGuide = {
    sessionId: guide.sessionId,
    targetView: guide.targetView,
    sourceView: guide.sourceView,
    offsetY: Number.isFinite(guide.offsetY) ? guide.offsetY : 0,
    bands: guide.bands
      .filter((b) => Number.isFinite(b.minY) && Number.isFinite(b.maxY) && b.maxY > b.minY)
      .map((b) => ({ ...b })),
  };
}

export function getCrossViewGuide(
  sessionId: string | null | undefined,
  targetView: BodyView,
): CrossViewGuide | null {
  if (!activeGuide || !sessionId) return null;
  if (activeGuide.sessionId !== sessionId || activeGuide.targetView !== targetView) return null;
  return activeGuide.bands.length ? activeGuide : null;
}

export function clearCrossViewGuide(targetView?: BodyView): void {
  if (!targetView || activeGuide?.targetView === targetView) {
    activeGuide = null;
  }
}

/**
 * 在人体底图之上、病灶层之下绘制淡蓝色跨面高度参考带。
 * 全程做有限数校验与独立 try/catch + save/restore，绝不因异常影响画布拖拽与缩放。
 */
export function drawHeightReferenceBands(
  ctx: Canvas2D,
  viewport: ViewportTransform | null | undefined,
  model: BodyModelConfig | null | undefined,
  bands: readonly HeightReferenceBand[] | null | undefined,
): void {
  if (!ctx || !viewport || !model || !Array.isArray(bands) || !bands.length) return;
  if (
    !Number.isFinite(viewport.offsetX) ||
    !Number.isFinite(viewport.offsetY) ||
    !Number.isFinite(viewport.scale) ||
    !Number.isFinite(viewport.viewportWidth) ||
    !Number.isFinite(viewport.viewportHeight) ||
    viewport.scale <= 0
  ) {
    return;
  }

  const xLeft = Math.max(0, viewport.offsetX);
  const xRight = Math.min(viewport.viewportWidth, viewport.offsetX + model.logicalWidth * viewport.scale);
  const bandWidth = xRight - xLeft;
  if (!Number.isFinite(bandWidth) || bandWidth <= 8) return;

  ctx.save();
  try {
    ctx.font = "500 10px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "right";

    bands.forEach((band, index) => {
      if (!band || !Number.isFinite(band.minY) || !Number.isFinite(band.maxY) || band.maxY <= band.minY) {
        return;
      }
      const yTop = viewport.offsetY + band.minY * model.logicalHeight * viewport.scale;
      const yBottom = viewport.offsetY + band.maxY * model.logicalHeight * viewport.scale;
      const rawHeight = yBottom - yTop;
      if (
        !Number.isFinite(yTop) ||
        !Number.isFinite(yBottom) ||
        yBottom < 0 ||
        yTop > viewport.viewportHeight ||
        rawHeight <= 0
      ) {
        return;
      }

      // 清晰柔和的淡蓝色半透水平引导带
      ctx.fillStyle = "rgba(22, 93, 255, 0.08)";
      ctx.fillRect(xLeft, yTop, bandWidth, rawHeight);

      // 上下两条 1px 钴蓝虚线边界
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "rgba(22, 93, 255, 0.55)";
      ctx.lineWidth = 1;
      ctx.moveTo(xLeft, yTop);
      ctx.lineTo(xRight, yTop);
      ctx.moveTo(xLeft, yBottom);
      ctx.lineTo(xRight, yBottom);
      ctx.stroke();
      ctx.setLineDash([]);

      // 简洁微标
      const label = `${band.sourceView === "front" ? "正面" : "背面"}高度参考${bands.length > 1 ? ` ${index + 1}` : ""}`;
      ctx.fillStyle = "rgba(22, 93, 255, 0.78)";
      if (rawHeight >= 18) {
        ctx.textBaseline = "top";
        ctx.fillText(label, xRight - 6, yTop + 3);
      } else {
        ctx.textBaseline = "bottom";
        ctx.fillText(label, xRight - 6, Math.max(12, yTop - 2));
      }
    });
  } catch {
    // 辅助参考线绘制异常必须吞掉，绝不可中断病灶渲染与触摸交互
  } finally {
    ctx.restore();
  }
}
