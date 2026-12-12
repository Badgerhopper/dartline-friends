import {describe,expect,it} from 'vitest';
import {boardImageChangedFraction,sameTipSet,VisualScoringDeduper,
  RapidVisualRecovery,ScoringSceneGate,DartArrivalPermit,ConfirmedModelRecovery,DetailedArrivalRecovery,detailedTipEvidence,DifficultDartProbe,separateCloseTip,arrivalTipSupport,localTipArrival,VISUAL_DUPLICATE_RETRY_MS} from '../../src/client/lib/rapidVisualScoring';
import {IdleTipRecovery, IDLE_RECOVERY_MIN_SEPARATION_MS} from '../../src/client/lib/idleTipRecovery';
import type {TemporalFrame} from '../../src/client/lib/temporalDartEvidence';
import type {BoardTip} from '../../src/shared/vision/types';
const W=256;
const tip=(x:number,y=500000):BoardTip=>({x,y,confidence:.93});
function board(value=95):TemporalFrame {
 const data=new Uint8Array(W*W*4);
 for(let i=0;i<W*W;i++){
   data[i*4]=value;data[i*4+1]=value;data[i*4+2]=value;data[i*4+3]=255;
 }
 return {width:W,height:W,data};
}
function shaft(frame:TemporalFrame,x=60,y=90):void{
 for(let i=0;i<75;i++)for(let j=-1;j<=1;j++){
   const k=4*((y+j)*W+x+i);
   frame.data[k]=230;frame.data[k+1]=180;frame.data[k+2]=65;
 }
}
describe('visual comparison prevents redundant scoring but preserves close real darts',()=>{
 it('one physical tip with jitter and identical pixels is not repeatedly sent',()=>{
   const gate=new VisualScoringDeduper(),image=board();
   shaft(image);
   expect(gate.shouldForward('visit-a',[tip(500000)],image,1000)).toBe(true);
   for(const [x,time] of [[501800,1200],[506100,1600],[498100,2100]]){
     expect(gate.shouldForward('visit-a',[tip(x)],image,time)).toBe(false);
   }
   expect(gate.shouldForward('visit-a',[tip(501100)],image,1100+VISUAL_DUPLICATE_RETRY_MS)).toBe(true);
 });
 it('new shaft beside old dart is NOT dropped just because points nearly coincide',()=>{
   const gate=new VisualScoringDeduper(),a=board(),b=board();
   shaft(a,60,90);shaft(b,60,90);shaft(b,66,115);
   expect(gate.shouldForward('visit-a',[tip(500000)],a,1000)).toBe(true);
   expect(boardImageChangedFraction(a,b)).toBeGreaterThan(.0007);
   expect(gate.shouldForward('visit-a',[tip(502000)],b,1200)).toBe(true);
 });
 it('two visible close tips are preserved even if one was already scored',()=>{
   const gate=new VisualScoringDeduper(),a=board(),b=board();
   shaft(a);shaft(b);shaft(b,80,120);
   expect(gate.shouldForward('visit-a',[tip(500000)],a,1000)).toBe(true);
   expect(gate.shouldForward('visit-a',[tip(500700),tip(503000)],b,1350)).toBe(true);
   expect(sameTipSet([tip(500700),tip(503000)],[tip(500000)])).toBe(false);
 });
 it('correctly matches unordered tips one-to-one and never collapses two to one',()=>{
   expect(sameTipSet([tip(500100),tip(504000)],[tip(503900),tip(500000)])).toBe(true);
   expect(sameTipSet([tip(500100),tip(504000)],[tip(500000)])).toBe(false);
 });
 it('resets when a new player or visit is assigned',()=>{
   const gate=new VisualScoringDeduper(),image=board();shaft(image);
   expect(gate.shouldForward('visit-a',[tip(500000)],image,1000)).toBe(true);
   expect(gate.shouldForward('visit-a',[tip(500000)],image,1200)).toBe(false);
   expect(gate.shouldForward('visit-b',[tip(500000)],image,1250)).toBe(true);
 });
 it('never delays empty-board verification or blocks unknown camera samples',()=>{
   const gate=new VisualScoringDeduper(),frame=board();
   expect(gate.shouldForward('visit-a',[tip(500000)],frame,1000)).toBe(true);
   expect(gate.shouldForward('visit-a',[],frame,1200)).toBe(true);
   expect(gate.shouldForward('visit-a',[tip(500000)],null,1250)).toBe(true);
   expect(gate.shouldForward('',[tip(500000)],frame,1300)).toBe(true);
 });
 it('tolerates global brightness changes without creating fictitious novelty',()=>{
   const a=board(95);shaft(a);
   // True exposure compensation: every pixel, INCLUDING the dart, is
   // brightened by the camera's automatic gain. No new object appeared.
   const b={width:a.width,height:a.height,data:a.data.slice()};
   for(let i=0;i<W*W;i++)for(let c=0;c<3;c++) {
     const k=i*4+c;
     b.data[k]=Math.min(255,a.data[k]+27);
   }
   expect(boardImageChangedFraction(a,b)).toBeLessThan(.0007);
   const gate=new VisualScoringDeduper();
   expect(gate.shouldForward('visit',[tip(500000)],a,1000)).toBe(true);
   expect(gate.shouldForward('visit',[tip(501000)],b,1200)).toBe(false);
 });
});
describe('rapid inference priority for a truly newly settled dart',()=>{
 it('schedules two separated AI confirmations without ever counting a model prediction itself',()=>{
   const scan=new RapidVisualRecovery();
   scan.finished(1000,true);
   expect(scan.shouldProbe(1300,true)).toBe(false);
   scan.newPhysicalDart(1360);
   expect(scan.shouldProbe(1549,true)).toBe(false);
   expect(scan.shouldProbe(1550,true)).toBe(true);
   scan.finished(1600,true);
   expect(scan.pendingFastProbes).toBe(1);
   expect(scan.shouldProbe(2149,true)).toBe(false);
   expect(scan.shouldProbe(2150,true)).toBe(true);
   scan.finished(2200,true);
   expect(scan.pendingFastProbes).toBe(0);
   expect(scan.shouldProbe(3149,true)).toBe(false);
   expect(scan.shouldProbe(3150,true)).toBe(true);
 });
 it('the next rapid model sample is actually accepted by the scoring confirmation gate',()=>{
   const scan=new RapidVisualRecovery(),gate=new IdleTipRecovery();
   scan.newPhysicalDart(1000);
   expect(gate.observe([tip(550000)],1000)).toEqual([]);
   scan.finished(1000,true);
   const next=1000+IDLE_RECOVERY_MIN_SEPARATION_MS;
   expect(scan.shouldProbe(next-1,true)).toBe(false);
   expect(scan.shouldProbe(next,true)).toBe(true);
   expect(gate.observe([tip(550300)],next)).toHaveLength(1);
 });
 it('an uncertain shaft keeps the fast path for three independent confirmations',()=>{
   const scan=new RapidVisualRecovery();
   scan.newPhysicalDart(1000,true);
   expect(scan.pendingFastProbes).toBe(3);
   scan.finished(1000,true);
   expect(scan.shouldProbe(1550,true)).toBe(true);
   scan.finished(1550,true);
   expect(scan.shouldProbe(2100,true)).toBe(true);
   scan.finished(2100,true);
   expect(scan.pendingFastProbes).toBe(0);
 });
 it('busy inference never consumes a priority check',()=>{
   const scan=new RapidVisualRecovery();
   scan.newPhysicalDart(1200);
   expect(scan.shouldProbe(1250,true)).toBe(true);
   scan.finished(1300,false);
   expect(scan.pendingFastProbes).toBe(2);
   expect(scan.shouldProbe(1370,true)).toBe(true);
 });
 it('does not increase scan rate on an unchanged empty board',()=>{
   const scan=new RapidVisualRecovery();
   scan.finished(1000,true);
   expect(scan.shouldProbe(1400,true)).toBe(false);
   expect(scan.shouldProbe(1949,true)).toBe(false);
   expect(scan.shouldProbe(1950,true)).toBe(true);
 });
 it('does not scan during remote turns or removal verification',()=>{
   const scan=new RapidVisualRecovery();
   scan.newPhysicalDart(1000);
   expect(scan.shouldProbe(1100,false)).toBe(false);
   scan.reset();
   expect(scan.pendingFastProbes).toBe(0);
 });
});

