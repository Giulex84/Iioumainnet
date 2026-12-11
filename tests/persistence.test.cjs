const {test}=require('node:test');
const assert=require('node:assert/strict');
const {RedisModel}=require('./redis-model.cjs');
process.env.UPSTASH_REDIS_REST_URL='https://redis.test.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN='dummy-test-token';
const getStore=()=>import('../lib/store.js');
const sourceKey='iiou-mainnet:iou:source';
function fixture(overrides={}){return {id:'source',creatorUid:'alice',creatorUsername:'Alice',counterpartyUid:'bob',counterpartyUsername:'Bob',debtorUsername:'Alice',creditorUsername:'Bob',amount:10,status:'payment_claimed',dueDate:'2026-01-31',recurrence:{frequency:'monthly',seriesId:'source',cycle:1},history:[],...overrides};}
async function isolated(fn){const db=new RedisModel(),restore=db.install();try{await fn(db,await getStore())}finally{restore()}}
function response(){return {statusCode:200,setHeader(){},status(n){this.statusCode=n;return this;},json(data){this.data=data;return this;}}}
async function settle(){const {default:handler}=await import('../api/iou-action.js');const res=response();await handler({method:'POST',body:{id:'source',action:'confirm_paid'},headers:{authorization:'Bearer dummy'}},res);return res;}
function piIdentity(){const redisFetch=global.fetch;global.fetch=async(url,options)=>String(url)==='https://api.minepi.com/v2/me'?{ok:true,json:async()=>({uid:'bob',username:'Bob'})}:redisFetch(url,options);}

test('concurrent IOU changes reject the stale snapshot',()=>isolated(async(db,store)=>{
  db.string(sourceKey,JSON.stringify(fixture()));
  const a=await store.getIou('source'),b=await store.getIou('source');
  a.history.push({type:'note',text:'first'});b.history.push({type:'note',text:'stale'});
  await store.saveIou(a);
  await assert.rejects(store.saveIou(b),e=>e.status===409);
  assert.equal(JSON.parse(db.get(sourceKey)).history[0].text,'first');
}));

test('settlement commits both cycles and indexes; retry returns the persisted cycle',()=>isolated(async(db)=>{
  db.string(sourceKey,JSON.stringify(fixture()));piIdentity();
  const first=await settle();assert.equal(first.statusCode,200);
  const id=first.data.nextIouId;assert.ok(id);
  const parent=JSON.parse(db.get(sourceKey)),child=JSON.parse(db.get('iiou-mainnet:iou:'+id));
  assert.equal(parent.status,'settled');assert.equal(parent.recurrenceGeneratedId,id);
  assert.equal(child.status,'proposed');assert.equal(child.dueDate,'2026-02-28');
  assert.equal(child.recurrence.cycle,2);
  assert.deepEqual(db.members('iiou-mainnet:user:alice:ious'),[id,'source'].sort());
  assert.deepEqual(db.members('iiou-mainnet:user:bob:ious'),[id,'source'].sort());
  const retry=await settle();assert.equal(retry.statusCode,200);
  assert.equal(retry.data.nextIouId,id);assert.equal(retry.data.alreadyConfirmed,true);
  assert.equal(Object.keys(db.db).filter(k=>k.startsWith('iiou-mainnet:iou:')).length,2);
}));

test('lost settlement response does not create another next cycle',()=>isolated(async(db)=>{
  db.string(sourceKey,JSON.stringify(fixture()));piIdentity();
  db.afterEval=()=>{db.afterEval=null;throw Error('response lost after commit');};
  const first=await settle();assert.equal(first.statusCode,503);
  const id=JSON.parse(db.get(sourceKey)).recurrenceGeneratedId;
  const retry=await settle();assert.equal(retry.statusCode,200);assert.equal(retry.data.nextIouId,id);
  assert.equal(Object.keys(db.db).filter(k=>k.startsWith('iiou-mainnet:iou:')).length,2);
}));

