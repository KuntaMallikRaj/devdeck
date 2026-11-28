// Pure helpers with no dependency on the VS Code API, so they can be unit tested with plain Node.
const path = require('path');

/** The categories you start with. Every one can be renamed, edited or deleted from the picker. */
function defaultCategories() {
	return [
		{ name: 'Learning', icon: 'mortar-board', folders: [] },
		{ name: 'Personal projects', icon: 'person', folders: [] },
		{ name: 'Work', icon: 'briefcase', folders: [] },
		{ name: 'Startup', icon: 'rocket', folders: [] },
	];
}

/**
 * Checks categories read from an import file. Returns a clean copy, or throws with a message
 * saying what's wrong. Accepts { categories: [...] } or a bare array.
 */
function validateCategories(data) {
	const list = Array.isArray(data) ? data : data && Array.isArray(data.categories) ? data.categories : undefined;
	if (!list) {
		throw new Error('Expected a "categories" list.');
	}
	return list.map((category, index) => {
		if (!category || typeof category.name !== 'string' || !category.name.trim()) {
			throw new Error(`Category ${index + 1} has no name.`);
		}
		const folders = Array.isArray(category.folders) ? category.folders : [];
		if (folders.some(folder => typeof folder !== 'string' || !folder.trim())) {
			throw new Error(`Category "${category.name}" has a folder that isn't a path.`);
		}
		return {
			name: category.name.trim(),
			icon: typeof category.icon === 'string' && EMOJI[category.icon] ? category.icon : 'folder',
			folders: addUnique([], folders),
		};
	});
}

/** Combines imported categories into existing ones: same name merges folders, new names are added. */
function mergeCategories(existing, imported) {
	const result = existing.map(category => ({ ...category, folders: [...category.folders] }));
	for (const category of imported) {
		const match = result.find(c => c.name.toLowerCase() === category.name.toLowerCase());
		if (match) {
			match.folders = addUnique(match.folders, category.folders);
		} else {
			result.push({ ...category, folders: [...category.folders] });
		}
	}
	return result;
}

/** Short summary shown next to a category, e.g. "todo-app + campus-app". */
function describe(folders) {
	if (!folders || folders.length === 0) {
		return 'no folders yet — pick it to add some';
	}
	return folders.map(f => path.basename(f)).join(' + ');
}

/** Adds folders, skipping ones already in the list (keeps the original order). */
function addUnique(existing, added) {
	const result = [...existing];
	for (const folder of added) {
		if (!result.includes(folder)) {
			result.push(folder);
		}
	}
	return result;
}

/** File-name-safe version of a category name: "Personal project" -> "personal-project". */
function slug(name) {
	const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	return s || 'category';
}

/**
 * Contents of the .code-workspace file for a category. If a previous file exists, its other
 * fields (for example workspace settings you added) are kept and only the folder list is replaced.
 */
function workspaceFileContent(folders, previousText) {
	let workspace = {};
	if (previousText) {
		try {
			const parsed = JSON.parse(previousText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				workspace = parsed;
			}
		} catch {
			// Unreadable previous file: start fresh.
		}
	}
	workspace.folders = folders.map(folder => ({ path: folder }));
	if (!workspace.settings) {
		workspace.settings = {};
	}
	return JSON.stringify(workspace, null, '\t') + '\n';
}

// ---------------------------------------------------------------------------------------------
// Frecency: frequency + recency. Each open adds 1 to a folder's score, and the score halves
// every `halfLife`. Only two numbers are stored per folder: { score, lastUpdated }.
// ---------------------------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Opening the same folder again within this window (e.g. a window reload) doesn't count twice. */
const DEDUPE_MS = 30 * 60 * 1000;

/** The score as of `now`, after decaying since it was last updated. */
function currentScore(entry, now, halfLifeMs) {
	if (!entry || !(entry.score > 0)) {
		return 0;
	}
	const elapsed = Math.max(0, now - entry.lastUpdated);
	return entry.score * Math.pow(0.5, elapsed / halfLifeMs);
}

