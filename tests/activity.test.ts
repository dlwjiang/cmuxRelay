import assert from 'node:assert/strict';
import test from 'node:test';
import { classifySurfaceRole, detectTerminalActivity } from '../src/activity.ts';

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
});
