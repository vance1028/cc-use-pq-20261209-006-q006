import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFixtures } from '../fixtures/firmware.js';

const work = await mkdtemp(join(tmpdir(), 'snowline-evening-'));
try {
  await writeFixtures(work);
  const shelf = join(work, 'records');
  const base = join(work, 'retained.wasm');
  const trial = join(work, 'volatile.wasm');
  const scenario = join(work, 'evening.json');
  const call = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/main.js', ...args], { encoding: 'utf8' }));
  const intake = (image) => call('run', '--image', image, '--scenario', scenario, '--shelf', shelf);
  const left = intake(base);
  const right = intake(trial);
  const comparison = call('compare', '--shelf', shelf, '--base', left.receipt.report, '--trial', right.receipt.report);
  assert.equal(comparison.summary.firstEvidence.channel, 'retention');
  assert.deepEqual(comparison.summary.firstVisible, { tick: 6, state: 'regressed' });
  const reboot = call('locate', '--shelf', shelf, '--report', right.receipt.report, '--tick', '5');
  assert.equal(reboot.selected.observation.epoch, 1);
  assert.ok(reboot.selected.notes.some(note => note.code === 'fresh-module-instance'));
  assert.equal(reboot.requestPath.evidence[0].outcome, 'superseded');
  const reject = call('locate', '--shelf', shelf, '--report', left.receipt.report, '--tick', '7');
  assert.equal(reject.selected.focus, 'screen-rejected');
  const receiptFile = join(work, 'receipt.json');
  await writeFile(receiptFile, JSON.stringify(left.receipt));
  const checked = call('verify', '--shelf', shelf, '--report', left.receipt.report, '--receipt', receiptFile,
    '--image', base, '--scenario', scenario);
  assert.equal(checked.checked, 'replay');
  assert.equal(intake(base).reused, true);
  assert.deepEqual(call('list', '--shelf', shelf).reports.sort(), [left.receipt.report, right.receipt.report].sort());

  // Two independent locations: the region-wide verdict stays partial until both answer.
  const splitFile = join(work, 'two-panels.json');
  const split = call('run', '--image', base, '--scenario', splitFile, '--shelf', shelf);
  const entrance = call('confirm', '--shelf', shelf, '--report', split.receipt.report, '--screen', 'entrance');
  const joint = call('confirm', '--shelf', shelf, '--report', split.receipt.report);
  assert.equal(entrance.confirmed, true);
  assert.equal(entrance.localOnly, false);
  assert.deepEqual(entrance.windows, [{ from: 7, fromIndex: 3, to: null, toIndex: null }]);
  assert.deepEqual(joint.earliest, { tick: 12, index: 7 });
  const pending = call('locate', '--shelf', shelf, '--report', split.receipt.report, '--tick', '7');
  assert.deepEqual(pending.screens.map(screen => [screen.id, screen.focus]), [
    ['entrance', 'confirmed'], ['rental', 'waiting-screen'],
  ]);
  assert.equal(split.summary.screens.entrance.confirmed, 6);
  assert.equal(split.summary.screens.rental.confirmed, 2);
  process.stdout.write(JSON.stringify({
    images: [left.receipt.image, right.receipt.image],
    reports: [left.receipt.report, right.receipt.report],
    firstEvidence: comparison.summary.firstEvidence,
    firstVisible: comparison.summary.firstVisible,
    rejected: reject.selected.observation.acknowledgement.kind,
    memoryEvidence: [left.summary.observedMemory, right.summary.observedMemory],
    retainedRecoveredFromReboot: reboot.selected.observation.reboot,
    replayReceipt: checked.checked,
    splitScreens: joint.screens,
    localConfirmation: entrance.windows[0].from,
    jointConfirmation: joint.earliest.tick,
  }) + '\n');
} finally {
  await rm(work, { recursive: true, force: true });
}
