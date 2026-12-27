#!/usr/bin/env python3
"""Build the standalone Ozwell Connect.app or package its signed release."""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

from disk_image import build_image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP_ID = 'org.mieweb.ozwell.connect-neb'
HELPER_ID = APP_ID + '.cua-driver'
APP_NAME = 'Ozwell Connect'
VERSION = '0.2.0'
CLI_SHA256 = '00c018292367b531b75ea14befda51ede638be4df8391dbf0fe1c0a262dc2dc0'
LOCK_SHA256 = 'd80d7fba54b40e476c1a39a793e3dd6e53a1f1e490d3d26b2e58665ced75fc3e'
NODE = '24.24.0'
CUA = '0.38.0'
NODE_SHA256 = 'da6b2823d4f2684b95e1073151cb21f7efa3ecacf03f0f0a7b179fc7f69cc0de'
CUA_SHA256 = '121cf20cafd2cfa69dd720e8967350c6406b22e558be6889de7a1ae3343b6d4b'


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def verify(path, expected):
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
            raise ValueError(f'Unexpected digest for {path.name}')


def verify_inputs(cli):
    verify(cli, CLI_SHA256)
    verify(ROOT / 'package-lock.json', LOCK_SHA256)


def fetch(cache, filename, url, digest):
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / filename
    if not target.exists():
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as file:
            partial = Path(file.name)
            try:
                with urllib.request.urlopen(url) as source:
                    shutil.copyfileobj(source, file)
                file.close()
                verify(partial, digest)
                partial.replace(target)
            finally:
                partial.unlink(missing_ok=True)
    verify(target, digest)
    return target


def unpack_driver(cache, temp):
    driver_name = f'cua-driver-rs-{CUA}-darwin-universal'
    driver_archive = fetch(cache, driver_name + '.tar.gz',
                           f'https://github.com/trycua/cua/releases/download/cua-driver-rs-v{CUA}/{driver_name}.tar.gz',
                           CUA_SHA256)
    # Use the standalone executable from the release. Its sibling app has a
    # separate signing identity, entitlements and macOS permission owner.
    run('/usr/bin/tar', '-xzf', driver_archive, '-C', temp, f'{driver_name}/cua-driver',
        f'{driver_name}/LICENSE', f'{driver_name}/THIRD_PARTY_NOTICES.md')
    folder = temp / driver_name
    run('codesign', '--verify', '--strict', '--all-architectures', '-R',
        '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists '
        'and identifier "cua-driver" and certificate leaf[subject.OU] = "YCK386LBJ7"',
        folder / 'cua-driver')
    return folder