test('simultaneous settlement requests persist only one next cycle',()=>isolated(async(db)=>{
  db.string(sourceKey,JSON.stringify(fixture()));piIdentity();
  const replies=await Promise.all([settle(),settle()]);
  assert.ok(replies.some(r=>r.statusCode===200));
  assert.ok(replies.every(r=>[200,409].includes(r.statusCode)));
  const id=JSON.parse(db.get(sourceKey)).recurrenceGeneratedId;
  for(const reply of replies.filter(r=>r.statusCode===200))assert.equal(reply.data.nextIouId,id);
  assert.equal(Object.keys(db.db).filter(k=>k.startsWith('iiou-mainnet:iou:')).length,2);
}));

test('settlement retry still requires the authorized creditor',()=>isolated(async(db)=>{
  db.string(sourceKey,JSON.stringify(fixture()));piIdentity();
  const first=await settle();assert.equal(first.statusCode,200);
  const raw=db.get(sourceKey),redisFetch=global.fetch;
  global.fetch=async(url,options)=>String(url)==='https://api.minepi.com/v2/me'
    ? {ok:true,json:async()=>({uid:'eve',username:'Eve'})}:redisFetch(url,options);
  const retry=await settle();assert.equal(retry.statusCode,403);assert.equal(db.get(sourceKey),raw);
}));

test('wrong-type index aborts before any source or child mutation',()=>isolated(async(db)=>{
  const raw=JSON.stringify(fixture());db.string(sourceKey,raw);
  db.string('iiou-mainnet:user:bob:ious','invalid index');piIdentity();
  const res=await settle();assert.equal(res.statusCode,503);
  assert.equal(db.get(sourceKey),raw);
  assert.deepEqual(Object.keys(db.db).filter(k=>k.startsWith('iiou-mainnet:iou:')), [sourceKey]);
  assert.equal(db.get('iiou-mainnet:user:alice:ious'),null);
}));

test('pending-username claim and indexes commit together without overwriting newer edits',()=>isolated(async(db,store)=>{
  db.string(sourceKey,JSON.stringify(fixture({counterpartyUid:null,status:'proposed'})));
  await db.command(['SADD','iiou-mainnet:pending:bob','source']);
  const stale=await store.getIou('source');
  await store.claimPendingIous({uid:'bob',username:'Bob'});
  assert.equal(JSON.parse(db.get(sourceKey)).counterpartyUid,'bob');
  assert.deepEqual(db.members('iiou-mainnet:pending:bob'),[]);
  assert.deepEqual(db.members('iiou-mainnet:user:bob:ious'),['source']);
  stale.history.push({type:'note',text:'old'});
  await assert.rejects(store.saveIou(stale),e=>e.status===409);
}));

test('new record collision, corrupted JSON and empty records fail without resetting data',()=>isolated(async(db,store)=>{
  const raw=JSON.stringify(fixture());db.string(sourceKey,raw);
  await assert.rejects(store.saveIou(fixture()),e=>e.status===409);assert.equal(db.get(sourceKey),raw);
  for(const bad of ['{broken','','null','[]',JSON.stringify({id:'another'})]){
    db.string(sourceKey,bad);await assert.rejects(store.getIou('source'),e=>e.status===503);assert.equal(db.get(sourceKey),bad);
  }
}));

test('an expired lock owner cannot commit or delete a newer owner lock',()=>isolated(async(db,store)=>{
  const raw=JSON.stringify(fixture());db.string(sourceKey,raw);
  await store.withIouLock('source',async()=>{
    const iou=await store.getIou('source');iou.history.push({type:'late'});
    db.string('iiou-mainnet:lock:iou:source','new-owner');
    await assert.rejects(store.saveIou(iou),e=>e.status===409);
  });
  assert.equal(db.get(sourceKey),raw);
  assert.equal(db.get('iiou-mainnet:lock:iou:source'),'new-owner');
}));

