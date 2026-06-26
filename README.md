# GH Pipeline Status

A tiny VS Code extension that puts a 🟢 / 🔴 / 🟡 circle in the status bar based on
your GitHub Actions pipeline status for the repo you have open.

| Circle | Meaning |
| --- | --- |
| 🟢 | Latest run succeeded |
| 🔴 | Latest run failed (failure / timed out / startup failure) |
| 🟡 | Run in progress / queued / waiting (pending) |
| ⚪ | No runs, cancelled/skipped, or a problem (hover for details) |

Hover the circle for the workflow name, branch, commit title, and age.
Click it to open that run on GitHub.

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

```bash
npm install -g @vscode/vsce
vsce package                 # produces gh-pipeline-status-0.0.1.vsix
code --install-extension gh-pipeline-status-0.0.1.vsix
```

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `ghPipelineStatus.pollInterval` | `60` | Refresh interval, in seconds (min 10). |
| `ghPipelineStatus.branch` | `""` | Branch to track. Empty = currently checked-out branch. A name = always that branch. `*` = latest run on any branch. |
| `ghPipelineStatus.showText` | `false` | Show the status text next to the circle. |

## Commands

- **GH Pipeline: Refresh Status** — refresh now.
- **GH Pipeline: Open Latest Run** — open the latest run in the browser.
