/** Temporal camera evidence from two settled, on-device frames.
 *
 * A static neural network cannot tell a newly arrived, occluded shaft from an
 * older one. Comparing the camera's previous settled image to the new one is
 * independent evidence. This is an ORIGINAL small image-difference detector;
 * no other project's code or models are bundled. It only proposes an
 * approximate tip when the physical point is not fully visible.
 *
 * Images remain inside the scoring iframe. No recording, telemetry, upload,
 * server-side CV, or extra network requests are performed.
 */
export const TEMPORAL_SIZE=256;
export const TEMPORAL_POLL_MS=100;
const MIN_COMPONENT=16;
const MAX_CHANGE_FRACTION=0.115;
const MIN_LENGTH=17;
const MAX_WIDTH=24;
export interface TemporalFrame {
  width:number;
  height:number;
  data:Uint8Array;
}
export interface TemporalGuess {
  x:number; y:number; // normalized CENTER-SQUARE image coordinate
  confidence:number; // shape quality, not calibrated model probability
  length:number; area:number; changeFraction:number;
  obscured:boolean;
  /** Unit direction from the flight toward the narrow front end. */
  axis?:{x:number;y:number;ratio:number};
  hiddenRange?:{startX:number;startY:number;endX:number;endY:number};
  recordedBefore?:number;
}
function median(values:number[]):number {
  if(!values.length)return 0;
  values.sort((a,b)=>a-b);
  return values[values.length>>1];
}
/**
 * Local color registration for nearly stationary cameras. A subpixel
 * translation or exposure shift changes every printed wire, but its color
 * can still be found within a three-pixel neighborhood. A new flight is
 * not present in that neighborhood. Use only after substantial raw mismatch,
 * preserving the original sensitive comparison on genuinely stable frames.
 * Output is directional: pixels in AFTER absent in BEFORE.
 */
export function localColorResidual(before:TemporalFrame,after:TemporalFrame,
  roi:Uint8Array|null=null,threshold=26,radius=3,shadowAware=false):{bin:Uint8Array;fraction:number;largest:number} {
  const w=before.width,h=before.height,n=w*h,a=before.data,b=after.data;
  const bin=new Uint8Array(n);
  if(w!==after.width||h!==after.height||a.length!==n*4||b.length!==n*4)
    return {bin,fraction:1,largest:n};
  if(roi?.length!==n)roi=null;
  const rs:number[]=[],gs:number[]=[],bs:number[]=[];
  for(let i=0;i<n;i+=29){if(roi&&!roi[i])continue;const k=i*4;
    rs.push(b[k]-a[k]);gs.push(b[k+1]-a[k+1]);bs.push(b[k+2]-a[k+2]);}
  const ro=median(rs),go=median(gs),bo=median(bs);
  if(Math.max(Math.abs(ro),Math.abs(go),Math.abs(bo))>45)
    return {bin:bin.fill(1),fraction:1,largest:n};
  // Estimate sensor/compression noise from the same dark pixels, rather
  // than applying a global threshold measured mostly on the cream beds.
  const darkNoise:number[]=[];
  if(shadowAware)for(let i=0;i<n;i+=17){
    if(roi&&!roi[i])continue;
    const k=i*4;
    if(Math.max(a[k],a[k+1],a[k+2])>85)continue;
    darkNoise.push(Math.max(Math.abs(b[k]-a[k]-ro),Math.abs(b[k+1]-a[k+1]-go),Math.abs(b[k+2]-a[k+2]-bo)));
  }
  const darkFloor=Math.max(10,median(darkNoise)*3+5);
  let changed=0,total=0;
  for(let i=0;i<n;i++){
    if(roi&&!roi[i])continue;total++;
    const k=i*4,r=b[k]-ro,g=b[k+1]-go,bl=b[k+2]-bo;
    const dark=shadowAware && Math.max(a[k],a[k+1],a[k+2],r,g,bl)<=95;
    const limit=dark?Math.min(threshold,Math.max(darkFloor,threshold*.43)):threshold;
    const magnitude=Math.max(Math.abs(r-a[k]),Math.abs(g-a[k+1]),Math.abs(bl-a[k+2]));
    if(magnitude<=limit)continue;
    const x=i%w,y=Math.floor(i/w);
    // A faint dark change must also introduce a local edge. A uniform
    // exposure drift or broad shadow is not a new shaft. Preserve the
    // normal high-contrast path exactly, including on cream sectors.
    if(dark&&magnitude<=threshold){
      let edge=0;
      for(const d of [-2,2,-2*w,2*w]){
        const j=i+d;if(j<0||j>=n||Math.abs(j%w-x)>2)continue;
        const q=j*4;
        edge=Math.max(edge,Math.abs((b[k]-b[q])-(a[k]-a[q])),
          Math.abs((b[k+1]-b[q+1])-(a[k+1]-a[q+1])),
          Math.abs((b[k+2]-b[q+2])-(a[k+2]-a[q+2])));
      }
      if(edge<limit)continue;
    }
    let found=false;
    for(let yy=Math.max(0,y-radius);yy<=Math.min(h-1,y+radius)&&!found;yy++)
      for(let xx=Math.max(0,x-radius);xx<=Math.min(w-1,x+radius);xx++){
        const j=(yy*w+xx)*4;
        if(Math.max(Math.abs(r-a[j]),Math.abs(g-a[j+1]),Math.abs(bl-a[j+2]))<=limit){
          found=true;break;
        }
      }
    if(!found){bin[i]=1;changed++;}
  }
  // Preserve exactly the existing 8-connected, MIN_COMPONENT-filtered
  // result. Do not allocate arrays of all the pixels in every component
  // just to find the size of the largest one. Most quiet frames have too
  // few changed pixels to contain a qualifying component at all.
  const largest=changed<MIN_COMPONENT?0:largestResidualComponent(bin,w,h,changed);
  return {bin,fraction:total?changed/total:1,largest};
}

