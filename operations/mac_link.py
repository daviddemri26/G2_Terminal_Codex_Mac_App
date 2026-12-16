"""Manage the optional private Mac link, independently of the desktop bridge."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import tempfile
import time

LABEL = 'com.evencodex.terminal-link'
MODULES = ('mac-link.mjs', 'mac-protocol.mjs')
PAIR_FIELDS = ('version', 'host', 'port', 'key', 'cert', 'ca')
HERE = Path(__file__).resolve().parent


def private(path):
    metadata = path.lstat()
    if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid()
            or metadata.st_nlink != 1 or metadata.st_mode & 0o077):
        raise ValueError('Unexpected permissions.')
    return path


def checksum(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(65536), b''):
            result.update(block)
    return result.hexdigest()


def launch():
    """The frozen copy starts with Python isolated mode on each launchd restart."""
    settings = private(HERE / 'link.json')
    manifest = json.loads(private(HERE / 'manifest.json').read_bytes())
    node = Path(manifest['node'])
    if not node.is_absolute() or checksum(node) != manifest['nodeSha256']:
        raise ValueError('Node runtime changed.')
    for name in MODULES + ('link.json',):
        if checksum(private(HERE / name)) != manifest['files'][name]:
            raise ValueError('Connector changed.')
    os.execve(str(node), [str(node), str(HERE / MODULES[0]), str(settings)],
              {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(Path.home())})


if __name__ == '__main__' and sys.argv[1:] == ['--launch']:
    try:
        launch()
    except Exception:
        sys.exit(1)

# Management uses the controller bundled with the UI. The frozen launcher
# above has no imports from the app, project checkout or mutable shell PATH.
import common
import control
import manage
from compatibility import POLICY


def plist_path():
    return manage.plist_path().with_name(LABEL + '.plist')


def plist(directory):
    return dict(common.make_plist(directory, '/usr/bin/python3'), Label=LABEL,
                ProgramArguments=['/usr/bin/python3', '-I', str(directory / 'launcher.py'), '--launch'],
                ThrottleInterval=10)


def target():
    return manage.domain() + '/' + LABEL


def registered(directory):
    path = plist_path()
    exists = path.exists() or path.is_symlink()
    expected = plist(directory)
    if exists and plistlib.loads(private(path).read_bytes()) != expected:
        raise common.BridgeError('The server link LaunchAgent has different settings.')
    result = manage.launchctl('print', target(), check=False, timeout=3)
    if result.returncode:
        if result.returncode != 113:
            raise common.BridgeError('The server link LaunchAgent could not be checked.')
        return False
    group = re.search(r'(?ms)^\s*arguments = \{\s*\n(.*?)^\s*\}', result.stdout)
    args = [line.strip() for line in group.group(1).splitlines() if line.strip()] if group else []
    if not exists or args != expected['ProgramArguments']:
        raise common.BridgeError('The server link LaunchAgent belongs to a different application.')
    return True


def snapshot(support):
    directory = support / 'ServerLink'
    if directory.is_symlink():
        raise ValueError('Invalid link directory.')
    if not directory.exists() or not (directory / 'link.json').exists():
        return {'state': 'unpaired', 'installed': False, 'running': False, 'allowWrites': False}
    record = control.read_record(private(directory / 'link.json'))
    running = registered(directory)
    state = 'offline' if running else 'stopped'
    if running:
        try:
            last = control.read_record(private(directory / 'status.json'))
            age = time.time() - last['checkedAt'] / 1000
            if 0 <= age < 15 and last['state'] in ('online', 'bridge-unavailable', 'reconnecting',
                                                   'account-unavailable', 'account-conflict', 'account-changed'):
                state = last['state']
        except (FileNotFoundError, KeyError, ValueError):
            pass
    return {'state': state, 'installed': True, 'running': running,
            'allowWrites': record.get('allowWrites') is True}


def write(path, contents):
    if path.is_symlink():
        raise ValueError('Invalid managed path.')
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def resource(path):
    """Read reviewed distribution bytes without treating ZIP modes as installed permissions."""
    if path.parent.is_symlink():
        raise ValueError('Unexpected connector directory.')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_nlink != 1
                or meta.st_size > 1024 * 1024):
            raise ValueError('Unexpected connector resource.')
        data = stream.read(1024 * 1024 + 1)
    if hashlib.sha256(data).hexdigest() != POLICY['macLinkSha256'][path.name]:
        raise common.BridgeError('Connector resource changed. Download a fresh copy of the reviewed update.')
    return data


def prepare(support, record, pairing, allow_writes):
    _, release = common.validate_release(support, record['activeRelease'])
    node = Path(release['nodeExecutable'])
    if not node.is_absolute() or release['nodeVersion'] != common.EXPECTED_NODE_VERSION:
        raise common.BridgeError('Update the managed bridge first.')
    source = HERE.parent / 'gateway'
    files = {name: resource(source / name) for name in MODULES}
    launcher = resource(HERE / 'mac_link.py')
    # Safari can create a downloaded file with mode 0644. Keep a descriptor to
    # that exact inode while validating and tightening it. Reject links, group
    # writes, device files, unexpected owners and unrelated JSON.
    fd = os.open(pairing, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        m = os.fstat(fd)
        if (not stat.S_ISREG(m.st_mode) or m.st_uid != os.getuid() or m.st_nlink != 1
                or m.st_mode & 0o022 or m.st_size > 65536):
            raise ValueError('Untrusted pairing file.')
        data = json.loads(stream.read(65537))
        settings = {key: data[key] for key in PAIR_FIELDS}
        # An imported file cannot grant its own write permissions or redirect
        # the connector to a different local service or configuration.
        settings.update(configPath=record['configPath'], bridgeVersion=release['bridgeVersion'],
                        allowWrites=allow_writes)
        encoded = json.dumps(settings).encode()
        # Never execute paths in the extracted ZIP. Validate the exact bytes
        # that will be frozen, including the sibling module imported by Node.
        with tempfile.TemporaryDirectory(dir=support) as stage:
            for name, contents in files.items():
                write(Path(stage, name), contents)
            result = subprocess.run([str(node), str(Path(stage, MODULES[0]).resolve(strict=True)), '--validate'], input=encoded,
                                    timeout=15, capture_output=True, env=common.command_environment())
        if result.returncode:
            raise common.BridgeError('Invalid server link pairing.')
        if m.st_mode & 0o077:
            os.fchmod(fd, 0o600)
    files['link.json'] = encoded
    manifest = {'node': str(node), 'nodeSha256': checksum(node),
                'files': {name: hashlib.sha256(contents).hexdigest() for name, contents in files.items()}}
    files['manifest.json'] = json.dumps(manifest).encode()
    files['launcher.py'] = launcher
    return files


def unload(directory):
    manage.launchctl('bootout', target())
    for _ in range(75):
        if not registered(directory):
            return
        time.sleep(0.2)
    raise common.BridgeError('The server link could not be stopped.')


def bootstrap():
    manage.launchctl('enable', target())
    manage.launchctl('bootstrap', manage.domain(), str(plist_path()))


def mutate(support, command, pairing=None, allow_writes=False):
    record = control.installation(support)
    with common.exclusive_lock(support / 'run/management.lock'):
        record = control.installation(support)
        config = common.load_config(control.owned_file(record['configPath']))
        control.assert_control_idle(support, record, config)
        directory = common.private_directory(support / 'ServerLink')
        running = registered(directory)
        if command == 'stop':
            if running:
                unload(directory)
            manage.launchctl('disable', target())
            return
        if command != 'install':
            pairing = directory / 'link.json'
            if command != 'access':
                allow_writes = control.read_record(private(pairing)).get('allowWrites') is True
        files = prepare(support, record, pairing, allow_writes)
        path = plist_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        updates = {directory / name: data for name, data in files.items()}
        updates[path] = plistlib.dumps(plist(directory))
        backups = {p: private(p).read_bytes() if p.exists() or p.is_symlink() else None for p in updates}
        if running:
            unload(directory)
        try:
            (directory / 'status.json').unlink(missing_ok=True)
            for p, data in updates.items():
                write(p, data)
            bootstrap()
        except Exception:
            if registered(directory):
                unload(directory)
            for p, data in backups.items():
                if data is None:
                    p.unlink(missing_ok=True)
                else:
                    write(p, data)
            if running:
                bootstrap()
            elif backups[path] is not None:
                manage.launchctl('disable', target())
            raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    install = sub.add_parser('install')
    install.add_argument('pairing', type=Path)
    for cmd in (install, sub.add_parser('access')):
        cmd.add_argument('--allow-writes', action='store_true')
    for name in ('start', 'stop', 'restart', 'status'):
        sub.add_parser(name)
    args = parser.parse_args(argv)
    try:
        if args.command != 'status':
            mutate(common.DEFAULT_SUPPORT, args.command, getattr(args, 'pairing', None),
                   getattr(args, 'allow_writes', False))
        print(json.dumps(snapshot(common.DEFAULT_SUPPORT)))
        return 0
    except Exception:
        print(json.dumps({'state': 'error', 'error': 'Check the private pairing, reviewed bridge and idle state.'}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
