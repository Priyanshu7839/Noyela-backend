import "dotenv/config";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Files } from "files-sdk";
import { neon } from "files-sdk/neon";

const requiredEnv = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3", "AWS_REGION"];
const missing = requiredEnv.filter((name) => !process.env[name]);
if (missing.length) throw new Error(`Missing Neon Object Storage env vars: ${missing.join(", ")}`);

const files = new Files({ adapter: neon({ bucket: "uploads" }) });
const sourcePath = new URL("./fixtures/storage-smoke.txt", import.meta.url);
const content = await fs.readFile(sourcePath, "utf8");
const key = `verification/${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.txt`;

const uploaded = await files.upload(key, content, { contentType: "text/plain; charset=utf-8" });
console.log(`Uploaded object: ${uploaded.key} (${uploaded.size} bytes)`);

const listing = await files.list({ prefix: "verification/" });
const found = listing.items.some((item) => item.key === key);
console.log(`Bucket list contains uploaded object: ${found}`);
if (!found) throw new Error("Uploaded object was not returned by bucket listing.");

const downloaded = await files.download(key);
const readBack = await downloaded.text();
if (readBack !== content) throw new Error("Downloaded object contents do not match the uploaded file.");
console.log("Read back file contents:");
console.log(readBack.trimEnd());