/** The residual mask is immutable for callers; use a separate visited
 * copy and a bounded integer work stack. Equivalent to components(...),
 * including its 16-pixel floor, without retaining any component lists. */
function largestResidualComponent(mask:Uint8Array,w:number,h:number,changed:number):number {
  const remaining=mask.slice(),stack=new Int32Array(changed);
  let largest=0;
  for(let i=0;i<remaining.length;i++){
    if(!remaining[i])continue;
    let top=0,size=0;
    remaining[i]=0;stack[top++]=i;
    while(top){
      const p=stack[--top],x=p%w,y=Math.floor(p/w);size++;
      for(let yy=Math.max(0,y-1);yy<=Math.min(h-1,y+1);yy++)
        for(let xx=Math.max(0,x-1);xx<=Math.min(w-1,x+1);xx++){
          const k=yy*w+xx;
          if(remaining[k]){remaining[k]=0;stack[top++]=k;}
        }
    }
    largest=Math.max(largest,size);
  }
  return largest>=MIN_COMPONENT?largest:0;
}

/** Distinguish new colored flights from similar-luminance board segments,
 * compensate auto-exposure separately in RGB, and reject broad cast shadows.
 */
function delta(before:TemporalFrame,after:TemporalFrame,roi:Uint8Array|null=null,minThreshold=14) {
  const a=before.data,b=after.data,n=before.width*before.height;
  const rs:number[]=[],gs:number[]=[],bs:number[]=[];
  for(let i=0;i<n;i+=29){
    if(roi&&!roi[i])continue;
    const k=i*4;rs.push(b[k]-a[k]);
    gs.push(b[k+1]-a[k+1]);bs.push(b[k+2]-a[k+2]);
  }
  const ro=median(rs),go=median(gs),bo=median(bs);
  const noise:number[]=[];
  for(let i=0;i<n;i+=43){
    if(roi&&!roi[i])continue;
    const k=i*4;
    noise.push(Math.max(
      Math.abs(b[k]-a[k]-ro),
      Math.abs(b[k+1]-a[k+1]-go),
      Math.abs(b[k+2]-a[k+2]-bo)));
  }
  const threshold=Math.max(minThreshold,median(noise)*3+7);
  const bin=new Uint8Array(n);
  let changed=0;
  for(let i=0;i<n;i++){
    if(roi&&!roi[i])continue;
    const k=i*4;
    const oldR=a[k],oldG=a[k+1],oldB=a[k+2];
    const newR=b[k]-ro,newG=b[k+1]-go,newB=b[k+2]-bo;
    const difference=Math.max(
      Math.abs(newR-oldR),Math.abs(newG-oldG),Math.abs(newB-oldB));
    if(difference<=threshold)continue;
    // A broad common darkening with little hue shift is a cast shadow,
    // not a newly arrived shaft. Keep changes that actually alter color.
    const oldSum=oldR+oldG+oldB,newSum=newR+newG+newB;
    if(oldSum>120 && newR<oldR && newG<oldG && newB<oldB){
      const kShadow=newSum/oldSum;
      // Narrow dark steel shafts are often achromatic too. Preserve their
      // pixels; reject broad shadows by connected shape instead.
      if(kShadow>0.90 && kShadow<1){
        const hueError=Math.max(
          Math.abs(newR-oldR*kShadow),
          Math.abs(newG-oldG*kShadow),
          Math.abs(newB-oldB*kShadow));
        if(hueError<14)continue;
      }
    }
    bin[i]=1;changed++;
  }
  if(changed/n>0.015){
    const residual=localColorResidual(before,after,roi,26);
    return {bin:residual.bin,fraction:residual.fraction,compensated:true};
  }
  return {bin,fraction:changed/n,compensated:false};
}
function components(mask:Uint8Array,w:number,h:number,minSize=MIN_COMPONENT):number[][] {
  const seen=new Uint8Array(mask.length),stack:number[]=[],out:number[][]=[];
  for(let index=0;index<mask.length;index++){
    if(!mask[index]||seen[index])continue;
    const pts:number[]=[];stack.push(index);seen[index]=1;
    while(stack.length){
      const p=stack.pop()!;
      pts.push(p);
      const x=p%w,y=Math.floor(p/w);
      for(let dy=-1;dy<=1;dy++){
        for(let dx=-1;dx<=1;dx++){
          if(dx===0&&dy===0)continue;
          const xx=x+dx,yy=y+dy;
          if(xx<0||xx>=w||yy<0||yy>=h)continue;
          const at=yy*w+xx;
          if(mask[at]&&!seen[at]){seen[at]=1;stack.push(at);}
        }
      }
    }
    if(pts.length>=minSize)out.push(pts);
  }
  return out;
}
function fitShape(pts:number[],w:number,h:number,changeFraction:number,fragmented=false):TemporalGuess|null {
  const n=pts.length;
  if(n<MIN_COMPONENT)return null;
  let cx=0,cy=0;
  for(const p of pts){cx+=p%w;cy+=Math.floor(p/w);}
  cx/=n;cy/=n;
  let xx=0,yy=0,xy=0;
  for(const p of pts){
    const dx=p%w-cx,dy=Math.floor(p/w)-cy;
    xx+=dx*dx;yy+=dy*dy;xy+=dx*dy;
  }
  xx/=n;yy/=n;xy/=n;
  const theta=0.5*Math.atan2(2*xy,xx-yy);
  const ux=Math.cos(theta),uy=Math.sin(theta);
  const trace=xx+yy,disc=Math.sqrt(Math.max(0,(xx-yy)**2+4*xy*xy));
  const major=(trace+disc)/2,minor=Math.max(0.25,(trace-disc)/2);
  const elongation=major/minor;
  if(elongation<(fragmented?2.8:3.1))return null;
  let near=Infinity,far=-Infinity,minPerp=Infinity,maxPerp=-Infinity;
  const proj:number[]=[],perp:number[]=[];
  for(const p of pts){
    const dx=p%w-cx,dy=Math.floor(p/w)-cy;
    const along=dx*ux+dy*uy,across=-dx*uy+dy*ux;
    proj.push(along);perp.push(across);
    if(along<near)near=along;
    if(along>far)far=along;
    if(across<minPerp)minPerp=across;
    if(across>maxPerp)maxPerp=across;
  }
  const length=far-near,width=maxPerp-minPerp;
  if(length<MIN_LENGTH||width>MAX_WIDTH||width>length*(fragmented ? .65 : .5))return null;
  const band=Math.max(3,length*0.17);
  let nearCount=0,farCount=0,nearSum=0,farSum=0;
  for(let i=0;i<proj.length;i++){
    if(proj[i]<near+band){nearCount++;nearSum+=perp[i];}
    if(proj[i]>far-band){farCount++;farSum+=perp[i];}
  }
  if(!nearCount||!farCount)return null;
  // Usually the flight is broader than the shaft. Select the thinner tail
  // of the changed silhouette as the point. If ambiguous, mark tentative.
  const nearTip=nearCount<=farCount;
  const ratio=Math.max(nearCount,farCount)/Math.max(1,Math.min(nearCount,farCount));
  const t=nearTip?near:far;
  const other=nearTip?nearSum/nearCount:farSum/farCount;
  const px=cx+t*ux-other*uy;
  const py=cy+t*uy+other*ux;
  if(px<1||px>=w-1||py<1||py>=h-1)return null;
  const confidence=Math.min(0.94,
    0.28 +Math.min(0.31,Math.log2(elongation)*0.095)
    +Math.min(0.23,Math.log2(ratio)*0.17)
    +Math.min(0.12,length/500));
  return {x:px/w,y:py/h,confidence,length,area:n,changeFraction,obscured:ratio<1.5,
    axis:{x:nearTip?-ux:ux,y:nearTip?-uy:uy,ratio}};
}
/** Reject global motion and hands, prefer thin elongated new darts. */
export function detectTemporalDart(before:TemporalFrame,after:TemporalFrame,
  accept?:(x:number,y:number)=>boolean,region:Uint8Array|null=null):TemporalGuess|null {
  if(before.width!==after.width||before.height!==after.height ||
     before.data.length!==before.width*before.height*4 ||
     after.data.length!==after.width*after.height*4)return null;
  return detectFromDelta(before,delta(before,after,region?.length===before.width*before.height?region:null),accept);
}
function detectFromDelta(before:TemporalFrame,d:ReturnType<typeof delta>,
  accept?:(x:number,y:number)=>boolean):TemporalGuess|null {
  if(d.fraction>MAX_CHANGE_FRACTION||d.fraction<0.00015)return null;
  const parts=components(d.bin,before.width,before.height);
  let best:TemporalGuess|null=null;
  for(const part of parts){
    const candidate=fitShape(part,before.width,before.height,d.fraction);
    if(!candidate || (accept && !accept(candidate.x,candidate.y)))continue;
    if(!best || candidate.area*candidate.confidence > best.area*best.confidence)
      best=candidate;
  }
  return best;
}
/** Extend the shaft ONLY into a region already occupied before this throw.
 * A broad flight identifies direction; the previous empty board distinguishes
 * an existing dart from the printed wires. Do not guess an arbitrary length.
 * The entire hidden interval remains available for uncertainty-aware scoring.
 */
