"""One packaged compatibility policy, shared with the runtime and native app.

The desktop build is a recorded baseline, never permission to use a function.
Only immutable bridge/runtime dependencies use exact version constraints.
"""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
POLICY_PATH = HERE / 'compatibility.json'
if not POLICY_PATH.is_file():
    POLICY_PATH = HERE.parent / 'compatibility.json'
POLICY = json.loads(POLICY_PATH.read_text())
if POLICY.get('desktopPolicy') != 'observe':
    raise ValueError('The packaged compatibility policy is missing or invalid.')
EXPECTED_BUILD = {'CFBundleShortVersionString': POLICY['desktop']['version'],
                  'CFBundleVersion': POLICY['desktop']['build']}
EXPECTED_NODE_VERSION = POLICY['nodeVersion']
INSTALL_VERSION = 'G2 Desktop Bridge ' + POLICY['bridgeVersion']
BRIDGE_VERSIONS = tuple('G2 Desktop Bridge ' + version for version in POLICY['bridgeVersions'])
FORMATTING_VERSIONS = tuple('G2 Desktop Bridge ' + version for version in POLICY['formattingBridgeVersions'])


def reviewed_frozen_runtime(manifest):
    """Accept an older Node pin only for its reviewed, already frozen releases."""
    bridge = manifest.get('bridgeVersion')
    node = manifest.get('nodeVersion')
    if bridge not in BRIDGE_VERSIONS or not isinstance(node, str):
        return False
    if node == EXPECTED_NODE_VERSION:
        return True
    legacy = POLICY['frozenNodeVersions'].get(node, ())
    return bridge != INSTALL_VERSION and bridge.removeprefix('G2 Desktop Bridge ') in legacy
