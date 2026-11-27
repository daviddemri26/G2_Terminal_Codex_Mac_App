import plistlib
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import Mock, patch
import common
import supervisor
from desktop_location import desktop_build, desktop_present


class DesktopLocationTests(unittest.TestCase):
    def test_supervisor_waits_for_listener_and_reconnects_without_sending_data(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as directory:
            root = Path(directory)
            endpoint = root / '.codex/ipc/ipc.sock'
            endpoint.parent.mkdir(parents=True)
            with socket.socket(socket.AF_UNIX) as stale:
                stale.bind(str(endpoint))
            config = root / 'config.json'
            common.atomic_json(config, {'token': 'synthetic', 'port': 3456})
            common.atomic_json(root / 'control.json', {'configPath': str(config), 'activeRelease': {}})
            service = supervisor.Supervisor(root)
            handler = service.log.handlers[-1]
            self.addCleanup(handler.close)
            self.addCleanup(service.log.removeHandler, handler)
            states = []
            with socket.socket(socket.AF_UNIX) as listener:
                def next_observation(_seconds):
                    states.append(service.last_code)
                    if len(states) == 1:
                        endpoint.unlink()
                        listener.bind(str(endpoint))
                        listener.listen()
                    else:
                        service.stop_requested = True

                manifest = {'bridgeVersion': 'test', 'nodeExecutable': '/test/node'}
                child = Mock(pid=12345, **{'poll.return_value': None})
                with patch.object(Path, 'home', return_value=root), patch.object(service, 'pause', next_observation), \
                     patch.object(supervisor.signal, 'signal'), patch.object(supervisor, 'port_available', return_value=True), \
                     patch.object(supervisor, 'validate_release', return_value=(root, manifest)), \
                     patch.object(supervisor.subprocess, 'Popen', return_value=child), \
                     patch.object(supervisor, 'desktop_present', return_value=True), \
                     patch.object(supervisor, 'api', return_value={'version': 'test'}):
                    service.run()
                self.assertEqual(states, ['waiting_for_desktop', 'ready'])
                listener.settimeout(1)
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(1)
                    self.assertEqual(connection.recv(1), b'')

    def test_identity_names_and_ambiguous_builds(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def app(name, bundle='com.openai.codex', build='9922'):
                info = root / name / 'Contents/Info.plist'
                info.parent.mkdir(parents=True, exist_ok=True)
                info.write_bytes(plistlib.dumps({'CFBundleIdentifier': bundle,
                    'CFBundleShortVersionString': '26.915.31945', 'CFBundleVersion': build}))
            self.assertIsNone(desktop_build([root]))
            self.assertFalse(desktop_present([root]))
            app('ChatGPT.app', bundle='unrelated.app')
            self.assertIsNone(desktop_build([root]))
            app('Codex.app')
            self.assertEqual(desktop_build([root])['CFBundleVersion'], '9922')
            app('ChatGPT.app')
            self.assertEqual(desktop_build([root])['CFBundleVersion'], '9922')
            app('ChatGPT.app', build='different')
            self.assertIsNone(desktop_build([root]))
            self.assertTrue(desktop_present([root]))
