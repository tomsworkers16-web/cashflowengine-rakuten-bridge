// Account-owner reporting only: no network, external sends, posts or keys.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {summarizeRecentAffiliateEvidence} from './rolling-revenue-evidence.js';
const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const money=n=>Number.isFinite(n)?n.toLocaleString('ja-JP')+'円':'未取得';
const value=n=>Number.isFinite(n)?String(n)+'件':'未取得';
const rewardLabel=s=>s==='confirmed_positive'?'確定報酬あり':s==='provisional_or_unconfirmed_positive'?'未確定・確認中の報酬あり':s==='no_positive_in_reported_days'?'取得済み範囲に正の報酬なし':'取得不完全';
export function buildOwnerRevenueDigest({day,ledger,health,previous}={}){
 if(!validDay(day))throw Error('invalid_digest_day');
 const week=summarizeRecentAffiliateEvidence(ledger,day,7),month=summarizeRecentAffiliateEvidence(ledger,day,Number(day.slice(-2)));
 const prior=previous?.dailyRewards&&typeof previous.dailyRewards==='object'?previous.dailyRewards:{};
 // Preserve late-arriving prior month observations within a rolling 31-day window.
 const recent=summarizeRecentAffiliateEvidence(ledger,day,31),dailyRewards={};
 const changes=[];
 for(const row of recent.daily){if(!Number.isFinite(row.rewardYen))continue;dailyRewards[row.date]={yen:row.rewardYen,status:row.rewardStatus};const old=prior[row.date];if(old&&Number.isFinite(old.yen)&&(old.yen!==row.rewardYen||old.status!==row.rewardStatus))changes.push({date:row.date,previousYen:old.yen,rewardYen:row.rewardYen,rewardStatus:row.rewardStatus,kind:'reported_value_changed'});else if(!old&&row.rewardYen>0)changes.push({date:row.date,rewardYen:row.rewardYen,rewardStatus:row.rewardStatus,kind:'positive_reward_first_observed'});}
 // Missing rows must not erase past observations and trigger duplicate alerts.
 for(const [date,old] of Object.entries(prior))if(validDay(date)&&date>=recent.from&&date<=day&&!Object.hasOwn(dailyRewards,date)&&Number.isFinite(old?.yen))dailyRewards[date]=old;
 const reasons=(Array.isArray(health?.reasons)?health.reasons:[]).filter(r=>typeof r?.code==='string').map(r=>({code:r.code,message:String(r.message||'').slice(0,240)}));
 const summarize=e=>`取得 ${e.daysReported}/${e.windowDays}日｜クリック ${value(e.rakutenClicksReported)}｜売上 ${value(e.rakutenSalesCountReported)}｜報酬 ${money(e.rakutenRewardYenReported)}（${rewardLabel(e.rewardEvidenceStatus)}）｜確定利益 ${money(e.confirmedNetProfitYen)}`;
 const lines=[`【ラクミツ】${day} 収益運用レポート`,`状態：${health?.status==='NORMAL'?'正常':'要確認'}`,`直近7日：${summarize(week)}`,`今月：${summarize(month)}`,`直近7日 収益投稿：${value(health?.affiliatePosts)}`,...reasons.map(r=>'・'+r.message),...changes.map(c=>`${c.date} 報酬の${c.kind==='positive_reward_first_observed'?'初回観測':'報告値更新'}：${money(c.rewardYen)}（${c.rewardStatus==='confirmed'?'確定':'未確定・不明'}）`),'未取得期間は0円扱いしません。楽天アカウント全体の報告値であり、Threads投稿別の利益を証明しません。'];
 const events=changes.map(c=>({kind:'reward_observation',...c}));
 const codes=reasons.map(x=>x.code).sort().join(',');if(codes&&codes!==previous?.alertCodes)events.push({kind:'attention',codes});if(!codes&&previous?.alertCodes)events.push({kind:'recovery'});
 return {jstDate:day,text:lines.join('\n'),dailyRewards,alertCodes:codes,events,notificationDelivery:'local_only',externalSend:false};
}
export function saveOwnerRevenueDigest(dir,input){
 const root=path.resolve(dir),stateFile=path.join(root,'revenue-owner-digest.json');let previous=null;
 try{previous=JSON.parse(fs.readFileSync(stateFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw Error('digest_state_unreadable');}
 const result=buildOwnerRevenueDigest({...input,previous});
 const outbox=path.join(root,'revenue-notice-outbox');fs.mkdirSync(outbox,{recursive:true});
 // One immutable local daily notice; later distinct observations are separate.
 const notices=[{kind:'daily',day:result.jstDate},...result.events.map(event=>({...event,observedDay:result.jstDate}))];
 for(const notice of notices){const id=createHash('sha256').update(JSON.stringify(notice)).digest('hex');const file=path.join(outbox,id+'.json');try{fs.writeFileSync(file,JSON.stringify({id,notice,jstDate:result.jstDate,text:result.text,delivery:'pending_owner_review'},null,2),{encoding:'utf8',flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}}
 const temp=stateFile+'.tmp-'+process.pid;try{fs.writeFileSync(temp,JSON.stringify(result,null,2),{encoding:'utf8',flag:'wx'});fs.renameSync(temp,stateFile);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
 return {status:'local_digest_saved',noticeCount:notices.length,externalSend:false};
}
