import assert from "node:assert/strict";
import { test } from "node:test";
import { NormalConversationPrompt } from "../src/prompts/normalConversationPrompt.js";
import { CharacterPrompt, STOCK_PHRASES, stockPhrasesIn } from "../src/prompts/noyelaCharacter.js";

test("stock phrases are found in any spelling, and ordinary words never are", () => {
  assert.deepEqual(stockPhrasesIn("Well, YOU’VE got this!"), ["you've got this"]);
  assert.deepEqual(stockPhrasesIn("You're enough, Asha."), ["you are enough"]);
  assert.deepEqual(stockPhrasesIn("Progress, not perfection."), ["progress not perfection"]);
  for (const fine of ["Breathe at your own pace.", "That's a beautiful coat.", "Sorry, that was wrong.", "Is it safe with retinol? Yes.", "I see your hairline is fine.", "The journey home takes an hour."]) assert.deepEqual(stockPhrasesIn(fine), [], fine);
  for (const phrase of STOCK_PHRASES) assert.deepEqual(stockPhrasesIn(phrase).includes(phrase), true, phrase);
});
test("the character leads the instructions, and nothing in them contradicts it", () => {
  assert.ok(NormalConversationPrompt.startsWith(CharacterPrompt));
  assert.doesNotMatch(NormalConversationPrompt, /seven and nine|compliment, one thing|Never shame them|warm, confident friend/);
  assert.match(NormalConversationPrompt, /Never give a score/);
});
