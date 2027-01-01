# Changelog

Changes an application can notice, newest first. Versions before 0.28.0 are described on the
[Releases](https://github.com/Pactolis/pactolis-chart-engine/releases) page.

## 0.28.1

### Fixed

- History reconciliation, evicted-cell restoration, and deferred-trade planning ignore `projectionThroughId` when
  `footprintCoverage.status` is `gap`, `degraded`, `error`, or missing, so incomplete responses cannot hide missing
  trades (#866).
- `FootprintSeries.withLateCellTrades` (and replay cell merges) now update `volume`, `delta`, `count`, liquidation
  totals, and `pocPrice` from the late trades folded into restored cells so bar totals match cell totals (#866).
- Late trades held for evicted bars are deduplicated by trade ID (both when held and when restored), preventing double
  counting when a Phase-1 reload replays the same trade with `preserveCells: true` (#866).
- In `chartWorkerRuntime`, consecutive frame errors keep `pendingChanges` and `pendingSurfaces` intact so owed updates
  are drawn once the fault clears, while still retrying automatically only once (#866).
- Malformed `history` envelopes with safe integer `seq` and `generation`, and dropped `history:trade-bars` pages with
  invalid or mismatched bar types, now emit `history:ack` so senders do not stall (#866).
- `engineWorker` and `WorkerPageRealm` validate incoming page state before constructing or updating the realm, so a
  malformed initial `page` command leaves the realm uninitialized instead of breaking later valid `page` and `mount`
  commands (#866).

### Tooling

- Added decrease-only AST-based ratchet checks (`npm run check:ratchets`, `scripts/check-ratchets.mjs`) for
  `TSNonNullExpression` count, `as unknown as` double casts, and per-file line ceilings using `parseAst` from `vite`,
  and wired the gate into CI (#856).

## 0.28.0

### Removed

- `core/model/cellArena` is no longer a package entry point (#863). The engine never used it; an application that
  imports it has to drop the import. This is why the minor version goes up.

### Fixed

- A late trade on a bar whose footprint cells were dropped from memory no longer makes the bar look complete. The cells
  are still loaded back, add up to the bar's volume, and count the late trade once (#857).
- Price labels show every digit of steps such as 0.25, 0.125 and 0.0025 (#860).
- In a worker, a malformed message or a failing handler no longer stops the panel, and a failed history request is
  answered instead of left waiting. The host gets a non-fatal `main:error` (#854).
- One panel that fails to draw no longer stops the frames of the other panels in the same worker (#859).
- A malformed command, or a panel surface that cannot be read, no longer raises an uncaught error in the engine worker;
  the affected panel reports it (#862).
- A chart that fails to open in the engine worker leaves no frame listener behind (#864).

### Documentation

- The README and CONTRIBUTING describe installing from a release tarball; the package is not on npm (#855).
