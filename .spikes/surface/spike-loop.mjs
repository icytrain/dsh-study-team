// Spike: per-turn surface isolation through an append-only surface replacement.
// Runs the REAL installed DSH 0.3.0-rc.5 plugins in-process (session store, JSONL
// persistence, LLM service with a scripted fake adapter, system prompt, tools,
// agent registry, agent loop, optionally token meter + compaction). No profile is
// touched: all durable state goes to the directory given as argv[3].
//
//   run-electron.ps1 spike-loop.mjs run    <tmpDir> [--marker=system|user] [--hook=pre-step|request]
//                                                     [--no-prepend] [--with-compaction]
//   run-electron.ps1 spike-loop.mjs replay <tmpDir> [same flags]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [mode, tmpArg, ...flags] = process.argv.slice(2);
const opt = (name, fallback) => (flags.find((f) => f.startsWith(`--${name}=`)) ?? `=${fallback}`).split('=')[1];
const MARKER = opt('marker', 'system');        // system = empty system/message node; user = internal user/message note
const HOOK = opt('hook', 'pre-step');          // pre-step = agent/pre-step; request = deprecated agent/request (inside open step)
const PREPEND = !flags.includes('--no-prepend');
const WITH_COMPACTION = flags.includes('--with-compaction');
const PAD = WITH_COMPACTION ? 'x'.repeat(150000) : '';   // ~37k estimated tokens against a 20k window
const tmp = path.resolve(tmpArg);
fs.mkdirSync(tmp, { recursive: true });

const dshDir = path.join(process.resourcesPath, 'app.asar', 'dsh');
const req = createRequire(path.join(dshDir, 'package.json'));
const load = (name) => import(pathToFileURL(req.resolve(name)).href);

const cordis = await load('@deepseek-ai/cordis');
const llm = await load('@deepseek-ai/dsh-llm');
const sessionApi = await load('@deepseek-ai/dsh-session');
const storeApi = await load('@deepseek-ai/dsh-session-store');
const toolsApi = await load('@deepseek-ai/dsh-tools');
const { toolPairingBalancedBefore, toolPairingBalancedAfter } = await load('@deepseek-ai/dsh-compaction');

const { Context } = cordis;
const { LlmAdapter, createSystemMessage, createUserMessage } = llm;
const { isAppendSurfaceEvent, isReplacementSurfaceEvent } = sessionApi;
const { foldSurface, validateSessionLog } = storeApi;
const { defineTool } = toolsApi;

const SESSION_ID = 'spike-surface-session';
const log = (...args) => console.log(...args);
log(`mode=${mode} marker=${MARKER} hook=${HOOK} prepend=${PREPEND} withCompaction=${WITH_COMPACTION}`);
const results = [];
const clip = (value, n = 160) => { const s = typeof value === 'string' ? value : JSON.stringify(value); return s.length > n ? s.slice(0, n) + '…' : s; };
const check = (name, ok, detail) => {
  results.push({ name, ok });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  -- ' + clip(detail)}`);
};
const textOf = (message) => (message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
const kindsOf = (messages) => messages.map((m) => `${m.role}[${(m.content ?? []).map((b) => b.type).join('+') || 'empty'}]`).join(',');

// ---------------------------------------------------------------------------
// Scripted model: answers from the request it receives and records every request.
// ---------------------------------------------------------------------------
const modelRequests = [];
class ScriptedAdapter extends LlmAdapter {
  resolveModel(provider, model) {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: WITH_COMPACTION ? 20000 : 200000 } });
  }
  async *stream(options) {
    const { messages } = options;
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const question = lastUser === undefined ? '' : textOf(lastUser);
    const hasToolResult = messages.some((m) => m.role === 'tool');
    modelRequests.push({ question, messages, toolNames: (options.tools ?? []).map((t) => t.name) });
    if (question === 'T1 question' && !hasToolResult) {
      const id = 'call-echo-1';
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name: 'echo', argumentsDelta: '{"text":"ping"}' };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'echo', arguments: '{"text":"ping"}' } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    const text = `final answer to "${question}"${PAD}`;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

