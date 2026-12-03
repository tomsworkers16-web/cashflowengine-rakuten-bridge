import fs from 'node:fs';
import path from 'node:path';
import { summarizePostJournal } from './report-posts.js';
import { summarizeAffiliateDay } from './revenue-metrics.js';
import { scanRakutenInbox, recoverRakutenRejectedFiles } from './rakuten-report-importer.js';
import { intakeRakutenDownloads } from './rakuten-download-intake.js';
import { operationalAdvice } from './ops-policy.js';
import { decideRevenueActions } from './nightly-schedule.js';
import { diagnoseFirstCommission } from './first-commission-funnel.js';
import { runRakutenNightlyCapture } from './rakuten-nightly-capture.js';
import {assessRevenueOperations} from './revenue-operations-health.js';
import { summarizeRevenueCopyVariants } from './revenue-copy-experiment.js';
import { selectPostsForInsights } from './post-insights-selection.js';
import { summarizeRecentAffiliateEvidence } from './rolling-revenue-evidence.js';
import { prepareDailyThreadsCycle } from './threads-daily-preparation.js';
import { summarizeDailyCycleOutcome, planEditorialFallback } from './threads-daily-cycle.js';
import { dailyCycleEnabled, editorialFallbackEnabled } from './threads-daily-policy.js';
import { rakutenCooldownRemaining } from './rakuten-rate-policy.js';
import {readProductStock,readLocalEditorialJson,writeLocalEditorialJson} from './editorial-resilience.js';

const root = path.resolve(process.cwd());
const dataDir = path.resolve(process.env.CFE_DATA_DIR || path.join(root, '.data'));
const reportsDir = path.join(dataDir, 'reports');
const stateFile = path.join(dataDir, 'state.json');
const postsFile = path.join(dataDir, 'posts.jsonl');
const repliesFile = path.join(dataDir, 'external-replies.jsonl');
const eventsFile = path.join(dataDir, 'events.jsonl');
const candidatesFile = path.join(dataDir, 'external-reply-candidates.json');
const strategyFile = path.join(dataDir, 'daily-strategy.json');
const envFile = path.join(root, '.env');
const restartFlag = path.join(dataDir, 'restart-required.flag');
const THREADS_API_BASE = process.env.THREADS_API_BASE || 'https://graph.threads.net/v1.0';
const THREADS_ACCESS_TOKEN = process.env.THREADS_ACCESS_TOKEN || '';
const JST = 9 * 60 * 60 * 1000;

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(reportsDir, { recursive: true });

function nowJst() { return new Date(Date.now() + JST); }
function dayKey(d = nowJst()) { return d.toISOString().slice(0, 10); }
function rowDay(row) {
  if (row?.jstDate) return String(row.jstDate);
  const t = Date.parse(row?.at || '');
  if (!Number.isFinite(t)) return '';
  return new Date(t + JST).toISOString().slice(0, 10);
}
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(x => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
}
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8'); }
function withinDay(row, day) { return rowDay(row) === day; }
function eventCount(rows, type) { return rows.filter(x => x.type === type).length; }
function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function jstDayBounds(day) {
  const start = Math.floor(new Date(`${day}T00:00:00+09:00`).getTime() / 1000);
  return { since: start, until: start + 86400 - 1 };
}

