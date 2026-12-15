import './support/dom.mjs';
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';

const auth = registerHooks({resolve(specifier, context, next) {
  if (specifier !== '@/lib/browser-auth') return next(specifier, context);
  return {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
    'export async function requireAccessToken(_message, owner) { if (owner !== "fixture-owner") throw Error("Unexpected account"); return "synthetic-token"; }',
  )};
}});
const {ChatPanel} = await import('../app/components/chat-panel.tsx');
auth.deregister();

beforeEach(t => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable: true, value: () => {}});
  t.after(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
    else delete HTMLElement.prototype.scrollIntoView;
  });
});
afterEach(cleanup);

const input = () => screen.getByRole('textbox', {name: 'Chat message'});
async function send(value) {
  fireEvent.change(input(), {target: {value}});
  await act(async () => fireEvent.click(screen.getByRole('button', {name: 'Send message'})));
}

test('assessment chat opens an editable draft and keeps its conversation scoped to the selected step', async t => {
  const assessment = { assessmentId: '10000000-0000-4000-8000-000000000001', step: 'results', userId: 'fixture-owner' };
  const draft = 'Explain the saved findings.';
  let fail = false;
  const fetch = t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, '/research-verification/api/assessment-chat');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
    return fail ? Response.json({ error: 'Temporary failure' }, { status: 503 }) : Response.json({ response: 'Saved evidence answer' });
  });
  render(React.createElement(ChatPanel, { assessment, initialMessage: draft }));
  assert.equal(input().value, draft);
  assert.equal(fetch.mock.callCount(), 0);
  await send('What was measured?');
  assert.ok(screen.getByText('Saved evidence answer'));
  fail = true;
  await send('How much uncertainty is reported?');
  assert.equal(input().value, 'How much uncertainty is reported?');
  assert.ok(screen.getByRole('alert'));
  fail = false;
  await send(input().value);
  assert.deepEqual(JSON.parse(fetch.mock.calls.at(-1).arguments[1].body), {
    assessment_id: assessment.assessmentId, step: 'results',
    messages: [
      { role: 'user', content: 'What was measured?' },
      { role: 'assistant', content: 'Saved evidence answer' },
      { role: 'user', content: 'How much uncertainty is reported?' },
    ],
  });
  fireEvent.click(screen.getByRole('button', {name: 'New chat'}));
  assert.equal(input().value, draft);
  assert.equal(screen.queryByText('Saved evidence answer'), null);
});
