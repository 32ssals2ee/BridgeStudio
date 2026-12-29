"""Wrap only the freshly verified portable build, never an installation directory."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

HERE = Path(__file__).resolve().parent


def build(archive, work, version, out):
    if out.exists() or out.suffix.lower() != '.exe':
        raise ValueError('Choose a new setup .exe path')
    out.parent.mkdir(parents=True, exist_ok=True)
    pins = json.loads((HERE / 'portable-manifests.json').read_bytes())
    if not pins or not all(re.fullmatch(r'[0-9a-f]{64}', h) for h in pins.values()):
        raise ValueError('Invalid legacy Windows manifest pin')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    identity = work / 'SetupIdentity.cs'
    identity.write_text(
        f'[assembly: System.Reflection.AssemblyVersion("{version}.0")]\n'
        'namespace BridgeRemoval { static class SetupIdentity {\n'
        f'internal const string Archive = "{digest}";\n'
        'internal static readonly string[] Portable = {'
        + ','.join(json.dumps(h) for h in pins.values()) + '};\n} }\n', encoding='ascii')
    csc = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    refs = ['System', 'System.Core', 'System.Drawing', 'System.IO.Compression', 'System.Windows.Forms',
            'System.Web.Extensions', 'Microsoft.CSharp']
    setup = work / 'BridgeStudio-Setup.exe'
    subprocess.run([str(csc), '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/debug-', '/codepage:65001',
                    '/out:' + str(setup), '/win32manifest:' + str(HERE / 'app.manifest'),
                    '/win32icon:' + str(work / 'desktop-build/Studio.ico'),
                    '/resource:' + str(archive) + ',BridgeSetup.Zip',
                    *('/reference:' + lib + '.dll' for lib in refs), str(identity),
                    *(str(HERE / n) for n in ('Setup.cs', 'SetupPlan.cs', 'MaintenanceGate.cs',
                                              'RemovalFiles.cs', 'Registration.cs'))], cwd=HERE, check=True)
    subprocess.run([str(setup), '--verify'], check=True, timeout=90)
    if setup.read_bytes().count(archive.read_bytes()) != 1:
        raise ValueError('Embedded portable ZIP mismatch')
    setup.rename(out)
    print('setup', version, hashlib.sha256(out.read_bytes()).hexdigest())
