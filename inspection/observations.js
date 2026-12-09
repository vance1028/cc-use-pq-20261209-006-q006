import { identity, need } from '../lib/proof.js';
import { PORT, STATUS } from '../bench/scenario.js';
import { expectations } from './expectation.js';

const MAX_EXPLANATIONS = 12;
export const IMPLICIT_SCREEN = 'panel';
const SEVERITY = ['wrong-request', 'stale-device', 'waiting-screen', 'screen-rejected', 'missing-request'];

function matches(left, right) {
  return left?.status === right.status && left?.revision === right.revision;
}

function screenIds(scenario) {
  return scenario.screens ?? [IMPLICIT_SCREEN];
}

function focusOfScreen(view, rule, fault) {
  if (fault) return 'execution-fault';
  // A stale receipt from a removed device is reported even when the new screen happens
  // to show the right notice; what it proves is the device, not the display.
  if (view.acknowledgement?.kind === 'late-old-device') return 'stale-device';
  if (matches(view.observed, rule)) return 'confirmed';
  if (view.attempted && !matches(view.attempted, rule)) return 'wrong-request';
  if (view.pending.length > 0) return 'waiting-screen';
  if (view.acknowledgement?.kind === 'rejected') return 'screen-rejected';
  return 'missing-request';
}

function regionFocus(screens, fault) {
  if (fault) return 'execution-fault';
  if (screens.length === 0) return 'unobserved';
  if (screens.every(screen => screen.focus === 'confirmed')) return 'confirmed';
  for (const candidate of SEVERITY) {
    if (screens.some(screen => screen.focus === candidate)) return candidate;
  }
  return screens.find(screen => screen.focus !== 'confirmed')?.focus ?? 'unobserved';
}

function baseClues(row, rule, screens) {
  const clues = [];
  if (!row) return null;
  const wasSupposedToDeliver = rule.bulletin.disposition !== 'idle'
    && rule.bulletin.disposition !== 'not-delivered';
  if (row.delivered !== wasSupposedToDeliver) clues.push({ code: 'bench-delivery-diverged' });
  if (row.reboot) clues.push({ code: 'fresh-module-instance', epoch: row.epoch });
  if (!row.radio) clues.push({ code: 'radio-offline' });
  if (rule.manual) {
    const read = row.bus.findIndex(event => event.type === 'read' && event.port === PORT.manual);
    clues.push(read >= 0 ? { code: 'manual-read', activity: read } : { code: 'manual-unread' });
  }
  for (const [activity, event] of row.bus.entries()) {
    if (event.type === 'save' && !event.accepted) {
      clues.push({ code: 'flash-write-refused', slot: event.slot, activity });
    }
    if (clues.length >= MAX_EXPLANATIONS - 3) break;
  }
  for (const screen of screens) {
    for (const event of row.bus) {
      if (event.type === 'send') break;
      if (event.type === 'screen-replaced' && event.screen === screen.id) {
        clues.push({ code: 'device-replaced', screen: screen.id, generation: event.generation });
      }
    }
    if (screen.replaced) {
      clues.push({ code: 'device-replaced', screen: screen.id, generation: screen.generation });
    }
    const kind = screen.acknowledgement?.kind;
    if (kind === 'rejected' || kind === 'stale') {
      clues.push({ code: 'screen-' + kind, request: screen.acknowledgement.request, ...(screen.label ? { screen: screen.id } : {}) });
    }
    if (kind === 'late-old-device') {
      clues.push({ code: 'screen-late-old-device', generation: screen.generation, ...(screen.label ? { screen: screen.id } : {}) });
    }
    if (kind === 'late-applied') {
      clues.push({ code: 'screen-late-applied', request: screen.acknowledgement.request, ...(screen.label ? { screen: screen.id } : {}) });
    }
  }
  if (row.memory.before === null && row.memory.after === null) clues.push({ code: 'memory-not-observed' });
  return clues;
}

function screenNotes(row, rule, screens, screen) {
  const clues = baseClues(row, rule, screens);
  return clues === null ? [{ code: 'no-completed-frame' }] : clues.filter(clue => !clue.screen || clue.screen === screen.id)
    .map(({ screen: _label, ...clue }) => clue)
    .slice(0, MAX_EXPLANATIONS);
}

function frameNotes(row, rule, screens) {
  const clues = baseClues(row, rule, screens);
  if (clues === null) return [{ code: 'no-completed-frame' }];
  return clues.map(({ screen: _label, ...clue }) => clue).slice(0, MAX_EXPLANATIONS);
}

