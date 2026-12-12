import type { BoardTip } from '../../shared/vision/types';
import { boardImpactRegion } from './physicalBoardImpact';
import { detectTemporalDart, localColorResidual, type TemporalFrame, type TemporalGuess } from './temporalDartEvidence';

/**
 * The original server matches known physical tips one-to-one. This is a
 * complementary IMAGE guard for redundant model reports in the same VISIT:
 * no new pixels + the same mapped tips = nothing new to tell the server.
 *
 * We compare the full (locally cropped) board image, not only a tip coordinate.
 * A new dart a few millimeters from the old one changes pixels, so the pair
 * continues to the server's one-to-one matcher. Images never leave the phone.
 */
export const VISUAL_DUPLICATE_MAX_CHANGED=0.0007;
export const VISUAL_DUPLICATE_RETRY_MS=2400;
export const VISUAL_DUPLICATE_TIP_RADIUS=14500;
export const RAPID_RECOVERY_POLL_MS=125;
export const RAPID_RECOVERY_FAST_GAP_MS=550; // match IdleTipRecovery's independent-sample gate
export const RAPID_RECOVERY_NORMAL_GAP_MS=950;
export const RAPID_RECOVERY_HINT_LIFETIME_MS=3800;

function median(data:number[]):number {
  data.sort((a,b)=>a-b);
  return data[data.length>>1]??0;
}

export function boardImageChangedFraction(a:TemporalFrame,b:TemporalFrame,region:Uint8Array|null=null):number {
  if(a.width!==b.width || a.height!==b.height ||
    a.data.length!==b.data.length || a.data.length!==a.width*a.height*4) return 1;
  const total=a.width*a.height, r:number[]=[],g:number[]=[],bl:number[]=[];
  const A=a.data,B=b.data;
  if(region?.length!==total)region=null;
  for(let i=0;i<total;i+=37){
    if(region&&!region[i])continue;
    const k=4*i;
    r.push(B[k]-A[k]);g.push(B[k+1]-A[k+1]);bl.push(B[k+2]-A[k+2]);
  }
  const dr=median(r),dg=median(g),db=median(bl);
  let changed=0,sampled=0;
  for(let i=0;i<total;i++){
    if(region&&!region[i])continue;
    sampled++;
    const k=4*i;
    if(Math.max(
      Math.abs(B[k]-A[k]-dr),
      Math.abs(B[k+1]-A[k+1]-dg),
      Math.abs(B[k+2]-A[k+2]-db)
    )>26)changed++;
  }
  return sampled?changed/sampled:1;
}

/** Exact one-to-one positional matching with jitter tolerance. This must
 * never replace the server's matchKnownCameraTips: it only decides whether
 * an identical FULL batch can skip a redundant client report. */
export function sameTipSet(a:readonly BoardTip[],b:readonly BoardTip[]):boolean {
  if(a.length!==b.length)return false;
  const taken=new Set<number>();
  for(const tip of a){
    if(!Number.isFinite(tip.x)||!Number.isFinite(tip.y))return false;
    let bestIndex=-1,bestDistance=VISUAL_DUPLICATE_TIP_RADIUS;
    for(let j=0;j<b.length;j++){
      if(taken.has(j))continue;
      const other=b[j];
      const d=Math.hypot(tip.x-other.x,tip.y-other.y);
      if(d<bestDistance){bestDistance=d;bestIndex=j;}
    }
    if(bestIndex<0)return false;
    taken.add(bestIndex);
  }
  return true;
}

export class VisualScoringDeduper {
  private key='';
  private lastFrame:TemporalFrame|null=null;
  private lastTips:BoardTip[]=[];
  private lastPublishedAt=0;
  reset():void {
    this.key='';this.lastFrame=null;this.lastTips=[];this.lastPublishedAt=0;
  }
  /**
   * Empty is deliberately never filtered. Takeout, board reassignment, and
   * multi-camera emptiness must still see their verification frames.
   * Without a fresh camera image or valid visit identity, the safe fallback
   * is the existing server-side repeat guard, not blind suppression.
   */
  shouldForward(key:string,tips:readonly BoardTip[],
    frame:TemporalFrame|null,now:number):boolean {
    if(key!==this.key){this.reset();this.key=key;}
    if(!tips.length||!frame||!key||!Number.isFinite(now)||now<=0)return true;
    const unchanged=this.lastFrame!==null &&
      sameTipSet(tips,this.lastTips) &&
      boardImageChangedFraction(this.lastFrame,frame)<=VISUAL_DUPLICATE_MAX_CHANGED;
    if(unchanged && now-this.lastPublishedAt<VISUAL_DUPLICATE_RETRY_MS)
      return false;
    this.lastFrame=frame;
    this.lastTips=tips.map(t=>({...t}));
    this.lastPublishedAt=now;
    return true;
  }
}

/** New settled dart-shaped pixels get two early confirmatory model scans.
 * The existing 2-strong / 3-weak independent-inference requirements are
 * unchanged. On an idle board, we retain the existing 950ms cadence.
 * Busy/stale inference is not consumed as positive evidence.
 */
export class RapidVisualRecovery {
  constructor(private readonly fastGap=RAPID_RECOVERY_FAST_GAP_MS,
    private readonly normalGap=RAPID_RECOVERY_NORMAL_GAP_MS){}
  private lastCompleted=0;
  private fastRemaining=0;
  private lastHint=0;
  reset():void {
    this.lastCompleted=0;this.fastRemaining=0;this.lastHint=0;
  }
  newPhysicalDart(now:number,uncertain=false):void {
    if(!Number.isFinite(now)||now<=0)return;
    if(this.lastHint && now-this.lastHint<400)return;
    this.lastHint=now;this.fastRemaining=uncertain?3:2;
  }
  shouldProbe(now:number,eligible:boolean):boolean {
    if(!eligible||!Number.isFinite(now)||now<=0)return false;
    if(this.fastRemaining>0 && now-this.lastHint>RAPID_RECOVERY_HINT_LIFETIME_MS)
      this.fastRemaining=0;
    const gap=this.fastRemaining>0
      ? this.fastGap:this.normalGap;
    return !this.lastCompleted || now-this.lastCompleted>=gap;
  }
  finished(now:number,completed:boolean):void {
    if(!completed||!Number.isFinite(now)||now<=0)return;
    this.lastCompleted=now;
    if(this.fastRemaining>0)this.fastRemaining--;
  }
  get pendingFastProbes():number{return this.fastRemaining;}
}

