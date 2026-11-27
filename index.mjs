import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const KINDS = { practice: 'Практическое занятие', lecture: 'Лекция' };

// Требуем явный часовой пояс, чтобы результат не зависел от настроек компьютера.
function parseDate(value) {
  const pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-](?:0\d|1[0-4]):[0-5]\d$/;
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error('Дата должна иметь вид 2026-12-01T10:00:00+03:00.');
  }
  const local = new Date(`${value.slice(0, 19)}Z`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(local.getTime()) ||
      local.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`Некорректная дата: ${value}`);
  }
  return date;
}

export function validateSchedule(schedule) {
  if (!Number.isInteger(schedule?.year) || !Array.isArray(schedule.lessons) || schedule.lessons.length < 10) {
    throw new Error('Нужны целочисленный year и не менее 10 занятий в lessons.');
  }
  const ids = new Set();
  for (const lesson of schedule.lessons) {
    if (!lesson || typeof lesson.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(lesson.id) ||
        ['__proto__', 'constructor', 'prototype'].includes(lesson.id) || ids.has(lesson.id)) {
      throw new Error('У каждого занятия должен быть уникальный id, например lesson-01.');
    }
    ids.add(lesson.id);
    if (typeof lesson.subject !== 'string' || !lesson.subject.trim() || !Object.hasOwn(KINDS, lesson.kind)) {
      throw new Error(`${lesson.id}: нужны subject и kind (practice или lecture).`);
    }
    const start = parseDate(lesson.start);
    const end = parseDate(lesson.end);
    const month = `${schedule.year}-12-`;
    if (!lesson.start.startsWith(month) || !lesson.end.startsWith(month) || end <= start) {
      throw new Error(`${lesson.id}: занятие должно проходить в декабре указанного года; конец позже начала.`);
    }
  }
  if (schedule.variant !== undefined && schedule.variant !== 4) throw new Error('Реализован вариант 4.');
  if (schedule.variant === 4 && !schedule.lessons.some((x) => x.id === schedule.cancelledLessonId && x.kind === 'practice')) {
    throw new Error('Для варианта 4 выбери существующее практическое занятие в cancelledLessonId.');
  }
  return schedule;
}

// На предыдущий календарный день в то же местное время и с тем же UTC-смещением.
export function deadlineBefore(start) {
  parseDate(start);
  const wallTime = new Date(`${start.slice(0, 19)}Z`).getTime();
  return new Date(wallTime - DAY).toISOString().slice(0, 19) + start.slice(-6);
}

export function buildPlan(schedule, userId) {
  validateSchedule(schedule);
  return schedule.lessons.map((lesson, index) => ({
    id: lesson.id,
    event: {
      type: 'user', ownerId: userId, auto_detect_section: 'Y',
      name: `${lesson.subject} — ${lesson.classType === 'лабораторная' ? 'Лабораторная работа' : KINDS[lesson.kind]}`,
      from: lesson.start, to: lesson.end, skip_time: 'N',
      description: `Занятие №${index + 1}. Создано через REST API в рамках лабораторной работы.${schedule.group ? ` Группа ${schedule.group}.` : ''}`,
    },
    task: lesson.kind === 'practice' ? {
      TITLE: `Подготовиться к занятию ${index + 1}: ${lesson.subject}`,
      RESPONSIBLE_ID: userId, CREATED_BY: userId,
      DEADLINE: deadlineBefore(lesson.start),
    } : null,
  }));
}

export class ApiError extends Error {
  constructor(code, description) {
    super(`Ошибка API (${code || 'без кода'}): ${description || 'нет описания'}`);
    this.code = code;
  }
}

