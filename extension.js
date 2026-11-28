const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const lib = require('./lib');
const progress = require('./progress');

const CATEGORIES_KEY = 'categories';
const ASKED_ABOUT_RESTORE_KEY = 'askedAboutRestoreWindows';

/** @type {vscode.ExtensionContext} */
let context;

function loadCategories() {
	const saved = context.globalState.get(CATEGORIES_KEY);
	return Array.isArray(saved) ? saved : lib.defaultCategories();
}

async function saveCategories(categories) {
	await context.globalState.update(CATEGORIES_KEY, categories);
}

// ---------------------------------------------------------------------------------------------
// Frecency: how often and how recently each folder is opened
// ---------------------------------------------------------------------------------------------

const FRECENCY_KEY = 'frecency';

function settings() {
	const config = vscode.workspace.getConfiguration('devdeck');
	const days = Number(config.get('frecencyHalfLifeDays', 7));
	return {
		halfLifeMs: (days > 0 ? days : 7) * lib.DAY_MS,
		sortByFrecency: config.get('sortFoldersBy', 'frecency') === 'frecency',
	};
}

function loadStats() {
	const saved = context.globalState.get(FRECENCY_KEY);
	return saved && typeof saved === 'object' ? saved : {};
}

/** Counts one open for each folder (however it was opened: picker, Recent, File > Open…). */
async function recordOpens(folderPaths) {
	if (!folderPaths.length) {
		return;
	}
	const now = Date.now();
	const { halfLifeMs } = settings();
	const stats = loadStats();
	for (const folder of folderPaths) {
		stats[folder] = lib.recordOpen(stats[folder], now, halfLifeMs);
	}
	await context.globalState.update(FRECENCY_KEY, lib.pruneStats(stats, now, halfLifeMs));
}

const SEEDED_KEY = 'frecencySeededFromRecent';

/**
 * Once only: give folders from VS Code's Recent list a small starting score. Uses VS Code's
 * internal "_workbench.getRecentlyOpened" command; if that ever changes, seeding is just skipped.
 */
async function seedFromRecentOnce() {
	if (context.globalState.get(SEEDED_KEY)) {
		return;
	}
	const paths = await recentFolderPaths();
	if (paths.length) {
		await context.globalState.update(FRECENCY_KEY, lib.seedStats(loadStats(), paths, Date.now()));
	}
	await context.globalState.update(SEEDED_KEY, true);
}

/**
 * Local folders from VS Code's Recent list, most recent first. Uses VS Code's internal
 * "_workbench.getRecentlyOpened" command; returns [] if that's ever unavailable.
 */
async function recentFolderPaths() {
	try {
		const recent = await vscode.commands.executeCommand('_workbench.getRecentlyOpened');
		const paths = [];
		for (const entry of (recent && recent.workspaces) || []) {
			const uri = entry.folderUri && (entry.folderUri instanceof vscode.Uri ? entry.folderUri : vscode.Uri.from(entry.folderUri));
			if (uri && uri.scheme === 'file') {
				paths.push(uri.fsPath);
			}
		}
		return paths;
	} catch {
		return [];
	}
}