describe('one physical scene checkpoint shared by normal and estimated scoring',()=>{
 it('cannot rescore a stationary dart even when the model switches to another sector',()=>{
   const gate=new ScoringSceneGate(),empty=board(),a=board();shaft(a);
   gate.prime('v',empty);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   expect(gate.allow('v',0,[tip(630000)],a,1350)).toBe(false);
   gate.acknowledge('v',1);
   expect(gate.allow('v',1,[tip(630000)],a,4000)).toBe(false);
   expect(gate.allow('v',1,[tip(500000),tip(630000)],a,5000)).toBe(false);
 });
 it('accepts a new close shaft and a distinct third dart without reusing the first scene',()=>{
   const gate=new ScoringSceneGate(),a=board(),b=board(),c=board();
   shaft(a);shaft(b);shaft(b,66,115);shaft(c);shaft(c,66,115);shaft(c,80,160);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   gate.acknowledge('v',1);
   expect(gate.allow('v',1,[tip(500000),tip(502000)],b,1500)).toBe(true);
   gate.acknowledge('v',2);
   expect(gate.allow('v',2,[tip(702000)],c,2200)).toBe(true);
   gate.acknowledge('v',3);
   expect(gate.allow('v',3,[tip(702000)],c,3300)).toBe(false);
   expect(gate.allow('next',0,[tip(500000)],a,4000)).toBe(true);
 });
 it('does not allow two interpretations of one pending arrival to race',()=>{
   const gate=new ScoringSceneGate(),a=board();shaft(a);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   expect(gate.allow('v',0,[tip(530000)],a,1700)).toBe(false);
   gate.acknowledge('v',1);
   expect(gate.allow('v',1,[tip(530000)],a,4000)).toBe(false);
 });
});

