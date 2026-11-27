"""Small JSON-only interface for the native Even Terminal for Codex Mac App control application.

No command sends prompts, starts a Codex engine, exposes configuration tokens,
or selects arbitrary executables. Read-only polling does not hash runtime files.
"""
import argparse
from contextlib import suppress
from datetime import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import time

import common
import manage
from compatibility import FORMATTING_VERSIONS, POLICY
from desktop_location import DESKTOP_CONNECTION_ACTION, desktop_available
from supervisor import native_queue_mode, network_address


MAX_INPUT_BYTES = 4096
MAX_JSON_BYTES = 4 * 1024 * 1024
DEFAULT_TEXT_FORMATTING = {'showTimestamps': True, 'showProgressUpdates': True,
                           'paragraphSpacing': 'original'}
STATES = {
    'not_installed': ('The managed bridge is not installed.', 'Install a reviewed release from the project.'),
    'stopped': ('The bridge is stopped.', 'Start the bridge when you are ready.'),
    'ready': ('The local bridge is ready.', 'The glasses connection is not measured by this application.'),
    'busy': ('A bridge task is active.', 'Wait for it to finish before changing the service.'),
    'delivery_pending': ('A previous delivery still needs confirmation.', 'Check the selected task in the Codex Mac App before changing the service.'),
    'starting': ('The supervised bridge is starting.', 'The service will reconnect automatically.'),
    'native_queue_mode': ('Saved history and queued dictation are enabled.',
                          'Open the selected chat on the glasses. Live actions need the desktop connection.'),
    'waiting_for_desktop': ('The local connection to the Codex Mac App is unavailable.', DESKTOP_CONNECTION_ACTION),
    'waiting_for_tailscale': ('Waiting for the configured network.', 'Open Tailscale on this Mac and connect it.'),
    'desktop_update_required': ('The installed legacy bridge still checks the exact Codex Mac App version.', 'Install the adaptive bridge release to remove that legacy version lock.'),
    'unreachable': ('The supervised bridge is not responding.', 'Run diagnostics. Unconfirmed messages are never resent automatically.'),
    'unmanaged_service': ('Another service owns the bridge port.', 'Inspect the existing service before starting this bridge.'),
    'invalid_installation': ('The managed installation needs attention.', 'Run diagnostics or reinstall a reviewed release.'),
    'update_required': ('The verified bridge cannot start.', 'Run diagnostics and review the installed runtime.'),
    'reconnecting': ('The bridge is reconnecting.', 'Desktop tasks continue in the Codex Mac App.'),
    'reconnect_pending': ('The network changed while a bridge task was active.', 'The bridge will reconnect after the task finishes.'),
    'restart_pending': ('The bridge supervisor is waiting to retry.', 'The same installed release will be used.'),
    'port_in_use': ('Another process is using the bridge port.', 'Run diagnostics; a second bridge will not be started.'),
    'unexpected_service': ('The local service does not match the installed release.', 'Inspect the installation before using the bridge.'),
}


def checked_at():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


BRIDGE_SERVICES = {
    'catalog': ('Task catalog', 'The most recent task catalog read succeeded.',
                'The task catalog could not be read.', 'The task catalog has not been checked.'),
    'ipc': ('Desktop protocol', 'The most recent desktop protocol exchange succeeded.',
            'The desktop protocol exchange failed.', 'The protocol has not been checked; socket reachability alone is insufficient.'),
    'history': ('Task history', 'The most recent task history read succeeded.',
                'The most recent task history read failed.', 'No task history has been read in this bridge session.'),
    'messages': ('Messages', 'The most recent message operation succeeded.',
                 'The most recent message operation failed. Check the task before retrying.',
                 'Not tested. Sending a real message is required to observe this function.'),
    'steering': ('Steer', 'The most recent steering operation succeeded.',
                 'The most recent steering operation failed. Check the task before retrying.',
                 'Not tested. A real steering request is required to observe this function.'),
    'questions': ('Questions', 'The most recent question interaction succeeded.',
                  'The most recent question interaction failed. Check the task before retrying.',
                  'Not tested. A real question interaction is required to observe this function.'),
    'approvals': ('Approvals', 'The most recent approval interaction succeeded.',
                  'The most recent approval interaction failed. Check the task before retrying.',
                  'Not tested. A real approval interaction is required to observe this function.'),
    'interruption': ('Stop response', 'The most recent interruption request succeeded.',
                     'The most recent interruption request failed. Check the task before retrying.',
                     'Not tested. A real interruption request is required to observe this function.'),
    'queue': ('Prompt queue', 'The most recent queue check or operation succeeded.',
              'The most recent queue check or operation failed.', 'The queue has not been checked in this bridge session.'),
}