/**
 * One accepted camera scene is one scoring checkpoint, regardless of whether
 * a model tip or shaft estimate reached the server first. All automatic
 * positive reports in a single-camera visit share this gate. A coordinate
 * wobble by itself is never a new throw. A changed photo with additional
 * model tips or a new elongated shape remains eligible, including close hits.
 */
export class ScoringSceneGate {
  private key='';
  private count=0;
  private accepted:TemporalFrame|null=null;
  private pending:{frame:TemporalFrame;count:number;at:number;firstAt:number;tips:BoardTip[]}|null=null;
  private region:Uint8Array|null=null;
  private corroboration:{photo:TemporalFrame;tips:BoardTip[];at:number}|null=null;
  setRegion(region:Uint8Array|null):void {this.region=region;}
  reset():void {this.key='';this.count=0;this.accepted=null;this.pending=null;this.corroboration=null;}
  acknowledge(key:string,count:number):TemporalFrame|null {
    if(key!==this.key){this.reset();this.key=key;this.count=count;return null;}
    if(count<this.count){
      // Undo changes the scoreboard, not the camera scene. Preserve the
      // most recent acknowledged board image so the next real throw can
      // still obtain local foreground evidence. Discard unacknowledged work.
      this.count=count;this.pending=null;this.corroboration=null;return null;
    }
    if(count>this.count){
      // A manual score or an unmatched acknowledgement cannot give the
      // physical fallback permission to reuse a pre-score image.
      this.accepted=this.pending?.count===this.count?this.pending.frame:null;
      const accepted=this.pending?.count===this.count?this.pending.frame:null;
      this.pending=null;this.corroboration=null;this.count=count;return accepted;
    }
    return null;
  }
  prime(key:string,frame:TemporalFrame):void {
    if(key!==this.key){this.reset();this.key=key;}
    if(this.count===0&&!this.pending)this.accepted=frame;
  }
  get acceptedPhoto():TemporalFrame|null{return this.accepted;}
  hasPendingReport(now:number):boolean{return !!this.pending&&now-this.pending.firstAt<1400;}
  private arrival(before:TemporalFrame,after:TemporalFrame,moreTips:boolean):boolean {
    const changed=boardImageChangedFraction(before,after,this.region);
    // Strong silhouette evidence is independent of tip separation. A
    // substantial change with a greater tip count covers less distinct
    // shapes and a temporarily hidden shaft. Noise alone is not a throw.
    if(changed>0.015){
      const residual=localColorResidual(before,after,this.region);
      return residual.largest>=26 && residual.fraction<0.10 &&
        (moreTips || Boolean(detectTemporalDart(before,after,undefined,this.region)));
    }
    return Boolean(detectTemporalDart(before,after,undefined,this.region)) ||
      (moreTips&&changed>=0.0015&&changed<0.12);
  }
  allow(key:string,count:number,tips:BoardTip[],photo:TemporalFrame|null,now:number,localEvidence=false):boolean {
    this.acknowledge(key,count);
    if(!key||!tips.length||count>=3||!photo||!Number.isFinite(now))return false;
    if(this.accepted&&!localEvidence&&!this.arrival(this.accepted,photo,tips.length>count)){
      // A stable, independently repeated FULL model set can establish a
      // genuine increased physical count even after a larger pose shift.
      // Never use this escape hatch for same-count jitter or a shaft guess.
      const changed=boardImageChangedFraction(this.accepted,photo,this.region);
      const local=localColorResidual(this.accepted,photo,this.region);
      // A third dart overlapping the others can expose fewer than 26
      // unmatched pixels at radius 3. The tighter check is allowed only
      // with independently repeated, increased ordinary model cardinality.
      const tight=local.largest<26 && local.fraction>=0.0015
        ? localColorResidual(this.accepted,photo,this.region,26,1).largest:0;
      if(tips.length<=count||tips.some(t=>t.estimate)||changed<0.015||
         (local.largest<26 && tight<16)){
        this.corroboration=null;return false;
      }
      const prior=this.corroboration;
      if(!prior||!sameTipSet(prior.tips,tips)||
         boardImageChangedFraction(prior.photo,photo,this.region)>0.015||
         now-prior.at>3000){
        this.corroboration={photo,tips:tips.map(t=>({...t})),at:now};return false;
      }
      if(prior.photo===photo||now-prior.at<250)return false;
    }
    this.corroboration=null;
    if(this.pending){
      const p=this.pending;
      if(now-p.at<650)return false;
      // Never let an alternate interpretation of one unacknowledged
      // scene bypass the guard before the server's count catches up.
      // After the short wait, retry only the same observation, or a
      // genuinely changed picture.
      if(this.arrival(p.frame,photo,tips.length>p.tips.length)||
         !sameTipSet(p.tips,tips)){
        // A genuinely later scene may be reconsidered after the original
        // slot is acknowledged. If the earlier report was rejected, allow
        // a new attempt after a bounded timeout, preserving progress.
        if(now-p.firstAt<1600)return false;
        this.pending=null;
      }
    }
    // Preserve the exact first scene for this slot. A subsequent callback
    // may see a different physical dart before the acknowledgment arrives.
    // Do not replace the accepted-photo checkpoint with that later scene.
    if(!this.pending)this.pending={frame:photo,count,at:now,firstAt:now,tips:tips.map(t=>({...t}))};
    else this.pending={...this.pending,at:now};
    return true;
  }
}