async function fetchThreads(pathname, params = {}) {
  if (!THREADS_ACCESS_TOKEN) throw new Error('threads_access_token_missing');
  const u = new URL(`${THREADS_API_BASE}${pathname}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  u.searchParams.set('access_token', THREADS_ACCESS_TOKEN);
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), 12000);
  try {
    const r = await fetch(u, { signal: c.signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data?.error?.message || `HTTP_${r.status}`;
      const e = new Error(msg);
      e.status = r.status;
      throw e;
    }
    return data;
  } finally { clearTimeout(timer); }
}

function metricValue(item) {
  if (Number.isFinite(item?.total_value?.value)) return item.total_value.value;
  if (Array.isArray(item?.link_total_values)) return item.link_total_values.reduce((n, x) => n + (Number.isFinite(x?.value) ? x.value : 0), 0);
  if (Array.isArray(item?.values)) {
    const vals = item.values.map(x => x?.value).filter(Number.isFinite);
    if (vals.length) return vals[vals.length - 1];
  }
  return 'unknown';
}

async function getAccountInsights(day) {
  try {
    const { since, until } = jstDayBounds(day);
    const data = await fetchThreads('/me/threads_insights', {
      metric: 'views,likes,replies,reposts,quotes,clicks,followers_count',
      since,
      until
    });
    const out = {};
    for (const item of data?.data || []) out[item.name] = metricValue(item);
    return { available: true, error: null, metrics: out, rawMetricNames: (data?.data || []).map(x => x.name) };
  } catch (e) {
    return { available: false, error: e.message, metrics: {} };
  }
}

async function getPostInsights(posts) {
  const out = [];
  for (const p of posts) {
    if (!p?.id) continue;
    try {
      const data = await fetchThreads(`/${p.id}/insights`, { metric: 'views,likes,replies,reposts,quotes,shares' });
      const metrics = {};
      for (const item of data?.data || []) metrics[item.name] = metricValue(item);
      out.push({ id: p.id, role: p?.meta?.role || 'unknown', slot: p.slot || null, metrics });
    } catch (e) {
      out.push({ id: p.id, role: p?.meta?.role || 'unknown', slot: p.slot || null, error: e.message, metrics: {} });
    }
  }
  return out;
}

async function buildNightReport(day = dayKey()) {
  const state = readJson(stateFile, {});
  const postJournal = readJsonl(postsFile).filter(x => withinDay(x, day));
  const postSummary = summarizePostJournal(postJournal);
  const affiliateBrowserAutoCapture = await runRakutenNightlyCapture(dataDir,{
    enabled:process.env.CFE_RAKUTEN_AUTO_REPORT_ENABLED!=='false'
  });
  const affiliateCapture = intakeRakutenDownloads(dataDir,process.env.RAKUTEN_REPORT_DOWNLOAD_DIR);
  const affiliateImport = scanRakutenInbox(dataDir);
  const affiliateRecovery = recoverRakutenRejectedFiles(dataDir);
  const affiliate = summarizeAffiliateDay(readJson(path.join(dataDir, 'affiliate-results.json'), null), day);
  const posts = postSummary.published;
  const replies = readJsonl(repliesFile).filter(x => withinDay(x, day));
  const events = readJsonl(eventsFile).filter(x => withinDay(x, day));
  const candidates = readJson(candidatesFile, { candidates: [] })?.candidates || [];
  const replyPosted = replies.filter(x => x.status === 'posted');
  const replyFailed = replies.filter(x => x.status === 'failed');
  const errors = events.filter(x => /ERROR|REAUTH|FAILED/.test(String(x.type || '')));
  const accountInsights = await getAccountInsights(day);
  const insightLookback = new Date(Date.parse(day+'T00:00:00+09:00') + JST - 6*86400000).toISOString().slice(0,10);
  const insightPosts = summarizePostJournal(readJsonl(postsFile).filter(x=>{
    const rowDate=rowDay(x);
    return rowDate>=insightLookback && rowDate<=day;
  })).published;
  const postInsights = await getPostInsights(selectPostsForInsights(insightPosts,day));
  const apiRateLimited = events.some(e => e.type === 'RAKUTEN_PRODUCT_ERROR' && e.error === 'HTTP_429') ||
    eventCount(events, 'RAKUTEN_RATE_LIMIT_COOLDOWN') > 0;
  const revenueEvidence=summarizeRecentAffiliateEvidence(readJson(path.join(dataDir,'affiliate-results.json'),null),day,7);
  const revenueHealth=assessRevenueOperations({day,capture:affiliateBrowserAutoCapture,exposure:insightPosts,evidence:revenueEvidence,autoPosting:String(process.env.CFE_AUTO_POST_ENABLED||'false').toLowerCase()==='true',reportEnabled:process.env.CFE_RAKUTEN_AUTO_REPORT_ENABLED!=='false'});
  const status = revenueHealth.status==='CAUTION'||!state.browserOk || replyFailed.length > 0 || postSummary.uncertainAttempts > 0 ||
    eventCount(events, 'POST_ERROR') > 0 || apiRateLimited ? 'CAUTION' : 'NORMAL';

  const report = {
    version: 'm8-night-eval-v2-insights',
    generatedAt: new Date().toISOString(),
    jstDate: day,
    status,
    revenueHealth,
    actuals: {
      posts: postSummary.posts,
      postsByRole: postSummary.postsByRole,
      uncertainPostingAttempts: postSummary.uncertainAttempts,
      externalRepliesPosted: replyPosted.length,
      externalRepliesFailed: replyFailed.length,
      latestCandidateCount: candidates.length,
      latestEligibleCount: candidates.filter(x => x?.evaluation?.eligible).length,
      browserOk: state.browserOk ?? null,
      rakutenRateLimitDetected: apiRateLimited,
      rakutenCooldownUntil: state.lastRakutenRateLimitAt ? new Date(Date.parse(state.lastRakutenRateLimitAt) + 30 * 60000).toISOString() : null,
      lastThreadsScanAt: state.lastThreadsScanAt || null,
      lastPostAt: state.lastPostAt || null,
      lastExternalReplyAt: state.lastExternalReplyAt || null,
      errors: errors.map(x => ({ at: x.at, type: x.type, error: x.error || null })).slice(-20)
    },
    threadsInsights: {
      account: accountInsights,
      posts: postInsights
    },
    funnel: {
      // Account-level views are NOT interchangeable with per-post impressions.
      // Keep the old field unknown rather than silently asserting exposure.
      threadsViews: 'unknown',
      accountViewsMetric: accountInsights.metrics.views ?? 'unknown',
      postLifetimeViewsObserved: postInsights.some(p=>Number.isFinite(p.metrics?.views))
        ? postInsights.reduce((sum,p)=>sum+(Number.isFinite(p.metrics?.views)?p.metrics.views:0),0)
        : 'unknown',
      postLifetimeViewsMeasuredCount: postInsights.filter(p=>Number.isFinite(p.metrics?.views)).length,
      profileViews: 'unknown',
      threadsLinkClicks: accountInsights.metrics.clicks ?? 'unknown',
      followersCount: accountInsights.metrics.followers_count ?? 'unknown',
      conversions: affiliate.orders,
      rakutenReportedSalesCount: affiliate.salesCount,
      rakutenReportedSalesAmountYen: affiliate.salesAmountYen,
      reward: affiliate.rewardYen,
      rewardStatus: affiliate.rewardStatus,
      profit: affiliate.profitYen
    },
    affiliateResults: affiliate,
    affiliateBrowserAutoCapture,
    affiliateCapture,
    affiliateImport,
    affiliateRecovery,
    decisions: {
      ...operationalAdvice({
        autoPosting: String(process.env.CFE_AUTO_POST_ENABLED || 'false').toLowerCase() === 'true',
        externalReply: String(process.env.CFE_EXTERNAL_REPLY_ENABLED || 'false').toLowerCase() === 'true',
        status
      }),
      revenueDataReadiness: affiliate.dataStatus,
      rewardStatus: affiliate.rewardStatus,
      evidenceNote: accountInsights.available
        ? 'Threads insights do not prove Rakuten affiliate conversions.'
        : 'Threads insights unavailable; do not infer missing click or conversion data as zero.'
    }
  };

  report.revenueDecisions = decideRevenueActions(report);
  if(dailyCycleEnabled(dataDir)){
    report.dailyCycle=summarizeDailyCycleOutcome({plan:readJson(path.join(dataDir,'threads-daily-proposal.json'),null),evening:readLocalEditorialJson(dataDir,'editorial-evening-plan.json'),jstDate:day,journal:postJournal,insights:postInsights});
    report.editorialAlert=readLocalEditorialJson(dataDir,'editorial-alert.json');
  }
  report.firstCommissionFunnel = diagnoseFirstCommission(report);
  // Rakuten day-level CSV can lag behind the posting date. Preserve past
  // observed commission even when today's report row is not yet available.
  report.recentAffiliateEvidence = summarizeRecentAffiliateEvidence(
    readJson(path.join(dataDir,'affiliate-results.json'),null),day,7
  );
  writeLocalEditorialJson(dataDir,'revenue-operations-health.json',revenueHealth);
  // A single day normally has only one revenue post. Compare a rolling
  // observation window rather than claiming an A/B result from one entry.
  const cutoff = new Date(Date.now() + JST - 13 * 86400000).toISOString().slice(0,10);
  const recentPublished = summarizePostJournal(readJsonl(postsFile).filter(x=>
    typeof x?.jstDate === 'string' && x.jstDate >= cutoff && x.jstDate <= day
  )).published;
  const pastInsights = recentReports(14).flatMap(r=>Array.isArray(r?.threadsInsights?.posts)?
    r.threadsInsights.posts:[]);
  report.revenueCopyExperiment = summarizeRevenueCopyVariants(
    recentPublished,[...pastInsights,...postInsights]
  );

  writeJson(path.join(reportsDir, `${day}-night.json`), report);
  writeJson(path.join(dataDir, 'latest-night-evaluation.json'), report);
  return report;
}

function updateEnv(values) {
  if (!fs.existsSync(envFile)) return { changed: false, keys: [] };
  let text = fs.readFileSync(envFile, 'utf8');
  const changed = [];
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${escapeRegex(key)}=.*$`, 'm');
    const old = (text.match(re) || [null])[0];
    if (old === line) continue;
    if (re.test(text)) text = text.replace(re, line);
    else text += `${text.endsWith('\n') ? '' : '\r\n'}${line}\r\n`;
    changed.push(key);
  }
  if (changed.length) fs.writeFileSync(envFile, text, 'utf8');
  return { changed: changed.length > 0, keys: changed };
}

