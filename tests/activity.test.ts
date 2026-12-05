import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifySurfaceRole,
  detectTerminalActivity,
  hashActivityTail,
} from '../src/activity.ts';

test('classifySurfaceRole distinguishes coding agents from dev servers and directory shells', () => {
  assert.equal(classifySurfaceRole({ ref: 's:1', title: 'agy -c', type: 'terminal' }), 'agent');
  assert.equal(classifySurfaceRole({ ref: 's:2', title: 'agy', type: 'terminal' }), 'agent');
  assert.equal(classifySurfaceRole({ ref: 's:3', title: 'Claude Code', type: 'terminal' }), 'agent');
  assert.equal(classifySurfaceRole({ ref: 's:4', title: '⠋ codex --full-auto', type: 'terminal' }), 'agent');
  assert.equal(classifySurfaceRole({ ref: 's:5', title: '/opt/homebrew/bin/agy', type: 'terminal' }), 'agent');
  assert.equal(classifySurfaceRole({ ref: 's:6', title: 'zsh', type: 'agent-session' }), 'agent');
  assert.equal(
    classifySurfaceRole(
      { ref: 's:7', title: 'custom-tab', type: 'terminal' },
      { agents: [{ surfaceRef: 's:7', name: 'claude', status: 'running' }] }
    ),
    'agent'
  );

  assert.equal(classifySurfaceRole({ ref: 's:8', title: 'npm run dev', type: 'terminal' }), 'server');
  assert.equal(classifySurfaceRole({ ref: 's:9', title: 'supabase start', type: 'terminal' }), 'server');
  assert.equal(classifySurfaceRole({ ref: 's:10', title: 'uvicorn app:main', type: 'terminal' }), 'server');

  assert.equal(
    classifySurfaceRole({ ref: 's:11', title: '.../RWKV/supabase/migrations', type: 'terminal' }),
    'shell'
  );
  assert.equal(
    classifySurfaceRole({ ref: 's:12', title: '~/Documents/GitHub/server', type: 'terminal' }),
    'shell'
  );
  assert.equal(classifySurfaceRole({ ref: 's:13', title: 'zsh', type: 'terminal' }), 'shell');
});

test('detectTerminalActivity accurately detects working, needs_input, and idle states', () => {
  assert.equal(detectTerminalActivity('⠋ Thinking… (12s · esc to interrupt)'), 'working');
  assert.equal(detectTerminalActivity('Running tool read_file...\nPress esc to interrupt'), 'working');
  assert.equal(detectTerminalActivity('• Thinking...\n> '), 'working');
  assert.equal(detectTerminalActivity('Some streaming output', { recentlyChanged: true }), 'working');

  assert.equal(
    detectTerminalActivity('Do you want to proceed?\n[y/n]'),
    'needs_input'
  );
  assert.equal(
    detectTerminalActivity('Allow once / Allow for this session'),
    'needs_input'
  );

  // Completed prose mentioning build/analyze words should remain idle once prompt returns
  assert.equal(
    detectTerminalActivity('Finished building the app and analyzing the results.\n❯ '),
    'idle'
  );
  assert.equal(
    detectTerminalActivity('Done in 14s.\n$ '),
    'idle'
  );

  // Idle agy footer with quota pie icon (◑ 30%·3d20h) must not false-positive as working
  assert.equal(
    detectTerminalActivity(
      [
        '────────────────────',
        '>',
        '────────────────────',
        ' ● Neon  ▪▪▪▫   auto  /model      main · ━─────── 15% · ◑ 30%·3d20h',
      ].join('\n')
    ),
    'idle'
  );

  // Wrapped thinking line with braille spinner above a 5-line agy footer must still detect working
  assert.equal(
    detectTerminalActivity(
      [
        '● Explored 8 files (server.ts, app.js, types.ts, +5)',
        '⠇ Initial state mapping conflated standard idle conditions with attention-',
        'demanding notifications. Re-evaluating workspace segmentati... 5s',
        '────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────',
        ' ◆ Neon  ▪▪▪▪▫   auto  /model',
        'main · ━─────── 8% · ◑ 26%·3d4h',
      ].join('\n')
    ),
    'working'
  );

  // Previously answered approval prompt scrolled several lines above an empty idle prompt must stay idle
  assert.equal(
    detectTerminalActivity(
      [
        'Do you want to proceed? Allow once / Allow for this session',
        'Allowed.',
        'Applied patch to src/server.ts.',
        'All 38 tests passed.',
        '────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────',
        ' ◆ Neon  ▪▪▪▪▫   auto  /model',
        'main · ━─────── 12% · ◑ 26%·3d4h',
      ].join('\n')
    ),
    'idle'
  );
});

test('hashActivityTail ignores volatile agent footer redraws (quota ticks, dividers, shortcut hints)', () => {
  const frameA = [
    'All checks passed.',
    '────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────',
    ' ◆ Neon  ▪▪▪▪▫   auto  /model',
    'main · ━─────── 8% · ◑ 26%·3d4h',
    '? for shortcuts',
  ].join('\n');

  const frameB = [
    'All checks passed.',
    '──────────────────────────────',
    '>',
    '──────────────────────────────',
    ' ◆ Neon  ▪▪▪▪▫   auto  /model',
    'main · ━─────── 9% · ◑ 25%·3d3h',
  ].join('\n');

  const frameC = [
    'All checks passed.',
    'Starting next edit...',
    '────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────',
    ' ◆ Neon  ▪▪▪▪▫   auto  /model',
    'main · ━─────── 9% · ◑ 25%·3d3h',
  ].join('\n');

  assert.equal(hashActivityTail(frameA), hashActivityTail(frameB));
  assert.notEqual(hashActivityTail(frameA), hashActivityTail(frameC));
});