/** A small, clearly separated visible dart may contribute far fewer pixels
 * than a whole-board motion threshold requires. Verify its LOCAL foreground
 * against the last acknowledged photo, then allow the independently
 * confirmed model to report it. Never use this for guesses or old tips. */
// The scorer can evaluate several tips against the exact same decoded
// photo pair. Cache only immutable scoring evidence, never takeout masks.
let scoringResidualCache:{before:TemporalFrame;after:TemporalFrame;result:ReturnType<typeof localColorResidual>}|null=null;
function scoringResidual(before:TemporalFrame,after:TemporalFrame){
  if(scoringResidualCache?.before===before&&scoringResidualCache.after===after)
    return scoringResidualCache.result;
  const result=localColorResidual(before,after,null,24,1,true);
  scoringResidualCache={before,after,result};
  return result;
}
export function localTipArrival(before:TemporalFrame|null,after:TemporalFrame|null,
  tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
  project:(tip:BoardTip)=>readonly number[]|null,minimumConfidence=.55):boolean {
  if(!before||!after||before.width!==after.width||before.height!==after.height||
    before.data.length!==after.data.length)return false;
  const w=after.width,h=after.height;
  const fresh=tips.filter(t=>!t.estimate&&t.confidence>=minimumConfidence&&
    known.every(k=>Math.hypot(k.x-t.x,k.y-t.y)>30000));
  if(!fresh.length)return false;
  const residual=scoringResidual(before,after);
  if(residual.fraction>.06)return false;
  return fresh.some(t=>{
    const p=project(t);
    if(!p||p[0]<0||p[0]>1||p[1]<0||p[1]>1)return false;
    const cx=Math.round(p[0]*w),cy=Math.round(p[1]*h);
    // Require an actual connected foreground patch in the vicinity of the
    // tip, not a larger changed object somewhere else on the dartboard.
    const mask=new Uint8Array(w*h),stack:number[]=[];
    for(let y=Math.max(0,cy-20);y<Math.min(h,cy+21);y++)
      for(let x=Math.max(0,cx-20);x<Math.min(w,cx+21);x++){
        const i=y*w+x;if(residual.bin[i])mask[i]=1;
      }
    for(let y=Math.max(0,cy-20);y<Math.min(h,cy+21);y++)
      for(let x=Math.max(0,cx-20);x<Math.min(w,cx+21);x++){
        const i=y*w+x;if(!mask[i])continue;
        let size=0;mask[i]=0;stack.push(i);
        while(stack.length){
          const j=stack.pop()!;size++;
          if(size>=12)return true;
          for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
            const xx=j%w+dx,yy=Math.floor(j/w)+dy;
            if(xx<0||xx>=w||yy<0||yy>=h)continue;
            const k=yy*w+xx;if(mask[k]){mask[k]=0;stack.push(k);}
          }
        }
      }
    return false;
  });
}

/**
 * A throw is an EVENT, not a different interpretation of a still photo.
 * Measure the short-lived coherent change between successive decoded
 * camera frames. A continuous motion burst earns at most one permit.
 * An acknowledged score consumes the permit; a new coordinate on the
 * same stationary board cannot earn another. Long/large hand movement
 * cancels the burst. The thresholds are conservative, so an undetected
 * event requires manual correction rather than an invented extra throw.
 */
/** A second-chance pass must never run for the first dart, while a
 * primary report is pending, or more than once per completed inference.
 * Sample cheaply before allocating any new masks. Normal inference keeps
 * its original cadence and confirmation policy. */
export class DifficultDartProbe {
  private key='';
  private count=0;
  private frame:unknown=null;
  private lastAt=0;
  reset():void {this.key='';this.count=0;this.frame=null;this.lastAt=0;}
  claim(key:string,count:number,now:number,slotAt:number,completed:unknown,
    before:TemporalFrame|null,after:TemporalFrame|null,busy:boolean):boolean {
    if(this.key!==key||this.count!==count){this.reset();this.key=key;this.count=count;}
    if(!key||count<1||count>=3||busy||!completed||completed===this.frame||
       !Number.isFinite(now)||now-slotAt<1800||now-this.lastAt<850||
       !before||!after||before.width!==after.width||before.height!==after.height||
       before.data.length!==after.data.length)return false;
    this.frame=completed;this.lastAt=now;
    // A lightweight, sparse screen for persistent new foreground. This
    // is NOT proof of a dart: the independent shape verifier owns that.
    let changed=0,samples=0;
    for(let y=1;y<after.height;y+=3)
      for(let x=(y%2)+1;x<after.width;x+=3){
        const k=4*(y*after.width+x);
        samples++;
        if(Math.max(Math.abs(before.data[k]-after.data[k]),
          Math.abs(before.data[k+1]-after.data[k+1]),
          Math.abs(before.data[k+2]-after.data[k+2]))>=16)changed++;
      }
    return samples>0&&changed>=3&&changed/samples<.045;
  }
}

/** Match existing points without using the proposed extra point. Require
 * genuinely distinct, independently observed positions before relaxing
 * the usual close-distance rejection. No globally lower threshold. */
export function separateCloseTip(tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
  support:(tip:BoardTip)=>number):BoardTip|null {
  if(known.length<1||known.length>=3||tips.length<=known.length||tips.length>6)return null;
  const candidates=tips.filter(t=>!t.estimate&&t.confidence>=.65&&
    (boardImpactRegion(t.x,t.y)==='score'||(boardImpactRegion(t.x,t.y)==='miss'&&t.confidence>=.80))&&
    known.every(k=>Math.hypot(t.x-k.x,t.y-k.y)>=5000)&&
    known.some(k=>Math.hypot(t.x-k.x,t.y-k.y)<30000));
  for(const t of candidates){
    const nearest=Math.min(...known.map(k=>Math.hypot(t.x-k.x,t.y-k.y)));
    const others=tips.filter(p=>p!==t&&!p.estimate&&
      Math.hypot(p.x-t.x,p.y-t.y)>=5000);
    const used=new Set<number>();
    function match(i:number):boolean{
      if(i===known.length)return true;
      for(let j=0;j<others.length;j++){
        if(used.has(j)||Math.hypot(known[i].x-others[j].x,known[i].y-others[j].y)>=Math.min(14500,nearest*.7))continue;
        used.add(j);
        if(match(i+1))return true;
        used.delete(j);
      }
      return false;
    }
    if(match(0)&&support(t)>=.65)return t;
  }
  return null;
}

