import type { BoardTip } from '../../shared/vision/types';
import { boardImpactRegion } from './physicalBoardImpact';
import { scoreFromBoardCoords } from '../../shared/scoring';

/**
 * Recover a missed throw even when motion gating saw no impact. Background
 * camera frames are NOT scored directly: tips must recur at nearly the same
 * position in independent completed model inferences.
 *
 * Normal impact-triggered scoring and the server's one-to-one duplicate guard
 * remain authoritative. This is a conservative second chance, not a license
 * to score every pixel the model calls a tip.
 */
export const IDLE_RECOVERY_INTERVAL_MS = 2200;
export const IDLE_RECOVERY_MIN_SEPARATION_MS = 550;
export const IDLE_RECOVERY_MAX_GAP_MS = 7500;
export const IDLE_RECOVERY_MATCH_RADIUS = 14500; // 6.54mm board plane
export const IDLE_RECOVERY_MIN_CONFIDENCE = 0.50;
export const IDLE_RECOVERY_STRONG_CONFIDENCE = 0.80;
export const IDLE_RECOVERY_OUTER_MISS_CONFIDENCE = 0.50;

type Candidate = {
  observations: BoardTip[];
  count: number;
  lastSeen: number;
  emitted: boolean;
  missedFrames: number;
  intermittent: boolean;
};

function valid(tip: BoardTip,minimum=IDLE_RECOVERY_MIN_CONFIDENCE): boolean {
  return Number.isFinite(tip.x) && Number.isFinite(tip.y) &&
    Number.isFinite(tip.confidence) &&
    tip.x >= 0 && tip.x <= 1_000_000 &&
    tip.y >= 0 && tip.y <= 1_000_000 &&
    tip.confidence >= minimum &&
    // Scan to the physical rim, not beyond. Low-confidence outer-ring
    // candidates still require three independent completed inferences.
    boardImpactRegion(tip.x,tip.y)!=='outside' &&
    (boardImpactRegion(tip.x,tip.y)!=='miss' ||
       tip.confidence >= Math.min(minimum,IDLE_RECOVERY_OUTER_MISS_CONFIDENCE));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[index] : (sorted[index - 1] + sorted[index]) / 2;
}

function representative(candidate: Candidate): BoardTip {
  const window = candidate.observations.slice(-3);
  const center={
    x: Math.round(median(window.map((o) => o.x))),
    y: Math.round(median(window.map((o) => o.y))),
    confidence: Math.max(...window.map((o) => o.confidence)),
  };
  // If a point straddles a wire, coordinate averaging can move it into
  // a scoring bed that most independent observations did not support.
  // Preserve the normal median unless a strict majority disagrees.
  const labels=window.map(o=>scoreFromBoardCoords(o.x,o.y).label);
  const majority=labels.find(label=>labels.filter(l=>l===label).length>window.length/2);
  if(!majority||scoreFromBoardCoords(center.x,center.y).label===majority)return center;
  const supported=window.filter((_,i)=>labels[i]===majority);
  const nearest=supported.sort((a,b)=>
    Math.hypot(a.x-center.x,a.y-center.y)-Math.hypot(b.x-center.x,b.y-center.y))[0];
  return {...nearest,confidence:center.confidence};
}

/**
 * A high-confidence tip needs two different completed scans; a weak, rescued
 * tip needs at least three. The scan interval is independent of motion events.
 * Each tracked candidate may be published once until a genuine empty scan or
 * a long gap removes it.
 */
export class IdleTipRecovery {
  constructor(private readonly separationMs=IDLE_RECOVERY_MIN_SEPARATION_MS,
    private readonly retryMs=1100,private readonly minimumConfidence=IDLE_RECOVERY_MIN_CONFIDENCE){}
  private candidates: Candidate[] = [];
  private lastScanAt = 0;
  private lastRetryAt = 0;

  reset(): void {
    this.candidates = [];
    this.lastScanAt = 0;
    this.lastRetryAt = 0;
  }

  /** An emitted candidate is not necessarily an accepted score. Scene
   * arbitration, a busy socket or stale count can reject its first report.
   * Retry only currently visible, independently confirmed tips, not a
   * historical unmatched candidate; the shared scene gate and server
   * count guard still decide whether this observation is a new dart. */
  retryConfirmed(now:number):BoardTip[] {
    if(!Number.isFinite(now)||now-this.lastScanAt>100||
       now-this.lastRetryAt<this.retryMs)return [];
    const confirmed=this.candidates.filter(c=>c.emitted&&c.missedFrames===0);
    if(!confirmed.length)return [];
    this.lastRetryAt=now;
    return confirmed.map(representative);
  }

