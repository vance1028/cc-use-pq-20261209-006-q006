import { need } from '../lib/proof.js';

const focusOptions = new Set([
  'confirmed', 'wrong-request', 'waiting-screen', 'screen-rejected',
  'stale-device', 'missing-request', 'execution-fault', 'unobserved',
]);

function assertRange(start, end) {
  need(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end,
    'TIMELINE_RANGE', '观察范围必须为有效非负整数',
  );
}

function summary(row) {
  return {
    index: row.index, tick: row.tick, expectation: row.expectation, focus: row.focus,
    observed: row.observed, attempted: row.attempted, notes: row.notes,
    epoch: row.observation?.epoch ?? null,
    acknowledgement: row.observation?.acknowledgement ?? null,
    screens: (row.screens ?? []).map(screen => ({
      id: screen.id,
      focus: screen.focus,
      observed: screen.observed,
      attempted: screen.attempted,
      acknowledgement: screen.acknowledgement,
      generation: screen.generation,
      pending: screen.pending,
    })),
  };
}

export function viewTimeline(report, options = {}) {
  const {
    start = 0, end = Number.MAX_SAFE_INTEGER, after = -1, limit = 50,
    focus, details = false,
  } = options;
  assertRange(start, end);
  need(Number.isInteger(after) && after >= -1 && Number.isInteger(limit) && limit > 0 && limit <= 200,
    'TIMELINE_PAGE', '明细页范围超出限制');
  need(focus === undefined || focusOptions.has(focus), 'TIMELINE_FOCUS', '未知现场结果');
  const selected = [];
  let nextAfter = null;
  for (const row of report.records) {
    if (row.index <= after || row.tick < start || row.tick > end || (focus && row.focus !== focus)) continue;
    if (selected.length === limit) {
      nextAfter = selected.at(-1).index;
      break;
    }
    selected.push(details ? row : summary(row));
  }
  return { report: report.digest, nextAfter, rows: selected };
}

function explainPending(record, records, id) {
  const latest = record.attempted;
  if (!latest) return null;
  const trail = [];
  for (let i = record.index; i < records.length; i += 1) {
    const row = records[i];
    const source = id === undefined
      ? row.observation
      : row.observation ? {
        ...row.observation,
        epoch: row.screens?.find(item => item.id === id)?.epoch ?? row.observation.epoch,
        reboot: row.screens?.find(item => item.id === id)?.reboot ?? row.observation.reboot,
        acknowledgement: row.screens?.find(item => item.id === id)?.acknowledgement ?? null,
        pending: row.screens?.find(item => item.id === id)?.pending ?? [],
        pendingItems: row.screens?.find(item => item.id === id)?.pendingItems ?? [],
        fault: row.observation.fault,
      } : null;
    const event = source?.acknowledgement;
    const pending = source?.pending ?? [];
    if (!row.observation || row.observation.fault) {
      trail.push({ tick: row.tick, outcome: 'evidence-ended' });
      break;
    }
    // A reboot clears every location's queue, even one whose own epoch never changed.
    // A reboot in the same frame that issued the request happened before the request, so
    // only later frames can have cleared it.
    const later = row.index > record.index;
    if (!source || causeOf(row, source, latest, later) === 'reboot') {
      trail.push({ tick: row.tick, outcome: 'cleared-by-reboot' });
      break;
    }
    if (event?.request === latest.request) {
      trail.push({ tick: row.tick, outcome: event.kind });
      break;
    }
    // A display that moved on to a newer request also means this one will never be shown.
    const queued = source.pendingItems ?? [];
    const gone = !pending.includes(latest.request)
      || source.acknowledgement?.kind === 'applied'
      || source.acknowledgement?.kind === 'stale';
    const newerApplied = source.acknowledgement?.kind === 'applied'
      && source.acknowledgement.request > latest.request
      || queued.some(item => item.request > latest.request);
    if (gone && newerApplied) {
      trail.push({ tick: row.tick, outcome: 'superseded' });
      break;
    }
  }
  return { request: latest.request, evidence: trail, stillPendingAtEnd: !trail.length };
}

function causeOf(row, source, latest, later) {
  if (source.epoch !== latest.epoch) return 'reboot';
  if (later && row.observation?.reboot) return 'reboot';
  return null;
}

function firstStableRead(record) {
  const frame = record.observation;
  if (!frame) return null;
  const anchor = frame.bus.findIndex(entry => entry.type === 'send');
  const available = frame.bus.slice(0, anchor >= 0 ? anchor : frame.bus.length);
  return {
    lastInputs: available.map((activity, index) => ({ ...activity, index }))
      .filter(activity => ['read', 'fetch', 'mark'].includes(activity.type)),
    firstSendIndex: anchor >= 0 ? anchor : null,
  };
}