describe('scene checkpoint release regressions',()=>{
 it('ignores movement outside the physical board even if a model hallucinates an extra tip',()=>{
   const gate=new ScoringSceneGate(),a=board(),b=board();shaft(a,80,90);shaft(b,80,90);shaft(b,25,15);
   const roi=new Uint8Array(W*W);
   for(let y=50;y<240;y++)for(let x=30;x<230;x++)roi[y*W+x]=1;
   gate.setRegion(roi);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   gate.acknowledge('v',1);
   expect(gate.allow('v',1,[tip(500000),tip(650000)],b,3500)).toBe(false);
 });
 it('preserves the first accepted photo after same-scene retries',()=>{
   const gate=new ScoringSceneGate(),a=board(),b=board();shaft(a);shaft(b);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   expect(gate.allow('v',0,[tip(500000)],b,1750)).toBe(true);
   expect(gate.acknowledge('v',1)).toBe(a);
 });
 it('can reconsider an actual new scene after the prior report times out',()=>{
   const gate=new ScoringSceneGate(),a=board(),b=board();shaft(a);shaft(b);shaft(b,60,140);
   expect(gate.allow('v',0,[tip(500000)],a,1000)).toBe(true);
   expect(gate.allow('v',0,[tip(500000)],a,1750)).toBe(true);
   expect(gate.allow('v',0,[tip(500000),tip(650000)],b,2700)).toBe(true);
   expect(gate.acknowledge('v',2)).toBe(b);
 });
});

it('requires independent confirmation of a larger model batch after substantial background change',()=>{
 const gate=new ScoringSceneGate(),a=board(),b=board();
 for(let y=0;y<W;y++)for(let x=0;x<W;x++){
   const k=(y*W+x)*4;
   const v=((Math.floor(x/20)+Math.floor(y/20))%2)?160:45;
   a.data[k]=a.data[k+1]=a.data[k+2]=v;
   const q=((Math.floor((x+10)/20)+Math.floor(y/20))%2)?160:45;
   b.data[k]=b.data[k+1]=b.data[k+2]=q;
 }
 shaft(b,70,100);
 const tips=[tip(500000),tip(600000),tip(700000)];
 gate.prime('v',a);
 expect(gate.allow('v',0,tips,b,1000)).toBe(false);
 expect(gate.allow('v',0,tips,b,1500)).toBe(false);
 expect(gate.allow('v',0,tips,{...b,data:b.data.slice()},1700)).toBe(true);
 gate.acknowledge('v',3);
 expect(gate.allow('v',3,tips,b,2500)).toBe(false);
});

describe('fast local confirmation for small unobstructed darts',()=>{
 it('confirms an independent strong tip after 275ms rather than waiting a full second',()=>{
   const scheduler=new RapidVisualRecovery(275,450),model=new IdleTipRecovery(250,350);
   scheduler.newPhysicalDart(1000);scheduler.finished(1000,true);
   expect(model.observe([tip(550000)],1000)).toEqual([]);
   expect(scheduler.shouldProbe(1274,true)).toBe(false);
   expect(scheduler.shouldProbe(1275,true)).toBe(true);
   expect(model.observe([tip(550200)],1275)).toHaveLength(1);
 });
 it('a small local patch can authorize a separated confirmed tip, not an old tip or remote movement',()=>{
   const before=board(),after=board();
   for(let y=121;y<125;y++)for(let x=120;x<126;x++){
     const k=(y*W+x)*4;after.data[k]=240;after.data[k+1]=200;after.data[k+2]=50;
   }
   const t=tip(600000),project=()=>[.48,.48];
   expect(localTipArrival(before,after,[t],[],project)).toBe(true);
   expect(localTipArrival(before,after,[t],[t],project)).toBe(false);
   expect(localTipArrival(before,after,[t],[],()=>[.8,.8])).toBe(false);
   expect(localTipArrival(after,after,[t],[],project)).toBe(false);
 });
});

it('admits a weak neural tip only with independent local foreground proof',()=>{
 const before=board(),after=board();
 for(let y=121;y<125;y++)for(let x=120;x<126;x++){
   const k=(y*W+x)*4;after.data[k]=240;after.data[k+1]=200;after.data[k+2]=50;
 }
 const t={...tip(600000),confidence:.34};
 expect(localTipArrival(before,after,[t],[],()=>[.48,.48])).toBe(false);
 expect(localTipArrival(before,after,[t],[],()=>[.48,.48],.30)).toBe(true);
 expect(localTipArrival(after,after,[t],[],()=>[.48,.48],.30)).toBe(false);
 const model=new IdleTipRecovery(250,350,.30);
 expect(model.observe([t],1000)).toEqual([]);
 expect(model.observe([t],1400)).toEqual([]);
 expect(model.observe([t],1800)).toHaveLength(1);
});

