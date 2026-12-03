import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildOwnerRevenueDigest,saveOwnerRevenueDigest} from '../src/revenue-owner-digest.js';
import {rakutenAccessHeld,recordRakutenAccessHold} from '../src/editorial-resilience.js';
const day='2026-12-03',health={status:'CAUTION',affiliatePosts:0,reasons:[{code:'no_affiliate_posts',message:'収益投稿なし'}]};
const ledger={records:[{jstDate:'2026-12-01',source:'rakuten_ui',rewardYen:120,rewardStatus:'provisional',clicks:2,salesCount:1}]};
test('partial coverage, reported reward and unknown profit are distinct',()=>{
 const x=buildOwnerRevenueDigest({day,ledger,health});assert.match(x.text,/120円/);assert.match(x.text,/未確定/);assert.match(x.text,/確定利益 未取得/);assert.match(x.text,/取得 1\/7日/);assert.equal(x.events[0].kind,'positive_reward_first_observed');assert.equal(x.externalSend,false);
});
test('missing rows preserve observation state, correction and confirmation detected',()=>{
 const first=buildOwnerRevenueDigest({day,ledger,health});const missing=buildOwnerRevenueDigest({day,ledger:{records:[]},health,previous:first});assert.equal(missing.events.length,0);const again=buildOwnerRevenueDigest({day,ledger,health,previous:missing});assert.equal(again.events.length,0);const corrected=buildOwnerRevenueDigest({day,ledger:{records:[{...ledger.records[0],rewardYen:0,rewardStatus:'confirmed'}]},health,previous:again});assert.equal(corrected.events[0].kind,'reported_value_changed');assert.equal(corrected.events[0].rewardYen,0);
});
test('local daily outbox is idempotent and never sends',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cfe-digest-'));try{const input={day,ledger,health};saveOwnerRevenueDigest(dir,input);const before=fs.readdirSync(path.join(dir,'revenue-notice-outbox'));assert.equal(before.length,3);saveOwnerRevenueDigest(dir,input);assert.deepEqual(fs.readdirSync(path.join(dir,'revenue-notice-outbox')),before);assert.match(JSON.parse(fs.readFileSync(path.join(dir,'revenue-owner-digest.json'),'utf8')).text,/120円/);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('permission hold persists on disk and records only allowlisted reason',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cfe-hold-'));try{assert.equal(rakutenAccessHeld(dir),false);assert.equal(recordRakutenAccessHold(dir,{reason:'no_qualified_product'}),false);assert.equal(recordRakutenAccessHold(dir,{reason:'rakuten_access_denied',researchErrorCode:'rakuten_genre_http_403'}),true);assert.equal(rakutenAccessHeld(dir),true);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'rakuten-access-hold.json'),'utf8')).code,'rakuten_genre_http_403');}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
