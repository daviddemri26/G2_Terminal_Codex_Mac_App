"""Exercise the guided updater with disposable apps. No launchd or native service."""
from contextlib import redirect_stdout
import importlib.util
import io
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('guided_update', ROOT / 'scripts/guided-update.py')
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)


class GuidedUpdateTests(unittest.TestCase):
    def mock(self, module, name, **kwargs):
        entry = patch.object(module, name, **kwargs)
        self.addCleanup(entry.stop)
        return entry.start()

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.support = self.root / 'support'
        self.support.mkdir()
        self.folders = [self.root / 'Applications', self.root / 'Home/Applications']
        self.existing = self.folders[1] / update.installer.APP_BUNDLE
        self.source = self.root / '.build' / update.installer.APP_BUNDLE
        self.bundle(self.existing, '1.2.9', '17')
        self.bundle(self.source, update.POLICY['appVersion'], update.POLICY['appBuild'])
        self.config = self.root / 'config.json'
        self.config.write_text('synthetic-private-credential')
        self.preferences = self.support / 'preferences.json'
        self.preferences.write_text('unchanged preferences')
        self.old = {'activeRelease': {'name': 'old'}, 'configPath': str(self.config)}
        self.new = dict(self.old, activeRelease={'name': 'new'}, previousRelease=self.old['activeRelease'],
                        sourceFingerprint={'source': 'new'})
        self.record = self.support / 'control.json'
        update.common.atomic_json(self.record, self.old)
        self.mock(update, 'ROOT', new=self.root)
        self.mock(Path, 'home', return_value=self.root / 'Home')
        self.mock(update.control, 'installation', side_effect=lambda _: update.common.read_json(self.record))
        self.mock(update.control, 'assert_owned_plist')
        self.mock(update.manage, 'launch_at_login', return_value=False)
        self.mock(update.manage, 'source_fingerprint', return_value=self.new['sourceFingerprint'])
        self.runtime = self.mock(update.common, 'validate_release',
                                 return_value=(None, {'bridgeVersion': 'G2 Desktop Bridge 0.4.9'}))
        self.diagnostics = self.mock(update.control, 'diagnostics', return_value={
            'bridgeVersion': update.manage.INSTALL_VERSION,
            'diagnostics': {'runtimeVerified': True, 'previousRuntimeVerified': True}})
        node = self.root / 'private/bin/node'
        node.parent.mkdir(parents=True)
        (node.parent / 'npm').touch()
        self.node = node
        self.ensure = self.mock(update.node_setup, 'ensure_node', return_value={'node': str(node)})
        self.commands = self.mock(update.subprocess, 'run')
        self.processes = self.mock(update.subprocess, 'check_output', return_value='')
        self.queue = self.mock(update.queue, 'main', side_effect=self.switch)
        self.log = io.StringIO()

    def bundle(self, app, version, build):
        contents = app / 'Contents'
        for name in ('MacOS/G2Bridge', 'Resources/compatibility.json', 'Resources/operations/mac_link.py',
                     'Resources/gateway/mac-link.mjs', 'Resources/gateway/mac-protocol.mjs'):
            path = contents / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(version)
        (contents / 'Info.plist').write_bytes(plistlib.dumps({
            'CFBundleIdentifier': update.installer.IDENTIFIER, 'CFBundleExecutable': 'G2Bridge',
            'CFBundleShortVersionString': version, 'CFBundleVersion': build}))

    def switch(self, args):
        self.assertEqual(args[args.index('--node') + 1], str(self.node))
        self.assertIn('--apply', args)
        update.common.atomic_json(self.record, self.new)
        return 0

    def invoke(self, apply=True):
        with redirect_stdout(self.log):
            update.update(self.support, self.folders, apply)

    def test_updates_existing_user_bundle_and_bridge_preserving_rollback_and_settings(self):
        self.invoke()
        self.ensure.assert_called_once_with(apply=True)
        self.queue.assert_called_once()
        self.assertEqual(update.bundle_identity(self.existing), update.bundle_identity(self.source))
        self.assertEqual(update.common.read_json(self.record), self.new)
        backup = list((self.root / 'Home/Library/Application Support/EvenCodexBridge/app-backups').glob('*.app'))
        self.assertEqual(len(backup), 1)
        self.assertEqual((backup[0] / 'Contents/MacOS/G2Bridge').read_text(), '1.2.9')
        self.assertEqual(self.config.read_text(), 'synthetic-private-credential')
        self.assertEqual(self.preferences.read_text(), 'unchanged preferences')
        self.assertNotIn(self.config.read_text(), self.log.getvalue())
        commands = [call.args[0] for call in self.commands.call_args_list]
        self.assertIn([self.node.parent / 'npm', 'run', 'check'], commands)
        self.assertEqual(len([args for args in commands if '--ignore-scripts' in args]), 2)
        self.assertFalse(any('pair' in args or 'install' in args for args in commands))
        self.assertEqual([command for command in commands if command[0] == '/usr/bin/open'],
                         [['/usr/bin/open', str(self.existing)]])

    def test_check_only_inspects_managed_installation(self):
        self.invoke(apply=False)
        self.ensure.assert_called_once_with()
        self.queue.assert_not_called()
        self.assertFalse((self.support / 'run').exists())
        self.assertFalse(any(call.args[0][0] != '/usr/bin/codesign' for call in self.commands.call_args_list))

    def test_unknown_and_duplicate_installations_are_not_updated(self):
        self.bundle(self.folders[0] / update.installer.APP_BUNDLE, '1.2.9', '17')
        with self.assertRaises(update.common.BridgeError):
            self.invoke()
        self.record.unlink()
        with self.assertRaisesRegex(update.common.BridgeError, 'No managed'):
            self.invoke()
        self.ensure.assert_not_called()
        self.queue.assert_not_called()

    def test_legacy_name_is_preserved_on_refusal(self):
        old = self.existing.with_name(update.installer.LEGACY_BUNDLE)
        self.existing.rename(old)
        self.queue.side_effect = None
        self.queue.return_value = 1
        with self.assertRaisesRegex(update.common.BridgeError, 'bridge update'):
            self.invoke()
        self.assertTrue(old.is_dir())
        self.assertFalse(self.existing.exists())

    def test_window_can_close_gracefully_without_forcing_quit(self):
        self.processes.side_effect = [str(self.existing / 'Contents/MacOS/G2Bridge'), '', '', '', '']
        with patch.object(update.time, 'sleep') as wait:
            self.invoke()
        wait.assert_called_once_with(2)
        self.queue.assert_called_once()

    def test_failed_rollback_verification_does_not_replace_app(self):
        self.diagnostics.return_value['diagnostics']['previousRuntimeVerified'] = False
        with self.assertRaisesRegex(update.common.BridgeError, 'rollback'):
            self.invoke()
        self.assertEqual((self.existing / 'Contents/MacOS/G2Bridge').read_text(), '1.2.9')

    def test_changed_settings_during_preparation_cancel_the_update(self):
        def prepare():
            self.preferences.write_text('new user settings')
            return self.node
        with patch.object(update, 'build', side_effect=prepare):
            with self.assertRaisesRegex(update.common.BridgeError, 'changed during preparation'):
                self.invoke()
        self.queue.assert_not_called()
        self.assertEqual(self.preferences.read_text(), 'new user settings')

    def test_installer_reporting_success_without_replacing_bundle_is_caught(self):
        with patch.object(update.installer, 'install', return_value={'complete': True}):
            with self.assertRaisesRegex(update.common.BridgeError, 'Controller update incomplete'):
                self.invoke()

    def test_wrong_bundle_build_rejected_before_runtime_switch(self):
        self.bundle(self.source, update.POLICY['appVersion'], '99')
        with self.assertRaisesRegex(update.common.BridgeError, 'reviewed version'):
            self.invoke()
        self.queue.assert_not_called()

    def test_retry_after_controller_error_keeps_the_actual_previous_release(self):
        with patch.object(update.installer, 'install', side_effect=PermissionError):
            with self.assertRaisesRegex(update.common.BridgeError, 'Controller update incomplete'):
                self.invoke()
        self.runtime.return_value = None, {'bridgeVersion': update.manage.INSTALL_VERSION}
        self.invoke()
        self.invoke()
        self.queue.assert_called_once()
        self.assertEqual(update.common.read_json(self.record)['previousRelease'], self.old['activeRelease'])
        self.assertEqual(update.bundle_identity(self.existing), update.bundle_identity(self.source))
