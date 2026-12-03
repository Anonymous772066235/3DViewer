# 视口 HUD canvas 化与截图：现状与已知问题

> 记录时间：2026-12-02 · 对应版本：`1.0.5.3`
> 本文是**内部技术记录**，说明当前实现的设计、踩过的坑、以及仍未解决的问题。

---

## 1. 为什么这样做

需求：截图要包含三维视口里的**所有元素**（角标、分隔线、比例尺、拾取标记、面板等），且与屏幕显示逐像素一致、**静默、无第三方库**。

调研结论（浏览器能力边界）：

| 方案 | 静默 | 像素级 | 结论 |
|---|---|---|---|
| 手绘 Canvas 2D（逐个复刻 CSS） | ✓ | ✗ | overflow/ellipsis/伪元素永远补不全，已放弃 |
| html2canvas | ✓ | ✗ | JS 模拟渲染，198KB，CSS 支持有限，已放弃 |
| SVG foreignObject | ✓ | 接近 | 浏览器重渲染 DOM，字体/样式需全量内联，非严格逐像素，已放弃 |
| getDisplayMedia + CropTarget | ✗ | ✓ | 每次弹授权框，用户明确否决 |
| **视口 UI 全部 canvas 化** | ✓ | ✓ | **当前方案** |

**最终选择**：视口覆盖层全部用 Canvas 2D 实时绘制到 `#hud` canvas；截图 = 合成 WebGL + HUD 两个 canvas。

---

## 2. 当前实现

### 2.1 结构

```
#view-area
├── #gl     WebGL 画布（数据）
├── #hud    Canvas 2D（所有覆盖层，z-index 50，pointer-events:none）
└── 其它 DOM 覆盖层（opacity:0，仅保留交互命中）
```

- CSS：`style.css` 的 `#view-area.hud-mode > :not(#gl):not(#hud):not(#seg-overlay) { filter:opacity(0) !important }`
  ——不能用 `opacity:0`，否则通用绘制器读到的透明度也是 0。
- `#seg-overlay` 豁免隐藏（裁剪框必须可见，HUD 不绘制它）
- `#sfbar` 为 `pointer-events:auto`（否则 `#sf-close` 点不到）

### 2.2 HUD 绘制内容（`js/app.js`）

绘制不再按元素硬编码样式。`drawHud()` 从 DOM/CSS 生成显示列表：

1. 通用元素绘制读取 computed style：背景色、`linear-gradient`、四边边框、圆角、`box-shadow`、`text-shadow`、字体/字距/对齐/换行/ellipsis、`overflow` 裁剪、伪元素 `::before`/`::after`。
2. 独立 2D canvas（`axis-cube` / `sf-hist`）直接 `drawImage`；滚动条从 `::-webkit-scrollbar` 计算颜色。
3. 按 z 序收集：`split-line` → 角标 → 比例尺/像素尺寸 → 两个 2D canvas → `.pick-mark` → 各面板。
4. CSS 是唯一事实源：改主题、改渐变、改间距只需改 CSS，HUD 自动跟随；布局属性（如角标居中）也必须写在 CSS 里。

### 2.3 快照缓存与增量重绘（关键设计）

- `App.prototype.hudSnap()` 每个元素/伪元素只读一次 `getComputedStyle` + `getBoundingClientRect`，结果进缓存；整帧复用，不再重复触发布局。
- `MutationObserver` 监听 `#view-area` 子树、根节点主题类、body 类；`ResizeObserver` 监听视口尺寸。普通 DOM 变化只失效**对应元素子树**的快照，不整帧清空；主题/视口尺寸才走 `invalidateHud()` 全量失效。
- 滚动与两个 2D canvas 的内容变化不改 DOM，走显式 `invalidateHud()`。
- 显示列表按 key + 签名差分；无变化跳过绘制，有变化只清理并重绘变化区域（含投影外扩）。
- 快照区分 `renderable`（布局可见，可继续遍历子树）与 `visible`（自身有可绘制内容）；`#pick-list` 这类纯布局容器不再把整棵子树跳过。
- 标签跟帧：`onAfterRender` 写完 `.pick-mark` 的 `left/top` 后调 `renderHudNow()`，先消费挂起的 mutation，再同步画 HUD，并取消待执行 rAF；不再落后一帧。
- 拾取窗 / 选点表拖动也走 `renderHudNow()`，局部失效后同帧跟手。
- `scheduleHud()` 只用于非跟帧事件的 rAF 合帧；不再负责失效。

### 2.4 截图

`App.prototype.screenshot()`：
```
renderFrame() → onAfterRender() → drawHud()
  → src = grabImage()（WebGL + 分隔线补色）
  → out.drawImage(src) + out.drawImage(hud)
  → toBlob → 下载 + 剪贴板
```
静默、无授权、零第三方库，截图范围固定为三维视口；foreignObject 回退已删除。

---

## 3. 踩过的坑（已修）