def bridge_observations(info):
    """Ignore all server-authored strings and accept only bounded telemetry enums.

    Older runtimes have no health payload. Unknown means not observed; it is
    never converted to a failure or used to disable an operation.
    """
    health = info.get('bridgeHealth') if isinstance(info, dict) else None
    if (not isinstance(health, dict) or type(health.get('schema')) is not int or health['schema'] != 1
            or not isinstance(health.get('services'), list) or len(health['services']) > len(BRIDGE_SERVICES)):
        return {}
    observed = {}
    for row in health['services']:
        if not isinstance(row, dict):
            return {}
        identifier, state, timestamp = row.get('id'), row.get('state'), row.get('checkedAt')
        if (not isinstance(identifier, str) or identifier not in BRIDGE_SERVICES or identifier in observed
                or not isinstance(state, str) or state not in ('healthy', 'error', 'unknown')):
            return {}
        if timestamp is not None:
            if not isinstance(timestamp, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z', timestamp):
                return {}
            try:
                recorded = datetime.fromisoformat(timestamp.replace('Z', '+00:00'))
                if recorded.timestamp() > time.time() + 60:
                    return {}
            except (ValueError, OverflowError):
                return {}
        if state != 'unknown' and timestamp is None:
            return {}
        observed[identifier] = {'state': state, 'checkedAt': timestamp}
    return observed


def service_rows(result, info=None, runtime_manifest=False, http_available=False):
    rows = []
    def add(identifier, label, state, detail, timestamp=None):
        rows.append({'id': identifier, 'label': label, 'state': state, 'detail': detail,
                     'checkedAt': timestamp})
    now = result['checkedAt']
    add('supervisor', 'Background service', 'healthy' if result['running'] else 'info',
        'The owned background service is registered.' if result['running'] else 'The background service is stopped or not installed.', now)
    add('http', 'Local HTTP bridge', 'healthy' if http_available else ('error' if result['running'] else 'unknown'),
        'The authenticated local service matches the installed bridge.' if http_available else 'The installed bridge has not returned a verified local response.', now)
    if result['desktopCompatible'] and result['desktopAvailable']:
        desktop_state = 'healthy' if result['reviewedDesktop'] else 'info'
        desktop_detail = ('The recognized Codex Mac App socket is reachable.' if result['reviewedDesktop'] else
                          'The Codex Mac App build differs from the reviewed baseline. Its socket is reachable; version changes do not block features.')
        if result['desktopVersion'] is None:
            desktop_state = 'healthy'
            desktop_detail = 'The recognized Codex Mac App socket is reachable. Build metadata is unavailable or ambiguous across installed copies.'
        if result['state'] == 'desktop_update_required':
            desktop_state = 'info'
            desktop_detail = 'The Codex Mac App socket is reachable. This installed legacy bridge still uses an exact app version check.'
    elif result['desktopCompatible']:
        desktop_state, desktop_detail = 'error', 'The Codex Mac App is installed. Its local socket is unreachable.'
    else:
        desktop_state, desktop_detail = 'error', 'A recognized Codex Mac App installation could not be found.'
    add('desktop', 'Codex Mac App', desktop_state, desktop_detail, now)
    add('network', 'Phone network',
        ('healthy' if result['networkVerified'] else 'info') if result['networkAvailable'] else 'error',
        ('The local Tailscale connection is available.' if result['networkVerified'] else
         'The configured network is preserved; phone reachability has not been measured.') if result['networkAvailable'] else
        'The configured phone network is unavailable.', now)
    add('runtime', 'Installed runtime', 'unknown',
        'The release manifest is verified. Run diagnostics for complete runtime and Node verification.' if runtime_manifest else
        'The installed runtime has not been verified.')
    observed = bridge_observations(info) if http_available else {}
    for identifier, (label, healthy, error, unknown) in BRIDGE_SERVICES.items():
        observation = observed.get(identifier, {'state': 'unknown', 'checkedAt': None})
        state = observation['state']
        add(identifier, label, state, {'healthy': healthy, 'error': error, 'unknown': unknown}[state], observation['checkedAt'])
    health = info.get('bridgeHealth') if http_available and isinstance(info, dict) else None
    input_check = health.get('dictationInput') if isinstance(health, dict) else None
    if isinstance(input_check, dict):
        state, detail, stamp = 'unknown', 'No dictation request observed since the bridge started.', None
        last_at, has_text = input_check.get('lastAt'), input_check.get('hasText')
        if (type(last_at) is int and 0 <= last_at <= (time.time() + 60) * 1000 and type(has_text) is bool):
            stamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(last_at / 1000))
            state = 'healthy' if has_text else 'error'
            detail = ('The latest prompt request reached the Mac with text.' if has_text else
                      'The latest prompt request reached the Mac with no text.')
        add('dictationInput', 'Dictation reaching the Mac', state, detail, stamp)
    add('glasses', 'Phone and glasses', 'unknown', 'Physical phone and glasses connectivity is not measured by these local checks.')
    return rows


