"""Run with python -B -m unittest -v test_diagnostics from this directory."""
import http.client
import json
import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import board


class ReadErrorTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name) / 'PRIVATE_HOME'
        self.home.mkdir()

    def check_diagnostic(self, code, exc, *hints):
        before = set(self.home.rglob('*'))
        result = board.read_error(self.home, exc)
        self.assertEqual(before, set(self.home.rglob('*')))
        self.assertEqual(result['code'], code)
        self.assertRegex(result['error'], r'[一-鿿]')
        for hint in hints:
            self.assertIn(hint, result['error'])
        self.assertNotIn(self.home.name, str(result))
        self.assertNotIn(str(exc), str(result))

    def test_missing_files_and_alternative_version(self):
        exc = sqlite3.OperationalError(f'unable to open database file in {self.home}')
        self.check_diagnostic('missing', exc, 'state_5.sqlite', 'thread_history_1.sqlite')
        sessions = self.home / 'sessions'
        sessions.mkdir()
        self.check_diagnostic('missing', exc, 'sessions')
        sessions.rmdir()
        state = self.home / 'state_5.sqlite'
        state.touch()
        self.check_diagnostic('missing', exc, 'thread_history_1.sqlite')
        state.rename(self.home / 'state_6.sqlite')
        self.check_diagnostic('version', exc)

    def test_failures_with_both_databases_present(self):
        for name in ('state_5.sqlite', 'thread_history_1.sqlite'):
            (self.home / name).touch()
        for code, exc in (
            ('busy', sqlite3.OperationalError('database is locked')),
            ('schema', sqlite3.OperationalError('no such column: t.test')),
            ('permission', PermissionError(f'access denied to {self.home}')),
        ):
            with self.subTest(code=code):
                self.check_diagnostic(code, exc)

    def test_live_api_requires_key_and_reports_missing_files_without_creating_them(self):
        with board.LocalServer(('127.0.0.1', 0), board.Handler) as server:
            server.reader = board.Reader(self.home)
            server.key = 'test-only'
            for key, status in [('', 403), ('test-only', 503)]:
                client = http.client.HTTPConnection(*server.server_address, timeout=4)
                worker = threading.Thread(target=server.handle_request, daemon=True)
                worker.start()
                try:
                    client.request('GET', '/api/live', headers={'X-Board-Key': key})
                    response = client.getresponse()
                    body = json.loads(response.read())
                    self.assertEqual(response.status, status)
                    if key:
                        self.assertEqual(body['code'], 'missing')
                        self.assertNotIn(self.home.name, str(body))
                    else:
                        self.assertNotIn('sqlite', str(body))
                finally:
                    client.close()
                    worker.join(4)
            self.assertEqual(list(self.home.iterdir()), [])

    @unittest.skipUnless(os.name == 'nt', 'Windows launcher')
    def test_drop_folder_uses_its_own_instance_without_changing_home(self):
        import windows_main
        folder = self.home/'带 空格'
        folder.mkdir()
        with patch.object(board, 'HOME', self.home), patch.object(board, 'serve') as serve:
            windows_main.main(str(folder))
            self.assertEqual(serve.call_args.kwargs['home'], folder)
            self.assertEqual(board.HOME, self.home)
            with patch.object(windows_main, 'alert') as alert:
                windows_main.main(str(folder/'missing'))
                alert.assert_called_once()
                serve.assert_called_once()
