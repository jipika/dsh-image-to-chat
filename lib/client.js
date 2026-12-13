// dsh-image-to-chat — browser half（本地插件）
//
// 需求：图片右键菜单（官方 ui-file-actions 的复制图片/下载/另存为 + ui-open-in-app
// 的在 Finder 中显示）之后加一行「添加到对话框」——把这张图作为**图片附件**放进
// 目标会话输入框的待发送附件栏，不自动发送、不动草稿文字。
//
// 实现要点（全部走官方契约，源码核对过）：
//   1. 菜单：ctx.contextMenus.register({target:"image", order:300})。官方 image 族
//      file-actions=100、open-in-app=200，order 升序 → 本行排最后；separatorBefore
//      与上一组隔开。图标走 keyed slot `contextMenu.icon`（官方同款加号）。
//   2. 附件正道（与装机 dsh-rewind-plugin / dsh-codex-subscription 同构）：
//      ctx.sessions.scope(sessionId) 借已保留会话作用域 → scope.get("conversation")
//      → conversation.createDrafts(sessionId,[File],uploadImages) 建草稿
//      → conversation.input.for(scope).addAttachments(ids) 入输入框；
//      失败必须 releaseDraftAttachments 释放（否则孤儿预览 URL 泄漏）。
//      uploadImages = binding.session.getSnapshot().subagent === null。
//   3. 字节：带 sessionId+path 走 remote.workspaceFiles.readBytes（授权通道）；
//      否则同源 fetch(target.url) → blob（官方 BrowserFileActions 同法）。
//   4. ⚠️ 官方菜单 select 是**先 dispose 再 run**（registry.ts：dispose() 在 run()
//      之前）→ resolve 的 signal 在点击时已 aborted。run 内 IO 只挂**插件级**
//      AbortController（官方 file-actions 的 lifetime 同构），卸载时才中止。
//   5. 目标会话：target.sessionId 优先（聊天图片/文档预览都带）；缺省读官方
//      persist key localStorage["dsh.sessions.current"]（{sessionId}）。跨会话
//      添加后 uiWorkspace.openSession(id) 导航过去让附件可见。
//   6. 类型白名单 = 官方附件受理面 png/jpeg/webp/gif；其余行禁用。
//
// 改本文件后刷新页面即生效；新增/删除 client 半边才需重启宿主。
// 离线回归：node tests/client-regression.mjs。