/** Independently repeat the complete currently visible model set before
 * recovering a score rejected by the pixel/impact gates. The empty-board
 * reference and current camera pose are verified by the caller. No stale
 * model result, low confidence hallucination, or missing known dart can
 * open a slot. No image processing and no additional inference. */
type DetailProject=(t:BoardTip)=>readonly number[]|null;
type DetailCheckpoint={photo:TemporalFrame;project:DetailProject};
const DETAIL_RADIUS=24;

/** Registered, high-resolution LOCAL evidence. Compare the same physical
 * board point at each frame's own projected pose. Estimate illumination
 * and small alignment changes on the outer ring, not the dart itself.
 * The old 256px motion, removal and duplicate thresholds are unchanged. */
export function detailedTipEvidence(before:TemporalFrame,after:TemporalFrame,
  from:readonly number[]|null,to:readonly number[]|null):boolean {
  if(!from||!to||from.length<2||to.length<2||
    ![...from,...to].every(Number.isFinite)||
    before.width!==after.width||before.height!==after.height||
    before.width<384||before.height<384||
    before.data.length!==before.width*before.height*4||
    after.data.length!==before.data.length)return false;
  const w=before.width,h=before.height,a=before.data,b=after.data;
  const ax=Math.round(from[0]*(w-1)),ay=Math.round(from[1]*(h-1));
  const bx=Math.round(to[0]*(w-1)),by=Math.round(to[1]*(h-1));
  if([ax,bx].some(x=>x<30||x>=w-30)||[ay,by].some(y=>y<30||y>=h-30))return false;
  const q=(v:number[],p:number)=>{v.sort((x,y)=>x-y);return v[Math.min(v.length-1,Math.floor(v.length*p))]??0;};
  let best:{dx:number;dy:number;offset:number[];noise:number;cost:number}|null=null;
  for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
    const dr:number[]=[],dg:number[]=[],db:number[]=[];
    for(let y=-27;y<=27;y+=5)for(let x=-27;x<=27;x+=5){
      const r=x*x+y*y;if(r<19*19||r>29*29)continue;
      const i=((ay+y+dy)*w+ax+x+dx)*4,j=((by+y)*w+bx+x)*4;
      dr.push(b[j]-a[i]);dg.push(b[j+1]-a[i+1]);db.push(b[j+2]-a[i+2]);
    }
    const offset=[q(dr.slice(),.5),q(dg.slice(),.5),q(db.slice(),.5)];
    if(offset.some(v=>Math.abs(v)>42))continue;
    const errors=dr.map((v,i)=>Math.max(Math.abs(v-offset[0]),Math.abs(dg[i]-offset[1]),Math.abs(db[i]-offset[2])));
    const noise=q(errors,.60),cost=noise+.25*q(errors,.80)+.2*(Math.abs(dx)+Math.abs(dy));
    if(!best||cost<best.cost)best={dx,dy,offset,noise,cost};
  }
  if(!best||best.noise>16)return false;
  const {dx,dy,offset,noise}=best,limit=Math.max(9,noise*2+6),r=DETAIL_RADIUS,n=2*r+1;
  const mask=new Uint8Array(n*n);
  let changed=0,valid=0;
  for(let y=-r;y<=r;y++)for(let x=-r;x<=r;x++){
    if(x*x+y*y>r*r)continue;valid++;
    const i=((ay+y+dy)*w+ax+x+dx)*4,j=((by+y)*w+bx+x)*4;
    const color=[b[j]-offset[0],b[j+1]-offset[1],b[j+2]-offset[2]];
    const diff=(p:number)=>Math.max(Math.abs(color[0]-a[p]),Math.abs(color[1]-a[p+1]),Math.abs(color[2]-a[p+2]));
    if(diff(i)<=limit)continue;
    // A tiny wire displacement should match a neighboring reference
    // pixel. The finer snapshot retains thin real edges at this scale.
    if(Math.min(diff(i-4),diff(i+4),diff(i-4*w),diff(i+4*w))<=limit)continue;
    mask[(y+r)*n+x+r]=1;changed++;
  }
  if(changed<10||changed/valid>.30)return false;
  for(let i=0;i<mask.length;i++){
    if(!mask[i])continue;
    const stack=[i];mask[i]=0;let size=0,near=false,minX=n,minY=n,maxX=0,maxY=0;
    while(stack.length){
      const p=stack.pop()!,x=p%n,y=Math.floor(p/n);size++;
      minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);
      if((x-r)**2+(y-r)**2<=16**2)near=true;
      for(let yy=Math.max(0,y-1);yy<=Math.min(n-1,y+1);yy++)
        for(let xx=Math.max(0,x-1);xx<=Math.min(n-1,x+1);xx++){
          const k=yy*n+xx;if(mask[k]){mask[k]=0;stack.push(k);}
        }
    }
    if(size>=10&&near&&Math.max(maxX-minX,maxY-minY)>=5)return true;
  }
  return false;
}

/** Two distinct detailed snapshots can independently support a moderately
 * confident point. Track candidates individually, so a missing old dart
 * or unrelated weak model point cannot suppress a real new one. Freeze
 * the empty scene and advance the occupied checkpoint only on server ACK. */
