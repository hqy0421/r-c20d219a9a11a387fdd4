import { KernelCatalog } from '../catalog/manifest.js';
import { engineAvailability, inspectBrowser } from '../catalog/capabilities.js';
import { WaveLibrary, windowOf } from '../signal/wave.js';
import { compareValues } from '../signal/calibration.js';
import { EngineLoader } from '../runtime/loader.js';
import { AssetLibrary } from '../runtime/assets.js';
import { computeRange, computeWindow } from '../runtime/binding.js';
import { CompileLane } from '../schedule/lane.js';
import { canRecover, chooseRoute } from '../schedule/router.js';
import { applyPreparation, planPreparation } from '../schedule/preparation.js';
import { RELAY_ROUTE, relayGateRoute, relaySplit } from '../schedule/relay.js';
import { RunHistory } from '../evidence/history.js';
import { inventoryResources, ResourceLog } from '../evidence/resources.js';
import { Trace } from '../evidence/timeline.js';

export class Workbench {
  constructor(catalog, options = {}) {
    this.catalog = catalog;
    this.clock = options.clock ?? performance;
    this.caps = options.caps ?? inspectBrowser();
    this.waveforms = new WaveLibrary();
    this.history = new RunHistory(options.historyCapacity);
    this.resources = new ResourceLog(this.clock, options.origin ?? location.origin);
    this.assets = new AssetLibrary(options.fetcher, options.importer);
    this.lane = new CompileLane(options.compilerSlots);
    this.loader = new EngineLoader(this.assets, this.lane, options.wasm);
    this.active = new Map();
    // Optional observation seam for the relay readiness gate (used by tests and
    // tooling); production UI leaves it null.
    this.onRelayGate = typeof options.onRelayGate === 'function' ? options.onRelayGate : null;
  }

  static async open(options = {}) {
    return new Workbench(await KernelCatalog.load(options.fetcher), options);
  }

  inspect(id) {
    this.catalog.get(id);
    return this.loader.residency.inspect(id);
  }

  status() {
    return {
      release: this.catalog.release,
      kernels: this.catalog.list().map(kernel => ({
        id: kernel.id,
        availability: engineAvailability(kernel, this.caps),
        ...this.inspect(kernel.id)
      })),
      lane: this.lane.snapshot(),
      assets: this.assets.snapshot(),
      active: [...this.active.values()]
    };
  }

  window(input) {
    const wave = this.waveforms.get(input);
    return windowOf(wave, input.start, input.end);
  }

  trace(operation, kernel) {
    return new Trace(this.history.nextId(), operation, kernel.id, this.clock);
  }

  archive(trace, kernel, outcome, fields, error) {
    const snapshot = trace.finish(outcome, error);
    return this.history.append({
      kernel: kernel.id,
      label: kernel.label,
      unit: kernel.unit,
      trace: snapshot,
      resources: this.resources.forTrace(snapshot, kernel),
      ...fields
    });
  }

  select(kernel, mode, points) {
    return chooseRoute({
      kernel,
      mode,
      points,
      caps: this.caps,
      state: this.inspect(kernel.id),
      history: this.history
    });
  }

  async execute(input) {
    const kernel = this.catalog.get(input.kernel);
    const mode = input.mode ?? 'auto';
    const window = this.window(input);
    const trace = this.trace(input.operation ?? 'execute', kernel);
    const row = {
      points: window.length,
      wave: window.wave.spec,
      start: window.start,
      end: window.end,
      mode,
      route: null,
      decision: null,
      wasReady: false,
      recovery: null
    };
    this.active.set(trace.id, { id: trace.id, type: 'compute', kernel: kernel.id });
    try {
      const decision = this.select(kernel, mode, window.length);
      row.route = decision.route;
      row.decision = decision.reason;
      row.candidates = decision.candidates;
      row.wasReady = this.inspect(kernel.id)[row.route] === 'ready';
      if (decision.route === RELAY_ROUTE) {
        return await this.runRelayTrial({ kernel, frame: window, trace, row, decision });
      }
      let binding;
      try {
        binding = await this.loader.acquire(kernel, row.route, trace);
      } catch (error) {
        if (!canRecover(mode, row.route, decision.availability)) throw error;
        row.recovery = { from: row.route, error: error.message };
        row.route = 'compat';
        row.wasReady = this.inspect(kernel.id).compat === 'ready';
        trace.mark('compat-recovery', error.message);
        binding = await this.loader.acquire(kernel, row.route, trace);
      }
      const result = trace.measureSync('compute', () => computeWindow(binding, window, trace), row.route);
      this.loader.residency.used(kernel.id, row.route);
      return this.archive(trace, kernel, 'ok', {
        ...row,
        ...result,
        lot: binding.calibration.lot,
        calibration: binding.calibration,
        tolerance: {
          absoluteTolerance: binding.calibration.absoluteTolerance,
          relativeTolerance: binding.calibration.relativeTolerance
        }
      });
    } catch (error) {
      this.archive(trace, kernel, 'failed', row, error);
      throw error;
    } finally {
      this.active.delete(trace.id);
    }
  }

