# GH Pipeline Status

A tiny VS Code extension that puts a themed status icon in the status bar based on
your GitHub Actions pipeline status for the repo you have open. The icon follows
your editor theme (it uses codicons, not emoji) and the whole item turns red on
failure.

| Status bar       | Meaning                                                           |
| ---------------- | ----------------------------------------------------------------- |
| 🟢 filled circle | Latest run succeeded                                              |
| 🔴 red highlight | Latest run failed (failure / timed out / startup failure)         |
| 🟡 spinner       | Run in progress / queued / waiting                                |
| ⚪ hollow circle | No runs yet, or cancelled / skipped                               |
| ⚠️ warning       | A problem to fix — `gh` missing, not logged in, or no GitHub repo |

When a repo has several workflows it aggregates them: the circle shows the
**worst** status (so a passing run never hides a failing sibling), and the
tooltip lists each workflow with an `N of M failing` summary. A failing pipeline
turns the whole status-bar item red, and (opt-out) pops a notification when CI
transitions into failure.

Hover the circle for the per-workflow breakdown, branch, commit title, and age.
Click it to open the run on GitHub (the failing one, if any).

It follows the **repo of the file you're focused on**, so you can keep one big
parent folder (e.g. `~/projects`) open with many repos inside and the circle
updates to whichever repo the active editor belongs to.

## How it works

It shells out to the [GitHub CLI](https://cli.github.com) (`gh run list`), so it
uses your existing `gh` authentication — no token to configure. It needs:

- `gh` installed and on your `PATH`
- You logged in (`gh auth login`)
- The open folder to be a Git repo with a GitHub remote

## Run it (development)

```bash
npm install
npm run compile      # or: npm run watch
```

Then open this folder in VS Code and press **F5** ("Run Extension"). A second
VS Code window opens with the extension loaded — open any GitHub repo there and
the circle appears in the status bar (bottom-left).

## Package / install permanently

Build a `.vsix` and install it locally:

```bash
npm install
npm run package              # produces gh-pipeline-status-<version>.vsix
code --install-extension gh-pipeline-status-*.vsix
```

## Settings

| Setting                            | Default | Description                                                                                                         |
| ---------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `ghPipelineStatus.pollInterval`    | `60`    | Refresh interval, in seconds (min 10). Polling pauses while the window is unfocused.                                |
| `ghPipelineStatus.branch`          | `""`    | Branch to track. Empty = currently checked-out branch. A name = always that branch. `*` = latest run on any branch. |
| `ghPipelineStatus.workflow`        | `""`    | Restrict to a single workflow (name or filename, e.g. `CI` or `ci.yml`). Empty = aggregate across all workflows.    |
| `ghPipelineStatus.notifyOnFailure` | `true`  | Notify when a tracked pipeline transitions into a failing state.                                                    |
| `ghPipelineStatus.showText`        | `false` | Show the status text (e.g. `Success`, `1/3 failing`) next to the circle.                                            |

## Commands

- **GH Pipeline: Refresh Status** — refresh now.
- **GH Pipeline: Open Latest Run** — open the latest run in the browser.
