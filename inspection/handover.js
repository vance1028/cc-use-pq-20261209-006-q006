import { STATUS, STATUS_NAME } from '../bench/scenario.js';
import { need } from '../lib/proof.js';

function screenAt(view) {
  if (view.observed === null || view.observed === undefined) return 'unverified';
  return STATUS_NAME[view.observed.status];
}

function screenState(view, rule) {
  if (view.focus === 'unobserved' || view.focus === 'execution-fault' || view.acknowledgement?.kind === 'unobserved') {
    return 'unobserved';
  }
  if (view.focus === 'confirmed') return 'matched';
  const expectsClosure = [STATUS.unknown, STATUS.closed].includes(rule.status);
  const showsAccess = screenAt(view) === 'open' || screenAt(view) === 'night';
  if (expectsClosure && showsAccess) return 'stale-access-notice';
  if (['waiting-screen', 'screen-rejected', 'stale-device'].includes(view.focus)) return 'pending-hardware';
  return 'other-disagreement';
}

function regionState(states) {
  if (states.length === 0) return 'unobserved';
  if (states.every(state => state === 'matched')) return 'matched';
  if (states.every(state => state === 'unobserved')) return 'unobserved';
  if (states.every(state => state === states[0])) return states[0];
  return 'split';
}

function conditionAt(row, ids) {
  const rule = row.expectation;
  const frames = row.screens ?? [];
  const screens = ids.map(id => {
    const view = frames.find(item => item.id === id) ?? {
      id, focus: 'unobserved', observed: null, acknowledgement: null,
    };
    return {
      id,
      state: screenState(view, rule),
      required: STATUS_NAME[rule.status],
      visible: screenAt(view),
      focus: view.focus,
      generation: view.generation ?? null,
      epoch: view.epoch ?? null,
      cause: rule.reason,
    };
  });
  return {
    state: regionState(screens.map(screen => screen.state)),
    required: STATUS_NAME[rule.status],
    cause: rule.reason,
    screens,
  };
}

function sameCondition(left, right) {
  return left.state === right.state && left.required === right.required
    && left.cause === right.cause
    && left.screens.length === right.screens.length
    && left.screens.every((screen, index) => {
      const other = right.screens[index];
      return screen.id === other.id && screen.state === other.state && screen.required === other.required
        && screen.visible === other.visible && screen.generation === other.generation
        && screen.epoch === other.epoch && screen.cause === other.cause;
    });
}

function newPeriod(row, condition, ids) {
  const counts = Object.fromEntries(ids.map(id => [id, {
    frames: 0, lastObserved: row.tick, lastIndex: row.index, rejections: 0, blockedWrites: 0, observations: new Set(),
  }]));
  return {
    start: row.tick,
    lastObserved: row.tick,
    until: null,
    firstIndex: row.index,
    lastIndex: row.index,
    frames: 0,
    rejections: 0,
    blockedWrites: 0,
    observations: new Set(),
    state: condition.state,
    required: condition.required,
    visible: condition.screens[0]?.visible ?? 'unverified',
    cause: condition.cause,
    screens: condition.screens,
    perScreen: counts,
  };
}

function countRow(period, row) {
  period.frames += 1;
  period.lastObserved = row.tick;
  period.lastIndex = row.index;
  const primary = row.screens?.[0];
  if (primary?.acknowledgement?.kind === 'rejected') period.rejections += 1;
  for (const event of row.observation?.bus ?? []) {
    if (event.type === 'save' && !event.accepted) period.blockedWrites += 1;
  }
  if (row.observation?.memory.delta.state === 'changed') period.observations.add('memory-change');
  if (row.observation?.delivered) period.observations.add('bulletin-received');
  if (row.observation?.reboot) period.observations.add('module-reloaded');
  if (row.screens?.some(screen => screen.attempted)) period.observations.add('request-attempted');
  for (const screen of row.screens ?? []) {
    const bucket = period.perScreen[screen.id];
    if (!bucket) continue;
    bucket.frames += 1;
    bucket.lastObserved = row.tick;
    bucket.lastIndex = row.index;
    if (screen.acknowledgement?.kind === 'rejected') bucket.rejections += 1;
    if (screen.acknowledgement?.kind === 'applied' || screen.acknowledgement?.kind === 'late-applied') {
      period.observations.add('screen-acknowledged');
      bucket.observations.add('screen-acknowledged');
    }
    if (screen.acknowledgement?.kind === 'late-old-device') bucket.observations.add('late-old-device');
    if (screen.replaced) bucket.observations.add('device-replaced');
    if (screen.focus !== 'matched') {
      const marker = screen.focus === 'stale-device' ? 'stale-device' : null;
      if (marker) bucket.observations.add(marker);
    }
  }
}

