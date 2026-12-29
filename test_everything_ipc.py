"""Synthetic Everything packet and native WM_COPYDATA tests. No actual search."""
import ctypes as c
import os
from pathlib import Path
import struct
import threading
import time
import unittest
from unittest.mock import Mock, patch

import everything_ipc as ipc


def listing(*entries):
    count = len(entries)
    folders = sum(bool(flags & 1) for flags, name, parent in entries)
    header = struct.pack('<7I', folders, count - folders, count, folders, count - folders, count, 0)
    records, strings = bytearray(), bytearray()

    def add(value):
        position = 28 + 12 * count + len(strings)
        strings.extend((value + '\0').encode('utf-16-le'))
        return position

    for flags, name, directory in entries:
        records.extend(struct.pack('<III', flags, add(name), add(directory)))
    return header + records + strings


class PacketTests(unittest.TestCase):
    def test_queryw_uses_fixed_width_and_terminated_unicode(self):
        query = ipc._packet(0x112345678, 5, ipc._QUERIES[0])
        self.assertEqual(struct.unpack_from('<5I', query), (0x12345678, 5, 8, 0, 256))
        self.assertEqual(query[20:].decode('utf-16-le'), ipc._QUERIES[0] + '\0')
        with self.assertRaises(TypeError):
            ipc.find('browser-provided')

    def test_valid_names_and_item_types_only_without_opening_files(self):
        parent = r'C:\A一A一 中文📦'
        db = ['state.sqlite', 'state_5.sqlite', 'thread_history.sqlite', 'thread_history_12.sqlite']
        bad = ['.codex', 'state_.sqlite', 'state_5.sqlite-wal', 'thread_history_1.sqlite-journal',
               'state_5.db', r'..\state.sqlite', 'auth.json', 'rollout-1.jsonl']
        data = listing((1, '.codex', parent), (1, 'state.sqlite', parent),
                       *((0, name, parent) for name in db + bad), (0, 'state.sqlite', 'relative'))
        with patch.object(Path, 'stat') as stat, patch.object(Path, 'open') as read:
            paths = ipc._decode(data, False)
        self.assertEqual(paths, [Path(parent + '\\' + name) for name in ['.codex', *db]])
        stat.assert_not_called()
        read.assert_not_called()

    def test_rollouts_only_in_sessions(self):
        self.assertEqual(ipc._QUERIES[1], r'^rollout-.+\.jsonl$')
        data = listing((0, 'rollout-good.jsonl', r'D:\sessions\2026\10\01'),
                       (0, 'rollout-old.jsonl', r'D:\archived_sessions'),
                       (0, r'rollout-subdir\other.jsonl', r'D:\sessions'),
                       (0, 'rollout-subdir/other.jsonl', r'D:\sessions'),
                       (1, 'rollout-folder.jsonl', r'D:\sessions'),
                       (0, 'unrelated.jsonl', r'D:\sessions'),
                       (0, 'state.sqlite', r'D:\sessions'))
        self.assertEqual(ipc._decode(data, True), [Path(r'D:\sessions\2026\10\01\rollout-good.jsonl')])
        self.assertEqual(ipc._decode(listing(), False), [])

    def test_malformed_response_rejected_without_exposing_values(self):
        good = listing((1, '.codex', r'C:\PRIVATE'))
        malformed = [b'', good[:21], good[:-2], good[:-1], good[:28],
                     listing(*[(1, '.codex', 'C:')] * 257)]
        for position, number in [(20, 0xffffffff), (24, 1), (32, 0), (36, 41), (36, 99999)]:
            bad = bytearray(good)
            struct.pack_into('<I', bad, position, number)
            malformed.append(bytes(bad))
        for i, bad in enumerate(malformed):
            with self.subTest(index=i), self.assertRaises(ipc.EverythingError) as failure:
                ipc._decode(bad, False)
            self.assertNotIn('PRIVATE', str(failure.exception))


@unittest.skipUnless(os.name == 'nt', 'Native Windows IPC')
class NativeTests(unittest.TestCase):
    def test_unavailable_and_os_failure(self):
        user = Mock()
        user.FindWindowW.return_value = None
        with patch.object(ipc, '_user32', return_value=user), self.assertRaisesRegex(ipc.EverythingError, '启动'):
            ipc.find()
        user.SendMessageTimeoutW.assert_not_called()
        with (patch.object(ipc, '_user32', side_effect=OSError('PRIVATE')),
              self.assertRaises(ipc.EverythingError) as fail):
            ipc.find()
        self.assertNotIn('PRIVATE', str(fail.exception))

    def test_timeout_or_refused_request(self):
        user = ipc._user32()
        for accepted, reason in [(1, '超时'), (0, '权限')]:
            with (ipc._window(user, lambda _: accepted) as target,
                  patch.object(ipc, '_user32', return_value=user),
                  patch.object(user, 'FindWindowW', return_value=target),
                  patch.object(ipc, '_TIMEOUT', .05),
                  self.assertRaisesRegex(ipc.EverythingError, reason)):
                ipc.find()

    def test_real_cross_thread_windows_with_synthetic_async_replies(self):
        user = ipc._user32()
        pending, requests, results, errors = [], [], [], []
        replies = [listing((1, '.codex', r'C:\临时'), (1, '.codex', r'C:\临时')),
                   listing((0, 'rollout-test.jsonl', r'D:\tmp\sessions'))]

        def on_request(copy):
            pending.append((copy.id, c.string_at(copy.data, copy.size)))
            return 1

        def work():
            try:
                results.extend(ipc.find())
            except Exception as exc:
                errors.append(exc)

        with (ipc._window(user, on_request) as server,
              patch.object(ipc, '_user32', return_value=user),
              patch.object(user, 'FindWindowW', side_effect=[None, server])):
            worker = threading.Thread(target=work, daemon=True)
            worker.start()
            deadline = time.monotonic() + 6
            message = ipc.w.MSG()
            while worker.is_alive() and time.monotonic() < deadline:
                user.PeekMessageW(c.byref(message), server, 0x4a, 0x4a, 0)
                if pending:
                    code, data = pending.pop(0)
                    hwnd, token, flags, offset, limit = struct.unpack_from('<5I', data)
                    requests.append((code, flags, offset, limit, data[20:].decode('utf-16-le')))
                    raw = replies.pop(0)
                    buf = c.create_string_buffer(raw)
                    # An unrelated sender's packet must not consume the reply slot.
                    for reply_id, expected in [(token + 1, 0), (token, 1)]:
                        response = ipc._CopyData(reply_id, len(raw), c.addressof(buf))
                        value = c.c_size_t()
                        sent = user.SendMessageTimeoutW(hwnd, 0x4a, server, c.addressof(response),
                                                        2, 1500, c.byref(value))
                        self.assertTrue(sent)
                        self.assertEqual(value.value, expected)
                worker.join(.005)
            self.assertFalse(worker.is_alive())
            self.assertEqual(errors, [])
        self.assertEqual(requests, [(2, 8, 0, 256, expr + '\0') for expr in ipc._QUERIES])
        self.assertEqual(results, [Path(r'C:\临时\.codex'), Path(r'D:\tmp\sessions\rollout-test.jsonl')])


if __name__ == '__main__':
    unittest.main()
