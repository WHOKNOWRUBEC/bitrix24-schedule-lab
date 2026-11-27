import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSchedule, deadlineBefore, buildPlan, ApiError, makeClient, syncPlan } from '../index.mjs';

function schedule() {
  return { year: 2026, lessons: Array.from({ length: 10 }, (_, i) => ({
    id: `lesson-${i + 1}`, subject: `Предмет ${i + 1}`, kind: 'practice',
    start: `2026-12-${String(i + 1).padStart(2, '0')}T10:00:00+03:00`,
    end: `2026-12-${String(i + 1).padStart(2, '0')}T11:30:00+03:00`,
  })) };
}

function clientFor(handler) {
  const calls = [];
  return { calls, async call(method, params) {
    calls.push({ method, params });
    return handler(method, params, calls.length);
  } };
}

test('deadline moves December 1 to November 30, preserving local time and UTC offset', () => {
  assert.equal(deadlineBefore('2026-12-01T10:00:00+03:00'), '2026-11-30T10:00:00+03:00');
  assert.equal(deadlineBefore('2026-12-01T00:15:00-05:30'), '2026-11-30T00:15:00-05:30');
});

test('plan creates an event for every lesson and preparation tasks only for practice', () => {
  const data = schedule();
  data.lessons[0].kind = 'lecture';
  const plan = buildPlan(data, 7);
  assert.equal(plan.length, 10);
  assert.equal(plan.filter((item) => item.task).length, 9);
  assert.equal(plan[0].task, null);
  assert.equal(plan[0].event.ownerId, 7);
  assert.equal(plan[1].task.RESPONSIBLE_ID, 7);
  assert.equal(plan[1].task.CREATED_BY, 7);
  assert.equal(plan[1].task.DEADLINE, '2026-12-01T10:00:00+03:00');
  assert.equal(Object.hasOwn(plan[0].event, 'rrule'), false);
});

test('schedule validation rejects too few lessons and duplicate IDs', () => {
  const short = schedule(); short.lessons.pop();
  assert.throws(() => validateSchedule(short), /10/);
  const duplicate = schedule(); duplicate.lessons[1].id = duplicate.lessons[0].id;
  assert.throws(() => validateSchedule(duplicate), /уникальный/);
});

test('schedule validation rejects wrong month, wrong year and non-increasing intervals', () => {
  for (const [start, end] of [
    ['2026-11-01T10:00:00+03:00', '2026-11-01T11:30:00+03:00'],
    ['2025-12-01T10:00:00+03:00', '2025-12-01T11:30:00+03:00'],
    ['2026-12-01T10:00:00+03:00', '2026-12-01T10:00:00+03:00'],
    ['2026-12-01T10:00:00+03:00', '2026-12-01T09:00:00+03:00'],
  ]) {
    const data = schedule(); Object.assign(data.lessons[0], { start, end });
    assert.throws(() => validateSchedule(data), /декабре/);
  }
});

test('schedule validation rejects impossible dates, invalid times and missing offsets', () => {
  for (const start of [
    '2026-12-32T10:00:00+03:00', '2026-12-01T24:01:00+03:00',
    '2026-12-01T10:60:00+03:00', '2026-12-01T10:00:00',
  ]) {
    const data = schedule(); data.lessons[0].start = start;
    assert.throws(() => validateSchedule(data));
  }
  assert.throws(() => deadlineBefore('2026-02-30T10:00:00+03:00'));
});

test('successful upload records IDs and a second upload does not create duplicates', async () => {
  const plan = buildPlan(schedule(), 7);
  const state = { lessons: {} };
  const saves = [];
  const client = clientFor((method, _params, n) => method === 'calendar.event.add' ? n : { task: { id: String(n) } });
  await syncPlan(client, plan, state, (value) => saves.push(structuredClone(value)));
  assert.equal(client.calls.length, 20);
  assert.equal(Object.keys(state.lessons).length, 10);
  assert.equal(state.lessons['lesson-1'].eventId, '1');
  assert.equal(state.lessons['lesson-1'].taskId, '2');
  assert.equal(state.pending, undefined);
  assert.equal(saves[0].pending.method, 'calendar.event.add');
  await syncPlan(client, plan, state, () => {});
  assert.equal(client.calls.length, 20);
});

test('after a rejected task the event stays recorded and retry creates only the missing task', async () => {
  const plan = buildPlan(schedule(), 7).slice(0, 1);
  const state = { lessons: {} };
  const client = clientFor((method) => {
    if (method === 'calendar.event.add') return 101;
    throw new ApiError('insufficient_scope', 'Missing rights');
  });
  await assert.rejects(syncPlan(client, plan, state, () => {}), /insufficient_scope/);
  assert.deepEqual(state.lessons['lesson-1'], { eventId: '101' });
  assert.equal(state.pending, undefined);
  const resumed = clientFor(() => ({ task: { id: '202' } }));
  await syncPlan(resumed, plan, state, () => {});
  assert.deepEqual(resumed.calls.map((item) => item.method), ['tasks.task.add']);
  assert.equal(state.lessons['lesson-1'].taskId, '202');
});

