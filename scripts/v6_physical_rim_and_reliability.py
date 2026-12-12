#!/usr/bin/env python3
"""Unreleased v6: physical-board bounded MISS recovery and safe temporal ROI.

The project detects normal throws with the ORIGINAL motion/model pipeline.
Fallbacks must not classify wall-mounted spare darts as scored misses.
This overlay never changes model weights, homography calibration or model
thresholds inside the 170mm scoring wire. No production release.
"""
from pathlib import Path
import shutil,sys
BASE=Path(__file__).resolve().parents[1]
def patch(path:Path,before:str,after:str):
    s=path.read_text(encoding='utf-8')
    n=s.count(before)
    if n!=1:raise RuntimeError(f'v6 rim source mismatch {path} {before[:100]!r} x{n}')
    path.write_text(s.replace(before,after,1),encoding='utf-8')

def install(root:Path):
    for rel in (
      'src/client/lib/physicalBoardImpact.ts',
      'src/client/lib/idleTipRecovery.ts',
      'src/client/lib/temporalDartEvidence.ts',
      'tests/unit/dartline-physical-board-impact.test.ts',
      'tests/unit/dartline-idle-tip-recovery.test.ts',
      'tests/unit/dartline-temporal-evidence.test.ts',
    ):
      dst=root/rel
      dst.parent.mkdir(parents=True,exist_ok=True)
      shutil.copyfile(BASE/rel,dst)

    # Keep raw inference report truth until the publishing bridge: dropping
    # all off-board positives too early could turn them into fake [] takeouts.
    scorer=root/'src/client/pages/scorer/ScorerPage.tsx'
    patch(scorer,
      "import { TemporalDartTracker, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame } from '../../lib/temporalDartEvidence';",
      """import { TemporalDartTracker, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame } from '../../lib/temporalDartEvidence';
import { boardImpactRegion, strongNewPhysicalMiss, physicalBoardTipBatch, physicalBoardMask, scorePhysicalDart, OuterMissConfirmation } from '../../lib/physicalBoardImpact';""")
    patch(scorer,
      "  const onTipsWithMeter = useCallback((tips: BoardTip[], ms: number) => {",
      """  const outerMissConfirmation=useRef(new OuterMissConfirmation());
  const onTipsWithMeter = useCallback((tips: BoardTip[], ms: number) => {
    // Reject keypoints mapped outside the ACTUAL circular dartboard face.
    // An off-board false positive must NEVER become a fake empty takeout.
    const onBoard=physicalBoardTipBatch(tips);
    if(onBoard===null)return;
    tips=onBoard;
    if(!takeoutExclusive.current&&!tips.some(t=>t.estimate)){
      const confirmed=outerMissConfirmation.current.filter(tips,scoringVisitKey.current,
        vision.frameRef.current,Date.now());
      if(confirmed===null){trace('Model MISS waiting for independent confirmation');return;}
      tips=confirmed;
    }""")
    patch(scorer,
      """      const guess=temporalDartTracker.current.observe(image,now);
      if(!guess)return;
      // This is a physical before/after dart-shaped change, not a model
      // hallucination. Request the soonest SAFE serialized model inference,
      // then its independently spaced confirmation, without scoring here.
      rapidVisualRecovery.current.newPhysicalDart(now);
      const runtime=vision.runtimeRef.current;
      const frame=vision.frameRef.current;
      if(!runtime?.camera.active || !frame?.result)return;
      // Both this picture and model inference use the same center-square
      // camera crop. Correct the lens before projecting through its matrix.
      const lens=sliderValueToLensK1(runtime.lensCalibration);
      const p=undistortNormalizedPoint([guess.x,guess.y],lens);
      const board=transformPoint(p,frame.result.homography);
      if(!board || !board.every(Number.isFinite))return;""",
      """      const runtime=vision.runtimeRef.current;
      const frame=vision.frameRef.current?.result?vision.frameRef.current:lastGoodPose.current;
      // Evaluate EVERY changed dart-shaped component against the physical
      // circular board instead of selecting a larger stored/wall dart first.
      // This also makes real near-wire/outer-board misses eligible.
      const lens=runtime?.camera.active
        ? sliderValueToLensK1(runtime.lensCalibration):0;
      const project=(gx:number,gy:number)=>{
        if(!frame?.result)return null;
        const p=undistortNormalizedPoint([gx,gy],lens);
        return transformPoint(p,frame.result.homography);
      };
      // Preserve the last settled baseline while board pose is temporarily lost.
      if(!runtime?.camera.active || !frame?.result){trace('Physical scanner: waiting for board pose');return;}
      const guess=temporalDartTracker.current.observe(image,now,
        (gx,gy)=>{
          const point=project(gx,gy);
          return point!==null && boardImpactRegion(point[0],point[1])!=='outside';
        },ctx.dartsRecorded,visualBoardReturn.current.emptyReference);
      if(!guess || !runtime?.camera.active || !frame?.result){trace('Physical scanner: no settled shaft');return;}
      rapidVisualRecovery.current.newPhysicalDart(now,guess.obscured||guess.confidence<0.80);
      const board=project(guess.x,guess.y);
      if(!board || !board.every(Number.isFinite))return;""")
    patch(scorer,
      """      const radial=Math.hypot(x-500000,y-500000);
      const result=scoreFromBoardCoords(x,y);
      // On the black NUMBER/SURROUND ring, a good silhouette is evidence
      // of a new MISS even when the network's tip filter omitted it.
      // Require clear shaft shape, distant from the double wire, and a
      // stable before/after pair. Never auto-score an ambiguous hidden tip.
      if(result.label==='miss' && radial>425000 && radial<=500000
         && guess.confidence>=0.80 && !guess.obscured
         && guess.length>=35 && guess.area>=35){""",
      """      const result=scoreFromBoardCoords(x,y);
      // Outer annulus: 170mm double wire to 225mm board edge. Real *new*
      // physical dart-shaped image difference ONLY. No wall or static spare
      // darts; the independent low confidence guess remains manual.
      if(strongNewPhysicalMiss(x,y,guess)){""")

    # Candidate scans must feed the same outer-miss gate even when the
    # idle tracker has not yet published a batch. Otherwise a weak real
    # MISS can exhaust its one emission before the second gate sees it.
    patch(scorer,
      '        const recovered=idleTipRecovery.current.observe(relaxed.tips,Date.now());',
      """        outerMissConfirmation.current.filter(relaxed.tips,initialVisit,frame,Date.now());
        const recoveryNow=Date.now();
        let recovered=idleTipRecovery.current.observe(relaxed.tips,recoveryNow);
        if(!recovered.length && relaxed.tips.length)
          recovered=idleTipRecovery.current.retryConfirmed(recoveryNow);""")

    # Takeout checks must exclude the very wall-mounted spares that scoring
    # filters out. Previously a spare outside the board could permanently
    # veto every empty-board inference, even when no playing darts remained.
    patch(scorer,
      "        const action=fastBoardClear.current.finish(token, Date.now(),\n          relaxed.tips.length ? 'occupied' : 'empty');",
      """        const onBoardTips=relaxed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside');
        const scanKind=onBoardTips.length?'occupied':'empty';
        if(visualBoardReturn.current.observeRemovalScan(frame.temporalPhoto??null,
          scanKind,visitContext.current.dartsRecorded,Date.now())){
          fastBoardClear.current.noteRetrievalMotion();
          trace('Takeout: actual shaft disappearance confirmed');
        }
        const action=fastBoardClear.current.finish(token, Date.now(),
          onBoardTips.length ? 'occupied' : 'empty');
        if(action==='send-empty' && fastBoardClear.current.emptyReportsSent===2 &&
           !onBoardTips.length){
          visualBoardReturn.current.rememberVotedEmpty(frame.temporalPhoto??null);
        }""")
    patch(scorer,
      'try { latestOnTips.current(relaxed.tips,Math.round(frame.ms)); }',
      'try { latestOnTips.current(onBoardTips,Math.round(frame.ms)); }')

    # Discard an in-flight verifier result if the owner advanced the visit
    # or Safari replaced the stream before inference completed.
    patch(scorer,
      """      const before=vision.frameRef.current;
      // Candidate-only inference:""",
      """      const before=vision.frameRef.current;
      const retrievalVisit=visitContext.current.key;
      const retrievalSource=vision.refs.video.current?.srcObject;
      // Candidate-only inference:""")
    patch(scorer,
      '        if (disposed || result===null || !frame || frame===before) {',
      """        if (disposed || result===null || !frame || frame===before ||
            retrievalVisit!==visitContext.current.key ||
            retrievalSource!==vision.refs.video.current?.srcObject ||
            visitContext.current.dartsRecorded!==3) {""")
    # Report only current-visit server status, rather than leaving
    # "submitting" visible indefinitely from an earlier successful round.
    session_status=root/'src/server/scoring/session.ts'
    patch(session_status,
      """    this.tracker.reset();
    this.verifiedClear.reset();
    this.consecutiveEmpty = 0;""",
      """    this.tracker.reset();
    this.verifiedClear.reset();
    this.takeoutReason=this.takeoutMode==='verified'
      ? 'Waiting for verified empty board' : 'Disabled';
    this.consecutiveEmpty = 0;""")
    patch(session_status,
      '  get verifiedTakeoutStatus() {',
      '  get verifiedTakeoutStatus() {\n    this.syncVisit();')

    # Carry the actual inference-time photo with the located result. The
    # next timer tick is not necessarily the picture the AI classified.
    runtime=root/'src/client/vision/visionRuntime.ts'
    patch(runtime,
      "import { InferenceErrorRecovery } from '../lib/inferenceErrorRecovery';",
      """import { InferenceErrorRecovery } from '../lib/inferenceErrorRecovery';
import {readTemporalCamera,type TemporalFrame} from '../lib/temporalDartEvidence';""")
    patch(runtime,
      'export type FrameInfo = {',
      'export type FrameInfo = {\n  temporalPhoto?:TemporalFrame|null;\n  photoCapturedAt?:number;')
    patch(runtime,
      '  function captureInputFrame() {',
      '  let evidenceCanvas:HTMLCanvasElement|null=null;\n  function captureInputFrame() {')
    patch(runtime,
      '      captureInputFrame();',
      """      captureInputFrame();
      let temporalPhoto:TemporalFrame|null=null;
      const photoCapturedAt=Date.now();
      try {
        if(!evidenceCanvas)evidenceCanvas=document.createElement('canvas');
        temporalPhoto=readTemporalCamera(video,evidenceCanvas);
      } catch { /* Optional photo evidence must never prevent model inference. */ }""")
    patch(runtime,
      '      onFrame({\n        keypoints,',
      '      onFrame({\n        temporalPhoto,\n        photoCapturedAt,\n        keypoints,')

    # Motion recognition still ran expensive neural scans during retrieval
    # even though the publication guard discarded them. Keep the verifier
    # in charge of the only model calls during a full visit.
    runtime=root/'src/client/vision/visionRuntime.ts'
    patch(runtime,
      '  infer: () => Promise<BoardTip[]>;',
      """  infer: () => Promise<BoardTip[]>;
  setRetrieving: (retrieving:boolean)=>void;""")
    patch(runtime,
      '  let busy = false;',
      '  let busy = false;\n  let retrieving = false;')
    patch(runtime,
      '    onTrigger: () => { void infer(); },',
      '    onTrigger: () => { if(!retrieving)void infer(); },')
    patch(runtime,
      '    infer,\n    inferPositiveOnly:',
      '    infer,\n    setRetrieving: value => {retrieving=value;},\n    inferPositiveOnly:')
    patch(scorer,
      '        takeoutExclusive.current=enabled;\n        setTakeoutMonitorArmed(enabled);',
      '        takeoutExclusive.current=enabled;\n        vision.runtimeRef.current?.setRetrieving(enabled);\n        setTakeoutMonitorArmed(enabled);')

    # Geometry-qualified occlusion candidates go through a dedicated,
    # atomic server count/visit check rather than guessing another raw AI tip.
    patch(scorer,
      """      const result=scoreFromBoardCoords(x,y);
      // Outer annulus:""",
      """      const result=scoreFromBoardCoords(x,y);
      const physical=scorePhysicalDart(guess,project);
      if(physical && (physical.label!=='miss'||strongNewPhysicalMiss(x,y,guess)) &&
         guess.recordedBefore===ctx.dartsRecorded &&
         ctx.dartsRecorded<3 && decodedFrameId!==null &&
         locatedVideoSource.current===stream &&
         lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000){
        // Atomic visit/count prevents the normal AI and visual fallback
        // from both claiming the same arrival. Visible and hidden hits,
        // including the number ring, use the same independent pathway.
        latestOnTips.current([{x:physical.x,y:physical.y,confidence:guess.confidence,
          estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}],0);
        return;
      }
      // Outer annulus:""")
    # The old raw MISS branch bypassed the expected-count and provenance
    # safeguards. It is superseded by the atomic estimated-dart route.
    patch(scorer,
      """      if(strongNewPhysicalMiss(x,y,guess)){
        latestOnTips.current([{x,y,confidence:guess.confidence}],0);
        return;
      }""",
      """      // No unqualified zero can bypass the atomic physical hit route.""")
    patch(scorer,
      '    if(tips.length && !takeoutExclusive.current){',
      '    if(tips.length && !takeoutExclusive.current && !tips.some(t=>t.estimate)){')

    patch(scorer,
      '        temporalDartTracker.current.reset();\n        visualBoardReturn.current.reset();\n        photoTakeoutConfirm.current.reset();',
      '        temporalDartTracker.current.reset();\n        visualBoardReturn.current.startNextVisit();\n        temporalDartTracker.current.setRegion(visualBoardReturn.current.regionMask);\n        const nextReference=visualBoardReturn.current.emptyReference;\n        if(nextReference && msg.active && msg.dartsRecorded===0){\n          temporalDartTracker.current.prime(nextReference);\n          sceneGate.current.prime(msg.key,nextReference);\n        }\n        fastBoardClear.current.reset();\n        takeoutScene.current.reset();\n        photoTakeoutConfirm.current.reset();')
    patch(scorer,
      '  const lastLocatedPhotoFrame = useRef<unknown>(null);',
      '  const lastLocatedPhotoFrame = useRef<unknown>(null);\n  const lastGoodPose=useRef<typeof vision.frameRef.current>(null);')
    patch(scorer,
      '        lastLocatedPhotoFrame.current=vision.frameRef.current;',
      '        lastLocatedPhotoFrame.current=vision.frameRef.current;\n        lastGoodPose.current=null;\n        temporalDartTracker.current.reset();')
    # Install the calibrated physical-board region once per visit, not once
    # per camera frame. Takeout still requires the occupied/empty sequence.
    patch(scorer,
      """          if(completed.result){
            locatedVisitKey.current=ctx.key;
            locatedVideoSource.current=video?.srcObject??null;
            lastLocatedAt.current=now;
          }""",
      """          if(completed.result){
            locatedVisitKey.current=ctx.key;
            locatedVideoSource.current=video?.srcObject??null;
            lastLocatedAt.current=now;
            lastGoodPose.current=completed;
            if(!visualBoardReturn.current.hasRegion){
              const runtime=vision.runtimeRef.current;
              if(runtime?.camera.active){
                const lens=sliderValueToLensK1(runtime.lensCalibration);
                const matrix=completed.result.homography;
                const region=physicalBoardMask((x,y)=>
                  transformPoint(undistortNormalizedPoint([x,y],lens),matrix));
                visualBoardReturn.current.setRegion(region);
                temporalDartTracker.current.setRegion(region);
                sceneGate.current.setRegion(region);
              }
            }
            if(ctx.dartsRecorded>0 && completed.result.tips.some(t=>boardImpactRegion(t.x,t.y)!=='outside') &&
               !takeoutExclusive.current){
              visualBoardReturn.current.observeRemovalScan(completed.temporalPhoto??null,'occupied',
                ctx.dartsRecorded,now);
            }
            if(ctx.dartsRecorded===0&&!visualBoardReturn.current.hasEmptyReference){
              const runtime=vision.runtimeRef.current;
              const relaxed=runtime?recoverBoard(completed.keypoints,
                vision.settings.boardThreshold,Math.min(vision.settings.tipThreshold,RELAXED_TIP_THRESHOLD),
                runtime.lensCalibration):null;
              const empty=Boolean(relaxed&&!relaxed.tips.some(t=>boardImpactRegion(t.x,t.y)!=='outside'));
              if(visualBoardReturn.current.observeLocatedEmpty(completed.temporalPhoto??null,empty,now)){
                const reference=visualBoardReturn.current.emptyReference;
                if(reference)temporalDartTracker.current.prime(reference);
                trace('Empty board reference acquired from located AI frames');
              }
            }
          } else if(ctx.dartsRecorded===0){
            visualBoardReturn.current.observeLocatedEmpty(null,false,now);
          }""")
    patch(scorer,
      'visualBoardReturn.current.observe(image,ctx.dartsRecorded,now)',
      """visualBoardReturn.current.observe(image,ctx.dartsRecorded,now,true)""")
    patch(scorer,
      '        if(visualBoardReturn.current.observe(image,ctx.dartsRecorded,now,true)',
      """        if(ctx.dartsRecorded===0 && decodedFrameId!==null &&
           visualBoardReturn.current.finishInitialReference(image,now)){
          temporalDartTracker.current.prime(image);
          trace('Empty reference acquired from located scan and live video');
        }
        if(visualBoardReturn.current.observe(image,ctx.dartsRecorded,now,true)""")

    types=root/'src/shared/vision/types.ts'
    patch(types,
      """export interface BoardTip {
  x: number;
  y: number;
  confidence: number;
}""",
      """export interface BoardTip {
  x: number;
  y: number;
  confidence: number;
  estimate?: {visitKey:string;expectedCount:number};
}""")
    shared=root/'src/shared/types.ts'
    patch(shared,
      '  winningConfidence: number;',
      """  winningConfidence: number;
  /** Shaft-based estimate rather than an observed point. */
  estimated?: boolean;""")

    tracker=root/'src/server/scoring/tracker.ts'
    patch(tracker,
      '  /** Forget the darts in the board.',
      """  /** Remember the accepted estimated point so a later AI sighting
   * cannot score it again. Called only after the match accepts the dart. */
  rememberEstimate(deviceId:string,tip:{x:number;y:number;confidence:number}):void {
    this.tracked.push({x:tip.x,y:tip.y,confidence:tip.confidence,
      observations:[{x:tip.x,y:tip.y,confidence:tip.confidence,deviceId}]});
  }

  /** Forget the darts in the board.""")
    session=root/'src/server/scoring/session.ts'
    patch(session,
      "import { DartTracker } from './tracker';",
      """import { DartTracker } from './tracker';
import { scoreFromBoardCoords } from '../../shared/scoring';
import {BOARD_CENTER,BOARD_MAX,boardRadii} from '../../shared/boardGeometry';""")
    patch(session,
      '  /** The whole camera roster, as the device registry currently sees it. */',
      """  /** A new physical shaft with a bounded hidden-tip estimate. Unlike a
   * regular batch, this is checked atomically against the live match and
   * accepted only for the exact pre-throw count. No replay or late AI race. */
  addEstimatedTip(deviceId:string,tip:BoardTip,key:string,expectedCount:number):boolean {
    if(!this.cameras.has(deviceId)||this.cameras.size!==1||
       !Number.isFinite(tip.x)||!Number.isFinite(tip.y)||!Number.isFinite(tip.confidence)||
       tip.confidence<.67||tip.confidence>1||
       Math.hypot(tip.x-BOARD_CENTER,tip.y-BOARD_CENTER)>boardRadii(BOARD_MAX).boardOuter)return false;
    this.syncVisit();
    const match=this.playableMatch();
    if(!match||key!==[match.id,match.legs.length,match.visits.length,match.currentPlayerIndex].join(':')
       ||!Number.isInteger(expectedCount)||expectedCount<0||expectedCount>2
       ||(match.currentVisit?.darts.length??0)!==expectedCount
       ||this.tracker.count!==expectedCount||match.currentVisit?.locked)return false;
    const playerId=this.scoringPlayerId(match);
    if(!playerId)return false;
    const outcome=addDartToMatch(match,playerId,{
      x:tip.x,y:tip.y,score:scoreFromBoardCoords(tip.x,tip.y),
      detection:{expectedScorers:1,reportingScorers:1,contributingScorers:1,
        winningScorer:this.opts.scorerLabel(deviceId),
        winningScorerId:this.opts.scorerId(deviceId),
        winningConfidence:tip.confidence,estimated:true},
    });
    if(!outcome.success||(outcome.match.currentVisit?.darts.length??0)!==expectedCount+1)
      return false;
    this.tracker.rememberEstimate(deviceId,tip);
    this.verifiedClear.reset();
    this.emptyCameras.clear();
    this.opts.commit(outcome.match);
    return true;
  }

  /** The whole camera roster, as the device registry currently sees it. */""")
    devices=root/'src/server/scoringDevices.ts'
    patch(devices,
      '  session.addTips(client.deviceId, tips);',
      """  const estimated=msg.tips.some((tip:any)=>tip?.estimate!==undefined);
  if(estimated){
    // Never let an invalid estimate fall through as an ordinary AI report.
    if(tips.length!==1)return;
    const e=msg.tips[0].estimate;
    if(!e||typeof e.visitKey!=='string'||e.visitKey.length>180||
       !Number.isInteger(e.expectedCount)||tips[0].confidence<0.67)return;
    session.addEstimatedTip(client.deviceId,tips[0],e.visitKey,e.expectedCount);
    return;
  }
  session.addTips(client.deviceId, tips);""")
    hud=root/'src/client/components/MobileMatchHUD.tsx'
    patch(hud,
      "<small>DART {i+1}{i<darts.length ? ' ✎' : ''}</small>",
      "<small>DART {i+1}{darts[i]?.detection?.estimated ? ' · EST.' : i<darts.length ? ' ✎' : ''}</small>")

    # Expose a compact local-only diagnostic history. No camera images or
    # device identity are sent to a telemetry service. If hardware differs
    # from the replay, the scoreboard can show exactly which gate is failing.
    patch(scorer,
      '  const lastLocatedAt = useRef(0);',
      '  const lastLocatedAt = useRef(0);\n  const cameraTrace=useRef<string[]>([]);\n  const trace=(message:string)=>{\n    const last=cameraTrace.current.at(-1);\n    if(last===message)return;\n    cameraTrace.current=[...cameraTrace.current.slice(-19),message];\n  };')
    patch(scorer,
      '      inferenceMs: Math.round(vision.frame?.ms ?? 0),',
      """      inferenceMs: Math.round(vision.frame?.ms ?? 0),
      cameraTrace: [
        'Scorer v6.4.9 | '+status+' | '+view,
        'Camera '+(vision.cameraActive?'on':'off')+' | scoring '+scoring,
        'Context '+(visitContext.current.key?'present':'MISSING')+
          ' | active '+visitContext.current.active+
          ' | count '+visitContext.current.dartsRecorded,
        'Takeout armed '+takeoutExclusive.current+
          ' | photo votes '+photoTakeoutConfirm.current.reportsSent+
          ' | model votes '+fastBoardClear.current.emptyReportsSent+
          ' | retrieval witness '+fastBoardClear.current.hasRetrievalWitness,
        'Board pose '+(lastLocatedAt.current?Math.round((Date.now()-lastLocatedAt.current)/1000)+'s old':'missing')+
          ' | empty reference '+visualBoardReturn.current.hasEmptyReference,
        ...cameraTrace.current.slice(-15)
      ],""")
    patch(scorer,
      '        photoTakeoutPriority.current=clear &&',
      """        if(ctx.dartsRecorded===3){
          trace('Takeout: '+(!takeoutExclusive.current?'not armed':
            !visualBoardReturn.current.hasEmptyReference?'no empty reference':
            !visualBoardReturn.current.hasSeenPhysicalDarts?'no occupied reference':
            decodedFrameId===null?'video frame unavailable':
            !allowed?'camera pose unavailable':
            !clear?'waiting for clear ('+(visualBoardReturn.current.changedFraction*100).toFixed(2)+'% changed)':
            'clear; votes '+photoTakeoutConfirm.current.reportsSent));
        }
        photoTakeoutPriority.current=clear &&""")
    patch(scorer,
      '      const physical=scorePhysicalDart(guess,project);',
      """      const physical=scorePhysicalDart(guess,project);
      trace('Dart: '+(physical?.label??'weak shape')+' quality '+guess.confidence.toFixed(2)
        +' '+(guess.obscured?'hidden':'visible')+' count '+guess.recordedBefore+'/'+ctx.dartsRecorded);""")
    patch(scorer,
      '        latestOnTips.current([{x:physical.x,y:physical.y,confidence:guess.confidence,',
      """        trace('Physical score sent: '+physical.label+' slot '+(ctx.dartsRecorded+1));
        latestOnTips.current([{x:physical.x,y:physical.y,confidence:guess.confidence,""")
    dock=root/'src/client/components/PhoneCameraDock.tsx'
    patch(dock,
      '        recoveryConfirmed: data.recoveryConfirmed,\n      }}));',
      """        recoveryConfirmed: data.recoveryConfirmed,
        cameraTrace: Array.isArray(data.cameraTrace)?data.cameraTrace.filter(
          (line:unknown)=>typeof line==='string').slice(-20):[],
      }}));""")
    health=root/'src/client/lib/cameraHealth.ts'
    patch(health,
      '  inferenceMs?:number;',
      '  inferenceMs?:number;\n  cameraTrace?:string[];')
    patch(hud,
      '      <div className="dartline-hud-slot-hint">',
      """      <details className="dartline-hud-slot-hint" style={{display:'block',textAlign:'left',padding:8}}>
        <summary>Camera Diagnostics · {cameraReport?.inferenceMs??0} ms AI</summary>
        <pre style={{whiteSpace:'pre-wrap',textAlign:'left',fontSize:12}}>{[
          'HUD v6.4.9 | local turn '+ownsVisit+' | darts '+darts.length+' | auto-submit '+autoTakeout,
          cameraReport?'Health received | scoring '+cameraReport.scoring:'No camera health received',
          ...(cameraReport?.cameraTrace?.length?cameraReport.cameraTrace:['No scorer trace received'])
        ].join('\\n')}</pre>
        <button type="button" onClick={()=>void navigator.clipboard?.writeText([
          'HUD v6.4.9 | local turn '+ownsVisit+' | darts '+darts.length+' | auto-submit '+autoTakeout,
          cameraReport?'Health received | scoring '+cameraReport.scoring:'No camera health received',
          ...(cameraReport?.cameraTrace??['No scorer trace received'])
        ].join('\\n')).catch(()=>{})}>Copy diagnostics</button>
      </details>
      <div className="dartline-hud-slot-hint">""")

    # A single explicit player-confirmed empty photo is a recovery path
    # if the automatic initial reference could not be established. Never
    # arm/submit a visit from this button. Keep all pixels inside the phone.
    patch(scorer,
      "      if (event.data?.type !== 'dartline:visit-context') return;",
      """      if(event.data?.type==='dartline:confirm-empty-reference'){
        const ctx=visitContext.current,now=Date.now();
        const image=latestCameraSnapshot.current;
        if(ctx.key===event.data.key && ctx.active && ctx.dartsRecorded===0 &&
           image && now-latestCameraAt.current<=750 &&
           lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000 &&
           locatedVideoSource.current===vision.refs.video.current?.srcObject &&
           visualBoardReturn.current.confirmUserEmpty(image,0)){
          temporalDartTracker.current.prime(image);
          sceneGate.current.prime(ctx.key,image);
          trace('Empty board reference confirmed by player');
        } else trace('Empty reference not captured: need active zero-dart visit and located live camera');
        return;
      }
      if (event.data?.type !== 'dartline:visit-context') return;""")
    patch(scorer,
      '      cameraTrace: [',
      '      emptyReferenceReady: visualBoardReturn.current.hasEmptyReference,\n      cameraTrace: [')
    patch(dock,
      '        cameraTrace: Array.isArray(data.cameraTrace)?',
      '        emptyReferenceReady: data.emptyReferenceReady===true,\n        cameraTrace: Array.isArray(data.cameraTrace)?')
    patch(dock,
      "  const [report, setReport] = useState<ScorerReport | null>(null);",
      """  useEffect(()=>{
    const confirm=(event:Event)=>{
      const key=(event as CustomEvent<{key:string}>).detail?.key;
      if(key && key===currentVisit.current.key && currentVisit.current.active &&
         currentVisit.current.dartsRecorded===0)
        frame.current?.contentWindow?.postMessage({type:'dartline:confirm-empty-reference',key},window.location.origin);
    };
    window.addEventListener('dartline:confirm-empty-reference',confirm);
    return ()=>window.removeEventListener('dartline:confirm-empty-reference',confirm);
  },[]);
  const [report, setReport] = useState<ScorerReport | null>(null);""")
    patch(health,
      '  cameraTrace?:string[];',
      '  cameraTrace?:string[];\n  emptyReferenceReady?:boolean;')
    patch(hud,
      '      <details className="dartline-hud-slot-hint" style={{display:',
      """      {autoTakeout && ownsVisit && darts.length===0 && cameraReport?.emptyReferenceReady===false &&
        <div className="dartline-hud-slot-hint">
          <span>Empty-board reference not acquired. If the board is completely empty:</span>
          <button type="button" onClick={()=>window.dispatchEvent(new CustomEvent(
            'dartline:confirm-empty-reference',{detail:{key:visitIdentity}}))}>
            Set empty-board reference
          </button>
        </div>}
      <details className="dartline-hud-slot-hint" style={{display:""")
    # One scene checkpoint for both recognition paths. The count
    # acknowledgment is the server's, not an inference or timeout.
    patch(scorer,
      '  VisualScoringDeduper, RapidVisualRecovery, RAPID_RECOVERY_POLL_MS,',
      '  VisualScoringDeduper, RapidVisualRecovery, ScoringSceneGate, RAPID_RECOVERY_POLL_MS,')
    patch(scorer,
      '  const visualScoringDeduper = useRef(new VisualScoringDeduper());',
      '  const visualScoringDeduper = useRef(new VisualScoringDeduper());\n  const sceneGate=useRef(new ScoringSceneGate());')
    patch(scorer,
      '    meter.current.onTipsReceived(tips.length > 0);',
      """    if(tips.length && !takeoutExclusive.current && visitContext.current.active){
      const ctx=visitContext.current;
      const estimated=tips.some(t=>t.estimate);
      const capturedAt=estimated?deferredEstimate.current?.at:vision.frameRef.current?.photoCapturedAt;
      if(!capturedAt||capturedAt<visitBoundaryAt.current){
        trace('Score suppressed: inference belongs to an earlier visit');return;
      }
      const photo=estimated?deferredEstimate.current?.photo??null:
        vision.frameRef.current?.temporalPhoto??null;
      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now())){
        trace('Score suppressed: same scene or awaiting score acknowledgment');return;
      }
    }
    meter.current.onTipsReceived(tips.length > 0);""")
    patch(scorer,
      '      scoringVisitKey.current=msg.active?msg.key:\'\';',
      """      scoringVisitKey.current=msg.active?msg.key:'';
      if(old.key!==msg.key||old.active!==msg.active)visitBoundaryAt.current=Date.now();
      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);
      if(acknowledgedPhoto){
        temporalDartTracker.current.prime(acknowledgedPhoto,msg.dartsRecorded);
        if(msg.dartsRecorded>0)visualBoardReturn.current.noteAcceptedOccupied(acknowledgedPhoto);
      }""")
    patch(scorer,
      '        lastGoodPose.current=null;',
      '        lastGoodPose.current=null;\n        sceneGate.current.reset();\n        sceneGate.current.setRegion(null);')
    # Temporal estimates must not race the actual AI. Instead preserve
    # their provisional arrival and allow the AI an independent opportunity
    # to score it. If count advances, discard this estimate.
    patch(scorer,
      '  const lastGoodPose=useRef<typeof vision.frameRef.current>(null);',
      """  const lastGoodPose=useRef<typeof vision.frameRef.current>(null);
  const deferredEstimate=useRef<{key:string;count:number;at:number;tip:BoardTip;photo:TemporalFrame}|null>(null);
  const visitBoundaryAt=useRef(0);""")
    patch(scorer,
      '        lastGoodPose.current=null;',
      '        lastGoodPose.current=null;\n        deferredEstimate.current=null;')
    patch(scorer,
      '        latestOnTips.current([{x:physical.x,y:physical.y,confidence:guess.confidence,\n          estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}],0);',
      """        deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,
          tip:{x:physical.x,y:physical.y,confidence:guess.confidence,
            estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}};""")
    patch(scorer,
      '      const runtime=vision.runtimeRef.current;\n      const frame=vision.frameRef.current?.result?vision.frameRef.current:lastGoodPose.current;',
      """      const pendingEstimate=deferredEstimate.current;
      if(pendingEstimate){
        if(pendingEstimate.key!==ctx.key || pendingEstimate.count!==ctx.dartsRecorded ||
           now-pendingEstimate.at>3000)deferredEstimate.current=null;
        else if(now-pendingEstimate.at>=700){
          latestOnTips.current([pendingEstimate.tip],0);
          // Retry only if the authoritative count has not moved. The shared
          // scene gate and server count check prevent a second acceptance.
        }
      }
      const runtime=vision.runtimeRef.current;
      const frame=vision.frameRef.current?.result?vision.frameRef.current:lastGoodPose.current;""")
    # The visit-context and takeout-monitor events can arrive in either
    # order. A reset can disarm the gate while React's boolean is already
    # true, so do not depend on a changed React state to arm it.
    patch(scorer,
      '      const token=fastBoardClear.current.claim(',
      """      const retrievalNow=Date.now(),ctx=visitContext.current;
      if(!ctx.active||ctx.dartsRecorded!==3)return;
      fastBoardClear.current.arm(true,retrievalNow,true);
      pendingRemovalWitness.current.replay(fastBoardClear.current,retrievalNow);
      const token=fastBoardClear.current.claim(""")
    patch(scorer,
      '        fastBoardClear.current.reset();\n        takeoutScene.current.reset();',
      """        fastBoardClear.current.reset();
        takeoutScene.current.reset();
        if(msg.active&&msg.dartsRecorded===3&&takeoutExclusive.current)
          fastBoardClear.current.arm(true,Date.now(),true);""")
    # Capture motion after count two even before the third score reaches
    # the scoreboard; only the gate can authorize submission after three.
    # Keep the existing prewarm-only hand motion policy. Actual removal
    # can be witnessed independently by the full resolution verifier.
    # Do not overwrite a freshly scored occupied image with an arbitrary
    # less-complete photo. Keep the most complete view for disappearance.
    # Initial calibration must be independent of the optional relaxed
    # detector: it often hallucinates a static wire/flight on a clear board.
    # Use the stricter successful inference plus stable photo proof.
    patch(scorer,
      "              const empty=Boolean(relaxed&&!relaxed.tips.some(t=>boardImpactRegion(t.x,t.y)!=='outside'));",
      """              const empty=Boolean(relaxed && !completed.result.tips.some(
                t=>boardImpactRegion(t.x,t.y)!=='outside'));""")
    patch(scorer,
      '                if(reference)temporalDartTracker.current.prime(reference);',
      '                if(reference){temporalDartTracker.current.prime(reference);sceneGate.current.prime(ctx.key,reference);}')
    patch(scorer,
      "          trace('Empty reference acquired from located scan and live video');",
      """          sceneGate.current.prime(ctx.key,image);
          trace('Empty reference acquired from located scan and live video');""")

    # Locally registered comparisons may establish retrieval motion but
    # never independently override a positive model tip. Only the stricter
    # exact-image proof is eligible for the photo-only submission route.
    patch(scorer,
      """          pendingRemovalWitness.current.sawPhotoClear(now);
          fastBoardClear.current.noteVisualClear(now);""",
      """          if(visualBoardReturn.current.matchesCurrentEmpty(image,ctx.dartsRecorded)){
            pendingRemovalWitness.current.sawPhotoClear(now);
            fastBoardClear.current.noteVisualClear(now);
          }else{
            pendingRemovalWitness.current.sawHand(now);
            fastBoardClear.current.noteRetrievalMotion();
          }""")
    # A stale image cannot authorize an occupied-to-empty override. Require
    # the exact inference photo to still match the previously verified board.
    patch(scorer,
      """        const action=fastBoardClear.current.finish(token, Date.now(),
          onBoardTips.length ? 'occupied' : 'empty');""",
      """        if(onBoardTips.length && (!frame.temporalPhoto ||
            !visualBoardReturn.current.matchesCurrentEmpty(frame.temporalPhoto,3)))
          fastBoardClear.current.invalidatePhotoClear();
        const action=fastBoardClear.current.finish(token, Date.now(),
          onBoardTips.length ? 'occupied' : 'empty');""")
    # The older visual deduper is redundant for an owned same-phone visit
    # and can swallow the second independent model scan required by the
    # shared scene gate. Keep it only for legacy/external scorer contexts.
    patch(scorer,
      '      if(!visualScoringDeduper.current.shouldForward(',
      '      if(!visitContext.current.active && !visualScoringDeduper.current.shouldForward(')
    # The wire count guard makes delayed ordinary model reports subject
    # to the same authoritative visit boundary as estimated hits.
    patch(types,
      '  estimate?: {visitKey:string;expectedCount:number};',
      '  estimate?: {visitKey:string;expectedCount:number};\n  visitGuard?: {visitKey:string;expectedCount:number};')
    patch(scorer,
      """        trace('Score suppressed: same scene or awaiting score acknowledgment');return;
      }
    }""",
      """        trace('Score suppressed: same scene or awaiting score acknowledgment');return;
      }
      if(!tips.some(t=>t.estimate)){
        tips=tips.map(t=>({...t,visitGuard:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}));
      }
    }""")
    patch(session,
      '  /** A new physical shaft with a bounded hidden-tip estimate.',
      """  /** Count/visit validation for a regular model observation. A delayed
   * report from a previous throw cannot fill a second scoreboard slot. */
  addGuardedTips(deviceId:string,tips:BoardTip[],key:string,count:number):boolean {
    this.syncVisit();
    const match=this.playableMatch();
    if(!match||!this.cameras.has(deviceId)||!this.scoringPlayerId(match)||
       key!==[match.id,match.legs.length,match.visits.length,match.currentPlayerIndex].join(':')||
       !Number.isInteger(count)||count<0||count>2||
       (match.currentVisit?.darts.length??0)!==count||
       !tips.length||match.currentVisit?.locked)return false;
    this.addTips(deviceId,tips);
    return true;
  }

  /** A new physical shaft with a bounded hidden-tip estimate.""")
    patch(devices,
      """  session.addTips(client.deviceId, tips);""",
      """  const guarded=msg.tips.some((tip:any)=>tip?.visitGuard!==undefined);
  if(guarded){
    const g=msg.tips[0]?.visitGuard;
    if(!g||typeof g.visitKey!=='string'||g.visitKey.length>180||
       !Number.isInteger(g.expectedCount)||
       !msg.tips.every((tip:any)=>tip?.visitGuard?.visitKey===g.visitKey&&
         tip?.visitGuard?.expectedCount===g.expectedCount))return;
    session.addGuardedTips(client.deviceId,tips,g.visitKey,g.expectedCount);
    return;
  }
  session.addTips(client.deviceId, tips);""")

    # One authority for normal scoring. Feed all located scans through
    # the same confirmation tracker; do not let the motion callback race
    # the idle tracker or automatically score a guessed silhouette.
    patch(scorer,
      """        const recoveryNow=Date.now();
        let recovered=idleTipRecovery.current.observe(relaxed.tips,recoveryNow);
        if(!recovered.length && relaxed.tips.length)
          recovered=idleTipRecovery.current.retryConfirmed(recoveryNow);""",
      """        // This is the same current-frame candidate set consumed by
        // the primary path. Confirmation happens at the common boundary.
        const recovered=relaxed.tips;""")
    patch(scorer,
      '  const sceneGate=useRef(new ScoringSceneGate());',
      '  const sceneGate=useRef(new ScoringSceneGate());\n  const confirmedModel=useRef(new IdleTipRecovery());\n  const confirmedModelFrame=useRef<unknown>(null);\n  const requestedTakeout=useRef(false);')
    patch(scorer,
      """    if(!takeoutExclusive.current&&!tips.some(t=>t.estimate)){
      const confirmed=outerMissConfirmation.current.filter(tips,scoringVisitKey.current,""",
      """    if(visitContext.current.active && !takeoutExclusive.current && !tips.some(t=>t.estimate)){
      const frame=vision.frameRef.current;
      if(!frame?.result||frame===confirmedModelFrame.current)return;
      confirmedModelFrame.current=frame;
      // Use the actual located model detections, not the legacy combined
      // strict-plus-rescued set that could include an earlier observation.
      const runtime=vision.runtimeRef.current;
      if(!runtime)return;
      const observed=recoverBoard(frame.keypoints,vision.settings.boardThreshold,
        Math.min(vision.settings.tipThreshold,RELAXED_TIP_THRESHOLD),runtime.lensCalibration);
      if(!observed)return;
      const current=observed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside');
      const now=Date.now();
      let stable=confirmedModel.current.observe(current,now);
      if(!stable.length)stable=confirmedModel.current.retryConfirmed(now);
      // Do not publish a historical missing tip alongside a new one.
      // Match each candidate to a different current tip, so an intermittent
      // older observation cannot reuse the sole currently visible keypoint.
      const used=new Set<number>();
      tips=stable.filter(t=>{
        let index=-1,dist=14500;
        for(let i=0;i<current.length;i++){
          const d=Math.hypot(t.x-current[i].x,t.y-current[i].y);
          if(!used.has(i)&&d<dist){index=i;dist=d;}
        }
        if(index<0)return false;
        used.add(index);return true;
      });
      if(!tips.length)return;
    }
    if(!takeoutExclusive.current&&!tips.some(t=>t.estimate)){
      const confirmed=outerMissConfirmation.current.filter(tips,scoringVisitKey.current,""")
    patch(scorer,
      '        visualScoringDeduper.current.reset();',
      '        visualScoringDeduper.current.reset();\n        confirmedModel.current.reset();\n        confirmedModelFrame.current=null;\n        deferredEstimate.current=null;')
    patch(scorer,
      '        if (recovered.length && eligible() &&',
      '        if ((recovered.length || visitContext.current.active) && eligible() &&')
    # A new current empty scan must reset the confirmation history, but
    # may never escape as a takeout vote during an incomplete visit.
    # Never let retrieval state from a finished turn disable the next one.
    # A later heartbeat may rearm only when the current visit is full.
    patch(scorer,
      '        const enabled=event.data.armed === true;',
      '        requestedTakeout.current=event.data.armed === true;\n        const enabled=requestedTakeout.current && visitContext.current.dartsRecorded===3;')
    patch(scorer,
      '      if(old.key!==msg.key||old.active!==msg.active)visitBoundaryAt.current=Date.now();',
      """      if(old.key!==msg.key||old.active!==msg.active)visitBoundaryAt.current=Date.now();
      const retrieving=msg.active && msg.dartsRecorded===3 && requestedTakeout.current;
      takeoutExclusive.current=retrieving;
      setTakeoutMonitorArmed(retrieving);
      vision.runtimeRef.current?.setRetrieving(retrieving);
      if(!retrieving)photoTakeoutPriority.current=false;""")
    # Use the latest actual count to resume the same serialized inference
    # loop even if React's retrieval boolean has not yet rerendered.
    patch(scorer,
      '        takeoutMonitorArmed, hint:ctx,',
      '        takeoutMonitorArmed:takeoutExclusive.current, hint:ctx,')
    # Low confidence inferred tip positions are useful as suggestions, but
    # must not create a phantom third dart. Normal model confirmations own
    # automatic score acceptance. Keep the existing manual estimate UI.
    patch(scorer,
      """        else if(now-pendingEstimate.at>=700){
          latestOnTips.current([pendingEstimate.tip],0);
          // Retry only if the authoritative count has not moved. The shared
          // scene gate and server count check prevent a second acceptance.
        }""",
      """        else if(now-pendingEstimate.at>=950){
          const tip=pendingEstimate.tip;
          if(window.parent!==window)
            window.parent.postMessage({type:'dartline:temporal-guess',
              visitKey:ctx.key,x:tip.x,y:tip.y,
              label:scoreFromBoardCoords(tip.x,tip.y).label,
              confidence:tip.confidence,obscured:true},window.location.origin);
          deferredEstimate.current=null;
        }""")
    # Align the scheduler, independent-confirmation cadence and retry
    # cadence. Do not stack a second outer-miss confirmation on the
    # already-confirmed same-phone model stream.
    patch(scorer,
      '  VisualScoringDeduper, RapidVisualRecovery, ScoringSceneGate, RAPID_RECOVERY_POLL_MS,',
      '  VisualScoringDeduper, RapidVisualRecovery, ScoringSceneGate, localTipArrival, RAPID_RECOVERY_POLL_MS,')
    patch(scorer,
      '  const rapidVisualRecovery = useRef(new RapidVisualRecovery());',
      '  const rapidVisualRecovery = useRef(new RapidVisualRecovery(275,450));')
    patch(scorer,
      '  const confirmedModel=useRef(new IdleTipRecovery());',
      '  const confirmedModel=useRef(new IdleTipRecovery(250,350));')
    patch(scorer,
      '    if(!takeoutExclusive.current&&!tips.some(t=>t.estimate)){',
      '    if(!visitContext.current.active&&!takeoutExclusive.current&&!tips.some(t=>t.estimate)){')
    patch(scorer,
      '      const now=Date.now();\n      let stable=confirmedModel.current.observe(current,now);',
      """      const now=Date.now();
      if(current.length>visitContext.current.dartsRecorded)
        rapidVisualRecovery.current.newPhysicalDart(now);
      let stable=confirmedModel.current.observe(current,now);""")
    # A stationary model scan can be useful even if a small vibration or
    # a motion-dot change occurred during inference. The frame timestamp,
    # independent model confirmation and scene gate are still required.
    patch(scorer,
      '            movementEpoch.current !== initialEpoch) return;',
      '            (!visitContext.current.active && movementEpoch.current !== initialEpoch)) return;')
    patch(scorer,
      '            movementEpoch.current === initialEpoch) {',
      '            (visitContext.current.active || movementEpoch.current === initialEpoch)) {')
    # Disable the redundant second-look timer for the same-phone path.
    # The common serialized candidate scheduler supplies confirmations.
    patch(scorer,
      '    const ready = () => !takeoutMonitorArmed && shouldScanStationaryBoard({',
      '    const ready = () => !visitContext.current.active && !takeoutMonitorArmed && shouldScanStationaryBoard({')
    # Use the acknowledged board coordinates, including manual corrections,
    # rather than guessing which entries in a previous model batch scored.
    hudSource=hud.read_text(encoding='utf-8')
    if hudSource.count('key:visitIdentity, active:ownsVisit, dartsRecorded:darts.length,')!=2:
      raise RuntimeError('Expected two scoreboard visit announcements')
    hud.write_text(hudSource.replace(
      'key:visitIdentity, active:ownsVisit, dartsRecorded:darts.length,',
      'key:visitIdentity, active:ownsVisit, dartsRecorded:darts.length, knownTips:darts.map(d=>({x:d.x,y:d.y})),'
    ).replace('[visitIdentity,ownsVisit,darts.length]','[visitIdentity,ownsVisit,darts]'),encoding='utf-8')
    patch(scorer,
      "  const visitContext = useRef({key:'',active:false,dartsRecorded:0});",
      """  const visitContext = useRef({key:'',active:false,dartsRecorded:0});
  const acknowledgedTips=useRef<{x:number;y:number}[]>([]);""")
    patch(scorer,
      '      const old=visitContext.current;',
      """      acknowledgedTips.current=Array.isArray(msg.knownTips)?
        msg.knownTips.filter((t:any)=>Number.isFinite(t?.x)&&Number.isFinite(t?.y)).slice(0,3):[];
      const old=visitContext.current;""")
    patch(scorer,
      'import { transformPoint } from',
      'import { transformPoint, invertMatrix3x3, boardToNormalized } from')
    patch(scorer,
      '      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now())){',
      """      const frame=vision.frameRef.current;
      const runtime=vision.runtimeRef.current;
      const inverse=frame?.result?invertMatrix3x3(frame.result.homography):null;
      const local=Boolean(inverse && runtime && !estimated &&
        acknowledgedTips.current.length===ctx.dartsRecorded &&
        localTipArrival(sceneGate.current.acceptedPhoto,photo,tips,acknowledgedTips.current,
          t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))));
      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now(),local)){""")

    # The neural model is allowed to miss a tiny or obstructed tip. A
    # persistent new physical shaft is a second source of evidence, but
    # not a second independent authority: it shares the same atomic visit
    # and count checkpoint as ordinary recognition.
    patch(scorer,
      'import { TemporalDartTracker, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame }',
      'import { TemporalDartTracker, PersistentDartEvidence, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame }')
    patch(scorer,
      '  const confirmedModel=useRef(new IdleTipRecovery(250,350));',
      '  const confirmedModel=useRef(new IdleTipRecovery(250,350,.30));\n  const persistentArrival=useRef(new PersistentDartEvidence());')
    patch(scorer,
      '        confirmedModel.current.reset();',
      '        confirmedModel.current.reset();\n        persistentArrival.current.reset();')
    patch(scorer,
      '        sceneGate.current.setRegion(null);',
      '        sceneGate.current.setRegion(null);\n        persistentArrival.current.reset();')
    # A weak prediction can contribute ONLY when a local newly arrived
    # foreground patch independently corroborates it. Never lower the
    # removal verifier's confidence requirement or the external scorer.
    patch(scorer,
      '    if(onBoard===null)return;\n    tips=onBoard;',
      '    if(onBoard===null && (!visitContext.current.active || takeoutExclusive.current))return;\n    tips=onBoard??[];')
    patch(scorer,
      """      const observed=recoverBoard(frame.keypoints,vision.settings.boardThreshold,
        Math.min(vision.settings.tipThreshold,RELAXED_TIP_THRESHOLD),runtime.lensCalibration);
      if(!observed)return;
      const current=observed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside');""",
      """      const observed=recoverBoard(frame.keypoints,vision.settings.boardThreshold,
        Math.min(vision.settings.tipThreshold,.30),runtime.lensCalibration);
      if(!observed)return;
      const inverse=invertMatrix3x3(observed.homography);
      const current=observed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside' &&
        (t.confidence>=RELAXED_TIP_THRESHOLD ||
          (inverse && acknowledgedTips.current.length===visitContext.current.dartsRecorded &&
           localTipArrival(sceneGate.current.acceptedPhoto,frame.temporalPhoto??null,[t],
             acknowledgedTips.current,p=>boardToNormalized([p.x,p.y],inverse,
               sliderValueToLensK1(runtime.lensCalibration)),.30))));""")
    patch(scorer,
      't=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))));',
      't=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration)),.30));')
    # Discard single-frame guesses as automatic candidates. The confirmed
    # fallback below owns the captured photo and may publish an editable
    # estimated score only after three independent, consistent sightings.
    patch(scorer,
      """      const pendingEstimate=deferredEstimate.current;
      if(pendingEstimate){
        if(pendingEstimate.key!==ctx.key || pendingEstimate.count!==ctx.dartsRecorded ||
           now-pendingEstimate.at>3000)deferredEstimate.current=null;
        else if(now-pendingEstimate.at>=950){
          const tip=pendingEstimate.tip;
          if(window.parent!==window)
            window.parent.postMessage({type:'dartline:temporal-guess',
              visitKey:ctx.key,x:tip.x,y:tip.y,
              label:scoreFromBoardCoords(tip.x,tip.y).label,
              confidence:tip.confidence,obscured:true},window.location.origin);
          deferredEstimate.current=null;
        }
      }""",
      """      const pendingEstimate=deferredEstimate.current;
      if(pendingEstimate && (pendingEstimate.key!==ctx.key ||
        pendingEstimate.count!==ctx.dartsRecorded || now-pendingEstimate.at>1800))
        deferredEstimate.current=null;""")
    patch(scorer,
      """      if(!runtime?.camera.active || !frame?.result){trace('Physical scanner: waiting for board pose');return;}
      const guess=temporalDartTracker.current.observe(image,now,""",
      """      if(!runtime?.camera.active || !frame?.result){trace('Physical scanner: waiting for board pose');return;}
      const inBoard=(gx:number,gy:number)=>{
        const p=project(gx,gy);
        return !!p && boardImpactRegion(p[0],p[1])!=='outside';
      };
      if(decodedFrameId!==null && locatedVideoSource.current===stream &&
         lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000){
        const confirmed=persistentArrival.current.observe(ctx.key,ctx.dartsRecorded,
          sceneGate.current.acceptedPhoto,image,visualBoardReturn.current.emptyReference,
          visualBoardReturn.current.regionMask,decodedFrameId,now,inBoard,
          g=>scorePhysicalDart(g,project)?.label??null);
        if(confirmed && !sceneGate.current.hasPendingReport(now)){
          const hit=scorePhysicalDart(confirmed,project);
          if(hit){
            deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,
              tip:{x:hit.x,y:hit.y,confidence:confirmed.confidence,
                estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}};
            trace('Persistent physical arrival: estimated '+hit.label);
            latestOnTips.current([deferredEstimate.current.tip],0);
            return;
          }
        }
      }
      const guess=temporalDartTracker.current.observe(image,now,""")
    patch(scorer,
      """      const physical=scorePhysicalDart(guess,project);
      trace('Dart: '+(physical?.label??'weak shape')+' quality '+guess.confidence.toFixed(2)
        +' '+(guess.obscured?'hidden':'visible')+' count '+guess.recordedBefore+'/'+ctx.dartsRecorded);
      if(physical && (physical.label!=='miss'||strongNewPhysicalMiss(x,y,guess)) &&
         guess.recordedBefore===ctx.dartsRecorded &&
         ctx.dartsRecorded<3 && decodedFrameId!==null &&
         locatedVideoSource.current===stream &&
         lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000){
        // Atomic visit/count prevents the normal AI and visual fallback
        // from both claiming the same arrival. Visible and hidden hits,
        // including the number ring, use the same independent pathway.
        trace('Physical score sent: '+physical.label+' slot '+(ctx.dartsRecorded+1));
        deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,
          tip:{x:physical.x,y:physical.y,confidence:guess.confidence,
            estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}};
        return;
      }""",
      """      if(strongNewPhysicalMiss(x,y,guess))
        trace('Physical scanner: outer miss candidate awaiting persistent evidence');""")
    patch(scorer,
      '      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now(),local)){',
      """      const verifiedEstimate=estimated && deferredEstimate.current?.key===ctx.key &&
        deferredEstimate.current.count===ctx.dartsRecorded &&
        tips.length===1 && tips[0]===deferredEstimate.current.tip;
      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now(),
        local||verifiedEstimate)){""")

    # A known high-confidence visible tip teaches which end of the
    # silhouette is the point on THIS camera. Learn only from a single
    # newly acknowledged ordinary model score, never from an estimate.
    patch(scorer,
      'import { TemporalDartTracker, PersistentDartEvidence, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame }',
      'import { TemporalDartTracker, PersistentDartEvidence, ShaftDirectionCalibration, detectFragmentedArrival, readTemporalCamera, TEMPORAL_POLL_MS, type TemporalFrame, type TemporalGuess }')
    patch(scorer,
      '  const persistentArrival=useRef(new PersistentDartEvidence());',
      """  const persistentArrival=useRef(new PersistentDartEvidence());
  const shaftCalibration=useRef(new ShaftDirectionCalibration());
  const pendingCalibration=useRef<{key:string;count:number;photo:TemporalFrame;
    shape:TemporalGuess;tip:readonly number[]}|null>(null);""")
    patch(scorer,
      '        sceneGate.current.setRegion(null);\n        persistentArrival.current.reset();',
      """        sceneGate.current.setRegion(null);
        persistentArrival.current.reset();
        shaftCalibration.current.reset();
        pendingCalibration.current=null;""")
    patch(scorer,
      '        confirmedModel.current.reset();\n        persistentArrival.current.reset();',
      """        confirmedModel.current.reset();
        persistentArrival.current.reset();
        pendingCalibration.current=null;""")
    patch(scorer,
      '      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);',
      """      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);
      const example=pendingCalibration.current;
      if(example && acknowledgedPhoto===example.photo && msg.key===example.key &&
         msg.dartsRecorded===example.count+1){
        shaftCalibration.current.learn(example.shape,example.tip);
      }
      if(msg.key!==old.key||msg.dartsRecorded!==old.dartsRecorded)
        pendingCalibration.current=null;""")
    patch(scorer,
      '          g=>scorePhysicalDart(g,project)?.label??null);',
      '          g=>scorePhysicalDart(g,project)?.label??null,g=>shaftCalibration.current.orient(g));')
    patch(scorer,
      """      if(!tips.some(t=>t.estimate)){
        tips=tips.map(t=>({...t,visitGuard:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}));
      }""",
      """      if(!estimated){
        if(inverse && runtime && !pendingCalibration.current &&
           acknowledgedTips.current.length===ctx.dartsRecorded){
          const newTips=tips.filter(t=>t.confidence>=.80&&acknowledgedTips.current.every(
            k=>Math.hypot(k.x-t.x,k.y-t.y)>14500));
          const before=sceneGate.current.acceptedPhoto;
          const empty=visualBoardReturn.current.emptyReference;
          if(newTips.length===1 && before && empty){
            const shape=detectFragmentedArrival(before,photo,empty,visualBoardReturn.current.regionMask);
            const point=boardToNormalized([newTips[0].x,newTips[0].y],inverse,
              sliderValueToLensK1(runtime.lensCalibration));
            if(shape&&point)pendingCalibration.current={key:ctx.key,count:ctx.dartsRecorded,photo,shape,tip:point};
          }
        }
        tips=tips.map(t=>({...t,visitGuard:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}));
      }""")

    # Same-phone scoring must consume a single witnessed physical impact.
    # A new model interpretation of that impact cannot fill another slot.
    patch(scorer,
      'ScoringSceneGate, localTipArrival, RAPID_RECOVERY_POLL_MS,',
      'ScoringSceneGate, DartArrivalPermit, arrivalTipSupport, localTipArrival, RAPID_RECOVERY_POLL_MS,')
    patch(scorer,
      '  const sceneGate=useRef(new ScoringSceneGate());',
      '  const sceneGate=useRef(new ScoringSceneGate());\n  const arrivalPermit=useRef(new DartArrivalPermit());')
    patch(scorer,
      '        sceneGate.current.reset();\n        sceneGate.current.setRegion(null);',
      '        sceneGate.current.reset();\n        arrivalPermit.current.reset();\n        sceneGate.current.setRegion(null);')
    patch(scorer,
      '      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);',
      '      arrivalPermit.current.acknowledge(msg.key,msg.dartsRecorded);\n      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);')
    patch(scorer,
      '      const decodedFrameId=freshVideoFrames.current.sample(video,now);',
      """      const decodedFrameId=freshVideoFrames.current.sample(video,now);
      if(decodedFrameId!==null && ctx.active && ctx.dartsRecorded<3 && !takeoutExclusive.current)
        arrivalPermit.current.observe(ctx.key,ctx.dartsRecorded,image,decodedFrameId,now,
          visualBoardReturn.current.regionMask);""")
    patch(scorer,
      '        if(confirmed && !sceneGate.current.hasPendingReport(now)){',
      """        if(confirmed && !sceneGate.current.hasPendingReport(now) &&
           arrivalPermit.current.available(ctx.key,ctx.dartsRecorded,now) &&
           arrivalPermit.current.age(now)>=1200 && arrivalPermit.current.hasPersistentForeground && !arrivalPermit.current.pending){""")
    patch(scorer,
      """      const verifiedEstimate=estimated && deferredEstimate.current?.key===ctx.key &&
        deferredEstimate.current.count===ctx.dartsRecorded &&
        tips.length===1 && tips[0]===deferredEstimate.current.tip;
      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,Date.now(),
        local||verifiedEstimate)){""",
      """      const verifiedEstimate=estimated && deferredEstimate.current?.key===ctx.key &&
        deferredEstimate.current.count===ctx.dartsRecorded &&
        tips.length===1 && tips[0]===deferredEstimate.current.tip;
      const when=Date.now();
      // Keep the strongest genuinely new confirmed model point, never
      // publish a batch of possible interpretations of a single impact.
      const support=inverse && runtime && !estimated?
        arrivalTipSupport(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,photo,
          t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))):undefined;
      const chosen=arrivalPermit.current.choose(tips,acknowledgedTips.current,support);
      if(!chosen || (estimated && !verifiedEstimate) ||
         (!estimated && chosen.confidence<.50 && !local) ||
         (!estimated && boardImpactRegion(chosen.x,chosen.y)==='miss' && chosen.confidence<.80 && !local))return;
      if(!arrivalPermit.current.available(ctx.key,ctx.dartsRecorded,when)){
        const recovered=Boolean(!estimated && inverse && runtime &&
          acknowledgedTips.current.length===ctx.dartsRecorded &&
          arrivalPermit.current.recoverLocatedArrival(ctx.key,ctx.dartsRecorded,when,
            sceneGate.current.acceptedPhoto,photo,chosen,acknowledgedTips.current,
            t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))));
        if(!recovered){trace('Score suppressed: no new physical impact');return;}
        trace('Confirmed visible arrival: local foreground recovery');
      }
      tips=[chosen];
      if(!photo || !sceneGate.current.allow(ctx.key,ctx.dartsRecorded,tips,photo,when,true) ||
         !arrivalPermit.current.reserve(ctx.key,ctx.dartsRecorded,when,chosen)){""")
    patch(scorer,
      'tips=tips.map(t=>({...t,visitGuard:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}));',
      'tips=tips.map(t=>({...t,visitGuard:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded,singleArrival:true}}));')
    # Single-camera ordinary recognition uses the same atomic one-slot
    # transaction as a recovered tip, without marking a normal score EST.
    patch(types,
      '  visitGuard?: {visitKey:string;expectedCount:number};',
      '  visitGuard?: {visitKey:string;expectedCount:number;singleArrival?:boolean};')
    patch(session,
      'addEstimatedTip(deviceId:string,tip:BoardTip,key:string,expectedCount:number):boolean {',
      'addEstimatedTip(deviceId:string,tip:BoardTip,key:string,expectedCount:number,estimated=true):boolean {')
    patch(session,
      '       tip.confidence<.67||tip.confidence>1||',
      '       tip.confidence<(estimated ? .67 : .30)||tip.confidence>1||')
    patch(session,
      'winningConfidence:tip.confidence,estimated:true},',
      'winningConfidence:tip.confidence,estimated},')
    patch(devices,
      '    session.addGuardedTips(client.deviceId,tips,g.visitKey,g.expectedCount);',
      """    if(g.singleArrival===true){
      if(tips.length!==1)return;
      session.addEstimatedTip(client.deviceId,tips[0],g.visitKey,g.expectedCount,false);
    }else session.addGuardedTips(client.deviceId,tips,g.visitKey,g.expectedCount);""")

    # Do not reuse an inference captured before the previous score was
    # acknowledged. A later callback from the old physical scene may
    # carry a completely different tip prediction.
    patch(scorer,
      '  const visitBoundaryAt=useRef(0);',
      '  const visitBoundaryAt=useRef(0);\n  const dartCountBoundaryAt=useRef(0);')
    patch(scorer,
      '      arrivalPermit.current.acknowledge(msg.key,msg.dartsRecorded);',
      """      if(old.key!==msg.key||old.dartsRecorded!==msg.dartsRecorded||old.active!==msg.active){
        dartCountBoundaryAt.current=Date.now();
      }
      arrivalPermit.current.acknowledge(msg.key,msg.dartsRecorded);""")
    patch(scorer,
      '      if(!capturedAt||capturedAt<visitBoundaryAt.current){',
      '      if(!capturedAt||capturedAt<Math.max(visitBoundaryAt.current,dartCountBoundaryAt.current)){')
    # A shaft-only miss is not reliable if its inferred tip could lie in
    # a scoring bed. Let a model-confirmed zero score normally; otherwise
    # keep ambiguous zero-point guesses editable rather than adding one.
    patch(scorer,
      """          if(hit){
            deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,""",
      """          if(hit && hit.label==='miss' &&
             (!strongNewPhysicalMiss(hit.x,hit.y,confirmed) || confirmed.confidence<.86)){
            if(window.parent!==window)
              window.parent.postMessage({type:'dartline:temporal-guess',visitKey:ctx.key,
                x:hit.x,y:hit.y,label:hit.label,confidence:confirmed.confidence,obscured:true},window.location.origin);
            return;
          }
          if(hit){
            deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,""")

    # Keep normal inference and every removal scan unchanged. On unresolved
    # scoring visits, occasionally run a second, geometry-preserving shadow
    # enhanced view. The raw inference photo remains the physical evidence.
    patch(runtime,
      "import {readTemporalCamera,type TemporalFrame} from '../lib/temporalDartEvidence';",
      "import {readTemporalCamera,enhanceDarkDartPixels,type TemporalFrame} from '../lib/temporalDartEvidence';")
    patch(runtime,
      '  inferCandidates: () => Promise<BoardTip[] | null>;',
      '  inferCandidates: (shadowRescue?:boolean) => Promise<BoardTip[] | null>;')
    patch(runtime,
      '  async function infer(publishEmpty = true, publishTips = true) {',
      '  async function infer(publishEmpty = true, publishTips = true, shadowRescue=false) {')
    patch(runtime,
      'done: inferFrame(cameraSession, publishEmpty, publishTips)',
      'done: inferFrame(cameraSession, publishEmpty, publishTips, shadowRescue)')
    patch(runtime,
      'async function inferFrame(session: number, publishEmpty: boolean, publishTips: boolean): Promise<BoardTip[]> {',
      'async function inferFrame(session: number, publishEmpty: boolean, publishTips: boolean, shadowRescue:boolean): Promise<BoardTip[]> {')
    patch(runtime,
      """    inferCandidates: () => busy || !camera.active
      ? Promise.resolve(null) : infer(false, false),""",
      """    inferCandidates: (shadowRescue=false) => busy || !camera.active
      ? Promise.resolve(null) : infer(false, false, shadowRescue && !retrieving),""")
    patch(runtime,
      '  photoCapturedAt?:number;',
      '  photoCapturedAt?:number;\n  shadowRescue?:boolean;')
    patch(runtime,
      '  let evidenceCanvas:HTMLCanvasElement|null=null;',
      '  let evidenceCanvas:HTMLCanvasElement|null=null;\n  let shadowCanvas:HTMLCanvasElement|null=null;')
    patch(runtime,
      '      let outcome: Awaited<ReturnType<ModelRunner[\'run\']>>;',
      """      let inferenceSource:HTMLVideoElement|HTMLCanvasElement=video;
      let enhanced=false;
      if(shadowRescue && !publishTips && !retrieving){
        try {
          const {cropX,cropY,cropSize}=getCenterSquareCrop(video);
          if(!shadowCanvas)shadowCanvas=document.createElement('canvas');
          const size=Math.min(cropSize,inputSize());
          if(shadowCanvas.width!==size||shadowCanvas.height!==size){
            shadowCanvas.width=size;shadowCanvas.height=size;
          }
          const context=shadowCanvas.getContext('2d',{willReadFrequently:true});
          if(context){
            context.drawImage(video,cropX,cropY,cropSize,cropSize,0,0,size,size);
            const pixels=context.getImageData(0,0,size,size);
            enhanceDarkDartPixels(pixels.data,size,size);
            context.putImageData(pixels,0,0);
            inferenceSource=shadowCanvas;enhanced=true;
          }
        }catch{ /* A failed rescue is a regular raw candidate scan. */ }
      }
      let outcome: Awaited<ReturnType<ModelRunner['run']>>;""")
    patch(runtime,
      'outcome = await runner.run(video, inputSize(), { forceCpuPreprocessing });',
      'outcome = await runner.run(inferenceSource, inputSize(), { forceCpuPreprocessing });')
    patch(runtime,
      'outcome = await runner.run(video, inputSize(), { forceCpuPreprocessing: true });',
      'outcome = await runner.run(inferenceSource, inputSize(), { forceCpuPreprocessing: true });')
    patch(runtime,
      '        photoCapturedAt,\n        keypoints,',
      '        photoCapturedAt,\n        shadowRescue:enhanced,\n        keypoints,')
    patch(scorer,
      """      void runtime.inferCandidates().then(result => {
        // A busy/skipped inference is NOT a completed independent sample.""",
      """      const shadowRescue=visitContext.current.active &&
        visitContext.current.dartsRecorded<3 && !takeoutExclusive.current &&
        visualBoardReturn.current.hasEmptyReference &&
        recoveryStats.current.completed%3===2;
      void runtime.inferCandidates(shadowRescue).then(result => {
        // A busy/skipped inference is NOT a completed independent sample.""")
    # An enhanced scan cannot supply an empty reference or replace raw
    # occupied removal evidence. It can only support recognition.
    patch(scorer,
      "            if(ctx.dartsRecorded===0&&!visualBoardReturn.current.hasEmptyReference){",
      "            if(!completed.shadowRescue && ctx.dartsRecorded===0&&!visualBoardReturn.current.hasEmptyReference){")
    patch(scorer,
      "            if(ctx.dartsRecorded>0 && completed.result.tips.some",
      "            if(!completed.shadowRescue && ctx.dartsRecorded>0 && completed.result.tips.some")
    patch(scorer,
      '          } else if(ctx.dartsRecorded===0){\n            visualBoardReturn.current.observeLocatedEmpty(null,false,now);',
      '          } else if(!completed.shadowRescue && ctx.dartsRecorded===0){\n            visualBoardReturn.current.observeLocatedEmpty(null,false,now);')
    patch(scorer,
      '      confirmedModelFrame.current=frame;',
      """      confirmedModelFrame.current=frame;
      if(frame.shadowRescue)trace('Dark-section contrast rescue scan');""")

    # Do not lose the second/third arrival if the first is still awaiting
    # independent model confirmation. Keep the original event photo for
    # identity ranking, and require real local evidence for buffered events.
    patch(scorer,
      'arrivalTipSupport(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,photo,',
      'arrivalTipSupport(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,arrivalPermit.current.impactPhoto??photo,')
    patch(scorer,
      'arrivalPermit.current.age(now)>=1200 && arrivalPermit.current.hasPersistentForeground && !arrivalPermit.current.pending',
      'arrivalPermit.current.age(now)>=1200 && arrivalPermit.current.hasPersistentForeground && !arrivalPermit.current.pending && !arrivalPermit.current.needsEventSupport')
    # Report each distinct stage rather than claiming that an AI scan
    # necessarily reached the scorer. These counters are on-device only.
    patch(scorer,
      '      if(!stable.length)stable=confirmedModel.current.retryConfirmed(now);',
      """      if(!stable.length)stable=confirmedModel.current.retryConfirmed(now);
      trace('Recognition: '+observed.tips.length+' raw, '+current.length+
        ' eligible, '+stable.length+' confirmed; '+arrivalPermit.current.bufferedCount+' pending impacts');""")
    patch(scorer,
      '      if(!chosen || (estimated && !verifiedEstimate) ||',
      """      if(!chosen){trace('Recognition: no unmatched tip supported by current impact');return;}
      if((estimated && !verifiedEstimate) ||""")
    # Avoid using a shadow-only negative as evidence to reset a normal
    # track: enhanced scans are supplemental, not a new raw camera scene.
    patch(scorer,
      '      let stable=confirmedModel.current.observe(current,now);',
      '      if(frame.shadowRescue && !current.length)return;\n      let stable=confirmedModel.current.observe(current,now);')
    # Weak model candidates can use the actual pre-impact photo rather than
    # a full-board checkpoint which already included a later unscored dart.
    patch(scorer,
      'localTipArrival(sceneGate.current.acceptedPhoto,frame.temporalPhoto??null,[t],',
      'localTipArrival(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,frame.temporalPhoto??null,[t],')

    # Retain the candidate labels the player actually sees. Incoming
    # estimates may add alternatives, but cannot overwrite a visible
    # button while the player is trying to tap it.
    patch(hud,
      """  const [temporalGuess,setTemporalGuess] = useState<{""",
      """  const [temporalGuesses,setTemporalGuesses] = useState<{""")
    patch(hud,
      """    visitKey:string;obscured:boolean;
  }|null>(null);""",
      """    visitKey:string;obscured:boolean;slot:number;
  }[]>([]);
  const [dismissedGuessSlot,setDismissedGuessSlot]=useState('');
  const guessSlot=visitIdentity+':'+darts.length;""")
    patch(hud,
      """         darts.length>=view.dartsPerVisit ||""",
      """         raw.slot!==darts.length || dismissedGuessSlot===guessSlot ||
         darts.length>=view.dartsPerVisit ||""")
    patch(hud,
      """      setTemporalGuess({x:raw.x,y:raw.y,
        label:mapped.label,confidence:raw.confidence,
        visitKey:raw.visitKey,obscured:raw.obscured===true});""",
      """      setTemporalGuesses(previous=>{
        const current=previous.filter(g=>g.visitKey===visitIdentity&&g.slot===darts.length);
        if(current.some(g=>g.label===mapped.label)||current.length>=5)return current;
        return [...current,{x:raw.x,y:raw.y,label:mapped.label,
          confidence:raw.confidence,visitKey:raw.visitKey,
          obscured:raw.obscured===true,slot:darts.length}];
      });""")
    patch(hud,
      """  },[ownsVisit,visitIdentity,darts.length,view.dartsPerVisit]);
  useEffect(()=>{setTemporalGuess(null);},[visitIdentity,darts.length]);""",
      """  },[ownsVisit,visitIdentity,darts.length,view.dartsPerVisit,dismissedGuessSlot,guessSlot]);
  useEffect(()=>{setTemporalGuesses([]);setDismissedGuessSlot('');},[visitIdentity,darts.length]);""")
    patch(hud,
      """      {temporalGuess && active && canAddDart && darts.length<view.dartsPerVisit && (
        <div className="dartline-hud-temporal-guess" role="status">
          <strong>Camera saw a possible hidden or missed dart: {temporalGuess.label}</strong>
          <span>{temporalGuess.obscured
            ? 'Tip partly hidden: estimated from the newly visible shaft'
            : 'Estimated from the board change, not a confirmed AI tip'}</span>
          <div className="dartline-hud-temporal-actions">
            <Button size="xs" color="teal" onClick={()=>{
              onAddDart({x:temporalGuess.x,y:temporalGuess.y,
                score:scoreFromBoardCoords(temporalGuess.x,temporalGuess.y)});
              setTemporalGuess(null);
            }}>Use estimate</Button>
            <Button size="xs" variant="default" onClick={()=>setTemporalGuess(null)}>Dismiss</Button>
          </div>
        </div>
      )}""",
      """      {temporalGuesses.some(g=>g.visitKey===visitIdentity&&g.slot===darts.length) &&
        dismissedGuessSlot!==guessSlot && active && canAddDart && darts.length<view.dartsPerVisit && (
        <div className="dartline-hud-temporal-guess" role="status">
          <strong>Possible dart {darts.length+1} — choose a score</strong>
          <span>Estimates stay here until you choose, dismiss, or a score is recorded.</span>
          <div className="dartline-hud-temporal-actions" style={{display:'flex',flexWrap:'wrap',gap:6}}>
            {temporalGuesses.filter(g=>g.visitKey===visitIdentity&&g.slot===darts.length).map(g=>(
              <Button key={g.label} size="sm" color="teal" onClick={()=>{
                setDismissedGuessSlot(guessSlot);setTemporalGuesses([]);
                onAddDart({x:g.x,y:g.y,score:scoreFromBoardCoords(g.x,g.y)});
              }}>{g.label}</Button>
            ))}
            <Button size="sm" variant="default" onClick={()=>{
              setDismissedGuessSlot(guessSlot);setTemporalGuesses([]);
            }}>Dismiss</Button>
          </div>
        </div>
      )}""")
    # Every estimate belongs to a specific scoreboard slot, not just visit.
    scorerSource=scorer.read_text(encoding='utf-8')
    scorerSource=scorerSource.replace("type:'dartline:temporal-guess',visitKey:ctx.key,","type:'dartline:temporal-guess',visitKey:ctx.key,slot:ctx.dartsRecorded,")
    scorerSource=scorerSource.replace("type:'dartline:temporal-guess', visitKey:ctx.key,","type:'dartline:temporal-guess', visitKey:ctx.key,slot:ctx.dartsRecorded,")
    scorer.write_text(scorerSource,encoding='utf-8')
    # A bad head of the impact queue must not block a confirmed later
    # arrival for twenty seconds. Preserve the user's manual alternatives.
    patch(scorer,
      """      if(!chosen){trace('Recognition: no unmatched tip supported by current impact');return;}""",
      """      if(!chosen){
        if(arrivalPermit.current.retireUnresolvedHead(when)){
          rapidVisualRecovery.current.newPhysicalDart(when,true);
          trace('Recognition: moved past unresolved impact; later event retained');
        }else trace('Recognition: no unmatched tip supported by current impact');
        return;
      }""")
    # Repeated full foreground fits on every camera tick can compete with
    # the primary model on a mobile CPU. Only fit a physical estimate once
    # there is a pending witnessed impact, and no report awaiting the server.
    # The raw frame sampler, normal model and takeout logic are unchanged.
    patch(scorer,
      """      if(decodedFrameId!==null && locatedVideoSource.current===stream &&
         lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000){
        const confirmed=persistentArrival.current.observe""",
      """      if(decodedFrameId!==null && locatedVideoSource.current===stream &&
         lastLocatedAt.current>0 && now-lastLocatedAt.current<=12000 &&
         arrivalPermit.current.available(ctx.key,ctx.dartsRecorded,now) &&
         !sceneGate.current.hasPendingReport(now) && !arrivalPermit.current.needsEventSupport){
        const confirmed=persistentArrival.current.observe""")
    # Prefer the raw model when it is already confirming a new tip.
    patch(scorer,
      '        recoveryStats.current.completed%3===2;',
      '        arrivalPermit.current.bufferedCount>0 && recoveryStats.current.completed%4===3;')

    patch(scorer,
      '            t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))));',
      '            t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration)),true));')
    patch(scorer,
      '      if(!frame?.result||frame===confirmedModelFrame.current)return;',
      """      if(!frame?.result||frame===confirmedModelFrame.current||
        !frame.photoCapturedAt||frame.photoCapturedAt<Math.max(visitBoundaryAt.current,dartCountBoundaryAt.current))return;""")
    # Separate the confirmation histories. A raw miss must not clear a
    # shadow-only candidate before the next contrast inference can see it.
    source=scorer.read_text(encoding='utf-8')
    scorer.write_text(
      "import { IndependentViewTipRecovery, shouldProbeContrast } from '../../lib/idleTipRecovery';\n"+source,
      encoding='utf-8')
    patch(scorer,
      '  const confirmedModel=useRef(new IdleTipRecovery(250,350,.30));',
      '  const confirmedModel=useRef(new IndependentViewTipRecovery(250,350,.30));\n  const lastRawCandidateAt=useRef(0);')
    patch(scorer,
      '        confirmedModel.current.reset();',
      '        confirmedModel.current.reset();\n        lastRawCandidateAt.current=0;')
    patch(scorer,
      """      if(frame.shadowRescue && !current.length)return;
      let stable=confirmedModel.current.observe(current,now);
      if(!stable.length)stable=confirmedModel.current.retryConfirmed(now);""",
      """      const shadow=frame.shadowRescue===true;
      if(!shadow && current.some(t=>acknowledgedTips.current.every(k=>
        Math.hypot(k.x-t.x,k.y-t.y)>14500)))lastRawCandidateAt.current=now;
      let stable=confirmedModel.current.observe(current,now,shadow);
      if(!stable.length)stable=confirmedModel.current.retryConfirmed(now,shadow);""")
    patch(scorer,
      '        arrivalPermit.current.bufferedCount>0 && recoveryStats.current.completed%4===3;',
      """        shouldProbeContrast(recoveryStats.current.completed,arrivalPermit.current.bufferedCount>0,
          Date.now()-lastRawCandidateAt.current<1400);""")
    # Real phone diagnostic: 3 raw / 1 eligible / 1 confirmed, count 2,
    # no pending impact. Do not discard weak observations before tracking;
    # only allow an independently confirmed newcomer to pass the physical
    # evidence gate. Existing weak tips also help identify old darts.
    patch(scorer,
      """      const current=observed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside' &&
        (t.confidence>=RELAXED_TIP_THRESHOLD ||
          (inverse && acknowledgedTips.current.length===visitContext.current.dartsRecorded &&
           localTipArrival(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,frame.temporalPhoto??null,[t],
             acknowledgedTips.current,p=>boardToNormalized([p.x,p.y],inverse,
               sliderValueToLensK1(runtime.lensCalibration)),.30))));""",
      """      const current=observed.tips.filter(t=>boardImpactRegion(t.x,t.y)!=='outside' && t.confidence>=.30);""")
    patch(scorer, '      const inverse=invertMatrix3x3(observed.homography);\n', '')
    # Only a plausible new raw tip may defer contrast rescues. Old tip
    # jitter and unsupported low-confidence predictions cannot starve them.
    patch(scorer,
      """      if(!shadow && current.some(t=>acknowledgedTips.current.every(k=>
        Math.hypot(k.x-t.x,k.y-t.y)>14500)))lastRawCandidateAt.current=now;""",
      """      if(!shadow && current.some(t=>t.confidence>=.65 && acknowledgedTips.current.every(k=>
        Math.hypot(k.x-t.x,k.y-t.y)>30000)))lastRawCandidateAt.current=now;""")
    # Local evidence must belong to the actual candidate being published,
    # not just any tip in the batch. The known-tip assignment still runs
    # on every confirmed tip before filtering the unmatched newcomers.
    patch(scorer,
      """      const local=Boolean(inverse && runtime && !estimated &&
        acknowledgedTips.current.length===ctx.dartsRecorded &&
        localTipArrival(sceneGate.current.acceptedPhoto,photo,tips,acknowledgedTips.current,
          t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration)),.30));""",
      """      const hasLocal=(tip:BoardTip)=>Boolean(inverse && runtime && !estimated &&
        acknowledgedTips.current.length===ctx.dartsRecorded &&
        localTipArrival(arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,
          photo,[tip],acknowledgedTips.current,
          t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration)),.30));""")
    patch(scorer,
      '      const chosen=arrivalPermit.current.choose(tips,acknowledgedTips.current,support);',
      """      const witnessed=arrivalPermit.current.available(ctx.key,ctx.dartsRecorded,when);
      const chosen=arrivalPermit.current.choose(tips,acknowledgedTips.current,support,
        t=>estimated || (witnessed && t.confidence>=.50 &&
          (boardImpactRegion(t.x,t.y)!=='miss' || t.confidence>=.80)) || hasLocal(t));""")
    patch(scorer,
      """      if((estimated && !verifiedEstimate) ||
         (!estimated && chosen.confidence<.50 && !local) ||
         (!estimated && boardImpactRegion(chosen.x,chosen.y)==='miss' && chosen.confidence<.80 && !local))return;""",
      """      const local=hasLocal(chosen);
      if((estimated && !verifiedEstimate) ||
         (!estimated && chosen.confidence<.50 && !local) ||
         (!estimated && boardImpactRegion(chosen.x,chosen.y)==='miss' && chosen.confidence<.80 && !local)){
        trace('Score suppressed: chosen tip lacks local corroboration');return;
      }""")
    # Add actionable stage detail without transmitting camera pixels.
    patch(scorer,
      """      trace('Recognition: '+observed.tips.length+' raw, '+current.length+
        ' eligible, '+stable.length+' confirmed; '+arrivalPermit.current.bufferedCount+' pending impacts');""",
      """      trace('Recognition: '+observed.tips.length+' raw, '+current.length+
        ' tracked, '+stable.length+' confirmed; '+arrivalPermit.current.bufferedCount+' pending impacts; '+Math.round(frame.ms)+'ms '+(shadow?'contrast':'raw'));
      trace('Candidates: '+current.map(t=>scoreFromBoardCoords(t.x,t.y).label+
        '@'+t.confidence.toFixed(2)+(acknowledgedTips.current.some(k=>
        Math.hypot(k.x-t.x,k.y-t.y)<14500)?' old':' new')).join(', '));""")
    # The rules engine locks a visit on a bust or checkout even if fewer
    # than three darts were thrown. Propagate that authoritative flag.
    patch(hud, "  const monitorTakeout = prepareTakeout && darts.length===3;",
      "  const monitorTakeout = prepareTakeout && (darts.length===3 || match.currentVisit?.locked===true);")
    patch(hud, "&& match.status==='in_progress' && darts.length>=2;",
      "&& match.status==='in_progress';")
    source=hud.read_text(encoding='utf-8')
    old="key:visitIdentity, active:ownsVisit, dartsRecorded:darts.length, knownTips:"
    if source.count(old)!=2:raise RuntimeError('short-visit HUD context mismatch')
    source=source.replace(old,"key:visitIdentity, active:ownsVisit, dartsRecorded:darts.length, locked:match.currentVisit?.locked===true, knownTips:")
    source=source.replace('[visitIdentity,ownsVisit,darts]','[visitIdentity,ownsVisit,darts,match.currentVisit?.locked]')
    source=source.replace("Waiting for three recorded darts","Waiting for completed visit")
    hud.write_text(source,encoding='utf-8')
    # The context and monitor may arrive in either order, including after
    # iframe restart. Validate the current count and locked flag at both.
    patch(scorer, "const visitContext = useRef({key:'',active:false,dartsRecorded:0});",
      "const visitContext = useRef({key:'',active:false,dartsRecorded:0,locked:false});")
    patch(scorer, "key:msg.key, active:msg.active, dartsRecorded:msg.dartsRecorded,",
      "key:msg.key, active:msg.active, dartsRecorded:msg.dartsRecorded, locked:msg.locked===true,")
    source=scorer.read_text(encoding='utf-8')
    source=source.replace('visitContext.current.dartsRecorded===3',
      '(visitContext.current.dartsRecorded===3 || (visitContext.current.dartsRecorded>0 && visitContext.current.locked))')
    source=source.replace('visitContext.current.dartsRecorded!==3',
      '!(visitContext.current.dartsRecorded===3 || (visitContext.current.dartsRecorded>0 && visitContext.current.locked))')
    source=source.replace('ctx.dartsRecorded===3','(ctx.dartsRecorded===3 || (ctx.dartsRecorded>0 && ctx.locked))')
    source=source.replace('ctx.dartsRecorded!==3','!(ctx.dartsRecorded===3 || (ctx.dartsRecorded>0 && ctx.locked))')
    source=source.replace('msg.dartsRecorded===3','(msg.dartsRecorded===3 || (msg.dartsRecorded>0 && msg.locked===true))')
    source=source.replace('visualBoardReturn.current.observe(image,ctx.dartsRecorded,now,true)',
      'visualBoardReturn.current.observe(image,ctx.dartsRecorded,now,true,takeoutExclusive.current)')
    source=source.replace('visualBoardReturn.current.matchesCurrentEmpty(image,ctx.dartsRecorded)',
      'visualBoardReturn.current.matchesCurrentEmpty(image,ctx.dartsRecorded,takeoutExclusive.current)')
    source=source.replace('visualBoardReturn.current.matchesCurrentEmpty(frame.temporalPhoto,3)',
      'visualBoardReturn.current.matchesCurrentEmpty(frame.temporalPhoto,visitContext.current.dartsRecorded,takeoutExclusive.current)')
    source=source.replace('scanKind,visitContext.current.dartsRecorded,Date.now())',
      'scanKind,visitContext.current.dartsRecorded,Date.now(),takeoutExclusive.current)')
    source=source.replace('if(takeoutExclusive.current || !ctx.active || ctx.dartsRecorded>=3',
      'if(takeoutExclusive.current || ctx.locked || !ctx.active || ctx.dartsRecorded>=3')
    scorer.write_text(source,encoding='utf-8')
    patch(session, "          : dartCount!==3 ? 'Waiting for three recorded darts'",
      "          : dartCount!==3 && !match?.currentVisit?.locked ? 'Waiting for completed visit'")
    patch(session, "          dartCount,Date.now()) && match) {",
      "          dartCount,Date.now(),match?.currentVisit?.locked===true) && match) {")
    # Misses already have a separate physical-rim boundary. A confirmed
    # visible shaft on the outer ring should not face an extra .86 gate
    # after three consistent shape sightings and a witnessed impact.
    patch(scorer, '(!strongNewPhysicalMiss(hit.x,hit.y,confirmed) || confirmed.confidence<.86)',
      '(!strongNewPhysicalMiss(hit.x,hit.y,confirmed) || confirmed.confidence<.78)')
    # Recovery should not be starved indefinitely by an unsupported raw
    # candidate, particularly when a dark tip only appears in contrast.
    patch(scorer,
      'Date.now()-lastRawCandidateAt.current<1400);',
      'Date.now()-lastRawCandidateAt.current<1400 && recoveryStats.current.completed%5!==4);')
    # Keep v6.4.11's model tracking and ordinary score selection intact.
    # Only invoke the close-tip rescue when the existing path cannot choose
    # or cannot establish a physical permit. No extra inference is launched.
    source=scorer.read_text(encoding='utf-8')
    scorer.write_text("import { DifficultDartProbe } from '../../lib/rapidVisualScoring';\n"+
      "import { scoreHiddenTip } from '../../lib/physicalBoardImpact';\n"+source,encoding='utf-8')
    patch(scorer,
      '      const chosen=arrivalPermit.current.choose(tips,acknowledgedTips.current,support,',
      '      let chosen=arrivalPermit.current.choose(tips,acknowledgedTips.current,support,')
    patch(scorer,
      """      if(!chosen){
        if(arrivalPermit.current.retireUnresolvedHead(when)){""",
      """      let closeRescue=false;
      const tryClose=()=>!estimated && inverse && runtime && ctx.dartsRecorded>0 &&
        acknowledgedTips.current.length===ctx.dartsRecorded?
        arrivalPermit.current.recoverCloseArrival(ctx.key,ctx.dartsRecorded,when,
          arrivalPermit.current.beforePhoto??sceneGate.current.acceptedPhoto,photo,tips,
          acknowledgedTips.current,t=>boardToNormalized([t.x,t.y],inverse,
            sliderValueToLensK1(runtime.lensCalibration))):null;
      if(!chosen){
        chosen=tryClose();closeRescue=!!chosen;
      }
      if(!chosen){
        if(arrivalPermit.current.retireUnresolvedHead(when)){""")
    patch(scorer,
      """        if(!recovered){trace('Score suppressed: no new physical impact');return;}
        trace('Confirmed visible arrival: local foreground recovery');""",
      """        if(!recovered){
          const close=tryClose();
          if(!close){trace('Score suppressed: no new physical impact');return;}
          chosen=close;closeRescue=true;
        }
        trace(closeRescue?'Confirmed separately resolved close tip':'Confirmed visible arrival: local foreground recovery');""")
    # Separate tracker; do not reset, alter, or feed the ordinary tracker.
    patch(scorer,
      '  const persistentArrival=useRef(new PersistentDartEvidence());',
      '  const persistentArrival=useRef(new PersistentDartEvidence());\n  const hiddenShaftEvidence=useRef(new PersistentDartEvidence());\n  const difficultProbe=useRef(new DifficultDartProbe());')
    source=scorer.read_text(encoding='utf-8')
    source=source.replace('        persistentArrival.current.reset();',
      '        persistentArrival.current.reset();\n        hiddenShaftEvidence.current.reset();\n        difficultProbe.current.reset();')
    scorer.write_text(source,encoding='utf-8')
    # The secondary shape scan runs only AFTER an actual model frame was
    # handled, only on dart two or three, and only when new sparse pixels
    # are present and no score/impact is pending. Its own state never
    # interferes with the regular witnessed-impact physical fallback.
    patch(scorer,
      """      const guess=temporalDartTracker.current.observe(image,now,""",
      """      if(decodedFrameId!==null && frame===confirmedModelFrame.current &&
         frame.photoCapturedAt && frame.photoCapturedAt>=dartCountBoundaryAt.current &&
         locatedVideoSource.current===stream && lastLocatedAt.current>0 &&
         now-lastLocatedAt.current<=12000 && ctx.dartsRecorded>0 &&
         acknowledgedTips.current.length===ctx.dartsRecorded &&
         !arrivalPermit.current.bufferedCount && !arrivalPermit.current.pending &&
         !sceneGate.current.hasPendingReport(now) &&
         difficultProbe.current.claim(ctx.key,ctx.dartsRecorded,now,dartCountBoundaryAt.current,
           frame,sceneGate.current.acceptedPhoto,image,false)){
        const hidden=hiddenShaftEvidence.current.observe(ctx.key,ctx.dartsRecorded,
          sceneGate.current.acceptedPhoto,image,visualBoardReturn.current.emptyReference,
          visualBoardReturn.current.regionMask,decodedFrameId,now,inBoard,
          g=>g.hiddenRange?(scoreHiddenTip(g,project)?.label??scorePhysicalDart(g,project)?.label??null):null,
          g=>shaftCalibration.current.orient(g));
        if(hidden?.hiddenRange){
          const bounded=scoreHiddenTip(hidden,project);
          const possible=bounded??scorePhysicalDart(hidden,project);
          if(bounded && bounded.label!=='miss' &&
             arrivalPermit.current.recoverHiddenShaft(ctx.key,ctx.dartsRecorded,now,
               sceneGate.current.acceptedPhoto,image,hidden)){
            deferredEstimate.current={key:ctx.key,count:ctx.dartsRecorded,at:now,photo:image,
              tip:{x:bounded.x,y:bounded.y,confidence:hidden.confidence,
                estimate:{visitKey:ctx.key,expectedCount:ctx.dartsRecorded}}};
            trace('Secondary hidden shaft: '+bounded.label);
            latestOnTips.current([deferredEstimate.current.tip],0);
            return;
          }
          if(possible && window.parent!==window)
            window.parent.postMessage({type:'dartline:temporal-guess',visitKey:ctx.key,
              slot:ctx.dartsRecorded,x:possible.x,y:possible.y,label:possible.label,
              confidence:hidden.confidence,obscured:true},window.location.origin);
        }
      }
      const guess=temporalDartTracker.current.observe(image,now,""")
    # Live v6.4.13 phone trace: two repeatedly confirmed S17/S4 points,
    # zero sampled impacts, no local corroboration, and zero scores.
    # The model must not be held hostage by an unrelated motion detector.
    # Preserve the primary path, but allow a separately verified complete
    # model set to create exactly one guarded score when it rejects a dart.
    source=scorer.read_text(encoding='utf-8')
    scorer.write_text("import { ConfirmedModelRecovery } from '../../lib/rapidVisualScoring';\n"+source,encoding='utf-8')
    patch(scorer,
      '  const difficultProbe=useRef(new DifficultDartProbe());',
      '  const difficultProbe=useRef(new DifficultDartProbe());\n  const modelRecovery=useRef(new ConfirmedModelRecovery());')
    patch(scorer,
      '  const onTipsWithMeter = useCallback((tips: BoardTip[], ms: number) => {',
      '  const onTipsWithMeter = useCallback((tips: BoardTip[], ms: number) => {\n    let modelCandidate:BoardTip|null=null;')
    patch(scorer,
      '      const shadow=frame.shadowRescue===true;',
      """      const shadow=frame.shadowRescue===true;
      if(!shadow && !visitContext.current.locked)
        modelCandidate=modelRecovery.current.observe(visitContext.current.key,
          visitContext.current.dartsRecorded,now,frame,current,acknowledgedTips.current,
          visualBoardReturn.current.hasEmptyReference && Boolean(frame.temporalPhoto));""")
    patch(scorer,
      """      if(!tips.length)return;
    }
    if(!visitContext.current.active&&!takeoutExclusive.current&&!tips.some(t=>t.estimate)){""",
      """      if(!tips.length && modelCandidate)tips=[modelCandidate];
      if(!tips.length)return;
    }
    if(!visitContext.current.active&&!takeoutExclusive.current&&!tips.some(t=>t.estimate)){""")
    patch(scorer,
      """      if(!chosen){
        chosen=tryClose();closeRescue=!!chosen;
      }
      if(!chosen){""",
      """      const tryModel=()=>!estimated && !ctx.locked && modelCandidate &&
        arrivalPermit.current.recoverConfirmedModel(ctx.key,ctx.dartsRecorded,when,photo,modelCandidate)?
        modelCandidate:null;
      if(!chosen){
        chosen=tryClose();closeRescue=!!chosen;
      }
      if(!chosen){
        chosen=tryModel();
        if(chosen)trace('Confirmed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label+
          ' without sampled impact');
      }
      if(!chosen){""")
    patch(scorer,
      """          const close=tryClose();
          if(!close){trace('Score suppressed: no new physical impact');return;}
          chosen=close;closeRescue=true;""",
      """          const close=tryClose();
          const fallback=close??tryModel();
          if(!fallback){trace('Score suppressed: no new physical impact');return;}
          chosen=fallback;closeRescue=!!close;
          if(!close)trace('Confirmed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);""")
    # A model-only recovery has already required three distinct strong
    # observations and the complete known set. Do not demand the missing
    # local patch again for a high-confidence physical-rim hit.
    # The existing server still checks the precise visit and dart count.
    source=scorer.read_text(encoding='utf-8')
    source=source.replace('        difficultProbe.current.reset();',
      '        difficultProbe.current.reset();\n        modelRecovery.current.reset();')
    scorer.write_text(source,encoding='utf-8')
    # Independent scoring evidence at the model's finer spatial scale.
    # Keep the proven 256px camera sampler and takeout logic unchanged.
    patch(runtime,
      '  photoCapturedAt?:number;\n  shadowRescue?:boolean;',
      '  photoCapturedAt?:number;\n  detailPhoto?:TemporalFrame|null;\n  shadowRescue?:boolean;')
    patch(runtime,
      '  let evidenceCanvas:HTMLCanvasElement|null=null;',
      '  let evidenceCanvas:HTMLCanvasElement|null=null;\n  let detailCanvas:HTMLCanvasElement|null=null;')
    patch(runtime,
      '      let temporalPhoto:TemporalFrame|null=null;',
      '      let temporalPhoto:TemporalFrame|null=null;\n      let detailPhoto:TemporalFrame|null=null;')
    patch(runtime,
      '        temporalPhoto=readTemporalCamera(video,evidenceCanvas);',
      """        temporalPhoto=readTemporalCamera(video,evidenceCanvas);
        if(!retrieving){
          if(!detailCanvas){
            detailCanvas=document.createElement('canvas');
            detailCanvas.dataset.dartlineDetail='1';
          }
          detailPhoto=readTemporalCamera(video,detailCanvas,512);
        }""")
    patch(runtime,
      '        photoCapturedAt,\n        shadowRescue:enhanced,',
      '        photoCapturedAt,\n        detailPhoto,\n        shadowRescue:enhanced,')
    source=scorer.read_text(encoding='utf-8')
    scorer.write_text("import { DetailedArrivalRecovery, boardImageChangedFraction } from '../../lib/rapidVisualScoring';\n"+source,encoding='utf-8')
    patch(scorer,
      '  const modelRecovery=useRef(new ConfirmedModelRecovery());',
      '  const modelRecovery=useRef(new ConfirmedModelRecovery());\n  const detailRecovery=useRef(new DetailedArrivalRecovery());')
    patch(scorer,
      '        sceneGate.current.setRegion(null);',
      '        sceneGate.current.setRegion(null);\n        detailRecovery.current.reset();')
    patch(scorer,
      '      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);',
      '      const acknowledgedPhoto=sceneGate.current.acknowledge(msg.key,msg.dartsRecorded);\n      detailRecovery.current.acknowledge(msg.key,msg.dartsRecorded,acknowledgedPhoto);')
    patch(scorer,
      '    let modelCandidate:BoardTip|null=null;',
      '    let modelCandidate:BoardTip|null=null;\n    let detailCandidate:BoardTip|null=null;\n    let detailProject:((t:BoardTip)=>readonly number[]|null)|null=null;')
    patch(scorer,
      '      const shadow=frame.shadowRescue===true;',
      """      const shadow=frame.shadowRescue===true;
      const detailInverse=invertMatrix3x3(observed.homography);
      if(detailInverse){
        const lens=sliderValueToLensK1(runtime.lensCalibration);
        detailProject=t=>boardToNormalized([t.x,t.y],detailInverse,lens);
        const empty=visualBoardReturn.current.emptyReference;
        const low=frame.temporalPhoto??null;
        const emptyVerified=Boolean(!shadow && current.length===0 && empty && low &&
          boardImageChangedFraction(empty,low,visualBoardReturn.current.regionMask)<.008);
        if(!visitContext.current.locked)
          detailCandidate=detailRecovery.current.observe(visitContext.current.key,
            visitContext.current.dartsRecorded,now,frame,frame.detailPhoto??null,
            detailProject,current,acknowledgedTips.current,emptyVerified);
      }""")
    patch(scorer,
      '      if(!tips.length && modelCandidate)tips=[modelCandidate];',
      '      if(!tips.length && (detailCandidate||modelCandidate))tips=[(detailCandidate??modelCandidate)!];')
    patch(scorer,
      '      const tryModel=()=>!estimated && !ctx.locked && modelCandidate &&',
      """      const tryDetail=()=>!estimated && !ctx.locked && detailCandidate &&
        arrivalPermit.current.recoverDetailedModel(ctx.key,ctx.dartsRecorded,when,photo,detailCandidate)?
        detailCandidate:null;
      const tryModel=()=>!estimated && !ctx.locked && modelCandidate &&""")
    patch(scorer,
      """      if(!chosen){
        chosen=tryModel();
        if(chosen)trace('Confirmed model recovery: '""",
      """      if(!chosen){
        chosen=tryDetail();
        if(chosen)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);
      }
      if(!chosen){
        chosen=tryModel();
        if(chosen)trace('Confirmed model recovery: '""")
    patch(scorer,
      '          const fallback=close??tryModel();',
      '          const detailed=close?null:tryDetail();\n          const fallback=close??detailed??tryModel();')
    patch(scorer,
      "          if(!close)trace('Confirmed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);",
      "          if(detailed)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);\n          else if(!close)trace('Confirmed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);")
    # A detail-supported point can be below the ordinary .50 confidence
    # requirement only when its own independently confirmed local pixels
    # are present. Do not relax the ordinary weak-candidate gate.
    patch(scorer,
      '      const local=hasLocal(chosen);',
      '      const local=hasLocal(chosen) || chosen===detailCandidate;')
    patch(scorer,
      """      if(!estimated){
        if(inverse && runtime && !pendingCalibration.current &&""",
      """      if(!estimated){
        if(photo && frame?.detailPhoto && detailProject)
          detailRecovery.current.notePending(ctx.key,ctx.dartsRecorded,frame.detailPhoto,detailProject,photo);
        if(inverse && runtime && !pendingCalibration.current &&""")
    # Shared game-mode scoring: Undo changes the authoritative dart count
    # inside the SAME visit. Upstream syncVisit only tracks visit boundaries.
    # Reconcile the single-camera mirror AFTER validating the actual visit,
    # never reject all future darts because its old count is one too high.
    patch(session,
      '       ||this.tracker.count!==expectedCount||match.currentVisit?.locked)return false;',
      '       ||match.currentVisit?.locked)return false;')
    patch(session,
      """    this.tracker.rememberEstimate(deviceId,tip);
    this.verifiedClear.reset();""",
      """    // This guarded one-camera route bypasses tracker.ingest. Rebuild
    // its mirror from the committed match, including manual edits/undo.
    this.tracker.reset();
    for(const recorded of outcome.match.currentVisit!.darts)
      this.tracker.rememberEstimate(deviceId,{
        x:recorded.x,y:recorded.y,confidence:recorded.detection?.winningConfidence??1
      });
    this.verifiedClear.reset();""")
    patch(scorer,
      '  const dartCountBoundaryAt=useRef(0);',
      '  const dartCountBoundaryAt=useRef(0);\n  const undoSlot=useRef<{key:string;count:number}|null>(null);')
    patch(scorer,
      '      arrivalPermit.current.acknowledge(msg.key,msg.dartsRecorded);',
      """      if(old.key!==msg.key || old.dartsRecorded!==msg.dartsRecorded){
        undoSlot.current=old.key===msg.key && msg.dartsRecorded<old.dartsRecorded
          ?{key:msg.key,count:msg.dartsRecorded}:null;
      }
      if(undoSlot.current && old.dartsRecorded>msg.dartsRecorded){
        confirmedModel.current.reset();
        confirmedModelFrame.current=null;
        modelRecovery.current.reset();
        persistentArrival.current.reset();
        hiddenShaftEvidence.current.reset();
        difficultProbe.current.reset();
        deferredEstimate.current=null;
        pendingCalibration.current=null;
        photoTakeoutConfirm.current.reset();
        fastBoardClear.current.reset();
        pendingRemovalWitness.current.reset();
        takeoutScene.current.reset();
        const reference=sceneGate.current.acceptedPhoto;
        temporalDartTracker.current.reset();
        if(reference)temporalDartTracker.current.prime(reference,msg.dartsRecorded);
        trace('Undo: retained physical scene; cleared stale score and retrieval evidence');
      }
      arrivalPermit.current.acknowledge(msg.key,msg.dartsRecorded);""")
    # A stationary undone phantom must not immediately score again from
    # model confidence alone. Require fresh physical evidence for that
    # reopened slot; later slots and subsequent visits resume normally.
    patch(scorer,
      '      const tryModel=()=>!estimated && !ctx.locked && modelCandidate &&',
      """      const tryModel=()=>!estimated && !ctx.locked && modelCandidate &&
        !(undoSlot.current?.key===ctx.key && undoSlot.current.count===ctx.dartsRecorded) &&""")
    # Include the game in copied diagnostics so mode/visit problems can be
    # distinguished from physical-camera recognition failures.
    source=hud.read_text(encoding='utf-8')
    source=source.replace("'HUD v6.4.9 | local turn '+ownsVisit",
      "'HUD v6.4.9 | game '+match.settings.mode+' | local turn '+ownsVisit")
    hud.write_text(source,encoding='utf-8')
    # Diagnostics only: distinguish model output from score admission
    # without extra inference or pixel analysis.
    patch(scorer,
      """      trace('Candidates: '+current.map(t=>scoreFromBoardCoords(t.x,t.y).label+
        '@'+t.confidence.toFixed(2)+(acknowledgedTips.current.some(k=>
        Math.hypot(k.x-t.x,k.y-t.y)<14500)?' old':' new')).join(', '));""",
      """      trace('Candidates: '+current.map(t=>scoreFromBoardCoords(t.x,t.y).label+
        '@'+t.confidence.toFixed(2)+(acknowledgedTips.current.some(k=>
        Math.hypot(k.x-t.x,k.y-t.y)<14500)?' old':' new')).join(', ') +
        ' | known '+acknowledgedTips.current.length+'/'+visitContext.current.dartsRecorded+
        ' | detail '+(detailCandidate?scoreFromBoardCoords(detailCandidate.x,detailCandidate.y).label:'none')+
        ' | model '+(modelCandidate?scoreFromBoardCoords(modelCandidate.x,modelCandidate.y).label:'none'));""")
    # A stale isolated impact can retain a reference which no longer
    # describes the confirmed newcomer. Keep queue order intact; use
    # the acknowledged board and existing local foreground checks.
    patch(scorer,
      '      const tryDetail=()=>!estimated && !ctx.locked && detailCandidate &&',
      """      const tryFresh=()=>!estimated && !ctx.locked && inverse && runtime?
        arrivalPermit.current.recoverStaleSingleImpact(ctx.key,ctx.dartsRecorded,when,
          sceneGate.current.acceptedPhoto,photo,tips,acknowledgedTips.current,
          t=>boardToNormalized([t.x,t.y],inverse,sliderValueToLensK1(runtime.lensCalibration))):null;
      const tryDetail=()=>!estimated && !ctx.locked && detailCandidate &&""")
    patch(scorer,
      """      if(!chosen){
        chosen=tryDetail();
        if(chosen)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);
      }""",
      """      if(!chosen){
        chosen=tryFresh();
        if(chosen)trace('Recovered stale impact: '+scoreFromBoardCoords(chosen.x,chosen.y).label);
      }
      if(!chosen){
        chosen=tryDetail();
        if(chosen)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);
      }""")
    patch(scorer,
      '          const fallback=close??detailed??tryModel();',
      '          const fresh=close||detailed?null:tryFresh();\n          const fallback=close??detailed??fresh??tryModel();')
    patch(scorer,
      "          if(detailed)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);",
      "          if(fresh)trace('Recovered stale impact: '+scoreFromBoardCoords(chosen.x,chosen.y).label);\n          else if(detailed)trace('Detailed model recovery: '+scoreFromBoardCoords(chosen.x,chosen.y).label);")
    patch(scorer,
      "        ' | known '+acknowledgedTips.current.length+'/'+visitContext.current.dartsRecorded+",
      "        ' | impact age '+Math.round(arrivalPermit.current.age(now))+'ms'+\n        ' | known '+acknowledgedTips.current.length+'/'+visitContext.current.dartsRecorded+")
    # Keep the visible release identifier synchronized with the build.
    for target in (scorer,hud):
        source=target.read_text(encoding='utf-8')
        target.write_text(source.replace('v6.4.9','v6.4.19'),encoding='utf-8')
    (root/'src/client/public/dartline-build.txt').write_text(
      'dartline-v6.4.19-bounded-impact-RC\n',
      encoding='utf-8')
    print('DartLine v6 DRAFT physical board-only MISS recognition enabled')

if __name__=='__main__':
    try:install(Path(sys.argv[1]).resolve())
    except Exception as exc:
      print('v6 physical rim assembly failed:',exc,file=sys.stderr)
      sys.exit(1)