describe('one physical impact, one acknowledged score',()=>{
 const roi=new Uint8Array(W*W).fill(1);
 function settle(g:DartArrivalPermit,key:string,count:number,photo:TemporalFrame,start:number,id:number) {
   for(let i=0;i<7;i++)g.observe(key,count,photo,id+i,start+i*100,roi);
 }
 it('never creates a miss and another score from a stationary single throw, even with contradictory predictions',()=>{
   const g=new DartArrivalPermit(),empty=board(),one=board();shaft(one,70,90);
   settle(g,'v',0,empty,1000,1);
   settle(g,'v',0,one,1700,8);
   expect(g.available('v',0,2300)).toBe(true);
   const correct=tip(430000),phantom=tip(910000),other=tip(500000);
   const selected=g.choose([{...phantom,confidence:.6},correct,{...other,confidence:.7}],[]);
   expect(selected).toEqual(correct);
   expect(g.reserve('v',0,2300,correct)).toBe(true);
   expect(g.reserve('v',0,2301,phantom)).toBe(false);
   g.acknowledge('v',1);
   settle(g,'v',1,one,2400,15);
   settle(g,'v',1,one,3100,22);
   expect(g.available('v',1,3700)).toBe(false);
   expect(g.reserve('v',1,3700,other)).toBe(false);
 });
 it('permits three different arrivals and disarms after each acknowledgement',()=>{
   const g=new DartArrivalPermit(),a=board(),b=board(),c=board(),empty=board();
   shaft(a,70,90);shaft(b,70,90);shaft(b,70,100);
   shaft(c,70,90);shaft(c,70,100);shaft(c,140,160);
   settle(g,'v',0,empty,1000,1);
   for(const [n,frame] of [a,b,c].entries()){
     const start=2000+n*1800;
     settle(g,'v',n,frame,start,20+n*10);
     expect(g.available('v',n,start+600)).toBe(true);
     expect(g.reserve('v',n,start+600,tip(500000+n*20000))).toBe(true);
     g.acknowledge('v',n+1);
     expect(g.available('v',n+1,start+700)).toBe(false);
   }
 });
 it('cannot create a permit from a large hand movement, same decoded frame, or a different visit',()=>{
   const g=new DartArrivalPermit(),empty=board(),hand=board();
   for(let y=40;y<170;y++)for(let x=40;x<170;x++){
     const k=4*(y*W+x);hand.data[k]=250;hand.data[k+1]=170;hand.data[k+2]=80;
   }
   settle(g,'v',0,empty,1000,1);
   settle(g,'v',0,hand,1700,8);
   expect(g.available('v',0,2300)).toBe(false);
   g.acknowledge('new',0);
   expect(g.available('new',0,2500)).toBe(false);
 });
});

it('recovers a thin visible arrival only with distinct corroborating model photos and consumes that event',()=>{
 const permit=new DartArrivalPermit(),a=board(),b=board();
 for(let y=121;y<125;y++)for(let x=120;x<126;x++){
   const k=(y*W+x)*4;b.data[k]=240;b.data[k+1]=200;b.data[k+2]=50;
 }
 const t=tip(600000),project=()=>[.48,.48],clone={...b,data:b.data.slice()};
 permit.acknowledge('v',1);
 expect(permit.recoverLocatedArrival('v',1,1000,a,b,t,[],project)).toBe(false);
 expect(permit.recoverLocatedArrival('v',1,1400,a,b,t,[],project)).toBe(false);
 expect(permit.recoverLocatedArrival('v',1,1800,a,clone,t,[],project)).toBe(true);
 expect(permit.reserve('v',1,1800,t)).toBe(true);
 permit.acknowledge('v',2);
 expect(permit.recoverLocatedArrival('v',2,2400,b,clone,tip(700000),[t],project)).toBe(false);
 expect(permit.available('v',2,2400)).toBe(false);
});

it('prefers the physical arrival over a more confident unsupported prediction',()=>{
 const gate=new DartArrivalPermit(),before=board(),after=board();
 shaft(after,80,100);
 const real={...tip(600000),confidence:.82},phantom={...tip(700000),confidence:.94};
 const support=arrivalTipSupport(before,after,t=>t.x===real.x?[.35,.39]:[.80,.80]);
 expect(gate.choose([phantom,real],[],support)).toEqual(real);
});
it('assigns close existing identities before selecting a new dart',()=>{
 const gate=new DartArrivalPermit(),a=tip(500000),b=tip(515000),c=tip(700000);
 // The first old dart can match either detection, the second only one.
 // A globally optimal assignment retains both before choosing c.
 expect(gate.choose([tip(507000),tip(488000),c],[a,b])).toEqual(c);
});

it('scores one low-contrast dark arrival, never another score from the same unchanged shaft',()=>{
 const gate=new DartArrivalPermit(),empty=board(35),full=board(35),roi=new Uint8Array(W*W).fill(1);
 for(let y=88;y<=92;y++)for(let x=70;x<125;x++){
   const k=(y*W+x)*4;full.data[k]=full.data[k+1]=full.data[k+2]=53;
 }
 for(let i=0;i<7;i++)gate.observe('dark',0,empty,i+1,1000+i*100,roi);
 for(let i=0;i<7;i++)gate.observe('dark',0,full,i+8,1700+i*100,roi);
 expect(gate.available('dark',0,2300)).toBe(true);
 expect(gate.reserve('dark',0,2300,tip(500000))).toBe(true);
 gate.acknowledge('dark',1);
 for(let i=0;i<12;i++)gate.observe('dark',1,full,i+15,2400+i*100,roi);
 expect(gate.available('dark',1,3500)).toBe(false);
 expect(localTipArrival(empty,full,[tip(500000)],[],()=>[.29,.35])).toBe(true);
 expect(localTipArrival(full,full,[tip(600000)],[],()=>[.29,.35])).toBe(false);
});

