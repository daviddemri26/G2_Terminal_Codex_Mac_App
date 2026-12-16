#!/usr/bin/env python3
"""Update the managed Mac bridge and signed controller, preserving local pairing."""
import argparse
import importlib.util
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'operations'))
import common
import control
import manage
from compatibility import POLICY


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / 'scripts' / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load('install-app')
node_setup = load('ensure-node')
queue = load('install-when-idle')


def destination(folders):
    matches = [(folder / installer.APP_BUNDLE, folder / name) for folder in folders
               for name in (installer.APP_BUNDLE, installer.LEGACY_BUNDLE)
               if (folder / name).exists() or (folder / name).is_symlink()]
    if len(matches) != 1:
        raise common.BridgeError('Keep one installed controller in Applications or ~/Applications before updating.')
    target, existing = matches[0]
    info = installer.check_bundle(existing)
    if int(info['CFBundleVersion']) > int(POLICY['appBuild']):
        raise common.BridgeError('The installed controller is newer than this update.')
    if not os.access(target.parent, os.W_OK):
        raise common.BridgeError('This account cannot update the installed controller in its current folder.')
    return target, existing


def wait_for_window(target, expected):
    deadline = time.monotonic() + 300
    announced = False
    while True:
        try:
            if installer.existing_application(target) != expected:
                raise common.BridgeError('The controller installation changed. Check it before updating.')
            return
        except ValueError as error:
            if not str(error).startswith('Quit the '):
                raise
            if not announced:
                print('Quit the Even Terminal controller with ⌘Q. Leave Codex Mac App running. '
                      'Waiting up to five minutes…', flush=True)
                announced = True
            if time.monotonic() >= deadline:
                raise common.BridgeError('The controller is still open.') from None
            time.sleep(2)


