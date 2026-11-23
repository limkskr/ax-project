import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgressTickets, createProgressReporter } from '../src/genaius/progress.mjs';

test('progress capabilities cannot be rebound to a retry and expire without retaining a question', () => {
  let time = 0;
  const tickets = createProgressTickets({ now: () => time, capacity: 2 });
  const first = tickets.issue(), other = tickets.issue();
  assert.notEqual(first,other);
  assert.equal(tickets.issue(),null);
  const record = tickets.bind(first);
  assert.equal(tickets.bind(first),undefined);
  const current = { traceId:'own',revision:1,status:'running' };
  record(current);
  assert.equal(tickets.read(first),current);
  assert.equal(tickets.read(other),null);
  time += 100000;
  assert.equal(tickets.read(other),undefined);
  assert.ok(tickets.issue());
  record({...current, revision:2, status:'failed'});
  time += 90001;
  assert.equal(tickets.read(first),undefined);
});

test('newer progress snapshots supersede a failed in-flight update without delaying the final run', async t => {
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), delivered=Promise.withResolvers();
  const sent=[];
  const reporter=createProgressReporter({spacingMs:1,retryMs:1,fetchImpl:async (url,options)=>{
    const body=JSON.parse(options.body);
    assert.match(url,/\/progress$/);
    assert.equal(options.redirect,'error');
    sent.push(body.progress.revision);
    if(sent.length===1){entered.resolve();await release.promise;throw new Error('offline');}
    delivered.resolve();
    return new Response(null,{status:200});
  }});
  t.after(()=>reporter.close());
  const emit=reporter.watch({clean:[{content:'샘플'}]}, {genaiusReviewToken:'site',genaiusReviewWriteKey:'writer'});
  emit({revision:1,status:'running'});
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('update not received')), 2000);
  });
  try {
    await Promise.race([entered.promise,deadline]);
    emit({revision:2,status:'running'});
    emit({revision:3,status:'completed'});
    release.resolve();
    await Promise.race([delivered.promise,deadline]);
    assert.deepEqual(sent,[1,3]);
  } finally { clearTimeout(timer); release.resolve(); }
});
