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
  ctx.font="10px sans-serif";
  ctx.textBaseline="bottom";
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
    const [x,y]=guide.points[0];
    ctx.fillStyle="#52646f";
    ctx.fillText(label,Math.max(2,Math.min(v.viewportWidth-ctx.measureText(label).width-2,v.offsetX+x*w+4)),v.offsetY+y*h-3);
   }
  }
 }finally{ctx.restore();}
}
