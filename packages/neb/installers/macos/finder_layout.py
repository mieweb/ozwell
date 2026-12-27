"""Regenerate FinderLayout with ds_store 1.3.4 when the installer layout changes.

The release build copies this asset directly so it works on a headless builder
without Finder access, a real mounted volume, or a Python package dependency.
"""
from pathlib import Path

from ds_store import DSStore


if __name__ == '__main__':
    with DSStore.open(str(Path(__file__).with_name('FinderLayout')), 'w+') as layout:
        root = layout['.']
        root['vSrn'] = ('long', 1)
        root['icvl'] = ('type', b'icnv')
        root['bwsp'] = {
            'WindowBounds': '{{180, 180}, {600, 300}}',
            'ShowToolbar': False,
            'ShowSidebar': False,
            'ShowPathbar': False,
            'ShowStatusBar': False,
            'ShowTabView': False,
        }
        root['icvp'] = {
            'viewOptionsVersion': 1,
            'arrangeBy': 'none',
            'labelOnBottom': True,
            'showIconPreview': True,
            'showItemInfo': False,
            'textSize': 14.0,
            'iconSize': 128.0,
            'gridSpacing': 100.0,
        }
        layout['Ozwell Connect.app']['Iloc'] = (150, 123)
        layout['Applications']['Iloc'] = (450, 123)
