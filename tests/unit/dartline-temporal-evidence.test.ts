import {describe,expect,it} from 'vitest';
import {detectTemporalDart,detectFragmentedArrival,PersistentDartEvidence,ShaftDirectionCalibration,enhanceDarkDartPixels,localColorResidual,TemporalDartTracker,extrapolateOccludedTip,type TemporalFrame,type TemporalGuess} from '../../src/client/lib/temporalDartEvidence';
const W=256,H=256;
function blank(value=90):TemporalFrame {
  const data=new Uint8Array(W*H*4);
  for(let i=0;i<W*H;i++){data[4*i]=value;data[4*i+1]=value;data[4*i+2]=value;data[4*i+3]=255;}
  return {width:W,height:H,data};
}
function dot(frame:TemporalFrame,x:number,y:number,r:number,v=238) {
  for(let yy=Math.max(0,y-r);yy<=Math.min(H-1,y+r);yy++)
    for(let xx=Math.max(0,x-r);xx<=Math.min(W-1,x+r);xx++) {
      const k=4*(yy*W+xx);
      frame.data[k]=v;frame.data[k+1]=v;frame.data[k+2]=v;
    }
}
function dart(frame:TemporalFrame,tipX:number,tipY:number,behind=false) {
  // Thin shaft with a wider flight opposite the entry point.
  for(let x=tipX;x<=tipX+65;x++) {
    if(behind && x<tipX+12)continue; // tip obscured by older dart
    dot(frame,x,tipY+Math.round((x-tipX)*0.13),1);
  }
  for(let x=tipX+54;x<=tipX+70;x++)
    dot(frame,x,tipY+Math.round((x-tipX)*0.13),5);
}
function covers(frame:TemporalFrame,x0:number,y0:number,x1:number,y1:number) {
  for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
    const k=4*(y*W+x);frame.data[k]=160;frame.data[k+1]=120;frame.data[k+2]=90;
  }
}
describe('on-phone temporal shaft detector, independent of neural network',()=>{
 it('finds a newly arrived shaft with correct approximate tip and no model keypoint',()=>{
   const a=blank(),b=blank();dart(b,58,90);
   const guess=detectTemporalDart(a,b);
   expect(guess).not.toBeNull();
   expect(guess!.length).toBeGreaterThan(40);
   expect(guess!.area).toBeGreaterThan(25);
   expect(guess!.x*W).toBeGreaterThan(43);
   expect(guess!.x*W).toBeLessThan(81);
   expect(guess!.y*H).toBeGreaterThan(80);
   expect(guess!.y*H).toBeLessThan(110);
 });
 it('makes a tentative estimate when the point is hidden but a new shaft is visible',()=>{
   const a=blank(),b=blank();dart(b,58,90,true);
   const guess=detectTemporalDart(a,b);
   expect(guess).not.toBeNull();
   expect(guess!.x*W).toBeGreaterThan(58);
   expect(guess!.x*W).toBeLessThan(93);
 });
 it('recognizes a vivid shaft whose color changes but luminance stays nearly identical',()=>{
   const a=blank(95),b=blank(95);dart(b,58,90);
   for(let i=0;i<W*H;i++){
     const k=4*i;
     if(b.data[k]===238){b.data[k]=200;b.data[k+1]=50;b.data[k+2]=50;}
   }
   expect(detectTemporalDart(a,b)).not.toBeNull();
 });
 it('rejects large uniform cast shadows while still keeping colored dart shape',()=>{
   const a=blank(100),b=blank(100);
   for(let y=60;y<200;y++)for(let x=30;x<60;x++){
     const k=4*(y*W+x);
     b.data[k]=80;b.data[k+1]=80;b.data[k+2]=80;
   }
   expect(detectTemporalDart(a,b)).toBeNull();
 });
 it('detects the new shaft despite harmless per-pixel sensor noise',()=>{
   const a=blank(100),b=blank(100);dart(b,58,90);
   for(let i=0;i<W*H;i++){
     const k=4*i,jitter=((i*37)%13)-6;
     for(let c=0;c<3;c++)b.data[k+c]=Math.max(0,Math.min(255,b.data[k+c]+jitter));
   }
   expect(detectTemporalDart(a,b)).not.toBeNull();
 });
 it('does not mistake a stationary empty board or uniform auto-exposure change for a dart',()=>{
   expect(detectTemporalDart(blank(),blank())).toBeNull();
   expect(detectTemporalDart(blank(90),blank(121))).toBeNull();
 });
 it('does not call a large hand covering the board a dart',()=>{
   const a=blank(),b=blank();covers(b,35,40,180,185);
   expect(detectTemporalDart(a,b)).toBeNull();
 });
 it('returns one proposal only after the new scene settles, not every frame',()=>{
   const tracker=new TemporalDartTracker();const a=blank(),b=blank();dart(b,70,100);
   expect(tracker.observe(a,1000)).toBeNull();
   expect(tracker.observe(b,1230)).toBeNull();
   expect(tracker.observe(b,1470)).toBeNull();
   expect(tracker.observe(b,1710)).not.toBeNull();
   for(const now of [1950,2190,2430,2670])
      expect(tracker.observe(b,now)).toBeNull();
 });
 it('recovers an exposed 22-pixel shaft previously discarded as insignificant',()=>{
   const tracker=new TemporalDartTracker(),a=blank(),b=blank();
   for(let x=80;x<102;x++)dot(b,x,105,0);
   expect(tracker.observe(a,1000)).toBeNull();
   expect(tracker.observe(b,1240)).toBeNull();
   expect(tracker.observe(b,1480)).toBeNull();
   const recovered=tracker.observe(b,1720);
   expect(recovered).not.toBeNull();
   expect(recovered!.obscured).toBe(true);
   expect(tracker.observe(b,1960)).toBeNull();
 });
 it('extends the visible front end into the previous dart silhouette only',()=>{
   const empty=blank(),before=blank();
   for(let y=98;y<=102;y++)for(let x=75;x<=79;x++)dot(before,x,y,0);
   const shaft:TemporalGuess={x:80/W,y:100/H,axis:{x:-1,y:0,ratio:2.5},
     confidence:.88,length:45,area:80,changeFraction:.003,obscured:false};
   const hidden=extrapolateOccludedTip(shaft,before,empty);
   expect(hidden.obscured).toBe(true);
   expect(hidden.x).toBeLessThan(shaft.x);
   expect(hidden.hiddenRange).toBeDefined();
   expect(extrapolateOccludedTip(shaft,empty,empty)).toEqual(shaft);
   expect(extrapolateOccludedTip({...shaft,axis:{x:1,y:0,ratio:2.5}},before,empty).hiddenRange).toBeUndefined();
 });
 it('detects a dark metallic shaft and ignores isolated changing sensor pixels',()=>{
   const tracker=new TemporalDartTracker(),a=blank(180),b=blank(180);
   for(let x=60;x<115;x++)dot(b,x,105,1,133);
   for(let x=106;x<120;x++)dot(b,x,105,4,133);
   const noise=(f:TemporalFrame,offset:number)=>{
     const out={...f,data:f.data.slice()};
     for(let y=10;y<240;y+=12)for(let x=10;x<240;x+=12)
       dot(out,x+offset,y,0,240);
     return out;
   };
   tracker.observe(noise(a,0),1000);
   expect(tracker.observe(noise(b,1),1200)).toBeNull();
   expect(tracker.observe(noise(b,2),1400)).toBeNull();
   expect(tracker.observe(noise(b,3),1600)).not.toBeNull();
 });
 it('tracks a second dart partially overlapping an earlier shaft',()=>{
   const tracker=new TemporalDartTracker();const a=blank(),b=blank();
   dart(b,62,90);tracker.observe(a,1000);tracker.observe(b,1240);
   tracker.observe(b,1480);expect(tracker.observe(b,1720)).not.toBeNull();
   const c={width:W,height:H,data:b.data.slice()};
   dart(c,78,120,true);
   tracker.observe(c,2200);tracker.observe(c,2450);
   expect(tracker.observe(c,2700)).not.toBeNull();
 });
 it('ignores an off-board moving shaft even if it is visually bigger',()=>{
   const a=blank(),b=blank();
   // Two newly moved objects: only the right one is on the mapped board.
   dart(b,33,71);dart(b,148,145);
   const found=detectTemporalDart(a,b,(x)=>x>.5);
   expect(found).not.toBeNull();
   expect(found!.x).toBeGreaterThan(.5);
   expect(detectTemporalDart(a,b,(_x,y)=>y<.05)).toBeNull();
 });
 it('filters a wall dart while preserving the next genuine board dart',()=>{
   const tracker=new TemporalDartTracker();
   const a=blank(),b=blank();dart(b,33,71);dart(b,148,145);
   tracker.observe(a,1000, x=>x>.5);
   tracker.observe(b,1250,x=>x>.5);
   tracker.observe(b,1500,x=>x>.5);
   const found=tracker.observe(b,1750,x=>x>.5);
   expect(found).not.toBeNull();
   expect(found!.x).toBeGreaterThan(.5);
 });
 it('rejects an invalid frame and never accesses out-of-range pixels',()=>{
   expect(detectTemporalDart(blank(),{width:30,height:30,data:new Uint8Array(25)})).toBeNull();
 });
});

