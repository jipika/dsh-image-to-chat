// dsh-image-to-chat 离线回归：vm 假环境加载真 lib/client.js，断言菜单贡献形状与附件链路。
// 跑法：node tests/client-regression.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "lib", "client.js"), "utf8");

let passed = 0;
const pending = [];
function check(name, fn) {
	pending.push([name, fn]);
}
async function runAll() {
	for (const [name, fn] of pending) {
		await fn();
		passed++;
		console.log("  ✓ " + name);
	}
}

/** 造一套假服务环境；overrides 可替换任意服务桩。 */
function makeEnv(overrides = {}) {
	const calls = {
		registered: [], unregistered: 0, notified: [], focused: 0,
		createdDrafts: [], released: [], addedIds: [], openedSessions: [],
		readBytes: [], fetched: [], localeOff: 0, aborted: false,
	};
	const store = new Map();
	const localStorage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
	};
	let phase = "plain";
	let subagent = null;
	let addResult = true;
	let readOk = true;
	let fetchOk = true;
	const sessionId = overrides.sessionId === undefined ? "sess-1" : overrides.sessionId;

	const input = {
		addAttachments: (ids) => { calls.addedIds.push(...ids); return addResult; },
		focus: () => { calls.focused++; },
		state: { getSnapshot: () => ({ phase }) },
	};
	const conversation = {
		createDrafts: (sid, files, uploadImages) => {
			calls.createdDrafts.push({ sid, files, uploadImages });
			return files.map((f, i) => ({ id: "draft-" + i, kind: "image", file: f }));
		},
		releaseDraftAttachments: (list) => { calls.released.push(...list); },
		input: { for: () => input },
	};
	const scope = { get: (name) => (name === "conversation" ? conversation : undefined) };
	const binding = { session: { getSnapshot: () => ({ subagent }) } };
	const sessions = {
		scope: (id) => (id === sessionId ? scope : undefined),
		binding: (id) => (id === sessionId ? binding : undefined),
	};
	const contextMenus = {
		register: (contribution) => {
			calls.registered.push(contribution);
			return () => { calls.unregistered++; };
		},
		notify: (text, success) => { calls.notified.push({ text, success }); },
	};
	const slots = {
		inject: (name, fn) => fn(),
		register: (meta, comp) => ({ meta, comp }),
	};
	const locale = {
		bind: () => (key) => {
			const dict = { "menu.addToChat": "添加到对话框", "menu.added": "已添加到对话框", "menu.failed": "添加到对话框失败" };
			return dict[key] ?? key;
		},
		register: () => () => { calls.localeOff++; },
	};
	const remote = {
		workspaceFiles: {
			readBytes: async (sid, path, opts, signal) => {
				calls.readBytes.push({ sid, path, signal });
				return readOk ? { ok: true, value: { data: new Uint8Array([137, 80, 78, 71]).buffer } } : { ok: false };
			},
		},
	};
	const uiWorkspace = { openSession: (id) => { calls.openedSessions.push(id); } };
	const services = { sessions, contextMenus, slots, locale, remote, uiWorkspace };
	const effects = [];
	const ctx = {
		sessions, contextMenus, slots, locale,
		get: (name) => services[name],
		effect: (cb) => { const dispose = cb(); effects.push(dispose); return dispose; },
	};
	const fetchStub = async (url, opts) => {
		calls.fetched.push({ url, signal: opts && opts.signal });
		return {
			ok: fetchOk, status: fetchOk ? 200 : 404,
			blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
		};
	};
	const dom = { fiber: false };
	const fiberEl = {
		__reactFiber$x: { memoizedProps: {}, return: { memoizedProps: { sessionId: "sess-1" }, return: null } },
	};
	const sandbox = {
		console, localStorage, fetch: fetchStub,
		File, Blob, Uint8Array, AbortController, AbortSignal, JSON, Set, Map, Promise,
		window: {},
		document: { querySelectorAll: (sel) => (dom.fiber && String(sel).includes("conversation-scroll") ? [fiberEl] : []) },
	};
	sandbox.window.__ModuleLoader__ = {
		load: ({ id, factory }) => {
			sandbox.__loaded = { id, exports: factory((name) => {
				if (name === "@deepseek-ai/dsh-client-ui-primitives") {
					return { IconPlusOutlineRegular: function PlusIcon() {} };
				}
				throw new Error("unexpected require: " + name);
			}) };
		},
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox, { filename: "client.js" });
	const plugin = sandbox.__loaded.exports;
	plugin.apply(ctx);
	return {
		calls, ctx, plugin, sandbox, effects,
		setPhase: (p) => { phase = p; },
		setSubagent: (s) => { subagent = s; },
		setAddResult: (v) => { addResult = v; },
		setReadOk: (v) => { readOk = v; },
		setFetchOk: (v) => { fetchOk = v; },
		setCurrent: (id) => { if (id === null) store.delete("dsh.sessions.current"); else localStorage.setItem("dsh.sessions.current", JSON.stringify({ sessionId: id })); },
		setDomFiber: (v) => { dom.fiber = v; },
		disposeAll: () => { for (const d of effects) if (typeof d === "function") d(); },
	};
}

