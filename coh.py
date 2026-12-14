#!/usr/bin/env python3
import subprocess, tempfile, os, numpy as np, soundfile as sf
from scipy import signal
SR=44100
def decode(p):
    t=tempfile.NamedTemporaryFile(suffix=".wav",delete=False).name
    subprocess.run(["ffmpeg","-y","-loglevel","error","-i",p,"-ar",str(SR),"-ac","2","-c:a","pcm_f32le",t],check=True)
    a,_=sf.read(t,dtype="float32",always_2d=True);os.unlink(t);return a.mean(axis=1)
full=decode("Bring Me The Horizon - Doomed (Lyrics).mp3")
inst=decode("BRING ME THE HORIZON - DOOMED (OFFICIAL INSTRUMENTAL).mp3")
off=93095
full=full[off:]; n=min(len(full),len(inst)); full=full[:n]; inst=inst[:n]
# overall coherence
f,Cxy=signal.coherence(inst,full,nperseg=8192)
print(f"mean coherence (whole song): {Cxy.mean():.3f}")
# best single gain+ residual on a 10s instrumental-likely region near start
for label,(s,e) in {"intro 0-10s":(0,10),"mid 130-140s":(130,140),"break? 200-210s":(200,210)}.items():
    a=inst[s*SR:e*SR]; b=full[s*SR:e*SR]
    g=np.dot(a,b)/(np.dot(a,a)+1e-9)
    res=b-g*a
    rr=10*np.log10((np.mean(b**2))/(np.mean(res**2)+1e-12))
    corr=np.corrcoef(a,b)[0,1]
    print(f"  {label:16s} gain={g:+.3f} corr={corr:+.3f} broadband-cancel={rr:.1f} dB")