test('weekly request counters use the existing save, count transitions once and preserve partial coverage',()=>isolated(async(db,store)=>{
  const timestamp=new Date();
  const day=new Date(timestamp);
  day.setUTCDate(day.getUTCDate()-(day.getUTCDay()+6)%7);
  const week=day.toISOString().slice(0,10),prefix='iiou-mainnet:metrics:request-week-v1:';
  assert.deepEqual(await store.getRequestWeeks(timestamp),{startedAt:null,weeks:[]});
  const request=fixture({status:'proposed'});
  const calls=db.calls.length;
  await store.saveIou(request);
  assert.deepEqual(db.calls.slice(calls).map(c=>c[0]),['EVAL']);
  assert.equal(db.get(prefix+week+':created'),'1');
  const start=db.get(prefix+'start');
  const copy=await store.getIou('source'),stale=await store.getIou('source');
  for(const entry of [copy,stale]){
    entry.status='accepted';
    entry.history.push({type:'accept',at:timestamp.toISOString()});
  }
  await store.saveIou(copy);
  await assert.rejects(store.saveIou(stale),e=>e.status===409);
  assert.equal(db.get(prefix+week+':accepted'),'1');
  assert.equal(db.get(prefix+'start'),start);
  const accepted=await store.getIou('source');
  accepted.status='payment_claimed';await store.saveIou(accepted);
  const rejected=await store.getIou('source');
  rejected.status='accepted';rejected.history.push({type:'reject_payment_claim'});await store.saveIou(rejected);
  const report=await store.getRequestWeeks(new Date(Date.now()+14*86400000));
  assert.deepEqual(report.weeks.map(x=>[x.created,x.accepted,x.partial]),[[0,0,true],[0,0,false],[1,1,true]]);
  assert.equal(report.weeks[2].week,week);
}));

test('metrics failure never blocks the request write',()=>isolated(async(db,store)=>{
  const d=new Date();d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);
  const key='iiou-mainnet:metrics:request-week-v1:'+d.toISOString().slice(0,10)+':created';
  await db.command(['SADD',key,'wrong-type']);
  await store.saveIou(fixture({status:'proposed'}));
  assert.equal(JSON.parse(db.get(sourceKey)).status,'proposed');
  assert.deepEqual(db.members(key),['wrong-type']);
}));

test('authorized acceptance counts once under the production action lock',()=>isolated(async(db,store)=>{
  await store.saveIou(fixture({status:'proposed'}));
  piIdentity();
  const {default:handler}=await import('../api/iou-action.js');
  const req={method:'POST',body:{id:'source',action:'accept'},headers:{authorization:'Bearer dummy'}};
  const first=response(),second=response();
  await handler(req,first);
  await handler(req,second);
  assert.equal(first.statusCode,200);
  assert.equal(second.statusCode,409);
  const {weeks:[current]}=await store.getRequestWeeks();
  assert.equal(current.created,1);
  assert.equal(current.accepted,1);
}));

test('weekly report reads real Redis and remains owner-only', {skip:!process.env.REDIS_TEST_SERVER}, async()=>{
  const {startRedis}=require('./redis-helper.cjs'),redis=await startRedis(),prior=global.fetch;
  try{
    let username='TestOwner';
    process.env.IIOU_ADMIN_USERNAME='TestOwner';
    global.fetch=async(url,options)=>String(url)==='https://api.minepi.com/v2/me'
      ? {ok:true,json:async()=>({uid:'test-account',username})}:redis.fetch(url,options);
    const store=await getStore();
    await store.saveIou(fixture({status:'proposed'}));
    const iou=await store.getIou('source');
    iou.status='accepted';iou.history.push({type:'accept',at:new Date().toISOString()});
    await store.saveIou(iou);
    const {default:handler}=await import('../api/metrics.js');
    const req={method:'GET',query:{days:7},headers:{authorization:'Bearer dummy'}};
    const owner=response();await handler(req,owner);
    assert.equal(owner.statusCode,200);
    assert.equal(owner.data.rows.length,7);
    const [week]=owner.data.requests.weeks;
    assert.deepEqual(Object.keys(week).sort(),['accepted','created','partial','week']);
    assert.equal(week.created,1);
    assert.equal(week.accepted,1);
    assert((await redis.command(['TTL','iiou-mainnet:metrics:request-week-v1:'+week.week+':created']))>0);
    username='NotOwner';
    const outsider=response();await handler(req,outsider);
    assert.equal(outsider.statusCode,403);
    assert.equal(outsider.data.requests,undefined);
  }finally{global.fetch=prior;delete process.env.IIOU_ADMIN_USERNAME;await redis.stop();}
});
