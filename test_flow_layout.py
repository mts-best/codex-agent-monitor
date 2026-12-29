"""Optional UI tests. Run build_ui.py first, then python -B -m unittest test_flow_layout.

All browser requests are handled in memory, including the synthetic live API.
"""
import base64
import csv
import io
from itertools import permutations
import os
from pathlib import Path
import re
import unittest
from urllib.parse import parse_qs, urlsplit

try:
    from playwright.sync_api import Error, sync_playwright
except ImportError:
    sync_playwright = None


HERE = Path(__file__).resolve().parent
ORIGIN = "https://flow-layout.invalid"
TURN = "00000000-0000-4000-8000-000000000001"


def sample(n, questions, long_names=False):
    start = 1_700_000_000_000
    run = dict(sid="root", tid=TURN, title="合成流转", project="layout", latest=True,
               start=start, end=start+60000, status="done", nq=questions)
    names = ["主代理"] + [f"agent{i}" + ("_development" * 4 if long_names else "")
                          for i in range(n)]
    agents = [dict(id="root" if i == 0 else name, name=name, parent="root" if i else None,
                   spans=[dict(start=start, end=run["end"], last=run["end"], state="done")])
              for i, name in enumerate(names)]
    events = []

    def emit(src, dst, kind):
        events.append(dict(src=src, dst=dst, kind=kind, at=start+100*len(events),
                           text="模拟交付" if kind == "result" else ""))

    for name in names[1:]:
        emit("root", name, "task")
        emit("root", name, "msg")
        emit(name, "root", "msg")
        emit(name, "root", "result")
    for sender, recipient in permutations(names[1:4], 2):
        emit(sender, recipient, "msg")
        emit(sender, recipient, "msg")  # Same direction must still have just one control.
    emit("root", None, "result")
    prompts = [dict(at=start+i*200, text=f"Q{i}"+"W"*66, attachments=1)
               for i in range(questions)]
    detail = dict(run=run, agents=agents, questions=prompts, events=events)
    return dict(now=run["end"], runs=[run], boards=[], detail=detail)


# Bounding boxes are in CSS pixels *after* the SVG viewBox and zoom transforms.
COLLISIONS = """() => {
    const all = sel => [...document.querySelectorAll(sel)];
    const pills = all('.routePill rect');
    const nodes = all('.processor,.hub,.bubble,.answer');
    const name = el => el.closest('[data-id]')?.dataset.id || el.className;
    const hits = [];
    pills.forEach((pill,i) => {
        const a = pill.getBoundingClientRect();
        for (const other of [...nodes, ...pills.slice(i+1)]) {
            const b = other.getBoundingClientRect();
            if (Math.min(a.right,b.right)-Math.max(a.left,b.left) > 0.25 &&
                Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top) > 0.25)
                hits.push([name(pill), name(other)]);
        }
    });
    return hits;
}"""


