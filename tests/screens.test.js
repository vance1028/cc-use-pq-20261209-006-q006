import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demonstration, firmware, night, scene, splitDemonstration, splitScene } from '../fixtures/firmware.js';
import { parseImage } from '../image/wasm.js';
import { normalizeScenario, STATUS } from '../bench/scenario.js';
import { operate } from '../bench/run.js';
import { inspectRun } from '../inspection/observations.js';
import { contrastReports } from '../inspection/contrast.js';
import { handover } from '../inspection/handover.js';
import { jointConfirmation, localConfirmation, locate, viewTimeline } from '../inspection/timeline.js';

async function run(mode, body) {
  const image = parseImage(firmware(mode));
  const scenario = normalizeScenario(body);
  return inspectRun(image, scenario, await operate(image, scenario));
}

function screenAt(record, id) {
  return record.screens.find(screen => screen.id === id);
}

test('两块屏各自保留请求与应答，确认只覆盖实际处理过该请求的位置', async () => {
  const report = await run('retained', splitDemonstration);
  assert.deepEqual(report.scenario.screens, ['entrance', 'rental']);

  const split = report.records.find(row => row.tick === 5);
  assert.equal(screenAt(split, 'entrance').observed.status, STATUS.night);
  assert.equal(screenAt(split, 'rental').observed.status, STATUS.unknown);

  const entrance = report.records.find(row => row.tick === 7);
  assert.equal(entrance.focus, 'waiting-screen');
  assert.equal(screenAt(entrance, 'entrance').focus, 'confirmed');
  assert.equal(screenAt(entrance, 'rental').focus, 'waiting-screen');
  assert.equal(screenAt(entrance, 'rental').acknowledgement.kind, 'none');

  const late = report.records.find(row => row.tick === 9);
  assert.equal(screenAt(late, 'rental').acknowledgement.kind, 'late-applied');
  assert.equal(screenAt(late, 'rental').observed.revision, 7);
  assert.equal(screenAt(late, 'rental').observed.status, STATUS.night);
  assert.equal(late.focus, 'waiting-screen');
});

test('局部确认可独立查询，两屏共同确认的最早窗口在第二次显示之后', async () => {
  const report = await run('retained', splitDemonstration);
  const entrance = localConfirmation(report, 'entrance');
  assert.equal(entrance.confirmed, true);
  assert.deepEqual(entrance.windows, [{ from: 7, fromIndex: 3, to: null, toIndex: null }]);
  const rental = localConfirmation(report, 'rental');
  assert.equal(rental.confirmed, true);
  assert.deepEqual(rental.windows, [{ from: 12, fromIndex: 7, to: null, toIndex: null }]);
  const joint = jointConfirmation(report);
  assert.deepEqual(joint.screens, ['entrance', 'rental']);
  assert.deepEqual(joint.earliest, { tick: 12, index: 7 });
  assert.deepEqual(joint.windows, [{ from: 12, fromIndex: 7, to: null, toIndex: null }]);
  assert.throws(() => localConfirmation(report, 'missing'), { code: 'CONFIRM_SCREEN' });

  // Before the rental panel answers, the region is not jointly confirmed even though
  // the entrance is already locally confirmed.
  const partial = await run('retained', splitScene('two-panels-partial', splitDemonstration.frames.slice(0, 5)));
  assert.equal(localConfirmation(partial, 'entrance').confirmed, true);
  assert.equal(localConfirmation(partial, 'entrance').localOnly, true);
  assert.equal(jointConfirmation(partial).confirmed, false);
});

