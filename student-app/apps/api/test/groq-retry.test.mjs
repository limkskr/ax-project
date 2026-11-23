import {test} from 'node:test';
import assert from 'node:assert/strict';
import {requestChatCompletion} from '../src/groq.mjs';

for (const [hint, header, expected] of [['120ms','1',1000],['600ms',null,600],['1m2.5s','60',62500],['1h2m3s',null,3723000]]) {
  test(`Groq retry delay ${hint}, header ${header}`, async()=>{
    const response=()=>Promise.resolve(Response.json({error:{message:`Rate limit. Please try again in ${hint}.`}},
      {status:429,headers:header?{'retry-after':header}:{}}));
    await assert.rejects(requestChatCompletion({model:'test',apiKey:'test'},[],response,null),e=>e.code==='RATE_LIMIT'&&e.retryAfterMs===expected);
  });
}
