"""Source controls with synthetic live responses and intercepted native picker requests."""
import unittest

import test_flow_layout as layout


def logs():
    return dict(mode='jsonl', location='CODEX_HOME', indexing=True, files=2000,
                indexed=107, skipped=8, unreadable=3, limited=41,
                note='数据库结构不兼容，正在使用本机日志。')


def database():
    return dict(mode='sqlite', location='自选目录', state='state_12.sqlite',
                history='thread_history_3.sqlite', separate=True, adapted=True)


def sample(source):
    return dict(layout.sample(2, 1), source=source)


@unittest.skipIf(layout.sync_playwright is None, 'Optional Playwright package not installed')
class SourceUITests(unittest.TestCase):
    setUpClass = classmethod(layout.FlowLayoutTests.setUpClass.__func__)
    load = layout.FlowLayoutTests.load

    def test_progress_and_automatic_database_recovery(self):
        data = sample(logs())
        page = self.load(1280, data)
        badge = page.locator('#sourceType')
        progress = page.locator('#sourceProgress')
        self.assertEqual(badge.inner_text(), 'JSONL')
        self.assertIn('正在索引', progress.inner_text())
        self.assertIn('107 / 2000', progress.inner_text())
        self.assertIn('不完整', progress.inner_text())
        progress.click()
        dialog = page.get_by_role('dialog', name='数据源')
        self.assertTrue(dialog.is_visible())
        self.assertIn('JSONL', dialog.locator('#sourceName').inner_text())
        self.assertEqual(dialog.locator('#sourcePlace').inner_text(), 'CODEX_HOME')
        self.assertEqual(dialog.locator('#sourceReason').inner_text(), data['source']['note'])
        files = dialog.locator('#sourceFiles')
        for text in ('3 个文件不可读', '跳过 8 条', '最近 2000 个文件'):
            self.assertIn(text, files.inner_text())
        self.assertEqual(dialog.locator('[data-read=auto]').get_attribute('aria-pressed'), 'true')
        data['source'].update(indexing=False, indexed=1997)
        page.evaluate('sync()')
        self.assertIn('JSONL 模式', progress.inner_text())
        self.assertIn('1997 / 2000', files.inner_text())
        data['source'] = database()
        page.evaluate('sync()')
        self.assertEqual(badge.inner_text(), 'SQLite')
        self.assertTrue(progress.is_hidden())
        self.assertIn('SQLite', dialog.locator('#sourceName').inner_text())
        self.assertNotIn('不兼容', dialog.locator('#sourceReason').inner_text())
        for text in ('state_12.sqlite', 'thread_history_3.sqlite', '独立数据库目录', '已适配字段'):
            self.assertIn(text, files.inner_text())
        page.keyboard.press('Escape')
        self.assertTrue(dialog.is_hidden())

    def test_source_controls_fit_desktop_and_narrow_screens(self):
        data = sample(logs())
        page = self.load(1280, data)
        for source in (logs(), database()):
            data['source'] = source
            page.evaluate('sync()')
            for width, height in ((1280, 800), (390, 844), (320, 568)):
                with self.subTest(mode=source['mode'], width=width):
                    page.set_viewport_size(dict(width=width, height=height))
                    page.get_by_role('button', name='数据源', exact=True).click()
                    page.locator('#sourceTitle').wait_for()
                    problems = page.evaluate("""() => {
                        const issues = [], vw = document.documentElement.clientWidth;
                        const rect = e => e.getBoundingClientRect();
                        const name = e => e.id || e.dataset.dir || e.dataset.read || e.className || e.tagName;
                        if (document.documentElement.scrollWidth > vw + 1) issues.push('page');
                        const dialog = rect(document.querySelector('#sourceDialog'));
                        if (dialog.top < -1 || dialog.bottom > innerHeight + 1) issues.push('dialog height');
                        for (const el of document.querySelectorAll(
                            'header,header button,.topright,#sync,#sourceProgress,.mapName,.mapName h2,' +
                            '#sourceDialog,#sourceDialog :is(h2,h3,button,.split),#sourceName,#sourcePlace,#sourceFiles,#sourceReason'
                        )) {
                            const r = rect(el);
                            if (!r.width) continue;
                            const style = getComputedStyle(el);
                            const ellipsis = el.matches('.mapName h2') && style.textOverflow === 'ellipsis' &&
                                             style.overflowX === 'hidden';
                            if (r.left < -1 || r.right > vw + 1 ||
                                (!ellipsis && el.scrollWidth > el.clientWidth + 1)) issues.push(name(el));
                        }
                        for (const row of document.querySelectorAll(
                            'header,.topright,#sourceDialog .split,#sourceModes,#sourceChoices'
                        )) {
                            const boxes = [...row.children].map(rect).filter(r => r.width);
                            boxes.forEach((a,i) => boxes.slice(i + 1).forEach(b => {
                                if (Math.min(a.right,b.right) > Math.max(a.left,b.left) + 1 &&
                                    Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top) + 1)
                                    issues.push('overlap in ' + name(row));
                            }));
                        }
                        return issues;
                    }""")
                    self.assertFalse(problems, problems)
                    page.locator('#sourceClose').click()
                    self.assertTrue(page.locator('#sourceDialog').is_hidden())

    def test_cancel_and_picker_errors_leave_current_source_intact(self):
        page = self.load(1280, sample(database()))
        page.evaluate("sessionStorage.setItem('boardSource','original')")
        requests = []
        page.route('**/api/source/*', lambda route: requests.append(route))
        page.locator('#chooseSource').click()
        status = page.locator('#sourceStatus')
        for choice, message, response in (
                ('folder', '已取消', dict(status=200, json={'cancelled': True})),
                ('wsl', '未找到发行版', dict(status=400, json={'error': '未找到发行版'})),
                ('folder', '无法连接本机服务', None)):
            with self.subTest(choice=choice, message=message):
                page.locator(f'[data-dir={choice}]').click()
                status.filter(has_text='Windows').wait_for()
                self.assertEqual(page.locator('#sourceDialog button:enabled').count(), 0)
                # Chromium can emit a non-cancelable dialog cancel after repeated Escape.
                for _ in range(3):
                    page.keyboard.press('Escape')
                self.assertTrue(page.locator('#sourceDialog').is_visible())
                route = requests.pop()
                req = route.request
                self.assertEqual(req.url, layout.ORIGIN+'/api/source/'+choice)
                self.assertEqual(req.method, 'POST')
                self.assertIsNone(req.post_data)
                self.assertEqual(req.headers['x-board-key'], 'synthetic')
                self.assertEqual(req.headers['x-board-source'], 'original')
                if response:
                    route.fulfill(**response)
                else:
                    route.abort()
                status.filter(has_text=message).wait_for()
                self.assertEqual(page.locator('#sourceDialog button:disabled').count(), 0)
                self.assertEqual(page.evaluate("sessionStorage.getItem('boardSource')"), 'original')
                self.assertEqual(page.locator('#sourceType').inner_text(), 'SQLite')

    def test_actual_path_is_opt_in_and_late_responses_stay_hidden(self):
        page = self.load(320, sample(database()))
        pending = []
        page.route('**/api/source/location', lambda route: pending.append(route))
        home = 'C:/Synthetic/'+'a'*100+'/.codex'
        location = dict(home=home, database='D:/Synthetic/database')
        reveal = page.locator('#showLocation')
        path = page.locator('#sourcePath')
        page.locator('#chooseSource').click()
        self.assertFalse(pending)
        self.assertTrue(path.is_hidden())
        with page.expect_request('**/api/source/location') as req:
            reveal.click()
        self.assertEqual(req.value.method, 'GET')
        self.assertEqual(req.value.headers['x-board-key'], 'synthetic')
        pending.pop().fulfill(json=location)
        path.wait_for()
        for value in location.values():
            self.assertIn(value, path.inner_text())
        self.assertFalse(path.evaluate('e => e.scrollWidth > e.clientWidth + 1'))
        self.assertEqual(reveal.get_attribute('aria-expanded'), 'true')
        reveal.click()
        self.assertTrue(path.is_hidden())
        self.assertEqual(path.text_content(), '')
        with page.expect_request('**/api/source/location'):
            reveal.click()
        page.locator('#sourceClose').click()
        page.locator('#chooseSource').click()
        pending.pop().fulfill(json=location)
        page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
        self.assertTrue(path.is_hidden())
        self.assertEqual(path.text_content(), '')
        self.assertEqual(reveal.get_attribute('aria-expanded'), 'false')

    def test_discovery_selection_logs_and_reset_only_send_opaque_handles(self):
        page = self.load(390, sample(database()))
        candidate = dict(path='D:/Synthetic/'+'x'*90, id='candidate', summary='SQLite · sessions')
        page.route('**/api/source/discover', lambda r: r.fulfill(
            json=dict(matches=[candidate], message='发现 1 个候选目录。')))
        page.route('**/api/source/select', lambda r: r.fulfill(json=dict(source='opaque-source')))

        def live(route):
            source = logs() if route.request.headers.get('x-board-logs') == '1' else database()
            route.fulfill(json=dict(sample(source), detail=None))

        def change(selector, handle, mode):
            with page.expect_request(lambda r: r.url.startswith(layout.ORIGIN+'/api/live?') and
                                     r.headers.get('x-board-source', '') == handle and
                                     r.headers.get('x-board-logs') == mode) as req:
                page.locator(selector).click()
            self.assertNotIn('Synthetic', req.value.url)
            self.assertNotIn('opaque-source', req.value.url)
            page.locator('#sourceType').filter(has_text='JSONL' if mode == '1' else 'SQLite').wait_for(state='attached')
            self.assertNotIn('Synthetic', page.evaluate('JSON.stringify([sessionStorage,localStorage])'))
            self.assertEqual(page.evaluate("sessionStorage.getItem('boardSource') || ''"), handle)
            page.locator('#chooseSource').click()

        page.route('**/api/live?*', live)
        page.locator('#chooseSource').click()
        with page.expect_request('**/api/source/discover') as discover:
            page.locator('[data-dir=discover]').click()
        self.assertEqual(discover.value.method, 'POST')
        match = page.locator('#sourceMatches button')
        self.assertIn(candidate['path'], match.inner_text())
        self.assertIn(candidate['summary'], match.inner_text())
        self.assertFalse(match.evaluate('e => e.scrollWidth > e.clientWidth + 1'))
        with page.expect_request('**/api/source/select') as select:
            change('#sourceMatches button', 'opaque-source', '0')
        self.assertEqual(select.value.headers['x-board-candidate'], 'candidate')
        self.assertIsNone(select.value.post_data)
        self.assertTrue(page.locator('#sourceMatches').is_hidden())
        change('[data-read=logs]', 'opaque-source', '1')
        self.assertEqual(page.locator('[data-read=logs]').get_attribute('aria-pressed'), 'true')
        change('#sourceReset', '', '0')
        self.assertEqual(page.locator('[data-read=auto]').get_attribute('aria-pressed'), 'true')

    def test_unavailable_source_and_recovery(self):
        page = self.load(1280, sample(database()))
        page.route('**/api/live?*', lambda r: r.fulfill(status=503, json={'error': '数据源暂不可用'}))
        page.evaluate('sync()')
        self.assertEqual(page.locator('#sourceType').inner_text(), '检查')
        self.assertIn('数据源暂不可用', page.locator('#notice').inner_text())
        page.locator('#chooseSource').click()
        self.assertEqual(page.locator('#sourceReason').inner_text(), '数据源暂不可用')
        self.assertFalse(page.locator('#sourceFiles').inner_text())
        page.unroute('**/api/live?*')
        page.evaluate('sync()')
        self.assertTrue(page.locator('#notice').is_hidden())
        self.assertEqual(page.locator('#sourceType').inner_text(), 'SQLite')
