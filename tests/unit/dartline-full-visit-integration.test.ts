import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {ScoringSession} from '../../src/server/scoring/session';
import {makeMatch} from '../helpers';
import type {MatchState} from '../../src/shared/types';
import type {BoardTip} from '../../src/shared/vision/types';
import {TemporalDartTracker,PersistentDartEvidence,type TemporalFrame} from '../../src/client/lib/temporalDartEvidence';
import {scorePhysicalDart} from '../../src/client/lib/physicalBoardImpact';
import {VisualBoardReturn} from '../../src/client/lib/visualBoardReturn';
import {ScoringSceneGate} from '../../src/client/lib/rapidVisualScoring';
import {FastBoardClear} from '../../src/client/lib/fastBoardClear';
import {PhotoTakeoutConfirm} from '../../src/client/lib/photoTakeoutConfirm';

/**
 * Integration of REAL scoring session, real duplicate tracker, real x01 match
 * mutation, and real server verified-takeout engine. No mocking the scoring
 * algorithm or bypassing the server submission path.
 *
 * What this does NOT test: actual iOS camera hardware, LiteRT model latency,
 * rendered frames, WebSocket loss, or false positives from a physical board.
 */
const point=(x:number,y:number):BoardTip=>({x,y,confidence:0.98});

function game(startScore=701){
  let match:MatchState=makeMatch({
    settings:{startScore,doubleIn:false,doubleOut:false},
  });
  const commits:MatchState[]=[];
  const session=new ScoringSession({
    getMatch:()=>match,
    ownerPlayerIds:['p1','p2'],
    scorerLabel:()=> 'iPhone scoring camera',
    scorerId:()=> 'phone-1',
    commit:(updated)=>{match=updated;commits.push(updated);},
  });
  session.setCameraActive('phone-1',true);
  session.setVerifiedTakeout(true);
  const state=()=>match;
  const darts=()=>match.currentVisit?.darts.length??0;
  const submitAfterTakeout=()=>{
    expect(darts()).toBe(3);
    session.addTips('phone-1',[]);
    expect(session.verifiedTakeoutStatus.confirmations).toBe(1);
    expect(darts()).toBe(3);
    vi.advanceTimersByTime(900);
    session.addTips('phone-1',[]);
  };
  const close=()=>session.stop();
  return {session,state,darts,commits,submitAfterTakeout,close};
}
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(20_000);});
afterEach(()=>{vi.useRealTimers();});