describe('local registration of real-camera-like patterned scenes',()=>{
 it('separates a moving board texture from a newly arrived flight',()=>{
   const a=blank(),b=blank(),full=blank();
   const texture=(f:TemporalFrame,shift:number)=>{
     for(let y=0;y<H;y++)for(let x=0;x<W;x++){
       const k=(y*W+x)*4,v=((Math.floor((x+shift)/11)+Math.floor(y/13))%2)?160:45;
       f.data[k]=v;f.data[k+1]=v;f.data[k+2]=v;
     }
   };
   texture(a,0);texture(b,2);texture(full,2);
   for(let y=100;y<108;y++)for(let x=110;x<120;x++){
     const k=(y*W+x)*4;full.data[k]=30;full.data[k+1]=200;full.data[k+2]=80;
   }
   expect(localColorResidual(a,b).largest).toBeLessThan(26);
   expect(localColorResidual(a,full).largest).toBeGreaterThanOrEqual(26);
   expect(localColorResidual(full,b).fraction).toBeLessThan(.025);
 });
});

describe('persistent physical arrivals when the neural model cannot see a tip',()=>{
 function separated(frame:TemporalFrame,x:number,y:number){
   for(let i=0;i<11;i++)dot(frame,x+i,y,1);
   for(let i=18;i<26;i++)dot(frame,x+i,y,4);
 }
 it('joins a separated barrel/flight while keeping the estimate at the narrow end',()=>{
   const empty=blank(),full=blank();separated(full,58,90);
   const g=detectFragmentedArrival(empty,full,empty,null);
   expect(g).not.toBeNull();
   expect(g!.x*W).toBeLessThan(68);
   expect(g!.length).toBeGreaterThan(20);
 });
 it('requires fresh consistent frames and does not count the same shaft after acknowledgment',()=>{
   const empty=blank(),full=blank();separated(full,58,90);
   const gate=new PersistentDartEvidence(),label=()=> 'S20';
   expect(gate.observe('v',0,empty,full,empty,null,1,1000,undefined,label)).toBeNull();
   expect(gate.observe('v',0,empty,full,empty,null,1,1500,undefined,label)).toBeNull();
   expect(gate.observe('v',0,empty,full,empty,null,2,1500,undefined,label)).toBeNull();
   expect(gate.observe('v',0,empty,full,empty,null,3,1850,undefined,label)).not.toBeNull();
   expect(gate.observe('v',1,full,full,empty,null,4,2200,undefined,label)).toBeNull();
   expect(gate.observe('v',1,full,full,empty,null,5,2500,undefined,label)).toBeNull();
   expect(gate.observe('v',1,full,empty,empty,null,6,2900,undefined,label)).toBeNull();
 });
 it('can recover a nearby additional shaft even though the known tip remains in the photo',()=>{
   const empty=blank(),first=blank(),second=blank();
   separated(first,58,90);separated(second,58,90);separated(second,63,104);
   const gate=new PersistentDartEvidence();
   expect(gate.observe('v',1,first,second,empty,null,1,1000)).toBeNull();
   expect(gate.observe('v',1,first,second,empty,null,2,1450)).toBeNull();
   expect(gate.observe('v',1,first,second,empty,null,3,1900)).not.toBeNull();
 });
 it('does not auto-estimate when the projected scoring bed changes or a hand covers the board',()=>{
   const empty=blank(),full=blank(),hand=blank();separated(full,58,90);covers(hand,40,40,150,150);
   const gate=new PersistentDartEvidence();
   gate.observe('v',0,empty,full,empty,null,1,1000,undefined,()=> 'S20');
   gate.observe('v',0,empty,full,empty,null,2,1450,undefined,()=> 'T20');
   expect(gate.observe('v',0,empty,full,empty,null,3,1900,undefined,()=> 'S20')).toBeNull();
   expect(gate.observe('v',0,empty,hand,empty,null,4,2300)).toBeNull();
   expect(gate.observe('v',0,empty,full,null,null,5,2700)).toBeNull();
 });
});

