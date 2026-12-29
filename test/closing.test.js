import assert from "node:assert/strict";
import { test } from "node:test";
import { isGoodbye } from "../src/services/closing.js";

test("goodbyes and plain thanks end the conversation at once", () => {
  for (const text of ["Thank you.", "Thank you, Noyla.", "Thanks!", "Thanks a lot, bye.", "Okay, thank you so much.", "No, thank you.", "Thank you, I'll try that.", "Thanks for your help today", "That's. Thank you. Okay, cool. Thank you.", "Okay, that's it.", "धन्यवाद", "ठीक है, धन्यवाद।", "Shukriya ji", "थैंक यू",
    "No, that would be it for now, and.", "Bye.", "Okay bye Noyela!", "That's all, thank you.", "That’s all for today", "I'm done.", "Nothing else, thanks.", "Good night Noyela.", "I have to go now.", "bas itna hi", "बस इतना ही, धन्यवाद।", "और कुछ नहीं", "Okay, talk to you later", "Stop the conversation."]) assert.equal(isGoodbye(text), true, text);
});
test("questions, answers and news never end it", () => {
  for (const text of ["Thank you, Noyla. That would be it. Have you sent that to my app?", "Thanks, and how do I use it?", "Thanks, I use a Lakme sunscreen.", "Thank you, my skin is dry these days.", "Which is a good night cream for me?", "I use a good night cream.", "I'm done with my toner, what next?", "I'm done with my toner.", "Is that all?", "Nothing, just a mildly for hair wash and.", "Nothing as such.", "Yes.", "Okay.", "No.", "More polished, a bit more shine.", "How do I look?", "", "...", "Now, how do I deep.", "नहीं"]) assert.equal(isGoodbye(text), false, text);
});
