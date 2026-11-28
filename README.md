# DevDeck: Project Start Page & Progress

**Open VS Code, pick what kind of work you're doing, and get straight to it.** DevDeck replaces the blank window with a start page of your project categories (Learning, Personal projects, Work, Startup, or your own) and keeps a private record of your progress: time, files changed, streaks and an activity heatmap.

No account. No cloud. No git required. Everything stays on your computer.

<!-- Screenshots: add images/start-page.png and images/progress.png, then uncomment.
![DevDeck start page](images/start-page.png)
![DevDeck progress page](images/progress.png)
-->

## Features

### A start page that asks where you want to work
- Opens in every new empty window: big cards for each category, with the projects inside.
- **Click a category** to see its projects, then **click a project** to open it, or **Open all together** to put every project of the category in one window (a multi-root workspace).
- Keyboard friendly: `1`–`9` open cards, `A` opens all, `P` shows progress, `Esc` goes back.
- **Most used first:** projects inside a category are ranked by *frecency*, how often and how recently you open them, with old use fading over time.

### Private progress, no git needed
The **📊 Progress** tab shows:
- **Today and the last 7 days:** time spent, files changed, lines added and removed.
- **Streaks:** days in a row with work, overall and for your Learning category.
- **Activity heatmap:** the last 16 weeks as squares, like GitHub's contribution graph, built from your own edits. Days before you installed DevDeck are estimated from your files' modified dates, so it has history from day one.
- **Time per day and per category,** and a **projects table** for the week.
- **Roadmaps:** progress bars from Markdown checklists (`- [ ] task` / `- [x] done`) in your projects' `ROADMAP.md`, `TODO.md` or `docs/`.
- **Git health** (optional, off by default): uncommitted changes, unpushed commits, last commit.

## Getting started
1. Install DevDeck and open a new window (`Cmd+Shift+N` / `Ctrl+Shift+N`).
2. Click a category, then **Add folder**. DevDeck lists your **recent projects** to tick, or choose **Browse…** for any folder.
3. Use **⚙** on a category to rename it, change its icon, or add and remove projects. **＋ Add category** makes a new one.

Want DevDeck every time VS Code starts? VS Code normally reopens your last projects. The first time DevDeck appears, it offers **Start empty**, which sets `"window.restoreWindows": "none"` so VS Code opens to DevDeck instead. You can also open it any time from **🚀 Work on…** in the status bar.

## Privacy
- Tracking happens **only on your computer**. DevDeck makes no network requests and has no account or telemetry.
- **What's recorded:** per project per day, the seconds you were active, the names of the files you saved, and how many lines you added or removed. Not file contents, not keystrokes.
- **What counts as active:** a VS Code window is focused and you typed, moved the cursor, scrolled, switched files or used the terminal in the last 5 minutes.
- **What's left out:** generated folders (`node_modules`, `build`, `dist`, `.git`, virtual environments…) and non-code files.
- Logs are deleted after 120 days. **DevDeck: Delete all activity data…** removes everything at once, and `devdeck.trackActivity: false` turns tracking off.

## Commands
| Command | What it does |
|---|---|
| DevDeck: Where do you want to work? | Open the start page |
| DevDeck: Show progress | Open the progress page |
| DevDeck: Quick pick a category | A compact dropdown version of the start page |
| DevDeck: Import categories from a file… | Load categories, e.g. on a new computer (replace or merge) |
| DevDeck: Export categories to a file… | Save your categories as JSON |
| DevDeck: Delete all activity data… | Remove tracked time, edits and rankings |

## Settings
| Setting | Default | |
|---|---|---|
| `devdeck.showOnStartup` | `true` | Show DevDeck in new empty windows |
| `devdeck.trackActivity` | `true` | Track time and edits for the progress page |
| `devdeck.sortFoldersBy` | `frecency` | `frecency` (most used first) or `manual` |
| `devdeck.frecencyHalfLifeDays` | `7` | How fast old use fades in the ranking |
| `devdeck.showGitHealth` | `false` | Show the Git health section |

## How it compares
- **Project Manager** keeps a list of projects in the sidebar. DevDeck is a start page organised by kind of work, with progress tracking built in.
- **WakaTime** and similar tools track time through an account and send data to a server. DevDeck stays local and needs no sign-up.

## Feedback
Found a bug or have an idea? [Open an issue](https://github.com/KuntaMallikRaj/devdeck/issues).

## License
[MIT](LICENSE)
