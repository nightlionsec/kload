'use strict';

const fs = require('fs');
const crypto = require('crypto');
const K = require('./kload.js');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const validName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);

function parseField(line, fields) {
  const match = /^([a-zA-Z][\w-]*):\s*(.*)$/.exec(line);
  if (!match || Object.hasOwn(fields, match[1])) throw new Error('Invalid or duplicate pipeline field: ' + line);
  const [, key, raw] = match;
  const value = raw.trim();
  if (['true', 'false', 'null'].includes(value) || value.startsWith('"')) fields[key] = JSON.parse(value);
  else if (value.startsWith("'") && value.endsWith("'")) fields[key] = value.slice(1, -1).replaceAll("''", "'");
  else fields[key] = value;
}

function parse(frontmatter) {
  if (frontmatter.trimStart().startsWith('{')) return JSON.parse(frontmatter);
  const lines = frontmatter.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith('#'));
  const fields = {};
  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    parseField(line, fields);
    const key = line.split(':')[0];
    if (!['stages', 'config'].includes(key)) continue;
    const nested = [];
    while (index < lines.length && /^\s/.test(lines[index])) nested.push(lines[index++]);
    if (fields[key]) {
      const block = ['|', '|-'].includes(fields[key]);
      if (!block && nested.length) throw new Error('Unexpected indentation in ' + key);
      fields[key] = JSON.parse(block ? nested.join('\n') : fields[key]);
    } else if (key === 'config') {
      fields.config = {};
      for (const field of nested) parseField(field.slice(2), fields.config);
    } else {
      fields.stages = [];
      for (const field of nested) {
        if (field.startsWith('  - ')) fields.stages.push({});
        else if (!field.startsWith('    ') || !fields.stages.length) throw new Error('Invalid stage indentation');
        parseField(field.slice(4), fields.stages.at(-1));
      }
    }
  }
  return fields;
}

function read(source, name) {
  const raw = fs.readFileSync(source, 'utf8');
  const [frontmatter, body] = K.splitFrontmatter(raw);
  if (!frontmatter || body.trim()) throw new Error(name + ': expected a frontmatter-only pipeline');
  const { name: declared, description, stages, config = {}, status = 'ready' } = parse(frontmatter);
  if (name !== declared || !validName(name) || typeof description !== 'string' || !description.trim()) {
    throw new Error(name + ': expected matching name and description');
  }
  if (status !== 'ready') throw new Error(name + ': pipeline is not ready');
  if (!Array.isArray(stages) || !stages.length || !config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(name + ': expected a non-empty stages list and a config object');
  }
  const seen = new Set();
  const steps = [];
  for (const stage of stages) {
    if (!validName(stage?.name) || seen.has(stage.name) || !validName(stage.agent)) throw new Error(name + ': invalid or duplicate stage');
    seen.add(stage.name);
    for (const flag of ['checkpoint', 'skip_review', 'skip_overseer']) {
      if (Object.hasOwn(stage, flag) && typeof stage[flag] !== 'boolean') throw new Error('Expected boolean ' + flag);
    }
    const reviewer = Object.hasOwn(stage, 'control_agent') ? stage.control_agent : config.control_agent;
    if (reviewer != null && !validName(reviewer)) throw new Error('Invalid control_agent');
    if (stage.skill != null && !validName(stage.skill)) throw new Error('Invalid skill');
    steps.push({ stage, agent: stage.agent, review: false });
    if (reviewer && !stage.skip_review && !stage.skip_overseer) steps.push({ stage, agent: reviewer, review: true });
    steps.at(-1).checkpoint = !!stage.checkpoint;
  }
  return { name, description, config, steps, hash: digest(raw) };
}

function prepare(plan, index, load, workerHash) {
  const { stage, agent, review } = plan.steps[index];
  const worker = load('agent', stage.agent);
  const skill = stage.skill ? load('skill', stage.skill) : null;
  const documents = skill ? [worker, skill] : [worker];
  const signature = digest(JSON.stringify(documents.map(doc => [doc.sourceSha256, doc.records.map(record => record.sha256)])));
  if (review && workerHash && signature !== workerHash) throw new Error('Worker definition or knowledge changed before review; restart the pipeline');
  const actor = review ? load('agent', agent) : worker;
  const files = new Map();
  for (const doc of [actor, ...documents]) {
    for (const record of doc.records) files.set(record.realPath, record);
  }
  const instructions = [
    actor.body,
    `Pipeline ${plan.name}, ${review ? 'independent review' : 'worker'}. Stage: ${JSON.stringify(stage)}`,
    `Configuration: ${JSON.stringify(plan.config)}`,
  ];
  if (review) instructions.push('Evaluate the worker against these requirements; do not act as the worker:\n' + worker.body);
  if (skill) instructions.push('Stage skill ' + skill.name + ':\n' + skill.body);
  instructions.push('Do not delegate this stage. End with a separate final line containing exactly ' +
    (review ? 'KLOAD: PASS only if the review passed' : 'KLOAD: DONE only if the work succeeded') +
    ', otherwise KLOAD: FAIL. Never claim success for incomplete work.');
  return { ...actor, records: [...files.values()], body: instructions.join('\n\n'), signature,
    pipeline: { name: plan.name, stage: stage.name, review, hash: plan.hash, skill: skill?.sourceSha256 } };
}

function dispatch(plan, state) {
  const step = plan.steps[state.index];
  const sequence = plan.steps.map(item => item.stage.name + ': ' + item.agent +
    (item.review ? ' (review)' : '') + (item.checkpoint ? ' [approval]' : '')).join(' → ');
  return [
    'Kload dispatch: pipeline ' + plan.name + '. ' + sequence,
    'Use native spawn_agent with fork_context=false, one child at a time. Start with agent_type=' + step.agent + '.',
    'Ask for any missing goal or scope before starting. Send the goal, scope, inputs and prior results to each child. Wait for completion. Never do the work yourself.',
    'Only advance on a final KLOAD: DONE from a worker or KLOAD: PASS from a reviewer. On failure stop and report it.',
    'At each [approval] stop and ask the user to reply "kload approve" before continuing. "kload cancel" clears the run.',
    'If a native agent, hook or dependency is unavailable, stop and explain; do not substitute another agent or launch an external service.',
    JSON.stringify({ config: plan.config, stages: plan.steps.filter(item => !item.review).map(item => item.stage) }),
  ].join('\n');
}

function advance(state, plan, input) {
  if (!state.child || state.child !== input.agent_id) return;
  const step = plan.steps[state.index];
  const last = (input.last_assistant_message || '').trim().split(/\r?\n/).at(-1);
  delete state.child;
  if (last !== (step.review ? 'KLOAD: PASS' : 'KLOAD: DONE')) {
    state.failed = true;
    return;
  }
  state.index++;
  if (step.checkpoint) state.paused = true;
}

module.exports = { read, prepare, dispatch, advance };
