# dsh-image-to-chat

图片右键菜单加一行「添加到对话框」：把聊天消息 / 文档预览里的图片一键作为**图片附件**放进目标会话输入框的待发送附件栏，不自动发送、不动草稿文字。

## 行为

- 菜单行排在官方图片操作（复制图片 / 下载 / 另存为 / 在 Finder 中显示）之后，带分隔线与加号图标。
- 目标会话 = 右键目标携带的会话（聊天图片与预览都带）；缺省回退当前打开的会话。跨会话添加后自动导航到该会话。
- 字节读取优先走该会话授权的 `workspaceFiles.readBytes`，无 path 时回退同源 fetch。
- 仅 png / jpeg / webp / gif（官方附件受理面）可点；输入框忙碌或会话不可用时行禁用。
- 成功：官方 Toast「已添加到对话框」+ 输入框聚焦；失败：官方失败反馈，草稿附件零孤儿释放。

## 结构

- `lib/client.js` — 全部行为（client 半边，`contextMenus.register` image 族 order 300）。
- `lib/index.js` — host no-op 挂载行。
- `cordis.patch.yml` — bundle insert 行。
- `tests/client-regression.mjs` — 离线回归（vm 假环境跑真 factory，20 组断言）。

## 安装（desktop profile）

1. `~/.dsh/profiles/desktop/package.json`：dependencies 加 `"dsh-image-to-chat": "link:<本目录>"`，`dsh.profile.bundles` 追加 `"dsh-image-to-chat"`。
2. 在 profile 目录跑 `pnpm install`。
3. 重启 DSH（新增 client 半边）。

改 `lib/client.js` 后刷新页面即生效；回滚 = 移除依赖/bundles 行 + install + 重启。

## 测试

```bash
node tests/client-regression.mjs
```