function localFolderPaths(folders) {
	return (folders || []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
}

// ---------------------------------------------------------------------------------------------
// Time tracking
//
// Every 15 seconds, if this window is focused and you did something in the last 5 minutes
// (typed, moved the cursor, scrolled, switched files, used the terminal), 15 seconds go to the
// project of the file you're in. Totals are appended once a minute to one log file per day
// (globalStorage/time/YYYY-MM-DD.jsonl). Appending, rather than rewriting, means several VS Code
// windows can log at the same time without overwriting each other. Nothing leaves your Mac.
// ---------------------------------------------------------------------------------------------

const TICK_MS = 15 * 1000;
const IDLE_MS = 5 * 60 * 1000;
const FLUSH_MS = 60 * 1000;
const KEEP_DAYS = 120;

let lastActivity = 0;
let pendingSeconds = {};

function markActive() {
	lastActivity = Date.now();
}

/** The project to credit: the folder of the file you're in, else the window's first folder. */
function activeProjectPath() {
	const editor = vscode.window.activeTextEditor;
	if (editor) {
		const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
		if (folder && folder.uri.scheme === 'file') {
			return folder.uri.fsPath;
		}
	}
	return localFolderPaths(vscode.workspace.workspaceFolders)[0];
}

function tick() {
	if (!vscode.window.state.focused || Date.now() - lastActivity > IDLE_MS) {
		return;
	}
	const project = activeProjectPath();
	if (project) {
		pendingSeconds[project] = (pendingSeconds[project] || 0) + TICK_MS / 1000;
	}
}

function timeDir() {
	return path.join(context.globalStorageUri.fsPath, 'time');
}

function flushTime() {
	const entries = Object.entries(pendingSeconds);
	if (!entries.length) {
		return;
	}
	pendingSeconds = {};
	try {
		fs.mkdirSync(timeDir(), { recursive: true });
		const file = path.join(timeDir(), `${progress.dayKey(Date.now())}.jsonl`);
		fs.appendFileSync(file, entries.map(([p, s]) => JSON.stringify({ p, s })).join('\n') + '\n');
	} catch {
		// Storage unavailable: drop this minute rather than interrupt you.
	}
}

/** Map of day key -> { folder: seconds } for the last `n` days. */
function readTimeDays(now, n) {
	const days = {};
	for (const key of progress.lastDays(now, n)) {
		try {
			days[key] = progress.parseTimeLog(fs.readFileSync(path.join(timeDir(), `${key}.jsonl`), 'utf8'));
		} catch {
			// No log for that day.
		}
	}
	return days;
}

function deleteOldLogs() {
	const oldest = progress.dayKey(Date.now() - KEEP_DAYS * lib.DAY_MS);
	for (const dir of [timeDir(), editsDir()]) {
		try {
			for (const name of fs.readdirSync(dir)) {
				if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < oldest) {
					fs.unlinkSync(path.join(dir, name));
				}
			}
		} catch {
			// Nothing logged yet.
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Edit tracking: lines you add or remove as you type, and the files you save, per project.
// Only your own work counts: known code/doc file types, outside generated folders such as
// node_modules or build. Logged once a minute to globalStorage/edits/YYYY-MM-DD.jsonl.
// ---------------------------------------------------------------------------------------------

const EDITS_SINCE_KEY = 'editsTrackingSince';

/** project folder -> { a: lines added, r: lines removed, f: Set of saved files } not yet written */
let pendingEdits = {};

function editsDir() {
	return path.join(context.globalStorageUri.fsPath, 'edits');
}

/** The project and project-relative path for a file, if it's your own work inside an open folder. */
function workFile(uri) {
	if (uri.scheme !== 'file') {
		return undefined;
	}
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder || folder.uri.scheme !== 'file') {
		return undefined;
	}
	const relative = path.relative(folder.uri.fsPath, uri.fsPath);
	return progress.isWorkFile(relative) ? { project: folder.uri.fsPath, relative } : undefined;
}

function pendingFor(project) {
	return pendingEdits[project] || (pendingEdits[project] = { a: 0, r: 0, f: new Set() });
}

function onDocumentChange(event) {
	markActive();
	if (!event.contentChanges.length) {
		return;
	}
	const file = workFile(event.document.uri);
	if (!file) {
		return;
	}
	const delta = progress.lineDelta(event.contentChanges.map(change => ({
		startLine: change.range.start.line,
		endLine: change.range.end.line,
		text: change.text,
	})));
	if (delta.added || delta.removed) {
		const pending = pendingFor(file.project);
		pending.a += delta.added;
		pending.r += delta.removed;
	}
}

function onDocumentSave(document) {
	markActive();
	const file = workFile(document.uri);
	if (file) {
		pendingFor(file.project).f.add(file.relative);
	}
}

function flushEdits() {
	const entries = Object.entries(pendingEdits);
	if (!entries.length) {
		return;
	}
	pendingEdits = {};
	try {
		fs.mkdirSync(editsDir(), { recursive: true });
		const file = path.join(editsDir(), `${progress.dayKey(Date.now())}.jsonl`);
		fs.appendFileSync(file, entries.map(([p, e]) => JSON.stringify({ p, a: e.a, r: e.r, f: [...e.f] })).join('\n') + '\n');
	} catch {
		// Storage unavailable: drop this minute.
	}
}

function flushAll() {
	flushTime();
	flushEdits();
}

/** Map of day key -> { folder: { added, removed, files } } for the last `n` days. */
function readEditDays(now, n) {
	const days = {};
	for (const key of progress.lastDays(now, n)) {
		try {
			days[key] = progress.parseEditLog(fs.readFileSync(path.join(editsDir(), `${key}.jsonl`), 'utf8'));
		} catch {
			// No log for that day.
		}
	}
	return days;
}

// ---------------------------------------------------------------------------------------------
// Estimated history: for days before tracking started, count your files by the day they were
// last modified. Read-only; skips generated folders; capped so huge folders stay quick.
// ---------------------------------------------------------------------------------------------

const ESTIMATE_MAX_ENTRIES = 40000;
const ESTIMATE_MAX_DEPTH = 8;
let estimateCache; // { at, sinceMs, days }

async function estimateFolder(folder, sinceMs) {
	const times = [];
	let visited = 0;
	const walk = async (dir, depth) => {
		if (depth > ESTIMATE_MAX_DEPTH || visited > ESTIMATE_MAX_ENTRIES) {
			return;
		}
		let entries;
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (++visited > ESTIMATE_MAX_ENTRIES) {
				return;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!entry.name.startsWith('.') && !progress.IGNORED_DIRS.has(entry.name) && !entry.name.endsWith('.egg-info')) {
					await walk(full, depth + 1);
				}
			} else if (entry.isFile() && progress.isWorkFile(path.relative(folder, full))) {
				try {
					const { mtimeMs } = await fs.promises.stat(full);
					if (mtimeMs >= sinceMs) {
						times.push(mtimeMs);
					}
				} catch {
					// Vanished or unreadable.
				}
			}
		}
	};
	await walk(folder, 0);
	return progress.filesPerDay(times);
}