def owned_file(path):
    path = Path(path)
    metadata = path.lstat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o022:
        raise common.BridgeError('A managed file has unexpected ownership or permissions. Reinstall the reviewed bridge.')
    return path


def read_record(path):
    path = owned_file(path)
    with path.open('rb') as stream:
        data = stream.read(MAX_JSON_BYTES + 1)
    if len(data) > MAX_JSON_BYTES:
        raise common.BridgeError('A managed record is too large. Run diagnostics.')
    value = json.loads(data)
    if not isinstance(value, dict):
        raise common.BridgeError('A managed record is invalid. Reinstall the reviewed bridge.')
    return value


def installation(support):
    support = Path(support)
    metadata = support.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o022:
        raise common.BridgeError('The managed installation directory has unexpected ownership or permissions.')
    control = read_record(support / 'control.json')
    if control.get('format') != 1 or control.get('label') != common.LABEL:
        raise common.BridgeError('The managed installation record is invalid. Reinstall the reviewed bridge.')
    config_path = control.get('configPath')
    if not isinstance(config_path, str) or not Path(config_path).is_absolute():
        raise common.BridgeError('The saved configuration path is invalid.')
    return control


def release_summary(support, reference):
    """Verify the small manifest only. Full integrity is a mutation/diagnostic gate."""
    if not isinstance(reference, dict):
        raise common.BridgeError('The selected bridge release is invalid.')
    name = reference.get('name')
    if not isinstance(name, str) or not name or Path(name).name != name or name.startswith('.'):
        raise common.BridgeError('The selected bridge release is invalid.')
    root = Path(support) / 'releases' / name
    if root.is_symlink() or not root.is_dir():
        raise common.BridgeError('The verified bridge release is missing. Reinstall the bridge.')
    path = owned_file(root / 'manifest.json')
    if path.stat().st_size > MAX_JSON_BYTES or common.digest(path) != reference.get('manifestSha256'):
        raise common.BridgeError('The bridge verification record changed. Reinstall a verified release.')
    manifest = read_record(path)
    if manifest.get('bridgeVersion') not in manage.VERSIONS:
        raise common.BridgeError('The installed bridge version is not reviewed.')
    if manifest.get('nodeVersion') != common.EXPECTED_NODE_VERSION:
        raise common.BridgeError('The installed Node.js version is not reviewed.')
    return manifest


def assert_owned_plist(support, missing_ok=False):
    path = manage.plist_path()
    if not path.exists() and not path.is_symlink() and missing_ok:
        return
    path = owned_file(path)
    if path.stat().st_size > 65536:
        raise common.BridgeError('The LaunchAgent record is invalid.')
    actual = plistlib.loads(path.read_bytes())
    expected = common.make_plist(support, '/usr/bin/python3')
    # An app-only update must still recognize the prior managed registration.
    # Accept exactly its old scheduling value; every ownership, executable,
    # environment, path, and lifecycle field must otherwise match.
    legacy = dict(expected, ProcessType='Background')
    if actual != expected and actual != legacy:
        raise common.BridgeError('LaunchAgent ownership changed. No service was modified.')


