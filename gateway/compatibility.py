"""Check the upstream HTTP reference in memory. Never install or run it."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
import urllib.request

SPEC = json.loads(Path(__file__).with_suffix('.json').read_text())
MAX_BYTES = 2 * 1024 * 1024


def verify_reference(data, spec=SPEC):
    digest = 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode()
    if digest != spec['integrity']:
        raise ValueError('Unexpected Even Terminal archive integrity.')
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        for member in archive:
            path = member.name.removeprefix('package/')
            if (not member.isfile() or member.size > MAX_BYTES or not member.name.startswith('package/')
                    or path in files or path not in spec['sha256']):
                raise ValueError('Unexpected file in the Even Terminal archive.')
            payload = archive.extractfile(member).read()
            if hashlib.sha256(payload).hexdigest() != spec['sha256'][path]:
                raise ValueError('Even Terminal file hash changed for ' + path)
            files[path] = payload.decode()
    if files.keys() != spec['sha256'].keys():
        raise ValueError('Incomplete Even Terminal archive.')
    package = json.loads(files['package.json'])
    if (package['name'], package['version']) != (spec['name'], spec['version']):
        raise ValueError('Unexpected Even Terminal version.')
    for route in spec['clientRoutes']:
        method, path = route.split(' /api')
        declaration = f'router.route("{path}").all(rejectExcept("{method}")'
        if declaration not in files['dist/main.js'] or f'`{route}`' not in files['README.md']:
            raise ValueError('Even Terminal route mismatch for ' + route)


def main():
    url = SPEC['tarball']
    with urllib.request.urlopen(url, timeout=30) as response:
        if response.url != url:
            raise ValueError('Unexpected Even Terminal archive redirect.')
        verify_reference(response.read(MAX_BYTES + 1))
    print('Verified Even Terminal', SPEC['version'], 'archive, files and', len(SPEC['clientRoutes']),
          'client routes. No installation or execution.')


if __name__ == '__main__':
    main()
