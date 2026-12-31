"""Playwright exercises the built UI against a real, isolated loopback server."""
import unittest
import zipfile

import test_flow_layout as layout
import test_workflow_api


@unittest.skipIf(layout.sync_playwright is None, 'Optional Playwright package not installed')
class StudioUITests(unittest.TestCase):
    setUpClass = classmethod(layout.FlowLayoutTests.setUpClass.__func__)

    def setUp(self):
        test_workflow_api.WorkflowAPITests.setUp(self)
        self.assertEqual(self.server.library.path, self.library)
        self.assertEqual(self.server.skills_root, self.folder / 'skills')
        self.errors = []

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def load(self, width=1280, height=800):
        page = self.browser.new_page(viewport=dict(width=width, height=height),
                                     accept_downloads=True, service_workers='block')
        self.addCleanup(page.close)
        page.set_default_timeout(12000)
        page.on('pageerror', lambda error: self.errors.append(str(error)))
        page.goto(f'http://127.0.0.1:{self.server.server_port}/#key={self.server.key}')
        page.locator('#sync .dot.live').wait_for(state='attached')
        return page

    def enter(self, page, action):
        button = page.locator(f'#studioLinks [data-studio="{action}"]')
        if not button.is_visible():
            page.locator('header [data-action="menu"]').click()
            button = page.locator(f'#studioDrawer [data-studio="{action}"]')
        button.click()
        page.locator('#studio').wait_for()

    def click(self, page, action):
        page.locator(f'#studio [data-studio="{action}"]').click()
        page.locator('#studio[aria-busy]').wait_for(state='detached')

    def confirm(self, page, action, accept):
        messages = []

        def handle(dialog):
            messages.append(dialog.message)
            if accept:
                dialog.accept()
            else:
                dialog.dismiss()

        page.once('dialog', handle)
        self.click(page, action)
        self.assertEqual(len(messages), 1)
        return messages[0]

    def select_turns(self, page):
        self.enter(page, 'start')
        page.locator('#wbSearch').fill('First')
        self.assertEqual(page.locator('#wbSessions button').count(), 1)
        page.locator('#wbSessions [data-id="root"]').click()
        page.locator('#wbTurns [data-turn="one"]').wait_for(state='attached')
        self.assertTrue(page.locator('#wbTurns [data-turn="two"]').is_checked())
        self.click(page, 'clear')
        self.assertTrue(page.locator('#studio [data-studio="extract"]').is_disabled())
        self.click(page, 'all')
        self.assertEqual(page.locator('#wbTotal').inner_text(), '2 / 24 轮')
        page.locator('.wbMode:has([value="optimized"])').click()

    def test_edit_preview_zip_and_explicit_install(self):
        page = self.load()
        self.select_turns(page)
        with page.expect_request('**/api/workflow/extract') as call:
            self.click(page, 'extract')
        self.assertEqual(call.value.post_data_json,
                         dict(sid='root', turns=['two', 'one'], mode='optimized'))
        self.assertIn('优化复刻', page.locator('.wbSummary').inner_text())
        page.locator('[data-field="title"]').fill('样本报告')
        page.locator('[data-field="slug"]').fill('sample-report')
        page.locator('[data-field="checks"]').fill('核实不同样本的总数')
        steps = page.locator('#wbSteps article')
        count = steps.count()
        self.assertGreater(count, 0)
        self.click(page, 'add')
        self.assertEqual(steps.count(), count + 1)
        steps.last.locator('[data-part="title"]').fill('人工复核全部图例')
        steps.last.locator('[data-part="kind"]').select_option('verify')
        steps.last.locator('[data-studio="up"]').click()
        added = steps.nth(count - 1)
        self.assertEqual(added.locator('[data-part="title"]').input_value(), '人工复核全部图例')
        added.locator('[data-part="selected"]').uncheck()
        ready = page.locator('#studio [data-studio="zip"]:enabled')
        ready.wait_for()
        content = page.locator('#wbContent')
        self.assertNotIn('人工复核全部图例', content.text_content())
        added.locator('[data-part="selected"]').check()
        ready.wait_for()
        self.click(page, 'prompt')
        self.assertIn('人工复核全部图例', content.text_content())
        self.assertTrue(page.locator('#studio [data-studio="install"]').is_hidden())
        self.click(page, 'md')
        markdown = content.text_content()
        self.assertIn('核实不同样本的总数', markdown)
        self.assertNotIn('PRIVATE_', markdown)
        with page.expect_download() as download:
            self.click(page, 'zip')
        self.assertEqual(download.value.suggested_filename, 'sample-report.zip')
        with zipfile.ZipFile(download.value.path()) as archive:
            self.assertEqual(archive.namelist(), ['sample-report/SKILL.md'])
            self.assertEqual(archive.read('sample-report/SKILL.md'), markdown.encode())
        self.assertIn('sample-report/SKILL.md', self.confirm(page, 'install', False))
        self.assertFalse(self.skills.exists())
        with page.expect_request('**/api/workflow/install') as install:
            self.confirm(page, 'install', True)
        self.assertIs(install.value.post_data_json['confirmed'], True)
        installed = self.skills / 'sample-report' / 'SKILL.md'
        self.assertEqual(installed.read_bytes(), markdown.encode())
        self.assertIn('$sample-report', page.locator('#wbInstalled').inner_text())
        self.assertFalse(self.library.exists())

    def test_save_resume_filter_star_copy_and_delete(self):
        page = self.load()
        self.select_turns(page)
        self.click(page, 'extract')
        page.locator('[data-field="title"]').fill('样本图表')
        page.locator('[data-field="tags"]').fill('数量，趋势')
        self.click(page, 'library')
        self.assertIn('0 条经验', page.locator('#wbAmount').inner_text())
        self.assertFalse(self.library.exists())
        self.click(page, 'resume')
        self.assertEqual(page.locator('[data-field="title"]').input_value(), '样本图表')
        self.click(page, 'save')
        self.assertTrue(self.library.is_file())
        self.click(page, 'back')
        self.assertTrue(page.locator('#studio').is_hidden())
        page.reload()
        page.locator('#sync .dot.live').wait_for(state='attached')
        self.enter(page, 'library')
        page.locator('#wbCards [data-card]').wait_for()
        self.click(page, 'star')
        self.assertEqual(page.locator('[data-studio="star"]').get_attribute('aria-pressed'), 'true')
        self.click(page, 'open')
        page.locator('[data-field="title"]').fill('新版本')
        self.click(page, 'save')
        page.locator('[data-field="title"]').fill('独立副本')
        self.click(page, 'copyEntry')
        self.click(page, 'library')
        self.assertEqual(page.locator('#wbCards article').count(), 2)
        page.locator('#wbFilter').fill('趋势')
        self.assertEqual(page.locator('#wbCards article').count(), 2)
        self.click(page, 'favorites')
        self.assertEqual(page.locator('#wbCards article h2').inner_text(), '新版本')
        self.confirm(page, 'delete', False)
        self.assertEqual(page.locator('#wbCards article').count(), 1)
        self.confirm(page, 'delete', True)
        self.assertEqual(page.locator('#wbCards article').count(), 0)
        self.click(page, 'reset')
        self.assertEqual(page.locator('#wbCards article h2').inner_text(), '独立副本')
        self.assertFalse(self.skills.exists())

    def test_combine_graph_provenance_and_persistence(self):
        page = self.load(1440, 900)
        self.select_turns(page)
        self.click(page, 'cross')
        page.locator('#wbSearch').fill('')
        page.locator('#wbSessions [data-id=other]').click()
        page.locator('#wbTurns [data-turn=three]').check()
        self.assertEqual(page.locator('#wbGroups .wbGroup').count(), 2)
        page.locator('[data-studio=earlier]').last.click()
        self.assertIn('Second', page.locator('.wbGroup').first.inner_text())
        page.locator('[data-studio=earlier]').last.click()
        with page.expect_request('**/api/workflow/extract') as call:
            self.click(page, 'extract')
        self.assertEqual([g['sid'] for g in call.value.post_data_json['groups']], ['root','other'])
        self.assertIn('2 个对话', page.locator('.wbSummary').inner_text())
        nodes = page.locator('#wbCanvas [data-node-id]')
        count = nodes.count()
        self.assertGreater(count, 3)
        page.locator('.weTabs [data-val=source]').click()
        page.locator('[data-edit=origin]').first.click()
        page.locator('.weOrigin [data-edit=open]').wait_for()
        self.assertIn('蓝色样本', page.locator('.weOrigin').inner_text())
        self.assertIn('整轮合计', page.locator('.weOrigin').inner_text())
        first = nodes.first.get_attribute('data-node-id')
        nodes.first.drag_to(nodes.nth(1))
        self.assertEqual(nodes.nth(1).get_attribute('data-node-id'), first)
        page.locator('[data-edit=undo]').click()
        self.assertEqual(nodes.first.get_attribute('data-node-id'), first)
        nodes.nth(1).click()
        page.locator('.weTabs [data-val=links]').click()
        page.locator('[data-edit=parallel]').click()
        page.locator('#studio [data-studio=zip]:enabled').wait_for()
        self.assertIn('可并行', page.locator('#wbContent').text_content())
        page.locator('#weParent').select_option(index=count - 1)
        page.locator('[data-edit=link]').click()
        self.assertIn('循环', page.locator('#toast').inner_text())
        page.locator('.weTabs [data-val=edit]').click()
        page.locator('[data-edit-field=title]').fill('复核年度样本数量')
        self.assertEqual(page.locator('#wbSteps [data-part=title]').nth(1).input_value(), '复核年度样本数量')
        page.locator('[data-edit=merge]').click()
        self.assertEqual(nodes.count(), count - 1)
        page.locator('[data-edit=undo]').click()
        self.assertEqual(nodes.count(), count)
        self.click(page, 'save')
        self.click(page, 'library')
        self.click(page, 'open')
        page.locator('#studio [data-studio=zip]:enabled').wait_for()
        self.assertIn('可并行', page.locator('#wbContent').text_content())
        self.assertIn('复核年度样本数量', nodes.nth(1).inner_text())
        page.locator('.weTabs [data-val=source]').click()
        self.assertIn('蓝色样本', page.locator('.weOrigin').inner_text())
        page.locator('[data-edit=origin]').first.click()
        page.locator('[data-edit=open]').first.click()
        self.assertTrue(page.locator('#studio').is_hidden())
        page.locator('#turnNav .turnStop.here').wait_for()
        self.assertEqual(page.locator('#turnNav .turnStop.here').get_attribute('data-id'), 'one')

    def test_long_workflow_edit_beyond_first_page(self):
        for i in range(85):
            self.source.item('root', 'one', 110+i/10, 'agentMessage', phase='commentary',
                             text=f'我先核对第{i}组的样本数量。')
        page = self.load()
        self.select_turns(page)
        self.click(page, 'extract')
        nodes = page.locator('#wbCanvas [data-node-id]')
        self.assertGreater(nodes.count(), 80)
        self.assertEqual(page.locator('#wbSteps article').count(), 12)
        page.locator('#weFind').fill('第80组')
        page.locator('#weFind').press('Enter')
        self.assertIn('第80组', page.locator('[data-edit-field=title]').input_value())
        page.locator('[data-edit-field=title]').fill('独立核验八十组')
        self.click(page, 'save')
        self.click(page, 'library')
        self.click(page, 'open')
        page.locator('#studio [data-studio=zip]:enabled').wait_for()
        self.assertGreater(nodes.count(), 80)
        self.assertIn('独立核验八十组', page.locator('#wbContent').text_content())

    def assert_fits(self, page, screen):
        issues = page.evaluate("""() => {
            const vw = document.documentElement.clientWidth, issues = [];
            if (document.documentElement.scrollWidth > vw + 1) issues.push('page');
            for (const e of document.querySelectorAll(
                'header,header button,header nav,.topright,#studio,#studio *')) {
                const r = e.getBoundingClientRect(), s = getComputedStyle(e);
                if (!r.width || e instanceof SVGElement) continue;
                const label = e.id || e.dataset.studio || e.className || e.tagName;
                if (r.left < -1 || r.right > vw + 1)
                    issues.push([label, 'outside', r.left, r.right]);
                if (e.clientWidth && !e.matches('input,textarea,select') &&
                    s.textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 1)
                    issues.push([label, 'overflow', e.clientWidth, e.scrollWidth]);
            }
            return issues;
        }""")
        self.assertFalse(issues, (screen, issues))

    def test_picker_editor_and_library_fit_desktop_and_narrow_widths(self):
        for width, height in ((1280, 800), (390, 844), (320, 568)):
            with self.subTest(width=width):
                page = self.load(width, height)
                self.select_turns(page)
                self.assert_fits(page, 'picker')
                self.click(page, 'extract')
                page.locator('[data-field="title"]').fill(f'图表 {width} ' + 'W' * 26)
                page.locator('[data-field="tags"]').fill('统计，' + 'W' * 26)
                page.locator('#studio [data-studio="zip"]:enabled').wait_for()
                self.assert_fits(page, 'editor')
                self.click(page, 'save')
                self.assert_fits(page, 'saved editor')
                self.click(page, 'library')
                page.locator('#wbCards article').first.wait_for()
                self.assert_fits(page, 'library')
                page.close()


if __name__ == '__main__':
    unittest.main()
