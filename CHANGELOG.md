# Changelog

All notable changes to the **GH Pipeline Status** extension are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-06-26

First Marketplace release.

### Added

- Extension icon and full Marketplace metadata (`repository`, `bugs`, `homepage`).
- `package` / `publish` scripts via `@vscode/vsce`.

### Changed

- Dropped the inappropriate `SCM Providers` category (this extension doesn't
  register the SCM API); listed under `Other`.

## [0.2.0] - 2026-06-26

### Added

- ESLint (type-aware, `no-floating-promises`), Prettier, and a `typecheck`
  script; CI now lints, checks formatting, guards against an empty test run, and
  smoke-tests `vsce package`.
- `dependabot.yml` for npm and GitHub Actions updates.

### Changed

- Tightened `tsconfig` (`noUnusedLocals`, `noUnusedParameters`,
  `noFallthroughCasesInSwitch`) and aligned `@types/node` to the VS Code 1.85
  runtime floor.

## [0.1.0] - 2026-06-26

### Added

- **Multi-workflow aggregation:** the circle reflects the _worst_ status across a
  repo's workflows, so a passing run can't mask a failing sibling. The tooltip
  lists each workflow with an "N of M failing" summary and a click opens the
  failing run.
- **Failure notifications** (`ghPipelineStatus.notifyOnFailure`, default on): a
  toast when a tracked pipeline transitions into failure, naming the workflow.
- `ghPipelineStatus.workflow` setting to track a single workflow.
- Native status-bar styling: codicons + theme colors, a red `errorBackground`
  pill on failure, a spinner while in progress, and `accessibilityInformation`
  for screen readers.

### Changed

- Polling is now self-rescheduling and single-flight (no stacked `gh` calls) and
  pauses while the window is unfocused, catching up when focus returns.

## [0.0.4] - 2026-06-26

### Security

- The hover tooltip is no longer a trusted `MarkdownString`, and all
  `gh`-provided strings (commit titles, branch and workflow names, errors) are
  escaped — closing a command-link injection vector. `openExternal` is gated to
  `https` URLs.

### Fixed

- Stale-render races when switching repos; non-file editors no longer snap the
  tracked repo to the first workspace folder; transient errors recover on the
  next editor switch instead of waiting a full poll interval.

## [0.0.3] - 2026

### Added

- Track the repo of the active file (not the workspace root) and show the tracked
  `owner/repo` in the tooltip.

## [0.0.1] - 2026

- Initial release: a green / red / pending circle in the status bar reflecting
  the latest GitHub Actions run, via the `gh` CLI.

[1.0.0]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v1.0.0
[0.2.0]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v0.2.0
[0.1.0]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v0.1.0
[0.0.4]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v0.0.4
[0.0.3]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v0.0.3
[0.0.1]: https://github.com/SamuelLawrence876/gh-pipeline-status/releases/tag/v0.0.1
