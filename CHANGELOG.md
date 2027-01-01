# Changelog

Changes an application can notice, newest first. Versions before 0.28.0 are described on the
[Releases](https://github.com/Pactolis/pactolis-chart-engine/releases) page.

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
