'use strict';
// Real renderer with a disposable, synthetic library. No account or API key.
const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Library} = require('../app/library.cjs');
const root = path.resolve(__dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'noveltype-impact-'));
const packaged = process.env.NOVELTYPE_PACKAGED_EXE;
const env = {...process.env};
delete env.ELECTRON_RUN_AS_NODE;
delete env.NOVELTYPE_TEST_DATA;
if (!packaged) env.NOVELTYPE_TEST_DATA = data;
const book = {
  id:'impact-fixture', demo:false, title:'灯影 · 手感测试', position:0, completed:[], draft:'',
  stats:{sessions:0, characters:0, seconds:0},
  segments:[
    {source:'第一章 小径\n山路静谧，河水流过。', translation:'The quiet river flows past five lamps.'},
    {source:'第二章 港口\n风引着我们回到港口。', translation:'The wind carries us home across the silver harbor.'},
  ],
};
let app, page, passed = 0;
const errors = [];
async function check(name, run) {
  await run(); passed++; console.log('PASS '+name);
}
(async () => {
  try {
    new Library(data).importData({version:1,books:[book],activeBookId:book.id});
    const args = [...(packaged ? [`--user-data-dir=${data}`] : [root]), '--mute-audio'];
    app = await _electron.launch({...(packaged ? {executablePath:packaged} : {}), args, env});
    const userDir = await app.evaluate(({app}) => app.getPath('userData'));
    assert.equal(path.resolve(userDir).toLowerCase(), data.toLowerCase());
    await app.evaluate(({net}) => {
      globalThis.impactFetches = 0;
      net.fetch = async () => { impactFetches++; throw Error('Offline impact test'); };
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.locator('#translation-text .target-char').first().waitFor();
    await page.evaluate(() => {
      window.impactTones = 0;
      const create = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function () {
        window.impactTones++;
        return create.call(this);
      };
      window.typeImpact = (value, id='typing-input') => {
        const node = document.getElementById(id);
        node.focus({preventScroll:true});
        node.value = value;
        node.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertText'}));
      };
    });
    await check('the original English character rebounds without adding text or changing focus', async () => {
      const result=await page.evaluate(() => {
        const target=document.querySelector('#translation-text'), first=target.firstChild;
        const before=target.textContent, initial=first.getBoundingClientRect();
        typeImpact('t');
        const current=first.getBoundingClientRect();
        return {
          character:first.dataset.strike, stable:first===target.firstChild && target.textContent===before,
          echo:getComputedStyle(first,'::after').animationName,
          sparks:getComputedStyle(first,'::before').animationName,
          sameSize:initial.width===current.width && initial.height===current.height,
          focus:document.activeElement.id, silent:impactTones===0,
        };
      });
      assert.deepEqual(result,{character:'T',stable:true,echo:'letter-rebound',sparks:'letter-sparks',
        sameSize:true,focus:'typing-input',silent:true});
    });
    await check('word streak respects case and does not reward retyping or a wrong key',async () => {
      const states=await page.evaluate(() => {
        const streak=document.getElementById('typing-streak');
        const values=['tHE ','tHE','tHE ','tHE q','tHE qX'];
        return values.map(text => { typeImpact(text); return Number(streak.dataset.words); });
      });
      assert.deepEqual(states,[1,1,1,1,0]);
    });
    await check('sound is opt-in, immediately mutable and synthesised locally',async () => {
      const state=await page.evaluate(() => {
        const checkbox=document.getElementById('sound-preference');
        const initial=checkbox.checked;
        checkbox.click();
        const optInVoices=impactTones;
        typeImpact('tHE qu');
        typeImpact('tHE qui');
        const voices=impactTones;
        checkbox.click();
        typeImpact('tHE quie');
        return {initial,optInVoices,voices,muted:voices===impactTones,checked:checkbox.checked};
      });
      assert.equal(state.initial,false); assert.ok(state.voices>state.optInVoices);
      assert.equal(state.muted,true); assert.equal(state.checked,false);
    });
    await check('a five-word chain charges the meter and completion keeps focus across paragraphs',async () => {
      const result=await page.evaluate(() => {
        const input=document.getElementById('typing-input');
        const target=document.getElementById('translation-text').textContent;
        for(let i=input.value.length+1;i<=target.length;i++) typeImpact(target.slice(0,i).toLowerCase());
        const meter=document.getElementById('typing-streak');
        return {chain:Number(meter.dataset.words),position:document.querySelector('.story-passage.is-active').dataset.index,
          focused:document.activeElement===input,particles:document.querySelectorAll('.target-char[data-strike]').length,
          names:meter.getAnimations({subtree:true}).map(a=>a.id)};
      });
      assert.ok(result.chain>=5); assert.equal(result.position,'1'); assert.equal(result.focused,true);
      assert.ok(result.particles<=4); assert.ok(result.names.includes('impact-complete'));
      await page.locator('#chapter-notice[data-complete="true"]').waitFor();
    });
    await check('reduced and off modes clear current effects and suppress new ones',async () => {
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.waitForFunction(()=>document.documentElement.dataset.motion==='reduced');
      for(const motion of ['reduced','off']) {
        const result=await page.evaluate(mode=>{
          document.documentElement.dataset.motion=mode;
          window.dispatchEvent(new Event('noveltype:motion-change'));
          typeImpact(mode==='off'?'Th':'T');
          const meter=document.getElementById('typing-streak');
          return {count:document.querySelectorAll('.target-char[data-strike]').length,
            active:meter.getAnimations({subtree:true}).length, value:document.getElementById('typing-input').value};
        },motion);
        assert.deepEqual(result,{count:0,active:0,value:motion==='off'?'Th':'T'});
      }
      await page.emulateMedia({reducedMotion:'no-preference'});
      await page.waitForFunction(()=>document.documentElement.dataset.motion==='full');
    });
    await check('race boosts and victory effects leave the saved game intact',async () => {
      await page.locator('#nav-games').click();
      await page.locator('#game-race-open').click();
      await page.locator('#game-start').click();
      await page.waitForFunction(()=>!document.getElementById('game-input').disabled);
      const result=await page.evaluate(()=>{
        const target=document.getElementById('game-race-text').textContent;
        typeImpact(target.slice(0,1),'game-input');
        const boost=document.querySelector('.game-thrust').getAnimations().length;
        typeImpact(target,'game-input');
        return {boost,outcome:document.getElementById('game-result').dataset.outcome,
          sparks:document.querySelectorAll('.game-victory-sparks').length};
      });
      assert.ok(result.boost>0);assert.equal(result.outcome,'won');assert.equal(result.sparks,1);
      await page.waitForFunction(()=>document.getElementById('game-save-status').textContent.includes('已保存'));
      await page.locator('#game-leave').click();
    });
    await check('defense uses the real score delta; pause clears transient effects',async () => {
      await page.locator('#game-defense-open').click();
      await page.locator('#game-start').click();
      await page.locator('.game-enemy-word').first().waitFor();
      const result=await page.evaluate(()=>{
        const word=document.querySelector('.game-enemy-word').textContent;
        typeImpact(word.toUpperCase(),'game-input');
        const score=document.querySelector('#game-score').textContent;
        const gain=document.querySelector('.game-impact-score')?.textContent;
        document.getElementById('game-pause').click();
        return {score,gain,retained:document.querySelectorAll('.game-impact').length};
      });
      assert.ok(Number(result.score)>0);assert.equal(result.gain,'+'+result.score);assert.equal(result.retained,0);
    });
    await check('sound remains independent when motion is disabled',async()=>{
      const result=await page.evaluate(async()=>{
        const {playImpact}=await import('./typing-feedback.mjs');
        document.documentElement.dataset.motion='off';
        window.dispatchEvent(new Event('noveltype:motion-change'));
        const sound=document.getElementById('sound-preference');
        sound.click();
        const enabled=impactTones;
        playImpact('hit',3);
        const hit=impactTones;
        sound.click(); playImpact('victory');
        return {audible:hit>enabled,muted:hit===impactTones};
      });
      assert.deepEqual(result,{audible:true,muted:true});
    });
    await check('sound preference persists across reload without auto-playing',async()=>{
      await page.evaluate(()=>document.getElementById('sound-preference').click());
      await page.addInitScript(()=>{
        window.autoPlayback=0;
        const create=AudioContext.prototype.createOscillator;
        AudioContext.prototype.createOscillator=function(){window.autoPlayback++;return create.call(this);};
      });
      await page.reload();await page.locator('#translation-text').waitFor();
      assert.equal(await page.locator('#sound-preference').isChecked(),true);
      assert.equal(await page.evaluate(()=>autoPlayback),0);
    });
    assert.equal(await app.evaluate(()=>impactFetches),0);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({passed,packaged:!!packaged,providerRequests:0,rendererErrors:errors}));
  } finally {
    if(app)await app.close();
    assert.equal(path.dirname(data),path.resolve(os.tmpdir()));
    assert.ok(path.basename(data).startsWith('noveltype-impact-'));
    fs.rmSync(data,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
