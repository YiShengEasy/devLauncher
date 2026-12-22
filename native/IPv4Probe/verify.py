"""Exercise production packet code on loopback only."""
import pathlib
import socket
import subprocess
import tempfile
import mac

root=pathlib.Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as s:
    subprocess.run(["javac","-encoding","UTF-8","-d",tmp,str(root/"Probe.java"),str(root/"ProbeTest.java")],check=True)
    s.bind(("127.0.0.1",0))
    with subprocess.Popen(["java","-cp",tmp,"com.easyxuan.ipv4probe.ProbeTest"],
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as p:
        for size in [1,2]:
            code=p.stdout.readline().strip()
            endpoints,key=mac.invite(code)
            assert endpoints==list(mac.TARGETS[:size])
            try:
                mac.invite(('A' if code[0]!='A' else 'B')+code[1:])
                raise AssertionError("wrong checksum")
            except ValueError:
                pass
            print(mac.reply(endpoints,key), file=p.stdin, flush=True)
        port=int(p.stdout.readline())
        print(s.getsockname()[1],file=p.stdin,flush=True)
        received,rtts,changed=mac.measure(s,[("127.0.0.1",port)],key,wait=6)
        report=p.stdout.readline().strip()
        assert p.wait(timeout=8)==0 and report.startswith("OK ") and received>=3 and len(rtts)>=3 and not changed
        print("PASS one/two candidates, checksum, wrong key, STUN response and bidirectional UDP echoes",received,len(rtts),report)