def service_snapshot(support):
    result = manage.launchctl('print', manage.domain() + '/' + common.LABEL, check=False, timeout=3)
    if result.returncode:
        return {'loaded': False, 'pid': None}
    assert_owned_plist(support)
    match = re.search(r'(?ms)^\s*arguments = \{\s*\n(.*?)^\s*\}', result.stdout)
    arguments = [line.strip() for line in match.group(1).splitlines() if line.strip()] if match else []
    expected = common.make_plist(support, '/usr/bin/python3')['ProgramArguments']
    if arguments != expected:
        raise common.BridgeError('The loaded LaunchAgent has a different owner. No service was modified.')
    pid_match = re.search(r'(?m)^\s*pid = (\d+)\s*$', result.stdout)
    return {'loaded': True, 'pid': int(pid_match.group(1)) if pid_match else None}


def safe_to_change(config, support):
    try:
        manage.assert_idle(config, support)
        return True
    except Exception:
        return False


def validate_formatting(value):
    if (not isinstance(value, dict) or set(value) != set(DEFAULT_TEXT_FORMATTING)
            or type(value.get('showTimestamps')) is not bool
            or type(value.get('showProgressUpdates')) is not bool
            or value.get('paragraphSpacing') not in ('original', 'compact', 'comfortable')):
        raise common.BridgeError('Text settings require boolean showTimestamps and showProgressUpdates values, '
                                 'and paragraphSpacing set to original, compact, or comfortable.')
    return {name: value[name] for name in DEFAULT_TEXT_FORMATTING}


def saved_formatting(support):
    path = Path(support) / 'preferences.json'
    try:
        path = owned_file(path)
        if path.stat().st_size > MAX_INPUT_BYTES:
            raise ValueError('Oversized preferences')
        record = read_record(path)
        if type(record.get('format')) is not int or record['format'] != 1 or set(record) != {'format', 'textFormatting'}:
            raise ValueError('Invalid preferences format')
        return validate_formatting(record['textFormatting']), True
    except FileNotFoundError:
        return dict(DEFAULT_TEXT_FORMATTING), True
    except Exception:
        # Match the runtime fallback, never publish corrupted file contents.
        return dict(DEFAULT_TEXT_FORMATTING), False


def network_mode(config):
    mode = config.get('network', {}).get('mode', 'lan')
    return mode if mode in ('tailscale', 'lan', 'interface', 'expose') else 'unknown'


def pending_update(support):
    """A bounded, sanitized UI hint; it never authorizes a lifecycle change."""
    try:
        path = owned_file(Path(support) / 'pending-update.json')
        if path.stat().st_size > MAX_INPUT_BYTES:
            return None
        record = read_record(path)
        state = record.get('state')
        if state not in ('waiting', 'complete', 'stopped') or record.get('targetVersion') not in manage.VERSIONS:
            return None
        if state == 'waiting':
            expiry = record.get('expiresAt')
            if type(expiry) not in (int, float) or not time.time() < expiry <= time.time() + 3900:
                state = 'stopped'
        return {'state': state, 'targetVersion': record['targetVersion']}
    except Exception:
        return None