export function extrapolateOccludedTip(guess:TemporalGuess,before:TemporalFrame,
  empty:TemporalFrame|null):TemporalGuess {
  const axis=guess.axis;
  if(!empty||!axis||axis.ratio<1.35||guess.length<17||guess.confidence<.60||
     empty.width!==before.width||empty.height!==before.height||
     empty.data.length!==before.data.length)return guess;
  const w=before.width,h=before.height;
  const foreground=delta(empty,before);
  if(foreground.fraction>.115)return guess;
  const x=guess.x*w,y=guess.y*h;
  const occupied=(d:number)=>{
    for(let lateral=-1;lateral<=1;lateral++){
      const xx=Math.round(x+axis.x*d-axis.y*lateral);
      const yy=Math.round(y+axis.y*d+axis.x*lateral);
      if(xx>=0&&xx<w&&yy>=0&&yy<h&&foreground.bin[yy*w+xx])return true;
    }
    return false;
  };
  let first=-1,last=-1;
  for(let d=0;d<=24;d++){
    if(occupied(d)){if(first<0)first=d;last=d;}
    else if(first>=0&&d-last>=2)break;
    else if(first<0&&d>=5)break;
  }
  if(first<0||first>5||last-first<1||last>=23)return guess;
  const end=last+2;
  const endX=(x+axis.x*end)/w,endY=(y+axis.y*end)/h;
  if(endX<=0||endX>=1||endY<=0||endY>=1)return guess;
  return {...guess,x:(guess.x+endX)/2,y:(guess.y+endY)/2,obscured:true,
    hiddenRange:{startX:guess.x,startY:guess.y,endX,endY}};
}
export class TemporalDartTracker {
  private baseline:TemporalFrame|null=null;
  private prior:TemporalFrame|null=null;
  private quiet=0;
  private lastDecision=0;
  private baselineCount=0;
  private region:Uint8Array|null=null;
  setRegion(region:Uint8Array|null):void {this.region=region;}
  prime(frame:TemporalFrame,recordedDarts=0):void {
    this.baseline=frame;this.prior=frame;this.quiet=0;
    this.lastDecision=0;this.baselineCount=recordedDarts;
  }
  reset():void {this.region=null;this.baseline=null;this.prior=null;this.quiet=0;this.lastDecision=0;this.baselineCount=0;}
  observe(frame:TemporalFrame,now:number,
    accept?:(x:number,y:number)=>boolean,recordedDarts=0,empty:TemporalFrame|null=null):TemporalGuess|null {
    if(!Number.isFinite(now)||now<=0)return null;
    if(!this.baseline){this.baseline=frame;this.prior=frame;this.baselineCount=recordedDarts;return null;}
    if(!this.prior){this.prior=frame;return null;}
    if(this.prior.width!==frame.width||this.prior.height!==frame.height||
       frame.data.length!==frame.width*frame.height*4){this.reset();return null;}
    const region=this.region?.length===frame.width*frame.height?this.region:null;
    // Motion settling should not depend on wall activity, nor small changes
    // from iPhone auto-exposure and video compression. The actual shaft
    // extraction below retains the more sensitive threshold.
    const moving=delta(this.prior,frame,region,26);
    const motion=moving.fraction;
    // Compression noise and minor flicker are often scattered across the
    // board. A coherent moving component, not ten arbitrary pixels, is
    // what should prevent a settled throw from being evaluated.
    const coherentMotion=motion>0.025 || (motion>0.00015 &&
      components(moving.bin,frame.width,frame.height).some(p=>p.length>=(moving.compensated?26:16)));
    // Even a narrow new shaft changes much less than 1% of 256px pixels.
    // 1.2% incorrectly marked the actual arrival as a quiet frame.
    this.quiet=coherentMotion?0:this.quiet+1;
    this.prior=frame;
    if(this.quiet<2||now-this.lastDecision<500)return null;
    if(this.baseline.width!==frame.width||this.baseline.height!==frame.height||
       frame.data.length!==frame.width*frame.height*4){this.reset();return null;}
    // Reuse the baseline difference for shape extraction rather than doing
    // a second full RGB comparison on the same pair. A short exposed shaft
    // may change fewer than 46 pixels when a nearby dart hides the rest.
    const change=delta(this.baseline,frame,region);
    const diff=change.fraction;
    if(diff<0.00025){this.baselineCount=recordedDarts;return null;}
    // A hand covering much of the board is not a throw, and must not
    // become a new baseline. Wait until the hand exits.
    if(diff>MAX_CHANGE_FRACTION)return null;
    const raw=detectFromDelta(this.baseline,change,accept);
    const guess=raw?{...extrapolateOccludedTip(raw,this.baseline,empty),recordedBefore:this.baselineCount}:null;
    // A missed segmentation is NOT a new baseline. Keep the original
    // pre-impact photo so subsequent settled frames can recover a weak shaft.
    if(!guess){
      if(recordedDarts!==this.baselineCount){this.baseline=frame;this.baselineCount=recordedDarts;}
      return null;
    }
    this.lastDecision=now;
    this.baseline=frame;
    this.baselineCount=recordedDarts;
    return guess;
  }
}
export function readTemporalCamera(
  video:HTMLVideoElement|null, canvas:HTMLCanvasElement,size=TEMPORAL_SIZE
):TemporalFrame|null {
  if(!video||video.readyState<2||!video.videoWidth||!video.videoHeight)return null;
  if(canvas.width!==size)canvas.width=size;
  if(canvas.height!==size)canvas.height=size;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if(!ctx)return null;
  try{
    const side=Math.min(video.videoWidth,video.videoHeight);
    ctx.drawImage(video,(video.videoWidth-side)/2,
      (video.videoHeight-side)/2,side,side,0,0,size,size);
    return {width:size,height:size,
      data:new Uint8Array(ctx.getImageData(0,0,size,size).data)};
  }catch{return null;}
}