describe('delayed recognition of three independent impacts',()=>{
 const roi=new Uint8Array(W*W).fill(1);
 const make=(old:TemporalFrame,x:number,y:number)=>{
   const f={...old,data:old.data.slice()};shaft(f,x,y);return f;
 };
 function settle(g:DartArrivalPermit,count:number,photo:TemporalFrame,start:number,id:number) {
   for(let i=0;i<8;i++)g.observe('delayed',count,photo,id+i,start+i*100,roi);
 }
 it('keeps distinct arrival snapshots when no model score is available until all three have landed',()=>{
   const gate=new DartArrivalPermit(),empty=board();
   const a=make(empty,50,70),b=make(a,65,125),c=make(b,95,180);
   settle(gate,0,empty,1000,1);
   settle(gate,0,a,1800,9);
   settle(gate,0,b,2800,17);
   settle(gate,0,c,3800,25);
   expect(gate.bufferedCount).toBe(3);
   const one=tip(440000,400000),two=tip(600000,510000),three=tip(780000,670000);
   const projection=(t:BoardTip)=>t===one?[.25,.273]:t===two?[.31,.488]:[.42,.703];
   const all=[three,two,one],known:BoardTip[]=[];
   for(const [index,expected] of [one,two,three].entries()){
     const when=8000+index*1000;
     const support=arrivalTipSupport(gate.beforePhoto,gate.impactPhoto,projection);
     const chosen=gate.choose(all,known,support);
     expect(chosen).toEqual(expected);
     expect(gate.reserve('delayed',index,when,chosen!)).toBe(true);
     gate.acknowledge('delayed',index+1);
     known.push(expected);
     expect(gate.bufferedCount).toBe(2-index);
   }
   expect(gate.available('delayed',3,12000)).toBe(false);
 });
 it('does not retain buffered scores across a new visit or broad retrieval motion',()=>{
   const gate=new DartArrivalPermit(),empty=board(),a=make(empty,50,70),b=make(a,65,125);
   settle(gate,0,empty,1000,1);settle(gate,0,a,1800,9);settle(gate,0,b,2800,17);
   expect(gate.bufferedCount).toBe(2);
   settle(gate,0,board(220),3800,25);
   expect(gate.bufferedCount).toBe(0);
   gate.acknowledge('other',0);
   expect(gate.available('other',0,5000)).toBe(false);
 });
});

it('allows an already independently confirmed strong tip with new local foreground without two further scans',()=>{
 const permit=new DartArrivalPermit(),a=board(),b=board();
 shaft(b,80,100);
 const t={...tip(600000),confidence:.9},project=()=>[.35,.39];
 expect(permit.recoverLocatedArrival('v',0,1000,a,b,t,[],project,true)).toBe(true);
 expect(permit.reserve('v',0,1000,t)).toBe(true);
 permit.acknowledge('v',1);
 expect(permit.recoverLocatedArrival('v',1,1600,b,b,tip(700000),[t],project,true)).toBe(false);
});
it('retires an unresolved impact after 2.4 seconds without dropping the independently witnessed later dart',()=>{
 const gate=new DartArrivalPermit(),empty=board(),a=board(),b=board(),roi=new Uint8Array(W*W).fill(1);
 shaft(a,50,70);shaft(b,50,70);shaft(b,65,125);
 for(const [index,photo] of [empty,a,b].entries()){
   for(let i=0;i<8;i++)gate.observe('v',0,photo,index*8+i+1,1000+index*1000+i*100,roi);
 }
 expect(gate.bufferedCount).toBe(2);
 const first=gate.impactPhoto;
 expect(gate.retireUnresolvedHead(3500)).toBe(false);
 expect(gate.retireUnresolvedHead(5100)).toBe(true);
 expect(gate.impactPhoto).not.toBe(first);
 expect(gate.bufferedCount).toBe(1);
 const t=tip(600000),support=arrivalTipSupport(gate.beforePhoto,gate.impactPhoto,()=>[.31,.488]);
 expect(gate.choose([t],[],support)).toEqual(t);
 expect(gate.reserve('v',0,5100,t)).toBe(true);
 gate.acknowledge('v',1);
 expect(gate.bufferedCount).toBe(0);
});


describe('real-device missed third dart with no sampled impact',()=>{
  it('allows an independently confirmed weak third dart only with substantial local foreground',()=>{
    const gate=new DartArrivalPermit(),before=board(),after=board();
    shaft(before,30,45);shaft(before,50,60);
    shaft(after,30,45);shaft(after,50,60);shaft(after,140,160);
    const old=[tip(410000,410000),tip(460000,450000)];
    const third={...tip(720000,650000),confidence:.38};
    const project=()=>[.57,.625];
    const model=new IdleTipRecovery(250,350,.30);
    expect(model.observe([third],1000)).toEqual([]);
    expect(model.observe([third],1400)).toEqual([]);
    const stable=model.observe([third],1800);
    expect(stable).toHaveLength(1);
    gate.acknowledge('v',2);
    expect(gate.bufferedCount).toBe(0);
    expect(gate.recoverLocatedArrival('v',2,1800,before,after,third,old,project,true)).toBe(true);
    expect(gate.reserve('v',2,1800,third)).toBe(true);
    gate.acknowledge('v',3);
    expect(gate.available('v',3,2100)).toBe(false);
  });
  it('rejects an independently confirmed weak hallucination on an unchanged board',()=>{
    const gate=new DartArrivalPermit(),a=board();
    shaft(a,140,160);
    const t={...tip(720000,650000),confidence:.38};
    expect(gate.recoverLocatedArrival('v',2,1800,a,a,t,[],()=>[.57,.625],true)).toBe(false);
  });
  it('rejects weak old tip jitter and foreground at another point',()=>{
    const gate=new DartArrivalPermit(),a=board(),b=board();shaft(b,140,160);
    const t={...tip(720000,650000),confidence:.38};
    expect(gate.recoverLocatedArrival('v',2,1800,a,b,t,[tip(721000,650000)],()=>[.57,.625],true)).toBe(false);
    expect(gate.recoverLocatedArrival('v',2,1800,a,b,t,[],()=>[.15,.15],true)).toBe(false);
  });
  it('keeps old tips available for identity matching, but filters unsupported newcomers',()=>{
    const gate=new DartArrivalPermit(),old=tip(500000);
    const real={...tip(650000),confidence:.38},phantom=tip(750000);
    expect(gate.choose([old,phantom,real],[old],undefined,t=>t===real)).toEqual(real);
    expect(gate.choose([old,phantom],[old],undefined,()=>false)).toBeNull();
  });
});