  // Explicit relay-trial entry point: the same flow as execute({ mode: 'relay' }).
  relay(input) {
    return this.execute({ ...input, mode: RELAY_ROUTE });
  }

  executeRelay(input) {
    return this.relay(input);
  }

  async runRelayTrial({ kernel, frame, trace, row, decision }) {
    const availability = decision.candidates ?? engineAvailability(kernel, this.caps);
    const split = relaySplit(frame.length, kernel.tile);
    const nativeReadyAtStart = this.inspect(kernel.id).native === 'ready';
    // `wasReady` describes the initial native binding state; the gate outcome
    // is recorded separately on the relay descriptor.
    row.wasReady = nativeReadyAtStart;

    // Start native preparation immediately and keep its settlement handle so
    // its phases (download/queue/compile/instantiate) overlap the compatible
    // load and the first range. The handle never rejects.
    const nativeSettlement = availability.native
      ? this.loader.acquire(kernel, 'native', trace).then(
        binding => ({ ok: true, binding }),
        error => ({ ok: false, error: relayErrorMessage(error) })
      )
      : Promise.resolve({ ok: false, skipped: true, reason: 'native-unavailable' });
    let nativeOutcome = null;
    const awaitNative = async () => {
      if (!nativeOutcome) nativeOutcome = await nativeSettlement;
      return nativeOutcome;
    };

    try {
      // The first range is real compatible computation and starts without
      // waiting for native preparation.
      const compatBinding = await this.loader.acquire(kernel, 'compat', trace);

      if (!split) {
        const first = trace.measureSync(
          'compute',
          () => computeWindow(compatBinding, frame, trace),
          'compat:relay-single'
        );
        this.loader.residency.used(kernel.id, 'compat');
        const outcome = await awaitNative();
        const relay = {
          mode: RELAY_ROUTE,
          switched: false,
          reason: 'single-block-window',
          boundary: null,
          junction: null,
          split: null,
          gate: { state: null, route: 'compat', chosen: 'compat' },
          segments: [relaySegmentRecord(1, 'compat', {
            offsetStart: 0, offsetEnd: frame.length, points: frame.length
          }, frame.start, first)],
          nativePreparation: relayNativeSummary(availability.native, outcome)
        };
        return this.archive(trace, kernel, 'ok', {
          ...row,
          ...relayResultShape(first),
          relay,
          lot: compatBinding.calibration.lot,
          calibration: compatBinding.calibration,
          tolerance: relayTolerance(compatBinding.calibration)
        });
      }

      const firstResult = trace.measureSync(
        'compute',
        () => computeRange(
          compatBinding, frame,
          split.first.offsetStart, split.first.offsetEnd,
          0, trace, 'compat', { markFirstBlock: true }
        ),
        'compat:relay-range-1'
      );
      this.loader.residency.used(kernel.id, 'compat');
      const segments = [relaySegmentRecord(1, 'compat', split.first, frame.start, firstResult)];

      // Single readiness probe at the junction, immediately before range two.
      // The gate never waits: a still-loading native binding loses the handoff.
      const gateState = this.inspect(kernel.id).native;
      const gateRoute = relayGateRoute(gateState);
      trace.mark('relay-gate', gateRoute + ':' + gateState);
      if (this.onRelayGate) {
        this.onRelayGate({
          traceId: trace.id, kernel: kernel.id, boundary: split.boundary,
          state: gateState, route: gateRoute
        });
      }

      let secondRoute = gateRoute;
      let secondBinding;
      if (secondRoute === 'native') {
        const outcome = await awaitNative();
        if (outcome.ok) {
          secondBinding = outcome.binding;
        } else {
          // Defensive: residency only reports ready on success, but never let a
          // settlement surprise turn a correct window into a failure.
          secondRoute = 'compat';
          secondBinding = compatBinding;
        }
      } else {
        secondBinding = compatBinding;
      }

      trace.mark('relay-handoff', secondRoute + ':' + split.boundary);
      const secondResult = trace.measureSync(
        'compute',
        () => computeRange(
          secondBinding, frame,
          split.second.offsetStart, split.second.offsetEnd,
          firstResult.value, trace, secondRoute, { markFirstBlock: false }
        ),
        secondRoute + ':relay-range-2'
      );
      // One usage count per engine per relay operation: compat already counted
      // for range one; range two only adds a count when native takes the handoff
      // (or when the second range somehow uses a different non-compat route).
      if (secondRoute !== 'compat') this.loader.residency.used(kernel.id, secondRoute);
      segments.push(relaySegmentRecord(2, secondRoute, split.second, frame.start, secondResult));

      // Let the background native preparation finish so every phase on this
      // trace is closed before the record is sealed and archived.
      const outcome = await awaitNative();
      const switched = secondRoute === 'native';
      const reason = switched
        ? 'native-ready-before-range-two'
        : !availability.native
          ? 'native-unavailable'
          : gateState === 'loading'
            ? 'native-still-preparing-at-gate'
            : gateState === 'failed'
              ? 'native-preparation-failed'
              : 'native-not-ready-at-gate';

      const relay = {
        mode: RELAY_ROUTE,
        switched,
        reason,
        boundary: split.boundary,
        junction: {
          offset: split.boundary,
          sample: frame.start + split.boundary,
          // Range one is [0, boundary) and range two is [boundary, length);
          // the junction sample is the first sample of range two and is
          // accumulated exactly once, via the carried accumulator.
          countedOnce: true
        },
        split: {
          tile: split.tile,
          blocks: split.blocks,
          firstBlocks: split.firstBlocks,
          secondBlocks: split.secondBlocks
        },
        gate: { state: gateState, route: gateRoute, chosen: secondRoute },
        segments,
        nativePreparation: relayNativeSummary(availability.native, outcome)
      };

      return this.archive(trace, kernel, 'ok', {
        ...row,
        value: secondResult.value,
        blocks: firstResult.blocks + secondResult.blocks,
        lastCount: secondResult.lastCount,
        firstValue: firstResult.firstValue,
        firstAt: firstResult.firstAt,
        inputMs: firstResult.inputMs + secondResult.inputMs,
        foldMs: firstResult.foldMs + secondResult.foldMs,
        length: frame.length,
        relay,
        lot: compatBinding.calibration.lot,
        calibration: compatBinding.calibration,
        tolerance: relayTolerance(compatBinding.calibration)
      });
    } catch (error) {
      // Do not seal the shared trace while the background native acquisition
      // still has open phases; observe its settlement before rethrowing so
      // execute's failed archive can finish the trace.
      await nativeSettlement.catch(() => {});
      throw error;
    }
  }