function confirmedAt(record, id) {
  const screen = record.screens?.find(item => item.id === id);
  if (!screen || !record.observation || record.observation.fault) return false;
  if (screen.focus !== 'confirmed') return false;
  return screen.observed.status === record.expectation.status
    && screen.observed.revision === record.expectation.revision;
}

export function localConfirmation(report, id) {
  const ids = report.scenario.screens ?? (report.records[0]?.screens ?? []).map(screen => screen.id);
  need(ids.includes(id), 'CONFIRM_SCREEN', '凭证未记录该屏幕', id);
  const points = [];
  let since = null;
  let lastSeen = null;
  for (const record of report.records) {
    const confirmed = confirmedAt(record, id);
    if (confirmed) {
      if (since === null) since = { tick: record.tick, index: record.index };
      lastSeen = { tick: record.tick, index: record.index };
    } else if (since !== null) {
      points.push({ from: since.tick, fromIndex: since.index, to: lastSeen.tick, toIndex: lastSeen.index });
      since = null;
    }
  }
  if (since !== null) {
    points.push({ from: since.tick, fromIndex: since.index, to: null, toIndex: null });
  }
  const current = report.records.findLast(record => confirmedAt(record, id)) ?? null;
  const openWindow = points.at(-1);
  const atEnd = current !== null && openWindow?.to === null;
  return {
    report: report.digest,
    screen: id,
    confirmed: atEnd,
    asOf: atEnd ? { tick: current.tick, index: current.index } : null,
    // A locally confirmed position is real even while the rest of the region is not.
    localOnly: atEnd && !jointConfirmation(report).confirmed,
    windows: points,
    screens: ids,
  };
}

export function jointConfirmation(report) {
  const ids = report.scenario.screens ?? (report.records[0]?.screens ?? []).map(screen => screen.id);
  const points = [];
  let since = null;
  let lastSeen = null;
  for (const record of report.records) {
    const observed = record.observation && !record.observation.fault;
    const all = observed && ids.every(id => confirmedAt(record, id));
    if (all) {
      if (since === null) since = { tick: record.tick, index: record.index };
      lastSeen = { tick: record.tick, index: record.index };
    } else if (since !== null) {
      points.push({ from: since.tick, fromIndex: since.index, to: lastSeen.tick, toIndex: lastSeen.index });
      since = null;
    }
  }
  if (since !== null) {
    points.push({ from: since.tick, fromIndex: since.index, to: null, toIndex: null });
  }
  return {
    report: report.digest,
    screens: ids,
    confirmed: points.length > 0 && points.at(-1).to === null,
    asOf: points.length && points.at(-1).to === null ? { tick: points.at(-1).from, index: points.at(-1).fromIndex } : null,
    earliest: points.length ? { tick: points[0].from, index: points[0].fromIndex } : null,
    windows: points,
  };
}

export function locate(report, tick, radius = 1, id) {
  assertRange(tick, tick);
  need(Number.isInteger(radius) && radius >= 0 && radius <= 12, 'TIMELINE_RANGE', '前后观察范围超出限制');
  const row = report.records.find(record => record.tick === tick);
  need(row, 'TIMELINE_TICK', '当前凭证未记录该时刻', tick);
  if (id !== undefined) {
    need(row.screens?.some(screen => screen.id === id), 'CONFIRM_SCREEN', '凭证未记录该屏幕', id);
  }
  const windowStart = Math.max(0, row.index - radius);
  const windowEnd = Math.min(report.records.length, row.index + radius + 1);
  let stateChanged = null;
  for (let i = row.index - 1; i >= 0; i -= 1) {
    const previous = report.records[i];
    if (previous.observed?.status !== row.observed?.status || previous.observed?.revision !== row.observed?.revision) {
      stateChanged = previous.tick;
      break;
    }
  }
  return {
    report: report.digest,
    selected: row,
    screens: (row.screens ?? []).map(screen => ({
      id: screen.id,
      focus: screen.focus,
      observed: screen.observed,
      attempted: screen.attempted,
      acknowledgement: screen.acknowledgement,
      generation: screen.generation,
      requestPath: explainPending({ ...screen, index: row.index }, report.records, row.screens.length > 1 ? screen.id : id),
    })),
    context: report.records.slice(windowStart, windowEnd).map(summary),
    lastDifferentScreen: stateChanged,
    requestPath: explainPending(row, report.records, id),
    inputEvidence: firstStableRead(row),
  };
}