const pngTarget = { sessionId: "sess-1", url: "http://x/media/a.png", path: "out/a.png", name: "a.png", mediaType: "image/png" };

console.log("dsh-image-to-chat client regression");

check("factory 返回 cordis 形状且导出 inject", () => {
	const env = makeEnv();
	assert.equal(env.plugin.name, "dsh-image-to-chat");
	assert.equal(typeof env.plugin.apply, "function");
	assert.ok(Array.isArray(env.plugin.inject) && env.plugin.inject.includes("contextMenus"));
});

check("注册 image 族贡献，order 排在官方两组之后", () => {
	const env = makeEnv();
	assert.equal(env.calls.registered.length, 1);
	const c = env.calls.registered[0];
	assert.equal(c.target, "image");
	assert.ok(c.order > 200);
	assert.equal(c.id, "image-to-chat.image");
});

check("菜单行形状：id/label/加号图标/分隔线/failureLabel", () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	assert.equal(row.id, "addToChat");
	assert.equal(row.label, "添加到对话框");
	assert.equal(row.icon.key, "image-to-chat.add");
	assert.equal(row.separatorBefore, true);
	assert.equal(row.failureLabel, "添加到对话框失败");
	assert.equal(row.disabled, false);
	assert.equal(typeof row.run, "function");
});

check("svg 等非受理类型 → 行禁用", () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve({ ...pngTarget, mediaType: "image/svg+xml", name: "a.svg" }, new AbortController().signal);
	assert.equal(row.disabled, true);
});

check("无会话（目标缺 sessionId 且 persist 空）→ 行禁用", () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve({ url: "http://x/a.png", mediaType: "image/png" }, new AbortController().signal);
	assert.equal(row.disabled, true);
});

check("persist 当前会话可回退（无 sessionId 目标）", () => {
	const env = makeEnv();
	env.setCurrent("sess-1");
	const [row] = env.calls.registered[0].resolve({ url: "http://x/a.png", mediaType: "image/png" }, new AbortController().signal);
	assert.equal(row.disabled, false);
});

check("persist 空但 DOM fiber 有 sessionId → 兜底启用（附件图目标无 sessionId 的主路径）", async () => {
	const env = makeEnv();
	env.setDomFiber(true);
	const target = { url: "data:image/png;base64,AAAA", name: "gen.png", mediaType: "image/png" };
	const [row] = env.calls.registered[0].resolve(target, new AbortController().signal);
	assert.equal(row.disabled, false);
	await row.run();
	assert.equal(env.calls.createdDrafts[0].sid, "sess-1");
	assert.equal(env.calls.addedIds.length, 1);
	assert.equal(env.calls.addedIds[0], "draft-0");
});

check("run 失败 → 可见通知带具体原因", async () => {
	const env = makeEnv();
	env.setReadOk(false);
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await assert.rejects(() => row.run());
	const fail = env.calls.notified.find((n) => n.success === false);
	assert.ok(fail && fail.text.includes("Original image unavailable"));
});

check("输入框忙碌相位 → 行禁用", () => {
	const env = makeEnv();
	env.setPhase("submitting");
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	assert.equal(row.disabled, true);
});

check("run：readBytes 授权通道 → File 名字/类型正确 → 草稿入栏", async () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.readBytes.length, 1);
	assert.equal(env.calls.readBytes[0].sid, "sess-1");
	assert.equal(env.calls.readBytes[0].path, "out/a.png");
	assert.equal(env.calls.fetched.length, 0);
	assert.equal(env.calls.createdDrafts.length, 1);
	const draft = env.calls.createdDrafts[0];
	assert.equal(draft.sid, "sess-1");
	assert.equal(draft.uploadImages, true);
	assert.equal(draft.files[0].name, "a.png");
	assert.equal(draft.files[0].type, "image/png");
	assert.equal(env.calls.addedIds.length, 1);
	assert.equal(env.calls.addedIds[0], "draft-0");
	assert.equal(env.calls.released.length, 0);
});