/** { dayKey: { folder: files } } across all category folders, cached for 10 minutes. */
async function estimateHistory(folders, sinceMs) {
	if (estimateCache && Date.now() - estimateCache.at < 10 * 60 * 1000 && estimateCache.sinceMs <= sinceMs) {
		return estimateCache.days;
	}
	const perFolder = await mapLimit(folders, 4, folder => estimateFolder(folder, sinceMs));
	const days = {};
	folders.forEach((folder, i) => {
		for (const [key, count] of Object.entries(perFolder[i])) {
			(days[key] || (days[key] = {}))[folder] = count;
		}
	});
	estimateCache = { at: Date.now(), sinceMs, days };
	return days;
}

function startTimeTracking() {
	if (!context.globalState.get(EDITS_SINCE_KEY)) {
		context.globalState.update(EDITS_SINCE_KEY, progress.dayKey(Date.now()));
	}
	const activity = [
		vscode.window.onDidChangeWindowState(state => { if (state.focused) { markActive(); } }),
		vscode.window.onDidChangeActiveTextEditor(markActive),
		vscode.window.onDidChangeTextEditorSelection(markActive),
		vscode.window.onDidChangeTextEditorVisibleRanges(markActive),
		vscode.workspace.onDidChangeTextDocument(onDocumentChange),
		vscode.workspace.onDidSaveTextDocument(onDocumentSave),
		vscode.window.onDidChangeActiveTerminal(markActive),
		vscode.window.onDidOpenTerminal(markActive),
	];
	// Running commands in the terminal also counts (VS Code 1.93+).
	if (typeof vscode.window.onDidStartTerminalShellExecution === 'function') {
		activity.push(vscode.window.onDidStartTerminalShellExecution(markActive));
	}
	if (vscode.window.state.focused) {
		markActive();
	}
	const ticker = setInterval(tick, TICK_MS);
	const flusher = setInterval(flushAll, FLUSH_MS);
	context.subscriptions.push(...activity, {
		dispose() {
			clearInterval(ticker);
			clearInterval(flusher);
			flushAll();
		},
	});
	deleteOldLogs();
}

// ---------------------------------------------------------------------------------------------
// Git health and roadmap checklists (read-only)
// ---------------------------------------------------------------------------------------------

/** Runs a read-only git command in `cwd`; resolves to stdout, or null if it failed. */
function git(cwd, args) {
	return new Promise(resolve => {
		execFile('git', ['-C', cwd, ...args], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
			resolve(error ? null : stdout);
		});
	});
}

