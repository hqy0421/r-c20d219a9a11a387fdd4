# WasmColdstart

A local Chromium workbench for the startup of numerical WebAssembly kernels. The build ships three Wasm files, three independent JavaScript compatibility modules, and separate asynchronous calibration tables. The initial page reads the catalog and leaves all numerical engine assets untouched. Worksheet results enter the summary after an independent scalar check of the first block and the full window.

## Windows quick start

Use Node.js 22.13 or later. The npm lockfile contains no external dependencies.

```powershell
npm ci
npm run build
npm test
npm run test:browser
npm start
```

Open http://127.0.0.1:4173 in Chrome or Edge. The Chromium test searches the standard Windows Chrome and Edge installation paths. Set `CHROMIUM_PATH` to a custom executable when needed. To save the measured evidence, use `npm run test:browser -- --out ../author/browser-evidence.json`. The test starts its own loopback server and removes its temporary browser profile.

## Try the workbench

- Compute the default 8,192-point harmonic window with **Native only**. The run should use `dot.wasm` and load the `dot` calibration. The evidence shows resource completion, compiler-slot wait, WebAssembly compilation and instantiation, and first computed block.
- Compute the same window again. The bound instance is reused. Choose **Compatible only** for an independent, lazily loaded JavaScript module. **Compare engines** computes each path and compares their calibrated outputs.
- Choose **Relay trial (compat first, native handoff)** for a long window. The window is split into two contiguous tile-aligned ranges at the half-block boundary. The first range is computed for real with the compatible engine while the native binding is prepared in the background. Immediately before the second range starts the gate probes the native state once: a ready native binding takes the second range (the record shows `relay · compat → native`), otherwise both ranges stay on compat (`relay · compat`). The two ranges are disjoint half-open intervals and the accumulator is the only state carried across the junction, so the junction sample enters the total once and the result is bit-identical to a complete single-engine run of the same window. The mixed record stays in Run evidence (with per-range engine, points, blocks and carry), but its route is `relay` and `RunHistory.samples`/`estimate` never feed it into pure native or pure compatible cost for the next ordinary Automatic choice. Worksheet rows accept `relay` as the engine field too.
- Under **Prepare kernels**, select a native engine and adjust the download budget. The plan reports each kernel's preparation, join, already resident, unavailable, or over-budget decision. Preparation binds the engine without computing a block.
- Run the **Worksheet** with three sample intervals to exercise three engine decisions in order. A row has the format `label, kernel ID, start, exclusive end, engine`. Valid kernel IDs are `dot`, `residual`, and `peak`. Valid engine names are `auto`, `immediate`, `relay`, `native`, and `compat`.
- Use **Repeated startup experiment** to compare retained bindings with bindings released between observations. A release clears the active binding, while the process can still reuse calibration and JavaScript imports. Use a fresh page for a new page session.
- View or download **Run evidence** from the same session. Resource Timing values can be zero at browser resolution. Duration groups can overlap and should not be added to estimate wall time.

## Entry points and numeric contract

The app loads `ui/app.js` after the catalog becomes available. `desk/workbench.js` exposes the same operations used by the interface, including `execute` (with `mode: 'relay'`, or the `relay`/`executeRelay` shortcuts), `compare`, `prepareBatch`, and `release`. `desk/worksheet.js` and `desk/experiment.js` compose these calls. The relay split and gate live in `schedule/relay.js`; `runtime/binding.js` computes an arbitrary half-open range with an incoming accumulator (`computeRange`), which is what hands the carry from the compatible first range to the native second range.

A waveform is reproducible from its shape, sample count and seed. Calculations use half-open windows and apply a gain and bias separately to each channel. The ABI consumes one interleaved block and an incoming accumulator. Paired product computes the sum of products, residual energy computes the sum of squared differences, and peak separation computes maximum absolute difference. Each path carries the accumulator across block boundaries. There are no remote URLs, external API calls or credentials.

The selected trace also contains an interactive wall-time coverage chart. The chart exposes overlapping preparation phases, tracks uninstrumented intervals, and zooms to a selected slice without summing overlapping phase durations. Repeated experiments have a paired comparison for observations collected from identical waveforms and initial binding conditions.

Page resource inventory consolidates the browser entries for each catalog asset, including unrequested chunks, actual transferred bytes, and repeated requests. It is based on the current document and its Resource Timing buffer.
