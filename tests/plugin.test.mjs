import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from '../plugins/tool-result-compat/index.mjs';

const provider = 'example-provider';
const route = `${provider}/example-model`;
const text = (value) => ({ type: 'text', text: value });
const result = (content) => ({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content }] }] });
const image = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } });

function plugin(config = { providers: [provider] }) {
  const warnings = [];
  const instance = setup({ pluginConfig: config, logger: { warn: (s) => warnings.push(s) } });
  return { ...instance, warnings };
}
async function apply(instance, body, routedModel = route, id = 'strip-tool-images') {
  return instance.gatewayRequestTransforms.find((t) => t.id === id).transform({ body, routedModel });
}
function freeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}

test('host contract exposes both legacy transform IDs', () => {
  assert.deepEqual(plugin().gatewayRequestTransforms.map((t) => t.id), ['strip-tool-images', 'fix-partial-tool-rounds']);
});
test('provider opt-in required, including empty list', async () => {
  for (const config of [{}, { providers: [] }]) assert.equal(await apply(plugin(config), result([image()])), undefined);
});
test('unselected provider remains untouched', async () => {
  assert.equal(await apply(plugin(), result([image()]), 'other-provider/model'), undefined);
});
test('invalid routes do not leak input into warnings', async () => {
  const p = plugin();
  for (const routedModel of [null, '', 'malformed', '/model', `${provider}/`, `${provider}/\u001b[31mPRIVATE`, `${provider}/a/b`]) {
    assert.equal(await apply(p, result([image()]), routedModel), undefined);
  }
  assert.ok(p.warnings.length > 0);
  assert.ok(p.warnings.every((w) => !w.includes('PRIVATE') && !w.includes('\u001b')));
});
test('warnings are rate limited and isolated per instance', async () => {
  const a = plugin(); const b = plugin();
  for (let i = 0; i < 10; i++) await apply(a, {}, 'bad');
  assert.equal(a.warnings.length, 1);
  assert.equal(b.diagnostics.malformedRoutedModel, 0);
  assert.equal(a.diagnostics.malformedRoutedModel, 10);
});
test('configuration rejects unsafe thresholds and unknown transforms', () => {
  for (const config of [{ maxTextPayloadBytes: -1 }, { maxInlinePayloadBytes: Infinity }, { transforms: ['typo'] }, { providers: ['bad/provider'] }]) {
    assert.throws(() => plugin({ providers: [provider], ...config }), TypeError);
  }
});
test('transform filter enables only requested operation', async () => {
  const p = plugin({ providers: [provider], transforms: ['fix-partial-tool-rounds'] });
  assert.equal(await apply(p, result([image()])), undefined);
});
test('ordinary text and large prose keep identity/no-op contract', async () => {
  for (const content of ['hello', [text('hello')], [text('ordinary words. '.repeat(20000))], { type: 'search_result', title: 'text' }]) {
    assert.equal(await apply(plugin(), freeze(result(content))), undefined);
  }
});
test('tool images replaced without mutating frozen input', async () => {
  const body = freeze(result([image(), text('keep')]));
  const changed = await apply(plugin(), body);
  assert.notEqual(changed.body, body);
  assert.deepEqual(changed.body.messages[0].content[0].content, [text('[image omitted]'), text('keep')]);
  assert.equal(body.messages[0].content[0].content[0].type, 'image');
});
for (const type of ['document', 'audio', 'video', 'file', 'container_upload']) {
  test(`typed ${type} omitted in tool result`, async () => {
    const changed = await apply(plugin(), result([{ type, source: { data: 'YQ==' } }]));
    assert.equal(changed.body.messages[0].content[0].content[0].type, 'text');
    assert.match(changed.body.messages[0].content[0].content[0].text, /omitted/);
  });
}
test('top-level user media preserved', async () => {
  assert.equal(await apply(plugin(), { messages: [{ role: 'user', content: [image()] }] }), undefined);
});
test('tool references remain intact', async () => {
  assert.equal(await apply(plugin(), result([{ type: 'tool_reference', tool_name: 'read' }])), undefined);
});
test('null/missing/empty tool result gets placeholder', async () => {
  for (const content of [null, undefined, []]) {
    const changed = await apply(plugin(), result(content));
    assert.deepEqual(changed.body.messages[0].content[0].content, [text('[empty tool result]')]);
  }
});
test('deep structured binary removed but small metadata preserved', async () => {
  const p = plugin({ providers: [provider], maxInlinePayloadBytes: 64 });
  const content = { type: 'search_result', nested: { data: 'A'.repeat(1024) } };
  assert.ok(await apply(p, result([content])));
  assert.equal(await apply(p, result([{ type: 'search_result', nested: { data: 'abc' } }])), undefined);
});
test('large embedded data URL in text omitted', async () => {
  const changed = await apply(plugin(), result([text(`screenshot data:image/png;base64,${'A'.repeat(200000)}`)]));
  assert.deepEqual(changed.body.messages[0].content[0].content, [text('[embedded binary payload omitted]')]);
});
test('structured payload threshold boundary', async () => {
  const p = plugin({ providers: [provider], maxInlinePayloadBytes: 64 });
  assert.equal(await apply(p, result([{ data: 'A'.repeat(63) }])), undefined);
  assert.ok(await apply(p, result([{ data: 'A'.repeat(64) }])));
});
test('full tool round remains unchanged', async () => {
  const body = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: {} }] }, ...result('done').messages] };
  assert.equal(await apply(plugin(), freeze(body), route, 'fix-partial-tool-rounds'), undefined);
});
test('partial tool round drops pending calls, keeps answered calls and text', async () => {
  const body = freeze({ messages: [{ role: 'assistant', content: [text('start'), { type: 'tool_use', id: 'call-1' }, { type: 'tool_use', id: 'pending' }] }, ...result('done').messages] });
  const changed = await apply(plugin(), body, route, 'fix-partial-tool-rounds');
  assert.deepEqual(changed.body.messages[0].content, [text('start'), { type: 'tool_use', id: 'call-1' }]);
  assert.equal(body.messages[0].content.length, 3);
});
test('all-pending assistant retains placeholder', async () => {
  const changed = await apply(plugin(), { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'pending' }] }] }, route, 'fix-partial-tool-rounds');
  assert.deepEqual(changed.body.messages[0].content, [text('[pending tool calls omitted]')]);
});
test('host-style sequential transforms are idempotent and preserve user image', async () => {
  const p = plugin();
  const input = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'pending' }] }, ...result([image()]).messages, { role: 'user', content: [image()] }] };
  let body = input;
  for (const t of p.gatewayRequestTransforms) body = (await t.transform({ body, routedModel: route }))?.body ?? body;
  assert.equal(body.messages[2].content[0].type, 'image');
  for (const t of p.gatewayRequestTransforms) assert.equal(await t.transform({ body, routedModel: route }), undefined);
});
test('invalid body shapes safely produce no-op', async () => {
  for (const body of [null, {}, { messages: 'bad' }, { messages: [null, {}] }]) {
    for (const t of plugin().gatewayRequestTransforms) assert.equal(await t.transform({ body, routedModel: route }), undefined);
  }
});
test('pending tool_use inside user messages left untouched', async () => {
  const body = freeze({ messages: [{ role: 'user', content: [{ type: 'tool_use', id: 'odd' }] }] });
  assert.equal(await apply(plugin(), body, route, 'fix-partial-tool-rounds'), undefined);
});
test('duplicate tool_use id in later round stays pending', async () => {
  const body = freeze({ messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1' }] },
  ] });
  const changed = await apply(plugin(), body, route, 'fix-partial-tool-rounds');
  assert.equal(changed.body.messages.length, 3);
  assert.equal(changed.body.messages[1].content[0].type, 'tool_result');
  assert.deepEqual(changed.body.messages[2].content, [text('[pending tool calls omitted]')]);
});

