import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarDay,formatDateTime,timestampDate,validTimeZone } from '../lib/date-time.ts';

test('time-zone display uses the same instant and respects DST including the repeated fall hour',()=>{
 assert.match(formatDateTime('2026-03-08T06:30:00Z','America/New_York'),/1:30:00 AM EST/);
 assert.match(formatDateTime('2026-03-08T07:30:00Z','America/New_York'),/3:30:00 AM EDT/);
 assert.match(formatDateTime('2026-11-01T05:30:00Z','America/New_York'),/1:30:00 AM EDT/);
 assert.match(formatDateTime('2026-11-01T06:30:00Z','America/New_York'),/1:30:00 AM EST/);
 assert.equal(formatDateTime('2026-10-23T18:00:00Z','Asia/Kolkata'),formatDateTime('2026-10-23T23:30:00+05:30','Asia/Kolkata'));
 assert.equal(calendarDay('2026-10-23T01:00:00Z','America/Los_Angeles'),'2026-10-22');
 assert.equal(calendarDay('2026-10-23T23:00:00Z','Asia/Tokyo'),'2026-10-24');
});
test('missing and invalid dates stay missing while a recorded zero is a real instant',()=>{
 for(const value of [null,undefined,'','invalid','2026-10-23T18:00:00',NaN,Infinity])assert.equal(timestampDate(value),null);
 assert.equal(timestampDate(0).toISOString(),'1970-01-01T00:00:00.000Z');
 assert.equal(formatDateTime(null,'America/New_York'),'Time unavailable');
 assert.equal(validTimeZone('not/a-zone'),null);assert.equal(validTimeZone(''),null);assert.equal(validTimeZone('UTC'),'UTC');
});
