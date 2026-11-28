const test = require('node:test');
const assert = require('node:assert');
const p = require('../progress');
const lib = require('../lib');

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
const NOW = at(2026, 11, 28, 18);
const keys = p.lastDays(NOW, 16 * 7);
const daysAgo = n => keys[keys.length - 1 - n];

const categories = [
	{ name: 'Learning', icon: 'mortar-board', folders: ['/h/system-design'] },
	{ name: 'Startup', icon: 'rocket', folders: ['/h/todo-app', '/h/Desktop/campus-app'] },
];

test('isWorkFile counts your code and docs, not generated or downloaded files', () => {
	for (const f of ['src/app.ts', 'backend/main.py', 'README.md', 'docs/notes.txt', 'Dockerfile', 'app/build.gradle']) {
		assert.ok(p.isWorkFile(f), f);
	}
	for (const f of ['node_modules/x/index.js', 'dist/bundle.js', 'build/out.js', '.git/config', 'venv/lib/a.py', 'logo.png', 'app-release.apk', '.env', 'pkg.egg-info/PKG-INFO', '../outside.js']) {
		assert.ok(!p.isWorkFile(f), f);
	}
});

test('lineDelta: typing Enter adds a line, deleting lines removes them, pasting adds many', () => {
	assert.deepStrictEqual(p.lineDelta([{ startLine: 3, endLine: 3, text: '\n' }]), { added: 1, removed: 0 });
	assert.deepStrictEqual(p.lineDelta([{ startLine: 3, endLine: 6, text: '' }]), { added: 0, removed: 3 });
	assert.deepStrictEqual(p.lineDelta([{ startLine: 0, endLine: 0, text: 'a\nb\nc\nd\n' }]), { added: 4, removed: 0 });
	assert.deepStrictEqual(p.lineDelta([{ startLine: 5, endLine: 5, text: 'x' }]), { added: 0, removed: 0 }, 'typing within a line');
	assert.deepStrictEqual(p.lineDelta([{ startLine: 1, endLine: 2, text: 'one\ntwo\n' }, { startLine: 9, endLine: 9, text: '\n' }]), { added: 3, removed: 1 });
});

test('parseEditLog merges several windows and lists each saved file once', () => {
	const log = [
		'{"p":"/h/todo-app","a":10,"r":2,"f":["src/a.ts"]}',
		'{"p":"/h/todo-app","a":5,"r":0,"f":["src/a.ts","src/b.ts"]}',
		'{"p":"/h/system-design","a":0,"r":0,"f":["notes.md"]}',
		'{"p":"/h/todo-app","a":-4,"r":"x","f":"nope"}',
		'garbage',
	].join('\n');
	const parsed = p.parseEditLog(log);
	assert.deepStrictEqual(parsed['/h/todo-app'], { added: 15, removed: 2, files: ['src/a.ts', 'src/b.ts'] });
	assert.deepStrictEqual(parsed['/h/system-design'], { added: 0, removed: 0, files: ['notes.md'] });
});

test('filesPerDay groups modified times by local day', () => {
	assert.deepStrictEqual(p.filesPerDay([at(2026, 11, 27, 9), at(2026, 11, 27, 23), at(2026, 11, 28, 1)]), { '2026-11-27': 2, '2026-11-28': 1 });
});

test('summarizeActivity: tracked days use your saves, earlier days use the estimate', () => {
	const trackingSince = daysAgo(1);
	const a = p.summarizeActivity({
		categories,
		now: NOW,
		trackingSince,
		timeDays: { [daysAgo(0)]: { '/h/todo-app': 3600 } },
		editDays: {
			[daysAgo(0)]: { '/h/todo-app': { added: 120, removed: 30, files: ['a.ts', 'b.ts', 'c.ts'] } },
			[daysAgo(1)]: { '/h/system-design': { added: 40, removed: 0, files: ['notes.md'] } },
		},
		estimatedDays: {
			[daysAgo(0)]: { '/h/todo-app': 99 },        // ignored: today is tracked
			[daysAgo(2)]: { '/h/system-design': 4 },  // before tracking: used
			[daysAgo(3)]: { '/h/Desktop/campus-app': 7 },
		},
	});
	assert.deepStrictEqual(a.today, { seconds: 3600, files: 3, added: 120, removed: 30, estimated: false });
	assert.strictEqual(a.daily[daysAgo(2)].files, 4);
	assert.strictEqual(a.daily[daysAgo(2)].estimated, true);
	assert.strictEqual(a.week.files, 3 + 1 + 4 + 7);
	assert.strictEqual(a.week.added, 160);
	assert.strictEqual(a.streak, 4, 'today, yesterday, and the two estimated days');
	assert.strictEqual(a.learningStreak, 2, 'Learning yesterday and 2 days ago; today not yet, so it counts from yesterday');
});