test('迟到回执在换装后不能证明新屏已更新', async () => {
  const report = await run('retained', splitScene('replacement', [
    { tick: 1, bulletin: night(7, 20) },
    { tick: 3, screens: [] },
    { tick: 5, screens: [{ id: 'entrance', replace: true, ack: 'current' }, { id: 'rental', ack: 'previous' }] },
    { tick: 6, screens: [{ id: 'entrance', ack: 'previous', late: true }, { id: 'rental', ack: 'none' }] },
    { tick: 7, screens: [{ id: 'entrance' }, { id: 'rental', ack: 'none' }] },
  ]));
  const swapped = report.records.find(row => row.tick === 5);
  const entrance = screenAt(swapped, 'entrance');
  assert.equal(entrance.generation, 1);
  assert.equal(entrance.replaced, true);
  assert.equal(entrance.focus, 'confirmed');
  assert.ok(entrance.notes.some(note => note.code === 'device-replaced'));
  assert.deepEqual(entrance.pending, []);

  const late = report.records.find(row => row.tick === 6);
  const stale = screenAt(late, 'entrance');
  assert.equal(stale.acknowledgement.kind, 'late-old-device');
  assert.equal(stale.focus, 'stale-device');
  assert.equal(report.summary.firstStaleDevice, 6);
  assert.equal(stale.generation, 1);

  // The stale receipt must not move the replacement display or credit it with the old request.
  assert.equal(stale.observed.request, 3);
  assert.equal(stale.attempted.request, 4);
  assert.equal(stale.observed.revision, 7);
  assert.deepEqual(localConfirmation(report, 'entrance').windows, [
    { from: 5, fromIndex: 2, to: 5, toIndex: 2 }, { from: 7, fromIndex: 4, to: null, toIndex: null },
  ]);

  // The other location's identity is unchanged and its queue is untouched by the swap.
  const rental = report.records.find(row => row.tick === 6);
  assert.equal(screenAt(rental, 'rental').generation, 0);
  assert.equal(screenAt(rental, 'rental').acknowledgement.kind, 'none');
});

test('旧设备的迟到回执在新设备同版号时也不得记为已更新', async () => {
  const report = await run('retained', splitScene('same-revision', [
    { tick: 1, bulletin: night(7, 20) },
    { tick: 3, screens: [] },
    { tick: 5, screens: [{ id: 'entrance', replace: true, ack: 'current' }, { id: 'rental', ack: 'previous' }] },
    { tick: 6, screens: [{ id: 'entrance', ack: 'previous', late: true }, { id: 'rental', ack: 'none' }] },
  ]));
  const late = report.records.find(row => row.tick === 6);
  const entrance = screenAt(late, 'entrance');
  assert.equal(entrance.acknowledgement.kind, 'late-old-device');
  assert.equal(entrance.generation, 1);
  assert.deepEqual(entrance.pending, [entrance.attempted.request]);
  assert.equal(entrance.observed.revision, 7);
  // The rejected receipt is not a rejection on this unit's queue.
  assert.equal(entrance.focus, 'stale-device');
});

test('区域级结果在未共享的地点分栏，交接任务按位置给出边界', async () => {
  const report = await run('retained', splitDemonstration);
  assert.ok(report.summary.counts['waiting-screen'] > 0);
  assert.equal(report.summary.screens.entrance.confirmed, 6);
  assert.equal(report.summary.screens.rental.confirmed, 2);
  const shift = handover(report);
  assert.deepEqual(shift.screens, ['entrance', 'rental']);
  const region = shift.periods.find(period => period.start === 7);
  assert.equal(region.state, 'split');
  assert.deepEqual(region.screens.map(screen => [screen.id, screen.state]), [
    ['entrance', 'matched'], ['rental', 'pending-hardware'],
  ]);
  // The entrance's own open task from the closure request closes at the first matched frame,
  // so it is no longer pending when the new shift arrives.
  const entranceTask = shift.tasks.find(task => task.screen === 'entrance' && task.startsAt === 5);
  assert.deepEqual(entranceTask.evidenceBoundary, { tick: 7, evidence: 'matched-frame' });
  assert.equal(shift.tasks.some(task => task.screen === 'entrance' && task.startsAt === 7), false);
  const rentalTask = shift.tasks.find(task => task.screen === 'rental' && task.startsAt === 7);
  assert.deepEqual(rentalTask.evidenceBoundary, { tick: 12, evidence: 'matched-frame' });
  assert.ok(shift.tasks.every(task => task.screen !== undefined));

  // The final period is matched for both locations, so the region matches too.
  assert.equal(shift.periods.at(-1).state, 'matched');
  assert.equal(shift.periods.at(-1).start, 12);
});

