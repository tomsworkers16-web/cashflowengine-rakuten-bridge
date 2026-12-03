import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRevenueOperations} from '../src/revenue-operations-health.js';
import {planEditorialFallback,selectDailyStage,DAILY_AUTO_POLICY} from '../src/threads-daily-cycle.js';
test('December incident: a healthy post loop does not mask missing revenue data and PR',()=>{
 const r=assessRevenueOperations({day:'2026-12-03',capture:{status:'login_or_unexpected_page'},exposure:Array.from({length:20},()=>({meta:{role:'guide'}})),evidence:{metricCoverage:{rewardYen:{daysMeasured:0}},rakutenRewardYenReported:'unknown'}});
 assert.equal(r.status,'CAUTION');assert.equal(r.rewardYen,'unknown');assert.equal(r.affiliatePosts,0);assert.equal(r.reasons.length,3);assert.equal(r.externalSend,false);
});
test('a verified UI capture and positive recorded evidence do not invent confirmed profit',()=>{
 const r=assessRevenueOperations({capture:{status:'already_attempted_today',lastResult:'ui_daily_fallback_imported'},exposure:[{meta:{affiliate:true}}],evidence:{metricCoverage:{rewardYen:{daysMeasured:7}},rakutenRewardYenReported:120,rewardEvidenceStatus:'provisional_or_unconfirmed_positive'}});
 assert.equal(r.status,'NORMAL');assert.equal(r.rewardYen,120);assert.equal(r.confirmedNetProfitYen,'unknown');
});
test('six themes generate substantial columns and practical comparison copy, exact gate stays enabled',()=>{
 const themes=new Set();for(let i=1;i<=6;i++){
 const jstDate='2026-12-0'+i,p=planEditorialFallback({jstDate});themes.add(p.theme);
 assert.ok(p.slots[0].text.length>=300&&p.slots[0].text.length<=450);assert.ok(p.slots[1].text.length>=280&&p.slots[1].text.length<=450);
 assert.ok(p.slots.every(s=>!s.affiliateUrl&&!/https?:|【PR】/.test(s.text)));
 const action=selectDailyStage({plan:p,jstDate,slot:'07:30',officialPostCount:0,autoPolicy:DAILY_AUTO_POLICY,allowEditorialFallback:true,accountUsername:'rakumitsu_select'});assert.equal(action.status,'eligible_for_existing_publisher');
 }assert.equal(themes.size,6);
});