test('Learning streak counts consecutive days with Learning work', () => {
	const a = p.summarizeActivity({
		categories,
		now: NOW,
		trackingSince: daysAgo(0),
		editDays: { [daysAgo(0)]: { '/h/system-design': { added: 1, removed: 0, files: ['x.md'] } } },
		estimatedDays: { [daysAgo(1)]: { '/h/system-design': 2 }, [daysAgo(2)]: { '/h/system-design': 1 }, [daysAgo(4)]: { '/h/system-design': 1 } },
	});
	assert.strictEqual(a.learningStreak, 3);
	assert.strictEqual(a.learningName, 'Learning');
});

test('the first tracked day falls back to the estimate when nothing was saved yet', () => {
	const a = p.summarizeActivity({ categories, now: NOW, trackingSince: daysAgo(0), estimatedDays: { [daysAgo(0)]: { '/h/todo-app': 5 } } });
	assert.strictEqual(a.today.files, 5);
});

test('heatmap levels: quiet days 0, busy days scale up to 4', () => {
	const levels = p.activityLevels({
		a: { files: 0, seconds: 0, added: 0, removed: 0 },
		b: { files: 0, seconds: 600, added: 0, removed: 0 },
		c: { files: 1, seconds: 0, added: 0, removed: 0 },
		d: { files: 5, seconds: 0, added: 0, removed: 0 },
		e: { files: 20, seconds: 0, added: 0, removed: 0 },
		f: { files: 80, seconds: 0, added: 0, removed: 0 },
	});
	assert.strictEqual(levels.a, 0);
	assert.strictEqual(levels.b, 1, 'time but no files still shows');
	assert.deepStrictEqual([levels.c, levels.d, levels.e, levels.f], [1, 2, 3, 4]);
	assert.strictEqual(levels.f, 4);
});

test('per-project week table counts each saved file once', () => {
	const a = p.summarizeActivity({
		categories,
		now: NOW,
		trackingSince: daysAgo(6),
		editDays: {
			[daysAgo(0)]: { '/h/todo-app': { added: 5, removed: 1, files: ['a.ts', 'b.ts'] } },
			[daysAgo(1)]: { '/h/todo-app': { added: 7, removed: 0, files: ['a.ts'] } },
		},
		timeDays: { [daysAgo(1)]: { '/h/todo-app': 1200 } },
	});
	assert.deepStrictEqual(a.projects, [{ folder: '/h/todo-app', seconds: 1200, files: 2, added: 12, removed: 1 }]);
});

function render(data) {
	return lib.renderPage(categories, { nonce: 'n', cspSource: 's', exists: () => true, home: '/h', now: NOW, tab: 'progress', progress: data });
}

test('progress page shows edits, heatmap and projects; git hidden when turned off', () => {
	const activity = p.summarizeActivity({
		categories,
		now: NOW,
		trackingSince: daysAgo(0),
		editDays: { [daysAgo(0)]: { '/h/todo-app': { added: 420, removed: 96, files: ['a.ts', 'b.ts'] } } },
		estimatedDays: { [daysAgo(3)]: { '/h/Desktop/campus-app': 12 } },
	});
	const html = render({ time: p.summarizeTime({}, categories, NOW), activity, roadmaps: [], git: null });
	assert.ok(html.includes('2 files changed'));
	assert.ok(html.includes('+420') && html.includes('−96'));
	assert.ok(html.includes('Activity · last 16 weeks'));
	assert.strictEqual((html.match(/class="cell l\d"/g) || []).length, 16 * 7 + 5, 'a cell per day plus 5 legend swatches');
	assert.ok(html.includes('12 files (estimated)'));
	assert.ok(html.includes('Projects · last 7 days'));
	assert.ok(html.includes('>campus-app</a>'));
	assert.ok(!html.includes('Git health'), 'git section hidden');
	assert.ok(!html.includes('uncommitted'));
	assert.ok(!/style="/.test(html));
});

test('git section still appears when turned on', () => {
	const activity = p.summarizeActivity({ categories, now: NOW });
	const html = render({ time: p.summarizeTime({}, categories, NOW), activity, roadmaps: [], git: undefined });
	assert.ok(html.includes('Git health'));
	assert.ok(html.includes('Checking git'));
});
