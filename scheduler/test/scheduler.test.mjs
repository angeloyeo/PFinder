import test from 'node:test';
import assert from 'node:assert/strict';
import {dailyWindow,decide,checkAndDispatch} from '../worker.mjs';
const time=Date.parse('2026-12-18T19:15:00Z');
const start=dailyWindow(time);
const run=(extra={})=>({event:'workflow_dispatch',created_at:'2026-12-18T19:00:00Z',status:'completed',conclusion:'failure',...extra});
test('daily boundary is 04:00 KST, including after UTC midnight',()=>{
  assert.equal(start.toISOString(),'2026-12-18T19:00:00.000Z');
  assert.equal(dailyWindow(Date.parse('2026-12-19T00:00:00Z')).toISOString(),start.toISOString());
});
test('pushes and previous day runs do not suppress daily refresh',()=>{
  assert.equal(decide([run({event:'push',conclusion:'success'}),run({created_at:'2026-12-17T19:00:00Z',conclusion:'success'})],start),'dispatch');
});
test('queued or running refresh and successful refresh suppress dispatch',()=>{
  assert.equal(decide([run({status:'queued'})],start),'running');
  assert.equal(decide([run({status:'in_progress'})],start),'running');
  assert.equal(decide([run({conclusion:'success'})],start),'complete');
});
test('one failed run can retry; two failed runs stop retries',()=>{
  assert.equal(decide([run()],start),'dispatch');
  assert.equal(decide([run(),run()],start),'retry-limit');
});
test('dispatch includes data refresh and preserves normal backfill limits',async()=>{
  const calls=[];
  const result=await checkAndDispatch({GITHUB_TOKEN:'test-only'},time,async(url,options)=>{
    calls.push({url,options});
    return calls.length===1?Response.json({workflow_runs:[],total_count:0}):new Response(null,{status:204});
  });
  assert.equal(result.action,'dispatch');
  assert.equal(new URL(calls[0].url).pathname, '/repos/angeloyeo/PFinder/actions/workflows/pages.yml/runs');
  assert.equal(new URL(calls[1].url).pathname, '/repos/angeloyeo/PFinder/actions/workflows/pages.yml/dispatches');
  assert.deepEqual(JSON.parse(calls[1].options.body),{ref:'main',inputs:{refresh_data:true,full_backfill:false}});
});
test('failed inspection never dispatches',async()=>{
  let calls=0;
  await assert.rejects(checkAndDispatch({GITHUB_TOKEN:'test-only'},time,async()=>{calls++;return new Response('denied',{status:403});}),/HTTP 403/);
  assert.equal(calls,1);
});
test('missing secret fails without network access',async()=>{
  await assert.rejects(checkAndDispatch({},time,()=>assert.fail()),/not configured/);
});
