import type {ViewportTransform} from "../../types/dermatome";
import type {VisualGuide} from "../../types/visual-guides";
import type {BodyContext} from "./render";

const LANDMARKS:Readonly<Record<string,string>>={
 nipple_line:"胸部前缘",umbilicus_level:"脐水平",iliac_crest_waist:"髂嵴／腰线",
};

/** Guide points may extend outside the skin. Project directly into CSS pixels for drawing only. */
export function drawVisualGuides(ctx:BodyContext,v:ViewportTransform,guides:readonly VisualGuide[]=[]):void {
 if(!guides.length)return;
 const w=v.logicalWidth*v.scale,h=v.logicalHeight*v.scale;
 ctx.save();
 try {
  ctx.lineWidth=1;
  ctx.font="9px sans-serif";
  ctx.textBaseline="middle";
  for(const guide of guides){
   const landmark=guide.style==="landmark";
   ctx.strokeStyle=landmark?"#6b7880":"#88949b";
   ctx.setLineDash(landmark?[3,3]:[5,4]);
   ctx.beginPath();
   guide.points.forEach(([x,y],index)=>{
    const px=v.offsetX+x*w,py=v.offsetY+y*h;
    if(index===0)ctx.moveTo(px,py);else ctx.lineTo(px,py);
   });
   ctx.stroke();
   const label=landmark && LANDMARKS[guide.id];
   if(label){
    // Landmark ticks start on the skin edge and run outward. Put the label past
    // the outer end of the tick (clamped inside the canvas) so it never sits on
    // the torso or on the lesion polygon.
    const first=guide.points[0],last=guide.points[guide.points.length-1];
    const outward=last[0]<first[0]?-1:1,width=ctx.measureText(label).width;
    const endX=v.offsetX+last[0]*w,y=v.offsetY+last[1]*h;
    const left=outward<0?endX-3-width:endX+3;
    ctx.fillStyle="rgba(82,100,111,0.72)";
    ctx.fillText(label,Math.max(2,Math.min(v.viewportWidth-width-2,left)),y);
   }
  }
 }finally{ctx.restore();}
}
