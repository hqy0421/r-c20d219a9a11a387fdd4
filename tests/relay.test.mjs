import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { serve } from '../scripts/serve.mjs';
import { Workbench } from '../desk/workbench.js';
import { parseWindows, runWorksheet } from '../desk/worksheet.js';
import { referenceReview } from '../desk/review.js';
import { RunHistory } from '../evidence/history.js';
import { chooseRoute } from '../schedule/router.js';
import { RELAY_ROUTE, relayGateRoute, relaySplit } from '../schedule/relay.js';
import { routeLabel } from '../ui/results.js';

let server;
before(async () => { server = await serve(); });
after(async () => { await server.close(); });

function createBench(options = {}) {
  return Workbench.open({
    origin: server.url,
    fetcher: path => fetch(server.url + path),
    importer: path => import(new URL('../runtime/' + path.split('/').at(-1), import.meta.url)),
    ...options
  });
}

async function waitFor(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await pause(10);
  }
  throw new Error('Condition was not reached before timeout', { cause: last });
}

const longInput = { kernel: 'dot', shape: 'harmonic', points: 8192, seed: 17 };

test('relay split divides the block stream into two disjoint tile-aligned ranges', () => {
  const split = relaySplit(8192, 512);
  assert.deepEqual({
    blocks: split.blocks, firstBlocks: split.firstBlocks,
    secondBlocks: split.secondBlocks, boundary: split.boundary
  }, { blocks: 16, firstBlocks: 8, secondBlocks: 8, boundary: 4096 });
  assert.equal(split.first.offsetStart, 0);
  assert.equal(split.first.offsetEnd, split.boundary);
  assert.equal(split.second.offsetStart, split.boundary);
  assert.equal(split.second.offsetEnd, 8192);
  assert.equal(split.first.points + split.second.points, 8192);

  const offset = relaySplit(1893, 512);
  assert.equal(offset.boundary, 1024);
  assert.equal(offset.first.points + offset.second.points, 1893);

  assert.equal(relaySplit(1, 512), null);
  assert.equal(relaySplit(512, 512), null);
  assert.equal(relaySplit(513, 512).boundary, 512);
  assert.equal(relayGateRoute('ready'), 'native');
  for (const state of ['cold', 'loading', 'failed']) {
    assert.equal(relayGateRoute(state), 'compat');
  }
  assert.throws(() => relaySplit(0, 512), /positive integer/);
  assert.throws(() => relaySplit(100, 0), /positive integer/);
});

test('relay mode is a routable decision but requires the compatible first range', async () => {
  const bench = await createBench();
  const kernel = bench.catalog.get('dot');
  const decision = chooseRoute({
    kernel, mode: RELAY_ROUTE, points: 8192, caps: bench.caps,
    state: { native: 'cold', compat: 'cold' }, history: bench.history
  });
  assert.equal(decision.route, RELAY_ROUTE);
  assert.equal(decision.reason, 'relay-trial');

  const compatlessKernel = { ...kernel, compat: null };
  assert.throws(() => chooseRoute({
    kernel: compatlessKernel, mode: RELAY_ROUTE, points: 8192, caps: bench.caps,
    state: {}, history: bench.history
  }), /compatible path is required/);

  await assert.rejects(bench.execute({ ...longInput, mode: 'bogus' }), /Unknown routing mode/);
});

