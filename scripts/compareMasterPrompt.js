import { analysisCore } from '../prompts/analysisCore.js';
import { reportFormat } from '../prompts/reportFormat.js';
import { MasterPrompt } from '../prompts/masterPrompt.js';

const recomposedPrompt = `${analysisCore}${reportFormat}`;
const identical = Buffer.from(MasterPrompt, 'utf8').equals(Buffer.from(recomposedPrompt, 'utf8'));
console.log(`MasterPrompt matches analysisCore + reportFormat byte-for-byte: ${identical}`);
console.log(`analysisCore bytes: ${Buffer.byteLength(analysisCore, 'utf8')}`);
console.log(`reportFormat bytes: ${Buffer.byteLength(reportFormat, 'utf8')}`);
console.log(`MasterPrompt bytes: ${Buffer.byteLength(MasterPrompt, 'utf8')}`);
if (!identical) process.exitCode = 1;