async function gitInfo(folder) {
	const status = await git(folder, ['status', '--porcelain=v1', '--branch']);
	if (status === null) {
		return { folder, isGit: false };
	}
	const [last, week] = await Promise.all([
		git(folder, ['log', '-1', '--format=%ct']),
		git(folder, ['log', '--since=7.days.ago', '--format=%ct']),
	]);
	return {
		folder,
		isGit: true,
		...progress.parseGitStatus(status),
		lastCommit: last && last.trim() ? Number(last.trim()) * 1000 : undefined,
		commitsWeek: week ? week.split('\n').filter(Boolean).length : 0,
	};
}

/**
 * Git info for a category folder. If the folder isn't a repo itself but holds repos one level
 * down (like Studio/studio-web), each of those gets its own row instead.
 */
async function gitInfoWithChildren(folder) {
	const own = await gitInfo(folder);
	if (own.isGit) {
		return [own];
	}
	let children = [];
	try {
		children = fs.readdirSync(folder, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
			.map(entry => path.join(folder, entry.name))
			.filter(child => fs.existsSync(path.join(child, '.git')))
			.slice(0, 10);
	} catch {
		// Unreadable folder.
	}
	if (!children.length) {
		return [own];
	}
	const rows = await Promise.all(children.map(gitInfo));
	return rows.map(row => ({ ...row, label: `${path.basename(folder)}/${path.basename(row.folder)}` }));
}

/** Runs `fn` over `items` with at most `limit` running at once (so 20+ git calls don't all start together). */
async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/** Markdown files with checklists in a project's top level and its docs/ folder. */
function findChecklists(folder) {
	const candidates = [];
	for (const sub of ['', 'docs', 'doc']) {
		try {
			for (const name of fs.readdirSync(path.join(folder, sub))) {
				if (/\.md$/i.test(name)) {
					candidates.push(path.join(sub, name));
				}
			}
		} catch {
			// No such folder.
		}
	}
	const found = [];
	for (const relative of candidates.slice(0, 40)) {
		try {
			const full = path.join(folder, relative);
			const stat = fs.statSync(full);
			if (!stat.isFile() || stat.size > 1024 * 1024) {
				continue;
			}
			const counts = progress.countChecklist(fs.readFileSync(full, 'utf8'));
			if (counts.done + counts.open > 0) {
				found.push({ file: relative, ...counts });
			}
		} catch {
			// Unreadable file: skip.
		}
	}
	return found;
}

/** True when this window has no folder or workspace open (a fresh, empty VS Code window). */
function isEmptyWindow() {
	return !vscode.workspace.workspaceFile && !(vscode.workspace.workspaceFolders || []).length;
}

// ---------------------------------------------------------------------------------------------
// The full-page picker (shown in the editor area)
// ---------------------------------------------------------------------------------------------

/** @type {vscode.WebviewPanel | undefined} */
let panel;

/** Index of the category whose folders the page is showing; undefined shows all categories. */
let selected;

/** Which top-level page is showing: 'projects' or 'progress'. */
let tab = 'projects';

/** Data for the progress page: { time, git, roadmaps }; git and roadmaps fill in as they load. */
let progressData;

function renderPanel() {
	if (!panel) {
		return;
	}
	if (selected !== undefined && !loadCategories()[selected]) {
		selected = undefined;
	}
	const nonce = crypto.randomBytes(16).toString('base64');
	const { halfLifeMs, sortByFrecency } = settings();
	panel.webview.html = lib.renderPage(loadCategories(), {
		nonce,
		cspSource: panel.webview.cspSource,
		exists: folder => fs.existsSync(folder),
		selected,
		home: os.homedir(),
		stats: loadStats(),
		now: Date.now(),
		halfLifeMs,
		sortByFrecency,
		tab,
		progress: progressData,
	});
}

/** Every folder listed in any category, without duplicates. */
function allCategoryFolders() {
	return [...new Set(loadCategories().flatMap(category => category.folders))];
}

let progressRun = 0;

const HEATMAP_DAYS = 16 * 7;

/**
 * Gathers the progress page's data. Tracked time and edits show at once; the estimated history,
 * roadmaps and (if turned on) git fill in after.
 */
async function computeProgress() {
	const run = ++progressRun;
	flushAll();
	const now = Date.now();
	const categories = loadCategories();
	const timeDays = readTimeDays(now, HEATMAP_DAYS);
	const editDays = readEditDays(now, HEATMAP_DAYS);
	const trackingSince = context.globalState.get(EDITS_SINCE_KEY) || progress.dayKey(now);
	const activityFor = estimatedDays => progress.summarizeActivity({ timeDays, editDays, estimatedDays, trackingSince, categories, now, days: HEATMAP_DAYS });
	const gitEnabled = vscode.workspace.getConfiguration('devdeck').get('showGitHealth', false);

	progressData = {
		time: progress.summarizeTime(timeDays, categories, now),
		activity: activityFor({}),
		roadmaps: undefined,
		git: gitEnabled ? undefined : null, // null hides the section
	};
	renderPanel();

	const folders = allCategoryFolders().filter(folder => fs.existsSync(folder));
	const sinceMs = new Date(progress.lastDays(now, HEATMAP_DAYS)[0] + 'T00:00:00').getTime();
	const estimatedDays = await estimateHistory(folders, sinceMs);
	if (run !== progressRun) {
		return;
	}
	progressData.activity = activityFor(estimatedDays);
	progressData.roadmaps = folders.map(folder => ({ folder, files: findChecklists(folder) })).filter(r => r.files.length);
	renderPanel();

	if (gitEnabled) {
		const git = (await mapLimit(folders, 6, gitInfoWithChildren)).flat();
		if (run !== progressRun) {
			return;
		}
		progressData.git = git;
		renderPanel();
	}
}

async function handleMessage(message) {
	const categories = loadCategories();
	const category = categories[message.index];

	switch (message.type) {
		case 'select': // a category card: show its folders (ask for some first if it has none)
			if (!category) {
				return;
			}
			if (category.folders.length === 0 && !(await addFolders(message.index))) {
				return;
			}
			selected = message.index;
			break;
		case 'back':
			selected = undefined;
			tab = 'projects';
			break;
		case 'tab':
			selected = undefined;
			tab = message.tab === 'progress' ? 'progress' : 'projects';
			if (tab === 'progress') {
				computeProgress(); // renders itself as each part loads
				return;
			}
			break;
		case 'refresh':
			if (tab === 'progress') {
				computeProgress();
			}
			return;
		case 'openPath': { // a project link on the progress page; only folders in (or inside) your categories
			const target = typeof message.path === 'string' ? message.path : '';
			const root = allCategoryFolders().find(f => target === f || target.startsWith(f + path.sep));
			if (root) {
				const owner = categories.find(c => c.folders.includes(root));
				await openFolders([target], owner ? owner.name : path.basename(target));
			}
			return;
		}
		case 'openFolder': { // one folder card: open just that folder
			const folder = category && category.folders[message.folder];
			if (folder) {
				await openFolders([folder], category.name);
			}
			return;
		}
		case 'openAll': // "Open all together": every folder of the category in one window
			if (category) {
				await openFolders(category.folders, category.name);
			}
			return;
		case 'addFolder':
			if (category) {
				await addFolders(message.index);
			}
			break;
		case 'edit':
			if (category) {
				await editCategory(message.index);
			}
			break;
		case 'add':
			await addCategory();
			break;
		default:
			return;
	}
	renderPanel();
}

function showPanel() {
	selected = undefined;
	tab = 'projects';
	if (panel) {
		panel.reveal(vscode.ViewColumn.One);
		renderPanel();
		return;
	}

	panel = vscode.window.createWebviewPanel('devdeck', 'DevDeck', vscode.ViewColumn.One, {
		enableScripts: true,
	});
	panel.onDidDispose(() => { panel = undefined; });
	panel.webview.onDidReceiveMessage(handleMessage);

	renderPanel();
}

// ---------------------------------------------------------------------------------------------
// The compact picker (command palette style), still available as a command
// ---------------------------------------------------------------------------------------------

function showPicker() {
	const categories = loadCategories();
	const editButton = { iconPath: new vscode.ThemeIcon('gear'), tooltip: 'Edit this category' };

	const quickPick = vscode.window.createQuickPick();
	quickPick.title = 'Where do you want to work?';
	quickPick.placeholder = 'Pick a category to open its folders. The gear edits a category.';
	quickPick.matchOnDescription = true;
	quickPick.ignoreFocusOut = true;
	quickPick.items = [
		...categories.map((category, index) => ({
			label: `$(${category.icon || 'folder'}) ${category.name}`,
			description: lib.describe(category.folders),
			buttons: [editButton],
			index,
		})),
		{ label: '', kind: vscode.QuickPickItemKind.Separator },
		{ label: '$(add) Add category', action: 'add' },
	];


	quickPick.onDidAccept(async () => {
		const item = quickPick.selectedItems[0];
		if (!item) {
			return;
		}
		quickPick.hide();

		if (item.action === 'add') {
			await addCategory();
			return showPicker();
		}

		if (loadCategories()[item.index].folders.length === 0) {
			const added = await addFolders(item.index);
			if (!added) {
				return showPicker();
			}
		}
		await openCategory(loadCategories()[item.index]);
	});

	quickPick.onDidTriggerItemButton(async event => {
		quickPick.hide();
		await editCategory(event.item.index);
		showPicker();
	});

	quickPick.onDidHide(() => quickPick.dispose());

	quickPick.show();
}

// ---------------------------------------------------------------------------------------------
// Opening a category
// ---------------------------------------------------------------------------------------------

function openCategory(category) {
	return openFolders(category.folders, category.name);
}

/** Opens one folder, or several together as a multi-root workspace named after the category. */
async function openFolders(folders, categoryName) {
	const existing = folders.filter(folder => fs.existsSync(folder));
	const missing = folders.filter(folder => !fs.existsSync(folder));

	if (missing.length) {
		vscode.window.showWarningMessage(`DevDeck: these folders no longer exist and were skipped: ${missing.join(', ')}`);
	}
	if (!existing.length) {
		return;
	}

	// Reuse this window if it's empty; otherwise open the category in a new window.
	const options = isEmptyWindow() ? { forceReuseWindow: true } : { forceNewWindow: true };

	let target;
	if (existing.length === 1) {
		target = vscode.Uri.file(existing[0]);
	} else {
		// Several folders: open them together in one window as a multi-root workspace.
		const storageDir = context.globalStorageUri.fsPath;
		fs.mkdirSync(storageDir, { recursive: true });
		const workspaceFile = path.join(storageDir, `${lib.slug(categoryName)}.code-workspace`);
		const previous = fs.existsSync(workspaceFile) ? fs.readFileSync(workspaceFile, 'utf8') : undefined;
		fs.writeFileSync(workspaceFile, lib.workspaceFileContent(existing, previous));
		target = vscode.Uri.file(workspaceFile);
	}

	await vscode.commands.executeCommand('vscode.openFolder', target, options);
}

// ---------------------------------------------------------------------------------------------
// Editing categories
// ---------------------------------------------------------------------------------------------

/** Folders chosen with the system folder dialog. */
async function browseForFolders(title) {
	const uris = await vscode.window.showOpenDialog({
		canSelectFolders: true,
		canSelectFiles: false,
		canSelectMany: true,
		defaultUri: vscode.Uri.file(os.homedir()),
		openLabel: 'Add to category',
		title,
	});
	return (uris || []).map(uri => uri.fsPath);
}

/**
 * Adds folders to a category: first offers your recent projects (tick any number), with
 * "Browse…" for anything else. Falls back to the folder dialog when there are no recents.
 */
async function addFolders(index) {
	const category = loadCategories()[index];
	const title = `Add folders to "${category.name}"`;
	const recent = (await recentFolderPaths()).filter(folder => !category.folders.includes(folder) && fs.existsSync(folder));

	let chosen;
	if (!recent.length) {
		chosen = await browseForFolders(title);
	} else {
		const home = os.homedir();
		const browse = { label: '$(folder-opened) Browse…', description: 'choose any folder', alwaysShow: true, browse: true };
		const picks = await vscode.window.showQuickPick(
			[
				browse,
				{ label: 'Recent projects', kind: vscode.QuickPickItemKind.Separator },
				...recent.map(folder => ({ label: path.basename(folder), description: lib.tildify(folder, home), folder })),
			],
			{ title, placeHolder: 'Tick recent projects to add, or pick Browse…', canPickMany: true, matchOnDescription: true, ignoreFocusOut: true }
		);
		if (!picks || !picks.length) {
			return false;
		}
		chosen = picks.filter(pick => pick.folder).map(pick => pick.folder);
		if (picks.some(pick => pick.browse)) {
			chosen.push(...(await browseForFolders(title)));
		}
	}
	if (!chosen.length) {
		return false;
	}
	const categories = loadCategories();
	categories[index].folders = lib.addUnique(categories[index].folders, chosen);
	await saveCategories(categories);
	return true;
}

async function chooseIcon(current) {
	const pick = await vscode.window.showQuickPick(
		Object.entries(lib.EMOJI).map(([key, emoji]) => ({ label: `${emoji}  ${key.replace('-', ' ')}`, key, picked: key === current })),
		{ title: 'Choose an icon', ignoreFocusOut: true }
	);
	return pick && pick.key;
}

async function addCategory() {
	const name = await vscode.window.showInputBox({
		title: 'New category',
		prompt: 'Name for the new category',
		placeHolder: 'e.g. Freelance',
		validateInput: value => (value.trim() ? undefined : 'Enter a name'),
	});
	if (!name || !name.trim()) {
		return;
	}
	const icon = (await chooseIcon('folder')) || 'folder';
	const categories = loadCategories();
	categories.push({ name: name.trim(), icon, folders: [] });
	await saveCategories(categories);
	await addFolders(categories.length - 1);
}

async function editCategory(index) {
	for (;;) {
		const categories = loadCategories();
		const category = categories[index];
		if (!category) {
			return;
		}

		const items = [
			{ label: '$(add) Add folder…', action: 'add' },
			...category.folders.map(folder => ({
				label: `$(close) Remove ${path.basename(folder)}`,
				description: folder,
				action: 'remove',
				folder,
			})),
			{ label: '', kind: vscode.QuickPickItemKind.Separator },
			{ label: '$(edit) Rename category', action: 'rename' },
			{ label: `${lib.emojiFor(category.icon)} Change icon`, action: 'icon' },
			{ label: '$(trash) Delete category', action: 'delete' },
			{ label: '$(arrow-left) Back', action: 'back' },
		];

		const pick = await vscode.window.showQuickPick(items, { title: `Edit "${category.name}"`, ignoreFocusOut: true });
		if (!pick || pick.action === 'back') {
			return;
		}

		if (pick.action === 'add') {
			await addFolders(index);
		} else if (pick.action === 'remove') {
			category.folders = category.folders.filter(folder => folder !== pick.folder);
			await saveCategories(categories);
		} else if (pick.action === 'rename') {
			const name = await vscode.window.showInputBox({ title: 'Rename category', value: category.name });
			if (name && name.trim()) {
				category.name = name.trim();
				await saveCategories(categories);
			}
		} else if (pick.action === 'icon') {
			const icon = await chooseIcon(category.icon);
			if (icon) {
				category.icon = icon;
				await saveCategories(categories);
			}
		} else if (pick.action === 'delete') {
			const answer = await vscode.window.showWarningMessage(
				`Delete the category "${category.name}"? Your folders are not touched.`,
				{ modal: true },
				'Delete'
			);
			if (answer === 'Delete') {
				categories.splice(index, 1);
				await saveCategories(categories);
				return;
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Import, export and clearing data
// ---------------------------------------------------------------------------------------------

async function exportCategories() {
	const target = await vscode.window.showSaveDialog({
		defaultUri: vscode.Uri.file(path.join(os.homedir(), 'devdeck-categories.json')),
		filters: { JSON: ['json'] },
		title: 'Export DevDeck categories',
	});
	if (!target) {
		return;
	}
	const data = { version: 1, categories: loadCategories() };
	fs.writeFileSync(target.fsPath, JSON.stringify(data, null, 2) + '\n');
	vscode.window.showInformationMessage(`DevDeck: exported ${data.categories.length} categories to ${target.fsPath}`);
}

async function importCategories() {
	const files = await vscode.window.showOpenDialog({
		canSelectFiles: true,
		canSelectMany: false,
		filters: { JSON: ['json'] },
		title: 'Import DevDeck categories',
	});
	if (!files || !files.length) {
		return;
	}
	let imported;
	try {
		imported = lib.validateCategories(JSON.parse(fs.readFileSync(files[0].fsPath, 'utf8')));
	} catch (error) {
		vscode.window.showErrorMessage(`DevDeck: couldn't import that file. ${error.message}`);
		return;
	}
	const choice = await vscode.window.showInformationMessage(
		`Import ${imported.length} categories?`,
		{ modal: true, detail: 'Replace: use only the imported categories.\nMerge: add them to yours (folders of same-named categories are combined).' },
		'Replace',
		'Merge'
	);
	if (!choice) {
		return;
	}
	await saveCategories(choice === 'Replace' ? imported : lib.mergeCategories(loadCategories(), imported));
	selected = undefined;
	renderPanel();
	vscode.window.showInformationMessage(`DevDeck: imported ${imported.length} categories.`);
}

async function clearActivityData() {
	const answer = await vscode.window.showWarningMessage(
		'Delete all DevDeck activity data?',
		{ modal: true, detail: 'This removes tracked time, edit history and the "most used" ranking. Your categories and folders are kept. This cannot be undone.' },
		'Delete'
	);
	if (answer !== 'Delete') {
		return;
	}
	pendingSeconds = {};
	pendingEdits = {};
	for (const dir of [timeDir(), editsDir()]) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	await context.globalState.update(FRECENCY_KEY, undefined);
	estimateCache = undefined;
	if (tab === 'progress') {
		computeProgress();
	} else {
		renderPanel();
	}
	vscode.window.showInformationMessage('DevDeck: activity data deleted.');
}

// ---------------------------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------------------------

/**
 * By default VS Code reopens your last projects at launch, so there's no empty window for the
 * picker to appear in. Offer (once) to start VS Code empty instead. Changes the setting only if
 * you click the button.
 */
async function maybeSuggestEmptyStart() {
	const windowConfig = vscode.workspace.getConfiguration('window');
	if (windowConfig.get('restoreWindows') === 'none' || context.globalState.get(ASKED_ABOUT_RESTORE_KEY)) {
		return;
	}
	const choice = await vscode.window.showInformationMessage(
		'VS Code reopens your last projects when it starts, so DevDeck only appears in new empty windows. Start VS Code empty so it asks every time?',
		'Start empty',
		"Don't ask again"
	);
	if (choice === 'Start empty') {
		await windowConfig.update('restoreWindows', 'none', vscode.ConfigurationTarget.Global);
	}
	if (choice) {
		await context.globalState.update(ASKED_ABOUT_RESTORE_KEY, true);
	}
}

function activate(extensionContext) {
	context = extensionContext;

	context.subscriptions.push(
		vscode.commands.registerCommand('devdeck.show', showPanel),
		vscode.commands.registerCommand('devdeck.quickPick', showPicker),
		vscode.commands.registerCommand('devdeck.showProgress', () => {
			showPanel();
			handleMessage({ type: 'tab', tab: 'progress' });
		}),
		vscode.commands.registerCommand('devdeck.exportCategories', exportCategories),
		vscode.commands.registerCommand('devdeck.importCategories', importCategories),
		vscode.commands.registerCommand('devdeck.clearActivityData', clearActivityData)
	);

	const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	statusItem.text = '$(rocket) Work on…';
	statusItem.tooltip = 'DevDeck: choose where to work';
	statusItem.command = 'devdeck.show';
	statusItem.show();
	context.subscriptions.push(statusItem);

	// Time and edit tracking can be switched off; the picker works the same without it.
	if (vscode.workspace.getConfiguration('devdeck').get('trackActivity', true)) {
		startTimeTracking();
	}

	// Count the folders this window opened with, and any added to it later.
	seedFromRecentOnce()
		.then(() => recordOpens(localFolderPaths(vscode.workspace.workspaceFolders)))
		.then(() => renderPanel());
	context.subscriptions.push(
		vscode.workspace.onDidChangeWorkspaceFolders(event => recordOpens(localFolderPaths(event.added))),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('devdeck')) {
				renderPanel();
			}
		})
	);

	if (isEmptyWindow() && vscode.workspace.getConfiguration('devdeck').get('showOnStartup', true)) {
		showPanel();
		maybeSuggestEmptyStart();
	}
}

function deactivate() { }

module.exports = { activate, deactivate };