| 问题 | 根因 | 修复 |
|---|---|---|
| 拾取 P1 标签错位、左右视图标签不同 | 截图只调 renderFrame，标记由 onAfterRender 更新，不同帧 | 截图前显式调 onAfterRender |
| 标签在截图中消失 | html2canvas 不解析 CSS 变量 `var()` | 先内联，最终改 canvas 化 |
| 字体全变 | `getComputedStyle.getPropertyValue('font')` 返回空 | 改用长属性内联 |
| 文字溢出面板 | drawDom 不裁剪 overflow | 加 `clip()` + ellipsis + 换行 |
| 按钮字全没 | 按钮文字走自动换行被按钮高度裁掉 | BUTTON 特判：居中单行 |
| 拾取标记看不到点 | CSS `::after` 光晕/box-shadow 在 canvas 丢失 | 手绘 halo + 描边 + 投影 |
| 分隔线样式变了 | 误用侧栏色 `--divider-strong` 单色 | `createLinearGradient` 严格复刻 |
| 比例尺尺子不显示 | `.hud-bar` 无背景 + `border-top:0`，drawDom 双重跳过 | 特判画三段线 |
| 主题切换按钮配色滞后 | HUD 等到下一 dirty 帧才重绘 | 切主题时 scheduleHud |
| theme 连点卡顿 | renderProps 同步重建 DOM + 双次 HUD 绘制 | renderProps 延后 rAF |
| 拾取延迟 | drawHud 每帧同步全量重绘 | 改 dirty 帧 + 节流 |
| 拖动不跟手 | pointermove 同步 drawHud | 改 scheduleHud |
| 进度条不动 | setProgress 不触发 HUD | 补 scheduleHud |
| 裁剪框不可见 | seg-overlay 被 hud-mode 隐藏 | 豁免隐藏 |
| 状态栏拖动卡顿 | 每次 pointermove 重建 500 行日志 | 拖动期间跳过 |
| 导入报 `fromRecent is not defined` | 删变量时漏改日志引用 | 改 `logIsHistory` |
| HUD 全量读取布局卡顿 | 每个节点多次 `getComputedStyle`/rect | 快照缓存 + 显示列表差分，只刷变化区域 |
| CSS 改动要同步改 HUD 代码 | 分隔线/阴影/圆角/滚动条按元素硬编码 | 通用 computed-style 绘制器，CSS 单一事实源 |
| 并发进度互相覆盖 | `setProgress` 只有一个显示槽 | 按 key 登记多任务，汇总显示，完成只移除自己 |
| 标签拖影/跟不上相机 | HUD 排 rAF 晚一帧 + 每个标签移动都清空整帧快照 | `renderHudNow()` 同帧绘制 + 局部子树失效 |
| 拾取窗列表消失/错乱 | `#pick-list` 无自身绘制色，被判定不可见后整棵子树跳过 | 拆分 `renderable` 与 `visible`，布局容器继续遍历子节点 |

---

## 4. 已解决的两项绘制遗留

### 4.1 全量重绘 / 强制布局（已解决）
`drawHud()` 不再逐个节点反复读 `getComputedStyle` / `getBoundingClientRect`。每个元素和伪元素在失效周期内只读一次，结果进快照缓存；显示列表按 key 差分，无变化直接跳过，有变化只清并重绘变化区域。rAF 节流保留，但只负责合帧。

### 4.2 CSS 与 HUD 两份事实（已解决）
移除了按元素硬编码的颜色、渐变、阴影、圆角、滚动条分支。通用绘制器从 computed style 解析 `linear-gradient`、`box-shadow`、`text-shadow`、四边边框、圆角、伪元素与滚动条颜色；CSS 成为唯一事实源。布局属性（如角标居中）需写在 CSS 中，HUD 自动跟随。

## 5. 其它已知问题

### 5.1 截图只截三维视口（设计要求）
截图范围固定为 `#view-area`：包含 WebGL 数据与 HUD 覆盖层；顶栏、侧栏、状态栏以及 `body` 下的 `.modal` 一律不进图。这是明确需求，不是缺陷。

### 5.2 浏览器差异
Canvas 2D 的字体渲染/抗锯齿在不同浏览器/OS 下可能与 CSS 渲染有细微差异。当前主要在 Chromium 系验证。

---

## 6. 相关文件

| 文件 | 内容 |
|---|---|
| `js/app.js` | `drawHud` / `hudSnap` / `hudCollect` / `invalidateHud` / `scheduleHud` / `initHud` / `screenshot` / `grabImage` |
| `js/ui.js` | `uiFrameMarks`、各面板显隐、拾取窗/选点表拖动、setProgress |
| `js/render.js` | `drawAxisCube`（视角立方体 2D canvas） |
| `css/style.css` | `#hud` / `hud-mode` / 各覆盖层 z-index 与主题配色 |
| `CHANGELOG.md` | `1.0.5.3` 条目 |
