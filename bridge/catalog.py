"""Read-only desktop version observation; task listing lives in catalog.mjs."""
import json
from pathlib import Path
import sys

mode = sys.argv[1]
if mode == 'version':
    # Source runs share the operations helper; builds include its generated copy.
    if not (Path(__file__).parent / 'desktop_location.py').exists():
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'operations'))
    from desktop_location import desktop_build
    print(json.dumps(desktop_build()))
else:
    raise SystemExit('Unsupported catalog operation')