/**
 * Persistent directional foreground: the shaft and flight often form TWO
 * disconnected patches in real photos. Joining nearby fragments before
 * fitting their common axis recovers those darts without treating a broad
 * shadow or exposed board behind a removed dart as a new object.
 * Always compare with the last SERVER-ACKNOWLEDGED scene and independently
 * with the empty board. The reference is not consumed by a failed guess.
 */
type ForegroundSample={bin:Uint8Array;fraction:number;n:number;at:number};
function fragmentedMask(before:TemporalFrame,after:TemporalFrame,empty:TemporalFrame,
  region:Uint8Array|null,now=0):ForegroundSample|null {
  if(before.width!==after.width||before.height!==after.height||
     empty.width!==after.width||empty.height!==after.height||
     before.data.length!==after.data.length||empty.data.length!==after.data.length)return null;
  const added=localColorResidual(before,after,region,26,2,true);
  if(added.fraction>.045||added.fraction<.00015)return null;
  const occupied=before===empty?added:localColorResidual(empty,after,region,26,2,true);
  if(occupied.fraction>.085)return null;
  const mask=added.bin;
  let n=0;
  for(let i=0;i<mask.length;i++){if(!occupied.bin[i])mask[i]=0;n+=mask[i];}
  return n>=12?{bin:mask,fraction:added.fraction,n,at:now}:null;
}
function fitFragmentedMask(before:TemporalFrame,empty:TemporalFrame,mask:Uint8Array,
  fraction:number,accept?:(x:number,y:number)=>boolean,
  orient?:(guess:TemporalGuess)=>TemporalGuess):TemporalGuess|null {
  const w=before.width,h=before.height;
  const parts=components(mask,w,h,5).sort((a,b)=>b.length-a.length).slice(0,16);
  const centers=parts.map(p=>p.reduce((c,i)=>[c[0]+i%w/p.length,c[1]+Math.floor(i/w)/p.length],[0,0]));
  let best:TemporalGuess|null=null;
  const consider=(p:number[])=>{
    const raw=fitShape(p,w,h,fraction,true);
    if(!raw||raw.area<32||raw.length<20||raw.confidence<.67||
       !raw.axis||raw.axis.ratio<1.35)return;
    const g=orient?orient(raw):raw;
    if(accept&&!accept(g.x,g.y))return;
    if(!best||g.area*g.confidence>best.area*best.confidence)best=g;
  };
  for(let i=0;i<parts.length;i++){
    if(parts[i].length<12)continue;
    consider(parts[i]);
    for(let j=i+1;j<parts.length;j++){
      if(Math.hypot(centers[i][0]-centers[j][0],centers[i][1]-centers[j][1])>26)continue;
      consider([...parts[i],...parts[j]]);
    }
  }
  return best?extrapolateOccludedTip(best,before,empty):null;
}
export function detectFragmentedArrival(before:TemporalFrame,after:TemporalFrame,
  empty:TemporalFrame,region:Uint8Array|null,
  accept?:(x:number,y:number)=>boolean,
  orient?:(guess:TemporalGuess)=>TemporalGuess):TemporalGuess|null {
  const m=fragmentedMask(before,after,empty,region);
  return m?fitFragmentedMask(before,empty,m.bin,m.fraction,accept,orient):null;
}
/** Recover a persistent silhouette even when compression makes alternate
 * parts of a shaft disappear from individual images. Three of four
 * independently sampled masks must support the same foreground pixels.
 * The newest mask must also support them; a removed dart cannot survive
 * as a historical vote. A one-pixel neighborhood tolerates subpixel motion. */
