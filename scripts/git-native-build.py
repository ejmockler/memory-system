#!/usr/bin/env python3
"""Local reproducible recipe/provenance, not a claim of bit-identical Swift builds."""
import argparse, hashlib, json, os, pathlib, platform, resource, selectors, subprocess, tempfile
ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT/'native/git-events.swift'
BINARY = ROOT/'bin/git-events-native'
RECEIPT = ROOT/'bin/git-events-native.build.json'
def digest(p):
    if p.is_symlink() or not p.is_file(): raise ValueError('native input must be a regular non-symlink file')
    return hashlib.sha256(p.read_bytes()).hexdigest()
def probe(binary):
    def limits():
        soft,hard=resource.getrlimit(resource.RLIMIT_NOFILE)
        resource.setrlimit(resource.RLIMIT_NOFILE,(max(soft,4096),hard))
    proc=subprocess.Popen([str(binary)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,preexec_fn=limits)
    try:
        proc.stdin.write(b'{"generation":1,"subscriptions":[]}\n');proc.stdin.flush()
        with selectors.DefaultSelector() as sel:
            sel.register(proc.stdout,selectors.EVENT_READ)
            if not sel.select(10): raise ValueError('native readiness timeout')
            line=os.read(proc.stdout.fileno(),4096)
        if json.loads(line)!=dict(type='ready',generation=1,subscriptions=0,streamRoots=0,boundaryDescriptors=0): raise ValueError('native protocol mismatch')
        proc.stdin.close();proc.wait(timeout=5)
        if proc.returncode: raise ValueError('native shutdown failed')
    finally:
        if proc.poll() is None: proc.kill();proc.wait()
def check():
    r=json.loads(RECEIPT.read_text())
    expected={'schema':1,'platform':platform.system(),'machine':platform.machine(),'source_sha256':digest(SOURCE),'binary_sha256':digest(BINARY),'recipe':['/usr/bin/swiftc','-O','native/git-events.swift']}
    if any(r.get(k)!=v for k,v in expected.items()) or platform.system()!='Darwin': raise ValueError('native build missing, stale or wrong host')
    if not os.access(BINARY,os.X_OK): raise ValueError('native helper not executable')
    probe(BINARY)
    return [{'path':str(p),'sha256':digest(p)} for p in (SOURCE,BINARY,RECEIPT)]
def build():
    if platform.system()!='Darwin': raise ValueError('macOS required')
    BINARY.parent.mkdir(exist_ok=True)
    source_hash=digest(SOURCE)
    fd,name=tempfile.mkstemp(prefix='.git-events-native-',dir=BINARY.parent);os.close(fd);temp=pathlib.Path(name)
    try:
        subprocess.run(['/usr/bin/swiftc','-O',str(SOURCE),'-o',str(temp)],check=True,timeout=120)
        os.chmod(temp,0o755);probe(temp)
        if digest(SOURCE)!=source_hash: raise ValueError('source changed during build')
        r={'schema':1,'platform':platform.system(),'machine':platform.machine(),'source_sha256':source_hash,'binary_sha256':digest(temp),'recipe':['/usr/bin/swiftc','-O','native/git-events.swift'],'compiler':subprocess.check_output(['/usr/bin/swiftc','--version'],text=True,timeout=10).strip(),'probe':'empty-plan-ready-and-clean-exit'}
        os.replace(temp,BINARY)
        fd,name=tempfile.mkstemp(prefix='.git-events-native-',dir=BINARY.parent);temp=pathlib.Path(name)
        with os.fdopen(fd,'w') as f: json.dump(r,f,sort_keys=True);f.write('\n');f.flush();os.fsync(f.fileno())
        os.replace(temp,RECEIPT)
    finally:
        temp.unlink(missing_ok=True)
if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('action',choices=['build','check']);args=parser.parse_args()
    if args.action=='build': build()
    print(json.dumps(check()))