export class DetailedArrivalRecovery {
  private key='';
  private count=0;
  private empty:DetailCheckpoint|null=null;
  private accepted:DetailCheckpoint|null=null;
  private pending:{key:string;count:number;checkpoint:DetailCheckpoint;low:TemporalFrame}|null=null;
  private lastFrame:unknown=null;
  private lastAt=0;
  private tracks:{tip:BoardTip;at:number;since:number;hits:number}[]=[];
  reset():void{
    this.key='';this.count=0;this.empty=null;this.accepted=null;this.pending=null;
    this.lastFrame=null;this.lastAt=0;this.tracks=[];
  }
  acknowledge(key:string,count:number,low:TemporalFrame|null):void{
    if(key!==this.key){
      this.key=key;this.count=count;this.accepted=count===0?this.empty:null;
      this.pending=null;this.lastFrame=null;this.lastAt=0;this.tracks=[];return;
    }
    if(count<this.count){
      // Keep the current occupied reference after a false extra score
      // is undone; restoring the empty image would re-count old darts.
      this.count=count;this.pending=null;this.lastFrame=null;this.lastAt=0;this.tracks=[];return;
    }
    if(count!==this.count){
      this.accepted=this.pending&&this.pending.key===key&&this.pending.count===this.count&&
        count===this.count+1&&low===this.pending.low?this.pending.checkpoint:null;
      this.count=count;this.pending=null;this.lastFrame=null;this.lastAt=0;this.tracks=[];
    }
  }
  notePending(key:string,count:number,photo:TemporalFrame|null,project:DetailProject|null,low:TemporalFrame):void{
    if(key!==this.key||count!==this.count||!photo||!project)return;
    if(!this.pending||this.pending.low!==low)
      this.pending={key,count,checkpoint:{photo,project},low};
  }
  observe(key:string,count:number,now:number,frame:unknown,photo:TemporalFrame|null,
    project:DetailProject|null,tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
    verifiedEmpty:boolean):BoardTip|null{
    this.acknowledge(key,count,null);
    if(!key||count<0||count>=3||!frame||frame===this.lastFrame||
       !photo||!project||!Number.isFinite(now)||now<=0||known.length!==count)return null;
    if(this.lastAt&&now-this.lastAt<200)return null;
    this.lastFrame=frame;this.lastAt=now;
    if(count===0&&!tips.length&&verifiedEmpty&&!this.empty){
      this.empty={photo,project};this.accepted=this.empty;this.tracks=[];return null;
    }
    const base=this.accepted;
    if(!base)return null;
    const prior=this.tracks,next:typeof prior=[];
    // Nearby/obscured candidates remain the responsibility of the dedicated
    // close-tip/shaft paths; this path targets ordinary missed darts.
    for(const t of tips){
      if(t.estimate||t.confidence<.45||!Number.isFinite(t.confidence)||
        boardImpactRegion(t.x,t.y)==='outside'||
        (boardImpactRegion(t.x,t.y)==='miss'&&t.confidence<.65)||
        known.some(k=>Math.hypot(t.x-k.x,t.y-k.y)<22000))continue;
      if(!detailedTipEvidence(base.photo,photo,base.project(t),project(t)))continue;
      const old=prior.find(p=>now-p.at<=1800&&Math.hypot(p.tip.x-t.x,p.tip.y-t.y)<11000);
      next.push({tip:t,at:now,since:old?.since??now,hits:(old?.hits??0)+1});
    }
    this.tracks=next;
    return next.filter(p=>p.hits>=(p.tip.confidence>=.65?2:3)&&
      now-p.since>=(p.tip.confidence>=.65?200:400))
      .sort((a,b)=>b.tip.confidence-a.tip.confidence)[0]?.tip??null;
  }
}

export class ConfirmedModelRecovery {
  private key='';
  private count=-1;
  private frame:unknown=null;
  private started=0;
  private lastAt=0;
  private hits=0;
  private set:BoardTip[]=[];
  reset():void{this.key='';this.count=-1;this.frame=null;this.started=0;this.lastAt=0;this.hits=0;this.set=[];}
  observe(key:string,count:number,now:number,frame:unknown,tips:readonly BoardTip[],
    known:readonly {x:number;y:number}[],verifiedReference:boolean):BoardTip|null{
    if(key!==this.key||count!==this.count){this.reset();this.key=key;this.count=count;}
    if(!key||count<0||count>=3||!verifiedReference||known.length!==count||
       !frame||frame===this.frame||!Number.isFinite(now)||now<=0)return null;
    if(this.lastAt&&now-this.lastAt<250)return null;
    this.frame=frame;
    const points=tips.filter(t=>!t.estimate&&Number.isFinite(t.x)&&Number.isFinite(t.y)&&
      Number.isFinite(t.confidence)&&t.confidence>=.30&&boardImpactRegion(t.x,t.y)!=='outside');
    const oldPoints=points.filter(t=>known.some(k=>Math.hypot(k.x-t.x,k.y-t.y)<14500));
    // Real-photo replay exposed a persistent false third point at .84-.86.
    // It must neither count as a new throw nor veto a strong separate point.
    // The ordinary physical-evidence path retains its lower threshold.
    const newPoints=points.filter(t=>t.confidence>=.90&&
      known.every(k=>Math.hypot(k.x-t.x,k.y-t.y)>=14500));
    const strongSet=[...oldPoints,...newPoints];
    const valid=newPoints.length>0&&strongSet.length<=3&&oldPoints.length===count&&
      sameTipSet(oldPoints,known.map(k=>({...k,confidence:1})))&&
      strongSet.every((t,i)=>strongSet.every((u,j)=>i===j||Math.hypot(t.x-u.x,t.y-u.y)>=14500));
    if(!valid){this.set=[];this.hits=0;this.started=0;this.lastAt=now;return null;}
    if(!this.hits||now-this.lastAt>2200||!sameTipSet(this.set,strongSet)){
      this.started=now;this.hits=1;
    }else this.hits++;
    this.lastAt=now;this.set=strongSet.map(t=>({...t}));
    if(this.hits<3||now-this.started<650)return null;
    return [...newPoints].sort((a,b)=>b.confidence-a.confidence)[0]??null;
  }
}

