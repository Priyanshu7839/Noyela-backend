// Decides from the user's words whether a conversation is over. "Bye", "that's all" or a plain "thank you" ends it
// at once: she says a short goodbye and never asks if they are sure. A question, or news about themselves, does not.
const DONE = /\b(?:good ?bye|bye(?: ?bye)?|see (?:you|ya)|that(?:'?s| is| will be| would be|'?ll be|'?d be) (?:all|it for (?:now|today))|that(?: would|'?d| will|'?ll) be it|(?:i'?m|i am|we'?re|we are|all) done(?! with)|nothing else|no(?:thing)? more|(?:end|close|stop|finish) (?:the |this |our )?(?:conversation|chat|session|call)|(?:just )?(?:stop|quit) talking|don'?t talk to me|talk (?:to you )?(?:later|soon|tomorrow)|(?:i )?(?:have to|need to|got to|gotta|must) go(?: now)?|bas itna(?: hi)?|bas ho gaya|aur kuch? nah?in?|kuch? nah?in? aur|phir milte|baad me(?:i)?n baat|good ?night(?=[\s.!,]*(?:no\w*)?[\s.!]*$))\b|बाय|अलविदा|बस इतना|बस हो गया|और कुछ नहीं|कुछ नहीं और|फिर मिल|बाद में बात|शुभ रात्रि|गुड ?नाइट/iu;
const QUESTION = /[?？]|(?:^|[.!,] *)(?:and |but |so |okay |ok |aur |lekin )*(?:how|what|which|when|where|why|who|can|could|should|would you|will|do|does|did|is|are|have you|tell|show|one more|also|actually|wait|kya|kaise|kaun|kab|kitna|batao|क्या|कैसे|कौन|कब|कितना|बताओ|एक और)\b/iu;
const THANKS = new Set("thank thanks thankyou thankya thx shukriya dhanyavad dhanyawad धन्यवाद शुक्रिया थैंक थैंक्यू थैंक्स".split(" "));
const SOFT = new Set("you u so much very a lot ok okay cool great good nice perfect alright right fine awesome lovely that's thats that this is it yeah yes no nope noyela and well then sure really for your the help advice tip tips suggestion time today now i i'll will try do got all everything ठीक है अच्छा यू बहुत जी नहीं आपका theek thik hai accha acha achha bahut ji nahi aapka".split(" "));
const words = (text) => text.toLowerCase().normalize("NFC").replace(/’/g, "'").match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];
const isName = (word) => /^no[iy]\w{0,5}$/.test(word) || /^नो[एय]/u.test(word);

export function isGoodbye(text) {
  const clean = String(text ?? "").replace(/’/g, "'").trim();
  const heard = words(clean);
  if (heard.length === 0 || isQuestion(clean)) return false;
  if (DONE.test(clean) && heard.length <= 16) return true;
  return (heard.some((word) => THANKS.has(word)) || /\bthat'?s it\b/i.test(clean)) && heard.every((word) => THANKS.has(word) || SOFT.has(word) || isName(word));
}

export const isQuestion = (text) => QUESTION.test(String(text ?? ""));

export function farewell(name, language) {
  return `You are Noyela, the composed, dry and kind voice of a mirror, and a woman. The user is finished. Say goodbye in at most six words, plainly and a little differently each time${name ? `; their name, ${name}, only if it sounds natural` : ""}${language ? `, in ${language}` : ", in the language of the conversation"}. If they told you to stop talking, say only "Of course." Ask nothing, offer nothing, no exclamation mark, no "you've got this", and do not mention wrapping up.`;
}
