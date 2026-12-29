"""Synthetic selection tests. No real WSL launches, registry reads or dialogs."""
from contextlib import nullcontext
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import folder_picker as picker


class PathTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name) / '私有 数据'
        self.home.mkdir()

    def test_custom_home_codex_and_sessions_only_check_directory(self):
        codex = self.home / '.codex'
        sessions = codex / 'sessions'
        sessions.mkdir(parents=True)
        with (patch.object(picker, '_distributions') as registry,
              patch.object(subprocess, 'run') as run,
              patch.object(Path, 'open') as read,
              patch.object(Path, 'iterdir') as listing):
            self.assertEqual(picker.normalize(str(self.home)), self.home)
            self.assertEqual(picker.normalize(codex), codex)
            self.assertEqual(picker.normalize(sessions), codex)
            for call in registry, run, read, listing:
                call.assert_not_called()

    def test_invalid_file_missing_empty_and_denied_do_not_disclose_paths(self):
        file = self.home / 'sessions'
        file.touch()
        for value in [file, self.home / 'missing', '', None, 'bad\0name', b'bad']:
            with self.subTest(value=value), self.assertRaises(picker.PickerError) as fail:
                picker.normalize(value)
            self.assertNotIn(self.home.name, str(fail.exception))
        with (patch.object(picker, '_check_local_directory', side_effect=PermissionError(str(file))),
              self.assertRaisesRegex(picker.PickerError, '权限') as denied):
            picker.normalize(self.home)
        self.assertNotIn(self.home.name, str(denied.exception))

    def test_non_wsl_unc_never_touches_disk_or_registry(self):
        invalid = [r'\\example\share\home', '//example/share', r'\\?\UNC\example\share',
                   r'\\.\C:\Users', r'\\wsl.localhost.example\name', r'\\wsl$@80\Ubuntu',
                   r'\\wsl.localhost', r'\\wsl$\..', r'\\wsl$\--help', r'\\wsl$\Ubuntu.']
        with (patch.object(picker, '_distributions') as registry,
              patch.object(picker, '_check_wsl_directory') as wsl,
              patch.object(picker, '_check_local_directory') as local):
            for path in invalid:
                with self.subTest(path=path), self.assertRaises(picker.PickerError):
                    self.assertFalse(picker.is_wsl(path))
                    picker.normalize(path)
            for check in registry, wsl, local:
                check.assert_not_called()

    @unittest.skipUnless(os.name == 'nt', 'Windows drive types')
    def test_network_drive_and_link_rejected_before_traversal(self):
        with (patch.object(picker.c.windll.kernel32, 'GetDriveTypeW', return_value=4),
              patch.object(Path, 'lstat') as stat,
              self.assertRaises(picker.PickerError)):
            picker.normalize(r'Z:\data')
        stat.assert_not_called()
        with (patch.object(Path, 'lstat', return_value=Mock(st_reparse_tag=0xA000000C)) as stat,
              self.assertRaisesRegex(picker.PickerError, '链接')):
            picker.normalize(self.home)
        stat.assert_called_once()


