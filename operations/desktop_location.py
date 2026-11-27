"""Find recognized desktop identities without tying availability to a build."""
from pathlib import Path
import plistlib
import socket

BUNDLE_ID = 'com.openai.codex'
BUILD_KEYS = ('CFBundleShortVersionString', 'CFBundleVersion')
DESKTOP_CONNECTION_ACTION = ('Open the Codex Mac App. If it is already open, finish active tasks '
                             'before reopening the app and checking again.')


def desktop_available():
    """Check whether the local socket accepts a connection without sending a request."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            probe.settimeout(.25)
            probe.connect(str(Path.home() / '.codex/ipc/ipc.sock'))
        return True
    except OSError:
        return False


def desktop_builds(directories=None):
    directories = directories if directories is not None else (
        Path('/Applications'), Path.home() / 'Applications')
    builds = []
    for directory in directories:
        for name in ('ChatGPT.app', 'Codex.app'):
            path = Path(directory) / name / 'Contents/Info.plist'
            try:
                info = plistlib.loads(path.read_bytes())
            except (OSError, plistlib.InvalidFileException):
                continue
            if info.get('CFBundleIdentifier') == BUNDLE_ID:
                builds.append({key: info.get(key) for key in BUILD_KEYS})
    return builds


def desktop_present(directories=None):
    return bool(desktop_builds(directories))


def desktop_build(directories=None):
    builds = desktop_builds(directories)
    # Conflicting installed builds only make the reported version ambiguous.
    # Presence and protocol availability must not inherit this ambiguity.
    if not builds or any(build != builds[0] for build in builds):
        return None
    return builds[0]