  async prepare(id) {
    const kernel = this.catalog.get(id);
    const trace = this.trace('prepare', kernel);
    const row = {
      route: 'native',
      points: 0,
      wasReady: this.inspect(id).native === 'ready'
    };
    this.active.set(trace.id, { id: trace.id, type: 'prepare', kernel: kernel.id });
    try {
      this.select(kernel, 'native', 1);
      const binding = await this.loader.acquire(kernel, 'native', trace);
      return this.archive(trace, kernel, 'ok', { ...row, lot: binding.calibration.lot });
    } catch (error) {
      this.archive(trace, kernel, 'failed', row, error);
      throw error;
    } finally {
      this.active.delete(trace.id);
    }
  }

  previewPreparation(ids, budget) {
    return planPreparation({
      catalog: this.catalog,
      caps: this.caps,
      inspect: id => this.inspect(id),
      ids,
      budget
    });
  }

  prepareBatch(ids, budget) {
    return applyPreparation(this.previewPreparation(ids, budget), id => this.prepare(id));
  }

  async compare(input) {
    const native = await this.execute({ ...input, mode: 'native', operation: 'compare' });
    const compat = await this.execute({ ...input, mode: 'compat', operation: 'compare' });
    return {
      kernel: native.kernel,
      lot: native.lot,
      points: native.points,
      native,
      compat,
      verdict: compareValues(native.value, compat.value, native.tolerance)
    };
  }

  release(id) {
    this.catalog.get(id);
    if ([...this.active.values()].some(action => action.kernel === id)) {
      throw new Error('Wait for active operations on ' + id);
    }
    return this.loader.residency.release(id);
  }

  resourceInventory() {
    return inventoryResources(this.resources.since(0, this.clock.now()), this.catalog);
  }

  exportSession() {
    return this.history.export(this.catalog.release, this.caps);
  }
}

function relayErrorMessage(error) {
  return String(error?.message ?? error);
}

function relayTolerance(calibration) {
  return {
    absoluteTolerance: calibration.absoluteTolerance,
    relativeTolerance: calibration.relativeTolerance
  };
}

// Serializable per-range evidence (never stores a live binding or functions).
function relaySegmentRecord(index, route, range, windowStart, result) {
  return {
    index,
    route,
    offsetStart: range.offsetStart,
    offsetEnd: range.offsetEnd,
    absoluteStart: windowStart + range.offsetStart,
    absoluteEnd: windowStart + range.offsetEnd,
    points: range.points,
    blocks: result.blocks,
    lastCount: result.lastCount,
    value: result.value,
    inputMs: result.inputMs,
    foldMs: result.foldMs
  };
}

function relayResultShape(result) {
  return {
    value: result.value,
    blocks: result.blocks,
    lastCount: result.lastCount,
    firstValue: result.firstValue,
    firstAt: result.firstAt,
    inputMs: result.inputMs,
    foldMs: result.foldMs,
    length: result.length
  };
}

function relayNativeSummary(attempted, outcome) {
  if (!attempted || outcome?.skipped) {
    return { attempted: false, status: 'unavailable', reason: outcome?.reason ?? 'native-unavailable' };
  }
  if (outcome?.ok) return { attempted: true, status: 'ready' };
  return { attempted: true, status: 'failed', error: outcome?.error ?? 'native preparation failed' };
}