test('switched relay computes the whole window exactly like a single-engine run and counts the junction once', async () => {
  const bench = await createBench();
  await bench.prepare('dot'); // native is already bound, so the gate hands range two to native

  const relay = await bench.execute({ ...longInput, mode: RELAY_ROUTE });
  assert.equal(relay.route, RELAY_ROUTE);
  assert.equal(relay.decision, 'relay-trial');
  assert.equal(relay.relay.switched, true);
  assert.equal(relay.relay.reason, 'native-ready-before-range-two');
  assert.deepEqual(relay.relay.segments.map(segment => segment.route), ['compat', 'native']);

  // The two ranges are a partition: every sample belongs to exactly one range.
  const [first, second] = relay.relay.segments;
  assert.equal(first.offsetStart, 0);
  assert.equal(first.offsetEnd, relay.relay.boundary);
  assert.equal(second.offsetStart, relay.relay.boundary);
  assert.equal(second.offsetEnd, relay.length);
  assert.equal(first.points + second.points, relay.points);
  assert.equal(first.blocks + second.blocks, relay.blocks);
  assert.equal(relay.blocks, Math.ceil(relay.points / bench.catalog.get('dot').tile));
  assert.equal(relay.relay.junction.offset, relay.relay.boundary);
  assert.equal(relay.relay.junction.sample, relay.start + relay.relay.boundary);
  assert.equal(relay.relay.junction.countedOnce, true);

  // The carry handoff preserves the numeric contract bit-for-bit.
  const fullNative = await bench.execute({ ...longInput, mode: 'native' });
  const fullCompat = await bench.execute({ ...longInput, mode: 'compat' });
  assert.equal(relay.value, fullNative.value);
  assert.equal(relay.value, fullCompat.value);

  const review = referenceReview(bench, relay.trace.id);
  assert.equal(review.assessment.first.matches, true);
  assert.equal(review.assessment.final.matches, true);

  // The trace keeps the overlapping preparation story and the gate markers.
  assert.ok(relay.trace.phases.filter(phase => phase.stage === 'compute').length === 2);
  assert.ok(relay.trace.events.some(event => event.name === 'first-block' && event.detail === 'compat'));
  assert.ok(relay.trace.events.some(event => event.name === 'relay-gate' && event.detail.startsWith('native:')));
  assert.ok(relay.trace.events.some(event => event.name === 'relay-handoff' && event.detail.startsWith('native:')));

  // The mixed record stays viewable in history and survives session export.
  assert.equal(bench.history.get(relay.trace.id).route, RELAY_ROUTE);
  assert.equal(bench.history.relaySamples('dot').map(row => row.trace.id).includes(relay.trace.id), true);
  const exported = bench.exportSession();
  assert.ok(exported.runs.some(row => row.trace.id === relay.trace.id && row.relay.switched === true));

  // ...but it is never a pure native or pure compatible cost sample.
  assert.equal(bench.history.samples('dot', 'native').some(row => row.trace.id === relay.trace.id), false);
  assert.equal(bench.history.samples('dot', 'compat').some(row => row.trace.id === relay.trace.id), false);
  assert.equal(bench.history.list({ route: 'native' }).some(row => row.trace.id === relay.trace.id), false);
  assert.equal(bench.history.list({ route: 'compat' }).some(row => row.trace.id === relay.trace.id), false);
});

test('a native binding that becomes ready while the compatible first range loads is caught at the gate', async () => {
  let releaseCompat;
  const compatGate = new Promise(resolve => { releaseCompat = resolve; });
  const bench = await createBench({
    importer: async path => {
      if (path.endsWith('/compat/dot.js')) await compatGate;
      return import(new URL('../runtime/' + path.split('/').at(-1), import.meta.url));
    }
  });

  const runPromise = bench.relay(longInput);
  await waitFor(() => bench.inspect('dot').native === 'ready');
  releaseCompat();

  const relay = await runPromise;
  assert.equal(relay.relay.switched, true);
  assert.equal(relay.relay.segments[0].route, 'compat');
  assert.equal(relay.relay.segments[1].route, 'native');
  assert.equal(bench.inspect('dot').compatCalls, 1);
  assert.equal(bench.inspect('dot').nativeCalls, 1);
  const fullCompat = await bench.execute({ ...longInput, mode: 'compat' });
  assert.equal(relay.value, fullCompat.value);
});

test('native still preparing at the gate leaves both ranges on compat and keeps the background binding', async () => {
  let delayedWasm = false;
  const bench = await createBench({
    fetcher: async path => {
      if (path.endsWith('/assets/dot.wasm') && !delayedWasm) {
        delayedWasm = true;
        await pause(200);
      }
      return fetch(server.url + path);
    }
  });

  const started = Date.now();
  const relay = await bench.execute({ ...longInput, mode: RELAY_ROUTE });
  assert.ok(Date.now() - started >= 190); // the run observes the background prep it started
  assert.equal(relay.relay.switched, false);
  assert.equal(relay.relay.reason, 'native-still-preparing-at-gate');
  assert.deepEqual(relay.relay.segments.map(segment => segment.route), ['compat', 'compat']);
  assert.equal(relay.relay.gate.state, 'loading');
  assert.equal(relay.relay.nativePreparation.status, 'ready');
  assert.equal(bench.inspect('dot').native, 'ready');
  assert.equal(bench.inspect('dot').compatCalls, 1);
  assert.equal(bench.inspect('dot').nativeCalls, 0);

  const fullCompat = await bench.execute({ ...longInput, mode: 'compat' });
  assert.equal(relay.value, fullCompat.value);
  const review = referenceReview(bench, relay.trace.id);
  assert.equal(review.assessment.final.matches, true);
});