export function makeClient(webhook, logFile, fetchImpl = fetch) {
  let url;
  try { url = new URL(webhook); } catch { throw new Error('Укажи BITRIX_WEBHOOK_URL в .env.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\/rest\/\d+\/[^/]+\/$/.test(url.pathname) || url.pathname.includes('REPLACE_ME')) {
    throw new Error('Нужна базовая HTTPS-ссылка вебхука: https://портал/rest/ID/ТОКЕН/');
  }
  const token = url.pathname.split('/')[3];
  const redact = (text) => text.split(webhook).join('[WEBHOOK]').split(token).join('[TOKEN]');
  return {
    portal: url.origin,
    async call(method, params) {
      // URL содержит секрет; журнал хранит только имя метода и JSON.
      let response;
      try {
        response = await fetchImpl(`${webhook}${method}.json`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params), signal: AbortSignal.timeout(30_000), redirect: 'error',
        });
      } catch {
        throw new Error(`Нет ответа на ${method}. Результат запроса неизвестен; проверь портал перед повтором.`);
      }
      let data;
      try { data = await response.json(); } catch {
        throw new Error(`${method}: ответ HTTP ${response.status} не является JSON. Проверь портал.`);
      }
      if (logFile) {
        appendFileSync(logFile, redact(JSON.stringify({
          time: new Date().toISOString(), method, httpMethod: 'POST',
          request: params, httpStatus: response.status, response: data,
        })) + '\n');
      }
      // После серверного сбоя результат создания может быть неизвестен.
      if (response.status >= 500) {
        throw new Error(`${method}: HTTP ${response.status}. Результат запроса неизвестен; проверь портал.`);
      }
      // Даже пустое значение error означает ошибку.
      if (data && typeof data === 'object' && Object.hasOwn(data, 'error')) {
        throw new ApiError(redact(String(data.error)), redact(String(data.error_description ?? '')));
      }
      if (!response.ok || !data || typeof data !== 'object' || !Object.hasOwn(data, 'result')) {
        throw new Error(`${method}: неожиданный ответ HTTP ${response.status}. Проверь портал и журнал.`);
      }
      return data.result;
    },
  };
}

function numericId(value) {
  if (!/^[1-9]\d*$/.test(String(value))) throw new Error('API не вернул корректный ID. Проверь портал.');
  return String(value);
}

// pending защищает от слепого повтора после таймаута: сервер мог создать объект.
export async function syncPlan(client, plan, state, save, taskApi = 'auto') {
  if (!['auto', 'modern', 'legacy'].includes(taskApi)) throw new Error('BITRIX_TASK_API: auto, modern или legacy.');
  if (state.pending) {
    throw new Error(`Остался незавершённый запрос ${state.pending.method} для ${state.pending.lessonId}. См. README.`);
  }
  async function create(lessonId, key, method, params, getId) {
    state.pending = { lessonId, key, method };
    save(state);
    let result;
    try { result = await client.call(method, params); } catch (error) {
      if (error instanceof ApiError) {
        delete state.pending;
        save(state);
      }
      throw error;
    }
    state.lessons[lessonId][key] = numericId(getId(result));
    delete state.pending;
    save(state);
  }
  for (const item of plan) {
    const entry = state.lessons[item.id] ??= {};
    if (!entry.eventId) {
      await create(item.id, 'eventId', 'calendar.event.add', item.event, (result) => result);
    }
    if (item.task && !entry.taskId) {
      if (taskApi === 'legacy') {
        await create(item.id, 'taskId', 'task.item.add', { 0: item.task }, (result) => result);
      } else {
        try {
          await create(item.id, 'taskId', 'tasks.task.add', { fields: item.task }, (result) => result?.task?.id);
        } catch (error) {
          if (taskApi !== 'auto' || !(error instanceof ApiError) || error.code !== 'ERROR_METHOD_NOT_FOUND') throw error;
          await create(item.id, 'taskId', 'task.item.add', { 0: item.task }, (result) => result);
          taskApi = 'legacy';
        }
      }
    }
  }
  return state;
}

// Вариант 4: учебная отмена одной пары. ID сохраняются, поэтому следующий
// syncPlan не воссоздаст уже удалённое событие или задачу.
export async function cancelLesson(client, lessonId, state, save, taskApi = 'auto') {
  if (!['auto', 'modern', 'legacy'].includes(taskApi)) throw new Error('Неизвестный режим API задач.');
  if (state.pending) throw new Error('Есть запрос с неизвестным результатом. См. README.');
  const entry = state.lessons[lessonId];
  if (!entry?.eventId || !entry?.taskId) throw new Error('Для отмены нужны ID созданных события и задачи.');
  async function remove(key, method, params) {
    state.pending = { lessonId, key, method };
    save(state);
    let result;
    try { result = await client.call(method, params); } catch (error) {
      if (error instanceof ApiError) { delete state.pending; save(state); }
      throw error;
    }
    if (result === false) throw new Error(`${method}: удаление не подтверждено. Проверь портал.`);
    entry[key] = true;
    entry[`${key}Result`] = result;
    delete state.pending;
    save(state);
  }
  if (!entry.eventDeleted) await remove('eventDeleted', 'calendar.event.delete', { id: Number(numericId(entry.eventId)) });
  if (!entry.taskDeleted) {
    if (taskApi === 'legacy') {
      await remove('taskDeleted', 'task.item.delete', { 0: Number(numericId(entry.taskId)) });
    } else {
      try {
        await remove('taskDeleted', 'tasks.task.delete', { taskId: Number(numericId(entry.taskId)) });
      } catch (error) {
        if (taskApi !== 'auto' || !(error instanceof ApiError) || error.code !== 'ERROR_METHOD_NOT_FOUND') throw error;
        await remove('taskDeleted', 'task.item.delete', { 0: Number(numericId(entry.taskId)) });
      }
    }
  }
  return entry;
}

