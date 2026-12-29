// Offline example. Only synthetic blocks are used. Never display image data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup } from '../plugins/tool-result-compat/index.mjs';

const load = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const image = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' },
};
const input = { messages: [
  { role: 'assistant', content: [{ type: 'tool_use', name: 'read', id: 'demo', input: {} }] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'demo', content: [image] },
    { type: 'text', text: 'Describe the image.' },
  ] },
] };

for (const [mode, pluginConfig, expected] of [
  ['off', {}, [1, 0]],
  ['strip', load('plugin-config.example.json'), [0, 0]],
  ['lift', load('lift-tool-images.example.json'), [0, 1]],
]) {
  const plugin = setup({ pluginConfig, logger: { warn() {} } });
  let body = input;
  for (const t of plugin.gatewayRequestTransforms) {
    body = (await t.transform({ body, routedModel: 'example-provider/example-model' }))?.body ?? body;
  }
  const blocks = body.messages[1].content;
  const count = (items) => items.filter((item) => item.type === 'image').length;
  const counts = [count(blocks[0].content), count(blocks)];
  assert.equal(blocks[0].type, 'tool_result');
  assert.equal(blocks[0].tool_use_id, 'demo');
  assert.equal(blocks.at(-1).text, 'Describe the image.');
  assert.deepEqual(counts, expected);
  if (mode === 'lift') assert.deepEqual(blocks.find((b) => b.type === 'image'), image);
  console.log(`${mode}: images_inside_tool_result=${counts[0]} top_level_user_images=${counts[1]} paired=yes`);
}
