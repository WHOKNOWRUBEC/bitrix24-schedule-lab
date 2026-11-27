import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelLesson, syncPlan, ApiError, buildPlan } from '../index.mjs';
import { readFileSync } from 'node:fs';
const schedule = JSON.parse(readFileSync(new URL('../schedule.json', import.meta.url)));
const id = schedule.cancelledLessonId;
const fresh = () => ({ lessons: { [id]: { eventId: '62', taskId: '44' } } });
test('variant 4 removes both objects and neither recreates nor re-deletes them on rerun', async () => {
  const state=fresh(), calls=[];
  const client={call:async(m,p)=>{calls.push([m,p]);return true;}};
  await cancelLesson(client,id,state,()=>{},'legacy');
  assert.deepEqual(calls,[['calendar.event.delete',{id:62}],['task.item.delete',{'0':44}]]);
  const item=buildPlan(schedule,1).find(x=>x.id===id);
  await syncPlan(client,[item],state,()=>{},'legacy');
  await cancelLesson(client,id,state,()=>{},'legacy');
  assert.equal(calls.length,2);
});
test('partial cancellation retries only the failed task deletion',async()=>{
  const state=fresh();
  await assert.rejects(cancelLesson({call:async(m)=>{if(m==='task.item.delete')throw new ApiError('DENIED','denied');return true;}},id,state,()=>{},'legacy'));
  assert.equal(state.lessons[id].eventDeleted,true);
  assert.equal(state.pending,undefined);
  const calls=[];
  await cancelLesson({call:async(m)=>{calls.push(m);return null;}},id,state,()=>{},'legacy');
  assert.deepEqual(calls,['task.item.delete']);
});
test('cancellation falls back only when modern deletion is unavailable',async()=>{
  const calls=[];
  await cancelLesson({call:async(m)=>{calls.push(m);if(m==='tasks.task.delete')throw new ApiError('ERROR_METHOD_NOT_FOUND','missing');return true;}},id,fresh(),()=>{});
  assert.deepEqual(calls,['calendar.event.delete','tasks.task.delete','task.item.delete']);
});
test('uncertain deletion outcome blocks a second request',async()=>{
  const state=fresh();let count=0;
  const client={call:async()=>{count++;throw new Error('timeout');}};
  await assert.rejects(cancelLesson(client,id,state,()=>{},'legacy'));
  await assert.rejects(cancelLesson(client,id,state,()=>{},'legacy'));
  assert.equal(count,1);
});