function saveJson(path, value) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, path);
}

export async function main(args = process.argv.slice(2)) {
  if (args.some((arg) => !['--apply', '--help'].includes(arg))) throw new Error('Допустимы --apply и --help.');
  if (args.includes('--help')) {
    console.log('npm run preview — проверить расписание без сети.\nnpm run upload — создать события и задачи (нужен .env).');
    return;
  }
  const schedule = validateSchedule(JSON.parse(readFileSync(join(ROOT, 'schedule.json'), 'utf8')));
  const output = join(ROOT, 'output');
  mkdirSync(output, { recursive: true });
  if (!args.includes('--apply')) {
    const plan = buildPlan(schedule, '<ID владельца вебхука>');
    saveJson(join(output, 'preview.json'), plan);
    console.table(plan.map((item) => ({
      id: item.id, занятие: item.event.name, начало: item.event.from,
      дедлайн: item.task?.DEADLINE ?? 'Задача не требуется',
    })));
    console.log(`Проверка: ${plan.length} событий и ${plan.filter((item) => item.task).length} задач. Запросов в Битрикс24 не было.`);
    console.log('Тела запросов: output/preview.json. Допущения по расписанию указаны в schedule.json.');
    if (schedule.variant === 4) console.log(`Вариант 4: после создания будет отменена пара ${schedule.cancelledLessonId} — удалены событие и задача.`);
    return;
  }
  const taskApi = process.env.BITRIX_TASK_API || 'auto';
  if (!['auto', 'modern', 'legacy'].includes(taskApi)) throw new Error('BITRIX_TASK_API: auto, modern или legacy.');
  const statePath = join(output, 'state.json');
  const lock = join(output, '.upload.lock');
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch {
    throw new Error('Загрузка уже запущена или остался output/.upload.lock. См. README.');
  }
  try {
    const client = makeClient(process.env.BITRIX_WEBHOOK_URL, join(output, 'api-log.jsonl'));
    const profile = await client.call('profile', {});
    const userId = numericId(profile?.ID);
    const plan = buildPlan(schedule, Number(userId));
    const binding = {
      portal: client.portal, userId,
      scheduleHash: createHash('sha256').update(JSON.stringify({ plan, cancelledLessonId: schedule.cancelledLessonId ?? null })).digest('hex'),
    };
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { ...binding, lessons: {} };
    if (Object.entries(binding).some(([key, value]) => state[key] !== value)) {
      throw new Error('Портал, пользователь или расписание отличаются от сохранённого запуска. См. README.');
    }
    saveJson(statePath, state);
    await syncPlan(client, plan, state, (value) => saveJson(statePath, value), taskApi);
    if (schedule.variant === 4) {
      await cancelLesson(client, schedule.cancelledLessonId, state, (value) => saveJson(statePath, value), taskApi);
      console.log(`Вариант 4 выполнен: отменено занятие ${schedule.cancelledLessonId}.`);
    }
    console.table(Object.entries(state.lessons).map(([id, values]) => ({ id, ...values })));
    console.log('Загрузка завершена. ID: output/state.json; запросы и ответы: output/api-log.jsonl.');
    console.log('Открой календарь и задачи Битрикс24 и сделай скриншоты для отчёта.');
  } finally {
    const { unlinkSync } = await import('node:fs');
    unlinkSync(lock);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(`Ошибка: ${error.message}`); process.exitCode = 1; });
}
