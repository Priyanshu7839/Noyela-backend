// Gives an existing user an email login, so data saved before accounts existed is kept.
//   node scripts/setLogin.js <userId>
import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

import { getPool } from "../src/db/pool.js";
import { hashPassword, readDetails } from "../src/services/accounts.js";

const [userId] = process.argv.slice(2);
if (!userId || !process.stdin.isTTY) {
  console.error("Usage, in a terminal: node scripts/setLogin.js <userId>");
  process.exit(1);
}
let hidden = false;
const output = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk); done(); } });
const terminal = createInterface({ input: process.stdin, output, terminal: true });
const ask = async (question, secret = false) => {
  process.stdout.write(question);
  hidden = secret;
  const answer = await terminal.question("");
  hidden = false;
  if (secret) process.stdout.write("\n");
  return answer;
};
try {
  const { name, email, password } = readDetails({ name: await ask("Name: "), email: await ask("Email: "), password: await ask("Password (not shown): ", true) });
  if (await ask("Password again: ", true) !== password) throw new Error("The passwords are different. Nothing was changed.");
  const { rowCount } = await getPool().query("UPDATE users SET name = $2, email = $3, password_hash = $4 WHERE id = $1 AND email IS NULL", [userId, name, email, await hashPassword(password)]);
  console.log(rowCount === 1 ? "Done. You can now log in with this email." : "Nothing was changed: there is no such user, or it already has a login.");
} catch (error) {
  console.error(error.code === "23505" ? "This email already belongs to another account. Nothing was changed." : error.message);
  process.exitCode = 1;
} finally {
  terminal.close();
  await getPool().end();
}