describe('isolated difficult-dart fallback',()=>{
  it('does not run on first dart, completed visits, pending primary scores, or unchanged scenes',()=>{
    const gate=new DifficultDartProbe(),a=board(),b=board();shaft(b,90,100);
    expect(gate.claim('v',0,4000,1000,{},a,b,false)).toBe(false);
    expect(gate.claim('v',3,4000,1000,{},a,b,false)).toBe(false);
    expect(gate.claim('v',1,4000,1000,{},a,b,true)).toBe(false);
    expect(gate.claim('v',1,4000,1000,{},a,a,false)).toBe(false);
    expect(gate.claim('v',1,4900,1000,{},a,board(220),false)).toBe(false);
  });
  it('runs only on distinct completed scans with new pixels and a stalled later slot',()=>{
    const gate=new DifficultDartProbe(),a=board(),b=board();shaft(b,90,100);
    const one={},two={};
    expect(gate.claim('v',1,1500,1000,one,a,b,false)).toBe(false);
    expect(gate.claim('v',1,2900,1000,one,a,b,false)).toBe(true);
    expect(gate.claim('v',1,3800,1000,one,a,b,false)).toBe(false);
    expect(gate.claim('v',1,3300,1000,two,a,b,false)).toBe(false);
    expect(gate.claim('v',1,3900,1000,two,a,b,false)).toBe(true);
    expect(gate.claim('v',2,4200,4000,{},b,b,false)).toBe(false);
  });
  it('recovers independently resolved close darts without lowering the primary threshold',()=>{
    const gate=new DartArrivalPermit(),a=board(),b=board();shaft(b,80,100);
    const old=tip(500000),oldSeen=tip(500500),close=tip(508000);
    const project=()=>[.35,.39];
    expect(gate.recoverLocatedArrival('v',1,2000,a,b,close,[old],project,true)).toBe(false);
    expect(separateCloseTip([close],[old],()=>1)).toBeNull();
    expect(separateCloseTip([oldSeen,close],[old],()=>0)).toBeNull();
    expect(gate.recoverCloseArrival('v',1,2000,a,b,[oldSeen,close],[old],project)).toBe(close);
    expect(gate.reserve('v',1,2000,close)).toBe(true);
    gate.acknowledge('v',2);
    expect(gate.recoverCloseArrival('v',2,3000,b,b,[oldSeen,close,tip(520000)],[old,close],project)).toBeNull();
  });
  it('requires an actual newly visible shaft for hidden recovery',()=>{
    const gate=new DartArrivalPermit(),a=board(),b=board();shaft(b,90,100);
    const guess={x:88/W,y:100/W,confidence:.85,length:40,area:100,changeFraction:.003,
      obscured:true,axis:{x:-1,y:0,ratio:2},
      hiddenRange:{startX:90/W,startY:100/W,endX:86/W,endY:100/W}};
    expect(gate.recoverHiddenShaft('v',1,2000,a,a,guess)).toBe(false);
    expect(gate.recoverHiddenShaft('v',1,2000,a,b,{...guess,hiddenRange:undefined})).toBe(false);
    expect(gate.recoverHiddenShaft('v',1,2000,a,b,guess)).toBe(true);
    const estimated={...tip(500000),estimate:{visitKey:'v',expectedCount:1}};
    expect(gate.reserve('v',1,2000,estimated)).toBe(true);
    gate.acknowledge('v',2);
    expect(gate.recoverHiddenShaft('v',2,3000,b,b,guess)).toBe(false);
  });
});

describe('v6.4.13 real phone: S17 and S4 confirmed, no physical impact, zero scores',()=>{
  const s17={...tip(220000,290000),confidence:.97};
  const s4={...tip(750000,720000),confidence:.94};
  it('recovers each visible new dart once even if motion and pixel comparisons fail',()=>{
    const recovery=new ConfirmedModelRecovery(),permit=new DartArrivalPermit(),photo=board();
    const known:BoardTip[]=[];
    for(const count of [0,1]){
      const start=1000+count*1500;
      expect(recovery.observe('v',count,start,{},[s17,s4],known,true)).toBeNull();
      expect(recovery.observe('v',count,start+350,{},[s17,s4],known,true)).toBeNull();
      const candidate=recovery.observe('v',count,start+700,{},[s17,s4],known,true);
      expect(candidate).toEqual(count===0?s17:s4);
      expect(permit.available('v',count,start+700)).toBe(false);
      expect(permit.recoverConfirmedModel('v',count,start+700,photo,candidate!)).toBe(true);
      expect(permit.reserve('v',count,start+700,candidate!)).toBe(true);
      expect(permit.recoverConfirmedModel('v',count,start+710,photo,candidate!)).toBe(false);
      permit.acknowledge('v',count+1);known.push(candidate!);
    }
    for(let i=0;i<5;i++)
      expect(recovery.observe('v',2,5000+i*350,{},[s17,s4],known,true)).toBeNull();
  });
  it('does not invent darts from a missing known point, low confidence, or unstable observations',()=>{
    const r=new ConfirmedModelRecovery();
    for(let i=0;i<5;i++){
      expect(r.observe('v',1,1000+i*400,{},[s4],[s17],true)).toBeNull();
      expect(r.observe('w',0,1000+i*400,{},[{...s4,confidence:.84}],[],true)).toBeNull();
    }
    for(let i=0;i<6;i++)
      expect(r.observe('x',0,4000+i*400,{},i%2?[s4]:[s17],[],true)).toBeNull();
  });
  it('requires a verified reference and distinct completed current frames',()=>{
    const r=new ConfirmedModelRecovery(),frame={};
    for(let i=0;i<4;i++)
      expect(r.observe('v',0,1000+i*400,{},[s17],[],false)).toBeNull();
    expect(r.observe('v',0,3000,frame,[s17],[],true)).toBeNull();
    expect(r.observe('v',0,3400,frame,[s17],[],true)).toBeNull();
    expect(r.observe('v',0,3800,{},[s17],[],true)).toBeNull();
    expect(r.observe('v',0,4200,{},[s17],[],true)).toEqual(s17);
  });
  it('does not reuse a recovered report across a completed visit',()=>{
    const p=new DartArrivalPermit(),photo=board();
    expect(p.recoverConfirmedModel('v',0,1000,photo,s17)).toBe(true);
    expect(p.reserve('v',0,1000,s17)).toBe(true);
    p.acknowledge('next',0);
    expect(p.available('next',0,1500)).toBe(false);
  });
});