test('a failed background native preparation does not fail the relay and stays observable', async () => {
  const bench = await createBench({
    fetcher: async path => path.endsWith('.wasm')
      ? new Response(null, { status: 503 })
      : fetch(server.url + path)
  });
  const relay = await bench.execute({ kernel: 'peak', points: 8192, mode: RELAY_ROUTE });
  assert.equal(relay.trace.outcome, 'ok');
  assert.equal(relay.relay.switched, false);
  assert.equal(relay.relay.nativePreparation.status, 'failed');
  assert.ok(relay.trace.phases.some(phase => phase.stage === 'wasm-resource' && phase.status === 'error'));
  assert.equal(bench.inspect('peak').native, 'failed');
  const review = referenceReview(bench, relay.trace.id);
  assert.equal(review.assessment.first.matches, true);
  assert.equal(review.assessment.final.matches, true);
});

for (const id of ['dot', 'residual', 'peak']) {
  test(id + ' relay agrees exactly with both engines on an offset partial-tile window', async () => {
    const bench = await createBench();
    const input = { kernel: id, shape: 'chirp', points: 3200, start: 731, end: 2624, seed: 77 };
    await bench.prepare(id);
    const relay = await bench.execute({ ...input, mode: RELAY_ROUTE });
    assert.equal(relay.relay.switched, true);
    const native = await bench.execute({ ...input, mode: 'native' });
    const compat = await bench.execute({ ...input, mode: 'compat' });
    assert.equal(relay.value, native.value);
    assert.equal(relay.value, compat.value);
    assert.equal(relay.points, 1893);
    assert.equal(relay.blocks, Math.ceil(1893 / bench.catalog.get(id).tile));
  });
}

test('worksheet rows can request the relay mode and the scalar review accepts the result', async () => {
  const bench = await createBench();
  const rows = parseWindows('Relay sweep, dot, 0, 8192, relay');
  assert.equal(rows[0].mode, RELAY_ROUTE);
  const sheet = await runWorksheet(bench, { wave: { points: 8192 }, rows }, () => {});
  assert.equal(sheet.summary.completed, 1);
  assert.equal(sheet.rows[0].error, null);
  assert.equal(sheet.rows[0].run.route, RELAY_ROUTE);
  assert.ok(sheet.rows[0].run.relay.segments.length >= 1);
  assert.equal(sheet.summary.groups[0].route, RELAY_ROUTE);
});

test('history estimates ignore relay rows even when a mixed record is stored', () => {
  const history = new RunHistory();
  history.append({
    trace: { id: 'run-0001', operation: 'execute', outcome: 'ok', ms: 100, phases: [{ stage: 'compute', ms: 40 }] },
    kernel: 'dot', route: RELAY_ROUTE, points: 8192, value: 1, wasReady: false,
    relay: { switched: true }
  });
  history.append({
    trace: { id: 'run-0002', operation: 'execute', outcome: 'ok', ms: 120, phases: [{ stage: 'compute', ms: 80 }] },
    kernel: 'dot', route: 'native', points: 8192, value: 2, wasReady: false
  });
  assert.equal(history.samples('dot', 'native').length, 1);
  assert.equal(history.samples('dot', 'compat').length, 0);
  assert.equal(history.relaySamples('dot').length, 1);
  assert.equal(history.estimate('dot', 'native', false, 8192), 120);
  assert.equal(history.estimate('dot', 'compat', false, 8192), null);
});

test('relay route labels distinguish switched and compat-only records', () => {
  assert.equal(routeLabel({ route: 'native' }), 'native');
  assert.equal(routeLabel({ route: 'compat' }), 'compat');
  assert.equal(routeLabel({ route: RELAY_ROUTE, relay: { switched: true } }), 'relay · compat → native');
  assert.equal(routeLabel({ route: RELAY_ROUTE, relay: { switched: false } }), 'relay · compat');
});
