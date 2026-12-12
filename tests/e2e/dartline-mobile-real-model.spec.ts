// Release regression: real upstream board photographs through the real model,
// video decoding, mobile camera iframe, WebSocket scoring and turn submission.
// Only getUserMedia is substituted by the upstream test-camera MediaStream.
import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {installFakeCamera} from './fakeCamera';
import {skipOnboarding} from './appHelpers';

const normalScenes={
  empty:fileURLToPath(new URL('../media/dartline-sequence-0.jpg',import.meta.url)),
  one:fileURLToPath(new URL('../media/dartline-sequence-1.jpg',import.meta.url)),
  two:fileURLToPath(new URL('../media/dartline-sequence-2.jpg',import.meta.url)),
  three:fileURLToPath(new URL('../media/dartline-sequence-3.jpg',import.meta.url)),
};
test.setTimeout(240_000);
for(const mode of ['normal','dark','rapid','noimpact','detail','cricket','cricket-dark','drift'] as const){
 const cricketMode=mode==='cricket'||mode==='cricket-dark';
 const scenes=mode==='drift'?{
  empty:fileURLToPath(new URL('../media/dartline-drift-0.jpg',import.meta.url)),
  one:fileURLToPath(new URL('../media/dartline-drift-1.jpg',import.meta.url)),
  two:fileURLToPath(new URL('../media/dartline-drift-2.jpg',import.meta.url)),
  three:fileURLToPath(new URL('../media/dartline-drift-3.jpg',import.meta.url)),
 }:mode!=='dark'&&mode!=='cricket-dark'?normalScenes:{
  empty:fileURLToPath(new URL('../media/dartline-dark-0.jpg',import.meta.url)),
  one:fileURLToPath(new URL('../media/dartline-dark-1.jpg',import.meta.url)),
  two:fileURLToPath(new URL('../media/dartline-dark-2.jpg',import.meta.url)),
  three:fileURLToPath(new URL('../media/dartline-dark-3.jpg',import.meta.url)),
 };
 test('same phone: '+mode+' photographs, sequential throws and automatic removal',async({browser})=>{
 const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,permissions:['camera']});
 const page=await context.newPage();
 page.setDefaultTimeout(20000);
 const errors:string[]=[];
 page.on('pageerror',e=>errors.push(e.message));
 await skipOnboarding(context);
 await installFakeCamera(page,scenes,{maxWidth:1280,maxHeight:720});
 // Test seam only; the camera frames, classifier, scoring and submission are real.
 await context.addInitScript(()=>{
   try{sessionStorage.setItem('instadarts_e2e','1');}catch{}
 });
 try{
   await page.addInitScript(()=>{
     window.addEventListener('dartline:visit-context',e=>{
       (window as any).__dartlineVisit=(e as CustomEvent).detail;
     });
   });
   await page.goto('/?e2e=1');
   await page.getByRole('button',{name:'Use this iPhone as the scoring camera',exact:true}).click();
   const iframe=page.locator('iframe[title="DartLine scoring camera"]');
   await expect(iframe).toBeVisible({timeout:30000});
   const phone=page.frameLocator('iframe[title="DartLine scoring camera"]');
   const toggle=phone.getByRole('switch',{name:/^(?:Start camera|Resume camera|Turn camera off)$/});
   await expect(toggle).toBeEnabled({timeout:90000});
   if(!await toggle.isChecked())await toggle.evaluate((el:HTMLInputElement)=>el.click());
   await expect(toggle).toBeChecked({timeout:90000});
   await page.getByRole('button',{name:'Show game · Hide camera'}).click();
   await page.getByText('Local Match',{exact:true}).click();
   await page.getByRole('textbox',{name:'New player',exact:true}).fill('Replay');
   await page.getByRole('button',{name:'Add',exact:true}).click();
   if(cricketMode){
     await page.getByLabel('Game',{exact:true}).selectOption('cricket');
     await page.getByRole('textbox',{name:'New player',exact:true}).fill('Replay Two');
     await page.getByRole('button',{name:'Add',exact:true}).click();
     await expect(page.getByLabel('Scoring',{exact:true})).toHaveValue('standard');
   }else await page.getByLabel('Starting Score').selectOption('701');
   await page.getByText('Start Match',{exact:true}).click();
   const hud=page.getByRole('region',{name:'DartLine mobile scoreboard'});
   await expect(hud).toBeVisible({timeout:30000});
   const auto=hud.getByRole('button',{name:/Auto-submit on board clear/});
   if(await auto.getAttribute('aria-pressed')!=='true')await auto.click();
   await expect(auto).toHaveAttribute('aria-pressed','true');
   const diagnostics=hud.locator('details').filter({hasText:'Camera Diagnostics'});
   await diagnostics.locator('summary').click();
   await expect(diagnostics).toContainText('scoring true',{timeout:30000});
   await expect(diagnostics).toContainText('empty reference true',{timeout:30000});
   const frame=page.frames().find(f=>f.url().includes('/scorer'));
   if(!frame)throw new Error('same-phone scorer iframe missing');
   const scene=async(name:string)=>frame.evaluate(async name=>{
     await (window as any).__scene(name);
   },name);
   const slots=hud.locator('.dartline-hud-dart strong');
   const score=hud.locator('.dartline-hud-primary strong');
   if(mode==='noimpact'||mode==='detail'){
     // Deliberately reproduce the real iPhone diagnostic: the model sees
     // the camera at full inference resolution, but the 256px physical
     // evidence sampler supplies no new pixels. Do not inject model tips
     // or scores; the real model and socket/server must fill the slots.
     await frame.evaluate(freezeDetail=>{
       const original=CanvasRenderingContext2D.prototype.getImageData;
       const frozen=new Map<string,ImageData>();
       CanvasRenderingContext2D.prototype.getImageData=function(sx,sy,sw,sh,settings?){
         const image=original.call(this,sx,sy,sw,sh,settings);
         const low=sw===256&&sh===256&&this.canvas.width===256&&this.canvas.height===256;
         const detailed=freezeDetail&&this.canvas.dataset.dartlineDetail==='1'&&sw===512&&sh===512;
         if(!low&&!detailed)return image;
         const key=low?'low':'detail';
         if(!frozen.has(key))frozen.set(key,new ImageData(new Uint8ClampedArray(image.data),sw,sh));
         return new ImageData(new Uint8ClampedArray(frozen.get(key)!.data),sw,sh);
       };
     },mode==='noimpact');
     await page.waitForTimeout(1500);
     await scene('one');
     await expect(slots).toHaveText(['S20','—','—'],{timeout:15000});
     await expect(diagnostics).toContainText(mode==='detail'?'Detailed model recovery:':'Confirmed model recovery:',{timeout:10000});
     await scene('two');
     await expect(slots).toHaveText(['S20','T20','—'],{timeout:15000});
     await page.waitForTimeout(4500);
     await expect(slots).toHaveText(['S20','T20','—']);
     expect(errors).toEqual([]);
     console.log(mode==='detail'?'DETAILED_EVIDENCE_REAL_MODEL_SCORES_PASSED':'NO_IMPACT_REAL_MODEL_SCORES_PASSED');
     return;
   }
   if(mode==='normal'){
     // Validate UI behavior separately from neural model accuracy.
     // Inject candidate alternatives for this empty, current slot.
     const emit=async(x:number,y:number,slot:number)=>page.evaluate(({x,y,slot})=>{
       const ctx=(window as any).__dartlineVisit;
       window.dispatchEvent(new CustomEvent('dartline:temporal-guess',{detail:{
         visitKey:ctx.key,slot,x,y,confidence:.75,obscured:true
       }}));
     },{x,y,slot});
     const panel=hud.locator('.dartline-hud-temporal-guess');
     // Board coordinates are y-up, so 780000 is toward the 20 bed.
     await emit(500000,780000,0);
     await expect(panel.getByRole('button',{name:'S20',exact:true})).toBeVisible();
     await emit(500000,220000,0);
     await expect(panel.getByRole('button',{name:'S20',exact:true})).toBeVisible();
     await expect(panel.getByRole('button',{name:'S3',exact:true})).toBeVisible();
     await emit(500000,500000,1);
     await expect(panel.getByRole('button',{name:'DB',exact:true})).toHaveCount(0);
     await panel.getByRole('button',{name:'Dismiss',exact:true}).click();
     await emit(500000,220000,0);
     await expect(panel).toHaveCount(0);
     console.log('STABLE_GUESS_UI_PASSED');
   }
   for(let round=0;round<(mode==='normal'?4:cricketMode?3:2);round++){
     await expect(slots).toHaveText(['—','—','—']);
     for(const [index,name] of ['one','two','three'].entries()){
       const thrownAt=Date.now();
       await scene(name);
       if(mode==='rapid'){
         // Throw at a fixed cadence even when the previous score has
         // not been acknowledged. Do not make the camera wait for UI.
         await page.waitForTimeout(1100);
       }else{
         await expect.poll(async()=> (await slots.allTextContents()).filter(x=>x!=='—').length,{timeout:12000}).toBe(index+1);
         console.log('DART_REPLAY_LATENCY_MS',mode,round,index,Date.now()-thrownAt);
         const stable=await slots.allTextContents();
         await page.waitForTimeout(1400);
         await expect(slots).toHaveText(stable);
         if(mode==='normal' && round===2 && index===0){
           // Let several independent scans finish with an already scored dart.
           // No fallback may generate a phantom or stall the next ordinary throw.
           await page.waitForTimeout(6500);
           await expect(slots).toHaveText(stable);
           console.log('IDLE_OCCUPIED_SCENE_PASSED');
         }
       }
     }
     if(mode==='rapid')await expect.poll(async()=>(await slots.allTextContents()).filter(x=>x!=='—').length,{timeout:18000}).toBe(3);
     await expect(hud.locator('.dartline-hud-round-label strong')).toHaveText(cricketMode?'Visit: 3 of 3 darts':'Visit: 140',{timeout:20000});
     // A stationary occupied camera must not submit or change the three scores.
     const recorded=await slots.allTextContents();
     expect(recorded).toEqual(['S20','T20','T20']);
     await page.waitForTimeout(1800);
     await expect(slots).toHaveText(recorded);
     await scene('empty');
     await expect(slots).toHaveText(['—','—','—'],{timeout:12000});
     if(!cricketMode)await expect(score).toHaveText(String(701-140*(round+1)));
     await expect(diagnostics).toContainText('empty reference true');
     console.log('REAL_MODEL_MOBILE_VISIT_PASSED',mode,round+1,recorded.join(','));
   }
   expect(errors).toEqual([]);
 }catch(e){
   console.log('REAL_MODEL_MOBILE_ERROR',String(e));
   console.log('MOBILE_BODY',await page.locator('body').innerText().catch(()=>'<unavailable>'));
   const scorer=page.frames().find(f=>f.url().includes('/scorer'));
   if(scorer)console.log('SCORER_BODY',await scorer.locator('body').innerText().catch(()=>'<unavailable>'));
   throw e;
 }finally{await context.close().catch(()=>{});}
});

}
