const test = require('node:test');
const assert = require('node:assert');
const lib = require('../lib');

/** A filled-in set of categories, like a real user's. */
const sample = () => [
	{ name: 'Learning', icon: 'mortar-board', folders: ['/Users/me/system-design', '/Users/me/design-patterns'] },
	{ name: 'Personal projects', icon: 'person', folders: ['/Users/me/vector-db'] },
	{ name: 'Work', icon: 'briefcase', folders: [] },
	{ name: 'Startup', icon: 'rocket', folders: ['/Users/me/todo-app', '/Users/me/Desktop/campus-app', '/Users/me/company-site', '/Users/me/Studio', '/Users/me/studio-docs'] },
];

test('new users start with four empty, generic categories (no personal paths shipped)', () => {
	const categories = lib.defaultCategories();
	assert.deepStrictEqual(categories.map(c => c.name), ['Learning', 'Personal projects', 'Work', 'Startup']);
	assert.ok(categories.every(c => c.folders.length === 0));
	assert.ok(categories.every(c => lib.EMOJI[c.icon]), 'every default icon exists');
});

test('validateCategories accepts a file and cleans it up', () => {
	const clean = lib.validateCategories({ version: 1, categories: [
		{ name: '  Startup ', icon: 'rocket', folders: ['/a', '/b', '/a'] },
		{ name: 'Odd', icon: 'not-an-icon' },
	] });
	assert.deepStrictEqual(clean, [
		{ name: 'Startup', icon: 'rocket', folders: ['/a', '/b'] },
		{ name: 'Odd', icon: 'folder', folders: [] },
	]);
	assert.strictEqual(lib.validateCategories([{ name: 'Bare list', folders: [] }]).length, 1);
});

