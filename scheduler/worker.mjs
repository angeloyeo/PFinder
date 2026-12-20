const repo = 'angeloyeo/PFinder';
const workflow = 'pages.yml';

export function dailyWindow(time) {
  const now = new Date(time);
  const start = new Date(now);
  start.setUTCHours(19,0,0,0);
  if(start > now) start.setUTCDate(start.getUTCDate()-1);
  return start;
}

export function decide(runs, start) {
  const refreshes = runs.filter(run => ['schedule','workflow_dispatch'].includes(run.event) && Date.parse(run.created_at) >= start.getTime());
  if(refreshes.some(run => run.status !== 'completed')) return 'running';
  if(refreshes.some(run => run.conclusion === 'success')) return 'complete';
  if(refreshes.length >= 2) return 'retry-limit';
  return 'dispatch';
}

export async function checkAndDispatch(env, time, fetcher=fetch) {
  if(!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not configured.');
  const start=dailyWindow(time);
  const headers={Authorization:`Bearer ${env.GITHUB_TOKEN}`, Accept:'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28','User-Agent':'PFinder-Scheduler'};
  const base=`https://api.github.com/repos/${repo}/actions/workflows/${workflow}`;
  const response=await fetcher(base+'/runs?per_page=100&created='+encodeURIComponent('>='+start.toISOString()), {headers,signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw new Error(`GitHub run inspection failed: HTTP ${response.status}`);
  const data=await response.json();
  if(!Array.isArray(data.workflow_runs)) throw new Error('Invalid GitHub runs response.');
  if(data.total_count > 100) throw new Error('Too many runs to safely inspect; dispatch skipped.');
  const action=decide(data.workflow_runs,start);
  if(action === 'dispatch') {
    const result=await fetcher(base+'/dispatches',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({ref:'main',inputs:{refresh_data:true,full_backfill:false}}),signal:AbortSignal.timeout(20000)});
    if(result.status !== 204) throw new Error(`GitHub refresh dispatch failed: HTTP ${result.status}`);
  }
  const outcome={action,window_start:start.toISOString(),checked_at:new Date(time).toISOString()};
  console.log(JSON.stringify(outcome));
  return outcome;
}

export default {
  async scheduled(event,env) {await checkAndDispatch(env,event.scheduledTime);},
  async fetch(request,env) {
    if(new URL(request.url).pathname === '/health') {
      if(!env.GITHUB_TOKEN) return Response.json({ready:false,error:'Missing GitHub secret'},{status:503});
      try {
        const response=await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=1`,{headers:{Authorization:`Bearer ${env.GITHUB_TOKEN}`,Accept:'application/vnd.github+json','User-Agent':'PFinder-Scheduler'},signal:AbortSignal.timeout(20000)});
        return Response.json({ready:response.ok,repository:repo,workflow,github_status:response.status},{status:response.ok?200:503,headers:{'Cache-Control':'public, max-age=60'}});
      } catch {return Response.json({ready:false,error:'GitHub unavailable'},{status:503});}
    }
    return Response.json({service:'PFinder daily refresh scheduler',schedule:'04:00, 04:15, 04:30 KST',note:'HTTP requests do not trigger collection.'});
  }
};