test('时间线与定位按请求展开每个屏幕的独立结局', async () => {
  const report = await run('retained', splitDemonstration);
  const early = locate(report, 4);
  assert.deepEqual(early.screens.map(screen => screen.id), ['entrance', 'rental']);
  assert.deepEqual(early.screens.map(screen => screen.acknowledgement.kind), ['none', 'none']);
  const requested = locate(report, 7);
  assert.deepEqual(requested.screens.map(screen => screen.focus), ['confirmed', 'waiting-screen']);
  assert.deepEqual(requested.screens.map(screen => screen.requestPath.evidence), [
    [{ tick: 7, outcome: 'applied' }], [{ tick: 12, outcome: 'superseded' }],
  ]);
  const rows = viewTimeline(report, { start: 7, end: 7, details: true });
  assert.equal(rows.rows[0].screens.length, 2);
  assert.equal(rows.rows[0].screens[0].acknowledgement.kind, 'applied');
  assert.equal(rows.rows[0].screens[1].acknowledgement.kind, 'none');
});

test('两屏报告比较同时给出区域与各位置的显示回归', async () => {
  const [baseline, candidate] = await Promise.all([
    run('retained', splitDemonstration),
    run('retained', splitDemonstration),
  ]);
  const same = contrastReports(baseline, candidate);
  assert.equal(same.summary.regressed, 0);
  assert.deepEqual(Object.keys(same.summary.perScreen), ['entrance', 'rental']);
  const slipped = structuredClone(candidate);
  const target = slipped.records[4].screens[0];
  target.observed = { request: null, status: STATUS.unknown, revision: 0 };
  target.focus = 'missing-request';
  const diff = contrastReports(baseline, slipped);
  assert.equal(diff.summary.firstScreenVisible.screen, 'entrance');
  assert.equal(diff.summary.firstScreenVisible.state, 'regressed');
  assert.equal(diff.summary.firstScreenVisible.tick, 8);
  assert.equal(same.changes[4].screens.find(screen => screen.id === 'entrance').state, 'confirmed');
});

test('单屏场景仍沿用同一结构，不声明屏幕时使用隐式面板', async () => {
  const report = await run('retained', demonstration);
  assert.equal(report.scenario.screens, null);
  assert.deepEqual(report.records[0].screens.map(screen => screen.id), ['panel']);
  assert.equal(locate(report, 7).screens[0].focus, 'screen-rejected');
  assert.equal(localConfirmation(report, 'panel').confirmed, true);
  assert.equal(jointConfirmation(report).confirmed, true);
  assert.equal(handover(report).screens.length, 1);
});

test('屏幕声明与应答配对在运行前校验', () => {
  assert.throws(
    () => normalizeScenario(splitScene('bad', [{ tick: 1, screens: [{ id: 'ghost' }] }], ['entrance'])),
    { code: 'SCENARIO_SCREEN' },
  );
  assert.throws(
    () => normalizeScenario(splitScene('dup', [{ tick: 1 }], ['entrance', 'entrance'])),
    { code: 'SCENARIO_SCREEN' },
  );
  assert.throws(
    () => normalizeScenario(splitScene('implicit', [{ tick: 1, ack: 'previous' }])),
    { code: 'SCENARIO_ACK' },
  );
  assert.throws(
    () => normalizeScenario(splitScene('overlap', [{ tick: 1, screens: [{ id: 'entrance' }, { id: 'entrance' }] }])),
    { code: 'SCENARIO_SCREEN' },
  );
  const implicit = normalizeScenario(scene('implicit-only', [{ tick: 1 }]));
  assert.equal(implicit.frames[0].ack, 'current');
});