it('learns endpoint polarity from a nearby confirmed model tip, not from an unrelated region',()=>{
 const calibration=new ShaftDirectionCalibration();
 const raw:TemporalGuess={x:.6,y:.35,confidence:.82,length:32,area:100,
   changeFraction:.003,obscured:false,axis:{x:1,y:0,ratio:2}};
 // The physical residual is wider at the actual tip than at the flight.
 // An acknowledged model hit identifies its opposite end.
 expect(calibration.learn(raw,[.475,.35])).toBe(true);
 const corrected=calibration.orient(raw);
 expect(corrected.x).toBeCloseTo(.475,3);
 expect(corrected.axis!.x).toBe(-1);
 expect(calibration.orient({...raw,y:.85}).axis!.x).toBe(1);
 calibration.reset();
 expect(calibration.orient(raw).axis!.x).toBe(1);
});

it('recovers a shaft that flickers across frames using current-supported consensus, not old pixels',()=>{
 const empty=blank(),full=blank(),partial=blank();
 for(let i=0;i<11;i++)dot(full,58+i,90,1);
 for(let i=18;i<26;i++){dot(full,58+i,90,4);dot(partial,58+i,90,4);}
 const gate=new PersistentDartEvidence(),observe=(frame:TemporalFrame,id:number)=>
   gate.observe('visit',0,empty,frame,empty,null,id,1000+(id-1)*320,undefined,()=> 'S20');
 expect(observe(full,1)).toBeNull();
 expect(observe(full,2)).toBeNull();
 expect(observe(partial,3)).toBeNull();
 expect(observe(full,4)).toBeNull();
 expect(observe(full,5)).not.toBeNull();
 expect(observe(empty,6)).toBeNull();
});