describe('camera reports -> server tracker -> match -> verified takeout -> next turn',()=>{
  it('scores 3 darts, rejects early auto-submit, advances and scores the next player',()=>{
    const g=game();
    try{
      const p=[point(500000,220000),point(550000,220000),point(450000,220000)];
      g.session.addTips('phone-1',[p[0]]);
      expect(g.darts()).toBe(1);
      g.session.addTips('phone-1',[p[0],p[1]]);
      expect(g.darts()).toBe(2);
      g.session.addTips('phone-1',p);
      expect(g.darts()).toBe(3);
      expect(g.state().currentPlayerIndex).toBe(0);
      expect(g.state().visits).toHaveLength(0);
      g.submitAfterTakeout();
      expect(g.state().currentPlayerIndex).toBe(1);
      expect(g.state().visits).toHaveLength(1);
      expect(g.state().visits[0].darts).toHaveLength(3);
      expect(g.darts()).toBe(0);
      // Same physical camera scores the next player's same part of the
      // board. The server must forget the previous visit's dart tracker.
      g.session.addTips('phone-1',[p[0]]);
      expect(g.darts()).toBe(1);
      g.session.addTips('phone-1',[p[0],p[1]]);
      g.session.addTips('phone-1',p);
      expect(g.darts()).toBe(3);
      g.submitAfterTakeout();
      expect(g.state().currentPlayerIndex).toBe(0);
      expect(g.state().visits).toHaveLength(2);
      expect(g.state().visits[1].darts).toHaveLength(3);
    }finally{g.close();}
  });

  it('rejects delayed ordinary AI reports after the current count changes',()=>{
    const g=game();
    try{
      const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
      const a=point(500000,220000),b=point(610000,220000),c=point(430000,220000);
      expect(g.session.addGuardedTips('phone-1',[a],key,0)).toBe(true);
      expect(g.darts()).toBe(1);
      expect(g.session.addGuardedTips('phone-1',[b],key,0)).toBe(false);
      expect(g.darts()).toBe(1);
      expect(g.session.addGuardedTips('phone-1',[a,b],key,1)).toBe(true);
      expect(g.darts()).toBe(2);
      expect(g.session.addGuardedTips('phone-1',[a,b,c],key,2)).toBe(true);
      expect(g.darts()).toBe(3);
      g.submitAfterTakeout();
      expect(g.darts()).toBe(0);
      expect(g.session.addGuardedTips('phone-1',[a],key,0)).toBe(false);
    }finally{g.close();}
  });
  it('does not duplicate a stationary dart after repeated complete AI reports',()=>{
    const g=game();
    try{
      const first=point(500000,205000),second=point(545000,220000);
      for(let n=0;n<8;n++)g.session.addTips('phone-1',[first]);
      expect(g.darts()).toBe(1);
      for(let n=0;n<8;n++)g.session.addTips('phone-1',[first,second]);
      expect(g.darts()).toBe(2);
      g.session.addTips('phone-1',[first,second,point(420000,225000)]);
      expect(g.darts()).toBe(3);
      g.submitAfterTakeout();
      expect(g.state().visits[0].darts).toHaveLength(3);
    }finally{g.close();}
  });

  it('accepts one occluded estimate for the exact live visit and does not duplicate a later model sighting',()=>{
    const g=game();
    try{
      const first=point(500000,220000),second=point(506000,220000);
      g.session.addTips('phone-1',[first]);
      const m=g.state();
      const key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
      expect(g.session.addEstimatedTip('wrong-camera',second,key,1)).toBe(false);
      expect(g.session.addEstimatedTip('phone-1',second,'stale',1)).toBe(false);
      expect(g.session.addEstimatedTip('phone-1',second,key,1)).toBe(true);
      expect(g.darts()).toBe(2);
      expect(g.state().currentVisit!.darts[1].detection?.estimated).toBe(true);
      expect(g.session.addEstimatedTip('phone-1',second,key,1)).toBe(false);
      g.session.addTips('phone-1',[first,second]);
      expect(g.darts()).toBe(2);
      g.session.addTips('phone-1',[first,second,point(420000,225000)]);
      expect(g.darts()).toBe(3);
      g.submitAfterTakeout();
      expect(g.state().visits).toHaveLength(1);
      expect(g.session.addEstimatedTip('phone-1',second,key,2)).toBe(false);
    }finally{g.close();}
  });
  it('rejects the estimate if normal AI has already scored that throw',()=>{
    const g=game();
    try{
      const first=point(500000,220000),second=point(550000,220000);
      g.session.addTips('phone-1',[first]);
      const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
      g.session.addTips('phone-1',[first,second]);
      expect(g.session.addEstimatedTip('phone-1',second,key,1)).toBe(false);
      expect(g.darts()).toBe(2);
    }finally{g.close();}
  });
  it('will not auto-submit after fewer than 3 darts, even with timed empty reports',()=>{
    const g=game();
    try{
      const first=point(500000,205000),second=point(550000,230000);
      g.session.addTips('phone-1',[first,second]);
      expect(g.darts()).toBe(2);
      g.session.addTips('phone-1',[]);
      vi.advanceTimersByTime(1000);
      g.session.addTips('phone-1',[]);
      expect(g.state().currentPlayerIndex).toBe(0);
      expect(g.state().visits).toHaveLength(0);
      expect(g.darts()).toBe(2);
    }finally{g.close();}
  });

  it('keeps auto-submit available through twelve consecutive player turns and a camera reconnect',()=>{
    const g=game();
    try{
      const p=[point(500000,220000),point(550000,220000),
        point(450000,220000)];
      for(let turn=0;turn<12;turn++){
        if(turn===6){
          g.session.setCameraActive('phone-1',false);
          g.session.setCameraActive('phone-1',true);
          g.session.setVerifiedTakeout(true);
        }
        const expectedOwner=turn%2;
        expect(g.state().currentPlayerIndex).toBe(expectedOwner);
        g.session.addTips('phone-1',[p[0]]);
        expect(g.darts()).toBe(1);
        g.session.addTips('phone-1',[p[0],p[1]]);
        expect(g.darts()).toBe(2);
        g.session.addTips('phone-1',p);
        expect(g.darts()).toBe(3);
        if(turn===4){
          // The camera temporarily falsely thinks the board is empty,
          // but then sees the same 3 darts still physically in place.
          // This MUST NOT submit from a combination of old and new votes.
          g.session.addTips('phone-1',[]);
          expect(g.session.verifiedTakeoutStatus.confirmations).toBe(1);
          g.session.addTips('phone-1',p);
          expect(g.session.verifiedTakeoutStatus.confirmations).toBe(0);
        }
        g.submitAfterTakeout();
        expect(g.state().visits).toHaveLength(turn+1);
        expect(g.state().visits.at(-1)!.darts).toHaveLength(3);
        expect(g.darts()).toBe(0);
        expect(g.state().currentPlayerIndex).toBe((turn+1)%2);
      }
      expect(g.commits.length).toBeGreaterThanOrEqual(48);
    }finally{g.close();}
  });

  it('replays ten noisy three-dart visits through physical fallback, authoritative scoring and photo submission',()=>{
    const g=game();
    const size=256;
    const frame=():TemporalFrame=>{
      const data=new Uint8Array(size*size*4);
      for(let y=0;y<size;y++)for(let x=0;x<size;x++){
        const k=(y*size+x)*4;
        // Textured radial board with alternating sectors, not a blank image.
        const r=Math.hypot(x-128,y-128),angle=Math.atan2(x-128,128-y);
        const v=r>124?50:((Math.floor(angle*10/Math.PI)&1)?150:85)+(Math.floor(r)%11);
        data[k]=v;data[k+1]=v;data[k+2]=v;data[k+3]=255;
      }
      return {width:size,height:size,data};
    };
    const copy=(f:TemporalFrame):TemporalFrame=>({...f,data:f.data.slice()});
    const shaft=(f:TemporalFrame,x:number,y:number)=>{
      const out=copy(f);
      for(let xx=x;xx<x+40;xx++){
        const width=xx>x+29?4:1;
        for(let yy=y-width;yy<=y+width;yy++){
          const k=(yy*size+xx)*4;out.data[k]=240;out.data[k+1]=35;out.data[k+2]=210;
        }
      }
      return out;
    };
    const noisy=(f:TemporalFrame,i:number)=>{
      const out=copy(f);
      for(let y=8;y<248;y+=16)for(let x=8;x<248;x+=16){
        const k=(y*size+x+i%3)*4;out.data[k]=220;
      }
      return out;
    };
    const visual=new VisualBoardReturn(),photo=new PhotoTakeoutConfirm();
    const empty=frame(),project=(x:number,y:number)=>[x*1000000,(1-y)*1000000];
    let now=Date.now(),frameId=0;
    const step=(ms=200)=>{now+=ms;vi.setSystemTime(now);return now;};
    try{
      for(let turn=0;turn<10;turn++){
        const tracker=new TemporalDartTracker();
        const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
        visual.startNextVisit();photo.reset();
        let image=empty;
        visual.observe(noisy(image,0),0,step(),true);
        visual.observeLocatedEmpty(noisy(image,0),true,now);
        visual.observe(noisy(image,1),0,step(350),true);
        expect(visual.observeLocatedEmpty(noisy(image,1),true,now)).toBe(true);
        tracker.prime(visual.emptyReference!);
        // Separate visible, clustered and just-outside-double-ring hits.
        for(const [index,x,y] of [[0,100,80],[1,105,86],[2,126,30]]){
          image=shaft(image,x,y);
          let estimate=null;
          for(let n=0;n<4;n++){
            const shot=noisy(image,n);
            const guess=tracker.observe(shot,step(),undefined,index,empty);
            visual.observe(shot,index,now,true);
            if(guess){estimate=scorePhysicalDart(guess,project);if(estimate)break;}
          }
          expect(estimate,'turn '+turn+' dart '+index).not.toBeNull();
          expect(g.session.addEstimatedTip('phone-1',{x:estimate!.x,y:estimate!.y,confidence:.85},key,index)).toBe(true);
          expect(g.darts()).toBe(index+1);
          visual.observe(image,index+1,step(),true);
          tracker.observe(image,now,undefined,index+1,empty);
        }
        expect(g.state().currentVisit!.darts[2].score.label).toBe('miss');
        visual.observe(noisy(empty,0),3,step(),true);
        let sent=0;
        for(let n=0;n<14 && g.darts()===3;n++){
          const shot=noisy(empty,n);
          visual.observe(shot,3,step(),true);
          const clear=visual.matchesCurrentEmpty(shot,3);
          if(clear&&photo.claim(key,now,true,true,++frameId)){
            g.session.addTips('phone-1',[]);sent++;
          }
        }
        expect(sent).toBe(2);
        expect(g.state().visits.length).toBe(turn+1);
        expect(g.darts()).toBe(0);
      }
    }finally{g.close();}
  });
  it('runs ten mixed model/estimate visits through the same scene guard and server with duplicate, delayed and retrieval reports',()=>{
    const g=game(),scene=new ScoringSceneGate(),size=256;
    const empty:TemporalFrame={width:size,height:size,data:new Uint8Array(size*size*4)};
    for(let i=0;i<size*size;i++){
      empty.data[i*4]=100;empty.data[i*4+1]=100;empty.data[i*4+2]=100;empty.data[i*4+3]=255;
    }
    const add=(f:TemporalFrame,x:number,y:number):TemporalFrame=>{
      const out={...f,data:f.data.slice()};
      for(let xx=x;xx<x+40;xx++)for(let yy=y-1;yy<=y+1;yy++){
        const k=(yy*size+xx)*4;out.data[k]=220;out.data[k+1]=40;out.data[k+2]=150;
      }
      return out;
    };
    let now=Date.now();
    const step=(ms=950)=>{now+=ms;vi.setSystemTime(now);return now;};
    try{
      for(let turn=0;turn<10;turn++){
        const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
        const a=point(500000,220000),b=point(506000,220000),c=point(879000,500000);
        const first=add(empty,70,80),second=add(first,75,86),third=add(second,150,160);
        scene.prime(key,empty);
        expect(scene.allow(key,0,[a],first,step())).toBe(true);
        expect(g.session.addGuardedTips('phone-1',[a],key,0)).toBe(true);
        expect(scene.acknowledge(key,1)).toBe(first);
        // A new model coordinate for the same dart must not become a score.
        expect(scene.allow(key,1,[point(650000,220000)],first,step())).toBe(false);
        expect(g.session.addGuardedTips('phone-1',[b],key,0)).toBe(false);
        expect(g.darts()).toBe(1);
        // A genuine new close shaft may be accepted as an estimate.
        expect(scene.allow(key,1,[b],second,step())).toBe(true);
        expect(g.session.addEstimatedTip('phone-1',b,key,1)).toBe(true);
        expect(scene.acknowledge(key,2)).toBe(second);
        expect(scene.allow(key,2,[a,b],second,step())).toBe(false);
        expect(scene.allow(key,2,[a,b,c],third,step())).toBe(true);
        expect(g.session.addGuardedTips('phone-1',[a,b,c],key,2)).toBe(true);
        scene.acknowledge(key,3);
        expect(g.darts()).toBe(3);
        expect(g.state().currentVisit!.darts[2].score.label).toBe('miss');
        const clear=new FastBoardClear();
        clear.arm(true,step(),true);
        clear.noteRetrievalMotion();
        let token=clear.claim(step(),true)!;
        expect(clear.finish(token,now,'empty')).toBe('send-empty');
        g.session.addTips('phone-1',[]);
        expect(g.darts()).toBe(3);
        token=clear.claim(step(),true)!;
        expect(clear.finish(token,now,'empty')).toBe('send-empty');
        g.session.addTips('phone-1',[]);
        expect(g.state().visits).toHaveLength(turn+1);
        expect(g.darts()).toBe(0);
        expect(g.session.addGuardedTips('phone-1',[a],key,0)).toBe(false);
      }
    }finally{g.close();}
  });
  it('recovers a close hidden arrival and a physical outer-ring miss through the actual estimated-score route',()=>{
    const g=game(),scene=new ScoringSceneGate(),physical=new PersistentDartEvidence();
    const size=256;
    const empty:TemporalFrame={width:size,height:size,data:new Uint8Array(size*size*4)};
    for(let i=0;i<size*size;i++){
      empty.data[i*4]=100;empty.data[i*4+1]=100;empty.data[i*4+2]=100;empty.data[i*4+3]=255;
    }
    const add=(f:TemporalFrame,x:number,y:number)=>{
      const out={...f,data:f.data.slice()};
      const dot=(cx:number,r:number)=>{
        for(let yy=y-r;yy<=y+r;yy++)for(let xx=cx-r;xx<=cx+r;xx++){
          const k=(yy*size+xx)*4;out.data[k]=220;out.data[k+1]=40;out.data[k+2]=150;
        }
      };
      for(let i=0;i<11;i++)dot(x+i,1);
      for(let i=18;i<24;i++)dot(x+i,3);
      return out;
    };
    let now=Date.now(),id=0;
    const step=()=>{now+=450;vi.setSystemTime(now);return now;};
    const project=(x:number,y:number)=>[x*1_000_000,y*1_000_000];
    try{
      const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
      const first=add(empty,70,100),second=add(first,72,113),third=add(second,228,128);
      const a=point(70/size*1e6,100/size*1e6);
      scene.prime(key,empty);
      expect(scene.allow(key,0,[a],first,step())).toBe(true);
      expect(g.session.addGuardedTips('phone-1',[a],key,0)).toBe(true);
      scene.acknowledge(key,1);
      for(const [count,photo] of [[1,second],[2,third]] as const){
        const classify=(candidate:Parameters<typeof scorePhysicalDart>[0])=>scorePhysicalDart(candidate,project)?.label??null;
        expect(physical.observe(key,count,scene.acceptedPhoto,photo,empty,null,++id,step(),undefined,classify)).toBeNull();
        expect(physical.observe(key,count,scene.acceptedPhoto,photo,empty,null,++id,step(),undefined,classify)).toBeNull();
        const recovered=physical.observe(key,count,scene.acceptedPhoto,photo,empty,null,++id,step(),undefined,classify);
        expect(recovered).not.toBeNull();
        const result=scorePhysicalDart(recovered!,project);
        expect(result).not.toBeNull();
        const b={x:result!.x,y:result!.y,confidence:recovered!.confidence,
          estimate:{visitKey:key,expectedCount:count}};
        expect(scene.allow(key,count,[b],photo,now,true)).toBe(true);
        expect(g.session.addEstimatedTip('phone-1',b,key,count)).toBe(true);
        scene.acknowledge(key,count+1);
        expect(g.darts()).toBe(count+1);
        expect(g.session.addEstimatedTip('phone-1',b,key,count)).toBe(false);
        expect(physical.observe(key,count+1,scene.acceptedPhoto,photo,empty,null,++id,step(),undefined,classify)).toBeNull();
      }
      expect(g.state().currentVisit!.darts[2].score.label).toBe('miss');
      g.submitAfterTakeout();
      expect(g.state().visits).toHaveLength(1);
      expect(g.darts()).toBe(0);
    }finally{g.close();}
  });
  it('two empty reports from much different times cannot complete a visit',()=>{
    const g=game();
    try{
      const p=[point(500000,220000),point(550000,220000),point(450000,220000)];
      g.session.addTips('phone-1',p);
      expect(g.darts()).toBe(3);
      g.session.addTips('phone-1',[]);
      expect(g.session.verifiedTakeoutStatus.confirmations).toBe(1);
      vi.advanceTimersByTime(5_000);
      g.session.addTips('phone-1',[]);
      expect(g.state().visits).toHaveLength(0);
      expect(g.session.verifiedTakeoutStatus.confirmations).toBe(1);
      vi.advanceTimersByTime(900);
      g.session.addTips('phone-1',[]);
      expect(g.state().visits).toHaveLength(1);
    }finally{g.close();}
  });
});


describe('X01 short bust takeout',()=>{
  for(const count of [1,2]){
    it('submits a bust on dart '+count+' after removal without padding the visit',()=>{
      const g=game(count===1?10:30);
      try{
        const first=point(500000,780000); // single 20
        const second=point(500000,735000); // triple 20
        const m=g.state(),key=[m.id,m.legs.length,m.visits.length,m.currentPlayerIndex].join(':');
        expect(g.session.addEstimatedTip('phone-1',first,key,0,false)).toBe(true);
        if(count===2){
          expect(g.state().currentVisit?.locked).toBe(false);
          expect(g.session.addEstimatedTip('phone-1',second,key,1,false)).toBe(true);
        }
        expect(g.darts()).toBe(count);
        expect(g.state().currentVisit?.locked).toBe(true);
        g.session.addTips('phone-1',[]);
        expect(g.state().visits).toHaveLength(0);
        vi.advanceTimersByTime(900);
        g.session.addTips('phone-1',[]);
        expect(g.state().visits).toHaveLength(1);
        expect(g.state().visits[0].darts).toHaveLength(count);
        expect(g.state().currentPlayerIndex).toBe(1);
        expect(g.darts()).toBe(0);
      }finally{g.close();}
    });
  }
});
