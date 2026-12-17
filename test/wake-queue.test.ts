import assert from 'node:assert/strict';
import test from 'node:test';
import { createWakeQueue } from '../src/wake-queue.ts';

test('pending wakes expire without replay and overflow does not evict queued items', async () => {
  let now=0, ready=false;
  const sent:number[]=[], dropped:number[]=[];
  const queue=createWakeQueue<number>({
    now:()=>now,ready:()=>ready,rateMs:0,onDrop:id=>dropped.push(id),
    async send(id){sent.push(id);},
  });
  try {
    for(let id=1;id<=33;id++) queue.add(id);
    assert.equal(queue.size(),32);
    assert.deepEqual(dropped,[33]);
    now=300001;
    ready=true;
    queue.pump();
    assert.equal(queue.size(),0);
    assert.deepEqual(dropped,[33,...Array.from({length:32},(_,i)=>i+1)]);
    assert.deepEqual(sent,[]);
    queue.add(34);
    assert.deepEqual(sent,[34]);
  } finally { queue.stop(); }
});

test('queued wakes keep order while the first is in flight and during rate limiting', async () => {
  const sent:number[]=[];
  let release!: () => void;
  let now=0;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const queue=createWakeQueue<number>({
    now:()=>now,rateMs:15000,ready:()=>true,onDrop:id=>assert.fail('unexpected drop '+id),
    async send(id){sent.push(id);if(id===1) await pending;},
  });
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  try {
    queue.add(1);
    queue.add(2);
    queue.add(3);
    assert.deepEqual(sent,[1]);
    release();
    await flush();
    assert.deepEqual(sent,[1]);
    assert.equal(queue.size(),2);
    now=15000;
    queue.pump();
    await flush();
    assert.deepEqual(sent,[1,2]);
    now=30000;
    queue.pump();
    await flush();
    assert.deepEqual(sent,[1,2,3]);
  } finally { queue.stop(); }
});