/**
 * Records one open of a folder: decay the old score to `now`, then add 1.
 * Returns the same entry unchanged if it was already counted within the dedupe window.
 */
function recordOpen(entry, now, halfLifeMs) {
	if (entry && now - entry.lastUpdated < DEDUPE_MS) {
		return entry;
	}
	return { score: currentScore(entry, now, halfLifeMs) + 1, lastUpdated: now };
}

/**
 * One-time starting scores from VS Code's Recent list (most recent first), so sorting is useful
 * from day one. Recent folders get a score below 1 that shrinks down the list; real opens soon
 * outweigh it. Folders that already have a score are left alone.
 */
function seedStats(stats, recentPaths, now) {
	const seeded = { ...(stats || {}) };
	recentPaths.forEach((folder, rank) => {
		if (!seeded[folder]) {
			// Backdated past the dedupe window so the next real open counts.
			// `seeded` marks it as not a real open, so no "Opened … ago" is shown for it.
			seeded[folder] = { score: 0.9 * Math.pow(0.85, rank), lastUpdated: now - DEDUPE_MS - 1, seeded: true };
		}
	});
	return seeded;
}

/** Drops folders whose score has faded to almost nothing, so storage stays small. */
function pruneStats(stats, now, halfLifeMs, minScore = 0.05) {
	const kept = {};
	for (const [folder, entry] of Object.entries(stats || {})) {
		if (currentScore(entry, now, halfLifeMs) >= minScore) {
			kept[folder] = entry;
		}
	}
	return kept;
}

/**
 * Folder indexes in display order: highest frecency first; folders never opened keep their
 * original order after the opened ones. With `enabled` false, the original order is kept.
 */
function orderFolders(folders, stats, now, halfLifeMs, enabled = true) {
	const indexes = folders.map((_, index) => index);
	if (!enabled) {
		return indexes;
	}
	const scores = folders.map(folder => currentScore(stats && stats[folder], now, halfLifeMs));
	return indexes.sort((a, b) => (scores[b] - scores[a]) || (a - b));
}

/** "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "2 weeks ago", ... */
function timeAgo(then, now) {
	const seconds = Math.max(0, Math.round((now - then) / 1000));
	if (seconds < 60) { return 'just now'; }
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) { return `${minutes} min ago`; }
	const hours = Math.round(minutes / 60);
	if (hours < 24) { return `${hours} hour${hours === 1 ? '' : 's'} ago`; }
	const days = Math.round(hours / 24);
	if (days === 1) { return 'yesterday'; }
	if (days < 14) { return `${days} days ago`; }
	if (days < 60) { return `${Math.round(days / 7)} weeks ago`; }
	return `${Math.round(days / 30)} months ago`;
}

/** Icons a category can use (key -> emoji shown on its card). */
const EMOJI = {
	'mortar-board': '🎓', person: '👤', briefcase: '💼', rocket: '🚀', folder: '📁', trash: '🗑️',
	book: '📚', beaker: '🧪', code: '💻', game: '🎮', heart: '❤️', star: '⭐', tools: '🛠️', globe: '🌍',
	phone: '📱', robot: '🤖', chart: '📈', palette: '🎨', fire: '🔥', bulb: '💡',
};

/** Big emoji shown on a category's card (custom pages can't use VS Code's icon font). */
function emojiFor(icon) {
	return EMOJI[icon] || EMOJI.folder;
}