function consensusMask(samples:ForegroundSample[],w:number,h:number):Uint8Array {
  const n=w*h,votes=new Uint8Array(n),original=new Uint8Array(n),mask=new Uint8Array(n);
  let newest=new Uint8Array(n);
  for(const sample of samples){
    const supported=new Uint8Array(n);
    for(let i=0;i<n;i++){
      if(!sample.bin[i])continue;
      original[i]=1;
      const x=i%w,y=Math.floor(i/w);
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
        const xx=x+dx,yy=y+dy;
        if(xx>=0&&xx<w&&yy>=0&&yy<h)supported[yy*w+xx]=1;
      }
    }
    for(let i=0;i<n;i++)votes[i]+=supported[i];
    newest=supported;
  }
  for(let i=0;i<n;i++)if(original[i]&&newest[i]&&votes[i]>=3)mask[i]=1;
  return mask;
}
type PhysicalWitness={guess:TemporalGuess;firstAt:number;sightings:number;label:string};
function agrees(p:PhysicalWitness|null,g:TemporalGuess,label:string,now:number,frame:TemporalFrame):boolean {
  return !!p?.guess.axis&&!!g.axis&&p.label===label&&now-p.firstAt<=2200&&
    Math.hypot((g.x-p.guess.x)*frame.width,(g.y-p.guess.y)*frame.height)<=6&&
    g.axis.x*p.guess.axis.x+g.axis.y*p.guess.axis.y>=.75;
}
/** A genuinely new, persistent shaft may back up the model. Require three
 * different decoded frames over at least 800 ms, or two matching four-frame
 * consensus windows when an obscured shaft flickers. Neither path can
 * inherit evidence across a changed visit or acknowledged scene. */
