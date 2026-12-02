import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureHostAgent } from '../lib/runtime/host-agent.js';

const selection = { provider: 'p1', model: 'm1' };

function fakeAgents(extra = {}) {
	const created = [];
	return {
		created,
		async create(request) {
			created.push(request);
			return { agent: { id: request.sessionId }, dispose: async () => {} };
		},
		...extra,
	};
}

function fakeSessions() {
	const appended = [];
	return {
		appended,
		get: (sessionId) => ({
			id: sessionId,
			append: (type, data) => appended.push({ sessionId, type, data }),
		}),
	};
}

test('host agent persists the resolved model selection into the session log', async () => {
	const sessions = fakeSessions();
	const agents = fakeAgents();
	const value = await ensureHostAgent({
		agents,
		agentDefaultModel: { currentSelection: () => selection },
		sessions,
		cwd: 'C:/tmp',
		newSessionId: () => 'session-host-1',
	});
	assert.equal(value.created, true);
	assert.deepEqual(sessions.appended, [
		{ sessionId: 'session-host-1', type: 'model/selection', data: { provider: 'p1', model: 'm1' } },
	]);
});

test('cold-resumed PMO passes the configured route before the first request (#112)', async () => {
	const sessions = fakeSessions();
	const resumeSessionId = 'session-host-2';
	const fallback = { ...selection, reasoningEffort: 'high' };
	const agents = fakeAgents({
		get: () => undefined,
		async resume(request) {
			assert.deepEqual(request, { resumeSessionId, agentOptions: fallback });
			assert.equal(sessions.appended.length, 0, 'the first request can start before resume returns');
			return { agent: { id: resumeSessionId }, dispose: async () => {} };
		},
	});
	const value = await ensureHostAgent({
		agents,
		agentDefaultModel: { currentSelection: () => fallback },
		sessions,
		cwd: 'C:/tmp',
		resumeSessionId,
	});
	assert.equal(value.resumed, true);
	assert.equal(value.agent.id, resumeSessionId);
	assert.equal(agents.created.length, 0);
	assert.deepEqual(sessions.appended, [], 'resume must leave the persisted model choice intact');
});

test('a PMO that is already live keeps its current model and does not resume again', async () => {
	const sessions = fakeSessions();
	const agent = { id: 'session-live', model: { current: () => ({ provider: 'manual', model: 'selected' }) } };
	const agents = fakeAgents({
		get: () => agent,
		async resume() { assert.fail('must keep the live PMO'); },
	});
	const value = await ensureHostAgent({
		agents,
		agentDefaultModel: { currentSelection: () => selection },
		sessions,
		cwd: 'C:/tmp',
		resumeSessionId: agent.id,
	});
	assert.equal(value.agent, agent);
	assert.deepEqual(sessions.appended, []);
});

test('a live PMO with no current model can still record the default selection', async () => {
	const sessions = fakeSessions();
	const agent = { id: 'session-live-missing-model', model: { current: () => undefined } };
	const agents = fakeAgents({ get: () => agent });
	await ensureHostAgent({
		agents,
		agentDefaultModel: { currentSelection: () => selection },
		sessions,
		cwd: 'C:/tmp',
		resumeSessionId: agent.id,
	});
	assert.deepEqual(sessions.appended, [
		{ sessionId: agent.id, type: 'model/selection', data: selection },
	]);
});

test('missing selection fails creation without touching the session log', async () => {
	const sessions = fakeSessions();
	const agents = fakeAgents();
	await assert.rejects(() => ensureHostAgent({
		agents,
		agentDefaultModel: { currentSelection: () => null },
		sessions,
		cwd: 'C:/tmp',
		newSessionId: () => 'session-host-3',
	}), (error) => error.code === 'E_RUNTIME_UNAVAILABLE');
	assert.equal(sessions.appended.length, 0);
});