@unittest.skipIf(sync_playwright is None, "Optional Playwright package not installed")
class FlowLayoutTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        # Permit a local headless Chromium from another Playwright revision.
        cache = Path(os.getenv("PLAYWRIGHT_BROWSERS_PATH") or
                     Path(os.getenv("LOCALAPPDATA") or Path.home()/".cache")/"ms-playwright")
        options = {}
        if not Path(pw.chromium.executable_path).exists():
            shell = next(cache.glob("chromium_headless_shell-*/**/chrome-headless-shell.exe"), None)
            if shell:
                options["executable_path"] = str(shell)
        try:
            cls.browser = pw.chromium.launch(headless=True, **options)
        except Error as exc:
            if "Executable doesn't exist" in str(exc):
                raise unittest.SkipTest("Install Chromium with playwright install chromium") from exc
            raise
        cls.addClassCleanup(cls.browser.close)

    def load(self, width, data):
        assets = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
                  "/app.css": ("app.css", "text/css")}

        def handle(route):
            path = urlsplit(route.request.url).path
            if not route.request.url.startswith(ORIGIN + "/"):
                return route.abort()
            if path == "/api/live":
                query = parse_qs(urlsplit(route.request.url).query)
                return route.fulfill(json=data(query) if callable(data) else data)
            if path in assets:
                filename, mime = assets[path]
                return route.fulfill(body=(HERE/filename).read_bytes(), content_type=mime+"; charset=utf-8")
            return route.abort()

        page = self.browser.new_page(viewport={"width": width, "height": 800}, service_workers="block")
        self.addCleanup(page.close)
        page.set_default_timeout(5000)
        page.route("**/*", handle)
        page.goto(f"{ORIGIN}/#turn={TURN}&key=synthetic")
        page.wait_for_selector(".mapViewport")
        page.evaluate("document.fonts.ready.then(() => true)")
        return page

    def test_optional_quota_windows_on_live_refresh(self):
        data = sample(1, 1)
        now = data["now"]
        short = dict(minutes=300, used=12.5, reset=now+3600000)
        week = dict(minutes=10080, used=0, reset=now+86400000)
        five, seven = ("5小时", "87.5"), ("7天", "100")
        page = self.load(1290, lambda q: data if "turn" in q else dict(data, detail=None))
        page.locator('.mapViews [data-id="work"]').click()
        for view, selector in [(".pulse", ".pulseQ"), (".stats", ".quota")]:
            if view == ".stats":
                page.locator(".brand").click()
            panel = page.locator(view)
            panel.wait_for()
            quota = panel.locator(selector)
            for windows, expected in [
                ([week], [seven]),
                ([week, short], [five, seven]),
                ([short], [five]),
                ([dict(short, reset=now), week], [seven]),
                ([dict(short, reset=now-1)], []),
                ([short, week], [five, seven]),
                (None, []),
            ]:
                with self.subTest(view=view, windows=windows):
                    data["quota"] = dict(at=now, windows=windows) if windows else None
                    page.evaluate("sync()")
                    self.assertEqual(quota.count(), int(bool(expected)))
                    if expected:
                        text = "".join(quota.inner_text().split())
                        self.assertEqual(re.findall(r"(5小时|7天)额度剩余([\d.]+)%", text), expected)
                        self.assertEqual(text.count("额度"), len(expected))

    def test_stable_turn_rail(self):
        a, b = sample(3, 3), sample(0, 1)
        d = b["detail"]
        d["agents"][0]["id"] = "second"
        for event in d["events"]:
            event["src"] = "second"
        other = dict(d["run"], sid="second", tid="b", title="Second")
        d["run"] = other
        series = [dict(a["runs"][0], tid=TURN if i == 24 else "a"+str(i),
                       latest=i == 24, preview=f"第 {i} 轮") for i in range(24, 0, -1)]
        def respond(query):
            tid = query.get("turn", [TURN])[0]
            if tid == "b":
                return dict(b, runs=[other, series[0]])
            active = next(r for r in series if r["tid"] == tid)
            return dict(a, runs=series+[other], detail=dict(a["detail"], run=active))

        page = self.load(1290, respond)
        rail = page.locator(".turnRail")
        x = rail.evaluate("e => e.scrollLeft")
        self.assertGreater(x, 3000)
        self.assertEqual(rail.evaluate("e => getComputedStyle(e).scrollBehavior"), "auto")
        page.locator('.turnStop[data-id="a23"]').click()
        page.locator('.turnStop.here[data-id="a23"]').wait_for()
        self.assertEqual(x, rail.evaluate("e => e.scrollLeft"))
        for mode in ["work", "replay", "review", "logs", "flow"]:
            page.locator(f'.mapViews [data-id="{mode}"]').click()
            self.assertEqual(x, rail.evaluate("e => e.scrollLeft"))
            self.assertEqual(page.locator(".mapIndex").inner_text(), "23")
            self.assertEqual(page.locator("body").evaluate("b=>getComputedStyle(b).backgroundColor"),
                             "rgb(7, 16, 30)")
        rail.evaluate("e => e.scrollLeft-=100")
        left = rail.evaluate("e=>e.scrollLeft")
        series[0]["nq"] = 4
        page.evaluate("sync()")
        self.assertEqual(left, rail.evaluate("e=>e.scrollLeft"))
        for pick, current, pos in [("b", "b", 0), (TURN, "a23", left)]:
            page.locator(".openSide").click()
            page.locator(f'.pick[data-id="{pick}"]').click()
            page.locator(f'.turnStop.here[data-id="{current}"]').wait_for()
            self.assertEqual(rail.evaluate("e=>e.scrollLeft"), pos)
        page.locator('.mapViews [data-id="replay"]').click()
        page.locator('.turnStop[data-id="a22"]').click()
        page.locator('.turnStop.here[data-id="a22"]').wait_for()
        self.assertIn("1 /", page.locator("#playStatus").inner_text())
        self.assertEqual(page.locator(".mapViews .on").get_attribute("data-id"), "replay")

    def test_svg_badges(self):
        for width, n, q in [(1300, 3, 3), (741, 6, 10)]:
            page = self.load(width, sample(n, q))
            for zoom in (0.65, 1, 2):
                with self.subTest(width=width, agents=n, zoom=zoom):
                    page.evaluate("z => {graphState.zoom=z; plotRoute()}", zoom)
                    self.assertEqual(page.locator(".processor").count(), n)
                    self.assertEqual(page.locator(".bubble").count(), q)
                    self.assertEqual(page.locator(".routePill rect").count(), n * 4)
                    self.assertEqual(page.evaluate(COLLISIONS), [])

    def test_directed_links(self):
        data = sample(3, 3)
        page = self.load(1300, data)
        links = page.evaluate("d => Routes.compute(d).links", data["detail"])
        peers = [(i, l) for i, l in enumerate(links) if "root" not in (l["src"], l["dst"])]
        self.assertEqual(len(peers), 6)
        for i, link in peers:
            with self.subTest(link=i):
                button = page.locator(f'.peerList [data-action="inspect"][data-id="l{i}"]')
                self.assertEqual(button.count(), 1)
                button.click()
                notes = page.locator(".routeNotes").text_content()
                self.assertIn(link["src"] + " → " + link["dst"], notes)
                self.assertEqual(button.get_attribute("aria-pressed"), "true")
                endpoints = page.locator(".processor.linked strong").all_text_contents()
                self.assertCountEqual(endpoints, [link["src"], link["dst"]])

    def test_trace_reveals_last_question(self):
        for width in (390, 1300):
            with self.subTest(width=width):
                page = self.load(width, sample(6, 12))
                page.evaluate("""() => {
                    const trace = routeModel(snap.detail).trace;
                    followFlow(trace.findIndex(x => x.k === 'q11'), false);
                }""")
                visible = page.evaluate("""() => {
                    const q = document.querySelector('.mapViewport .picked');
                    const box = q.getBoundingClientRect();
                    return [q.closest('.pocketQ'), q.closest('.mapViewport')]
                        .filter(Boolean).every(el => {
                            const p = el.getBoundingClientRect();
                            return box.top >= p.top-1 && box.bottom <= p.bottom+1 &&
                                   box.left >= p.left-1 && box.right <= p.right+1;
                        });
                }""")
                self.assertTrue(visible)

    def download(self, page, fmt, hide=False):
        page.locator("#hideCopy").set_checked(hide)
        with page.expect_download() as transfer:
            page.locator(f'#flowFiles [data-format="{fmt}"]').click()
        file = transfer.value
        self.assertTrue(file.suggested_filename.endswith("." + fmt))
        self.assertNotIn("合成流转", file.suggested_filename)
        return file.path().read_bytes()

    def test_download_png_from_compact_view(self):
        page = self.load(390, sample(3, 6))
        page.locator('[data-action="flowFiles"]').click()
        png = self.download(page, "png")
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        # Decode the actual downloaded bytes with Chromium, without Pillow.
        width, height = page.evaluate("""async data => {
            const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([raw], {type:'image/png'}));
            const dims = [image.width, image.height];
            image.close();
            return dims;
        }""", base64.b64encode(png).decode("ascii"))
        self.assertGreater(width, 2000)
        self.assertGreater(height, 1200)

    def test_text_downloads_snapshot_privacy_and_csv_fields(self):
        data = sample(3, 2)
        d = data["detail"]
        d["run"]["labelled"] = True
        data["runs"].append(dict(d["run"], tid=TURN[:-1]+"2", latest=False, title="其他轮次"))
        formula = '  =SUM(1,2)\n"中文提问"'
        d["questions"][0]["text"] = formula
        d["questions"][1]["text"] = "http://127.0.0.1:49172/#key=synthetic"
        d["events"].append(dict(at=data["now"]-543, end=data["now"], src="agent1", dst=None,
                                kind="tool", text="执行命令 · 示例程序", status="failed"))
        page = self.load(1300, data)
        for fmt in ("md", "csv"):
            for hide in (False, True):
                with self.subTest(fmt=fmt, hide=hide):
                    page.locator('[data-action="flowFiles"]').click()
                    self.assertIn("第 02 轮", page.locator("#fileScope").inner_text())
                    # Simulate the next live poll while the final export dialog is open.
                    if fmt == "csv" and hide:
                        data["detail"] = sample(1, 1)["detail"]
                        page.evaluate("() => sync()")
                    text = self.download(page, fmt, hide).decode("utf-8-sig")
                    for forbidden in ("synthetic", "127.0.0.1", "其他轮次", TURN):
                        self.assertNotIn(forbidden, text)
                    self.assertIn("执行命令", text)
                    for secret in ("中文提问", "模拟交付", "示例程序"):
                        self.assertEqual(secret in text, not hide)
                    if hide:
                        self.assertIn("正文已隐藏", text)
                        self.assertNotIn("合成流转", text)
                    if fmt == "md":
                        self.assertIn("第 02 轮", text)
                        self.assertIn("工具统计", text)
                        if not hide:
                            self.assertIn("合成流转", text)
                    else:
                        rows = list(csv.DictReader(io.StringIO(text, newline="")))
                        self.assertEqual(len(rows), len(d["questions"])+len(d["events"]))
                        first = next(r for r in rows if r["类型"] == "首问")
                        self.assertEqual(first["内容或工具"], "正文已隐藏" if hide else "'"+formula)
                        tool = next(r for r in rows if r["类型"] == "工具")
                        self.assertEqual((tool["发送方"], tool["状态"], tool["耗时（毫秒）"]),
                                         ("agent1", "失败", "543"))

    def test_mobile_long_words(self):
        data = sample(3, 9, long_names=True)
        for width in (320, 390):
            with self.subTest(width=width):
                page = self.load(width, data)
                for key, text in [("q8", data["detail"]["questions"][-1]["text"]),
                                  ("a1", data["detail"]["agents"][2]["name"])]:
                    page.locator(f'.miniStop[data-id="{key}"]').click()
                    self.assertIn(text, page.locator(".routeNotes").text_content())
                    # .pocketQ is intentionally scrollable. Its cards must fit internally.
                    bad = page.evaluate("""() => [document.documentElement,
                        ...document.querySelectorAll('.mapViewport,.miniStop,.miniEdges button,'+
                          '.peerList button,.routeNotes section')]
                        .filter(e=>e.scrollWidth>e.clientWidth+1)
                        .map(e=>[e.className,e.clientWidth,e.scrollWidth])""")
                    self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