export class PersistentDartEvidence {
  private key='';
  private baseline:TemporalFrame|null=null;
  private count=-1;
  private lastId=-1;
  private lastAt=0;
  private prior:PhysicalWitness|null=null;
  private consensus:PhysicalWitness|null=null;
  private masks:ForegroundSample[]=[];
  reset():void {
    this.key='';this.baseline=null;this.count=-1;this.lastId=-1;
    this.lastAt=0;this.prior=null;this.consensus=null;this.masks=[];
  }
  observe(key:string,count:number,before:TemporalFrame|null,after:TemporalFrame,
    empty:TemporalFrame|null,region:Uint8Array|null,frameId:number,now:number,
    accept?:(x:number,y:number)=>boolean,
    classify?:(g:TemporalGuess)=>string|null,
    orient?:(g:TemporalGuess)=>TemporalGuess):TemporalGuess|null {
    if(key!==this.key||count!==this.count||before!==this.baseline){
      this.reset();this.key=key;this.count=count;this.baseline=before;
    }
    if(!key||count<0||count>=3||!before||!empty||!Number.isFinite(frameId)||
       frameId===this.lastId||now-this.lastAt<240)return null;
    this.lastId=frameId;this.lastAt=now;
    const m=fragmentedMask(before,after,empty,region,now);
    if(!m){this.prior=null;this.consensus=null;this.masks=[];return null;}
    this.masks=[...this.masks.filter(p=>now-p.at<=1800).slice(-3),m];
    const g=fitFragmentedMask(before,empty,m.bin,m.fraction,accept,orient);
    const label=g?(classify?classify(g):'arrival'):null;
    if(!g||!g.axis||label===null)this.prior=null;
    else if(!agrees(this.prior,g,label,now,after)){
      this.prior={guess:g,firstAt:now,sightings:1,label};
    }else if(this.prior){
      this.prior.sightings++;
      this.prior.guess=g;
      if(this.prior.sightings>=3&&now-this.prior.firstAt>=800)return g;
    }
    if(this.masks.length!==4||now-this.masks[0].at<720)return null;
    const stable=fitFragmentedMask(before,empty,consensusMask(this.masks,after.width,after.height),
      m.fraction,accept,orient);
    const bed=stable?(classify?classify(stable):'arrival'):null;
    if(!stable||!stable.axis||bed===null){this.consensus=null;return null;}
    if(!agrees(this.consensus,stable,bed,now,after)){
      this.consensus={guess:stable,firstAt:now,sightings:1,label:bed};
      return null;
    }
    return stable;
  }
}