// ---------------------------------------------------------------------------
// The plugin under test: hide every earlier turn at the first step of a new turn.
// ---------------------------------------------------------------------------
const NOTE = '[study-team] Earlier turns of this session are not part of the current context. Use ask_summarizer if earlier history is needed.';
const HIDE_SOURCE_KIND = 'study-team-history-reset';
const hideLog = [];
const pressureLog = [];
// Stands in for an earlier-registered consumer of the surface (the compaction
// listener is registered when compaction-basic mounts): records what it would price.
const pricingProbe = {
  name: 'spike-pricing-probe',
  inject: ['agents', 'tokenMeter'],
  apply(ctx) {
    ctx.on('agent/pre-step', ({ agent, step, turn }, next) => {
      if (step === 1) {
        const entry = { turn, listener: 'probe-registered-before-hide', surfaceNodes: agent.session.surface.nodes.length, contextWindow: agent.session.requestContext()?.contextWindow };
        try { entry.pricedTokens = ctx.tokenMeter.measure(agent.session).totalTokens; } catch (error) { entry.error = String(error); }
        pressureLog.push(entry);
      }
      return next();
    });
  },
};
const describe = (session, seq) => {
  const event = session.eventAt(seq);
  if (event.type === 'user/message') return `user:${clip(textOf(event.data), 40)}`;
  if (event.type === 'assistant/message') return `assistant:${clip(textOf(event.data.message), 40)}`;
  if (event.type === 'tool/result') return 'tool-result';
  return event.type;
};
const visibilityOf = (session) => ({ nodeCount: session.surface.nodes.length, visible: session.surface.nodes.map((seq) => describe(session, seq)) });

async function hideEarlierTurns(session, turn, step) {
  const before = visibilityOf(session);
  const nodes = session.surface.nodes;
  // Node 0 is the protected system prompt (it is written by the loop after the
  // first pre-step). Everything after it belongs to earlier turns: at the first
  // step of a turn the current user message is still claimed inbox input.
  // Earlier hide markers sit after the head and are swept along.
  const headIsSystem = nodes.length > 0 && session.eventAt(nodes[0]).type === 'system/message';
  const hideFrom = headIsSystem ? 1 : 0;
  if (hideFrom >= nodes.length) return { action: 'nothing-to-hide', turn, before };
  const startSeq = nodes[hideFrom];
  const endSeq = nodes[nodes.length - 1];
  const shadowed = nodes.slice(hideFrom);
  const base = { action: 'replaced', turn, startSeq, endSeq, shadowedCount: shadowed.length, shadowedKinds: shadowed.map((seq) => session.eventAt(seq).type), before };
  try {
    const written = MARKER === 'system'
      ? session.append('system/message', { turn, step, message: createSystemMessage('') }, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [...shadowed] })
      : session.append('user/message', createUserMessage({ content: [{ type: 'text', text: NOTE }], source: { kind: HIDE_SOURCE_KIND } }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [...shadowed] });
    return { ...base, replaceEventSeq: written.seq, after: visibilityOf(session) };
  } catch (error) {
    return { ...base, action: 'append-rejected', error: String(error) };
  }
}

const surfaceHidePlugin = {
  name: 'spike-surface-hide',
  inject: ['agents'],
  apply(ctx) {
    if (HOOK === 'pre-step') {
      ctx.on('agent/pre-step', async ({ agent, step, turn, messages }, next) => {
        if (step !== 1) return next();
        hideLog.push({ ...await hideEarlierTurns(agent.session, turn, step), hook: 'agent/pre-step', claimed: messages.map((m) => textOf(m)), openStep: hasOpenStep(agent.session) });
        return next();
      }, { prepend: PREPEND });
    } else {
      // Deprecated hook, used here only as a timing point: it fires after
      // step/start and before the accepted user message is appended.
      ctx.on('agent/request', async ({ agent, step, turn }, next) => {
        if (step === 1) hideLog.push({ ...await hideEarlierTurns(agent.session, turn, step), hook: 'agent/request', openStep: hasOpenStep(agent.session) });
        return next();
      });
    }
  },
};
function hasOpenStep(session) {
  const events = session.snapshotEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const t = events[i].type;
    if (t === 'step/start') return true;
    if (t === 'step/end' || t === 'turn/end') return false;
  }
  return false;
}