def status(support):
    support = Path(support)
    result = {'installed': (support / 'control.json').is_file(), 'running': False,
        'launchAtLogin': False, 'bridgeVersion': None, 'previousVersion': None,
        'state': 'not_installed', 'message': '', 'action': '', 'desktopCompatible': False,
        'desktopAvailable': desktop_available(), 'desktopVersion': None, 'desktopBuild': None,
        'reviewedDesktop': False, 'networkAvailable': False,
        'networkMode': 'unknown', 'networkVerified': False,
        'safeToChange': False, 'canStart': False, 'canChangePreferences': False, 'canRollback': False,
        'textFormatting': dict(DEFAULT_TEXT_FORMATTING), 'formattingPreferencesValid': True,
        'formattingSupported': False, 'canChangeFormatting': False,
        'pendingUpdate': None,
        'supportPath': str(support), 'checkedAt': checked_at()}
    build = common.desktop_build()
    result['desktopCompatible'] = build is not None or common.desktop_present()
    result['reviewedDesktop'] = build == common.EXPECTED_BUILD
    result['desktopVersion'] = build.get('CFBundleShortVersionString') if build else None
    result['desktopBuild'] = build.get('CFBundleVersion') if build else None
    runtime_manifest, available, info = False, False, None
    if result['installed']:
        try:
            control = installation(support)
            result['pendingUpdate'] = pending_update(support)
            manifest = release_summary(support, control['activeRelease'])
            runtime_manifest = True
            result['bridgeVersion'] = manifest['bridgeVersion']
            result['formattingSupported'] = manifest['bridgeVersion'] in FORMATTING_VERSIONS
            result['textFormatting'], result['formattingPreferencesValid'] = saved_formatting(support)
            if control.get('previousRelease'):
                with suppress(Exception):
                    previous = release_summary(support, control['previousRelease'])
                    result['previousVersion'] = previous['bridgeVersion']
                    result['canRollback'] = True
            service = service_snapshot(support)
            assert_owned_plist(support, missing_ok=True)
            result['running'] = service['loaded']
            result['launchAtLogin'] = manage.launch_at_login() and manage.plist_path().exists()
            result['canChangePreferences'] = manage.plist_path().exists()
            result['canChangeFormatting'] = result['formattingSupported'] and manage.plist_path().exists()
            config = common.load_config(owned_file(control['configPath']))
            result['networkAvailable'] = network_address(config) is not None
            result['networkMode'] = network_mode(config)
            result['networkVerified'] = result['networkMode'] == 'tailscale'
            result['safeToChange'] = safe_to_change(config, support)
            available, responded = False, False
            if not common.port_available(config.get('port', 3456)):
                with suppress(Exception):
                    info = common.api(config, '/api/info?provider=codex', timeout=1)
                    available = info.get('version') == manifest['bridgeVersion']
                    responded = True
                if not available:
                    result['safeToChange'] = False
            if not service['loaded']:
                state = 'stopped' if common.port_available(config.get('port', 3456)) else 'unmanaged_service'
                if state == 'unmanaged_service':
                    result['safeToChange'] = False
                else:
                    with suppress(Exception):
                        assert_startable(support, control, config)
                        result['canStart'] = True
            elif available:
                if not result['networkAvailable']:
                    state = 'waiting_for_tailscale'
                elif not result['desktopCompatible']:
                    state = 'waiting_for_desktop'
                elif not result['desktopAvailable']:
                    state = 'native_queue_mode' if native_queue_mode(info) else 'waiting_for_desktop'
                elif (not result['reviewedDesktop'] and manifest['bridgeVersion'] in
                      tuple('G2 Desktop Bridge ' + version for version in POLICY.get('desktopVersionLockedBridgeVersions', []))):
                    state = 'desktop_update_required'
                else:
                    state = 'ready' if result['safeToChange'] else 'busy'
            elif responded:
                state = 'unexpected_service'
                result['safeToChange'] = False
            else:
                state = 'starting'
                with suppress(Exception):
                    operational = read_record(support / 'status.json')
                    if (service['pid'] and operational.get('supervisorPid') == service['pid'] and
                            time.time() - (support / 'status.json').stat().st_mtime < 60):
                        candidate = operational.get('status')
                        if candidate in STATES and candidate not in ('ready', 'native_queue_mode', 'stopped'):
                            state = candidate
                        elif candidate in ('ready', 'native_queue_mode'):
                            state = 'unreachable'
                if state == 'starting' and not result['networkAvailable']:
                    state = 'waiting_for_tailscale'
            if common.pending_delivery(support):
                state = 'delivery_pending'
                result['safeToChange'] = False
            result['state'] = state
        except Exception:
            result.update(state='invalid_installation', safeToChange=False, canStart=False,
                          canChangePreferences=False, canChangeFormatting=False, canRollback=False)
    result['message'], result['action'] = STATES[result['state']]
    if result['state'] == 'waiting_for_desktop' and available and isinstance(info.get('bridgeHealth'), dict):
        if info['bridgeHealth'].get('nativeQueueSupported') is True:
            result['action'] = ('Open a chat on the glasses. If dictation is enabled for that chat, '
                                'Codex Mac App can receive a queued message. Live controls require the desktop connection.')
        elif info['bridgeHealth'].get('savedHistorySupported') is True:
            result['action'] = ('Open a conversation on the glasses to read available saved messages. '
                                'Live controls require a connection to the Codex Mac App.')
    result['services'] = service_rows(result, info, runtime_manifest, available)
    return result


