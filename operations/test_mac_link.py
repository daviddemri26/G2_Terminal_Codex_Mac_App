"""Synthetic launchd and private connector fixtures. No production CLI calls."""
import json
from pathlib import Path
import plistlib
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import common
import control
import mac_link
import manage


class MacLinkTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.support = common.private_directory(self.root / 'support')
        self.directory = self.support / 'ServerLink'
        self.agent = self.root / 'LaunchAgents' / (mac_link.LABEL + '.plist')
        self.pairing = self.root / 'pairing.json'
        self.config = self.root / 'config.json'
        self.node = self.root / 'node'
        self.node.write_text('fixture')
        self.secret = 'fixture-key'
        self.release = {'nodeExecutable': str(self.node), 'nodeVersion': common.EXPECTED_NODE_VERSION,
                        'bridgeVersion': 'G2 Desktop Bridge 1.0.0'}
        common.atomic_json(self.pairing, {'version': 1, 'host': '100.109.88.56', 'port': 3457,
            'key': self.secret, 'ca': 'fixture-ca', 'cert': 'fixture-cert',
            'configPath': '/ignored', 'allowWrites': True})
        common.atomic_json(self.config, {'token': 'fixture-local', 'port': 3456})
        common.atomic_json(self.support / 'control.json', {'format': 1, 'label': common.LABEL,
            'configPath': str(self.config), 'activeRelease': {}})
        self.loaded = self.disabled = self.foreign = self.fail_bootstrap = False
        self.calls = []
        self.idle = Mock()
        self.validation = Mock(return_value=Mock(returncode=0))
        for p in (patch.object(common, 'validate_release', return_value=(self.root, self.release)),
                  patch.object(control, 'assert_control_idle', self.idle),
                  patch.object(mac_link, 'plist_path', return_value=self.agent),
                  patch.object(manage, 'launchctl', side_effect=self.launchctl),
                  patch.object(mac_link.subprocess, 'run', self.validation)):
            p.start()
            self.addCleanup(p.stop)

    def launchctl(self, op, *args, **kwargs):
        self.calls.append((op, args))
        if op == 'print':
            actual = mac_link.plist(self.directory)['ProgramArguments'] if not self.foreign else ['foreign']
            return Mock(returncode=0 if self.loaded else 113, stdout='arguments = {\n' + '\n'.join(actual) + '\n}')
        if op == 'bootstrap':
            if self.fail_bootstrap:
                self.fail_bootstrap = False
                raise common.BridgeError('Bootstrap failed.')
            self.loaded = True
        elif op == 'bootout':
            self.loaded = False
        elif op in ('disable', 'enable'):
            self.disabled = op == 'disable'
        else:
            self.fail(op)

    def install(self):
        mac_link.mutate(self.support, 'install', self.pairing)

    def test_import_and_access_are_independent_and_private(self):
        self.pairing.chmod(0o644)
        self.install()
        self.assertEqual(self.pairing.stat().st_mode & 0o777, 0o600)
        record = common.read_json(self.directory / 'link.json')
        self.assertFalse(record['allowWrites'])
        self.assertEqual(record['configPath'], str(self.config))
        self.assertNotIn('fixture-local', json.dumps(record))
        plist = plistlib.loads(self.agent.read_bytes())
        self.assertTrue(plist['RunAtLoad'] and plist['KeepAlive'])
        self.assertNotIn(self.secret, str(plist))
        self.assertNotIn(self.secret, str(self.validation.call_args.args))
        self.assertEqual(mac_link.snapshot(self.support)['state'], 'offline')
        self.assertEqual((self.directory / 'link.json').stat().st_mode & 0o777, 0o600)
        mac_link.mutate(self.support, 'access', allow_writes=True)
        self.assertTrue(mac_link.snapshot(self.support)['allowWrites'])
        self.install()
        self.assertFalse(mac_link.snapshot(self.support)['allowWrites'])
        self.assertTrue(self.loaded)

    def test_status_rejects_stale_readiness_and_stop_disables_autostart(self):
        self.assertEqual(mac_link.snapshot(self.support)['state'], 'unpaired')
        self.install()
        for age, expected in [(0, 'online'), (16, 'offline'), (-30, 'offline')]:
            common.atomic_json(self.directory / 'status.json',
                               {'state': 'online', 'checkedAt': (time.time() - age) * 1000})
            status = mac_link.snapshot(self.support)
            self.assertEqual(status['state'], expected)
            self.assertNotIn(self.secret, str(status))
        for state in ('account-unavailable', 'account-conflict', 'account-changed'):
            common.atomic_json(self.directory / 'status.json', {'state': state, 'checkedAt': time.time() * 1000})
            self.assertEqual(mac_link.snapshot(self.support)['state'], state)
        mac_link.mutate(self.support, 'stop')
        self.assertTrue(self.disabled)
        self.assertEqual(mac_link.snapshot(self.support)['state'], 'stopped')
        mac_link.mutate(self.support, 'start')
        self.assertTrue(self.loaded)
        self.assertFalse(self.disabled)

    def test_untrusted_files_and_foreign_jobs_cannot_be_replaced(self):
        self.pairing.chmod(0o666)
        with self.assertRaises(ValueError):
            self.install()
        self.pairing.chmod(0o600)
        alias = self.root / 'alias.json'
        alias.symlink_to(self.pairing)
        with self.assertRaises(OSError):
            mac_link.mutate(self.support, 'install', alias)
        self.assertFalse(self.loaded)
        self.install()
        self.foreign = True
        with self.assertRaises(common.BridgeError):
            mac_link.mutate(self.support, 'stop')
        self.assertTrue(self.loaded)
        self.assertFalse(self.disabled)

    def test_only_an_idle_verified_bridge_can_change_access(self):
        self.install()
        self.idle.side_effect = common.BridgeError('Busy')
        with self.assertRaises(common.BridgeError):
            mac_link.mutate(self.support, 'access', allow_writes=True)
        self.assertFalse(mac_link.snapshot(self.support)['allowWrites'])
        self.assertFalse(any(op == 'bootout' for op, _ in self.calls))

    def test_failed_restart_restores_previous_settings_and_service(self):
        self.install()
        self.fail_bootstrap = True
        with self.assertRaises(common.BridgeError):
            mac_link.mutate(self.support, 'access', allow_writes=True)
        self.assertTrue(self.loaded)
        self.assertFalse(mac_link.snapshot(self.support)['allowWrites'])

    def test_launch_revalidates_runtime_files_and_never_exposes_key_as_argument(self):
        self.install()
        with patch.object(mac_link, 'HERE', self.directory), patch.object(mac_link.os, 'execve') as execute:
            mac_link.launch()
            self.assertNotIn(self.secret, str(execute.call_args))
            (self.directory / 'mac-link.mjs').write_text('modified')
            with self.assertRaises(ValueError):
                mac_link.launch()
            self.assertEqual(execute.call_count, 1)