def install_runtime(resources, helpers, cli, cache, temp):
    node_pkg = fetch(cache, f'node-v{NODE}.pkg',
                     f'https://nodejs.org/dist/v{NODE}/node-v{NODE}.pkg', NODE_SHA256)
    run('pkgutil', '--check-signature', node_pkg, stdout=subprocess.DEVNULL)
    run('pkgutil', '--expand-full', node_pkg, temp / 'node-pkg')
    shutil.copy2(temp / 'node-pkg' / f'node-v{NODE}.pkg/Payload/usr/local/bin/node', helpers / 'node')
    notices = resources / 'Licenses'
    notices.mkdir()
    shutil.copyfile(temp / 'node-pkg/Resources/license.rtf', notices / 'Node.rtf')
    driver = unpack_driver(cache, temp)
    shutil.copy2(driver / 'cua-driver', helpers / 'cua-driver')
    shutil.copyfile(driver / 'LICENSE', notices / 'Cua-LICENSE.txt')
    shutil.copyfile(driver / 'THIRD_PARTY_NOTICES.md', notices / 'Cua-THIRD_PARTY_NOTICES.md')
    verify_inputs(cli)
    with tarfile.open(cli) as tar:
        tar.extractall(temp / 'cli', filter='data')
    neb = resources / 'neb'
    shutil.move(temp / 'cli/package', neb)
    shutil.copyfile(HERE / 'verify-driver.cjs', neb / 'verify-driver.cjs')
    manifest = json.loads((neb / 'package.json').read_text())
    if (manifest['name'], manifest['version']) != ('@mieweb/neb', VERSION):
        raise ValueError('Unexpected bundled Neb CLI')
    root_manifest = json.loads((ROOT / 'package.json').read_text())
    if any(root_manifest[key] != manifest[key] for key in ['dependencies', 'optionalDependencies']):
        raise ValueError('Neb runtime declarations differ from the locked build input')
    modules = neb / 'node_modules'
    for cpu in ['arm64', 'x64']:
        install = temp / cpu
        install.mkdir()
        for name in ['package.json', 'package-lock.json']:
            shutil.copyfile(ROOT / name, install / name)
        run('npm', 'ci', '--os=darwin', f'--cpu={cpu}', '--omit=dev', '--ignore-scripts',
            '--no-audit', '--no-fund', cwd=install)
        tree = install / 'node_modules'
        if not (tree / '@openclaw' / f'fs-safe-darwin-{cpu}' / 'fs-safe-native.node').is_file():
            raise ValueError(f'Missing native filesystem binding for {cpu}')
        native = tree / '@trycua' / f'cua-driver-darwin-{cpu}'
        if not all((native / file).is_file() for file in ['libcua_driver_sdk.dylib', 'cua_driver_node_runtime.node']):
            raise ValueError(f'Missing embedded driver SDK for {cpu}')
        if cpu == 'arm64':
            shutil.move(tree, modules)
        else:
            # Arch-specific optional modules have distinct scoped package names.
            for pkg in tree.glob('@*/*'):
                dest = modules / pkg.relative_to(tree)
                if not dest.exists():
                    shutil.copytree(pkg, dest)
    (modules / '.package-lock.json').unlink()
    shutil.rmtree(modules / '.bin')
    pty = modules / 'node-pty'
    for path in [*pty.glob('prebuilds/win32-*'), pty / 'deps', pty / 'third_party', pty / 'src']:
        shutil.rmtree(path)
    for package in [*modules.glob('[!@.]*'), *modules.glob('@*/*')]:
        for name in ['test', 'tests', '__tests__', 'benchmarks', 'examples']:
            directory = package / name
            if directory.is_dir():
                shutil.rmtree(directory)
    return modules


def install_icon(resources, temp):
    icons = temp / 'AppIcon.iconset'
    icons.mkdir()
    for size in [16, 32, 128, 256, 512]:
        for scale in [1, 2]:
            suffix = '' if scale == 1 else '@2x'
            px = str(size * scale)
            run('/usr/bin/sips', '-s', 'format', 'png', '-z', px, px, HERE / 'AppIcon.svg',
                '--out', icons / f'icon_{size}x{size}{suffix}.png', stdout=subprocess.DEVNULL)
    run('/usr/bin/iconutil', '-c', 'icns', '-o', resources / 'AppIcon.icns', icons)


def sign(identity, path, entitlements=None, identifier=None):
    args = ['codesign', '--force', '--sign', identity,
            '--timestamp=none' if identity == '-' else '--timestamp']
    # Local ad hoc signatures have no Team ID for Node to match to its addons.
    # All release binaries and the app itself always use the hardened runtime.
    if identity != '-' or path.name != 'node':
        args.extend(['--options', 'runtime'])
    if identifier:
        args.extend(['--identifier', identifier])
    if entitlements:
        args.extend(['--entitlements', entitlements])
    run(*args, path)