test('auto fallback uses numeric parameter 0 and stays on legacy for remaining tasks', async () => {
  const plan = buildPlan(schedule(), 7).slice(0, 2);
  const state = { lessons: {} };
  const client = clientFor((method, _params, n) => {
    if (method === 'tasks.task.add') throw new ApiError('ERROR_METHOD_NOT_FOUND', 'No method');
    return n;
  });
  await syncPlan(client, plan, state, () => {});
  assert.deepEqual(client.calls.map((item) => item.method), [
    'calendar.event.add', 'tasks.task.add', 'task.item.add', 'calendar.event.add', 'task.item.add',
  ]);
  assert.deepEqual(client.calls[2].params, { 0: plan[0].task });
  assert.equal(state.lessons['lesson-2'].taskId, '5');
});

test('unrelated API errors and explicit modern mode do not invoke fallback', async () => {
  const plan = buildPlan(schedule(), 7).slice(0, 1);
  for (const [code, mode] of [['insufficient_scope', 'auto'], ['ERROR_CORE', 'auto'], ['ERROR_METHOD_NOT_FOUND', 'modern']]) {
    const state = { lessons: {} };
    const client = clientFor((method) => {
      if (method === 'calendar.event.add') return 101;
      throw new ApiError(code, 'Rejected');
    });
    await assert.rejects(syncPlan(client, plan, state, () => {}, mode), ApiError);
    assert.deepEqual(client.calls.map((item) => item.method), ['calendar.event.add', 'tasks.task.add']);
  }
});

test('unknown outcome leaves pending and blocks any repeat without another request', async () => {
  const plan = buildPlan(schedule(), 7).slice(0, 1);
  const state = { lessons: {} };
  const client = clientFor((method) => {
    if (method === 'calendar.event.add') return 101;
    throw new Error('Network timeout');
  });
  await assert.rejects(syncPlan(client, plan, state, () => {}), /timeout/);
  assert.equal(state.pending.method, 'tasks.task.add');
  assert.equal(state.lessons['lesson-1'].eventId, '101');
  await assert.rejects(syncPlan(client, plan, state, () => {}), /незавершённый запрос/);
  assert.equal(client.calls.length, 2);
});

const WEBHOOK = 'https://example.bitrix24.ru/rest/7/testsecrettoken/';

test('HTTP 500 with an API error preserves pending and prevents a duplicate request', async () => {
  let calls = 0;
  const client = makeClient(WEBHOOK, null, async () => {
    calls++;
    return new Response(JSON.stringify({ error: 'INTERNAL_SERVER_ERROR' }), { status: 500 });
  });
  const plan = buildPlan(schedule(), 7).slice(0, 1);
  const state = { lessons: {} };
  await assert.rejects(syncPlan(client, plan, state, () => {}), /HTTP 500/);
  assert.equal(state.pending.method, 'calendar.event.add');
  await assert.rejects(syncPlan(client, plan, state, () => {}), /незавершённый запрос/);
  assert.equal(calls, 1);
});

test('API client sends JSON via POST and returns result', async () => {
  let captured;
  const client = makeClient(WEBHOOK, null, async (url, options) => {
    captured = { url, options };
    return new Response(JSON.stringify({ result: { ID: '7' } }), { status: 200 });
  });
  assert.deepEqual(await client.call('profile', {}), { ID: '7' });
  assert.equal(captured.url, `${WEBHOOK}profile.json`);
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(captured.options.body), {});
  assert.equal(captured.options.redirect, 'error');
  assert.ok(captured.options.signal instanceof AbortSignal);
});

test('API client treats empty error code as failure even with HTTP 200', async () => {
  const client = makeClient(WEBHOOK, null, async () => new Response(JSON.stringify({ error: '', error_description: 'Missing name' })));
  await assert.rejects(client.call('calendar.event.add', {}), (error) => error instanceof ApiError && error.code === '' && /Missing name/.test(error.message));
});

test('API client rejects non-2xx even when JSON contains result, and parses API errors on HTTP 400', async () => {
  const badStatus = makeClient(WEBHOOK, null, async () => new Response(JSON.stringify({ result: 9 }), { status: 500 }));
  await assert.rejects(badStatus.call('calendar.event.add', {}), /HTTP 500/);
  const apiError = makeClient(WEBHOOK, null, async () => new Response(JSON.stringify({ error: 'ERROR_CORE', error_description: 'Rejected' }), { status: 400 }));
  await assert.rejects(apiError.call('tasks.task.add', {}), (error) => error instanceof ApiError && error.code === 'ERROR_CORE');
});

test('API client keeps webhook secrets out of logs and error messages', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bitrix-lab-test-'));
  try {
    const log = join(folder, 'api-log.jsonl');
    const client = makeClient(WEBHOOK, log, async () => new Response(JSON.stringify({
      error: 'ERROR_CORE', error_description: `Failed ${WEBHOOK} token testsecrettoken`,
    }), { status: 400 }));
    await assert.rejects(client.call('tasks.task.add', {}), (error) => !error.message.includes('testsecrettoken'));
    const text = readFileSync(log, 'utf8');
    assert.equal(text.includes('testsecrettoken'), false);
    const entry = JSON.parse(text);
    assert.equal(entry.method, 'tasks.task.add');
    assert.equal(entry.httpStatus, 400);
    assert.equal(entry.httpMethod, 'POST');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
