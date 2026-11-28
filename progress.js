// Progress page: time tracking summaries, git health and roadmap checklists.
// Pure functions only (no VS Code API), so everything here is unit tested with plain Node.
const path = require('path');

/** A day counts towards a streak once you've worked at least this long that day. */
const STREAK_MIN_SECONDS = 5 * 60;

// ---------------------------------------------------------------------------------------------
// Dates and durations
// ---------------------------------------------------------------------------------------------

/** Local-time day key, e.g. "2026-11-28". Used as the name of each day's time log file. */
function dayKey(time) {
	const d = new Date(time);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Day keys for the last `n` days including today, oldest first. Safe across daylight-saving changes. */
function lastDays(now, n) {
	const noon = new Date(now);
	noon.setHours(12, 0, 0, 0);
	const keys = [];
	for (let i = n - 1; i >= 0; i--) {
		const d = new Date(noon);
		d.setDate(noon.getDate() - i);
		keys.push(dayKey(d.getTime()));
	}
	return keys;
}

/** Short weekday name for a day key: "Mon", "Tue", ... */
function weekdayLabel(key) {
	const [y, m, d] = key.split('-').map(Number);
	return new Date(y, m - 1, d, 12).toLocaleDateString('en-US', { weekday: 'short' });
}

/** 0 -> "0m", 45 min -> "45m", 2h 5min -> "2h 05m". */
function formatDuration(seconds) {
	const minutes = Math.floor((seconds || 0) / 60);
	if (minutes < 60) {
		return `${minutes}m`;
	}
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

// ---------------------------------------------------------------------------------------------
// Time tracking
// ---------------------------------------------------------------------------------------------

/**
 * Parses one day's log file. Each line is {"p": "/folder/path", "s": seconds}; a folder can
 * appear on many lines (every window appends its own). Broken lines are skipped.
 */
function parseTimeLog(text) {
	const totals = {};
	for (const line of String(text || '').split('\n')) {
		if (!line.trim()) {
			continue;
		}
		try {
			const { p, s } = JSON.parse(line);
			if (typeof p === 'string' && typeof s === 'number' && s > 0 && s < 86400) {
				totals[p] = (totals[p] || 0) + s;
			}
		} catch {
			// Half-written or corrupted line: ignore it.
		}
	}
	return totals;
}

/** Index of the category a folder belongs to (deepest matching category folder wins), or -1. */
function categoryIndexFor(folder, categories) {
	let best = -1;
	let bestLength = -1;
	categories.forEach((category, index) => {
		for (const root of category.folders) {
			if ((folder === root || folder.startsWith(root + path.sep)) && root.length > bestLength) {
				best = index;
				bestLength = root.length;
			}
		}
	});
	return best;
}

/** Days in a row (ending today, or yesterday if today hasn't reached the minimum yet) meeting `minSeconds`. */
function streak(dailyTotals, now, minSeconds = STREAK_MIN_SECONDS) {
	const keys = lastDays(now, 400).reverse(); // today first
	let start = 0;
	if ((dailyTotals[keys[0]] || 0) < minSeconds) {
		start = 1; // today isn't over yet; don't break the streak for it
	}
	let count = 0;
	for (let i = start; i < keys.length; i++) {
		if ((dailyTotals[keys[i]] || 0) >= minSeconds) {
			count++;
		} else {
			break;
		}
	}
	return count;
}

/**
 * Summary for the progress page.
 * @param days map of day key -> { folderPath: seconds }
 * @param categories the picker's categories (used to group folders)
 */
function summarizeTime(days, categories, now) {
	const week = lastDays(now, 7);
	const today = week[week.length - 1];
	const sumDay = key => Object.values(days[key] || {}).reduce((a, b) => a + b, 0);

	const byDay = week.map(key => ({ key, label: weekdayLabel(key), seconds: sumDay(key) }));
	const byCategory = categories.map(category => ({ name: category.name, icon: category.icon, seconds: 0 }));
	let other = 0;
	const byProject = {};

	for (const key of week) {
		for (const [folder, seconds] of Object.entries(days[key] || {})) {
			const index = categoryIndexFor(folder, categories);
			if (index >= 0) {
				byCategory[index].seconds += seconds;
			} else {
				other += seconds;
			}
			byProject[folder] = (byProject[folder] || 0) + seconds;
		}
	}
	if (other > 0) {
		byCategory.push({ name: 'Other', icon: 'folder', seconds: other });
	}

	// Daily totals over a long window, for streaks: any work, and Learning specifically.
	const learningIndex = categories.findIndex(c => /learn/i.test(c.name));
	const allDaily = {};
	const learningDaily = {};
	for (const [key, folders] of Object.entries(days)) {
		for (const [folder, seconds] of Object.entries(folders)) {
			allDaily[key] = (allDaily[key] || 0) + seconds;
			if (learningIndex >= 0 && categoryIndexFor(folder, categories) === learningIndex) {
				learningDaily[key] = (learningDaily[key] || 0) + seconds;
			}
		}
	}

	return {
		today: sumDay(today),
		week: byDay.reduce((a, d) => a + d.seconds, 0),
		byDay,
		byCategory,
		topProjects: Object.entries(byProject)
			.map(([folder, seconds]) => ({ folder, seconds }))
			.sort((a, b) => b.seconds - a.seconds)
			.slice(0, 5),
		streak: streak(allDaily, now),
		learningStreak: learningIndex >= 0 ? streak(learningDaily, now) : undefined,
		learningName: learningIndex >= 0 ? categories[learningIndex].name : undefined,
	};
}

// ---------------------------------------------------------------------------------------------
// Git health
// ---------------------------------------------------------------------------------------------

/**
 * Parses `git status --porcelain=v1 --branch`: the first line is the branch ("## main...origin/main
 * [ahead 2, behind 1]"); every other line is one changed or untracked file.
 */
function parseGitStatus(output) {
	const lines = String(output || '').split('\n').filter(line => line.length);
	let branch = 'unknown';
	let upstream;
	let ahead = 0;
	let behind = 0;
	let noCommits = false;
	let changes = lines.length;

	if (lines[0] && lines[0].startsWith('## ')) {
		changes--;
		const head = lines[0].slice(3);
		if (head.startsWith('No commits yet on ')) {
			branch = head.slice('No commits yet on '.length);
			noCommits = true;
		} else if (head.startsWith('HEAD (no branch)')) {
			branch = 'detached';
		} else {
			const match = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(head);
			if (match) {
				branch = match[1];
				upstream = match[2];
				const counts = match[3] || '';
				ahead = Number((/ahead (\d+)/.exec(counts) || [])[1] || 0);
				behind = Number((/behind (\d+)/.exec(counts) || [])[1] || 0);
			}
		}
	}
	return { branch, upstream, ahead, behind, changes, noCommits };
}

// ---------------------------------------------------------------------------------------------
// Roadmaps
// ---------------------------------------------------------------------------------------------

/** Counts Markdown checklist items ("- [ ] todo", "- [x] done"), ignoring ones inside code blocks. */
function countChecklist(text) {
	let done = 0;
	let open = 0;
	let inFence = false;
	for (const line of String(text || '').split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			continue;
		}
		const match = /^\s*[-*+]\s+\[([ xX])\]\s+\S/.exec(line);
		if (match) {
			if (match[1] === ' ') {
				open++;
			} else {
				done++;
			}
		}
	}
	return { done, open };
}

// ---------------------------------------------------------------------------------------------
// Edits: files you save and lines you add or remove, per project per day (no git needed)
// ---------------------------------------------------------------------------------------------

/** Folders that hold generated or downloaded files, not your own work. */
const IGNORED_DIRS = new Set([
	'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target', 'venv', '.venv', 'env',
	'__pycache__', '.gradle', 'Pods', 'DerivedData', 'coverage', '.cache', '.turbo', '.idea', '.vscode',
	'.dart_tool', 'vendor', '.svelte-kit', '.parcel-cache', '.pytest_cache', '.mypy_cache', 'egg-info',
]);

/** File types that count as your work (code, docs, config). */
const WORK_EXTENSIONS = new Set([
	'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'java', 'kt', 'kts', 'swift', 'go', 'rs', 'c', 'cc', 'cpp', 'h', 'hpp',
	'cs', 'rb', 'php', 'dart', 'scala', 'vue', 'svelte', 'html', 'css', 'scss', 'sass', 'less', 'sql', 'sh', 'zsh',
	'md', 'mdx', 'txt', 'json', 'yml', 'yaml', 'toml', 'xml', 'gradle', 'ipynb', 'graphql', 'proto', 'tf', 'ini', 'env',
]);

/** True for a project-relative path that's your own work: a known file type, not inside a generated folder. */
function isWorkFile(relativePath) {
	const parts = relativePath.split(/[\\/]/);
	if (parts.some(part => part === '..' || IGNORED_DIRS.has(part) || part.endsWith('.egg-info'))) {
		return false;
	}
	const name = parts[parts.length - 1];
	const dot = name.lastIndexOf('.');
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : name === 'Dockerfile' || name === 'Makefile' ? 'txt' : '';
	return WORK_EXTENSIONS.has(ext);
}

/**
 * Lines added and removed by one editor change event. Each change replaces lines
 * startLine..endLine with `text`: the replaced line breaks are removed, the new ones added.
 */
function lineDelta(changes) {
	let added = 0;
	let removed = 0;
	for (const change of changes) {
		removed += Math.max(0, change.endLine - change.startLine);
		added += (String(change.text).match(/\n/g) || []).length;
	}
	return { added, removed };
}

/**
 * Parses one day's edit log: lines of {"p": project, "a": added, "r": removed, "f": [saved files]}.
 * Returns { project: { added, removed, files: [unique relative paths] } }.
 */
function parseEditLog(text) {
	const projects = {};
	for (const line of String(text || '').split('\n')) {
		if (!line.trim()) {
			continue;
		}
		try {
			const { p, a, r, f } = JSON.parse(line);
			if (typeof p !== 'string') {
				continue;
			}
			const entry = projects[p] || (projects[p] = { added: 0, removed: 0, files: new Set() });
			entry.added += Number.isFinite(a) && a > 0 ? a : 0;
			entry.removed += Number.isFinite(r) && r > 0 ? r : 0;
			for (const file of Array.isArray(f) ? f : []) {
				if (typeof file === 'string') {
					entry.files.add(file);
				}
			}
		} catch {
			// Broken line: skip.
		}
	}
	for (const entry of Object.values(projects)) {
		entry.files = [...entry.files];
	}
	return projects;
}

/** Counts files per day from their last-modified times: { dayKey: count }. */
function filesPerDay(modifiedTimes) {
	const days = {};
	for (const time of modifiedTimes) {
		const key = dayKey(time);
		days[key] = (days[key] || 0) + 1;
	}
	return days;
}

/** Heatmap level 0–4 for each day, GitHub style: quartiles of the busy days' file counts. */
function activityLevels(daily) {
	const counts = Object.values(daily).map(d => d.files).filter(n => n > 0).sort((a, b) => a - b);
	const q = f => (counts.length ? counts[Math.floor(f * (counts.length - 1))] : 0);
	const [q1, q2, q3] = [q(0.25), q(0.5), q(0.75)];
	const levels = {};
	for (const [key, d] of Object.entries(daily)) {
		if (d.files > 0) {
			levels[key] = d.files <= q1 ? 1 : d.files <= q2 ? 2 : d.files <= q3 ? 3 : 4;
		} else {
			levels[key] = d.seconds >= STREAK_MIN_SECONDS || d.added + d.removed > 0 ? 1 : 0;
		}
	}
	return levels;
}

/** A day counts as active (for streaks) with 5+ minutes of time or at least one file changed. */
function isActiveDay(d) {
	return !!d && (d.seconds >= STREAK_MIN_SECONDS || d.files > 0);
}

/**
 * Everything the progress page needs about your daily work.
 * @param timeDays     { dayKey: { folder: seconds } } from time tracking
 * @param editDays     { dayKey: { folder: { added, removed, files } } } from edit tracking
 * @param estimatedDays { dayKey: { folder: files } } from file modified dates (for days before tracking)
 * @param trackingSince day key edit tracking started; earlier days use the estimate
 */
function summarizeActivity({ timeDays = {}, editDays = {}, estimatedDays = {}, trackingSince, categories, now, days = 16 * 7 }) {
	const keys = lastDays(now, days);
	const today = keys[keys.length - 1];
	const since = trackingSince || today;
	const learningIndex = categories.findIndex(c => /learn/i.test(c.name));

	const daily = {};
	const learningDaily = {};
	const weekKeys = new Set(keys.slice(-7));
	const projects = {};
	const project = folder => projects[folder] || (projects[folder] = { folder, seconds: 0, files: new Set(), estimatedFiles: 0, added: 0, removed: 0 });

	for (const key of keys) {
		const day = { seconds: 0, files: 0, added: 0, removed: 0, estimated: key < since };
		const learning = { seconds: 0, files: 0 };
		const inLearning = folder => learningIndex >= 0 && categoryIndexFor(folder, categories) === learningIndex;

		for (const [folder, seconds] of Object.entries(timeDays[key] || {})) {
			day.seconds += seconds;
			if (inLearning(folder)) { learning.seconds += seconds; }
			if (weekKeys.has(key)) { project(folder).seconds += seconds; }
		}

		const tracked = editDays[key] || {};
		const estimated = estimatedDays[key] || {};
		const useEstimate = key < since || (key === since && !Object.keys(tracked).length);
		if (useEstimate) {
			for (const [folder, count] of Object.entries(estimated)) {
				day.files += count;
				if (inLearning(folder)) { learning.files += count; }
				if (weekKeys.has(key)) { project(folder).estimatedFiles += count; }
			}
		} else {
			for (const [folder, entry] of Object.entries(tracked)) {
				day.files += entry.files.length;
				day.added += entry.added;
				day.removed += entry.removed;
				if (inLearning(folder)) { learning.files += entry.files.length; }
				if (weekKeys.has(key)) {
					const p = project(folder);
					entry.files.forEach(f => p.files.add(f));
					p.added += entry.added;
					p.removed += entry.removed;
				}
			}
		}
		daily[key] = day;
		learningDaily[key] = learning;
	}

	const countStreak = map => {
		let start = isActiveDay(map[today]) ? 0 : 1;
		let count = 0;
		for (let i = keys.length - 1 - start; i >= 0; i--) {
			if (isActiveDay(map[keys[i]])) { count++; } else { break; }
		}
		return count;
	};
	const sumWeek = field => keys.slice(-7).reduce((a, k) => a + daily[k][field], 0);

	return {
		daily,
		levels: activityLevels(daily),
		today: daily[today],
		week: { seconds: sumWeek('seconds'), files: sumWeek('files'), added: sumWeek('added'), removed: sumWeek('removed') },
		streak: countStreak(daily),
		learningStreak: learningIndex >= 0 ? countStreak(learningDaily) : undefined,
		learningName: learningIndex >= 0 ? categories[learningIndex].name : undefined,
		projects: Object.values(projects)
			.map(p => ({ folder: p.folder, seconds: p.seconds, files: p.files.size + p.estimatedFiles, added: p.added, removed: p.removed }))
			.filter(p => p.seconds > 0 || p.files > 0)
			.sort((a, b) => (b.seconds - a.seconds) || (b.files - a.files)),
		trackingSince: since,
	};
}

// ---------------------------------------------------------------------------------------------
// The progress page
// ---------------------------------------------------------------------------------------------

const BAR_COLORS = ['--vscode-charts-blue', '--vscode-charts-green', '--vscode-charts-orange', '--vscode-charts-purple', '--vscode-charts-yellow', '--vscode-charts-red'];
const BAR_FALLBACKS = ['#3794ff', '#89d185', '#d18616', '#b180d7', '#cca700', '#f14c4c'];

function barColor(index) {
	const i = index % BAR_COLORS.length;
	return `var(${BAR_COLORS[i]}, ${BAR_FALLBACKS[i]})`;
}

function percent(value, max) {
	return max > 0 ? Math.max(0, Math.min(100, Math.round((value / max) * 100))) : 0;
}

/**
 * Builds the progress view. `data` is { time, git, roadmaps }; `git` and `roadmaps` may still be
 * undefined while they load.
 */
function renderProgressView(data, categories, { home, now }) {
	const { escapeHtml, emojiFor, tildify, timeAgo } = require('./lib'); // lazy: lib requires this file
	const projectName = (folder, label) => escapeHtml(label || path.basename(folder));
	const projectLink = (folder, label) => `<a class="proj" href="#" data-action="openPath" data-path="${escapeHtml(folder)}" title="Open ${escapeHtml(tildify(folder, home))}">${projectName(folder, label)}</a>`;
	const categoryEmoji = folder => {
		const index = categoryIndexFor(folder, categories);
		return index >= 0 ? emojiFor(categories[index].icon) : '📁';
	};
	const time = data.time;

	// Bar sizes become generated CSS classes: the page's security policy blocks inline style="".
	const rules = [];
	const cls = declarations => {
		const name = `d${rules.length}`;
		rules.push(`.${name} { ${declarations} }`);
		return name;
	};

	const activity = data.activity;
	const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
	const lines = d => (d.added || d.removed ? `<span class="plus">+${d.added}</span> <span class="minus">−${d.removed}</span>` : '');

	// --- stat tiles ---
	const tiles = activity
		? [
			{ label: 'Today', value: formatDuration(activity.today.seconds), sub: `${plural(activity.today.files, 'file')} changed ${lines(activity.today)}` },
			{ label: 'Last 7 days', value: formatDuration(activity.week.seconds), sub: `${plural(activity.week.files, 'file')} changed ${lines(activity.week)}` },
			{ label: 'Streak', value: `🔥 ${plural(activity.streak, 'day')}`, sub: 'days in a row with work' },
		]
		: [
			{ label: 'Today', value: formatDuration(time.today) },
			{ label: 'Last 7 days', value: formatDuration(time.week) },
			{ label: 'Streak', value: `🔥 ${plural(time.streak, 'day')}` },
		];
	const learningStreak = activity ? activity.learningStreak : time.learningStreak;
	const learningName = activity ? activity.learningName : time.learningName;
	if (learningStreak !== undefined) {
		tiles.push({ label: `${learningName} streak`, value: `🎓 ${plural(learningStreak, 'day')}`, sub: `days in a row on ${escapeHtml(learningName)}` });
	}
	const tilesHtml = tiles.map(t => `<div class="tile"><div class="tile-label">${escapeHtml(t.label)}</div><div class="tile-value">${t.value}</div>${t.sub ? `<div class="tile-sub">${t.sub}</div>` : ''}</div>`).join('');

	// --- activity heatmap (last 16 weeks, a column per week, Sunday at the top) ---
	let heatmapHtml = '';
	if (activity) {
		const keys = Object.keys(activity.daily);
		const [y, m, d] = keys[0].split('-').map(Number);
		const leadingBlanks = new Date(y, m - 1, d, 12).getDay(); // align the first column to Sunday
		const cells = [];
		for (let i = 0; i < leadingBlanks; i++) {
			cells.push('<div class="cell blank"></div>');
		}
		for (const key of keys) {
			const day = activity.daily[key];
			const detail = [
				day.files ? plural(day.files, 'file') + (day.estimated ? ' (estimated)' : '') : 'no files changed',
				day.added || day.removed ? `+${day.added} −${day.removed} lines` : '',
				day.seconds ? formatDuration(day.seconds) : '',
			].filter(Boolean).join(', ');
			cells.push(`<div class="cell l${activity.levels[key]}" title="${escapeHtml(key)}: ${escapeHtml(detail)}"></div>`);
		}
		heatmapHtml = `
			<div class="heatmap">${cells.join('')}</div>
			<div class="legend">Less <span class="cell l0"></span><span class="cell l1"></span><span class="cell l2"></span><span class="cell l3"></span><span class="cell l4"></span> More
				<span class="muted"> · Days before ${escapeHtml(activity.trackingSince)} are estimated from when your files were last modified.</span></div>`;
	}

	// --- projects this week ---
	let projectsHtml = '';
	if (activity) {
		const rows = activity.projects.map(p => `
			<tr>
				<td>${categoryEmoji(p.folder)} ${projectLink(p.folder)}</td>
				<td class="num">${p.seconds ? formatDuration(p.seconds) : '–'}</td>
				<td class="num">${p.files || '–'}</td>
				<td class="num">${lines(p) || '–'}</td>
			</tr>`).join('');
		projectsHtml = `
			<table>
				<thead><tr><th>Project</th><th class="num">Time</th><th class="num">Files changed</th><th class="num">Lines</th></tr></thead>
				<tbody>${rows || '<tr><td colspan="4" class="muted">No activity in the last 7 days yet.</td></tr>'}</tbody>
			</table>`;
	}

	// --- last 7 days columns ---
	const maxDay = Math.max(...time.byDay.map(d => d.seconds), 0);
	const daysHtml = time.byDay.map(d => `
		<div class="day" title="${escapeHtml(d.key)}: ${formatDuration(d.seconds)}">
			<div class="day-value">${d.seconds ? formatDuration(d.seconds) : ''}</div>
			<div class="day-track"><div class="day-bar ${cls(`height: ${percent(d.seconds, maxDay)}%;`)}"></div></div>
			<div class="day-label">${escapeHtml(d.label)}</div>
		</div>`).join('');

	// --- by category ---
	const maxCategory = Math.max(...time.byCategory.map(c => c.seconds), 0);
	const categoriesHtml = time.byCategory.map((c, i) => `
		<div class="row">
			<div class="row-name">${emojiFor(c.icon)} ${escapeHtml(c.name)}</div>
			<div class="row-track"><div class="row-bar ${cls(`width: ${percent(c.seconds, maxCategory)}%; background: ${barColor(i)};`)}"></div></div>
			<div class="row-value">${formatDuration(c.seconds)}</div>
		</div>`).join('');

	const topHtml = time.topProjects.length
		? time.topProjects.map(p => `<li>${categoryEmoji(p.folder)} ${projectLink(p.folder)} <span class="muted">${formatDuration(p.seconds)}</span></li>`).join('')
		: '<li class="muted">Nothing yet.</li>';

	const timeEmpty = time.week === 0
		? '<p class="note">Tracking just started. As you work, your time, the files you change and the lines you add or remove show up here. Time counts while a VS Code window is focused and you are active, and pauses after 5 idle minutes.</p>'
		: '';

	// --- git health (off unless turned on in settings) ---
	let gitHtml;
	if (data.git === null) {
		gitHtml = '';
	} else if (!data.git) {
		gitHtml = '<p class="muted">Checking git…</p>';
	} else {
		const repos = data.git.filter(g => g.isGit).sort((a, b) => (b.changes - a.changes) || (b.ahead - a.ahead) || a.folder.localeCompare(b.folder));
		const notGit = data.git.filter(g => !g.isGit);
		const changeClass = n => (n >= 50 ? 'bad' : n > 0 ? 'warn' : 'ok');
		const rows = repos.map(g => `
			<tr>
				<td>${categoryEmoji(g.folder)} ${projectLink(g.folder, g.label)}</td>
				<td><code>${escapeHtml(g.branch)}</code></td>
				<td class="num ${changeClass(g.changes)}">${g.changes}${g.changes >= 50 ? ' ⚠️' : ''}</td>
				<td class="num ${g.ahead > 0 ? 'warn' : ''}">${g.upstream ? g.ahead : '<span class="muted" title="No remote branch">–</span>'}</td>
				<td class="num">${g.commitsWeek}</td>
				<td>${g.noCommits ? '<span class="warn">no commits yet</span>' : g.lastCommit ? escapeHtml(timeAgo(g.lastCommit, now)) : '–'}</td>
			</tr>`).join('');
		const risky = repos.filter(g => g.changes >= 50);
		gitHtml = `
			${risky.length ? `<p class="alert">⚠️ ${risky.map(g => `${projectName(g.folder, g.label)} has ${g.changes} uncommitted changes`).join('; ')}. Commit and push so this work is backed up.</p>` : ''}
			<table>
				<thead><tr><th>Project</th><th>Branch</th><th class="num">Uncommitted</th><th class="num">Unpushed</th><th class="num">Commits (7d)</th><th>Last commit</th></tr></thead>
				<tbody>${rows || '<tr><td colspan="6" class="muted">No git repositories in your categories.</td></tr>'}</tbody>
			</table>
			${notGit.length ? `<p class="muted small">Not in git (no history or backup): ${notGit.map(g => projectLink(g.folder)).join(', ')}</p>` : ''}`;
	}

	// --- roadmaps ---
	let roadmapHtml;
	if (!data.roadmaps) {
		roadmapHtml = '<p class="muted">Reading checklists…</p>';
	} else if (!data.roadmaps.length) {
		roadmapHtml = '<p class="muted">No checklists found. Add lines like <code>- [ ] task</code> to a ROADMAP.md or TODO.md in a project to track it here.</p>';
	} else {
		roadmapHtml = data.roadmaps.map(r => {
			const done = r.files.reduce((a, f) => a + f.done, 0);
			const total = r.files.reduce((a, f) => a + f.done + f.open, 0);
			const files = r.files.map(f => `<span class="file">${escapeHtml(f.file)} ${f.done}/${f.done + f.open}</span>`).join('');
			return `
				<div class="roadmap">
					<div class="roadmap-head">${categoryEmoji(r.folder)} ${projectLink(r.folder)} <span class="muted">${done}/${total} done · ${percent(done, total)}%</span></div>
					<div class="row-track wide"><div class="row-bar ${cls(`width: ${percent(done, total)}%; background: ${barColor(1)};`)}"></div></div>
					<div class="files">${files}</div>
				</div>`;
		}).join('');
	}

	return {
		heading: `<h1>Your progress</h1>`,
		sub: `Updated ${new Date(now).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} · <a href="#" data-action="refresh">Refresh</a> · Esc goes back`,
		body: `
			${timeEmpty}
			<section class="tiles">${tilesHtml}</section>
			${heatmapHtml ? `<section><h2>Activity · last 16 weeks</h2>${heatmapHtml}</section>` : ''}
			<div class="two">
				<section><h2>Time · last 7 days</h2><div class="days">${daysHtml}</div></section>
				<section><h2>By category</h2>${categoriesHtml}${activity ? '' : `<h2 class="spaced">Top projects</h2><ul class="top">${topHtml}</ul>`}</section>
			</div>
			${projectsHtml ? `<section><h2>Projects · last 7 days</h2>${projectsHtml}</section>` : ''}
			<section><h2>Roadmaps</h2>${roadmapHtml}</section>
			${gitHtml ? `<section><h2>Git health</h2>${gitHtml}</section>` : ''}`,
		css: PROGRESS_CSS + rules.join('\n'),
		count: 0,
		hasBack: true,
	};
}

/** Extra styles for the progress page (added to the page's style block). */
const PROGRESS_CSS = `
	section { margin-bottom: 36px; }
	h2 { font-size: 15px; font-weight: 600; margin: 0 0 14px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); }
	h2.spaced { margin-top: 26px; }
	.muted { color: var(--vscode-descriptionForeground); }
	.small { font-size: 12px; }
	.note, .alert { padding: 10px 14px; border-radius: 8px; font-size: 13px; margin: 0 0 24px; }
	.note { background: var(--vscode-textBlockQuote-background, rgba(127,127,127,.1)); }
	.alert { background: var(--vscode-inputValidation-warningBackground, rgba(204,167,0,.15)); border: 1px solid var(--vscode-inputValidation-warningBorder, #cca700); margin: 0 0 14px; }
	.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; }
	.tile { padding: 16px 18px; border-radius: 12px; background: var(--vscode-editorWidget-background, rgba(127,127,127,.08)); border: 1px solid var(--vscode-widget-border, rgba(127,127,127,.25)); }
	.tile-label { font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 6px; }
	.tile-value { font-size: 24px; font-weight: 600; }
	.tile-sub { font-size: 12px; margin-top: 6px; color: var(--vscode-descriptionForeground); }
	.plus { color: var(--vscode-charts-green, #89d185); }
	.minus { color: var(--vscode-charts-red, #f14c4c); }
	.heatmap { display: grid; grid-auto-flow: column; grid-template-rows: repeat(7, 13px); grid-auto-columns: 13px; gap: 3px; overflow-x: auto; padding-bottom: 4px; }
	.cell { width: 13px; height: 13px; border-radius: 3px; display: inline-block; vertical-align: middle; }
	.cell.blank { visibility: hidden; }
	.cell.l0 { background: rgba(127,127,127,.15); }
	.cell.l1 { background: color-mix(in srgb, var(--vscode-charts-green, #89d185) 30%, transparent); }
	.cell.l2 { background: color-mix(in srgb, var(--vscode-charts-green, #89d185) 55%, transparent); }
	.cell.l3 { background: color-mix(in srgb, var(--vscode-charts-green, #89d185) 80%, transparent); }
	.cell.l4 { background: var(--vscode-charts-green, #89d185); }
	.legend { font-size: 12px; margin-top: 8px; color: var(--vscode-descriptionForeground); display: flex; align-items: center; gap: 3px; flex-wrap: wrap; }
	.two { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 32px; }
	.days { display: flex; gap: 10px; align-items: flex-end; height: 190px; }
	.day { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; }
	.day-value { font-size: 11px; color: var(--vscode-descriptionForeground); height: 16px; white-space: nowrap; }
	.day-track { flex: 1; width: 100%; display: flex; align-items: flex-end; border-radius: 6px; background: rgba(127,127,127,.08); }
	.day-bar { width: 100%; border-radius: 6px; background: var(--vscode-charts-blue, #3794ff); min-height: 0; }
	.day-label { font-size: 12px; margin-top: 6px; color: var(--vscode-descriptionForeground); }
	.row { display: grid; grid-template-columns: 150px 1fr 64px; gap: 10px; align-items: center; margin-bottom: 10px; font-size: 13px; }
	.row-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.row-track { height: 10px; border-radius: 5px; background: rgba(127,127,127,.12); overflow: hidden; }
	.row-track.wide { margin: 8px 0; }
	.row-bar { height: 100%; border-radius: 5px; }
	.row-value { text-align: right; font-variant-numeric: tabular-nums; }
	.top { list-style: none; margin: 0; padding: 0; font-size: 13px; }
	.top li { padding: 4px 0; }
	a, a.proj { color: var(--vscode-textLink-foreground); text-decoration: none; }
	a:hover { text-decoration: underline; }
	table { width: 100%; border-collapse: collapse; font-size: 13px; }
	th { text-align: left; font-weight: 600; color: var(--vscode-descriptionForeground); padding: 6px 8px; border-bottom: 1px solid var(--vscode-widget-border, rgba(127,127,127,.3)); }
	td { padding: 7px 8px; border-bottom: 1px solid rgba(127,127,127,.12); }
	.num { text-align: right; font-variant-numeric: tabular-nums; }
	td.ok { color: var(--vscode-charts-green, #89d185); }
	.warn { color: var(--vscode-charts-yellow, #cca700); }
	.bad { color: var(--vscode-errorForeground, #f14c4c); font-weight: 600; }
	code { font-family: var(--vscode-editor-font-family); font-size: 12px; }
	.roadmap { margin-bottom: 18px; font-size: 13px; }
	.files { display: flex; flex-wrap: wrap; gap: 8px; }
	.file { font-size: 12px; color: var(--vscode-descriptionForeground); padding: 2px 8px; border-radius: 10px; background: rgba(127,127,127,.12); }
`;

module.exports = {
	STREAK_MIN_SECONDS, dayKey, lastDays, weekdayLabel, formatDuration,
	parseTimeLog, categoryIndexFor, streak, summarizeTime,
	IGNORED_DIRS, isWorkFile, lineDelta, parseEditLog, filesPerDay, activityLevels, isActiveDay, summarizeActivity,
	parseGitStatus, countChecklist, renderProgressView, PROGRESS_CSS,
};
