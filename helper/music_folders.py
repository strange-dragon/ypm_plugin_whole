"""Read only the active player's musicFolders, never another installation's prefs."""
import json
import os
import sys


def legacy_support_dirs():
    """Only used for standalone --auto invocations without host.dataDir."""
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        base = os.path.join(home, "Library", "Application Support")
    elif sys.platform == "win32":
        base = os.environ.get("APPDATA") or home
    else:
        base = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
    return [os.path.join(base, n) for n in ("YesPlayMusic", "YesPlayMusic-dev")]


def host_music_folders(data_dir=None):
    """Both 3.0 and current desktop use <app data>/plugin-data/<id>."""
    if data_dir:
        plugin_parent = os.path.dirname(os.path.normpath(data_dir))
        support_dirs = [os.path.dirname(plugin_parent)]
    else:
        support_dirs = legacy_support_dirs()

    folders = None
    for support in support_dirs:
        try:
            with open(os.path.join(support, "prefs.json"), encoding="utf-8-sig") as prefs:
                data = json.load(prefs)
        except FileNotFoundError:
            continue
        if not isinstance(data, dict):
            raise ValueError("YesPlayMusic 的 prefs.json 格式无效")
        value = data.get("musicFolders")
        if value is not None:
            if not isinstance(value, list):
                raise ValueError("YesPlayMusic 的 musicFolders 格式无效")
            folders = [x for x in value if isinstance(x, str) and x.strip()]
            break

    if folders is None:
        home = os.path.expanduser("~")
        folders = [os.path.join(home, "Music"), os.path.join(home, "Documents", "Music")]
    roots, seen = [], set()
    for folder in folders:
        full = os.path.abspath(os.path.expanduser(folder))
        real = os.path.normcase(os.path.realpath(full))
        if real not in seen and os.path.isdir(full):
            seen.add(real)
            roots.append(full)
    return roots