def diagnostics(support):
    """Strict output allowlist: no raw status, config, subprocess, or task data."""
    result = status(support)
    detail = {'runtimeVerified': False, 'previousRuntimeVerified': None,
              'sourceAvailable': False, 'sourceChanged': None, 'checks': []}
    if result['installed']:
        try:
            control = installation(support)
            common.validate_release(support, control['activeRelease'])
            detail['runtimeVerified'] = True
            detail['checks'].append('The complete installed runtime and Node version passed verification.')
            if control.get('previousRelease'):
                try:
                    common.validate_release(support, control['previousRelease'])
                    detail['previousRuntimeVerified'] = True
                except Exception:
                    detail['previousRuntimeVerified'] = False
                    result['canRollback'] = False
                    detail['checks'].append('The previous release is unavailable or failed verification.')
            source = control.get('sourcePackage')
            if source and control.get('sourceFingerprint'):
                with suppress(OSError, ValueError):
                    fingerprint = manage.source_fingerprint(source)
                    detail.update(sourceAvailable=True, sourceChanged=fingerprint != control['sourceFingerprint'])
        except Exception:
            detail['checks'].append('The installed runtime failed verification. Reinstall a reviewed release.')
            result.update(state='invalid_installation', safeToChange=False, canStart=False)
            result['message'], result['action'] = STATES[result['state']]
    detail['checks'].append('Glasses connectivity is not measured; this checks the local service and its dependencies.')
    result['diagnostics'] = detail
    for service in result['services']:
        if service['id'] == 'runtime' and result['installed']:
            service.update(state='healthy' if detail['runtimeVerified'] else 'error', checkedAt=checked_at(),
                           detail='The complete installed runtime and Node version passed verification.' if detail['runtimeVerified'] else
                           'The installed runtime or Node version failed verification.')
    return result


def read_settings_input(stream):
    data = stream.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        raise common.BridgeError('The settings request is too large.')
    try:
        value = json.loads(data)
    except (ValueError, UnicodeDecodeError):
        raise common.BridgeError('The settings request must be valid JSON.') from None
    return value


def read_preferences(stream):
    value = read_settings_input(stream)
    if not isinstance(value, dict) or set(value) != {'launchAtLogin'} or type(value['launchAtLogin']) is not bool:
        raise common.BridgeError('Settings must contain only a boolean launchAtLogin value.')
    return value


def read_formatting(stream):
    return validate_formatting(read_settings_input(stream))


def check_start(support, control):
    _, manifest = common.validate_release(support, control['activeRelease'])
    legacy = manifest['bridgeVersion'] in tuple('G2 Desktop Bridge ' + version for version in POLICY['desktopVersionLockedBridgeVersions'])
    for name in manage.OPERATIONS:
        path = Path(support) / 'operations' / name
        # An older installed supervisor is self-contained and does not import
        # the new central loader. Updating the UI alone must not break its start.
        if name == 'native_queue.py' and not path.exists() and not path.is_symlink():
            # The standalone preference utility is optional when starting a previously installed service.
            continue
        if legacy and name in ('compatibility.py', 'compatibility.json') and not path.exists() and not path.is_symlink():
            continue
        owned_file(path)


def assert_control_idle(support, control, config):
    manage.assert_idle(config, support)
    if not common.port_available(config.get('port', 3456)):
        expected = release_summary(support, control['activeRelease'])['bridgeVersion']
        try:
            actual = common.api(config, '/api/info?provider=codex', timeout=2).get('version')
        except Exception:
            raise common.BridgeError('The bridge identity cannot be verified. No service was modified.') from None
        if actual != expected:
            raise common.BridgeError('The local service does not match the installed release. No service was modified.')


def assert_startable(support, control, config):
    """Same-release recovery may reconcile a journal but may never replay it."""
    if service_snapshot(support)['loaded'] or not common.port_available(config.get('port', 3456)):
        raise common.BridgeError('The bridge is not fully stopped. No second bridge was started.')
    try:
        operational = read_record(Path(support) / 'status.json')
    except FileNotFoundError:
        operational = {}
    if manage.managed_bridge_pid_alive(support, operational.get('bridgePid')):
        raise common.BridgeError('A managed bridge process is still running. No second bridge was started.')


def start_service(support, control, config):
    if service_snapshot(support)['loaded']:
        return
    check_start(support, control)
    assert_owned_plist(support, missing_ok=True)
    assert_startable(support, control, config)
    manage.write_plist(support)
    manage.wait_unloaded()
    assert_startable(support, control, config)
    manage.bootstrap()