test('validateCategories rejects broken files with a clear message', () => {
	assert.throws(() => lib.validateCategories({}), /categories/);
	assert.throws(() => lib.validateCategories({ categories: [{ folders: [] }] }), /has no name/);
	assert.throws(() => lib.validateCategories({ categories: [{ name: 'X', folders: [42] }] }), /isn't a path/);
});

test('mergeCategories combines same-named categories and adds new ones', () => {
	const merged = lib.mergeCategories(
		[{ name: 'Startup', icon: 'rocket', folders: ['/a'] }],
		[{ name: 'startup', icon: 'folder', folders: ['/a', '/b'] }, { name: 'Games', icon: 'game', folders: ['/g'] }]
	);
	assert.deepStrictEqual(merged, [
		{ name: 'Startup', icon: 'rocket', folders: ['/a', '/b'] },
		{ name: 'Games', icon: 'game', folders: ['/g'] },
	]);
});

test('describe joins folder names, or explains an empty category', () => {
	assert.strictEqual(lib.describe(['/a/todo-app', '/b/campus-app']), 'todo-app + campus-app');
	assert.match(lib.describe([]), /no folders yet/);
});

test('addUnique skips duplicates and keeps order', () => {
	assert.deepStrictEqual(lib.addUnique(['/a', '/b'], ['/b', '/c', '/a', '/d']), ['/a', '/b', '/c', '/d']);
});

test('slug makes safe file names', () => {
	assert.strictEqual(lib.slug('Personal project'), 'personal-project');
	assert.strictEqual(lib.slug('  Startup!! '), 'startup');
	assert.strictEqual(lib.slug('***'), 'category');
});

test('workspace file lists the folders', () => {
	const ws = JSON.parse(lib.workspaceFileContent(['/a/todo-app', '/b/campus-app']));
	assert.deepStrictEqual(ws.folders, [{ path: '/a/todo-app' }, { path: '/b/campus-app' }]);
	assert.deepStrictEqual(ws.settings, {});
});

test('workspace file keeps your own settings when folders change', () => {
	const previous = JSON.stringify({ folders: [{ path: '/old' }], settings: { 'editor.fontSize': 15 } });
	const ws = JSON.parse(lib.workspaceFileContent(['/new'], previous));
	assert.deepStrictEqual(ws.folders, [{ path: '/new' }]);
	assert.deepStrictEqual(ws.settings, { 'editor.fontSize': 15 });
});

test('unreadable previous workspace file is replaced', () => {
	const ws = JSON.parse(lib.workspaceFileContent(['/x'], '{ not json'));
	assert.deepStrictEqual(ws.folders, [{ path: '/x' }]);
});

test('escapeHtml neutralises markup in names and paths', () => {
	assert.strictEqual(lib.escapeHtml('<b>"x" & \'y\'</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');
});

test('emojiFor maps known icons and falls back to a folder', () => {
	assert.strictEqual(lib.emojiFor('rocket'), '🚀');
	assert.strictEqual(lib.emojiFor('something-else'), '📁');
});

test('renderPage shows every category as a card, plus Add category', () => {
	const categories = sample();
	const html = lib.renderPage(categories, { nonce: 'abc', cspSource: 'vscode-resource:', exists: () => true });
	for (const name of ['Learning', 'Personal projects', 'Work', 'Startup']) {
		assert.ok(html.includes(`>${name}<`), `missing card for ${name}`);
	}
	assert.strictEqual((html.match(/data-action="select"/g) || []).length, 4);
	assert.strictEqual((html.match(/data-action="edit"/g) || []).length, 4);
	assert.ok(html.includes('data-action="add"'));
	assert.ok(html.includes('todo-app') && html.includes('campus-app'));
	assert.ok(html.includes("script-src 'nonce-abc'"));
	assert.ok(!html.includes('All categories'), 'category view has no back button');
});

test('selecting a category shows each folder as its own card, plus Open all together', () => {
	const categories = sample();
	const html = lib.renderPage(categories, { nonce: 'n', cspSource: 's', exists: () => true, selected: 3, home: '/Users/me' });
	assert.ok(html.includes('Startup'));
	assert.ok(html.includes('All categories'), 'has a back button');
	assert.strictEqual((html.match(/data-action="openFolder"/g) || []).length, 5);
	assert.ok(html.includes('data-folder="0"') && html.includes('data-folder="1"'));
	assert.ok(html.includes('>todo-app<') && html.includes('>campus-app<'));
	assert.ok(html.includes('~/Desktop/campus-app'), 'paths are shortened with ~');
	assert.ok(html.includes('class="card all"'));
	assert.ok(html.includes('data-action="addFolder"'));
	assert.ok(!html.includes('data-action="select"'), 'category cards are not shown');
});

test('folder view hides Open all together when only one folder exists', () => {
	const categories = [{ name: 'Startup', icon: 'rocket', folders: ['/a/todo-app', '/a/gone'] }];
	const html = lib.renderPage(categories, { nonce: 'n', cspSource: 's', exists: f => f !== '/a/gone', selected: 0, home: '/a' });
	assert.ok(!html.includes('class="card all"'));
	assert.ok(html.includes('data-action="missing"'), 'missing folder card does nothing when clicked');
	assert.ok(html.includes('Folder not found'));
});

test('an out-of-range selection falls back to the category view', () => {
	const html = lib.renderPage(sample(), { nonce: 'n', cspSource: 's', exists: () => true, selected: 99 });
	assert.strictEqual((html.match(/data-action="select"/g) || []).length, 4);
});

test('tildify shortens paths inside home only', () => {
	assert.strictEqual(lib.tildify('/Users/me/Desktop/campus-app', '/Users/me'), '~/Desktop/campus-app');
	assert.strictEqual(lib.tildify('/Users/meow/x', '/Users/me'), '/Users/meow/x');
	assert.strictEqual(lib.tildify('/opt/x', undefined), '/opt/x');
});

test('renderPage marks missing folders and escapes user text', () => {
	const html = lib.renderPage(
		[{ name: '<img src=x>', icon: 'folder', folders: ['/gone/old-project'] }],
		{ nonce: 'n', cspSource: 'src', exists: () => false }
	);
	assert.ok(html.includes('class="missing"'));
	assert.ok(html.includes('&lt;img src=x&gt;'));
	assert.ok(!html.includes('<img src=x>'));
});

// ---- frecency ----
const DAY = lib.DAY_MS;
const WEEK = 7 * DAY;

test('score halves every half-life', () => {
	const entry = { score: 8, lastUpdated: 0 };
	assert.strictEqual(lib.currentScore(entry, 0, WEEK), 8);
	assert.ok(Math.abs(lib.currentScore(entry, WEEK, WEEK) - 4) < 1e-9);
	assert.ok(Math.abs(lib.currentScore(entry, 2 * WEEK, WEEK) - 2) < 1e-9);
	assert.strictEqual(lib.currentScore(undefined, 5, WEEK), 0);
});

test('recordOpen decays then adds 1', () => {
	const first = lib.recordOpen(undefined, 0, WEEK);
	assert.deepStrictEqual(first, { score: 1, lastUpdated: 0 });
	const second = lib.recordOpen(first, WEEK, WEEK);
	assert.ok(Math.abs(second.score - 1.5) < 1e-9);
	assert.strictEqual(second.lastUpdated, WEEK);
});

test('reopening within 30 minutes does not count twice', () => {
	const first = lib.recordOpen(undefined, 0, WEEK);
	assert.strictEqual(lib.recordOpen(first, 10 * 60 * 1000, WEEK), first);
	assert.ok(lib.recordOpen(first, lib.DEDUPE_MS + 1, WEEK).score > 1);
});

test('often-used folder beats a once-used one, but old use fades', () => {
	const now = 30 * DAY;
	const stats = {
		'/often-old': { score: 10, lastUpdated: 0 },   // 10 opens a month ago -> ~0.5 now
		'/once-today': { score: 1, lastUpdated: now },  // 1 open today -> 1
		'/often-recent': { score: 5, lastUpdated: now - DAY },
	};
	const folders = ['/often-old', '/never', '/once-today', '/often-recent'];
	const order = lib.orderFolders(folders, stats, now, WEEK).map(i => folders[i]);
	assert.deepStrictEqual(order, ['/often-recent', '/once-today', '/often-old', '/never']);
});

test('never-opened folders keep their original order; manual mode keeps everything', () => {
	const folders = ['/a', '/b', '/c'];
	assert.deepStrictEqual(lib.orderFolders(folders, {}, 0, WEEK), [0, 1, 2]);
	const stats = { '/c': { score: 3, lastUpdated: 0 } };
	assert.deepStrictEqual(lib.orderFolders(folders, stats, 0, WEEK), [2, 0, 1]);
	assert.deepStrictEqual(lib.orderFolders(folders, stats, 0, WEEK, false), [0, 1, 2]);
});

test('seedStats ranks Recent folders without overriding real scores', () => {
	const now = 100 * DAY;
	const real = { '/b': { score: 4, lastUpdated: now } };
	const seeded = lib.seedStats(real, ['/a', '/b', '/c'], now);
	assert.strictEqual(seeded['/b'], real['/b']);
	assert.ok(seeded['/a'].seeded && seeded['/c'].seeded);
	assert.ok(seeded['/a'].score > seeded['/c'].score);
	assert.ok(seeded['/a'].score < 1, 'a seed is worth less than one real open');
	// the next real open of a seeded folder counts
	assert.ok(lib.recordOpen(seeded['/a'], now, WEEK).score > 1);
	assert.ok(!lib.recordOpen(seeded['/a'], now, WEEK).seeded);
});

test('pruneStats drops faded folders', () => {
	const now = 100 * DAY;
	const kept = lib.pruneStats({ '/old': { score: 1, lastUpdated: 0 }, '/new': { score: 1, lastUpdated: now } }, now, WEEK);
	assert.deepStrictEqual(Object.keys(kept), ['/new']);
});

test('timeAgo reads naturally', () => {
	const now = 1000 * DAY;
	assert.strictEqual(lib.timeAgo(now - 5000, now), 'just now');
	assert.strictEqual(lib.timeAgo(now - 5 * 60000, now), '5 min ago');
	assert.strictEqual(lib.timeAgo(now - 3 * 3600000, now), '3 hours ago');
	assert.strictEqual(lib.timeAgo(now - DAY, now), 'yesterday');
	assert.strictEqual(lib.timeAgo(now - 4 * DAY, now), '4 days ago');
	assert.strictEqual(lib.timeAgo(now - 21 * DAY, now), '3 weeks ago');
});

test('folder view puts the most used folder first, with matching shortcut numbers', () => {
	const categories = [{ name: 'Learning', icon: 'mortar-board', folders: ['/h/design-patterns', '/h/system-design', '/h/split-wise'] }];
	const now = 50 * DAY;
	const stats = {
		'/h/system-design': { score: 6, lastUpdated: now - DAY },
		'/h/split-wise': { score: 0.5, lastUpdated: now - 31 * 60000, seeded: true },
	};
	const html = lib.renderPage(categories, { nonce: 'n', cspSource: 's', exists: () => true, selected: 0, home: '/h', stats, now });
	const shown = [...html.matchAll(/<div class="name">([^<]+)<\/div>/g)].map(m => m[1]);
	assert.deepStrictEqual(shown.slice(0, 3), ['system-design', 'split-wise', 'design-patterns']);
	// data-folder still points at each folder's original position
	assert.ok(html.indexOf('data-folder="1"') < html.indexOf('data-folder="2"'));
	assert.ok(html.indexOf('data-folder="2"') < html.indexOf('data-folder="0"'));
	assert.ok(html.includes('Opened yesterday'));
	assert.strictEqual((html.match(/Not opened yet/g) || []).length, 2, 'seeded and never-opened folders show no fake time');
});