function escapeHtml(text) {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** Shortens /Users/<you>/Desktop/campus-app to ~/Desktop/campus-app for display. */
function tildify(folder, home) {
	return home && (folder === home || folder.startsWith(home + path.sep)) ? '~' + folder.slice(home.length) : folder;
}

function shortcutBadge(index) {
	return index < 9 ? `<span class="key">${index + 1}</span>` : '';
}

/** First view: one card per category. */
function renderCategoryView(categories, exists, order) {
	const cards = categories.map((category, index) => {
		const folders = category.folders.length
			? order(category.folders).map(folderIndex => category.folders[folderIndex]).map(folder => {
				const missing = !exists(folder);
				return `<li class="${missing ? 'missing' : ''}" title="${escapeHtml(folder)}">${escapeHtml(path.basename(folder))}${missing ? ' <span class="tag">missing</span>' : ''}</li>`;
			}).join('')
			: '<li class="empty">No folders yet. Click to add some</li>';
		return `
			<div class="card" role="button" tabindex="0" data-action="select" data-index="${index}" aria-label="Show ${escapeHtml(category.name)}">
				${shortcutBadge(index)}
				<button class="gear" data-action="edit" data-index="${index}" title="Edit ${escapeHtml(category.name)}" aria-label="Edit ${escapeHtml(category.name)}">⚙</button>
				<div class="emoji">${emojiFor(category.icon)}</div>
				<div class="name">${escapeHtml(category.name)}</div>
				<ul class="folders">${folders}</ul>
			</div>`;
	}).join('');

	return {
		heading: '<h1>Where do you want to work?</h1>',
		sub: 'Click a category to see its folders. Press its number as a shortcut, or P for progress. ⚙ edits a category.',
		progressKey: true,
		cards: `${cards}
			<div class="card add" role="button" tabindex="0" data-action="add" aria-label="Add category">
				<div class="emoji">＋</div>
				<div>Add category</div>
			</div>`,
		count: categories.length,
		hasBack: false,
	};
}

/** Second view: the folders inside one category, each opening on its own, plus "Open all together". */
function renderFolderView(category, index, exists, home, order, lastOpened, now) {
	const available = category.folders.filter(folder => exists(folder));
	// data-folder keeps each folder's original index, so the extension can look it up; the cards
	// themselves (and their number shortcuts) follow the frecency order.
	const cards = order(category.folders).map((folderIndex, position) => {
		const folder = category.folders[folderIndex];
		const missing = !exists(folder);
		const opened = lastOpened(folder);
		return `
			<div class="card folder${missing ? ' is-missing' : ''}" role="button" tabindex="0" data-action="${missing ? 'missing' : 'openFolder'}" data-index="${index}" data-folder="${folderIndex}" aria-label="Open ${escapeHtml(path.basename(folder))}">
				${shortcutBadge(position)}
				<div class="emoji">📂</div>
				<div class="name">${escapeHtml(path.basename(folder))}</div>
				<div class="path" title="${escapeHtml(folder)}">${escapeHtml(tildify(folder, home))}</div>
				<div class="when">${opened ? `Opened ${timeAgo(opened, now)}` : 'Not opened yet'}</div>
				${missing ? '<div class="tag">Folder not found</div>' : ''}
			</div>`;
	}).join('');

	const openAll = available.length > 1
		? `
			<div class="card all" role="button" tabindex="0" data-action="openAll" data-index="${index}" aria-label="Open all folders together">
				<span class="key">A</span>
				<div class="emoji">🗂️</div>
				<div class="name">Open all together</div>
				<div class="path">${available.map(folder => escapeHtml(path.basename(folder))).join(' + ')} in one window</div>
			</div>`
		: '';

	return {
		heading: `
			<button class="back" data-action="back" aria-label="Back to all categories">← All categories</button>
			<h1><span class="h-emoji">${emojiFor(category.icon)}</span>${escapeHtml(category.name)}</h1>`,
		sub: 'Most used first. Click a folder to open it. Press its number as a shortcut, or Esc to go back.',
		cards: `${cards}${openAll}
			<div class="card add" role="button" tabindex="0" data-action="addFolder" data-index="${index}" aria-label="Add folder">
				<div class="emoji">＋</div>
				<div>Add folder</div>
			</div>`,
		count: category.folders.length,
		hasBack: true,
		hasOpenAll: Boolean(openAll),
	};
}

/**
 * The full-page picker shown in the editor area.
 * @param categories the saved categories
 * @param options.nonce random value that lets only this page's own script and styles run
 * @param options.cspSource the webview's resource origin, from VS Code
 * @param options.exists function telling whether a folder still exists on disk
 * @param options.selected index of the category whose folders are shown; omit for the category view
 * @param options.home your home folder, used to shorten paths for display
 * @param options.stats frecency entries per folder path ({ score, lastUpdated })
 * @param options.now current time in ms (passed in so tests are repeatable)
 * @param options.halfLifeMs how quickly old opens fade
 * @param options.sortByFrecency false keeps folders in the order they were added
 */
function renderPage(categories, { nonce, cspSource, exists, selected, home, stats = {}, now = Date.now(), halfLifeMs = 7 * DAY_MS, sortByFrecency = true, tab = 'projects', progress }) {
	const order = folders => orderFolders(folders, stats, now, halfLifeMs, sortByFrecency);
	const lastOpened = folder => (stats[folder] && !stats[folder].seeded ? stats[folder].lastUpdated : undefined);
	let view;
	if (tab === 'progress') {
		view = progress && progress.time
			? require('./progress').renderProgressView(progress, categories, { home, now })
			: { heading: '<h1>Your progress</h1>', sub: 'Loading…', body: '', count: 0, hasBack: true };
	} else if (selected !== undefined && categories[selected]) {
		view = renderFolderView(categories[selected], selected, exists, home, order, lastOpened, now);
	} else {
		view = renderCategoryView(categories, exists, order);
	}
	// Tabs show on the two top-level pages (not inside a category's folder view).
	const showTabs = tab === 'progress' || !(selected !== undefined && categories[selected]);
	const tabs = showTabs
		? `<nav class="tabs">
			<button class="tab${tab === 'progress' ? '' : ' active'}" data-action="tab" data-tab="projects">🗂️ Projects</button>
			<button class="tab${tab === 'progress' ? ' active' : ''}" data-action="tab" data-tab="progress">📊 Progress</button>
		</nav>`
		: '';

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Where do you want to work?</title>
<style nonce="${nonce}">
	body {
		margin: 0;
		background: var(--vscode-editor-background);
		color: var(--vscode-foreground);
		font-family: var(--vscode-font-family);
	}
	main { max-width: 1000px; margin: 0 auto; padding: 72px 32px; }
	h1 { font-size: 34px; font-weight: 600; margin: 0 0 8px; display: flex; align-items: center; gap: 12px; }
	.h-emoji { font-size: 34px; }
	.sub { color: var(--vscode-descriptionForeground); margin: 0 0 40px; font-size: 14px; }
	.back {
		background: none; border: none; cursor: pointer; padding: 4px 8px; margin: 0 0 16px -8px;
		color: var(--vscode-textLink-foreground, var(--vscode-foreground)); font-size: 14px; border-radius: 6px;
		font-family: inherit;
	}
	.back:hover, .back:focus-visible { background: var(--vscode-toolbar-hoverBackground, rgba(127,127,127,.2)); outline: none; }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 18px; }
	.card {
		position: relative;
		min-height: 190px;
		padding: 26px 22px 20px;
		border-radius: 12px;
		background: var(--vscode-editorWidget-background, rgba(127,127,127,.08));
		border: 1px solid var(--vscode-widget-border, rgba(127,127,127,.25));
		cursor: pointer;
		transition: transform .12s ease, border-color .12s ease;
		outline: none;
		box-sizing: border-box;
	}
	.card:hover, .card:focus-visible {
		border-color: var(--vscode-focusBorder);
		transform: translateY(-2px);
	}
	.emoji { font-size: 44px; line-height: 1; margin-bottom: 16px; }
	.name { font-size: 20px; font-weight: 600; margin-bottom: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.path { font-size: 13px; color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.when { font-size: 12px; margin-top: 10px; color: var(--vscode-descriptionForeground); opacity: .85; }
	.folders { list-style: none; margin: 0; padding: 0; font-size: 13px; color: var(--vscode-descriptionForeground); }
	.folders li { padding: 2px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.folders li::before { content: '📂 '; }
	.folders li.empty::before { content: ''; }
	.folders li.empty { font-style: italic; }
	.folders li.missing { text-decoration: line-through; }
	.tag { text-decoration: none; display: inline-block; font-size: 11px; margin-top: 6px; color: var(--vscode-errorForeground); }
	.card.is-missing { opacity: .6; cursor: default; }
	.card.is-missing:hover { transform: none; }
	.card.all { border-color: var(--vscode-focusBorder); }
	.key {
		position: absolute; top: 12px; left: 14px;
		font-size: 11px; padding: 1px 6px; border-radius: 4px;
		color: var(--vscode-descriptionForeground);
		border: 1px solid var(--vscode-widget-border, rgba(127,127,127,.35));
	}
	.gear {
		position: absolute; top: 8px; right: 10px;
		background: none; border: none; cursor: pointer;
		font-size: 18px; color: var(--vscode-descriptionForeground);
		padding: 4px 6px; border-radius: 6px;
	}
	.gear:hover, .gear:focus-visible { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, rgba(127,127,127,.2)); outline: none; }
	.card.add {
		display: flex; flex-direction: column; align-items: center; justify-content: center;
		border-style: dashed; background: transparent; color: var(--vscode-descriptionForeground);
	}
	.card.add .emoji { font-size: 34px; margin-bottom: 8px; }
	.tabs { display: flex; gap: 6px; margin: -40px 0 32px; }
	.tab {
		background: none; border: 1px solid transparent; cursor: pointer; font-family: inherit;
		font-size: 13px; padding: 6px 12px; border-radius: 16px; color: var(--vscode-descriptionForeground);
	}
	.tab:hover, .tab:focus-visible { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, rgba(127,127,127,.2)); outline: none; }
	.tab.active { color: var(--vscode-foreground); border-color: var(--vscode-widget-border, rgba(127,127,127,.35)); background: var(--vscode-editorWidget-background, rgba(127,127,127,.08)); }
	${view.css || ''}
</style>
</head>
<body>
<main>
	${tabs}
	${view.heading}
	<p class="sub">${view.sub}</p>
	${view.body !== undefined ? view.body : `<div class="grid">${view.cards}</div>`}
</main>
<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();
	const count = ${view.count};
	const hasBack = ${view.hasBack};
	const hasOpenAll = ${Boolean(view.hasOpenAll)};
	const progressKey = ${Boolean(view.progressKey)};

	function send(el) {
		const action = el.dataset.action;
		if (!action || action === 'missing') { return; }
		vscode.postMessage({
			type: action,
			index: el.dataset.index === undefined ? undefined : Number(el.dataset.index),
			folder: el.dataset.folder === undefined ? undefined : Number(el.dataset.folder),
			tab: el.dataset.tab,
			path: el.dataset.path,
		});
	}

	document.addEventListener('click', event => {
		const el = event.target.closest('[data-action]');
		if (el) {
			event.preventDefault();
			send(el);
		}
	});

	document.addEventListener('keydown', event => {
		if (event.metaKey || event.ctrlKey || event.altKey) { return; }
		const focused = event.target.closest ? event.target.closest('[data-action]') : null;
		if ((event.key === 'Enter' || event.key === ' ') && focused) {
			event.preventDefault();
			send(focused);
			return;
		}
		if (hasBack && (event.key === 'Escape' || event.key === 'Backspace')) {
			vscode.postMessage({ type: 'back' });
			return;
		}
		if (progressKey && (event.key === 'p' || event.key === 'P')) {
			vscode.postMessage({ type: 'tab', tab: 'progress' });
			return;
		}
		if (hasOpenAll && (event.key === 'a' || event.key === 'A')) {
			const all = document.querySelector('[data-action="openAll"]');
			if (all) { send(all); }
			return;
		}
		const n = Number(event.key);
		if (n >= 1 && n <= Math.min(9, count)) {
			const cards = document.querySelectorAll('.grid > .card:not(.add):not(.all)');
			if (cards[n - 1]) { send(cards[n - 1]); }
		}
	});

	const first = document.querySelector('.grid > .card');
	if (first) { first.focus(); }
</script>
</body>
</html>`;
}

module.exports = {
	defaultCategories, validateCategories, mergeCategories, EMOJI, describe, addUnique, slug, workspaceFileContent, emojiFor, escapeHtml, tildify, renderPage,
	DAY_MS, DEDUPE_MS, currentScore, recordOpen, seedStats, pruneStats, orderFolders, timeAgo,
};
