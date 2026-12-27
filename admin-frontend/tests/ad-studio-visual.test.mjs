import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
const studio=read('../src/views/AdStudio.vue'),app=read('../src/App.vue');
const sha=s=>createHash('sha256').update(s).digest('hex');
// Reviewed behavior changes: analytics + channel segments (traffic-analytics tests) the prestart intro CMS card (cinema-intro-card tests) and the «Среды показа» ad platforms panel; 0.6.6: Domain Center health dot (GET /health-badge) in the sidebar.
test('Ad Studio visual release preserves script and template contract',()=>assert.equal(sha(studio.split('<style scoped>')[0]),'bfbf0e866eed95fc872ca33c6bddbf0b1579e561c945e749d974f37be12f3e34'));
test('Ad Studio sidebar theme preserves admin shell behavior',()=>assert.equal(sha(app.split('<style>')[0]),'e60de16a1db1f52969120131d871e8b703c945e6bc6129b4310fa3c1f6bc2876'));
test('Ad Studio analytics keeps a readable internally scrolling table',()=>{assert.match(studio,/\.table-scroll>table\{min-width:800px/);assert.match(studio,/\.table-scroll\{[^}]*overflow-x:auto/)});
test('Ad Studio provides mobile scroll offsets and reduced-motion support',()=>{assert.match(studio,/scroll-margin-top:84px/);assert.match(studio,/prefers-reduced-motion:reduce/);assert.match(studio,/focus-visible/)});
test('Admin-wide theme replaces the former route-only sidebar',()=>{assert.match(app,/@import '.\/admin-theme.css'/);assert.doesNotMatch(app,/admin-layout:has/)});
