// Relay trial ("接力试算"): a long window is split into two contiguous block
// ranges. The first range is always computed for real with the independent
// compatible engine while the native binding is prepared in the background.
// Immediately before the second range starts the readiness gate is probed once:
// the native engine takes the second range only when its binding is already
// ready. The two ranges are disjoint half-open intervals and the only state
// carried across the junction is the accumulator, so the junction sample is
// entered exactly once and the total equals a single-engine run of the window.

export const RELAY_ROUTE = 'relay';
export const RELAY_REASON = 'relay-trial';

// Splits `length` samples into two non-empty, tile-aligned ranges. The split
// sits after the first half of the window's blocks, so both ranges contain at
// least one whole tile whenever the window spans at least two blocks. Returns
// null when the window does not contain two blocks and a relay has no junction.
export function relaySplit(length, tile) {
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new RangeError('Relay window length must be a positive integer');
  }
  if (!Number.isSafeInteger(tile) || tile < 1) {
    throw new RangeError('Relay tile must be a positive integer');
  }
  const blocks = Math.ceil(length / tile);
  if (blocks < 2) return null;
  const firstBlocks = Math.floor(blocks / 2);
  const secondBlocks = blocks - firstBlocks;
  const boundary = firstBlocks * tile;
  if (boundary <= 0 || boundary >= length) {
    throw new RangeError('Relay split must leave two non-empty ranges');
  }
  return Object.freeze({
    tile,
    blocks,
    firstBlocks,
    secondBlocks,
    // Offset relative to the selected window: the first sample of range two.
    boundary,
    first: Object.freeze({ offsetStart: 0, offsetEnd: boundary, points: boundary }),
    second: Object.freeze({
      offsetStart: boundary,
      offsetEnd: length,
      points: length - boundary
    })
  });
}

// The gate is a single synchronous readiness probe right before range two
// starts. A binding still loading (or failed/cold) means range two stays on the
// compatible engine; the gate never blocks waiting for native preparation.
export function relayGateRoute(nativeState) {
  return nativeState === 'ready' ? 'native' : 'compat';
}

export function relaySwitched(run) {
  return Boolean(run && run.route === RELAY_ROUTE && run.relay?.switched === true);
}

// Human readable engine summary for relay records (the stored route stays the
// quarantine key `relay` and never masquerades as native or compat cost).
export function relayRouteLabel(run) {
  if (!run || run.route !== RELAY_ROUTE) return run?.route ?? '—';
  return run.relay?.switched ? 'relay: compat → native' : 'relay: compat';
}