@unittest.skipUnless(os.name == 'nt', 'Windows native picker')
class PickerTests(unittest.TestCase):
    def test_cancel_native_picker_or_wsl_never_probes_or_launches(self):
        with (patch.object(picker, '_pick_folder', return_value=None),
              patch.object(picker, '_distributions', return_value=['Ubuntu']) as registry,
              patch.object(picker, '_pick_distribution', return_value=None) as select,
              patch.object(picker, 'normalize') as normalize,
              patch.object(subprocess, 'run') as run):
            self.assertIsNone(picker.choose())
            registry.assert_not_called()
            self.assertIsNone(picker.choose('wsl'))
            select.assert_called_once_with(['Ubuntu'])
            with self.assertRaises(picker.PickerError):
                picker.choose('shell')
            normalize.assert_not_called()
            run.assert_not_called()

    def test_folder_selection_validates_and_wraps_dialog_errors(self):
        with (patch.object(picker, '_pick_folder', return_value=r'\\example\share') as dialog,
              self.assertRaisesRegex(picker.PickerError, '网络共享')):
            picker.choose()
        dialog.assert_called_once()
        with (patch.object(picker, '_pick_folder', side_effect=OSError('private')),
              self.assertRaisesRegex(picker.PickerError, '窗口') as fail):
            picker.choose()
        self.assertNotIn('private', str(fail.exception))

    def test_registry_filters_names_and_uninstalled_wsl(self):
        import winreg
        names = ['Ubuntu-24.04', 'Debian', 'Ubuntu-24.04', '--help', '../remote', '', None]
        with (patch.object(winreg, 'OpenKey', side_effect=lambda parent, key: nullcontext(key)),
              patch.object(winreg, 'QueryInfoKey', return_value=(len(names), 0, 0)),
              patch.object(winreg, 'EnumKey', side_effect=lambda _, i: i),
              patch.object(winreg, 'QueryValueEx', side_effect=lambda i, _: (names[i], 1))):
            self.assertEqual(picker._distributions(), ['Debian', 'Ubuntu-24.04'])
        with (patch.object(winreg, 'OpenKey', side_effect=FileNotFoundError),
              patch.object(subprocess, 'run') as run,
              self.assertRaisesRegex(picker.PickerError, '未找到')):
            picker.choose('wsl')
        run.assert_not_called()

    def test_both_aliases_require_registered_distribution_before_stat(self):
        with (patch.object(picker, '_distributions', return_value=['Ubuntu']),
              patch.object(picker, '_check_wsl_directory') as probe):
            for path in [r'\\wsl$\other\home', r'\\wsl.localhost\Ubuntu\..\data',
                         r'\\wsl$\Ubuntu\C:\home']:
                with self.subTest(path=path), self.assertRaises(picker.PickerError):
                    picker.normalize(path)
            probe.assert_not_called()
            for prefix in [r'\\wsl.localhost\Ubuntu', r'\\WSL$\ubuntu', '//wsl$/Ubuntu']:
                folder = prefix + '/home/test/.codex/sessions'
                self.assertTrue(picker.is_wsl(folder))
                self.assertEqual(picker.normalize(folder), Path(folder).parent)
                probe.assert_called_with(Path(folder))

    def test_default_user_no_shell_only_selected_distro(self):
        with (patch.object(picker, '_distributions', return_value=['A', 'Ubuntu-24.04']),
              patch.object(picker, '_pick_distribution', return_value='Ubuntu-24.04'),
              patch.object(Path, 'is_dir', return_value=True),
              patch.object(subprocess, 'run', return_value=Mock(stdout='/home/测试\n'.encode())) as run):
            self.assertEqual(picker.choose('wsl'), Path(r'\\wsl.localhost\Ubuntu-24.04\home\测试\.codex'))
        run.assert_called_once()
        command = run.call_args.args[0]
        self.assertTrue(Path(command[0]).is_absolute())
        self.assertEqual(Path(command[0]).name, 'wsl.exe')
        self.assertEqual(command[1:], ['--distribution', 'Ubuntu-24.04', '--cd', '~',
                                       '--exec', '/bin/pwd', '-P'])
        self.assertFalse(run.call_args.kwargs.get('shell', False))
        self.assertGreater(run.call_args.kwargs['timeout'], 0)

    def test_home_lookup_failures_and_unsafe_output_do_not_probe_paths(self):
        with (patch.object(picker, '_distributions', return_value=['Ubuntu']),
              patch.object(picker, '_pick_distribution', return_value='Ubuntu'),
              patch.object(picker, 'normalize') as normalize,
              patch.object(subprocess, 'run') as run):
            for bad in [b'//server/share', b'/home/../other', b'/home/user\n/new',
                        b'/home\\test', b'C:/home', b'\xff', b'']:
                run.return_value = Mock(stdout=bad)
                with self.subTest(bad=bad), self.assertRaises(picker.PickerError):
                    picker.choose('wsl')
            for failure in [subprocess.TimeoutExpired('private', 12), FileNotFoundError('private'),
                            subprocess.CalledProcessError(1, 'private')]:
                run.side_effect = failure
                with self.subTest(failure=failure), self.assertRaises(picker.PickerError) as fail:
                    picker.choose('wsl')
                self.assertNotIn('private', str(fail.exception))
            normalize.assert_not_called()

    def test_missing_or_stalled_wsl_directory(self):
        directory = Mock()
        directory.is_dir.return_value = False
        with self.assertRaisesRegex(picker.PickerError, '未找到'):
            picker._check_wsl_directory(directory)
        release = threading.Event()
        directory.is_dir.side_effect = lambda: release.wait(2)
        try:
            with patch.object(picker, '_TIMEOUT', .03), self.assertRaisesRegex(picker.PickerError, '超时'):
                picker._check_wsl_directory(directory)
        finally:
            release.set()


if __name__ == '__main__':
    unittest.main()