it('does not let a repeated .84-.86 false third tip block or duplicate a .99 real dart',()=>{
  const r=new ConfirmedModelRecovery(),old={...tip(500000,780000),confidence:.91},
    real={...tip(500000,735000),confidence:.99},phantom={...tip(525000,775000),confidence:.86};
  expect(r.observe('v',1,1000,{},[old,real,phantom],[old],true)).toBeNull();
  expect(r.observe('v',1,1400,{},[old,real,{...phantom,confidence:.84}],[old],true)).toBeNull();
  expect(r.observe('v',1,1800,{},[old,real,phantom],[old],true)).toEqual(real);
  for(let i=0;i<6;i++)
    expect(r.observe('v',2,2200+i*400,{},[old,real,phantom],[old,real],true)).toBeNull();
});

describe('higher-resolution local evidence for weak but real detections',()=>{
  const S=512;
  function fine(value=37):TemporalFrame{
    const data=new Uint8Array(S*S*4);
    for(let i=0;i<S*S;i++){data[4*i]=data[4*i+1]=data[4*i+2]=value;data[4*i+3]=255;}
    return {width:S,height:S,data};
  }
  function thin(photo:TemporalFrame,x=255,y=255){
    for(let j=0;j<20;j++)for(let k=0;k<2;k++){
      const i=4*((y+k)*S+x+j);
      photo.data[i]=photo.data[i+1]=photo.data[i+2]=55;
    }
  }
  it('detects a thin low-contrast shaft but rejects identical frames and uniform exposure changes',()=>{
    const a=fine(),b=fine();thin(b);
    expect(detailedTipEvidence(a,b,[.5,.5],[.5,.5])).toBe(true);
    expect(detailedTipEvidence(b,b,[.5,.5],[.5,.5])).toBe(false);
    expect(detailedTipEvidence(a,fine(55),[.5,.5],[.5,.5])).toBe(false);
    expect(detailedTipEvidence(a,b,[.25,.25],[.25,.25])).toBe(false);
    expect(detailedTipEvidence(board(),board(),[.5,.5],[.5,.5])).toBe(false);
  });
  it('compares a corresponding point at distinct calibrated camera poses',()=>{
    const a=fine(),b=fine();thin(a);thin(b,265,262);
    expect(detailedTipEvidence(a,b,[255/511,255/511],[265/511,262/511])).toBe(false);
    const empty=fine();expect(detailedTipEvidence(empty,b,[255/511,255/511],[265/511,262/511])).toBe(true);
  });
  it('scores a moderate candidate after repeated local support, even when an unrelated phantom is present',()=>{
    const a=fine(),b=fine();thin(b);
    const recovery=new DetailedArrivalRecovery(),permit=new DartArrivalPermit(),low=board();
    const dart={...tip(500000),confidence:.73},phantom={...tip(700000),confidence:.89};
    const project=(p:BoardTip)=>p.x===dart.x?[.5,.5]:[.75,.75];
    expect(recovery.observe('v',0,1000,{},a,project,[],[],true)).toBeNull();
    const first={};
    expect(recovery.observe('v',0,1400,first,b,project,[phantom,dart],[],false)).toBeNull();
    expect(recovery.observe('v',0,1600,first,b,project,[phantom,dart],[],false)).toBeNull();
    const candidate=recovery.observe('v',0,1700,{},b,project,[phantom,dart],[],false);
    expect(candidate).toEqual(dart);
    expect(permit.recoverDetailedModel('v',0,1700,low,candidate!)).toBe(true);
    expect(permit.reserve('v',0,1700,candidate!)).toBe(true);
    recovery.notePending('v',0,b,project,low);
    permit.acknowledge('v',1);recovery.acknowledge('v',1,low);
    for(let i=0;i<5;i++)expect(recovery.observe('v',1,2100+i*300,{},b,project,[dart,phantom],[dart],false)).toBeNull();
  });
  it('never upgrades a missed or manually edited acknowledgment to an occupied reference',()=>{
    const recovery=new DetailedArrivalRecovery(),a=fine(),b=fine();thin(b);
    const d={...tip(500000),confidence:.70},other={...tip(700000),confidence:.72},project=()=>[.5,.5];
    recovery.observe('v',0,1000,{},a,project,[],[],true);
    recovery.notePending('v',0,b,project,board());
    recovery.acknowledge('v',1,null);
    for(let i=0;i<4;i++)expect(recovery.observe('v',1,2000+i*300,{},b,project,[other],[d],false)).toBeNull();
  });
});