def build():
    node = Path(node_setup.ensure_node(apply=True)['node'])
    npm = node.parent / 'npm'
    if not npm.is_file():
        raise common.BridgeError('The selected Node installation has no npm command.')
    env = common.command_environment()
    env['PATH'] = str(node.parent) + ':' + common.RUNTIME_PATH
    print('Restoring pinned packages, building the controller and running offline tests…', flush=True)
    for args in ([npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
                 [npm, '--prefix', 'gateway', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
                 [npm, 'run', 'check'], ['/bin/bash', ROOT / 'scripts/build-app.sh'],
                 ['/bin/bash', ROOT / 'macos/tests/run.sh']):
        subprocess.run(args, cwd=ROOT, env=env, check=True)
    return node


def bundle_identity(path):
    info = installer.check_bundle(path)
    files = ['MacOS/G2Bridge', 'Resources/compatibility.json', 'Resources/operations/mac_link.py',
             'Resources/gateway/mac-link.mjs', 'Resources/gateway/mac-protocol.mjs']
    return (info['CFBundleShortVersionString'], info['CFBundleVersion'],
            [common.digest(path / 'Contents' / name) for name in files])


def settings(support, record):
    preferences = support / 'preferences.json'
    return (record['configPath'], common.digest(record['configPath']), manage.launch_at_login(),
            common.digest(preferences) if preferences.exists() else None)


def verify_runtime(support, fingerprint, previous, saved):
    current = control.installation(support)
    diagnostics = control.diagnostics(support)
    checks = diagnostics['diagnostics']
    if (current.get('sourceFingerprint') != fingerprint or current.get('previousRelease') != previous
            or diagnostics.get('bridgeVersion') != manage.INSTALL_VERSION or not checks.get('runtimeVerified')
            or (previous and not checks.get('previousRuntimeVerified'))
            or settings(support, current) != saved):
        raise common.BridgeError('The installed bridge, rollback or settings need verification. Open Diagnostics.')


def update(support, folders, apply=False):
    if not (support / 'control.json').is_file():
        raise common.BridgeError('No managed bridge found. Use the first-run installer for a new installation.')
    original = control.installation(support)
    control.assert_owned_plist(support)
    _, active = common.validate_release(support, original['activeRelease'])
    saved = settings(support, original)
    target, existing = destination(folders)
    old_executable = common.digest(existing / 'Contents/MacOS/G2Bridge')
    print(f"Controller {POLICY['appVersion']} (build {POLICY['appBuild']}) and {manage.INSTALL_VERSION}.")
    print('The updater keeps the previous bridge and controller, pairing and access settings.')
    if not apply:
        node_setup.ensure_node()
        print('Check complete. No download or installation was started.')
        return

    with common.exclusive_lock(support / 'run/guided-update.lock'):
        node = build()
        source = ROOT / '.build/runtime'
        bundle = ROOT / '.build' / installer.APP_BUNDLE
        candidate = bundle_identity(bundle)
        if candidate[:2] != (POLICY['appVersion'], POLICY['appBuild']):
            raise common.BridgeError('The built controller does not match the reviewed version.')
        fingerprint = manage.source_fingerprint(source)
        wait_for_window(target, existing)
        if (control.installation(support) != original or settings(support, original) != saved
                or common.digest(existing / 'Contents/MacOS/G2Bridge') != old_executable):
            raise common.BridgeError('The installation changed during preparation. No switch was requested.')

        # A previous attempt may already have switched the runtime. Reinstalling
        # it would displace the real rollback with a duplicate of this build.
        previous = original.get('previousRelease')
        if active['bridgeVersion'] != manage.INSTALL_VERSION or original.get('sourceFingerprint') != fingerprint:
            print('Waiting for the bridge to become idle, up to 20 minutes…', flush=True)
            if queue.main(['--source', str(source), '--support', str(support), '--node', str(node), '--apply']):
                raise common.BridgeError('The bridge update did not verify. Check the installation before retrying.')
            previous = original['activeRelease']
        verify_runtime(support, fingerprint, previous, saved)

        try:
            wait_for_window(target, existing)
            if (common.digest(existing / 'Contents/MacOS/G2Bridge') != old_executable
                    or bundle_identity(bundle) != candidate):
                raise ValueError('Controller changed while waiting.')
            current = installer.check_bundle(existing)
            if (existing != target or current['CFBundleVersion'] != POLICY['appBuild']
                    or bundle_identity(existing) != candidate):
                installer.install(bundle, target, apply=True)
            if bundle_identity(target) != candidate:
                raise ValueError('Installed controller mismatch.')
        except (common.BridgeError, OSError, ValueError, KeyError, subprocess.SubprocessError):
            raise common.BridgeError('Bridge verified. Controller update incomplete. Quit the controller and '
                                     'reopen this updater to finish without replacing the same bridge again.') from None
        verify_runtime(support, fingerprint, previous, saved)
    print('Controller and bridge verified. Open Connect → SweetServer to import a private link when ready.')
    subprocess.run(['/usr/bin/open', str(target)], check=False)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='Inspect without downloading or updating.')
    mode.add_argument('--apply', action='store_true', help='Build, test and update this managed installation.')
    args = parser.parse_args(argv)
    if platform.system() != 'Darwin' or int(platform.mac_ver()[0].split('.')[0] or '0') < 14:
        raise common.BridgeError('This updater requires macOS 14 or newer.')
    compiler = subprocess.check_output(['/usr/bin/xcrun', 'swiftc', '--version'], text=True, timeout=10)
    match = re.search(r'Swift version (\d+)', compiler)
    if not match or int(match[1]) < 6:
        raise common.BridgeError('Update Apple Command Line Tools to use Swift 6 or later.')
    update(common.DEFAULT_SUPPORT, [Path('/Applications'), Path.home() / 'Applications'], args.apply)


if __name__ == '__main__':
    try:
        main()
    except common.BridgeError as error:
        raise SystemExit('Update stopped. ' + str(error)) from None
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        raise SystemExit('Update stopped. Check permissions, package downloads, build and signature checks.') from None