/** Learn which end of a real shaft is the tip from previously accepted,
 * high-confidence model scores on THIS camera. Flights can be narrower in
 * the residual than the barrel, so width alone is not reliable. Only nearby
 * samples with matching axes vote; samples from elsewhere on the board do
 * not determine the direction. No image or calibration leaves the device. */
export class ShaftDirectionCalibration {
  private samples:{x:number;y:number;ux:number;uy:number}[]=[];
  reset():void{this.samples=[];}
  learn(g:TemporalGuess,tip:readonly number[],size=TEMPORAL_SIZE):boolean {
    if(!g.axis||g.length<20||!Number.isFinite(tip[0])||!Number.isFinite(tip[1]))return false;
    const x=(g.hiddenRange?.startX??g.x)*size-g.axis.x*g.length/2;
    const y=(g.hiddenRange?.startY??g.y)*size-g.axis.y*g.length/2;
    const dx=tip[0]*size-x,dy=tip[1]*size-y;
    const along=dx*g.axis.x+dy*g.axis.y;
    const cross=-dx*g.axis.y+dy*g.axis.x;
    if(Math.abs(along)<g.length*.2||Math.abs(along)>g.length*.9+5||Math.abs(cross)>7)return false;
    const sign=along>=0?1:-1;
    this.samples=[...this.samples.slice(-11),{x:x/size,y:y/size,ux:g.axis.x*sign,uy:g.axis.y*sign}];
    return true;
  }
  orient(g:TemporalGuess,size=TEMPORAL_SIZE):TemporalGuess {
    if(!g.axis)return g;
    const x=g.x-g.axis.x*g.length/(2*size),y=g.y-g.axis.y*g.length/(2*size);
    let total=0,vote=0,used=0,closest=Infinity;
    for(const sample of this.samples){
      const distance=Math.hypot(x-sample.x,y-sample.y);
      const alignment=g.axis.x*sample.ux+g.axis.y*sample.uy;
      if(distance>.22||Math.abs(alignment)<.7)continue;
      const weight=(1-distance/.22)*Math.abs(alignment);
      total+=weight;vote+=Math.sign(alignment)*weight;used++;
      closest=Math.min(closest,distance);
    }
    if(!total||vote>=-.65*total||(used<2&&closest>.12))return g;
    const endX=g.x-g.axis.x*g.length/size,endY=g.y-g.axis.y*g.length/size;
    if(endX<=0||endX>=1||endY<=0||endY>=1)return g;
    return {...g,x:endX,y:endY,axis:{x:-g.axis.x,y:-g.axis.y,ratio:g.axis.ratio},
      hiddenRange:undefined,obscured:true};
  }
}

