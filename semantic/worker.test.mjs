import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const request = (body, origin='https://angeloyeo.github.io') => new Request('https://api.example/search', {
  method:'POST', body:JSON.stringify(body),
  headers:{Origin:origin, 'Content-Type':'application/json'},
});

test('a Korean search uses the configured model and constrains candidates before ranking', async () => {
  const query = '배터리 열관리 시뮬레이션';
  const metadata = {doi:'https://doi.org/10.1234/example'};
  const values = Array(1024).fill(0.1);
  const response = await worker.fetch(request({
    query, product:'Simulink', from:'2024-01-01', countrySets:['KR','KR,US'],
  }), {
    SEARCH_LIMIT:{limit:async()=>({success:true})},
    AI:{run:async (model,input)=>{
      assert.equal(model,'@cf/baai/bge-m3');
      assert.deepEqual(input.text,[query]);
      return {data:[values]};
    }},
    PAPERS:{query:async (vector,options)=>{
      assert.equal(vector,values);
      assert.deepEqual(options.filter,{
        simulink:true, published:{$gte:'2024-01-01'}, countries:{$in:['KR','KR,US']},
      });
      return {matches:[{metadata}]};
    }},
  });
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{matches:[metadata.doi]});
});

test('rate limited, cross-origin and oversized requests do not embed text', async () => {
  const restricted = {SEARCH_LIMIT:{limit:async()=>({success:false})}};
  const allowed = {SEARCH_LIMIT:{limit:async()=>({success:true})}};
  assert.equal((await worker.fetch(request({query:'matlab'}),restricted)).status,429);
  assert.equal((await worker.fetch(request({query:'matlab'},'https://other.example'),allowed)).status,403);
  assert.equal((await worker.fetch(request({query:'x'.repeat(3000)}),allowed)).status,413);
});
