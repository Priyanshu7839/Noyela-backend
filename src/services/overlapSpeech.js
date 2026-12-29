// Decides what words spoken while Noyela is talking mean:
//   "ignore" she goes on at once: noise, "hmm", "okay", a stray word, or her own echo
//   "hold"   she stays paused: "Hey Noyela", "wait"; the Pi lets her go on if nothing follows
//   "stop"   the words replace what she was saying
const HUM = /^(?:h+m+|m+h*m*|u+h+|u+m+|a+h+|o+h+|e+r+|हम्+|हूँ|हूं|उम्+|अ+|ओह)$/iu;
const LISTENING = new Set(["yeah", "yes", "yep", "ok", "okay", "right", "sure", "nice", "good", "cool", "wow", "haan", "han", "ha", "ji", "achha", "acha", "accha", "theek", "thik", "hai", "sahi", "हाँ", "हां", "हा", "जी", "अच्छा", "ठीक", "है", "सही", "ओके"]);
const STOP_WORDS = new Set(["stop", "no", "enough", "quiet", "bas", "chup", "nahi", "nahin", "cancel", "bye", "goodbye", "बाय", "बस", "चुप", "नहीं", "स्टॉप", "बंद"]);
const WAIT = /^(?:(?:just |please |hey |okay |ok )*(?:wait|hold on|hang on|one (?:second|minute|moment|sec)|a (?:second|minute|moment|sec)|pause|ruko|ruk jao|ruk ja|rukiye|ek (?:minute|min|second|sec)|रुको|रुकिए|रुकिये|रुक जाओ|रुक जा|एक (?:मिनट|सेकंड)|वेट)(?: please| ek (?:minute|second)| a (?:minute|second|moment)| ज़रा| जरा)*)$/iu;
const GREETING = /^(?:hey|hi|hello|hay|he|ok|okay|हे|हाय|है|हेलो)$/iu;
const words = (text) => String(text ?? "").toLowerCase().normalize("NFC").match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];

// Smallest number of edits to turn `a` into some part of `b`.
function editsInside(a, b, anywhere) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => (anywhere ? 0 : j));
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), row[j] + 1, next[j - 1] + 1);
    }
    row = next;
  }
  return anywhere ? Math.min(...row) : row[b.length];
}

function isHerName(heard) {
  const name = heard.filter((word) => !GREETING.test(word)).join("");
  if (heard.length > 4 || name.length < 3 || name.length > 9) return false;
  return /^n/.test(name) ? editsInside([...name], [..."noyela"], false) <= 3 : /^न[ोौाै]?[एयइवे]/u.test(name) && /ल[ाे]?$/u.test(name);
}

// True when at least three words in a row, most of what was heard, are her own words.
function isEcho(heard, spoken) {
  if (heard.length < 3) return false;
  let best = 0;
  for (let i = 0; i < heard.length; i += 1) {
    for (let j = 0; j < spoken.length; j += 1) {
      let run = 0;
      while (i + run < heard.length && heard[i + run] === spoken[j + run]) run += 1;
      best = Math.max(best, run);
    }
  }
  return best >= 3 && best / heard.length >= 0.7;
}

// Her own voice is often misheard ("I'm Noyela" as "I know yellow"), so also compare letters, not only words.
function isMisheardEcho(heard, spoken) {
  const a = [...heard.join("")];
  const b = [...spoken.join("")];
  if (heard.length < 2 || a.length < 10 || b.length < a.length / 2) return false;
  return 1 - editsInside(a, b, true) / a.length >= 0.75;
}

export function judgeOverlap(heardText, spokenText) {
  const heard = words(heardText);
  if (heard.every((word) => HUM.test(word))) return "ignore";
  if (isHerName(heard) || WAIT.test(heard.join(" "))) return "hold";
  if (heard.some((word) => STOP_WORDS.has(word)) && heard.length <= 3) return "stop";
  // After a question even one word is an answer. Otherwise it takes at least two, so stray words do not stop her.
  const asked = /[?？]/.test(spokenText);
  if (!asked && (heard.length < 2 || (heard.length <= 3 && heard.every((word) => HUM.test(word) || LISTENING.has(word))))) return "ignore";
  const spoken = words(spokenText);
  return isEcho(heard, spoken) || isMisheardEcho(heard, spoken) ? "ignore" : "stop";
}