export class DartArrivalPermit {
  private key='';
  private count=0;
  private previous:TemporalFrame|null=null;
  private earlier:TemporalFrame|null=null;
  private frameId=-1;
  private sampleAt=0;
  private lastChange=0;
  private began=0;
  private peak=0;
  private blockedUntil=0;
  private permitAt=0;
  private before:TemporalFrame|null=null;
  private eventPhoto:TemporalFrame|null=null;
  private burstBefore:TemporalFrame|null=null;
  private queued:{at:number;before:TemporalFrame;after:TemporalFrame;persistent:boolean}[]=[];
  private queuedHead=false;
  private claimed:BoardTip|null=null;
  private persistent=false;
  private recovery:{tip:BoardTip;photo:TemporalFrame;at:number}|null=null;
  reset():void {
    this.key='';this.count=0;this.previous=null;this.earlier=null;
    this.frameId=-1;this.sampleAt=0;this.lastChange=0;this.began=0;
    this.peak=0;this.blockedUntil=0;this.permitAt=0;this.before=null;this.claimed=null;this.persistent=false;this.recovery=null;
    this.eventPhoto=null;this.burstBefore=null;this.queued=[];this.queuedHead=false;
  }
  acknowledge(key:string,count:number):void {
    if(key!==this.key||count<this.count){this.reset();this.key=key;this.count=count;return;}
    if(count>this.count){
      // Only an acknowledged report consumes the head. A manual edit or
      // unmatched count change cannot authorize any buffered prediction.
      const own=!!this.claimed&&count===this.count+1;
      const later=own?this.queued.shift():undefined;
      if(!own)this.queued=[];
      this.permitAt=later?.at??0;this.before=later?.before??null;
      this.eventPhoto=later?.after??null;this.persistent=later?.persistent??false;
      this.queuedHead=!!later;this.claimed=null;this.recovery=null;
      if(!own||!this.began){this.began=0;this.peak=0;this.burstBefore=null;this.earlier=this.previous;}
      this.count=count;
      if(count>=3){this.queued=[];this.permitAt=0;this.began=0;this.burstBefore=null;}
      this.blockedUntil=Math.max(this.blockedUntil,this.sampleAt+300);
    }
  }
  observe(key:string,count:number,frame:TemporalFrame,id:number,now:number,region:Uint8Array|null):void {
    this.acknowledge(key,count);
    if(!key||count>=3||!region||!Number.isFinite(id)||id===this.frameId||
      now-this.sampleAt<80)return;
    this.frameId=id;this.sampleAt=now;
    const before=this.earlier??this.previous;
    this.earlier=this.previous;this.previous=frame;
    if(!before)return;
    if(this.permitAt&&now-this.permitAt>(this.persistent?6500:3000)){
      // An expired ambiguous event cannot erase later independently
      // witnessed darts. Promote the next event, but require its own
      // localized model support before it may occupy a score slot.
      const next=this.queued.shift();
      this.permitAt=next?.at??0;this.claimed=null;this.before=next?.before??null;
      this.persistent=next?.persistent??false;this.eventPhoto=next?.after??null;
      this.queuedHead=!!next;this.recovery=null;
    }
    const strict=localColorResidual(before,frame,region,26,2);
    // The original broad-motion veto still applies. Only recover a
    // coherent faint edge if the strict comparison found no impact.
    const faint=strict.largest<26 && strict.fraction<=.022
      ?localColorResidual(before,frame,region,26,2,true):strict;
    const change=faint.fraction<=.022&&faint.largest<=280?faint:strict;
    if(strict.fraction>.022||strict.largest>280){
      this.began=0;this.peak=0;this.burstBefore=null;this.blockedUntil=now+700;
      this.queued=[];this.recovery=null;
      if(!this.claimed){this.permitAt=0;this.before=null;this.persistent=false;this.eventPhoto=null;this.queuedHead=false;}
      return;
    }
    if(now<this.blockedUntil)return;
    if(change.largest>=26){
      if(!this.began){this.began=now;this.burstBefore=before;}
      this.lastChange=now;this.peak=Math.max(this.peak,change.largest);
      if(now-this.began>750){
        this.began=0;this.peak=0;this.blockedUntil=now+700;
        this.burstBefore=null;
      }
      return;
    }
    if(this.began&&now-this.lastChange>=280){
      if(this.peak>=26&&this.burstBefore){
        const lasting=localColorResidual(this.burstBefore,frame,region,26,2,true);
        if(lasting.fraction<.06){
          const event={at:now,before:this.burstBefore,after:frame,persistent:lasting.largest>=24};
          if(!this.permitAt&&!this.claimed){
            this.permitAt=event.at;this.before=event.before;this.eventPhoto=event.after;
            this.persistent=event.persistent;this.queuedHead=false;
          }else if(event.persistent && this.queued.length<2 && count+1+this.queued.length<3){
            // Separate motion bursts may finish before the AI confirms the
            // first one. Preserve their own before/after images, not just
            // the last score's full-board checkpoint.
            this.queued.push(event);
          }
        }
      }
      this.began=0;this.peak=0;this.burstBefore=null;
    }
  }
  /** A thin or obscured arrival can escape the brief motion sampler.
   * Only an independently confirmed, localized model tip can recover it.
   * The source must be the acknowledged image, and the same changed
   * physical region must still be present. This opens one slot, not a batch. */
  recoverLocatedArrival(key:string,count:number,now:number,before:TemporalFrame|null,
    photo:TemporalFrame|null,tip:BoardTip,known:readonly {x:number;y:number}[],
    project:(tip:BoardTip)=>readonly number[]|null,independentlyConfirmed=false):boolean {
    this.acknowledge(key,count);
    // Independently confirmed weak tips have already passed the three-frame
    // neural test. Permit recovery from a genuinely new local patch without
    // demanding a motion burst that the camera may never have sampled.
    // Unconfirmed callers keep the original stricter threshold.
    const minimum=independentlyConfirmed?.30:.65;
    if(!key||count>=3||!before||!photo||this.claimed||this.began||
       now<this.blockedUntil||tip.estimate||tip.confidence<minimum||
       !localTipArrival(before,photo,[tip],known,project,minimum)||
       (independentlyConfirmed && tip.confidence<.65 &&
        arrivalTipSupport(before,photo,project)(tip)<.50)){
      this.recovery=null;return false;
    }
    // The caller already confirmed the same high-confidence model tip on
    // distinct frames. Do not require a third and fourth model scan when
    // the physical foreground is independently present and no queued
    // event could be assigned to a different dart.
    if(!(independentlyConfirmed && !this.permitAt && !this.queued.length)){
      const prior=this.recovery;
      if(!prior||now-prior.at>2200||Math.hypot(prior.tip.x-tip.x,prior.tip.y-tip.y)>14500){
        this.recovery={tip,photo,at:now};return false;
      }
      if(prior.photo===photo||now-prior.at<250)return false;
    }
    this.recovery=null;
    // A stable tip near an already recorded point is not an independent
    // event. Close hits still require the actual impact witness.
    this.before=before;this.eventPhoto=photo;this.permitAt=now;this.persistent=true;this.queuedHead=false;
    return true;
  }
  /** An unmatched, stale SINGLE impact must not monopolize the slot.
   * Rebind it only to an independently confirmed, distinct point backed
   * by new foreground against the SERVER-ACKNOWLEDGED scene. Never drop
   * an actual queued throw, a claimed score or an ongoing motion burst. */
  recoverStaleSingleImpact(key:string,count:number,now:number,accepted:TemporalFrame|null,
    photo:TemporalFrame|null,tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
    project:(tip:BoardTip)=>readonly number[]|null):BoardTip|null {
    this.acknowledge(key,count);
    if(!key||count<0||count>=3||known.length!==count||!accepted||!photo||
       !this.permitAt||now-this.permitAt<2400||this.claimed||this.began||
       this.queuedHead||this.queued.length||now<this.blockedUntil)return null;
    const support=arrivalTipSupport(accepted,photo,project);
    const chosen=this.choose(tips,known,support,t=>!t.estimate&&t.confidence>=.65&&
      boardImpactRegion(t.x,t.y)!=='outside'&&
      (boardImpactRegion(t.x,t.y)!=='miss'||t.confidence>=.85)&&
      support(t)>=.65&&localTipArrival(accepted,photo,[t],known,project,.65));
    if(!chosen)return null;
    this.before=accepted;this.eventPhoto=photo;this.permitAt=now;
    this.persistent=true;this.queuedHead=false;this.recovery=null;
    return chosen;
  }
  /** Called only after normal scoring failed to choose/recover a tip.
   * Independent model confirmation, extra cardinality, one-to-one old
   * matches and actual changed pixels are all mandatory. */
  recoverCloseArrival(key:string,count:number,now:number,before:TemporalFrame|null,
    photo:TemporalFrame|null,tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
    project:(tip:BoardTip)=>readonly number[]|null):BoardTip|null {
    this.acknowledge(key,count);
    if(!key||count<1||count>=3||known.length!==count||!before||!photo||
       this.claimed||this.began||this.queued.length||this.queuedHead||now<this.blockedUntil)return null;
    const t=separateCloseTip(tips,known,arrivalTipSupport(before,photo,project));
    if(!t)return null;
    if(!this.available(key,count,now)){
      if(this.permitAt)return null;
      this.before=before;this.eventPhoto=photo;this.permitAt=now;
      this.persistent=true;this.queuedHead=false;this.recovery=null;
    }
    return t;
  }