it('undo retains the acknowledged physical scene and rejects stale pending checkpoints',()=>{
  const gate=new ScoringSceneGate(),empty=board(),occupied=board(),later=board();
  shaft(occupied);shaft(later);shaft(later,80,150);
  gate.prime('v',empty);
  expect(gate.allow('v',0,[tip(500000)],occupied,1000,true)).toBe(true);
  expect(gate.acknowledge('v',1)).toBe(occupied);
  expect(gate.allow('v',1,[tip(650000)],later,2000,true)).toBe(true);
  gate.acknowledge('v',0);
  expect(gate.acceptedPhoto).toBe(occupied);
  expect(gate.hasPendingReport(2200)).toBe(false);
  expect(gate.allow('v',0,[tip(650000)],later,2300,true)).toBe(true);
  expect(gate.acknowledge('v',1)).toBe(later);
});

describe('conservative detailed scoring on narrow scoring beds',()=>{
  const S=512;
  function fine():TemporalFrame{
    const data=new Uint8Array(S*S*4);
    for(let i=0;i<S*S;i++){data[4*i]=data[4*i+1]=data[4*i+2]=37;data[4*i+3]=255;}
    return {width:S,height:S,data};
  }
  function stroke(photo:TemporalFrame,x:number,y:number){
    for(let j=0;j<18;j++)for(let k=0;k<3;k++){
      const i=4*((y+k)*S+x+j);
      photo.data[i]=photo.data[i+1]=photo.data[i+2]=100;
    }
  }
  for(const [name,y] of [['bull',510000],['triple',726000]] as const){
    it(name+': does not promote a nearby prediction through ordinary detailed recovery',()=>{
      const first=tip(500000,y),second={...tip(508000,y),confidence:.95};
      const empty=fine(),one=fine(),two=fine(),low=board();
      stroke(one,250,250);stroke(two,250,250);stroke(two,255,260);
      const project=(p:BoardTip)=>[.5+(p.x-500000)/800000,.5];
      const r=new DetailedArrivalRecovery();
      r.observe('v',0,1000,{},empty,project,[],[],true);
      r.notePending('v',0,one,project,low);
      r.acknowledge('v',1,low);
      // Old point by itself, or a single displaced interpretation, is not a new dart.
      expect(r.observe('v',1,1500,{},two,project,[second],[first],false)).toBeNull();
      expect(r.observe('v',1,1800,{},two,project,[second],[first],false)).toBeNull();
      expect(r.observe('v',1,2100,{},two,project,[first,second],[first],false)).toBeNull();
      expect(r.observe('v',1,2400,{},two,project,[first,second],[first],false)).toBeNull();
      expect(r.observe('v',1,2700,{},two,project,[first,second],[first],false)).toBeNull();
    });
  }
});

describe('unresolved single-impact recovery against the accepted scene',()=>{
  function stale(){
    const gate=new DartArrivalPermit(),a=board(),first=board(),next=board();
    const roi=new Uint8Array(W*W).fill(1);
    shaft(first,50,70);shaft(next,140,160);
    for(const [index,photo] of [a,first].entries()){
      for(let i=0;i<8;i++)gate.observe('v',0,photo,index*8+i+1,1000+index*1000+i*100,roi);
    }
    return {gate,a,first,next};
  }
  it('rebinds a stale unmatched event to a distinct confirmed physical point',()=>{
    const {gate,a,next}=stale(),t=tip(700000,650000),project=()=>[.57,.625];
    expect(gate.bufferedCount).toBe(1);
    expect(gate.recoverStaleSingleImpact('v',0,3000,a,next,[t],[],project)).toBeNull();
    expect(gate.recoverStaleSingleImpact('v',0,5100,a,next,[t],[],project)).toEqual(t);
    expect(gate.beforePhoto).toBe(a);
    expect(gate.impactPhoto).toBe(next);
    expect(gate.reserve('v',0,5100,t)).toBe(true);
    expect(gate.recoverStaleSingleImpact('v',0,8000,a,next,[t],[],project)).toBeNull();
  });
  it('cannot invent a new dart from an unchanged board or replace a claimed event',()=>{
    const {gate,a,first}=stale(),t=tip(700000,650000),project=()=>[.57,.625];
    expect(gate.recoverStaleSingleImpact('v',0,5100,a,a,[t],[],project)).toBeNull();
    expect(gate.recoverStaleSingleImpact('v',0,5100,a,first,[t],[],project)).toBeNull();
  });
  it('does not discard queued throws to rescue a later candidate',()=>{
    const {gate,a,first,next}=stale(),roi=new Uint8Array(W*W).fill(1);
    shaft(next,50,70);
    for(let i=0;i<8;i++)gate.observe('v',0,next,17+i,3000+i*100,roi);
    expect(gate.bufferedCount).toBe(2);
    expect(gate.recoverStaleSingleImpact('v',0,6000,a,next,[tip(700000)],[],()=>[.57,.625])).toBeNull();
    expect(gate.bufferedCount).toBe(2);
    expect(gate.impactPhoto).toBe(first);
  });
});
