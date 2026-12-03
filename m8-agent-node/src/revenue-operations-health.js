// Local monitoring only. Missing measurements are never interpreted as zero.
export function assessRevenueOperations({day,capture,exposure=[],evidence,autoPosting=true,reportEnabled=true,accessHeld=false}={}){
 const captureStatus=capture?.status==='already_attempted_today'?capture.lastResult:capture?.status;
 const success=['validated_csv_captured_and_imported','ui_daily_fallback_imported'].includes(captureStatus);
 const reasons=[];
 if(accessHeld)reasons.push({code:'rakuten_access_denied',message:'楽天の商品検索が認可エラーで停止中です。公式の利用権限を確認するまで自動再試行しません。'});
 if(reportEnabled&&!success)reasons.push({code:'rakuten_capture_not_verified',message:captureStatus==='login_or_unexpected_page'?'楽天のレポート画面に到達できません。既存の専用ブラウザでログイン状態を確認してください。':'楽天の成果取得結果を確認できません。'});
 if(reportEnabled&&(!evidence||evidence.metricCoverage?.rewardYen?.daysMeasured===0))reasons.push({code:'reward_data_missing',message:'直近の成果報酬データが未取得です。0円とは判定しません。'});
 const affiliatePosts=exposure.filter(p=>p?.meta?.affiliate===true||p?.meta?.role==='revenue').length;
 if(autoPosting&&affiliatePosts===0)reasons.push({code:'no_affiliate_posts',message:'直近7日間の確認済み収益投稿がありません。商品調査と品質判定を確認してください。'});
 return {jstDate:day,status:reasons.length?'CAUTION':'NORMAL',captureStatus:captureStatus??'unknown',affiliatePosts,reasons,rewardYen:evidence?.rakutenRewardYenReported??'unknown',rewardStatus:evidence?.rewardEvidenceStatus??'unknown',confirmedNetProfitYen:evidence?.confirmedNetProfitYen??'unknown',notificationDelivery:'not_configured',externalSend:false};
}
