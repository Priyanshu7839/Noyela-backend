import subprocess, os, re, random, sys
from concurrent.futures import ThreadPoolExecutor
odd = "Albert Bad Bahh Bells Boing Bubbles Cellos Wobble Fred Good Jester Junior Kathy Organ Superstar Ralph Trinoids Whisper Zarvox".split()
V = {}
for l in subprocess.run(["say", "-v", "?"], capture_output=True, text=True).stdout.splitlines():
    m = re.match(r"(.+?)\s+([a-z]{2}_[A-Z]{2,3})\s+#", l)
    if m and m[2][:2] in ("en", "hi") and not any(m[1].startswith(o) for o in odd): V[m[1]] = m[2]
names = sorted(V); print(len(names), "voices"); os.makedirs("pos", exist_ok=True); os.makedirs("neg", exist_ok=True)
CALL = ["Hey Noyela", "Hey, Noyela!", "Hey Noyella", "Hey No yella", "Hey Noy ella", "Hey Noyla"]; HI = ["हे नोएला", "हे नोयेला"]
NEAR = ["Hey Nora", "Hey Nokia", "Hey Noah", "Hey Siri", "Hey Google", "Alexa", "Hey Neela", "Hey nobody", "Hey no way", "Hey Ella", "Noelle", "Hey Layla", "Hey Angela", "Hey nice to see you", "No, yeah, la la", "Hey", "Hello", "Hey yellow", "Okay Nora", "Hey now listen", "vanilla", "Hey Manoela is here", "a novella", "Hey buddy", "hey no", "Oh yeah, lah", "say no yelling", "They know Ella"]
TALK = ["Can you please close the door, it is getting cold in here.", "I need to buy milk, eggs and some bread on the way home tonight.", "What time is the meeting tomorrow, is it at ten or eleven?", "My skin feels a bit dry after washing, maybe I should change my cleanser.", "Turn off the fan and switch on the light in the bathroom.", "The traffic near the station was terrible this morning, it took me one hour.", "Did you call mom today? She was asking about the weekend.", "No, I don't think so. Yeah, let's go there later.", "He said the new phone has a really good camera and long battery life.", "Where did you keep my towel? I can't find it anywhere."]
HT = ["आज खाना क्या बना है, मुझे बहुत भूख लगी है।", "अरे यार, दरवाज़ा बंद कर दो, बाहर बहुत शोर है।", "नहीं यार, मैं कल आऊँगा, अभी घर पर हूँ।", "पानी गरम कर दो, मुझे नहाना है।"]
jobs = []; R = random.Random(1)
for i, v in enumerate(names):
    hi = V[v].startswith("hi")
    for j, t in enumerate(HI * 3 if hi else CALL): jobs.append((f"pos/{i:02d}_{j}.wav", v, t, R.choice([140, 160, 175, 190, 215])))
    for j, t in enumerate((HT if hi else R.sample(NEAR, 9) + R.sample(TALK, 3))): jobs.append((f"neg/{i:02d}_{j}.wav", v, t, R.choice([150, 175, 200])))
stuck = {}
def quiet(c, v):
    if stuck.get(v, 0) > 1: return
    try: subprocess.run(c, capture_output=True, timeout=8)
    except subprocess.TimeoutExpired: stuck[v] = stuck.get(v, 0) + 1
def go(a):
    p, v, t, r = a
    if not os.path.exists(p) or os.path.getsize(p) < 5000: quiet(["say", "-v", v, "-r", str(r), "-o", p, "--data-format=LEI16@16000", t], v)
with ThreadPoolExecutor(5) as ex: list(ex.map(go, jobs))
print("skipped", stuck); open("voices.txt", "w").write("\n".join(f"{i:02d} {V[v]} {v}" for i, v in enumerate(names)))