function recentReports(limit = 3) {
  if (!fs.existsSync(reportsDir)) return [];
  return fs.readdirSync(reportsDir).filter(x => /-night\.json$/.test(x)).sort().reverse().slice(0, limit).map(x => readJson(path.join(reportsDir, x), null)).filter(Boolean);
}

async function prepareDailyCycleProposal(current){
  const day=dayKey(),file=path.join(dataDir,'threads-daily-proposal.json');
  const present=readJson(file,null);
  const history=readJsonl(postsFile),fallback=editorialFallbackEnabled(dataDir);
  const replaceHeld=present?.jstDate===day&&present.status==='research_required'&&!present.digest&&fallback&&!history.some(p=>p.jstDate===day)&&readJson(path.join(dataDir,'threads-daily-approval.json'),null)?.jstDate!==day;
  if(present?.jstDate===day&&!replaceHeld)return {status:'existing_proposal_preserved',digest:present.digest??null};
  const ledger=readJson(path.join(dataDir,'affiliate-results.json'),null);
  const snapshot=readJson(candidatesFile,null);
  const snapshotAge=Date.now()-Date.parse(snapshot?.scannedAt||'');
  let plan;
  if(replaceHeld)plan=present;
  else if(rakutenCooldownRemaining(current.lastRakutenRateLimitAt)>0||rakutenCooldownRemaining(readLocalEditorialJson(dataDir,'editorial-research-cooldown.json')?.at)>0)plan={status:'research_required',reason:'rakuten_rate_limit_cooldown'};
  else try{
    plan=await prepareDailyThreadsCycle({jstDate:day,applicationId:process.env.RAKUTEN_APPLICATION_ID,
      accessKey:process.env.RAKUTEN_ACCESS_KEY,affiliateId:process.env.RAKUTEN_AFFILIATE_ID,
      performanceRecords:Array.isArray(ledger?.records)?ledger.records:undefined,history,preferredCandidates:fallback?readProductStock(dataDir,day).map(r=>r.candidate):[],
      replyCandidates:Number.isFinite(snapshotAge)&&snapshotAge>=0&&snapshotAge<=24*3600000&&Array.isArray(snapshot?.candidates)?snapshot.candidates:[],
      replyHistory:readJsonl(repliesFile),ownUsername:current.threadsUsername||''});
  }catch{plan={status:'research_required',reason:'proposal_preparation_failed'};}
  if(plan.reason==='rakuten_rate_limited')writeLocalEditorialJson(dataDir,'editorial-research-cooldown.json',{at:new Date().toISOString()});
  if(fallback&&plan.status==='research_required'){
    const alternative=planEditorialFallback({jstDate:day,history,reason:plan.reason});
    plan={...alternative,researchAttemptCount:plan.researchAttemptCount??0,researchHeld:plan.researchHeld??[]};
  }
  plan={...plan,jstDate:day};
  // The approval is a separate owner-created document. Never overwrite it.
  // Publishing reads a complete immutable proposal, not a partially written file.
  const temp=file+'.tmp-'+process.pid;
  try{fs.writeFileSync(temp,JSON.stringify(plan,null,2),'utf8');fs.renameSync(temp,file);}
  finally{if(fs.existsSync(temp))fs.rmSync(temp,{force:true});}
  return {status:plan.status,reason:plan.reason??null,digest:plan.digest??null,slots:plan.slots?.length??0,
    replySuggestions:plan.replySuggestions?.length??0,performanceLedgerAvailable:Array.isArray(ledger?.records),published:0};
}

