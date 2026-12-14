import type {LateralView} from "./dermatome";

export interface VisualGuide {
  readonly id: string;
  readonly style: "extension" | "landmark";
  readonly points: readonly (readonly [number,number])[];
}
export type LateralGuides = Readonly<Record<LateralView, readonly VisualGuide[]>>;
export interface LateralMetadata {
  readonly pendingReview: boolean;
  readonly guides: LateralGuides;
  readonly body_y_mapping: {readonly scale:number; readonly offset:number};
  readonly surface_scale: number;
  readonly cross_view_alignment: {
    readonly front: {readonly mode:"body_y_mapping"; readonly description:string};
    readonly back: {readonly mode:"dermatome_id"; readonly description:string};
  };
}