def stop_service(support, control, config):
    assert_control_idle(support, control, config)
    if not service_snapshot(support)['loaded']:
        return
    # Recheck the launchd record immediately before targeting its stable label.
    if service_snapshot(support)['loaded']:
        assert_control_idle(support, control, config)
        manage.launchctl('bootout', manage.domain() + '/' + common.LABEL)
        manage.wait_unloaded()
        manage.wait_port_free(config.get('port', 3456))
    common.status(support, 'stopped', 'Bridge supervision was stopped for this login session.',
                  'The launch-at-login preference is unchanged. Desktop tasks remain in the Codex Mac App.')


def mutate(command, support, preferences=None):
    support = Path(support)
    # Validate before creating the lock directory; never manufacture an installation.
    installation(support)
    with common.exclusive_lock(support / 'run/management.lock'):
        control = installation(support)
        config = common.load_config(owned_file(control['configPath']))
        assert_owned_plist(support, missing_ok=command == 'start')
        service_snapshot(support)
        if command == 'start':
            start_service(support, control, config)
        elif command == 'stop':
            stop_service(support, control, config)
        elif command == 'restart':
            check_start(support, control)
            assert_control_idle(support, control, config)
            stop_service(support, control, config)
            start_service(support, control, config)
        elif command == 'set-preferences':
            # enable/disable changes next-login policy without unloading or
            # interrupting the currently registered service or its interactions.
            service_snapshot(support)
            manage.launchctl('enable' if preferences['launchAtLogin'] else 'disable',
                             manage.domain() + '/' + common.LABEL)
        elif command in ('set-formatting', 'reset-formatting'):
            if release_summary(support, control['activeRelease'])['bridgeVersion'] not in FORMATTING_VERSIONS:
                raise common.BridgeError('Install a bridge release with text settings before changing formatting.')
            formatting = validate_formatting(DEFAULT_TEXT_FORMATTING if command == 'reset-formatting' else preferences)
            path = support / 'preferences.json'
            if path.exists() or path.is_symlink():
                owned_file(path)
            common.atomic_json(path, {'format': 1, 'textFormatting': formatting})
        elif command == 'rollback':
            if not control.get('previousRelease'):
                raise common.BridgeError('No verified previous release is available.')
            common.validate_release(support, control['previousRelease'])
            assert_control_idle(support, control, config)
            service_snapshot(support)
            target = dict(control, activeRelease=control['previousRelease'], previousRelease=control['activeRelease'])
            manage.switch_release(support, target, control, config)
        else:
            raise common.BridgeError('This control command is not supported.')


def public_error(error):
    if isinstance(error, common.BridgeError):
        message = str(error)
        if message.startswith('launchd could not complete'):
            return 'macOS could not complete the service operation. Run diagnostics and retry.'
        return message
    if isinstance(error, subprocess.TimeoutExpired):
        return 'The service operation timed out. Refresh status before trying again.'
    return 'The operation could not be completed. Run diagnostics and check the managed installation.'


class JSONArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise common.BridgeError('Invalid command arguments. Use status, diagnose, start, stop, restart, '
                                 'set-preferences, set-formatting, reset-formatting, or rollback.')


def main(argv=None):
    support = common.DEFAULT_SUPPORT
    try:
        parser = JSONArgumentParser(description=__doc__)
        parser.add_argument('command', choices=('status', 'diagnose', 'start', 'stop', 'restart', 'set-preferences',
                                               'set-formatting', 'reset-formatting', 'rollback'))
        parser.add_argument('--support', type=Path, default=common.DEFAULT_SUPPORT)
        parser.add_argument('--apply', action='store_true')
        args = parser.parse_args(argv)
        support = args.support.absolute()
        os.umask(0o077)
        if args.command == 'status':
            result = status(support)
        elif args.command == 'diagnose':
            result = diagnostics(support)
        else:
            if not args.apply:
                raise common.BridgeError('Changing the service requires --apply.')
            preferences = read_preferences(sys.stdin.buffer) if args.command == 'set-preferences' else None
            if args.command == 'set-formatting':
                preferences = read_formatting(sys.stdin.buffer)
            mutate(args.command, support, preferences)
            result = status(support)
        result['ok'] = True
        print(json.dumps(result))
        return 0
    except Exception as error:
        # Never include an exception repr, child output, configuration, or traceback.
        result = status(support)
        result.update(ok=False, error=public_error(error))
        print(json.dumps(result))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
