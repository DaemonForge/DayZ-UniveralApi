/**
 * One-off LIVE check against the real OpenAI API (or your OpenAI-compatible provider). It proves the
 * request shapes the offline mocks in test-ai.js cannot: strict mod tools (including the trimming
 * of over-long definitions), the knowledge-base search tool, and a raw JSON-schema reply.
 * Costs a fraction of a cent with the default model (gpt-5-nano).
 *
 *   OPENAI_API_KEY=sk-... node check-ai-live.js
 *   UF_SAVE_PATH=<folder with config.json> node check-ai-live.js     (uses its OpenAIApi block)
 *   UF_CHECK_MODEL=gpt-5-mini node check-ai-live.js                   (another OpenAI model)
 *
 * Exit code 0 = every check passed. Nothing is written to the database or to config.json.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

global.logger = { info() {}, warn() {}, error() {}, debug() {} };
let openaiCfg = {};
if (process.env.UF_SAVE_PATH) {
  const file = path.join(process.env.UF_SAVE_PATH, 'config.json');
  openaiCfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')).OpenAIApi || {};
}
if (process.env.OPENAI_API_KEY) openaiCfg = { ...openaiCfg, ApiKey: process.env.OPENAI_API_KEY };
if (!openaiCfg.ApiKey && !openaiCfg.BaseURL) {
  console.error('Set OPENAI_API_KEY, or UF_SAVE_PATH to the folder that holds your config.json');
  process.exit(2);
}
// No database is touched: the models are loaded but never called.
global.config = { DBServer: 'mongodb://127.0.0.1:1', DB: 'unused', ServerAuth: ['unused'], OpenAIApi: { ...openaiCfg, SkipCheck: true } };

const { createClient, createResponse, isCompatMode, getDefaultModel } = require('./aiClient');
const chat = require('./controllers/aiChat');
const model = isCompatMode() ? getDefaultModel() : (process.env.UF_CHECK_MODEL || 'gpt-5-nano');
const client = createClient();
const functionCalls = (res) => (res.output || []).filter((o) => o.type === 'function_call');

async function step(name, fn) {
  try {
    await fn();
    console.log('PASS', name);
    return true;
  } catch (e) {
    console.log('FAIL', name, '-', e.message);
    return false;
  }
}

(async () => {
  console.log(`check-ai-live: model ${model}${isCompatMode() ? ' (compat provider ' + openaiCfg.BaseURL + ')' : ''}`);
  const results = [];

  results.push(await step('strict mod tool (6 params, 1.5k description, trimmed to 5) is accepted and called', async () => {
    const tools = chat._buildTools([{
      Name: 'GiveItem',
      Description: 'Give the player an item. ' + 'Only call this when the player asks for an item. '.repeat(40),
      Parameters: ['ClassName', 'Count', 'Quality', 'Slot', 'Note', 'Ignored'],
      ParamTypes: ['string', 'int', 'string', 'string', 'string', 'string'],
      ParamDescs: ['DayZ class name', 'How many', 'Item quality', 'Inventory slot', 'Free text']
    }]);
    assert.strictEqual(Object.keys(tools[0].parameters.properties).length, 5);
    const res = await createResponse(client, {
      model,
      instructions: 'Call GiveItem for the request. Use empty strings for parameters you do not need.',
      input: 'Give me 2 apples',
      tools,
      tool_choice: 'required',
      parallel_tool_calls: false
    });
    const [call] = functionCalls(res);
    assert.ok(call, 'the reply contains no function_call');
    const args = JSON.parse(call.arguments);
    assert.strictEqual(typeof args.p2, 'number', 'p2 (Count) should arrive as an integer');
  }));

  results.push(await step('knowledge-base search tool is accepted', async () => {
    const res = await createResponse(client, {
      model,
      instructions: 'Always use the search tool before answering.',
      input: 'Search the knowledge base for "base building".',
      tools: [chat._kbToolDefinition],
      tool_choice: 'required'
    });
    assert.ok(functionCalls(res).length > 0, 'the reply contains no function_call');
  }));

  results.push(await step('raw JSON schema reply (strict:false, as the service sends it) is accepted', async () => {
    const res = await createResponse(client, {
      model,
      input: 'Reply with a JSON object whose string field "name" is "Survivor".',
      text: { format: { type: 'json_schema', name: 'response', schema: { type: 'object', properties: { name: { type: 'string' } } }, strict: false } }
    });
    assert.strictEqual(JSON.parse(res.output_text || '{}').name, 'Survivor');
  }));

  const ok = results.every(Boolean);
  console.log(ok ? 'check-ai-live: all checks passed' : 'check-ai-live: FAILED');
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('check-ai-live crashed:', e);
  process.exit(1);
});