const liftId = 'lift-tool-images';
const liftPlugin = (extras = {}) => plugin({ providers: [provider], transforms: [liftId], ...extras });
const lift = (body, p = liftPlugin()) => apply(p, body, route, liftId);
const toolResult = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
const inline = (label, mime = 'image/png') => ({
  type: 'image', source: { type: 'base64', media_type: mime, data: Buffer.from(label).toString('base64') },
});

test('legacy defaults and empty transform lists still omit tool images', async () => {
  for (const transforms of [undefined, [], '']) {
    const p = plugin({ providers: [provider], transforms });
    assert.deepEqual(p.gatewayRequestTransforms.map((t) => t.id), ['strip-tool-images', 'fix-partial-tool-rounds']);
    const out = await apply(p, result([image()]));
    assert.deepEqual(out.body.messages[0].content[0].content, [text('[image omitted]')]);
  }
});
test('lifting and stripping cannot be selected together', () => {
  for (const transforms of [[liftId, 'strip-tool-images'], 'strip-tool-images, lift-tool-images']) {
    assert.throws(() => plugin({ providers: [provider], transforms }), /mutually exclusive/);
  }
});
test('lifting requires an explicit provider and a matching route without logging payloads', async () => {
  const body = freeze(result([inline('private-picture')]));
  for (const providers of [[], 'other']) {
    const p = liftPlugin({ providers });
    assert.equal(await lift(body, p), undefined);
    assert.equal(await apply(p, body, 'malformed-private-route', liftId), undefined);
    assert.ok(p.warnings.every((s) => !s.includes(provider) && !s.includes('private') &&
      !s.includes(body.messages[0].content[0].content[0].source.data)));
  }
});
test('image-only results stay paired with their tool call and retain a text marker', async () => {
  const original = inline('photo');
  const body = freeze(result([original]));
  const out = await lift(body);
  const blocks = out.body.messages[0].content;
  assert.equal(blocks[0].tool_use_id, 'call-1');
  assert.deepEqual(blocks[0].content, [text('[Tool result 1, image 1 attached below]')]);
  assert.deepEqual(blocks.slice(1), [text('Tool result 1, image 1'), original]);
  assert.equal(body.messages[0].content[0].content[0], original);
  assert.equal(await lift(out.body), undefined);
});
test('parallel tool results remain first, multiple images retain origin and user content order', async () => {
  const a = inline('a'), b = inline('b', 'image/jpeg'), c = inline('c', 'image/webp');
  const question = text('Which one changed?'), upload = inline('user');
  const first = toolResult('opaque-a', [text('before'), a, text('middle'), b]);
  const second = toolResult('opaque-b', 'unchanged');
  const third = { ...toolResult('opaque-c', [c]), is_error: false };
  const original = freeze({ messages: [{ role: 'user', content: [first, second, third, question, upload] }] });
  const out = (await lift(original)).body;
  assert.deepEqual(out.messages[0].content, [
    toolResult('opaque-a', [text('before'), text('[Tool result 1, image 1 attached below]'),
      text('middle'), text('[Tool result 1, image 2 attached below]')]),
    second,
    { ...toolResult('opaque-c', [text('[Tool result 3, image 1 attached below]')]), is_error: false },
    text('Tool result 1, image 1'), a, text('Tool result 1, image 2'), b,
    text('Tool result 3, image 1'), c, question, upload,
  ]);
  assert.equal(original.messages[0].content.length, 5);
  assert.equal(await lift(out), undefined);
});
test('lifting applies to user tool results only, not top-level or non-user images', async () => {
  for (const role of ['assistant', 'system', undefined]) {
    assert.equal(await lift(freeze({ messages: [{ role, content: [toolResult('a', [image()])] }] })), undefined);
  }
  assert.equal(await lift({ messages: [{ role: 'user', content: [image()] }] }), undefined);
});
test('URLs, references, documents, empty data and unexpected image formats stay untouched', async () => {
  const kept = [
    { type: 'image', source: { type: 'url', url: 'https://cdn.example/item.png' } },
    { type: 'image', source: { type: 'file', file_id: 'file-placeholder' } },
    { type: 'document', source: image().source },
    inline('unsupported', 'image/tiff'), inline(''),
    { type: 'image', source: { ...image().source, data: '    ' } },
    { type: 'image', source: { ...image().source, data: 'https://cdn.example/item.png' } },
    { type: 'tool_reference', tool_name: 'read' },
    text('ok'), null,
  ];
  assert.equal(await lift(freeze(result(kept))), undefined);
  const mixed = (await lift(freeze(result([...kept, inline('test', 'image/gif')])))).body.messages[0].content;
  assert.deepEqual(mixed[0].content.slice(0, kept.length), kept);
  assert.deepEqual(mixed[2], inline('test', 'image/gif'));
});
test('out-of-order, missing and duplicate tool IDs do not trigger a partial rewrite', async () => {
  const t = toolResult('id', [image()]);
  for (const content of [[text('first'), t], [t, text('gap'), toolResult('later', [image()])],
    [t, t], [t, toolResult(null, [image()])], [toolResult('', [image()])]]) {
    assert.equal(await lift(freeze({ messages: [{ role: 'user', content }] })), undefined);
  }
});
test('failed results and explicit cache boundaries are not promoted', async () => {
  const cc = { type: 'ephemeral' };
  const t = toolResult('call', [image()]);
  for (const content of [[{ ...t, is_error: true }], [{ ...t, cache_control: cc }],
    [t, { ...toolResult('call2', 'ok'), cache_control: cc }],
    [toolResult('call', [{ ...image(), cache_control: cc }])]]) {
    assert.equal(await lift(freeze({ messages: [{ role: 'user', content }] })), undefined);
  }
});
test('repeated tool IDs in separate messages keep each image in its own turn', async () => {
  const a = inline('a'), b = inline('b');
  const assistant = { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1' }] };
  const original = freeze({ messages: [assistant, ...result([a]).messages, assistant, ...result([b]).messages] });
  const out = (await lift(original)).body;
  assert.deepEqual(out.messages.map((m) => m.content.filter((x) => x.type === 'image')), [[], [a], [], [b]]);
  assert.equal(await lift(out), undefined);
});
test('lifting can compose with explicit partial-round repair and remains idempotent', async () => {
  const p = liftPlugin({ transforms: 'lift-tool-images, fix-partial-tool-rounds' });
  const call = { type: 'tool_use', id: 'call-1' };
  let body = freeze({ messages: [
    { role: 'assistant', content: [call, { type: 'tool_use', id: 'unanswered' }] },
    ...result([image()]).messages,
  ] });
  for (const t of p.gatewayRequestTransforms) body = (await t.transform({ body, routedModel: route }))?.body ?? body;
  assert.deepEqual(body.messages[0].content, [call]);
  assert.deepEqual(body.messages[1].content[2], image());
  for (const t of p.gatewayRequestTransforms) assert.equal(await t.transform({ body, routedModel: route }), undefined);
});
test('a large inline image moves once without being duplicated into text or logs', async () => {
  const p = liftPlugin();
  const big = inline('pixels.'.repeat(33000));
  const output = (await lift(freeze(result([big])), p)).body;
  assert.equal(JSON.stringify(output).split(big.source.data).length, 2);
  assert.deepEqual(output.messages[0].content[2], big);
  assert.deepEqual(p.warnings, []);
});