describe('dark-bed contrast regression',()=>{
 it('retains a faint dark shaft edge while the old absolute threshold rejects it',()=>{
   const empty=blank(35),full=blank(35);
   for(let x=58;x<123;x++)dot(full,x,91,1,53);
   for(let x=113;x<125;x++)dot(full,x,91,4,53);
   expect(localColorResidual(empty,full,null,26,2).largest).toBe(0);
   const recovered=localColorResidual(empty,full,null,26,2,true);
   expect(recovered.largest).toBeGreaterThanOrEqual(26);
   expect(detectFragmentedArrival(empty,full,empty,null)).not.toBeNull();
 });
 it('ignores dark noise, exposure shifts and unchanged dark pixels',()=>{
   const empty=blank(35),noisy=blank(42);
   for(let i=0;i<W*H;i++){
     const k=i*4;
     noisy.data[k]+=i%5-2;noisy.data[k+1]+=i%3-1;
   }
   expect(localColorResidual(empty,noisy,null,26,2,true).largest).toBe(0);
   expect(localColorResidual(noisy,noisy,null,26,2,true).largest).toBe(0);
 });
 it('does not lower the threshold on a cream bed',()=>{
   const cream=blank(170),low=blank(170),full=blank(170);
   for(let x=58;x<123;x++){dot(low,x,91,1,188);dot(full,x,91,1,70);}
   expect(localColorResidual(cream,low,null,26,2,true).largest).toBe(0);
   expect(localColorResidual(cream,full,null,26,2,true).bin)
     .toEqual(localColorResidual(cream,full,null,26,2).bin);
 });
 it('enhances dark detail while preserving light pixels, alpha and geometry',()=>{
   const pixels=new Uint8ClampedArray([30,30,30,255,48,48,48,255,185,185,185,255]);
   enhanceDarkDartPixels(pixels,3,1);
   expect(pixels[4]-pixels[0]).toBeGreaterThan(18);
   expect([...pixels.slice(8)]).toEqual([185,185,185,255]);
   expect(pixels[3]).toBe(255);expect(pixels[7]).toBe(255);
 });
});