async function runDailyCommander() {
  let latest = readJson(path.join(dataDir, 'latest-night-evaluation.json'), null);
  // Daily Commander must never open the authenticated Rakuten browser at 06:30.
  // Only the explicit night-eval path is allowed to run CSV auto-capture.
  // With no prior report, retain conservative baseline settings.
  if (!latest) latest = { status: 'NORMAL', actuals: {}, threadsInsights: {account:{available:false}} };
  const history = recentReports(3);
  const current = readJson(stateFile, {});

  let maxReplies = 3;
  let minScore = 45;
  let queries = '家事 時短,収納 困る,掃除 面倒,献立 悩み,便利グッズ';
  const reasons = [];

  const recentFailures = history.reduce((n, r) => n + Number(r?.actuals?.externalRepliesFailed || 0), 0);
  const candidateCount = Number(latest?.actuals?.latestCandidateCount || current.lastCandidateCount || 0);
  const eligibleCount = Number(latest?.actuals?.latestEligibleCount || current.lastEligibleReplyCount || 0);
  const insightReports = history.filter(r => r?.threadsInsights?.account?.available);
  // Threads link clicks and impression views are NOT Rakuten affiliate link clicks or profile visits.
  const clicks = insightReports.reduce((n, r) => n + (Number.isFinite(r?.funnel?.threadsLinkClicks) ? r.funnel.threadsLinkClicks : 0), 0);
  const views = insightReports.reduce((n, r) => n + (Number.isFinite(r?.funnel?.threadsViews) ? r.funnel.threadsViews : 0), 0);

  if (recentFailures > 0 || current.browserOk === false) {
    maxReplies = 2;
    minScore = 55;
    reasons.push('Browser/reply failure detected: tighten reply policy.');
  } else if (candidateCount < 5) {
    minScore = 40;
    queries = '家事,時短,収納,掃除,献立';
    reasons.push('Candidate supply is low: broaden discovery while keeping daily cap fixed.');
  } else if (insightReports.length >= 3 && clicks > 0 && candidateCount >= 20 && eligibleCount >= 3) {
    maxReplies = 4;
    minScore = 45;
    reasons.push('Three-day Threads insights show link clicks with healthy candidate supply: allow a controlled increase to 4 replies/day.');
  } else if (insightReports.length >= 3 && views > 0 && clicks === 0) {
    maxReplies = 3;
    minScore = 50;
    reasons.push('Threads views exist but reported Threads link clicks are zero: improve traffic quality before increasing reply volume.');
  } else if (candidateCount >= 20 && eligibleCount >= 3) {
    reasons.push('Candidate supply is healthy: keep 3/day until downstream signal is mature.');
  } else {
    reasons.push('Keep baseline policy while gathering more observations.');
  }

  const strategy = {
    version: 'm8-daily-commander-v2',
    generatedAt: new Date().toISOString(),
    jstDate: dayKey(),
    mode: latest.status === 'CAUTION' ? 'CAUTION' : 'NORMAL',
    settings: {
      CFE_EXTERNAL_REPLY_MAX_PER_DAY: maxReplies,
      CFE_EXTERNAL_REPLY_MIN_SCORE: minScore,
      THREADS_DISCOVERY_QUERIES: queries,
      CFE_MAX_POSTS_PER_DAY: 3,
      CFE_POST_SLOTS: '07:30,12:30,19:30'
    },
    observed: {
      reportsWithThreadsInsights: insightReports.length,
      threeDayThreadsViews: insightReports.length ? views : 'unknown',
      threeDayThreadsLinkClicks: insightReports.length ? clicks : 'unknown'
    },
    constraints: {
      unknownMetricsAreNotZero: true,
      maxExternalRepliesHardLimit: 5,
      requireThreeDaysOfInsightsBeforeIncreasingReplyVolume: true
    },
    reasons
  };

  if(dailyCycleEnabled(dataDir)){
    strategy.settings.CFE_EXTERNAL_REPLY_MAX_PER_DAY=Math.min(3,maxReplies);
    try{strategy.dailyCycle=await prepareDailyCycleProposal(current);}
    catch{strategy.dailyCycle={status:'research_required',reason:'proposal_save_failed',published:0};}
  }

  const applied = updateEnv(strategy.settings);
  strategy.applied = applied;
  writeJson(strategyFile, strategy);
  writeJson(path.join(dataDir, 'latest-daily-plan.json'), strategy);
  if (applied.changed) fs.writeFileSync(restartFlag, new Date().toISOString(), 'ascii');
  return strategy;
}

const mode = process.argv[2] || '';
if (mode === 'night-eval') {
  console.log(JSON.stringify(await buildNightReport(), null, 2));
} else if (mode === 'daily-commander') {
  console.log(JSON.stringify(await runDailyCommander(), null, 2));
} else {
  console.error('Usage: node src/operations-agent.js night-eval|daily-commander');
  process.exit(2);
}
