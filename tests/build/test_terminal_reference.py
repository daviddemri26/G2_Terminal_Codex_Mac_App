"""Offline checks for package isolation and upstream archive verification."""
import base64
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import tarfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('reference', ROOT / 'gateway/compatibility.py')
reference = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reference)


class TerminalReferenceTests(unittest.TestCase):
    def test_packages_remain_isolated_and_pins_agree(self):
        desktop = json.loads((ROOT / 'compatibility.json').read_text())
        version = (ROOT / '.node-version').read_text().strip()
        self.assertEqual(desktop['nodeVersion'], 'v' + version)
        self.assertEqual(json.loads((ROOT / 'integration/node-runtime.json').read_text())['version'], 'v' + version)
        info = plistlib.loads((ROOT / 'macos/Info.plist').read_bytes())
        self.assertEqual((info['CFBundleShortVersionString'], info['CFBundleVersion']),
                         (desktop['appVersion'], desktop['appBuild']))
        for root in (ROOT, ROOT / 'gateway'):
            package = json.loads((root / 'package.json').read_text())
            lock = json.loads((root / 'package-lock.json').read_text())
            self.assertEqual(package['engines']['node'], version)
            self.assertEqual(lock['packages']['']['engines'], package['engines'])
            self.assertEqual(lock['version'], package['version'])
            self.assertEqual(lock['packages']['']['version'], package['version'])
            pinned = lock['packages'].get('node_modules/' + reference.SPEC['name'])
            if root == ROOT:
                self.assertEqual(pinned['version'], desktop['evenTerminalVersion'])
                self.assertNotEqual(pinned['version'], reference.SPEC['version'])
            else:
                self.assertIsNone(pinned)

    def test_verify_archive_before_parsing(self):
        with patch.object(tarfile, 'open') as parse:
            with self.assertRaisesRegex(ValueError, 'integrity'):
                reference.verify_reference(b'corrupt')
            parse.assert_not_called()

    def test_synthetic_reference_requires_file_hashes_and_matching_methods(self):
        files = {'package.json': b'{"name":"test","version":"1"}',
                 'README.md': b'`GET /api/providers`',
                 'dist/main.js': b'router.route("/providers").all(rejectExcept("GET"), ready)'}
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w:gz') as stream:
            for name, data in files.items():
                member = tarfile.TarInfo('package/' + name)
                member.size = len(data)
                stream.addfile(member, io.BytesIO(data))
        data = archive.getvalue()
        policy = {'name': 'test', 'version': '1', 'clientRoutes': ['GET /api/providers'],
                  'integrity': 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode(),
                  'sha256': {name: hashlib.sha256(value).hexdigest() for name, value in files.items()}}
        reference.verify_reference(data, policy)
        with self.assertRaisesRegex(ValueError, 'route mismatch'):
            reference.verify_reference(data, dict(policy, clientRoutes=['POST /api/providers']))
        policy['sha256']['dist/main.js'] = 'wrong'
        with self.assertRaisesRegex(ValueError, 'file hash'):
            reference.verify_reference(data, policy)
