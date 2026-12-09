import { identity, need, readJson } from '../lib/proof.js';

export const SCENARIO_LIMIT = 512 * 1024;
export const MAX_STEPS = 800;
export const MAX_REVISION = 0x3ffffffe;
export const SCREEN_LIMIT = 8;
export const MAX_SCREEN_NAME = 128;
export const STATUS = Object.freeze({ unknown: 0, closed: 1, open: 2, night: 3 });
export const STATUS_NAME = Object.freeze(Object.fromEntries(Object.entries(STATUS).map(([key, value]) => [value, key])));
export const PORT = Object.freeze({
  network: 0, revision: 1, bulletin: 2, lease: 3, manual: 4, tick: 5, active: 6, ack: 7,
});
export const ACK = Object.freeze({ none: 0, current: 1, previous: 2, rejected: 3 });

const stationName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u;
const frameKeys = new Set(['tick', 'radio', 'bulletin', 'manual', 'reboot', 'ack', 'flash', 'observe', 'screens']);
const headKeys = new Set(['schema', 'station', 'name', 'frames', 'slots', 'screens']);
const bulletinKeys = new Set(['revision', 'status', 'expires']);
const screenEventKeys = new Set(['id', 'ack', 'replace', 'late']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numeric(value, lower, upper) {
  return Number.isInteger(value) && lower <= value && value <= upper;
}

function keysAre(value, known, location) {
  need(isObject(value), 'SCENARIO_FIELD', '字段必须是对象', location);
  for (const key of Object.keys(value)) {
    need(known.has(key), 'SCENARIO_FIELD', '不识别的字段', location + '.' + key);
  }
}

function screenName(value, code, at) {
  need(typeof value === 'string' && value.length >= 1 && value.length <= MAX_SCREEN_NAME, code, '屏幕标识无效', at);
}

function normalizeAck(value, at) {
  need(typeof value === 'string' && Object.hasOwn(ACK, value), 'SCENARIO_ACK', '应答口径无效', at);
  return value;
}

function normalizeBulletin(value, at) {
  keysAre(value, bulletinKeys, at);
  need(numeric(value.revision, 1, MAX_REVISION), 'SCENARIO_BULLETIN', '通知版号不合规', at);
  need(['closed', 'open', 'night'].includes(value.status), 'SCENARIO_BULLETIN', '通知显示状态不合规', at);
  need(numeric(value.expires, 0, MAX_REVISION), 'SCENARIO_BULLETIN', '有效期不是合法工位时刻', at);
  return { revision: value.revision, status: STATUS[value.status], expires: value.expires };
}

function normalizeScreenDeclarations(value) {
  need(Array.isArray(value) && value.length >= 1 && value.length <= SCREEN_LIMIT,
    'SCENARIO_SCREEN', '屏幕列表须为一至' + SCREEN_LIMIT + '项');
  const ids = value.map((id, index) => {
    screenName(id, 'SCENARIO_SCREEN', 'screens[' + index + ']');
    return id;
  });
  need(new Set(ids).size === ids.length, 'SCENARIO_SCREEN', '屏幕标识重复');
  return ids;
}

function normalizeScreenEvents(value, index, declared) {
  const at = 'frames[' + index + '].screens';
  need(Array.isArray(value) && value.length <= SCREEN_LIMIT, 'SCENARIO_SCREEN', '屏幕应答列表超出限制', at);
  const events = value.map((event, position) => {
    const where = at + '[' + position + ']';
    keysAre(event, screenEventKeys, where);
    screenName(event.id, 'SCENARIO_SCREEN', where);
    need(declared.has(event.id), 'SCENARIO_SCREEN', '引用了未声明的屏幕', where);
    const result = { id: event.id };
    if (Object.hasOwn(event, 'ack')) result.ack = normalizeAck(event.ack, where);
    if (Object.hasOwn(event, 'replace')) {
      need(typeof event.replace === 'boolean', 'SCENARIO_SCREEN', '屏幕换装标记必须是布尔值', where);
      result.replace = event.replace;
      // A hardware swap is not by itself a display acknowledgement.
      if (!Object.hasOwn(event, 'ack')) result.ack = 'none';
    }
    if (Object.hasOwn(event, 'late')) {
      need(typeof event.late === 'boolean', 'SCENARIO_SCREEN', '迟到回执标记必须是布尔值', where);
      result.late = event.late;
    }
    return result;
  });
  need(new Set(events.map(event => event.id)).size === events.length, 'SCENARIO_SCREEN', '同一帧重复引用屏幕', at);
  return events;
}

function normalizeFrame(frame, index, previousTick, declared) {
  const at = 'frames[' + index + ']';
  keysAre(frame, frameKeys, at);
  need(numeric(frame.tick, 0, MAX_REVISION) && frame.tick > previousTick, 'SCENARIO_TIME', '时刻必须严格递增', at);
  const result = { tick: frame.tick };
  if (Object.hasOwn(frame, 'radio')) {
    need(typeof frame.radio === 'boolean', 'SCENARIO_FIELD', '无线状态必须是布尔值', at);
    result.radio = frame.radio;
  }
  if (Object.hasOwn(frame, 'manual')) {
    need(typeof frame.manual === 'boolean', 'SCENARIO_FIELD', '手动闭场状态必须是布尔值', at);
    result.manual = frame.manual;
  }
  if (Object.hasOwn(frame, 'bulletin')) {
    result.bulletin = normalizeBulletin(frame.bulletin, at + '.bulletin');
  }
  if (Object.hasOwn(frame, 'reboot')) {
    need(typeof frame.reboot === 'boolean', 'SCENARIO_FIELD', '复电事件必须是布尔值', at);
    result.reboot = frame.reboot;
  }
  if (Object.hasOwn(frame, 'ack')) {
    need(!declared, 'SCENARIO_ACK', '声明屏幕后不得使用整帧应答', at);
    result.ack = normalizeAck(frame.ack, at);
  } else {
    result.ack = 'current';
  }
  if (Object.hasOwn(frame, 'flash')) {
    need(frame.flash === 'writable' || frame.flash === 'readonly', 'SCENARIO_FLASH', '槽位写入模式无效', at);
    result.flash = frame.flash;
  } else {
    result.flash = 'writable';
  }
  if (Object.hasOwn(frame, 'observe')) {
    need(typeof frame.observe === 'boolean', 'SCENARIO_FIELD', '观察开关必须是布尔值', at);
    result.observe = frame.observe;
  } else {
    result.observe = true;
  }
  if (Object.hasOwn(frame, 'screens')) {
    need(declared, 'SCENARIO_SCREEN', '未声明屏幕却给出屏幕应答', at);
    result.screens = normalizeScreenEvents(frame.screens, index, declared);
  }
  return result;
}

function normalizeSlots(slots) {
  if (slots === undefined) return [0, 0, 0, 0];
  need(Array.isArray(slots) && slots.length === 4, 'SCENARIO_SLOTS', '槽位快照须恰好四项');
  need(slots.every(value => numeric(value, -0x80000000, 0x7fffffff)), 'SCENARIO_SLOTS', '槽位快照值超出范围');
  return [...slots];
}

export function normalizeScenario(value) {
  keysAre(value, headKeys, 'scenario');
  need(value.schema === 1, 'SCENARIO_VERSION', '不支持此场景版本');
  need(
    typeof value.station === 'string' && stationName.test(value.station)
      && typeof value.name === 'string' && stationName.test(value.name),
    'SCENARIO_ID', '场站或场景标识无效',
  );
  need(Array.isArray(value.frames) && value.frames.length >= 1 && value.frames.length <= MAX_STEPS,
    'SCENARIO_LIMIT', '场景帧数超出限制');
  const screens = value.screens === undefined ? undefined : normalizeScreenDeclarations(value.screens);
  const declared = screens ? new Set(screens) : null;
  let last = -1;
  const frames = value.frames.map((frame, index) => {
    const normalized = normalizeFrame(frame, index, last, declared);
    last = normalized.tick;
    return normalized;
  });
  const scenario = {
    schema: 1, name: value.name, station: value.station, slots: normalizeSlots(value.slots),
    ...(screens ? { screens } : {}), frames,
  };
  return { ...scenario, digest: identity(scenario) };
}

export async function loadScenario(path) {
  return normalizeScenario(await readJson(path, SCENARIO_LIMIT));
}