async function boot() {
  const ctx = new Context();
  const mount = async (name, config) => {
    const mod = await load(name);
    await ctx.plugin(mod.default ?? mod, config);
  };
  await mount('@deepseek-ai/cordis-plugin-timer');
  await mount('@deepseek-ai/dsh-llm');
  await mount('@deepseek-ai/dsh-session-store');
  await mount('@deepseek-ai/dsh-session-projection');
  await mount('@deepseek-ai/dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: 'You are the study lead.' });
  await mount('@deepseek-ai/dsh-tools');
  await mount('@deepseek-ai/dsh-tool-registry-native');
  await mount('@deepseek-ai/dsh-agent');
  await mount('@deepseek-ai/dsh-session-persistence-jsonl', { root: path.join(tmp, 'sessions'), compression: 'none' });
  await mount('@deepseek-ai/dsh-session-data-persisted');
  if (WITH_COMPACTION) {
    await mount('@deepseek-ai/dsh-token-meter');
    // The default 65,536-token headroom does not fit a 20k window, so shrink it explicitly.
    await mount('@deepseek-ai/dsh-compaction-basic', { auto: true, headroomTokens: 1000 });
  }
  await mount('@deepseek-ai/dsh-agent-loop');
  ctx.llm.registerAdapter(['spike'], new ScriptedAdapter());
  ctx.tools.register(defineTool({
    name: 'echo',
    description: 'Echo the text back.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) { return `echo:${args.text}`; },
  }));
  return ctx;
}

const ask = async (handle, text) => {
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
  await handle.agent.whenIdle();
};
const shutdown = async (ctx) => { if (typeof ctx.dispose === 'function') await ctx.dispose(); };
// What the first step of a new turn must see.
const isolatedView = MARKER === 'system' ? 'system[text],user[text]' : 'system[text],user[text],user[text]';

if (mode === 'run') {
  const ctx = await boot();
  if (WITH_COMPACTION) await ctx.plugin(pricingProbe);
  await ctx.plugin(surfaceHidePlugin);
  const handle = await ctx.agents.create({ sessionId: SESSION_ID, agentOptions: { provider: 'spike', model: 'spike-model' } });
  const { session } = handle.agent;
  await ask(handle, 'T1 question');   // tool call, then final answer (2 steps)
  await ask(handle, 'T2 question');   // 1 step
  await ask(handle, 'T3 question');   // 1 step

  const events = await session.readEvents();
  const typeSeq = (t) => events.filter((e) => e.type === t).map((e) => e.seq);
  const hideSeqs = new Set(hideLog.filter((h) => h.action === 'replaced').map((h) => h.replaceEventSeq));
  log('\n== event log (type @ seq, surfaceOp) ==');
  for (const e of events) log(`  #${e.seq} ${e.type}${e.surfaceOp === 'append' ? ' append' : e.surfaceOp && typeof e.surfaceOp === 'object' ? ` replace(${e.surfaceOp.startSeq}..${e.surfaceOp.endSeq})` : ''}`);
  log('\n== hide listener log ==');
  for (const entry of hideLog) log('  ' + JSON.stringify({ ...entry, before: entry.before && { nodeCount: entry.before.nodeCount, visible: entry.before.visible.map((v) => clip(v, 30)) } }));

  const t1 = hideLog.find((h) => h.turn === 1);
  const t2 = hideLog.find((h) => h.turn === 2);
  const t3 = hideLog.find((h) => h.turn === 3);
  check('turn 1 step 1: nothing earlier exists (the system head is written after pre-step)', t1?.action === 'nothing-to-hide' && t1.before.nodeCount === 0, t1?.before);
  check(`turn 2 step 1 via ${HOOK}: the replacement was accepted in memory`, t2?.action === 'replaced' && t3?.action === 'replaced', [t2?.action, t3?.action, t2?.error]);
  check(HOOK === 'pre-step'
    ? 'agent/pre-step runs with an open turn and NO open step; the new user message is only claimed input, not on the surface'
    : 'agent/request runs with an open step; the new user message is not yet on the surface', t2?.openStep === (HOOK === 'request') && (HOOK !== 'pre-step' || t2?.claimed.join() === 'T2 question') && !t2?.before.visible.some((v) => v.includes('T2 question')), { openStep: t2?.openStep, claimed: t2?.claimed });
  check('turn 2 replacement covers every surface node after the system head', t2?.shadowedCount === t2?.before.nodeCount - 1 && t2?.shadowedKinds.join() === 'user/message,assistant/message,tool/result,assistant/message', t2?.shadowedKinds);
  const expectT3 = MARKER === 'system' ? 'system/message,user/message,assistant/message' : 'user/message,user/message,assistant/message';
  check('turn 3 replacement sweeps the earlier marker plus the turn-2 nodes (markers do not accumulate)', t3?.shadowedKinds.join() === expectT3 && session.surface.nodes.length === 4, [t3?.shadowedKinds, visibilityOf(session).visible.map((v) => clip(v, 30))]);

  log('\n== model requests ==');
  modelRequests.forEach((r, i) => log(`  request ${i + 1}: ${kindsOf(r.messages)}  texts=${r.messages.map((m) => clip(textOf(m), 60)).join(' / ')}`));
  const reqFor = (q) => modelRequests.filter((r) => r.question === q);
  const r1 = reqFor('T1 question');
  const r2 = reqFor('T2 question');
  const r3 = reqFor('T3 question');
  check('turn 1 step 1 sees system + current user only', r1.length === 2 && kindsOf(r1[0].messages) === 'system[text],user[text]', kindsOf(r1[0]?.messages));
  check('turn 1 step 2 keeps the same turn (user, tool-call, tool-result)', kindsOf(r1[1].messages) === 'system[text],user[text],assistant[tool-call],tool[text]', kindsOf(r1[1]?.messages));
  check(`turn 2 step 1 model input is ${isolatedView}`, r2.length === 1 && kindsOf(r2[0].messages) === isolatedView, kindsOf(r2[0]?.messages));
  check(`turn 3 step 1 model input is ${isolatedView}`, r3.length === 1 && kindsOf(r3[0].messages) === isolatedView, kindsOf(r3[0]?.messages));
  if (MARKER === 'user') {
    const userTexts = r2[0].messages.filter((m) => m.role === 'user').map(textOf);
    check('the only extra text the model sees is the internal note', userTexts.join('|') === `${NOTE}|T2 question`, userTexts.map((t) => clip(t, 50)));
  }
  const isConversationRequest = (r) => /^T\d question$/.test(r.question);
  // Turn n's request may contain only its own question; anything from turns < n is a leak.
  const turnOf = (q) => Number((/^T(\d) question$/.exec(q) ?? [])[1] ?? 99);
  const leaking = modelRequests.slice(3).filter(isConversationRequest).filter((r) => r.messages.some((m) => {
    const match = /^(?:T(\d) question|final answer to "T(\d) question")/.exec(textOf(m));
    return match !== null && Number(match[1] ?? match[2]) < turnOf(r.question);
  }));
  check('no hidden turn text leaks into a later conversation request', leaking.length === 0, leaking.map((r) => `${r.question}: ${kindsOf(r.messages)} ${r.messages.map((m) => clip(textOf(m), 24)).join(' / ')}`));

  const transcript = events.filter(isAppendSurfaceEvent).filter((e) => e.type === 'user/message' || e.type === 'assistant/message')
    .map((e) => e.type === 'user/message' ? `user:${textOf(e.data)}` : `assistant:${textOf(e.data.message).slice(0, 30)}`);
  log('\n== human-facing transcript (isAppendSurfaceEvent) ==\n  ' + transcript.map((t) => clip(t, 60)).join('\n  '));
  const realUserSeqs = events.filter((e) => e.type === 'user/message' && e.data.source.kind === 'user').map((e) => e.seq);
  check('raw log still holds every original learner message and assistant event', realUserSeqs.length === 3 && typeSeq('assistant/message').length === 4, `learner user@${realUserSeqs} assistant@${typeSeq('assistant/message')}`);
  check('raw log still holds the tool call and result pair', typeSeq('tool/call').length === 1 && typeSeq('tool/result').length === 1);
  check('transcript built from append-origin events keeps all real turns', transcript.length === 7, transcript.length);
  const replacements = events.filter(isReplacementSurfaceEvent);
  const hideEvents = replacements.filter((e) => hideSeqs.has(e.seq));
  check(`two hide replacements were appended as ${MARKER === 'system' ? 'empty system/message' : 'user/message note'} nodes citing every shadowed node`, hideEvents.length === 2 && hideEvents.every((e) => e.type === `${MARKER}/message` && e.sourceEventSeqs.length > 0));
  check('hide replacements are not part of the human-facing transcript', transcript.every((t) => !t.startsWith('system')) && transcript.every((t) => !t.includes('[study-team]')));
  const loopHeadRebuilds = replacements.filter((e) => !hideSeqs.has(e.seq));
  const series = events.filter((e) => e.type === 'request/header' && e.data.reason === 'series').map((e) => e.seq);
  check(MARKER === 'system'
    ? 'a system/message marker makes the loop rebuild the system head after each hide; one request-header series per hide'
    : 'a user/message marker does not trigger a system-head rebuild; one request-header series per hide', loopHeadRebuilds.length === (MARKER === 'system' ? 2 : 0) && series.length === 2, { headRebuilds: loopHeadRebuilds.length, series });

  let open = 0, balanced = true;
  for (const seq of session.surface.nodes) {
    const e = session.eventAt(seq);
    if (e.type === 'assistant/message') open += e.data.message.content.filter((b) => b.type === 'tool-call').length;
    if (e.type === 'tool/result') open -= 1;
    if (open < 0) balanced = false;
  }
  check('current surface has no unpaired tool call or orphan tool result', balanced && open === 0, `open=${open}`);
  const fold = foldSurface(events);
  check('foldSurface(events) reproduces the live surface', JSON.stringify(fold.nodes) === JSON.stringify(session.surface.nodes), `fold=${JSON.stringify(fold.nodes)} live=${JSON.stringify(session.surface.nodes)}`);
  check('in-memory validateSessionLog accepts the log', (() => { try { validateSessionLog(session.header, events); return 'ok'; } catch (error) { return String(error); } })() === 'ok');
  check('foldSurface reports both hide replacements with full shadowed lists', fold.replacements.filter((r) => hideSeqs.has(r.seq)).length === 2 && fold.replacements.filter((r) => hideSeqs.has(r.seq)).every((r, i) => r.shadowedSeqs.length === [t2, t3][i].shadowedCount));
  check('the hide boundaries are tool-pairing balanced (dsh-compaction helpers): cut after the system head, cut after the last node', toolPairingBalancedBefore(session, session.surface.nodes[1]) === true && toolPairingBalancedAfter(session, session.surface.nodes[session.surface.nodes.length - 1]) === true);

  // Negative cases on the live session: an illegal replacement must be rejected
  // atomically, leaving the log and the surface unchanged.
  const head = session.surface.nodes[0];
  const last = session.surface.nodes[session.surface.nodes.length - 1];
  const NEG_CHECKPOINT = flags.includes('--neg-checkpoint');
  const attempt = (label, type, data, intent, expectAccepted = false) => {
    const seqBefore = session.seq;
    let message = 'accepted';
    try { session.append(type, data, intent); } catch (error) { message = String(error); }
    const accepted = message === 'accepted';
    check(expectAccepted ? `accepted in memory (finding): ${label}; the stored-log reader rejects it, see the replay phase` : `rejected: ${label}`,
      accepted === expectAccepted && (accepted || (session.seq === seqBefore && session.surface.nodes.length === 4)), clip(message, 150));
  };
  attempt('a user/message replacement that shadows the protected system head', 'user/message', createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: HIDE_SOURCE_KIND } }), { surfaceOp: { op: 'replace', startSeq: head, endSeq: last }, sourceEventSeqs: [...session.surface.nodes] });
  attempt('a replacement without sourceEventSeqs', 'user/message', createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: HIDE_SOURCE_KIND } }), { surfaceOp: { op: 'replace', startSeq: session.surface.nodes[1], endSeq: last } });
  if (NEG_CHECKPOINT) attempt("a 'compact-checkpoint' replacement outside a compaction transaction", 'user/message', createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'compact-checkpoint' } }), { surfaceOp: { op: 'replace', startSeq: session.surface.nodes[1], endSeq: last }, sourceEventSeqs: session.surface.nodes.slice(1) }, true);
  if (WITH_COMPACTION) {
    log('\n== what an earlier-registered pre-step listener sees ==');
    for (const p of pressureLog) log('  ' + JSON.stringify(p));
    const p2 = pressureLog.find((p) => p.turn === 2);
    check(PREPEND
      ? 'prepend: a listener registered before the hide plugin sees the surface AFTER the hide'
      : 'control: without prepend a listener registered before the hide plugin sees the raw history', PREPEND ? p2?.surfaceNodes === 2 : p2?.surfaceNodes === 5, p2);
    const compactions = events.filter((e) => e.type === 'compaction/start');
    check(PREPEND
      ? 'compaction priced the surface AFTER the hide: no compaction ran although the raw history is far over the window'
      : 'control: without prepend compaction ran first and its summarization request carried the history that was about to be hidden', PREPEND ? compactions.length === 0 : compactions.length > 0 && modelRequests.some((r) => !isConversationRequest(r) && r.messages.some((m) => /T1 question/.test(textOf(m)))), `compaction/start seqs=${compactions.map((e) => e.seq)}`);
  }
  await handle.dispose();
  await shutdown(ctx);
  fs.writeFileSync(path.join(tmp, 'requests-run.json'), JSON.stringify(modelRequests.map((r) => ({ question: clip(r.question, 60), kinds: kindsOf(r.messages) })), null, 2));
} else {
  // Cold replay: a new process, a new Context, only the persisted JSONL log.
  let ctx;
  let handle;
  try {
    ctx = await boot();
    await ctx.plugin(surfaceHidePlugin);
    handle = await ctx.agents.resume({ resumeSessionId: SESSION_ID });
  } catch (error) {
    const corrupt = /stored log is corrupt|SessionFormatError|Corruption/.test(String(error?.message ?? error) + String(error?.cause ?? ''));
    check('cold open of the persisted log succeeds', false, `${error?.constructor?.name}: ${clip(String(error?.message ?? error), 300)} <- ${clip(String(error?.cause?.message ?? ''), 200)}`);
    log(`\n== ${results.filter((r) => r.ok).length}/${results.length} checks passed ==`);
    process.exit(corrupt ? 3 : 1);
  }
  const { session } = handle.agent;
  const events = await session.readEvents();
  log('\n== cold-replayed surface before any new input ==\n  ' + JSON.stringify(visibilityOf(session).visible.map((v) => clip(v, 40))));
  check('cold open of the persisted log succeeds', true);
  check('cold replay restores head + one marker + the last turn', session.surface.nodes.length === 4, visibilityOf(session).visible);
  check('cold-replayed log validates (validateSessionLog)', (() => { try { validateSessionLog(session.header, events); return 'ok'; } catch (error) { return String(error); } })() === 'ok');
  const fold = foldSurface(events);
  check('cold foldSurface equals the live cold surface', JSON.stringify(fold.nodes) === JSON.stringify(session.surface.nodes));
  const transcript = events.filter(isAppendSurfaceEvent).filter((e) => e.type === 'user/message' || e.type === 'assistant/message');
  check('cold log still carries all original turns', transcript.length === 7, transcript.length);
  const jsonlDir = path.join(tmp, 'sessions');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const jsonl = walk(jsonlDir).filter((f) => f.endsWith('.jsonl'));
  const lines = jsonl.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean));
  check('persisted JSONL holds one header line plus every raw event line, including the hidden turns', lines.length === events.length + 1 && lines.some((l) => l.includes('T1 question')), { lines: lines.length, events: events.length, files: jsonl.map((f) => path.relative(tmp, f)) });

  await ask(handle, 'T4 question');
  const r4 = modelRequests.filter((r) => r.question === 'T4 question');
  check(`after cold replay the next turn sees ${isolatedView}`, r4.length === 1 && kindsOf(r4[0].messages) === isolatedView, kindsOf(r4[0]?.messages));
  await handle.dispose();
  await shutdown(ctx);
}

const failed = results.filter((r) => !r.ok);
log(`\n== ${results.length - failed.length}/${results.length} checks passed ==`);
process.exit(failed.length === 0 ? 0 : 1);
