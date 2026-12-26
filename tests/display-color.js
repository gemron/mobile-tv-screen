'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DisplayColor, outputMatrix } = require('../desktop/display-color');

const wide = [697, 326, 225, 742, 146, 40, 321, 337];
const external = [663, 338, 329, 632, 153, 52, 321, 337];
const pixel = (xy, input) => outputMatrix(xy).map(row => {
  const linear = row.reduce((sum, coeff, i) => sum + coeff * (input[i] / 255) ** 2.2, 0);
  return Math.round(Math.min(1, Math.max(0, linear)) ** (1 / 2.2) * 255);
});

assert.deepEqual(pixel(wide, [190, 137, 113]), [176, 138, 117]);
assert.deepEqual(pixel(external, [190, 137, 113]), [193, 137, 115]);
for (const xy of [wide, external]) {
  for (const v of [0, 16, 128, 235, 255]) {
    assert.ok(pixel(xy, [v, v, v]).every(c => Math.abs(c - v) <= 2));
  }
}
for (const invalid of [undefined, [], Array(8).fill(1), [...wide.slice(0, 6), 1, 1],
  [600, 300, 600, 300, 150, 55, 321, 337], [NaN, ...wide.slice(1)]]) {
  assert.equal(outputMatrix(invalid), null);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobiletv-color-'));
  const profiles = { laptop: wide, monitor: external };
  let query = async () => profiles;
  const applied = [];
  const color = new DisplayColor(dir, () => query(), shaders => {
    applied.push(shaders);
    return { error: 'success' };
  });
  const property = (name, data) => color.onEvent({ event: 'property-change', name, data });
  const screen = name => property('display-names', [name]);
  const gamma = value => property('video-target-params/gamma', value);
  const flush = () => {
    clearTimeout(color.timer);
    return color.apply(color.revision);
  };
  try {
    screen('laptop');
    property('video-target-params/primaries', 'bt.709');
    gamma('bt.1886');
    color.onEvent({ event: 'file-loaded' });
    await flush();
    const laptop = applied.at(-1)[0];
    assert.match(fs.readFileSync(laptop, 'utf8'), /HOOK OUTPUT/);
    await flush();
    assert.equal(applied.length, 1, 'no redundant shader updates');
    screen('monitor');
    await flush();
    const monitor = applied.at(-1)[0];
    assert.ok(monitor && monitor !== laptop);
    assert.equal(await color.setDetail(true), true);
    const [detail] = applied.at(-1);
    assert.match(fs.readFileSync(detail, 'utf8'), /HOOK LUMA/);
    assert.deepEqual(applied.at(-1), [detail, monitor]);
    screen('laptop');
    await flush();
    assert.deepEqual(applied.at(-1), [detail, laptop]);
    color.onEvent({ event: 'end-file' });
    assert.equal(await color.setDetail(false), false, 'ignore controls during transitions');
    color.onEvent({ event: 'file-loaded' });
    await flush();
    assert.deepEqual(applied.at(-1), [detail, laptop], 'restore both effects after changing episodes');
    assert.equal(await color.setDetail(false), true);
    assert.deepEqual(applied.at(-1), [laptop]);
    screen('monitor');
    await flush();
    gamma('pq');
    await flush();
    assert.deepEqual(applied.at(-1), [], 'HDR output skips correction');
    gamma('bt.1886');
    await flush();
    assert.deepEqual(applied.at(-1), [monitor]);
    query = async () => ({});
    await flush();
    assert.deepEqual(applied.at(-1), [], 'unmanaged profile disappeared');
    let release;
    query = () => new Promise(resolve => { release = resolve; });
    const stale = flush();
    query = async () => profiles;
    screen('laptop');
    await flush();
    release(profiles);
    await stale;
    assert.deepEqual(applied.at(-1), [laptop], 'late monitor response ignored');
    const before = applied.length;
    color.onEvent({ event: 'end-file' });
    color.onEvent({ event: 'file-loaded' });
    await flush();
    assert.equal(applied.length, before + 1, 'reapply file-local shader on next video');
    query = async () => { throw new Error('offline'); };
    await flush();
    assert.deepEqual(applied.at(-1), [], 'helper failure resets previous display');
    const manual = new DisplayColor(dir, null, shaders => { applied.push(shaders); });
    manual.onEvent({ event: 'file-loaded' });
    assert.equal(await manual.setDetail(true), true);
    assert.deepEqual(applied.at(-1), [detail], 'works independently of display correction');
    assert.equal(await manual.setDetail(false), true);
    assert.deepEqual(applied.at(-1), []);
    manual.reset();
    console.log('Display color tests passed');
  } finally {
    color.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