  observe(tips: readonly BoardTip[], now: number): BoardTip[] {
    if (!Number.isFinite(now) || now <= 0) return [];
    // Never count two callbacks or stale frames as independent evidence.
    if (this.lastScanAt && now - this.lastScanAt < this.separationMs) return [];
    this.lastScanAt = now;

    const eligible = tips.filter(t=>valid(t,this.minimumConfidence));
    const prior = this.candidates.filter(c =>
      now >= c.lastSeen && now - c.lastSeen <= IDLE_RECOVERY_MAX_GAP_MS
    );
    if (!eligible.length) {
      // The model may miss a genuine physical tip in one inference. Keep
      // its evidence for ONE gap, but do not promote a single glitch.
      // Two consecutive board-located empty reports clear all candidates.
      this.candidates = prior.filter(c => c.missedFrames < 1).map(c => ({
        ...c, missedFrames:c.missedFrames + 1, intermittent:true,
      }));
      return [];
    }
    const next: Candidate[] = [];
    const usedPrior = new Set<number>();
    const sorted = [...eligible].sort((a, b) => b.confidence - a.confidence);

    // Assign the whole batch before updating tracks. A high-confidence
    // tip between two existing darts can otherwise steal the only match
    // available to its neighbor. Maximize matched identities first, then
    // minimize total displacement. Normally there are at most three tips.
    const distances=sorted.map(tip=>prior.map(c=>{
      const p=representative(c);
      return Math.hypot(tip.x-p.x,tip.y-p.y);
    }));
    let assignment:number[]=[];
    if(sorted.length<=6 && prior.length<=6){
      let bestCount=-1,bestCost=Infinity;
      const used=new Set<number>();
      const walk=(i:number,count:number,cost:number,path:number[])=>{
        if(i===sorted.length){
          if(count>bestCount || (count===bestCount && cost<bestCost)){
            bestCount=count;bestCost=cost;assignment=path.slice();
          }
          return;
        }
        for(let j=0;j<prior.length;j++){
          if(used.has(j)||distances[i][j]>=IDLE_RECOVERY_MATCH_RADIUS)continue;
          used.add(j);path.push(j);
          walk(i+1,count+1,cost+distances[i][j],path);
          path.pop();used.delete(j);
        }
        path.push(-1);walk(i+1,count,cost,path);path.pop();
      };
      walk(0,0,0,[]);
    } else {
      // Bound work on pathological model output; retain conservative nearest
      // matching rather than exponential search on the phone.
      const used=new Set<number>();
      assignment=distances.map(row=>{
        let nearest=-1,best=IDLE_RECOVERY_MATCH_RADIUS;
        for(let j=0;j<row.length;j++){
          if(!used.has(j)&&row[j]<best){nearest=j;best=row[j];}
        }
        if(nearest>=0)used.add(nearest);
        return nearest;
      });
    }
    for (let i=0;i<sorted.length;i++) {
      const tip=sorted[i],nearest=assignment[i];
      if (nearest >= 0) usedPrior.add(nearest);
      const previous = nearest >= 0 ? prior[nearest] : null;
      next.push({
        observations: [...(previous?.observations ?? []).slice(-2), tip],
        count: (previous?.count ?? 0) + 1,
        lastSeen: now,
        emitted: previous?.emitted ?? false,
        missedFrames: 0,
        intermittent: Boolean(previous?.intermittent || previous?.missedFrames),
      });
    }
    // Maintain one missing-frame witness, particularly when a newly
    // arriving dart obscures the earlier physical tip from this camera.
    for (let i=0;i<prior.length;i++) {
      if (!usedPrior.has(i) && prior[i].missedFrames < 1) {
        next.push({...prior[i],missedFrames:prior[i].missedFrames+1,
          intermittent:true});
      }
    }

    let newlyConfirmed = false;
    for (const candidate of next) {
      if (candidate.emitted) continue;
      const strongest = Math.max(...candidate.observations.map(o => o.confidence));
      const labels=candidate.observations.slice(-2).map(o=>scoreFromBoardCoords(o.x,o.y).label);
      const wireDisagreement=labels.length===2 && labels[0]!==labels[1];
      const required = strongest >= IDLE_RECOVERY_STRONG_CONFIDENCE && !candidate.intermittent && !wireDisagreement ? 2 : 3;
      if (candidate.count < required) continue;
      candidate.emitted = true;
      newlyConfirmed = true;
    }
    this.candidates = next;
    // Critical server contract: publish existing confirmed witnesses alongside
    // a newly visible close dart. The server matches the known tip to itself
    // before adding the close newcomer. Sending only the newcomer would make
    // it look like positional jitter of the old dart and suppress the hit.
    // No new confirmation means NO network report from background scanning.
    return newlyConfirmed ? next.filter(c => c.emitted).map(representative) : [];
  }
}


/** Raw and contrast-enhanced views share the same physical scene, but a
 * negative in one view must not erase the other view's independent history.
 * Keep each view's normal confirmation threshold, miss budget, and retry
 * policy. The caller still applies the common physical-event/count guard. */
export class IndependentViewTipRecovery {
  private readonly raw:IdleTipRecovery;
  private readonly shadow:IdleTipRecovery;
  constructor(separationMs=250,retryMs=350,minimumConfidence=.30){
    this.raw=new IdleTipRecovery(separationMs,retryMs,minimumConfidence);
    this.shadow=new IdleTipRecovery(separationMs,retryMs,minimumConfidence);
  }
  reset():void {this.raw.reset();this.shadow.reset();}
  observe(tips:readonly BoardTip[],now:number,shadow=false):BoardTip[] {
    return (shadow?this.shadow:this.raw).observe(tips,now);
  }
  retryConfirmed(now:number,shadow=false):BoardTip[] {
    return (shadow?this.shadow:this.raw).retryConfirmed(now);
  }
}

/** Contrast rescue must run even when the motion sampler missed the throw.
 * Prefer raw scans while a new raw tip is being confirmed; otherwise use
 * one in three idle recovery scans, or one in two when an impact is pending.
 * No extra simultaneous inference is created. */
export function shouldProbeContrast(completed:number,pendingImpact:boolean,
  recentRawCandidate:boolean):boolean {
  if(!Number.isInteger(completed)||completed<0)return false;
  if(recentRawCandidate)return false;
  const cadence=pendingImpact?2:3;
  return completed%cadence===cadence-1;
}
