# Contributing

Thanks for your interest in the Pactolis Chart Engine.

- Open an issue to report a bug or propose a change. Pull requests are accepted from
  repository collaborators.
- Run `npm run check`, `npm test` and `npm run check:exports` before sending a change, and `npm run test:browser` when it touches rendering, input or the chart runtime. The CI workflows run the same gates on GitHub-hosted runners (on governed Pactolis workstations, tests and checks run only on GitHub-hosted CI runners and are not executed locally; external contributors run them in their own environments).
- The package is not published to npm. Applications install the tarball of a
  [GitHub release](https://github.com/Pactolis/pactolis-chart-engine/releases) by its URL (see the
  README). To try a change in an application before it is released, run `npm pack` here and
  `npm install <path to the .tgz>` there.
- Repository-only contributor documentation lives under `md/`; start from
  [md/INDEX.md](md/INDEX.md).
- Keep the engine free of runtime dependencies, UI frameworks and browser storage.
  Anything the engine needs from its host goes through a port (see the README).
- Adding or removing an entry under `exports` in `package.json` changes the public API;
  say so in the pull request.
- Only contribute code you wrote yourself or that is available under a license
  compatible with Apache-2.0, and say where any third-party code comes from.

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