window.__ModuleLoader__.load({
	id: "dsh-image-to-chat",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		const NS = "imageToChat";
		const STRINGS = {
			zh: {
				"menu.addToChat": "添加到对话框",
				"menu.added": "已添加到对话框",
				"menu.failed": "添加到对话框失败",
				"menu.failedSession": "找不到目标对话",
				"menu.failedRead": "读取图片失败",
				"menu.failedInsert": "输入框未收下附件，请稍后再试",
			},
			en: {
				"menu.addToChat": "Add to chat",
				"menu.added": "Added to chat",
				"menu.failed": "Could not add to chat",
				"menu.failedSession": "The target chat is unavailable",
				"menu.failedRead": "Could not read the image",
				"menu.failedInsert": "The composer did not accept the attachment; try again shortly",
			},
		};

		/** 官方附件服务受理面（packages/attachment …/types.ts 的 ImageMediaType）。 */
		const SUPPORTED = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
		const EXT_TYPE = {
			png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
			webp: "image/webp", gif: "image/gif",
		};
		const TYPE_EXT = {
			"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
		};
		/** 输入框忙碌相位（addAttachments 会拒绝的相位；contract/input.ts InputState.phase）。 */
		const BUSY_PHASES = new Set(["adjudicating", "submitting", "sending"]);
		/** 官方 ui-workspace 的当前会话 persist key（navigation.ts createSnapshotStore persist）。 */
		const CURRENT_KEY = "dsh.sessions.current";

		function mediaTypeOf(target) {
			if (target.mediaType && typeof target.mediaType === "string") return target.mediaType;
			const name = target.name || target.path || target.url || "";
			const clean = String(name).split(/[?#]/)[0];
			const ext = clean.slice(clean.lastIndexOf(".") + 1).toLowerCase();
			return EXT_TYPE[ext] || "";
		}

		function fileNameOf(target, mediaType) {
			const raw = target.name || (target.path || target.url || "").split(/[\\/]/).pop() || "";
			const clean = String(raw).split(/[?#]/)[0];
			if (clean && /\.[a-z0-9]+$/i.test(clean)) return clean;
			return (clean || "image") + "." + (TYPE_EXT[mediaType] || "png");
		}

		/** 当前打开的会话：官方 persist 面优先；读不到再沿会话组件的 React fiber
		 *  找 sessionId prop（官方 ChatView 等都带）。再没有就 undefined。 */
		function currentSessionId() {
			try {
				const raw = localStorage.getItem(CURRENT_KEY);
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed && typeof parsed.sessionId === "string" && parsed.sessionId) return parsed.sessionId;
				}
			} catch { /* persist 坏了走 DOM 兜底 */ }
			try {
				const anchors = document.querySelectorAll('[data-conversation-scroll], [class*="_sessionRow"]');
				for (const el of anchors) {
					const fk = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
					if (!fk) continue;
					let f = el[fk];
					for (let i = 0; f && i < 80; i++, f = f.return) {
						const p = f.memoizedProps;
						if (p && typeof p.sessionId === "string" && p.sessionId) return p.sessionId;
					}
				}
			} catch { /* DOM 兜底失败 = 无当前会话 */ }
			return undefined;
		}

		/** 解析目标会话的附件操作面；任何一环缺失 → undefined（行禁用）。 */
		function resolveSession(ctx, target) {
			try {
				const sessionId = target.sessionId || currentSessionId();
				if (!sessionId) return undefined;
				const sessions = ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : null);
				if (!sessions || typeof sessions.scope !== "function") return undefined;
				const binding = typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
				if (!binding) return undefined;
				const scope = sessions.scope(sessionId);
				if (!scope) return undefined;
				const conversation = typeof scope.get === "function" ? scope.get("conversation") : null;
				if (!conversation || typeof conversation.createDrafts !== "function"
					|| typeof conversation.releaseDraftAttachments !== "function"
					|| !conversation.input || typeof conversation.input.for !== "function") return undefined;
				const input = conversation.input.for(scope);
				if (!input || typeof input.addAttachments !== "function") return undefined;
				return { sessionId, binding, conversation, input };
			} catch {
				return undefined;
			}
		}

		function inputBusy(resolved) {
			try {
				const state = resolved.input.state;
				const snap = state && typeof state.getSnapshot === "function" ? state.getSnapshot() : null;
				return !!snap && BUSY_PHASES.has(snap.phase);
			} catch {
				return false;
			}
		}

		/** 读原始字节成 File：多路依次尝试，任一路成功即用。
		 *  顺序 = 工作区授权读取 → 图片自身 URL（data/blob 或浏览器可直取）
		 *  或桌面外链读图（跨域 http(s)）。任一路失败只记原因、继续下一路，
		 *  全部失败才抛出；signal 只挂插件级。 */
		async function readImageFile(ctx, target, mediaType, signal) {
			const name = fileNameOf(target, mediaType);
			const failures = [];
			const attempt = async (label, run) => {
				try {
					signal.throwIfAborted();
					const result = await run();
					if (result instanceof Uint8Array) {
						if (result.byteLength === 0) throw new Error("empty bytes");
						return new File([result], name, { type: mediaType });
					}
					if (result instanceof Blob) {
						if (result.size === 0) throw new Error("empty blob");
						return new File([result], name, { type: mediaType || result.type || "image/png" });
					}
					throw new Error("no bytes");
				} catch (error) {
					if (signal.aborted) throw error;
					failures.push(label + ": " + (error && error.message ? error.message : String(error)));
					return undefined;
				}
			};
			if (target.sessionId && target.path) {
				const remote = typeof ctx.get === "function" ? ctx.get("remote") : ctx.remote;
				const wf = remote && remote.workspaceFiles;
				if (wf && typeof wf.readBytes === "function") {
					const first = await attempt("workspace", async () => {
						const result = await wf.readBytes(target.sessionId, target.path, {}, signal);
						if (!result || !result.ok) {
							throw new Error(result && result.error && result.error.message ? result.error.message : "workspace read refused");
						}
						return new Uint8Array(result.value.data);
					});
					if (first !== undefined) return first;
				}
			}
			const url = new URL(target.url, document.baseURI);
			const desktop = window.dshDesktop?.fileActions;
			// 官方复制图片同款分流：跨域 http(s) 由主进程代取；同源/data/blob
			// 走渲染器读取；工作区读取失败也已在此兜底，不再直接放弃。
			if (typeof desktop?.readClipboardImage === "function"
				&& (url.protocol === "https:" || url.protocol === "http:")
				&& !url.username && !url.password && url.origin !== window.location.origin) {
				const bridged = await attempt("desktop", async () => {
					const content = await desktop.readClipboardImage(url.href);
					signal.throwIfAborted();
					return new Uint8Array(content.bytes);
				});
				if (bridged !== undefined) return bridged;
			}
			const fetched = await attempt("fetch", async () => {
				const response = await fetch(url.href, { signal, referrerPolicy: "no-referrer", credentials: "include" });
				if (!response.ok) throw new Error("HTTP " + response.status);
				return response.blob();
			});
			if (fetched !== undefined) return fetched;
			throw new Error(failures.join(" | ") || "no image source");
		}

		function apply(ctx) {
			// 插件级 lifetime：官方 select 先 dispose 再 run，resolve signal 点击时已
			// aborted —— run 内 IO 只能挂这个（卸载时中止）。
			const lifetime = new AbortController();
			ctx.effect(() => () => lifetime.abort(), "image-to-chat: lifetime");

			const t = ctx.locale.bind(NS);
			ctx.effect(() => {
				const offZh = ctx.locale.register(NS, "zh", STRINGS.zh);
				const offEn = ctx.locale.register(NS, "en", STRINGS.en);
				return () => { offZh(); offEn(); };
			}, "image-to-chat: dictionaries");

			// 加号图标：官方 ui-reference 的 addToChat 同款；导出面缺失就无图标降级。
			const PlusIcon = primitives && primitives.IconPlusOutlineRegular;
			if (typeof PlusIcon === "function") {
				ctx.slots.inject("contextMenu.icon", () =>
					ctx.slots.register({ name: "contextMenu.icon", key: "image-to-chat.add" }, PlusIcon));
			}

			const add = async (target) => {
				let stage = "menu.failedSession";
				try {
					lifetime.signal.throwIfAborted();
					const mediaType = mediaTypeOf(target);
					const resolved = resolveSession(ctx, target);
					if (!resolved) throw new Error("Session unavailable");
					stage = "menu.failedInsert";
					if (inputBusy(resolved)) throw new Error("Composer busy");
					stage = "menu.failedRead";
					const file = await readImageFile(ctx, target, mediaType, lifetime.signal);
					if (file.size === 0) throw new Error("Empty image");
					stage = "menu.failedInsert";
					lifetime.signal.throwIfAborted();
					let ordinary = true;
					try {
						const snap = resolved.binding.session.getSnapshot();
						ordinary = snap.subagent === null;
					} catch { /* 快照读不到按普通会话走 */ }
					const created = resolved.conversation.createDrafts(resolved.sessionId, [file], ordinary);
					try {
						lifetime.signal.throwIfAborted();
						if (!resolved.input.addAttachments(created.map((d) => d.id))) {
							throw new Error("The composer is busy");
						}
					} catch (error) {
						resolved.conversation.releaseDraftAttachments(created);
						throw error;
					}
					// 跨会话：导航过去让附件可见（官方 codex-subscription 同法）。
					try {
						if (resolved.sessionId !== currentSessionId()) {
							const workspace = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null;
							if (workspace && typeof workspace.openSession === "function") {
								workspace.openSession(resolved.sessionId);
							}
						}
					} catch { /* 导航失败不否定已入栏的附件 */ }
					ctx.contextMenus.notify(t("menu.added"), true);
					try { resolved.input.focus(); } catch { /* 无焦点也算成功 */ }
				} catch (error) {
					if (lifetime.signal.aborted) return;
					// Rejecting here would make MenuRegistry overwrite this toast.
					const detail = error && error.message ? error.message : String(error);
					console.warn("[dsh-image-to-chat] add failed at", stage, detail);
					ctx.contextMenus.notify(t("menu.failed") + "：" + t(stage) + "（" + detail + "）", false);
				}
			};

			ctx.effect(() => ctx.contextMenus.register({
				id: "image-to-chat.image",
				target: "image",
				order: 300,
				observe: () => [ctx.locale],
				resolve: (target) => {
					const mediaType = mediaTypeOf(target);
					const resolved = resolveSession(ctx, target);
					const disabled = !SUPPORTED.has(mediaType) || !resolved || inputBusy(resolved);
					return [{
						id: "addToChat",
						label: t("menu.addToChat"),
						...(typeof PlusIcon === "function" ? { icon: { key: "image-to-chat.add" } } : {}),
						separatorBefore: true,
						disabled,
						failureLabel: t("menu.failed"),
						run: () => add(target),
					}];
				},
			}), "image-to-chat: image menu");

			console.log("[dsh-image-to-chat] image menu row registered (order 300)");
		}

		exports.name = "dsh-image-to-chat";
		exports.inject = ["slots", "locale", "sessions", "contextMenus"];
		exports.apply = apply;
		return module.exports;
	},
});