check("run 成功：notify 成功 + focus", async () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.notified.length, 1);
	assert.equal(env.calls.notified[0].text, "已添加到对话框");
	assert.equal(env.calls.notified[0].success, true);
	assert.equal(env.calls.focused, 1);
});

check("addAttachments 拒绝 → 释放草稿并 throw（零孤儿）", async () => {
	const env = makeEnv();
	env.setAddResult(false);
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await assert.rejects(() => row.run());
	assert.equal(env.calls.released.length, 1);
	assert.equal(env.calls.released[0].id, "draft-0");
	assert.equal(env.calls.notified.length, 1);
	assert.equal(env.calls.notified[0].success, false);
});

check("无 path/sessionId → fetch 回退成 File", async () => {
	const env = makeEnv();
	env.setCurrent("sess-1");
	const target = { url: "http://x/pic.webp", mediaType: "image/webp" };
	const [row] = env.calls.registered[0].resolve(target, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.readBytes.length, 0);
	assert.equal(env.calls.fetched.length, 1);
	assert.equal(env.calls.fetched[0].url, "http://x/pic.webp");
	assert.equal(env.calls.createdDrafts[0].files[0].type, "image/webp");
	assert.equal(env.calls.createdDrafts[0].files[0].name, "pic.webp");
});

check("fetch 非 2xx → throw，不建草稿", async () => {
	const env = makeEnv();
	env.setCurrent("sess-1");
	env.setFetchOk(false);
	const [row] = env.calls.registered[0].resolve({ url: "http://x/a.png", mediaType: "image/png" }, new AbortController().signal);
	await assert.rejects(() => row.run());
	assert.equal(env.calls.createdDrafts.length, 0);
});

check("readBytes !ok → throw，不建草稿", async () => {
	const env = makeEnv();
	env.setReadOk(false);
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await assert.rejects(() => row.run());
	assert.equal(env.calls.createdDrafts.length, 0);
});

check("子代理会话 → uploadImages=false（内联字节）", async () => {
	const env = makeEnv();
	env.setSubagent({ id: "sub" });
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.createdDrafts[0].uploadImages, false);
});

check("跨会话添加 → uiWorkspace.openSession 导航", async () => {
	const env = makeEnv();
	env.setCurrent("other-session");
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.openedSessions.length, 1);
	assert.equal(env.calls.openedSessions[0], "sess-1");
});

check("同会话添加 → 不导航", async () => {
	const env = makeEnv();
	env.setCurrent("sess-1");
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	await row.run();
	assert.equal(env.calls.openedSessions.length, 0);
});

check("run 内 IO 挂插件级信号（resolve signal 已 abort 也不影响）", async () => {
	const env = makeEnv();
	const dead = new AbortController();
	dead.abort(); // 官方 select 先 dispose：resolve signal 点击时已 aborted
	const [row] = env.calls.registered[0].resolve(pngTarget, dead.signal);
	await row.run();
	assert.equal(env.calls.readBytes[0].signal.aborted, false);
	assert.equal(env.calls.addedIds.length, 1);
	assert.equal(env.calls.addedIds[0], "draft-0");
});

check("卸载：撤菜单行 + 中止插件级信号 + locale 字典释放", () => {
	const env = makeEnv();
	env.disposeAll();
	assert.equal(env.calls.unregistered, 1);
	assert.equal(env.calls.localeOff, 2);
});

check("卸载后在途 run 不再入栏（lifetime aborted）", async () => {
	const env = makeEnv();
	const [row] = env.calls.registered[0].resolve(pngTarget, new AbortController().signal);
	const pending = row.run();
	env.disposeAll();
	await assert.rejects(() => pending);
	assert.equal(env.calls.addedIds.length, 0);
});

check("observe 订阅 locale（语言切换重解析）", () => {
	const env = makeEnv();
	const obs = env.calls.registered[0].observe(pngTarget);
	assert.ok(Array.isArray(obs) && obs.length === 1);
});

await runAll();
console.log(`\n${passed} assertion groups passed`);
if (passed < 15) { console.error("too few checks"); process.exit(1); }