/** Shadow detail rescue, for a secondary model pass only. Raise contrast
 * below the midtones without saturating cream beds or changing geometry.
 * Keep chroma by adding the same luminance offset to all channels.
 * The original camera photo is never modified or used as removal proof
 * after enhancement. */
export function enhanceDarkDartPixels(data:Uint8ClampedArray,width:number,height:number):void {
  if(data.length!==width*height*4)return;
  const n=width*height,light=new Uint8Array(n);
  for(let i=0;i<n;i++){
    const k=i*4;light[i]=Math.round(.299*data[k]+.587*data[k+1]+.114*data[k+2]);
  }
  for(let i=0;i<n;i++){
    const l=light[i];if(l>=110||l<4)continue;
    const x=i%width,y=Math.floor(i/width);
    // Do not let a neighboring cream bed flatten a faint shaft on a
    // black bed. Sharpen only within the local shadow-luminance range.
    let localSum=l,localCount=1;
    const left=light[y*width+Math.max(0,x-1)],right=light[y*width+Math.min(width-1,x+1)];
    const top=light[Math.max(0,y-1)*width+x],bottom=light[Math.min(height-1,y+1)*width+x];
    if(left<110&&Math.abs(left-l)<=45){localSum+=left;localCount++;}
    if(right<110&&Math.abs(right-l)<=45){localSum+=right;localCount++;}
    if(top<110&&Math.abs(top-l)<=45){localSum+=top;localCount++;}
    if(bottom<110&&Math.abs(bottom-l)<=45){localSum+=bottom;localCount++;}
    const local=localSum/localCount;
    // Smooth bounded shadow expansion; unsharp mask limited to 9 levels.
    const lift=.55*l*(1-l/110);
    const edge=Math.max(-9,Math.min(9,(l-local)*.55))*(1-l/110);
    const offset=Math.round(lift+edge),k=i*4;
    data[k]+=offset;data[k+1]+=offset;data[k+2]+=offset;
  }
}