  /** A persistent hidden shaft is independent evidence of a new throw.
   * The caller requires three fresh shape sightings and a single-bed
   * hidden interval. Do not borrow an existing impact or score twice. */
  recoverHiddenShaft(key:string,count:number,now:number,before:TemporalFrame|null,
    photo:TemporalFrame|null,guess:TemporalGuess):boolean {
    this.acknowledge(key,count);
    const range=guess.hiddenRange,axis=guess.axis;
    if(!key||count<1||count>=3||!before||!photo||!range||!axis||
       guess.confidence<.78||guess.length<20||this.claimed||this.permitAt||
       this.queued.length||this.began||now<this.blockedUntil||
       before.width!==photo.width||before.height!==photo.height)return false;
    const d=scoringResidual(before,photo),w=photo.width,h=photo.height;
    if(d.fraction>.045||d.largest<16)return false;
    let support=0;
    for(let along=3;along<=Math.min(guess.length,32);along++)
      for(let lateral=-2;lateral<=2;lateral++){
        const x=Math.round(range.startX*w-axis.x*along-axis.y*lateral);
        const y=Math.round(range.startY*h-axis.y*along+axis.x*lateral);
        if(x>=0&&x<w&&y>=0&&y<h&&d.bin[y*w+x])support++;
      }
    if(support<20)return false;
    this.before=before;this.eventPhoto=photo;this.permitAt=now;
    this.persistent=true;this.queuedHead=false;this.recovery=null;
    return true;
  }
  /** Last-resort model cardinality proof. Only called with a fresh
   * independently repeated full visible set, after normal scoring fails.
   * Keep the ordinary one-slot reservation and server count guard. */
  /** The detailed verifier supplies independent, registered local pixels
   * and repeated model readings. A noisy low-resolution motion sampler
   * must not veto it indefinitely. Never displace another queued/claimed
   * event; ordinary count and visit reservation remains mandatory. */
  recoverDetailedModel(key:string,count:number,now:number,photo:TemporalFrame|null,candidate:BoardTip):boolean {
    this.acknowledge(key,count);
    if(!key||count<0||count>=3||!photo||candidate.estimate||candidate.confidence<.45||
       boardImpactRegion(candidate.x,candidate.y)==='outside'||
       (boardImpactRegion(candidate.x,candidate.y)==='miss'&&candidate.confidence<.65)||
       this.claimed||this.queued.length||this.queuedHead)return false;
    this.began=0;this.peak=0;this.burstBefore=null;this.blockedUntil=0;
    this.before=null;this.eventPhoto=photo;this.permitAt=now;
    this.persistent=true;this.queuedHead=false;this.recovery=null;
    return true;
  }
  recoverConfirmedModel(key:string,count:number,now:number,photo:TemporalFrame|null,
    candidate:BoardTip):boolean{
    this.acknowledge(key,count);
    if(!key||count<0||count>=3||!photo||candidate.estimate||candidate.confidence<.90||
       boardImpactRegion(candidate.x,candidate.y)==='outside'||this.claimed||this.began||
       this.queued.length||this.queuedHead||now<this.blockedUntil)return false;
    if(this.permitAt&&!this.available(key,count,now))return false;
    if(!this.permitAt){this.before=null;this.eventPhoto=photo;this.permitAt=now;
      this.persistent=true;this.queuedHead=false;this.recovery=null;}
    return true;
  }
  available(key:string,count:number,now:number):boolean {
    return key===this.key&&count===this.count&&this.permitAt>0&&
      now-this.permitAt<=(this.persistent?6500:3000)&&now>=this.blockedUntil&&!this.began;
  }
  age(now:number):number {return this.permitAt?now-this.permitAt:0;}
  get beforePhoto():TemporalFrame|null{return this.before;}
  /** The head has no supported tip after repeated scans. Retire only this
   * unresolved event, never the whole queue, and leave manual suggestions
   * available. A claimed event is immutable until acknowledgment. */
  retireUnresolvedHead(now:number):boolean {
    if(!this.permitAt||this.claimed||!this.queued.length||now-this.permitAt<2400)return false;
    const next=this.queued.shift()!;
    this.permitAt=next.at;this.before=next.before;this.eventPhoto=next.after;
    this.persistent=next.persistent;this.queuedHead=true;this.recovery=null;
    return true;
  }
  get impactPhoto():TemporalFrame|null{return this.eventPhoto;}
  get bufferedCount():number{return this.queued.length+(this.permitAt?1:0);}
  get needsEventSupport():boolean{return this.queuedHead||this.queued.length>0||Boolean(this.permitAt&&this.sampleAt-this.permitAt>3000);}
  get pending():boolean{return this.claimed!==null;}
  get hasPersistentForeground():boolean{return this.persistent;}
  /** Match existing tips one-to-one before selecting a single new score.
   * Never promote the remaining candidates from this event on a later scan. */
  choose(tips:readonly BoardTip[],known:readonly {x:number;y:number}[],
    support?:(tip:BoardTip)=>number,eligible?:(tip:BoardTip)=>boolean):BoardTip|null {
    if(this.claimed){
      return tips.find(t=>Boolean(t.estimate)===Boolean(this.claimed!.estimate)&&
        Math.hypot(t.x-this.claimed!.x,t.y-this.claimed!.y)<14500)??null;
    }
    // Assign all existing tip identities together. Greedy nearest-neighbor
    // matching can steal a later dart's only valid match in a tight group.
    const points=tips.slice(0,8),old=known.slice(0,3);
    let bestCount=-1,bestCost=Infinity,best=new Set<number>();
    const used=new Set<number>();
    const match=(i:number,count:number,cost:number)=>{
      if(i===old.length){
        if(count>bestCount||(count===bestCount&&cost<bestCost)){
          bestCount=count;bestCost=cost;best=new Set(used);
        }
        return;
      }
      for(let j=0;j<points.length;j++){
        if(used.has(j)||points[j].estimate)continue;
        const d=Math.hypot(old[i].x-points[j].x,old[i].y-points[j].y);
        if(d>=14500)continue;
        used.add(j);match(i+1,count+1,cost+d);used.delete(j);
      }
      match(i+1,count,cost);
    };
    match(0,0,0);
    const unmatched=points.filter((t,j)=>!best.has(j)&&
      (!eligible||eligible(t)) &&
      (!this.needsEventSupport || (!t.estimate && !!support && support(t)>=.20)));
    return unmatched.sort((a,b)=>{
      const score=(t:BoardTip)=>t.confidence+(support?Math.min(.35,support(t)*.35):0);
      return score(b)-score(a);
    })[0]??null;
  }
  reserve(key:string,count:number,now:number,tip:BoardTip):boolean {
    if(!this.available(key,count,now))return false;
    if(this.claimed)return Boolean(tip.estimate)===Boolean(this.claimed.estimate)&&
      Math.hypot(tip.x-this.claimed.x,tip.y-this.claimed.y)<14500;
    this.claimed={...tip};return true;
  }
}

/** Rank competing tips by the actual newly arrived foreground near their
 * projected points. Confidence alone can prefer a reflection or old flight.
 * Do not impose a whole-board pixel threshold on a close or thin shaft. */
export function arrivalTipSupport(before:TemporalFrame|null,photo:TemporalFrame|null,
  project:(tip:BoardTip)=>readonly number[]|null):(tip:BoardTip)=>number {
  if(!before||!photo||before.width!==photo.width||before.height!==photo.height)return ()=>0;
  const d=scoringResidual(before,photo),w=photo.width,h=photo.height;
  if(d.fraction>.06)return ()=>0;
  return tip=>{
    const p=project(tip);
    if(!p)return 0;
    const cx=p[0]*w,cy=p[1]*h;
    let weighted=0;
    for(let y=Math.max(0,Math.floor(cy-12));y<Math.min(h,Math.ceil(cy+13));y++)
      for(let x=Math.max(0,Math.floor(cx-12));x<Math.min(w,Math.ceil(cx+13));x++){
        const r=Math.hypot(x-cx,y-cy);
        if(r<=12&&d.bin[y*w+x])weighted+=1-r/12;
      }
    return Math.min(1,weighted/10);
  };
}
