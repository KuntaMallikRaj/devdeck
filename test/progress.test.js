const test = require('node:test');
const assert = require('node:assert');
const p = require('../progress');
const lib = require('../lib');

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
const NOW = at(2026, 11, 28, 18); // a Saturday evening

const categories = [
	{ name: 'Learning', icon: 'mortar-board', folders: ['/h/system-design', '/h/design-patterns'] },
	{ name: 'Startup', icon: 'rocket', folders: ['/h/todo-app', '/h/Desktop/campus-app'] },
];

// ---- dates and durations ----

test('dayKey and lastDays use local dates, oldest first', () => {
	assert.strictEqual(p.dayKey(NOW), '2026-11-28');
	assert.deepStrictEqual(p.lastDays(NOW, 3), ['2026-11-26', '2026-11-27', '2026-11-28']);
	assert.deepStrictEqual(p.lastDays(at(2026, 3, 1), 2), ['2026-02-28', '2026-03-01']);
	assert.strictEqual(p.weekdayLabel('2026-11-28'), 'Sat');
});

test('formatDuration', () => {
	assert.strictEqual(p.formatDuration(0), '0m');
	assert.strictEqual(p.formatDuration(45 * 60), '45m');
	assert.strictEqual(p.formatDuration(2 * 3600 + 5 * 60 + 30), '2h 05m');
});

// ---- time logs ----

test('parseTimeLog adds up lines from several windows and skips broken ones', () => {
	const text = [
		'{"p":"/h/todo-app","s":60}',
		'{"p":"/h/todo-app","s":15}',
		'{"p":"/h/system-design","s":30}',
		'{"p":"/h/todo-app","s":-5}',
		'{not json',
		'{"p":"/h/x"',
		'',
	].join('\n');
	assert.deepStrictEqual(p.parseTimeLog(text), { '/h/todo-app': 75, '/h/system-design': 30 });
});

test('categoryIndexFor matches a folder or anything inside it, not look-alike names', () => {
	assert.strictEqual(p.categoryIndexFor('/h/todo-app', categories), 1);
	assert.strictEqual(p.categoryIndexFor('/h/todo-app/frontend', categories), 1);
	assert.strictEqual(p.categoryIndexFor('/h/todo-app-old', categories), -1);
	assert.strictEqual(p.categoryIndexFor('/elsewhere', categories), -1);
});

test('streak counts days in a row, and today not being done yet does not break it', () => {
	const day = k => p.lastDays(NOW, 10)[10 - 1 - k]; // k days ago
	const totals = { [day(1)]: 600, [day(2)]: 600, [day(3)]: 600, [day(5)]: 600 };
	assert.strictEqual(p.streak(totals, NOW), 3, 'yesterday, 2 and 3 days ago; gap at 4');
	totals[day(0)] = 900;
	assert.strictEqual(p.streak(totals, NOW), 4, 'today counts once it passes the minimum');
	totals[day(0)] = 60;
	assert.strictEqual(p.streak(totals, NOW), 3, 'a 1-minute day is not a streak day');
	assert.strictEqual(p.streak({}, NOW), 0);
});

test('summarizeTime groups the last 7 days by day, category and project', () => {
	const keys = p.lastDays(NOW, 8);
	const days = {
		[keys[0]]: { '/h/todo-app': 9999 },                        // 8 days ago: outside the week
		[keys[6]]: { '/h/system-design': 1800, '/h/todo-app': 3600 }, // yesterday
		[keys[7]]: { '/h/todo-app/frontend': 600, '/tmp/other': 300 }, // today
	};
	const s = p.summarizeTime(days, categories, NOW);
	assert.strictEqual(s.today, 900);
	assert.strictEqual(s.week, 1800 + 3600 + 600 + 300);
	assert.strictEqual(s.byDay.length, 7);
	assert.strictEqual(s.byDay[6].label, 'Sat');
	assert.deepStrictEqual(s.byCategory.map(c => [c.name, c.seconds]), [['Learning', 1800], ['Startup', 4200], ['Other', 300]]);
	assert.strictEqual(s.topProjects[0].folder, '/h/todo-app');
	assert.strictEqual(s.streak, 2);
	assert.strictEqual(s.learningName, 'Learning');
	assert.strictEqual(s.learningStreak, 1, 'Learning only yesterday; today is not over yet');
});

// ---- git ----

test('parseGitStatus reads branch, upstream, ahead/behind and change count', () => {
	const out = '## main...origin/main [ahead 2, behind 1]\n M src/a.ts\n?? notes.md\nA  b.ts\n';
	assert.deepStrictEqual(p.parseGitStatus(out), { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1, changes: 3, noCommits: false });
});