function viewOf(raw, row, rule, label) {
  const view = {
    id: raw.id,
    generation: raw.generation,
    epoch: raw.generation === undefined ? null : row.epoch,
    reboot: !!row.reboot,
    observed: raw.displayAfter,
    attempted: raw.requests.at(-1) ?? null,
    acknowledgement: raw.acknowledged,
    pending: raw.pending,
    pendingItems: raw.pendingItems,
    requests: raw.requests,
    replaced: raw.replaced,
    label,
  };
  view.focus = focusOfScreen(view, rule, row.fault);
  return view;
}

function screensFor(row, rule, ids) {
  if (!row) return ids.map(id => ({
    id, generation: null, epoch: null, reboot: false, observed: null, attempted: null,
    acknowledgement: null, pending: [], pendingItems: [], requests: [], replaced: false,
    focus: 'unobserved', label: ids.length > 1,
  }));
  const label = ids.length > 1;
  return row.screens.map(raw => viewOf(raw, row, rule, label));
}

function difference(before, after) {
  if (!before || !after) return { state: 'not-observed' };
  const a = Buffer.from(before.bytes, 'hex');
  const b = Buffer.from(after.bytes, 'hex');
  need(a.length === b.length && before.offset === after.offset, 'REPORT_MEMORY', '一帧的内存窗口范围变化');
  const changes = [];
  let range;
  let byteCount = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      byteCount += 1;
      if (range?.to === before.offset + i) range.to += 1;
      else {
        range = { from: before.offset + i, to: before.offset + i + 1 };
        changes.push(range);
      }
    }
  }
  return { state: changes.length ? 'changed' : 'stable', byteCount, ranges: changes };
}

function obligationAt(rule, row, index, stop, ids) {
  const screens = screensFor(row, rule, ids);
  const focus = row ? (row.fault ? 'execution-fault' : regionFocus(screens, false)) : 'unobserved';
  const primary = screens[0];
  return {
    index,
    tick: rule.tick,
    expectation: {
      status: rule.status,
      revision: rule.revision,
      reason: rule.reason,
      bulletin: rule.bulletin,
    },
    focus,
    screens: screens.map(screen => ({ ...screen, notes: screenNotes(row, rule, screens, screen) })),
    observed: primary?.observed ?? null,
    attempted: primary?.attempted ?? null,
    notes: frameNotes(row, rule, screens),
    observation: row ? {
      ...row,
      memory: { ...row.memory, delta: difference(row.memory.before, row.memory.after) },
    } : null,
    unavailable: row ? null : stop,
  };
}

function summaryOf(records, ids) {
  const counts = {
    confirmed: 0,
    'wrong-request': 0,
    'stale-device': 0,
    'waiting-screen': 0,
    'screen-rejected': 0,
    'missing-request': 0,
    'execution-fault': 0,
    unobserved: 0,
  };
  const screens = Object.fromEntries(ids.map(id => [id, { ...counts }]));
  let firstUnconfirmed = null;
  let firstUnsafe = null;
  let firstStaleDevice = null;
  let observedMemory = 0;
  for (const record of records) {
    counts[record.focus] += 1;
    for (const screen of record.screens) {
      screens[screen.id][screen.focus] += 1;
      if (firstStaleDevice === null && screen.focus === 'stale-device') firstStaleDevice = record.tick;
      const expected = record.expectation.status;
      const seen = screen.observed?.status;
      if ((expected === STATUS.closed || expected === STATUS.unknown)
        && (seen === STATUS.open || seen === STATUS.night) && firstUnsafe === null
        && screen.focus !== 'execution-fault') {
        firstUnsafe = record.tick;
      }
    }
    if (record.focus !== 'confirmed' && firstUnconfirmed === null) firstUnconfirmed = record.tick;
    if (record.observation?.memory.delta.state && record.observation.memory.delta.state !== 'not-observed') {
      observedMemory += 1;
    }
  }
  return { counts, screens, firstUnconfirmed, firstUnsafe, firstStaleDevice, observedMemory };
}

export function inspectRun(image, scenario, run) {
  need(run.rows.length <= scenario.frames.length, 'REPORT_LENGTH', '现场实测多于输入帧');
  const required = expectations(scenario);
  const ids = screenIds(scenario);
  const records = required.map((rule, index) => {
    const actual = run.rows[index];
    need(!actual || actual.tick === rule.tick, 'REPORT_TICK', '现场帧与输入时刻不匹配');
    return obligationAt(rule, actual, index, run.stop, ids);
  });
  const body = {
    schema: 1,
    scenario: {
      name: scenario.name, station: scenario.station, digest: scenario.digest,
      frameCount: scenario.frames.length, screens: scenario.screens ?? null,
    },
    artifact: { build: image.metadata.build, digest: image.digest, abi: image.metadata.abi, window: image.metadata.window },
    stopped: run.stop,
    summary: summaryOf(records, ids),
    records,
  };
  return { ...body, digest: identity(body) };
}