function finalize(period) {
  return {
    ...period,
    nominalInterval: period.until === null ? null : period.until - period.start,
    observations: [...period.observations].sort(),
    perScreen: Object.fromEntries(Object.entries(period.perScreen).map(([id, bucket]) => [
      id, { ...bucket, observations: [...bucket.observations].sort() },
    ])),
  };
}

export function periodsFor(report) {
  const ids = report.scenario.screens ?? (report.records[0]?.screens ?? []).map(screen => screen.id);
  const periods = [];
  for (const row of report.records) {
    const condition = conditionAt(row, ids);
    const tail = periods.at(-1);
    if (!tail || !sameCondition(tail, condition)) {
      if (tail) tail.until = row.tick;
      periods.push(newPeriod(row, condition, ids));
    }
    countRow(periods.at(-1), row);
  }
  return periods.map(finalize);
}

function screenTrigger(screen) {
  if (screen.state === 'stale-access-notice') return 'check-displayed-access';
  if (screen.state === 'unobserved') return 'request-capture';
  if (screen.state === 'pending-hardware') return 'check-display-ack';
  if (screen.state === 'other-disagreement') return 'check-firmware-io';
  return null;
}

function triggerFor(period) {
  if (period.state === 'stale-access-notice') return 'check-displayed-access';
  if (period.state === 'unobserved') return 'request-capture';
  if (period.state === 'pending-hardware') return 'check-display-ack';
  if (period.state === 'other-disagreement') return 'check-firmware-io';
  return null;
}

function screenBoundary(periods, index, id) {
  const first = periods[index];
  for (let i = index + 1; i < periods.length; i += 1) {
    const next = periods[i];
    const screen = next.screens.find(item => item.id === id);
    const start = first.screens.find(item => item.id === id);
    if (!screen || !start) return { tick: next.start, evidence: 'continuity-lost' };
    if (screen.state === 'unobserved' || screen.epoch !== start.epoch) {
      return { tick: next.start, evidence: 'continuity-lost' };
    }
    if (screen.state === 'matched') return { tick: next.start, evidence: 'matched-frame' };
  }
  return { tick: null, evidence: 'end-of-capture' };
}

function nextBoundary(periods, index) {
  const first = periods[index];
  for (let i = index + 1; i < periods.length; i += 1) {
    const next = periods[i];
    if (next.state === 'matched') return { tick: next.start, evidence: 'matched-frame' };
    if (next.state === 'unobserved') {
      return { tick: next.start, evidence: 'continuity-lost' };
    }
    const gap = next.screens.some(screen => {
      const before = first.screens.find(item => item.id === screen.id);
      return !before || screen.epoch !== before.epoch;
    });
    if (gap) return { tick: next.start, evidence: 'continuity-lost' };
  }
  return { tick: null, evidence: 'end-of-capture' };
}

export function handover(report, { start = 0, end = Number.MAX_SAFE_INTEGER } = {}) {
  need(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start,
    'HANDOVER_RANGE', '交接摘要的时刻范围无效');
  const source = periodsFor(report);
  const applicable = [];
  const tasks = [];
  const counts = {};
  for (const [index, period] of source.entries()) {
    if (period.start > end || period.lastObserved < start) continue;
    counts[period.state] = (counts[period.state] ?? 0) + 1;
    applicable.push(period);
    for (const screen of period.screens) {
      const trigger = screenTrigger(screen);
      if (!trigger) continue;
      tasks.push({
        screen: screen.id,
        trigger,
        startsAt: period.start,
        lastObserved: period.lastObserved,
        lastIndex: period.lastIndex,
        evidenceBoundary: screenBoundary(source, index, screen.id),
      });
    }
    const trigger = triggerFor(period);
    if (!trigger) continue;
    // With independent locations, a regional task would duplicate every per-screen one.
    if (period.screens.length > 1) continue;
    tasks.push({
      trigger,
      startsAt: period.start,
      lastObserved: period.lastObserved,
      lastIndex: period.lastIndex,
      evidenceBoundary: nextBoundary(source, index),
    });
  }
  const ids = report.scenario.screens ?? (report.records[0]?.screens ?? []).map(screen => screen.id);
  return {
    report: report.digest,
    station: report.scenario.station,
    stop: report.stopped,
    screens: ids,
    counts,
    periods: applicable,
    tasks,
  };
}
