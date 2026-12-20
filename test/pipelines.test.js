'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kload-pipelines-')));
const user = path.join(root, 'sources');
const codex = path.join(root, 'codex');
const skills = path.join(root, 'shortcuts');
process.env.CLAUDE_CONFIG_DIR = user;
process.env.KLOAD_CODEX_DIR = codex;
process.env.KLOAD_SKILLS_DIR = skills;
const adapter = require('../scripts/codex');
const pipelines = require('../scripts/pipelines');

function put(location, text) {
  const file = path.join(root, location);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function definition(name, knowledge) {
  return `---\nname: ${name}\ndescription: Fixture ${name}\nknowledge_files: [${knowledge}.md]\n---\nInstructions for ${name}\n`;
}

const workflow = `---
name: publish
description: Build and publish.
config:
  control_agent: reviewer
stages:
  - name: prepare
    agent: writer
    skill: style
    checkpoint: true
  - name: release
    agent: publisher
    skip_review: true
---
`;

function session(cwd = root) {
  const id = crypto.randomUUID();
  const send = (event, data) => adapter.handle({ hook_event_name: event, cwd, session_id: id, ...data });
  return {
    prompt: prompt => send('UserPromptSubmit', { prompt }),
    pre: agent => send('PreToolUse', { tool_name: 'spawn_agent', tool_input: { agent_type: agent } }),
    start: (agent, child) => send('SubagentStart', { agent_type: agent, agent_id: child }),
    stop: (child, verdict) => send('SubagentStop', { agent_id: child, last_assistant_message: verdict }),
  };
}

test.before(() => {
  for (const name of ['writer', 'reviewer', 'publisher']) {
    put('sources/agents/' + name + '.md', definition(name, name));
    put('sources/knowledge/' + name + '.md', name + ' knowledge');
  }
  put('sources/skills/style/SKILL.md', definition('style', 'style'));
  put('sources/knowledge/style.md', 'style knowledge');
  put('sources/pipelines/publish.md', workflow);
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('direct mentions and picker shortcuts dispatch only explicit requests', () => {
  const run = session();
  for (const prompt of ['@writer write', '$writer write']) {
    const text = run.prompt(prompt).hookSpecificOutput.additionalContext;
    assert.match(text, /spawn_agent with agent_type="writer"/);
    assert.doesNotMatch(text, /writer knowledge/);
  }
  assert.equal(run.prompt('@writer.md look here'), null);
  assert.equal(run.prompt('@unknown task'), null);
  assert.match(fs.readFileSync(path.join(skills, 'writer/SKILL.md'), 'utf8'), /name: writer/);
  assert.match(run.start('writer', 'native').hookSpecificOutput.additionalContext, /writer knowledge/);
});

test('agent requests can put the task before or around a mention', () => {
  const run = session();
  for (const prompt of ['draft.txt can we run $writer on this.', 'Have @writer edit the draft.',
    'Could you send this to @writer?', 'Use the writer agent for this.', 'Ask agent writer to edit.',
    'Please have @agent-writer edit this.']) {
    const text = run.prompt(prompt)?.hookSpecificOutput.additionalContext;
    assert.match(text, /Kload dispatch: agent writer\./, prompt);
    assert.match(text, /spawn_agent with agent_type="writer"/);
    assert.match(text, /whole user message/);
    assert.doesNotMatch(text, /writer knowledge|task after the shortcut/);
  }
  const view = fs.readFileSync(path.join(skills, 'writer/SKILL.md'), 'utf8');
  assert.doesNotMatch(view, /hook did not run/);
  assert.match(view, /discussion/);
});

test('mentions only provide conditional guidance and never start an inline pipeline', () => {
  const run = session();
  for (const prompt of ['Discuss @writer without invoking it', 'Do not run $writer.', 'Why did @writer fail?']) {
    const text = run.prompt(prompt).hookSpecificOutput.additionalContext;
    assert.match(text, /only if the user requests delegation/i);
    assert.doesNotMatch(text, /user explicitly requests|writer knowledge/);
  }
  for (const prompt of ['mail@writer', 'See @writer.md', 'See @writer/subdir', 'See @writer-other',
    'Use a writer for the draft', 'Discuss $publish or @publish', 'look at `$writer`', 'See agent writer.md']) {
    assert.equal(run.prompt(prompt), null, prompt);
  }
  assert.match(run.pre('publisher').systemMessage, /prerequisites/);
});

test('multiple mentions retain skill knowledge and distinct agent names', () => {
  const run = session();
  const text = run.prompt('Ask $writer and @reviewer to use $style. Start with @writer.').hookSpecificOutput.additionalContext;
  assert.equal(text.match(/agent_type="writer"/g).length, 1);
  assert.match(text, /agent_type="reviewer"/);
  assert.match(text, /style knowledge/);
  assert.doesNotMatch(text, /writer knowledge|reviewer knowledge/);
});

test('reviewer inherits exact worker and skill knowledge, checkpoint gates later launches', () => {
  const run = session();
  assert.match(run.prompt('@publish draft').systemMessage, /writer.*reviewer.*approval.*publisher/);
  assert.equal(run.pre('publisher').hookSpecificOutput.permissionDecision, 'deny');
  const worker = run.start('writer', 'first').hookSpecificOutput.additionalContext;
  assert.match(worker, /style knowledge/);
  assert.doesNotMatch(worker, /reviewer knowledge/);
  run.stop('unrelated', 'KLOAD: DONE');
  assert.match(run.pre('reviewer').hookSpecificOutput.permissionDecisionReason, /Wait/);
  run.stop('first', 'KLOAD: DONE');
  const review = run.start('reviewer', 'second').hookSpecificOutput.additionalContext;
  for (const value of ['writer knowledge', 'style knowledge', 'reviewer knowledge', 'Instructions for writer']) assert.ok(review.includes(value));
  run.stop('second', 'KLOAD: PASS');
  assert.match(run.pre('publisher').hookSpecificOutput.permissionDecisionReason, /approve/);
  assert.match(session().pre('publisher').systemMessage, /prerequisites/);
  assert.match(run.prompt('kload approve').hookSpecificOutput.additionalContext, /agent_type=publisher/);
  const final = run.start('publisher', 'last').hookSpecificOutput.additionalContext;
  assert.doesNotMatch(final, /writer knowledge/);
  run.stop('last', 'KLOAD: DONE');
  assert.match(run.pre('writer').systemMessage, /prerequisites/);
});

test('missing requirements, changed references and failed reviews stop the pipeline', () => {
  const run = session();
  fs.unlinkSync(path.join(user, 'knowledge/style.md'));
  assert.match(run.prompt('@publish draft').reason, /style.md/);
  put('sources/knowledge/style.md', 'style knowledge');
  run.prompt('$publish draft');
  run.start('writer', 'worker');
  run.stop('worker', 'KLOAD: DONE');
  put('sources/knowledge/style.md', 'changed during review');
  assert.match(run.pre('reviewer').hookSpecificOutput.permissionDecisionReason, /changed/);
  put('sources/knowledge/style.md', 'style knowledge');
  run.start('reviewer', 'control');
  run.stop('control', 'KLOAD: PASS\nActually failed');
  assert.equal(run.prompt('kload approve').decision, 'block');
  assert.match(run.pre('publisher').hookSpecificOutput.permissionDecisionReason, /failed/);
  assert.match(run.prompt('kload cancel').systemMessage, /cancelled/);
  assert.match(run.pre('publisher').systemMessage, /prerequisites/);
});

test('pipeline parser supports JSON blocks, rejects duplicate steps and malformed flags', () => {
  const file = put('fixture.md', '---\nname: fixture\ndescription: demo\nconfig: |\n  {"control_agent":"reviewer"}\nstages: |\n  [{"name":"draft","agent":"writer"}]\n---');
  assert.deepEqual(pipelines.read(file, 'fixture').steps.map(step => step.agent), ['writer', 'reviewer']);
  put('fixture.md', workflow.replace('release', 'prepare'));
  assert.throws(() => pipelines.read(file, 'publish'), /duplicate/);
  put('fixture.md', workflow.replace('checkpoint: true', 'checkpoint: maybe'));
  assert.throws(() => pipelines.read(file, 'publish'), /boolean/);
});

test('new, modified and removed agents refresh without duplicating inherited registrations', () => {
  const project = path.join(root, 'nested');
  put('nested/.claude/settings.json', '{}');
  const run = session(project);
  const source = put('sources/agents/temporary.md', definition('temporary', 'writer'));
  run.prompt('refresh');
  assert.ok(fs.existsSync(path.join(skills, 'temporary/SKILL.md')));
  assert.ok(!fs.existsSync(path.join(project, '.codex/agents/temporary.toml')));
  const local = put('nested/.claude/agents/temporary.md', definition('temporary', 'style'));
  run.prompt('refresh');
  assert.match(run.start('temporary', 'local').hookSpecificOutput.additionalContext, /style knowledge/);
  fs.unlinkSync(local);
  fs.writeFileSync(source, definition('temporary', 'writer').replace('Fixture', 'Modified'));
  run.prompt('refresh');
  assert.ok(!fs.existsSync(path.join(project, '.codex/agents/temporary.toml')));
  assert.match(fs.readFileSync(path.join(codex, 'agents/temporary.toml'), 'utf8'), /Modified/);
  fs.unlinkSync(source);
  run.prompt('refresh');
  assert.ok(!fs.existsSync(path.join(skills, 'temporary')));
  assert.ok(!fs.existsSync(path.join(codex, 'agents/temporary.toml')));
});

test('existing skills keep their names and foreign files stay untouched', () => {
  put('sources/agents/style.md', definition('style', 'writer'));
  put('sources/agents/foreign.md', definition('foreign', 'writer'));
  const foreign = put('shortcuts/foreign/SKILL.md', 'Not managed');
  const run = session();
  assert.match(run.prompt('$style task').hookSpecificOutput.additionalContext, /style knowledge/);
  assert.match(run.prompt('$agent-style task').systemMessage, /agent style/);
  assert.match(run.prompt('Please run $agent-style here.').hookSpecificOutput.additionalContext, /agent_type="style"/);
  assert.doesNotMatch(run.prompt('Use $style here.').hookSpecificOutput.additionalContext, /agent_type=/);
  assert.match(run.prompt('$agent-foreign task').systemMessage, /agent foreign/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'Not managed');
});

test('a final checkpoint requires approval and edits invalidate a running plan', () => {
  const run = session();
  const plan = workflow.replace('publish\n', 'confirm\n').split('  - name: release')[0] + '---\n';
  const file = put('sources/pipelines/confirm.md', plan);
  run.prompt('@confirm draft');
  run.start('writer', 'writer');
  run.stop('writer', 'KLOAD: DONE');
  run.start('reviewer', 'reviewer');
  run.stop('reviewer', 'KLOAD: PASS');
  assert.equal(run.pre('writer').hookSpecificOutput.permissionDecision, 'deny');
  assert.match(run.prompt('kload approve').systemMessage, /final checkpoint approved/);
  run.prompt('@confirm draft');
  fs.writeFileSync(file, plan.replace('prepare', 'other'));
  assert.match(run.pre('writer').hookSpecificOutput.permissionDecisionReason, /changed/);
  run.prompt('kload cancel');
  fs.unlinkSync(file);
  run.prompt('refresh');
  assert.ok(!fs.existsSync(path.join(skills, 'confirm')));
});

test('a directory link to an authored source must not receive generated TOML', () => {
  const project = path.join(root, 'linked');
  const source = put('linked/.claude/agents/local.md', definition('local', 'style'));
  fs.mkdirSync(path.join(project, '.codex'));
  fs.symlinkSync(path.dirname(source), path.join(project, '.codex/agents'));
  assert.throws(() => adapter.synchronize(project), /source directory/);
  assert.deepEqual(fs.readdirSync(path.dirname(source)), ['local.md']);
});
