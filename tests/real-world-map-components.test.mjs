import './support/dom.mjs';
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react';
globalThis.__mapControlReact=React;
const button=new URL('../app/components/ui/button.tsx',import.meta.url).href;
const hooks=registerHooks({resolve(specifier,context,next){return specifier==='@/app/components/ui/button'?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`import {Button as Original} from ${JSON.stringify(button)};export function Button(props){globalThis.__mapControlActions.set(props['aria-label']??props.children,props);return globalThis.__mapControlReact.createElement(Original,props);}`)}:next(specifier,context);}});
const {AwsRegionMap}=await import('../app/components/aws-region-map.tsx');
hooks.deregister();

const originalResizeObserver = globalThis.ResizeObserver;
const pointerNames = ['setPointerCapture', 'hasPointerCapture', 'releasePointerCapture'];
const pointerDescriptors = Object.fromEntries(pointerNames.map(name => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]));
const region = (name, enabled = true) => ({region: name, enabled, opt_in_status: enabled ? 'opt-in-not-required' : 'not-opted-in'});
let observed, captures, changed, regionProps, mounted;
beforeEach(() => {
  observed = []; captures = new WeakMap(); changed = []; mounted = null;
  globalThis.__mapControlActions=new Map();
  globalThis.ResizeObserver = class ResizeObserver {constructor(callback) {this.callback = callback; this.disconnected = false; observed.push(this);} observe(target) {this.target = target;} unobserve() {} disconnect() {this.disconnected = true;}};
  for (const [name, fn] of Object.entries({setPointerCapture(id) {captures.set(this, id);}, hasPointerCapture(id) {return captures.get(this) === id;}, releasePointerCapture(id) {if (captures.get(this) === id) captures.delete(this);}})) Object.defineProperty(HTMLElement.prototype, name, {configurable: true, value: fn});
  regionProps = {label: 'Server Region', regions: [region('us-west-2'), region('ap-northeast-1'), region('af-south-1', false)], value: 'us-west-2', onChange: value => changed.push(value)};
});
afterEach(() => {cleanup(); if (originalResizeObserver === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = originalResizeObserver; for (const name of pointerNames) {if (pointerDescriptors[name]) Object.defineProperty(HTMLElement.prototype, name, pointerDescriptors[name]); else delete HTMLElement.prototype[name];}});
const showRegion = () => {mounted = render(React.createElement(AwsRegionMap, regionProps)); return screen.getByRole('group', {name: 'Interactive Server Region'});};
test('disabled Region callbacks refuse camera movement and marker selection at the control boundary',async()=>{
 regionProps.disabled=true;const canvas=showRegion();const initial=box(canvas);
 await act(async()=>{globalThis.__mapControlActions.get('Zoom in').onClick();globalThis.__mapControlActions.get('Select Oregon (us-west-2)').onClick({stopPropagation(){}});});
 assert.deepEqual(box(canvas),initial);assert.deepEqual(changed,[]);
});
const updateRegion = props => {Object.assign(regionProps, props); mounted.rerender(React.createElement(AwsRegionMap, regionProps));};
const dimensions = canvas => {Object.defineProperties(canvas, {clientWidth: {configurable: true, value: 1000}, clientHeight: {configurable: true, value: 400}});};
const box = canvas => canvas.querySelector(':scope > svg').getAttribute('viewBox').split(' ').map(Number);
const center = canvas => {const [left, top, width, height] = box(canvas); return [left + width / 2, top + height / 2];};
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} must equal ${expected}`);
const controls = canvas => within(canvas.parentElement);
const marker = (canvas, name) => within(canvas).getAllByRole('button', {name, exact: true})[0];
const click = async element => {await act(async () => fireEvent.click(element));};
const pointer = (canvas, name, options = {}) => fireEvent[name](canvas, {pointerId: 7, isPrimary: true, button: 0, clientX: 10, clientY: 20, ...options});
test('Region markers expose recorded selection and opt-in requirements without selecting unavailable Regions', async () => {
  const canvas = showRegion(); assert.equal(canvas.tabIndex, 0); assert.ok(screen.getByRole('status').textContent.includes('Oregon')); const selected = marker(canvas, 'Select Oregon (us-west-2)'); assert.equal(selected.getAttribute('aria-pressed'), 'true'); assert.ok(within(canvas).getAllByRole('button', {name: 'Select Oregon (us-west-2)'}).length > 1); const unavailable = marker(canvas, 'Cape Town (af-south-1) · requires account opt-in'); assert.equal(unavailable.getAttribute('aria-disabled'), 'true'); await click(unavailable); assert.deepEqual(changed, []);
  fireEvent.mouseEnter(selected); assert.ok(screen.getByText('Oregon · us-west-2')); fireEvent.mouseLeave(selected); assert.ok(screen.getByText('Numbered: grouped Regions. Dashed: account opt-in required.')); fireEvent.focus(unavailable); assert.ok(screen.getByText('Cape Town · af-south-1 · requires account opt-in')); fireEvent.blur(unavailable);
  await click(marker(canvas, 'Select Tokyo (ap-northeast-1)')); assert.deepEqual(changed, ['ap-northeast-1']); assert.equal(selected.getAttribute('aria-pressed'), 'true'); assert.equal(screen.getByRole('link', {name: 'Map: Natural Earth'}).getAttribute('rel'), 'noreferrer');
});

test('Region zoom is bounded and a changed dropdown selection recenters without resetting zoom', async () => {
  const canvas = showRegion(); const initial = box(canvas); const panel = controls(canvas); assert.equal(panel.getByRole('button', {name: 'Zoom out'}).disabled, true); await click(panel.getByRole('button', {name: 'Zoom in'})); close(box(canvas)[2], initial[2] / 2);
  updateRegion({value: 'ap-northeast-1'}); close(box(canvas)[2], initial[2] / 2); const tokyo = within(canvas).getByRole('button', {name: 'Select Tokyo (ap-northeast-1)'}); close(Number.parseFloat(tokyo.style.left), 50); close(Number.parseFloat(tokyo.style.top), 50);
  await click(panel.getByRole('button', {name: 'Show selected'})); close(box(canvas)[2], initial[2] / 4); for (let i = 0; i < 8; i++) await click(panel.getByRole('button', {name: 'Zoom in'})); assert.equal(panel.getByRole('button', {name: 'Zoom in'}).disabled, true); close(box(canvas)[2], initial[2] / 64); await click(panel.getByRole('button', {name: 'Zoom out'})); close(box(canvas)[2], initial[2] / 32); await click(panel.getByRole('button', {name: 'Reset world map'})); assert.deepEqual(box(canvas), initial);
});

test('Region clusters expand by zoom before selecting a member and clear grouped inspection', async () => {
  regionProps.regions = [region('us-east-1'), region('us-east-2')]; regionProps.value = 'us-east-1'; const canvas = showRegion(); const originalWidth = box(canvas)[2]; let group = within(canvas).getByRole('button', {name: /Zoom to 2 Regions/}); assert.equal(group.getAttribute('aria-pressed'), null); fireEvent.focus(group); fireEvent.mouseEnter(group); assert.deepEqual(changed, []); await click(group); close(box(canvas)[2], originalWidth / 2); assert.equal(document.activeElement, canvas);
  group = within(canvas).getByRole('button', {name: /Zoom to 2 Regions/}); await click(group); close(box(canvas)[2], originalWidth / 4); const ohio = within(canvas).getByRole('button', {name: 'Select Ohio (us-east-2)'}); await click(ohio); assert.deepEqual(changed, ['us-east-2']);
});

test('missing Region locations retain the dropdown identity and do not invent a selectable marker', () => {
  regionProps.regions = []; regionProps.value = ''; const canvas = showRegion(); assert.ok(screen.getByText('No Region locations are available.')); assert.equal(screen.getByRole('status').textContent, 'No Region selected.'); assert.equal(controls(canvas).getByRole('button', {name: 'Show selected'}).disabled, true);
  updateRegion({regions: [region('future-region-1')], value: 'future-region-1'}); assert.match(screen.getByRole('status').textContent, /Selected: future-region-1. Map location unavailable/); assert.equal(within(canvas).queryByRole('button'), null);
});

test('Region resizing accepts real dimensions and ignores zero-sized observations', async () => {
  const canvas = showRegion(); const observer = observed.find(item => item.target === canvas); const initial = box(canvas); await act(async () => observer.callback([{contentRect: {width: 0, height: 400}}])); assert.deepEqual(box(canvas), initial); await act(async () => observer.callback([{contentRect: {width: 480, height: 640}}])); const resized = box(canvas); assert.notEqual(resized[2] / resized[3], initial[2] / initial[3]); assert.ok(canvas.querySelectorAll('use').length <= 12); mounted.unmount(); assert.equal(observer.disconnected, true);
});

test('Region keyboard navigation pans in all directions and keeps child keys and unrelated keys unchanged', () => {
  const canvas = showRegion(); const original = box(canvas); fireEvent.keyDown(canvas, {key: 'ArrowRight'}); assert.ok(center(canvas)[0] > 500); fireEvent.keyDown(canvas, {key: 'ArrowLeft'}); close(center(canvas)[0], 500); fireEvent.keyDown(canvas, {key: 'ArrowDown'}); assert.ok(center(canvas)[1] > 250); fireEvent.keyDown(canvas, {key: 'ArrowUp'}); close(center(canvas)[1], 250);
  fireEvent.keyDown(canvas, {key: '+'}); close(box(canvas)[2], original[2] / 2); fireEvent.keyDown(canvas, {key: '='}); close(box(canvas)[2], original[2] / 4); fireEvent.keyDown(canvas, {key: '-'}); close(box(canvas)[2], original[2] / 2); const zoomed = box(canvas); fireEvent.keyDown(canvas, {key: 'x'}); assert.deepEqual(box(canvas), zoomed); fireEvent.keyDown(within(canvas).getAllByRole('button')[0], {key: 'ArrowLeft'}); assert.deepEqual(box(canvas), zoomed); fireEvent.keyDown(canvas, {key: 'Home'}); assert.deepEqual(box(canvas), original);
});

test('Region pointer panning honors primary pointer ownership release capture and disabled state', () => {
  const canvas = showRegion(); const initial = box(canvas); pointer(canvas, 'pointerMove'); pointer(canvas, 'pointerDown', {isPrimary: false}); pointer(canvas, 'pointerMove', {clientX: 90}); assert.deepEqual(box(canvas), initial); pointer(canvas, 'pointerDown', {button: 2}); pointer(canvas, 'pointerMove', {clientX: 90}); assert.deepEqual(box(canvas), initial); pointer(marker(canvas, 'Select Oregon (us-west-2)'), 'pointerDown'); pointer(canvas, 'pointerMove', {clientX: 90}); assert.deepEqual(box(canvas), initial);
  pointer(canvas, 'pointerDown'); assert.equal(captures.get(canvas), 7); pointer(canvas, 'pointerMove', {pointerId: 8, clientX: 90}); assert.deepEqual(box(canvas), initial); pointer(canvas, 'pointerMove', {clientX: 90, clientY: 100}); assert.notDeepEqual(box(canvas), initial); const panned = box(canvas); updateRegion({disabled: true}); pointer(canvas, 'pointerMove', {clientX: 200}); assert.deepEqual(box(canvas), panned); pointer(canvas, 'pointerDown', {pointerId: 9}); assert.equal(captures.get(canvas), 7); pointer(canvas, 'pointerUp', {pointerId: 8}); assert.equal(captures.get(canvas), 7); pointer(canvas, 'pointerUp'); assert.equal(captures.has(canvas), false); fireEvent.lostPointerCapture(canvas); updateRegion({disabled: false}); pointer(canvas, 'pointerMove', {clientX: 200}); assert.deepEqual(box(canvas), panned);
});

test('wheel panning repeats both axes and handles pixel line page shift and browser zoom gestures', () => {
  const canvas = showRegion(); dimensions(canvas); const initial = box(canvas); for (const options of [{deltaX: 5401, deltaY: 3203}, {deltaX: 3, deltaY: 4, deltaMode: 1}, {deltaX: 0, deltaY: 1, deltaMode: 2}, {deltaX: 0, deltaY: 23, shiftKey: true}, {deltaX: 11, deltaY: 7, shiftKey: true}]) {const before = box(canvas); assert.equal(fireEvent.wheel(canvas, {cancelable: true, ...options}), false); assert.notDeepEqual(box(canvas), before); const [x, y] = center(canvas); assert.ok(x >= 0 && x < 1000); assert.ok(y >= 0 && y < 500); close(box(canvas)[2], initial[2]); close(box(canvas)[3], initial[3]);}
  const panned = box(canvas); assert.equal(fireEvent.wheel(canvas, {cancelable: true, deltaY: 50, ctrlKey: true}), true); assert.equal(fireEvent.wheel(canvas, {cancelable: true, deltaY: 50, metaKey: true}), true); assert.deepEqual(box(canvas), panned);
});

test('disabled Region maps expose disabled controls and never pan select or capture a pointer', async () => {
  regionProps.disabled = true; const canvas = showRegion(); const initial = box(canvas); assert.equal(canvas.tabIndex, -1); assert.equal(canvas.getAttribute('aria-disabled'), 'true'); for (const button of within(screen.getByRole('group', {name: 'Server Region controls'})).getAllByRole('button')) assert.equal(button.disabled, true);
  fireEvent.keyDown(canvas, {key: 'ArrowRight'}); fireEvent.wheel(canvas, {deltaY: 100}); pointer(canvas, 'pointerDown'); pointer(canvas, 'pointerMove', {clientX: 90}); await click(marker(canvas, 'Select Oregon (us-west-2)')); assert.deepEqual(changed, []); assert.equal(captures.has(canvas), false); assert.deepEqual(box(canvas), initial);
});