def build_app(app, cli, cache, identity):
    if app.exists():
        raise ValueError('Choose a new output path for Ozwell Connect.app')
    with tempfile.TemporaryDirectory() as directory:
        temp = Path(directory)
        staged = temp / 'Ozwell Connect.app'
        contents = staged / 'Contents'
        resources, binaries, helpers = [contents / folder for folder in ['Resources', 'MacOS', 'Helpers']]
        resources.mkdir(parents=True)
        binaries.mkdir()
        helpers.mkdir()
        (contents / 'Info.plist').write_bytes(plistlib.dumps({
            'CFBundleExecutable': 'OzwellConnect', 'CFBundleIdentifier': APP_ID,
            'CFBundleName': APP_NAME, 'CFBundleDisplayName': APP_NAME,
            'CFBundleDevelopmentRegion': 'en', 'CFBundleIconFile': 'AppIcon',
            'NSScreenCaptureUsageDescription': 'Ozwell Connect checks screen access locally, then shows your screen to the viewer when you start sharing.',
            'CFBundlePackageType': 'APPL', 'CFBundleInfoDictionaryVersion': '6.0',
            'CFBundleShortVersionString': VERSION, 'CFBundleVersion': VERSION,
            'LSMinimumSystemVersion': '14.0', 'OzwellCLIArchiveSHA256': CLI_SHA256,
        }))
        install_icon(resources, temp)
        for localization in HERE.glob('*.lproj'):
            shutil.copytree(localization, resources / localization.name)
        modules = install_runtime(resources, helpers, cli, cache, temp)
        run('xcrun', 'clang', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=14.0',
            '-Wall', '-Wextra', '-Werror', '-fobjc-arc', '-framework', 'AppKit', '-framework', 'Security',
            '-framework', 'ApplicationServices', '-framework', 'ScreenCaptureKit',
            '-framework', 'CoreGraphics', '-framework', 'QuartzCore',
            '-o', binaries / 'OzwellConnect', *sorted(HERE.glob('*.m')))
        for target in sorted([*modules.rglob('*.node'), *modules.rglob('*.dylib'), *modules.rglob('spawn-helper')]):
            if target.name == 'spawn-helper':
                target.chmod(0o755)
            sign(identity, target)
        entitlements = temp / 'node-entitlements.plist'
        entitlements.write_bytes(plistlib.dumps({'com.apple.security.cs.allow-jit': True}))
        sign(identity, helpers / 'node', entitlements)
        sign(identity, helpers / 'cua-driver', identifier=HELPER_ID)
        sign(identity, staged)
        check_app(staged)
        run(helpers / 'node', '--input-type=module', '-e',
            "import 'sharp'; import '@trycua/cua-driver'; import {getFsSafeNativeStatus} from '@openclaw/fs-safe';"
            "if (!(await getFsSafeNativeStatus({probe:true})).loaded) throw Error('Missing native filesystem support');",
            cwd=resources / 'neb')
        run('ditto', staged, app)


def check_app(app):
    contents = app / 'Contents'
    info = plistlib.loads((contents / 'Info.plist').read_bytes())
    if (info.get('CFBundleIdentifier'), info.get('CFBundleVersion'), info.get('OzwellCLIArchiveSHA256'),
            info.get('CFBundleDisplayName'), info.get('CFBundleExecutable')) != (
            APP_ID, VERSION, CLI_SHA256, APP_NAME, 'OzwellConnect'):
        raise ValueError('Expected the matching standalone Ozwell Connect release.')
    for relative in ['MacOS/OzwellConnect', 'Helpers/node', 'Helpers/cua-driver']:
        arches = subprocess.check_output(['xcrun', 'lipo', '-archs', contents / relative], text=True)
        if set(arches.split()) != {'arm64', 'x86_64'}:
            raise ValueError(f'{relative} must support arm64 and x86_64')
    resources = contents / 'Resources'
    required = ['AppIcon.icns', 'neb/dist/neb/cli.js', 'neb/verify-driver.cjs',
                'Licenses/Cua-LICENSE.txt', 'Licenses/Cua-THIRD_PARTY_NOTICES.md', 'Licenses/Node.rtf']
    if not all((resources / name).is_file() for name in required):
        raise ValueError('Expected the app icon, bundled Neb CLI, permission check and license notices')
    if {item.name for item in (contents / 'Helpers').iterdir()} != {'node', 'cua-driver'}:
        raise ValueError('Expected only the standalone Node runtime and embedded driver')
    run('codesign', '--verify', '--strict', '--all-architectures', '-R',
        f'=identifier "{HELPER_ID}"', contents / 'Helpers/cua-driver')
    run('codesign', '--verify', '--deep', '--strict', '--all-architectures', app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--verify-inputs', action='store_true', help='check the local Neb archive and lockfile without downloading or signing')
    action.add_argument('--build-app', type=Path, metavar='APP', help='create a signed or ad hoc app')
    action.add_argument('--pack-app', type=Path, metavar='APP', help='package a signed app in a compressed disk image')
    parser.add_argument('--neb', type=Path, default=ROOT / 'artifacts/standalone/neb-cli.tgz')
    parser.add_argument('--cache', type=Path, default=Path.home() / 'Library/Caches/ozwell-build')
    parser.add_argument('--identity', default='-', help='Developer ID Application identity or "-" for local tests')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/standalone')
    args = parser.parse_args()
    if args.verify_inputs:
        verify_inputs(args.neb)
    elif args.build_app:
        build_app(args.build_app, args.neb, args.cache, args.identity)
    else:
        check_app(args.pack_app)
        build_image(args.pack_app, args.output)


if __name__ == '__main__':
    main()