test('parseGitStatus handles no upstream, no commits and detached HEAD', () => {
	assert.deepStrictEqual(p.parseGitStatus('## feature/x\n'), { branch: 'feature/x', upstream: undefined, ahead: 0, behind: 0, changes: 0, noCommits: false });
	const fresh = p.parseGitStatus('## No commits yet on main\n?? a\n?? b\n');
	assert.strictEqual(fresh.noCommits, true);
	assert.strictEqual(fresh.branch, 'main');
	assert.strictEqual(fresh.changes, 2);
	assert.strictEqual(p.parseGitStatus('## HEAD (no branch)\n').branch, 'detached');
});

// ---- roadmaps ----

test('countChecklist counts done and open items, ignoring code blocks', () => {
	const md = [
		'# Roadmap',
		'- [x] HNSW index',
		'- [ ] Streaming updates',
		'  * [X] nested done',
		'+ [ ] plus bullet',
		'```',
		'- [ ] example inside code, not a task',
		'```',
		'- [] not a checkbox',
		'- [ ]',
	].join('\n');
	assert.deepStrictEqual(p.countChecklist(md), { done: 2, open: 2 });
});

// ---- page ----

function page(progress) {
	return lib.renderPage(categories, {
		nonce: 'n', cspSource: 's', exists: () => true, home: '/h', now: NOW, tab: 'progress', progress,
	});
}

test('progress page shows tiles, days, categories, git and roadmaps', () => {
	const keys = p.lastDays(NOW, 2);
	const time = p.summarizeTime({ [keys[0]]: { '/h/todo-app': 7200 }, [keys[1]]: { '/h/system-design': 1200 } }, categories, NOW);
	const html = page({
		time,
		git: [
			{ folder: '/h/todo-app', isGit: true, branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0, changes: 318, commitsWeek: 0, lastCommit: NOW - 3 * lib.DAY_MS },
			{ folder: '/h/system-design', isGit: true, branch: 'dev', ahead: 0, behind: 0, changes: 0, commitsWeek: 4, lastCommit: NOW - 3600 * 1000 },
			{ folder: '/h/Desktop/campus-app', isGit: false },
		],
		roadmaps: [{ folder: '/h/design-patterns', files: [{ file: 'ROADMAP.md', done: 3, open: 7 }] }],
	});
	assert.ok(html.includes('Your progress'));
	assert.ok(html.includes('📊 Progress') && html.includes('class="tab active" data-action="tab" data-tab="progress"'));
	assert.ok(html.includes('2h 20m'), 'week total');
	assert.ok(html.includes('20m'), 'today');
	assert.ok(html.includes('todo-app has 318 uncommitted changes'), 'warns about risky repos');
	assert.ok(html.indexOf('>todo-app<') < html.indexOf('>system-design</a></td>'), 'most uncommitted first');
	assert.ok(html.includes('Not in git'), 'lists non-git folders');
	assert.ok(html.includes('3/10 done · 30%'));
	assert.ok(html.includes('data-action="openPath" data-path="/h/todo-app"'));
	assert.ok(!/style="/.test(html), 'no inline style attributes (blocked by the page security policy)');
	assert.ok(/\.d\d+ \{ height: \d+%; \}/.test(html), 'bar sizes are generated CSS classes');
});

test('progress page while git and roadmaps are still loading, with no time yet', () => {
	const html = page({ time: p.summarizeTime({}, categories, NOW) });
	assert.ok(html.includes('Checking git'));
	assert.ok(html.includes('Reading checklists'));
	assert.ok(html.includes('Tracking just started'));
});

test('progress page escapes branch names and paths', () => {
	const html = page({
		time: p.summarizeTime({}, categories, NOW),
		git: [{ folder: '/h/<b>evil</b>', isGit: true, branch: '<script>x</script>', ahead: 0, behind: 0, changes: 0, commitsWeek: 0 }],
		roadmaps: [],
	});
	assert.ok(!html.includes('<script>x</script>'));
	assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
	assert.ok(!html.includes('<b>evil</b>'));
});

test('projects page has the tabs; a category folder view does not', () => {
	const base = { nonce: 'n', cspSource: 's', exists: () => true, home: '/h', now: NOW };
	assert.ok(lib.renderPage(categories, base).includes('data-tab="progress"'));
	assert.ok(!lib.renderPage(categories, { ...base, selected: 0 }).includes('data-tab="progress"'));
});

test('a repo found inside a category folder shows with its parent/child label', () => {
	const html = page({
		time: p.summarizeTime({}, categories, NOW),
		git: [{ folder: '/h/todo-app/inner', label: 'todo-app/inner', isGit: true, branch: 'main', ahead: 0, behind: 0, changes: 60, commitsWeek: 0 }],
		roadmaps: [],
	});
	assert.ok(html.includes('>todo-app/inner</a>'));
	assert.ok(html.includes('todo-app/inner has 60 uncommitted changes'));
});
