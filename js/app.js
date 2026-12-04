/* [L6·编排] app.js — 状态 / 图层 / 加载 / 输入分派 / 渲染循环
 * 依赖：全部下层（core / io / algo / render / ui）
 * 含：快捷键表（原 keys.js，L6 交互层）
 * 导出：MV.app
 */
/* L6 | 快捷键：一张表 + 单一入口
 *
 * 之前 F/W/N/P/Delete 写在 app.js 的 bindKeys 里，Esc 另有 4 处独立监听
 * （app / modal / 顶栏菜单 / 配色浮层），问题有三个：
 *   1. 新增一个键不知道该加在哪，容易两处都响应
 *   2. 只挡了 INPUT/SELECT/TEXTAREA，确认框打开时按 Delete 仍会删图层
 *   3. 帮助面板里只列了 4 条，实际有 9 条，能发现的不及一半
 *
 * 现在收敛到这里：
 *   - 捕获阶段统一拦截，命中后阻止事件继续传递，旧监听不会再跑
 *   - 守卫：输入框 / contenteditable / 确认框打开 / 按键重复
 *   - Esc 走「分层退出」栈，一次只退一层
 *   - 帮助面板按本表自动生成，避免文档与实现再次脱节
 */
(function (global)
{
    'use strict';

    var MV = global.MV = global.MV || {};

    function $(id)
    {
        return global.document.getElementById(id);
    }

    /* LOD 几何的 IndexedDB 缓存（原 lod_cache.js，唯一使用方为 applyLodCache）。
     * 导出：MV.lodCache.get(key) / put(key, lods) / clear() */
    var LOD_DB_NAME = 'viewer3d-lod';
    var LOD_STORE = 'lods';
    var lodDbPromise = null;

    function lodOpenDb()
    {
        if (lodDbPromise) { return lodDbPromise; }
        lodDbPromise = new Promise(function (resolve, reject)
        {
            if (!global.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
            var req = global.indexedDB.open(LOD_DB_NAME, 1);
            req.onupgradeneeded = function ()
            {
                var db = req.result;
                if (!db.objectStoreNames.contains(LOD_STORE))
                {
                    db.createObjectStore(LOD_STORE, { keyPath: 'key' });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error || new Error('IndexedDB open failed')); };
        });
        return lodDbPromise;
    }

    function lodCacheGet(key)
    {
        return lodOpenDb().then(function (db)
        {
            return new Promise(function (resolve)
            {
                try
                {
                    var tx = db.transaction(LOD_STORE, 'readonly');
                    var req = tx.objectStore(LOD_STORE).get(key);
                    req.onsuccess = function ()
                    {
                        var rec = req.result;
                        resolve(rec && rec.lods && rec.lods.length ? rec.lods : null);
                    };
                    req.onerror = function () { resolve(null); };
                }
                catch (e) { resolve(null); }
            });
        }).catch(function () { return null; });
    }

    function lodCachePut(key, lods)
    {
        if (!lods || !lods.length) { return Promise.resolve(false); }
        return lodOpenDb().then(function (db)
        {
            return new Promise(function (resolve)
            {
                try
                {
                    var tx = db.transaction(LOD_STORE, 'readwrite');
                    tx.objectStore(LOD_STORE).put({ key: key, lods: lods, ts: Date.now() });
                    tx.oncomplete = function () { resolve(true); };
                    tx.onerror = function () { resolve(false); };
                }
                catch (e) { resolve(false); }
            });
        }).catch(function () { return false; });
    }

    function lodCacheClear()
    {
        return lodOpenDb().then(function (db)
        {
            return new Promise(function (resolve)
            {
                try
                {
                    var tx = db.transaction(LOD_STORE, 'readwrite');
                    tx.objectStore(LOD_STORE).clear();
                    tx.oncomplete = function () { resolve(true); };
                    tx.onerror = function () { resolve(false); };
                }
                catch (e) { resolve(false); }
            });
        }).catch(function () { return false; });
    }

    MV.lodCache = { get: lodCacheGet, put: lodCachePut, clear: lodCacheClear };

    function app()
    {
        return MV.app;
    }

    function click(id)
    {
        var el = $(id);
        if (!el) { return false; }
        el.click();
        return true;
    }

    function visible(id)
    {
        var el = $(id);
        return !!el && !el.classList.contains('hidden');
    }

    /* 显示类开关：直接改图层字段，不依赖属性面板当前停在哪一栏 */
    function toggleFlag(a, flag, meshOnly)
    {
        var l = a.getSelected && a.getSelected();
        if (!l) { return; }
        if (meshOnly && l.data && l.data.kind !== 'mesh') { return; }

        l[flag] = !l[flag];

        if (MV.ui)
        {
            if (MV.ui.renderProps) { MV.ui.renderProps(); }
            if (MV.ui.renderTree) { MV.ui.renderTree(); }
        }
        a.markDirty();
    }

    function sideTab(name)
    {
        var t = global.document.querySelector(
            '#sidebar .panel-tabs .tab[data-tab="' + name + '"]');
        if (t) { t.click(); }
    }

    /* ==================== 键位表 ====================
     * k：组合键（字母小写，修饰键按 Ctrl/Alt/Shift 顺序）
     * g：帮助面板里的分组
     * 单键给高频且非破坏性的动作；破坏性动作加修饰键 */
    var KEYS = [
        { k: 'f', g: '视图', label: '适应视图', run: function (a) { a.fitAll(); } },
        { k: 'l', g: '视图', label: '锁定 / 解锁视角',
            run: function (a) { a.setUserViewLock(!a.userViewLocked); } },
        { k: '1', g: '视图', label: '单窗', run: function (a) { a.setSingleView(true); } },
        { k: '2', g: '视图', label: '双窗', run: function (a) { a.setSingleView(false); } },
        { k: '0', g: '视图', label: '视角回正', run: function () { click('btn-reset-view'); } },
        { k: 'Shift+v', g: '视图', label: '新增当前视角到清单',
            run: function (a)
            {
                var item = a.addCurrentView();
                if (global.MV.ui && global.MV.ui.setInfo)
                {
                    global.MV.ui.setInfo('已新增视角：' + item.name, true);
                }
            } },
        { k: '[', g: '视图', label: '分隔线左移 5%', run: function (a)
            { a.setSplitRatio(a.settings.splitRatio - 0.05); } },
        { k: ']', g: '视图', label: '分隔线右移 5%', run: function (a)
            { a.setSplitRatio(a.settings.splitRatio + 0.05); } },

        { k: 'w', g: '显示', label: '线框', run: function (a) { toggleFlag(a, 'showWire', true); } },
        { k: 'n', g: '显示', label: '法向', run: function (a)
            {
                var l = a.getSelected && a.getSelected();
                if (l && l.kind === 'points')
                {
                    /* 点云：无法向时弹参数框；已有法向时直接切换显示 */
                    if (!l.data || !l.data.normals)
                    {
                        if (global.MV.ui && global.MV.ui.showNormalsDialog)
                        {
                            global.MV.ui.showNormalsDialog(l);
                        }
                    }
                    else
                    {
                        l.showNormals = !l.showNormals;
                        if (global.MV.ui)
                        {
                            if (global.MV.ui.renderProps) { global.MV.ui.renderProps(); }
                            if (global.MV.ui.renderTree) { global.MV.ui.renderTree(); }
                        }
                        a.markDirty();
                    }
                    return;
                }
                toggleFlag(a, 'showNormals', true);
            } },
        { k: 'v', g: '显示', label: '顶点', run: function (a) { toggleFlag(a, 'showVerts', true); } },
        { k: 'b', g: '显示', label: '边界', run: function (a) { toggleFlag(a, 'showBoundary', true); } },
        { k: 'g', g: '显示', label: '地面网格', run: function () { click('opt-grid'); } },
        { k: 'a', g: '显示', label: '坐标轴', run: function () { click('opt-axes'); } },
        { k: 't', g: '显示', label: '深浅主题', run: function () { click('btn-theme'); } },

        { k: 'p', g: '模式', label: '拾取模式', run: function (a) { a.togglePickInfo(); } },
        { k: 'c', g: '模式', label: '裁剪模式', run: function () { click('btn-seg'); } },

        { k: 'o', g: '文件', label: '载入菜单', run: function () { click('btn-load'); } },
        { k: 's', g: '文件', label: '截图', run: function () { click('btn-shot'); } },
        { k: 'Shift+s', g: '文件', label: '导出菜单', run: function () { click('btn-export'); } },
        { k: 'F2', g: '图层', label: '重命名选中图层',
            run: function () { global.MV.ui.beginRenameSelected(); } },
        { k: 'Delete', g: '文件', label: '删除选中图层', run: function (a)
            { if (a.selectedId !== null) { a.removeLayer(a.selectedId); } } },
        { k: 'Shift+Delete', g: '文件', label: '清空全部图层', run: function () { click('btn-clear'); } },

        { k: 'Alt+1', g: '面板', label: '图层属性', run: function () { sideTab('props'); } },
        { k: 'Alt+2', g: '面板', label: '视图设置', run: function () { sideTab('view'); } },
        { k: 'Alt+3', g: '面板', label: '数据对齐', run: function () { sideTab('xform'); } },

        { k: '?', g: '帮助', label: '打开 / 关闭本说明', run: function () { toggleHelp(); } }
    ];

    /* ==================== Esc：分层退出 ====================
     * 一次只退一层，顺序：确认框 → 下拉菜单 → 浮层 → 帮助 → 载入中 →
     * 裁剪 → 拾取信息 → 设旋转中心 → 清空选中 */
    function escapeStack()
    {
        var a = app();

        if (visible('modal')) { click('modal-cancel'); return true; }
        if (visible('normdlg')) { click('norm-cancel'); return true; }
        if (visible('typedlg')) { click('type-cancel'); return true; }
        if (visible('memdlg')) { click('mem-cancel'); return true; }
        if (visible('errdlg')) { click('err-close'); return true; }
        if (visible('coldlg')) { click('col-cancel'); return true; }

        if (global.document.querySelector('.menu:not(.hidden)')) { global.document.body.click(); return true; }

        var pop = $('color-pop');
        if (pop && !pop.classList.contains('hidden'))
        {
            /* 浮层的关闭挂在 document 的 pointerdown 上，这里补一次同样的
             * 事件即可，避免为此单独导出一个 close() */
            var ev = ('PointerEvent' in global)
                ? new global.PointerEvent('pointerdown', { bubbles: true })
                : new global.MouseEvent('pointerdown', { bubbles: true });
            global.document.body.dispatchEvent(ev);
            return true;
        }

        if (visible('help')) { click('btn-help-close'); return true; }

        /* 配准中：Esc 先终止配准（比退出模式更紧急） */
        if (MV.ui && MV.ui.isIcpRunning && MV.ui.isIcpRunning())
        {
            MV.ui.cancelICP();
            return true;
        }

        if (a && a.loading) { a.cancelLoad(); return true; }

        if (MV.algo && MV.algo.currentMode && MV.algo.currentMode())
        {
            MV.algo.setMode(null);
            return true;
        }

        if (a && a.pickInfo) { a.setPickInfo(false); return true; }
        if (a && a.pickMode) { a.cancelPickCenter(); return true; }

        if (a && a.selectedId !== null)
        {
            a.selectedId = null;
            if (MV.ui) { MV.ui.refreshUI(); }
            return true;
        }

        return false;
    }

    /* ==================== 帮助面板 ==================== */
    function toggleHelp()
    {
        var el = $('help');
        if (!el) { return; }
        var willOpen = el.classList.contains('hidden');
        el.classList.toggle('hidden', !willOpen);
        if (willOpen) { renderHelp(); }
        if (global.MV.app && global.MV.app.scheduleHud) { global.MV.app.scheduleHud(); }
    }

    function renderHelp()
    {
        var box = $('keyhelp');
        if (!box) { return; }

        var groups = [];
        for (var i = 0; i < KEYS.length; i++)
        {
            if (groups.indexOf(KEYS[i].g) < 0) { groups.push(KEYS[i].g); }
        }

        var html = '';
        for (var g = 0; g < groups.length; g++)
        {
            html += '<div class="keyhelp-g">' + groups[g] + '</div><table class="keyhelp-t">';
            for (var j = 0; j < KEYS.length; j++)
            {
                if (KEYS[j].g !== groups[g]) { continue; }
                html += '<tr><td><kbd>' + KEYS[j].k + '</kbd></td><td>' +
                    KEYS[j].label + '</td></tr>';
            }
            html += '</table>';
        }

        html += '<div class="keyhelp-g">模式内（进入裁剪 / 拾取后生效）</div>' +
            '<table class="keyhelp-t">' +
            '<tr><td><kbd>Space</kbd></td><td>拾取取点</td></tr>' +
            '<tr><td><kbd>Enter</kbd></td><td>闭合多边形选区</td></tr>' +
            '<tr><td><kbd>Ctrl+Z</kbd></td><td>撤销上一步追加</td></tr>' +
            '</table>';

        html += '<div class="keyhelp-g">Esc</div><table class="keyhelp-t">' +
            '<tr><td><kbd>Esc</kbd></td><td>逐层退出：确认框 → 菜单 → 浮层 → 帮助 → ' +
            '裁剪 → 拾取 → 选中</td></tr></table>';

        html += '<p class="keyhelp-note">快捷键在图层属性面板里同样生效（勾选框 / 滑块 / 下拉框有焦点时也可直接按）；' +
            '仅在文本框中输入时暂停，以免打断打字。确认框打开时一律不响应。</p>';

        box.innerHTML = html;
    }

    /* ==================== 组合键与守卫 ==================== */
    function comboOf(e)
    {
        if (e.key === '?') { return '?'; }          /* Shift+/ 的语义就是问号 */

        var parts = [];
        if (e.ctrlKey || e.metaKey) { parts.push('Ctrl'); }
        if (e.altKey) { parts.push('Alt'); }
        if (e.shiftKey) { parts.push('Shift'); }

        var k = e.key;
        if (k === ' ') { k = 'Space'; }
        if (k.length === 1) { k = k.toLowerCase(); }
        parts.push(k);

        return parts.join('+');
    }

    /* 只把"正在打字"的输入框视为可编辑；复选/单选/滑块/下拉/按钮不算。
     * 否则点一下图层属性的 checkbox 或滑块后，P/W/N 等快捷键就全失效了。
     * 下拉框的字母 type-ahead 由 selectTypeahead() 单独判断是否让位。 */
    function inEditable(e)
    {
        var t = e.target;
        if (!t) { return false; }
        if (t.isContentEditable) { return true; }
        var tag = (t.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA') { return true; }
        if (tag === 'INPUT')
        {
            var type = (t.type || 'text').toLowerCase();
            /* 文本类输入才屏蔽；checkbox/radio/range/button/color 等不屏蔽 */
            return type === 'text' || type === 'number' || type === 'search' ||
                   type === 'email' || type === 'password' || type === 'url' ||
                   type === 'tel' || type === 'date' || type === 'datetime-local' ||
                   type === 'month' || type === 'week' || type === 'time';
        }
        return false;
    }

    /* SELECT 的字母 type-ahead 与快捷键共存：
     * 若按下的字母能匹配当前下拉里某个选项的首字母，交给浏览器做 type-ahead；
     * 否则（比如 P/W/N 在只有「A/B/S」的槽位下拉里）照常触发快捷键。
     * 这样既保留下拉的键盘选择，又不在属性面板里丢快捷键。 */
    function selectTypeahead(e)
    {
        var t = e.target;
        if (!t || (t.tagName || '').toUpperCase() !== 'SELECT') { return false; }
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) { return false; }
        if (!e.key || e.key.length !== 1 || !/[a-z0-9]/i.test(e.key)) { return false; }
        var ch = e.key.toLowerCase();
        var opts = t.options || [];
        for (var i = 0; i < opts.length; i++)
        {
            /* 选项文本可能是「左侧 (A)」——首字母是中文，但 value 是 A；
             * text 里的括号字母也应算 type-ahead 候选。 */
            var text = (opts[i].text || '').toLowerCase();
            var val = (opts[i].value || '').toLowerCase();
            if (val.charAt(0) === ch || text.charAt(0) === ch ||
                /\([^)]*\)/.test(text) && text.replace(/^.*\(|\).*$/g, '').charAt(0) === ch)
            { return true; }
        }
        return false;
    }

    function onKeydown(e)
    {
        var combo = comboOf(e);

        if (combo === 'Escape')
        {
            if (escapeStack())
            {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
            return;
        }

        /* 按住不放不重复触发；确认框打开时快捷键一律不响应 */
        if (e.repeat) { return; }
        if (visible('modal') || visible('normdlg') || visible('typedlg') ||
            visible('memdlg') || visible('errdlg') || visible('coldlg')) { return; }
        if (selectTypeahead(e)) { return; }   /* 下拉能用这个字母跳选项 → 让它自己处理 */
        if (inEditable(e)) { return; }

        for (var i = 0; i < KEYS.length; i++)
        {
            if (KEYS[i].k !== combo) { continue; }

            var a = app();
            if (!a) { return; }

            e.preventDefault();
            e.stopImmediatePropagation();

            try
            {
                KEYS[i].run(a);
            }
            catch (err)
            {
                if (global.console) { global.console.warn('[快捷键] ' + KEYS[i].label, err); }
            }
            return;
        }
    }

    function init()
    {
        if (init.done) { return; }
        init.done = true;

        /* 捕获阶段先手：命中后旧监听（window/document 上的）不会再收到事件 */
        global.addEventListener('keydown', onKeydown, true);

        var open = $('btn-help');
        if (open) { open.addEventListener('click', toggleHelp); }

        var close = $('btn-help-close');
        if (close)
        {
            close.addEventListener('click', function ()
            {
                var el = $('help');
                if (el) { el.classList.add('hidden'); }
            });
        }
    }

    MV.keys = {
        init: init,
        keys: KEYS,
        escape: escapeStack,
        toggleHelp: toggleHelp
    };
})(window);

(function (global)
{
    'use strict';

    global.MV = global.MV || {};

    var B = null;
    var Math3 = null;

    // 未捕获的脚本错误直接显示在状态栏，便于本地排查
    global.addEventListener('error', function (e)
    {
        var el = document.getElementById('st-info');
        if (el && e && e.message)
        {
            var where = ((e.filename || '').split('/').pop()) + ':' + (e.lineno || '?');
            el.textContent = 'JS 错误: ' + e.message + ' @ ' + where;

            // 状态栏会被 debug 文本反复覆盖，错误必须另打一份到 console 才能追溯
            if (global.console && global.console.error)
            {
                global.console.error('JSERR @ ' + where + ' -> ' + e.message);
            }
        }
    });

    /* 自动赋色：按槽位分组，**深 / 浅两套**。
     *
     * 改动三条：
     *   1. 6 色并且刻意拉开色相 —— 原来是 4 个同色系的蓝（200°~215°），
     *      第 5 个图层就开始撞色，而人眼对同色系内的细微差别几乎不敏感；
     *   2. 浅色一套整体压深 15%：折中方案，色相与索引不变，切主题时跳变明显小于
     *      旧方案的 20~30%；代价是白底对比度从 3.2~6.7 降到 2.0~4.1，仍可辨认；
     *   3. 选色由 `pickColor()` 按当前主题取，切主题时 `recolorLayers()` 会把
     *      "没被手动改过色"的图层换到另一套的同索引位置。 */
    var PALETTE = {
        dark: {
            A: ['#4da3ff', '#2eccb5', '#9b8cff', '#4dc9ff', '#6f8dff', '#38b6d6'],
            B: ['#ffb347', '#ff7a5c', '#ffd166', '#f4956b', '#ffa07a', '#e8b04b'],
            S: ['#8fd694', '#a9d46e', '#5fd0a8', '#7ed957', '#b7d95c', '#57c98b']
        },
        light: {
            A: ['#418bd9', '#27ad9a', '#8477d9', '#41abd9', '#5e78d9', '#309bb6'],
            B: ['#d9983c', '#d9684e', '#d9b257', '#cf7f5b', '#d98868', '#c59640'],
            S: ['#7ab67e', '#90b45e', '#51b18f', '#6bb84a', '#9cb84e', '#4aab76']
        }
    };

    function paletteSet(light)
    {
        return light ? PALETTE.light : PALETTE.dark;
    }

    /* 在 hex 上做提亮 / 压暗（amt > 0 提亮，< 0 压暗） */
    function tintHex(hex, amt)
    {
        var rgb = global.MV.util.hexToRgb(hex);
        if (!rgb) { return hex; }

        var out = [0, 0, 0];
        for (var i = 0; i < 3; i++)
        {
            var c = rgb[i];
            out[i] = (amt >= 0) ? (c + (1 - c) * amt) : (c * (1 + amt));
        }
        return global.MV.util.rgbToHex(out);
    }

    /* 四个通道的标注色 —— **深浅两套主题使用同一组色值**，不随主题变。
     *
     * 选值依据（WCAG 对比度实测，面片色共 36 个，跨深浅两套色卡）：
     *
     *   通道   色值        对深底 #161b22   对浅底 #ffffff   离最近面片色
     *   顶点   #e713a7        4.16             4.16            52°
     *   边界   #e83068        4.16             4.16            28°
     *   法向   #0097a7        4.93             3.51             7°
     *   线框   中性反色       15.4 / 1.06        —              —
     *
     * 为什么标注色只能落在紫红 / 红两族：面片色占满了橙 11°~43°、绿 68°~174°、
     * 青蓝 185°~249°，色环上再没有别的空档。实测把「离面片 ≥26°」当硬约束时，
     * 只有 285°~345° 这一段有解，所以顶点与边界同族（差 24°），靠形态区分：
     * 顶点是圆点、边界是折线，且两者极少同时打开。
     *
     * 线框没有固定色值，因为它覆盖面积最大、必须画在**任意**面片上都可读：
     * 按面片亮度在近黑 / 近白之间二选一（与面片亮度差恒 > 0.35）。
     * 这条规则同样与主题无关 —— 同一张面片在深浅两套下得到同一条线色。
     *
     * 背面色仍随主题（#6b7078 / #7a828c）：它是面片，不是标注，要贴着背景。 */
    var MARK_WIRE = '#00e5ff';     /* 线框：荧光青（开线框时面片压暗 55%，线才跳得出来） */
    var MARK_VERT = '#ff3df2';     /* 顶点：高亮品红，离面片 54° */
    var MARK_BOUND = '#ff2d55';    /* 边界：高亮红，开放边 / 缺陷标记 */

    function applyDerivedColors(lay, hex, light)
    {
        /* 线框：固定纯黑，深浅主题、面片颜色都不影响。
         *
         * 为什么是"黑"而不是某个高亮色：线框是唯一会铺满整个模型的通道，
         * 必须压在任意槽位色上都看得见。实测对全部 36 个面片色取最小值 ——
         *   固定纯黑    3.14   ← 固定色里的最优
         *   固定近白    1.28
         *   高亮青 #00e5ff  1.04（画在同族亮蓝面上等于消失）
         *   高亮黄 #ffd400  1.01（画在橙色系面片上等于消失）
         * 也就是说：任何**彩色**线框都必然在某族面片上失效，只有中性黑能通吃。
         * 代价是浅色主题的暗面片上只有 3.1（以前按面片反色能做到 5.9），
         * 换来"切主题线框不换色"。 */
        var wire = MARK_WIRE;

        lay.wireColor = wire;
        lay.wireColorRgb = global.MV.util.hexToRgb(wire);

        lay.vertColor = MARK_VERT;
        lay.vertColorRgb = global.MV.util.hexToRgb(MARK_VERT);

        lay.boundaryColor = MARK_BOUND;
        lay.boundaryColorRgb = global.MV.util.hexToRgb(MARK_BOUND);

        /* 背面色：中性灰，避免与正面色抢眼。
         * 原来还留着一个 `backColor: '#b03a30'`（红）而 rgb 是灰 —— hex 与 rgb 不一致，
         * 渲染只用 rgb 所以没暴露，但任何人读 hex 都会拿到错的值。这里统一。 */
        lay.backColor = light ? '#7a828c' : '#6b7078';
        lay.backColorRgb = global.MV.util.hexToRgb(lay.backColor);
    }

    function App()
    {
        this.layers = [];
        this.nextId = 1;
        this.selectedId = null;
        this.selectedIds = new Set();  // 多选（Ctrl/Cmd+点击场景树）
        this.selectLayerAnchor = null; // Shift 范围选锚点
        this.vertexPreviewId = null;   // 选中 vertices 占位项时的源网格 id（未创建图层）
        this.pendingSlot = 'A';
        this.lastActiveView = -1;
        this.pickMode = false;
        this.pickInfo = false;
        this.pickPoints = [];

        this.settings = {
            /* 背景色必须在**构造期**就定下来：setTheme 是在 init() 之后调的，
             * 那时 canvas 已经按深色清过一次屏 —— 浅色模式下刷新会看到一帧暗色。
             * 规则与 <head> 里的内联脚本、以及 init 末尾恢复主题时完全一致：
             * 先看 URL ?theme=，再退回 localStorage（默认深色）。 */
            bg: (function ()
            {
                var light = false;
                try
                {
                    var qs = (global.location && global.location.search) || '';
                    if (qs.indexOf('theme=light') >= 0) { light = true; }
                    else if (qs.indexOf('theme=dark') < 0)
                    {
                        light = (global.localStorage.getItem('viewer3d.theme') === 'light');
                    }
                }
                catch (e) { /* 隐私模式：退回深色 */ }

                return light ? [0.933, 0.945, 0.961] : [0.078, 0.094, 0.129];
            })(),
            grid: false,          /* 地面网格默认关闭 */
            axes: true,
            ghost: true,
            ghostMode: 0,
            singleView: false,
        splitRatio: 0.5,          /* 双窗分隔比例（0 左、1 右，0.5 各半） */
            syncCam: true,
            lightFollow: true,
            lightAz: Math.PI * 0.25,
            lightEl: Math.PI * 0.20,
            lineWidth: 1.1,
            pointScale: 1.0
        };

        // 默认左右相机同步：两个视图共用同一个相机对象
        var CameraCtor = global.MV.math.OrbitCamera;
        var sharedCam = new CameraCtor();
        this.views = [
            { camera: sharedCam, slots: { A: true, B: false, S: true }, rect: { x: 0, y: 0, w: 1, h: 1 } },
            { camera: sharedCam, slots: { A: false, B: true, S: true }, rect: { x: 0, y: 0, w: 1, h: 1 } }
        ];

        this.canvas = null;
        this.renderer = null;
        this.dpr = 1;
        this.cssW = 1;
        this.cssH = 1;
        this.dirty = true;
        this.drag = null;
        this.paletteCursor = { A: 0, B: 0, S: 0 };
        this.propsByKey = {};
        this.lastStats = { triangles: 0, points: 0, draws: 0 };
        this.fps = 0;
        this.frameCount = 0;
        this.fpsStamp = 0;
        this.statStamp = 0;
        this.loading = false;
    }

    /* ---------------- 初始化 ---------------- */
    App.prototype.init = function ()
    {
        B = global.MV.math.BBox;
        Math3 = global.MV.math;

        this.canvas = document.getElementById('gl');
        this.renderer = new global.MV.Renderer(this.canvas);

        // 上下文丢失/恢复：丢失时提示；恢复后清空各层 GPU 资源，下一帧自动重新上传
        (function (self2)
        {
            self2.renderer.onContextEvent = function (kind)
            {
                if (kind === 'lost')
                {
                    global.MV.ui.setInfo('WebGL 上下文丢失（显存被系统回收），正在等待恢复…');
                    return;
                }

                for (var ci = 0; ci < self2.layers.length; ci++)
                {
                    self2.layers[ci].gpu = null;
                }
                self2.markDirty();
                global.MV.ui.setInfo('WebGL 上下文已恢复，正在重建显存资源');
            };
        })(this);
        /* `?mark=` 是给旧的 3D 十字拾取标记调"单臂长度"用的；
         * 拾取改成 DOM 标签后长度没有意义了，参数保留解析但不再生效。 */

        if (!this.renderer.init())
        {
            document.getElementById('st-info').textContent = this.renderer.error;
            document.getElementById('drop-hint').classList.add('hidden');
            return;
        }

        // 先解析 URL 参数，ui.init 才能按最终状态回填复选框
        var params = new global.URLSearchParams(global.location.search);

        // URL 参数集中解析：其它模块只读 MV.config，不再各自 new URLSearchParams
        global.MV.config = {
            demo: params.get('demo') || '',
            segapply: params.get('segapply') === '1',
            runOptimize: params.get('runoptimize') === '1',
            memlimit: parseFloat(params.get('memlimit')) || 0,
            memauto: params.get('memauto') || '',
            mempct: parseInt(params.get('mempct') || '50', 10) || 50,
            menu: params.get('menu') === '1',
            tab: params.get('tab') || '',
            mkverts: params.get('mkverts') === '1',
            preview: params.get('preview') === '1',
            clickverts: params.get('clickverts') === '1',
            selone: params.get('selone') === '1',
            dumpcv: params.get('dumpcv') === '1',
            scrollsf: params.get('scrollsf') === '1',
            pcm: params.has('pcm') ? parseInt(params.get('pcm'), 10) : -1,
            colors: params.get('colors') === '1',
            noconfirm: params.get('noconfirm') === '1',
            debug: params.get('debug') === '1',
            cull: params.get('cull') !== '0',

        /* 网格 LOD：参考 three.js LOD 的距离切换 + 3D Tiles 的屏幕空间误差。
         * ?lod=0 关闭；?lodpx=N 调整允许误差（像素，默认 12）。 */
            /* 默认全量几何 + 视锥/遮挡剔除，不做有损简化（避免错面/缝隙）。
             * ?lod=1 可显式开启旧的空间聚类 LOD 作为对照。 */
            lod: params.get('lod') === '1',
            lodPx: parseFloat(params.get('lodpx')) || 16,   // CSS 像素；渲染时乘 dpr
            pickgrid: params.get('pickgrid') === '1',       // 超大网格默认不预建拾取网格
            lodcache: params.get('lodcache') !== '0',       // ?lodcache=0 禁用 LOD 缓存

        /* 线框 / 顶点「按屏幕密度自动隐藏」。?density=0 关闭，
         * 用于对比或强制查看密集网格的全部边线。 */
        density: params.get('density') !== '0',

        /* 单层「显示端」点数上限。
         *
         * 46 万 + 36 万点的两份点云，双视图下每帧要画 165 万个点
         * （每个图层在主视图画一次、在对面的 ghost 再画一次）。
         * 点云是单次 drawArrays、无分块剔除，代价与点数线性相关，
         * 这就是配准期间帧率被拖住的主因。
         *
         * 抽稀只影响「画出来的点」，不碰 positions —— 拾取、配准、
         * 统计、导出仍用全量数据。1200px 视口本来也分辨不出 46 万个点。
         * ?ptcap=0 可关闭，?ptcap=N 可改。 */
        pointCap: (function () {
            var v = params.get('ptcap');
            if (v === null) { return 180000; }
            var n = parseInt(v, 10);
            return isFinite(n) && n >= 0 ? n : 180000;
        })()
        };
        var wireParam = params.get('wire');
        this.urlWire = wireParam === '1' || wireParam === '2';
        this.urlVerts = params.get('verts') === '1';
        this.urlFaces = params.get('faces') !== '0' && wireParam !== '2';
        this.urlNormals = params.get('normals') === '1';
        this.urlBoundary = params.get('boundary') === '1';
        this.urlMark = params.has('mark') ? (parseFloat(params.get('mark')) || 0) : 0;
        // 可选：显式限制载入数量（默认 0 = 不限制，全量载入）
        this.urlMaxTri = params.has('maxtri') ? (parseInt(params.get('maxtri'), 10) || Number.POSITIVE_INFINITY) : 0;
        this.urlMaxPts = params.has('maxpts') ? (parseInt(params.get('maxpts'), 10) || Number.POSITIVE_INFINITY) : 0;
        this.urlPointColor = params.has('pc') ? (parseInt(params.get('pc'), 10) || 0) : -1;
        this.urlSF = params.has('sf') ? (parseInt(params.get('sf'), 10) || 0) : 0;
        this.urlSfMin = params.has('sfmin') ? parseFloat(params.get('sfmin')) : null;
        this.urlSfMax = params.has('sfmax') ? parseFloat(params.get('sfmax')) : null;
        this.urlSfRamp = params.has('sframp') ? (parseInt(params.get('sframp'), 10) || 0) : 0;
        this.noConfirmColumns = params.get('noconfirm') === '1';
        this.urlShade = params.has('shade') ? (parseInt(params.get('shade'), 10) || 0) : -1;
        if (params.get('lf') === '0')
        {
            this.settings.lightFollow = false;
        }
        if (params.has('laz'))
        {
            this.settings.lightAz = (parseFloat(params.get('laz')) || 0) * Math.PI / 180;
        }
        if (params.has('lel'))
        {
            this.settings.lightEl = (parseFloat(params.get('lel')) || 0) * Math.PI / 180;
        }
        this.urlZoom = parseFloat(params.get('zoom') || '1') || 1;
        this.urlYaw = params.has('yaw') ? (parseFloat(params.get('yaw')) || 0) * Math.PI / 180 : null;
        this.urlPitch = params.has('pitch') ? (parseFloat(params.get('pitch')) || 0) * Math.PI / 180 : null;
        if (params.get('ghostsolid') === '1' || params.get('ghostmode') === '1')
        {
            this.settings.ghostMode = 1;
        }
        if (params.get('sync') === '1')
        {
            this.setSyncCamera(true);
        }
        // ?zoom= / ?target= 在载入完成后生效（fitAll 会重置距离，这里统一乘一次）
        // target=x,y,z 用于把镜头对准某个局部（配合 zoom 放大看细节）
        var urlTarget = null;
        if (params.has('target'))
        {
            var ta = (params.get('target') || '').split(',');
            if (ta.length >= 3)
            {
                var tv = [parseFloat(ta[0]), parseFloat(ta[1]), parseFloat(ta[2])];
                if (isFinite(tv[0]) && isFinite(tv[1]) && isFinite(tv[2]))
                {
                    urlTarget = tv;
                }
            }
        }
        if ((this.urlZoom && this.urlZoom !== 1) || urlTarget)
        {
            var camApplied = false;      // 双文件加载会触发多次 mv:loaded，只应用一次
            global.addEventListener('mv:loaded', function ()
            {
                if (camApplied)
                {
                    return;
                }
                camApplied = true;

                var cams = self.settings.syncCam
                    ? [self.views[0].camera]
                    : [self.views[0].camera, self.views[1].camera];
                for (var zi = 0; zi < cams.length; zi++)
                {
                    if (urlTarget)
                    {
                        cams[zi].target = [urlTarget[0], urlTarget[1], urlTarget[2]];
                    }
                    if (self.urlZoom && self.urlZoom !== 1)
                    {
                        cams[zi].distance *= self.urlZoom;
                    }
                }
                self.markDirty();
            });
        }

        // 自测 / 演示：?demo=pick 载入完成后自动做三次拾取（便于验证面板与距离/角度）
        if (params.get('demo') === 'pick')
        {
            global.addEventListener('mv:loaded', function ()
            {
                var r = self.canvas.getBoundingClientRect();
                var tries = [];
                for (var gy = 0; gy < 5; gy++)
                {
                    for (var gx = 0; gx < 5; gx++)
                    {
                        tries.push([0.26 + gx * 0.12, 0.30 + gy * 0.10]);
                    }
                }
                self.setPickInfo(true);
                for (var ti = 0; ti < tries.length && (self.pickPoints || []).length < 3; ti++)
                {
                    var fx = self.settings.singleView ? tries[ti][0] : (0.5 + tries[ti][0] * 0.5);
                    var x = r.left + r.width * fx;
                    var y = r.top + r.height * tries[ti][1];
                    if (self.rayPick(x, y))
                    {
                        self.addPickPoint(x, y);
                    }
                }
            });
        }

        this.debug = params.get('debug') === '1';

        global.MV.ui.init(this);

        // 单窗必须在 ui.init 之后设置：setSingleView 会调 ui.applyLayoutMode，之前调无效
        if (params.get('single') === '1')
        {
            this.setSingleView(true);
        }
        global.MV.ui.setInfo('就绪 — 支持 STL / OBJ / PLY / 点云文本');

        this.bindPointer();
        this.bindDrop();
        this.bindKeys();

        var self = this;

        // 尺寸变化由事件驱动，不再每帧轮询
        window.addEventListener('resize', function () { self.resize(); });

        // ResizeObserver 覆盖非窗口级变化：侧栏拖拽、单双窗切换、面板折叠等
        if (global.ResizeObserver)
        {
            this.sizeObserver = new global.ResizeObserver(function () { self.resize(); });
            this.sizeObserver.observe(this.canvas);
        }

        // 首次测量（此时可能尚未布局完成，ResizeObserver 首帧回调会再修正一次）
        this.resize();

        // 视口 HUD：覆盖层 canvas 化，截图即合成 WebGL+HUD
        if (this.initHud) { this.initHud(); this._hudReady = true; }

        // 左下角视角立方体：点击面切换视角
        this.cubeCanvas = document.getElementById('axis-cube');
        if (this.cubeCanvas)
        {
            // HEX_GEO 已拆到 gizmo.js，通过 MV.gizmoGeo 读取
            var geo = global.MV.gizmoGeo;
            this.cubeCanvas.title = geo
                ? ('视角器：' + geo.count + ' 个面 ' + JSON.stringify(geo.stat) +
                    '，箭头为 X/Y/Z 正方向')
                : '视角器：点击面切换视角，箭头为 X/Y/Z 正方向';
        }
        if (this.cubeCanvas)
        {
            this.cubeCanvas.addEventListener('click', function (ev)
            {
                if (self.notifyViewLocked('视角立方体')) { return; }
                self.hitAxisCube(ev);
            });
        this.cubeCanvas.addEventListener('mousemove', function (ev)
        {
            var cv = self.cubeCanvas;
            var r = cv.getBoundingClientRect();
            self.cubeHover = {
                x: (ev.clientX - r.left) * cv.width / Math.max(r.width, 1),
                y: (ev.clientY - r.top) * cv.height / Math.max(r.height, 1)
            };
            self.drawAxisCube();
            /* HUD 模式下真实 canvas 被隐藏，hover 高亮必须同步到 HUD */
            if (self.renderHudNow) { self.renderHudNow(); }
        });
        this.cubeCanvas.addEventListener('mouseleave', function ()
        {
            self.cubeHover = null;
            self.drawAxisCube();
            if (self.renderHudNow) { self.renderHudNow(); }
        });
        }

        this.tickBound = this.tick.bind(this);
        requestAnimationFrame(this.tickBound);

        // 支持 ?url=<文件地址>&slot=A|B|S 直接打开（需 http 服务；S=公共）
        // 第二个文件用 ?url2=&slot2=（双窗对比：左网格 / 右点云）
        // 必须串行：addFiles 内部共享进度与图层状态，并行会互相覆盖
        var selfU = this;
        var autoUrl = params.get('url');
        var autoUrl2 = params.get('url2');

        function pickSlot(v, dft)
        {
            var s2 = (v || dft).toUpperCase();
            return (s2 === 'A' || s2 === 'B' || s2 === 'S') ? s2 : dft;
        }

        if (autoUrl)
        {
            this.loadFromUrl(autoUrl, pickSlot(params.get('slot'), 'B')).then(function ()
            {
                if (autoUrl2)
                {
                    return selfU.loadFromUrl(autoUrl2, pickSlot(params.get('slot2'), 'A'));
                }
                return null;
            }).catch(function (e)
            {
                if (global.MV.ui && global.MV.ui.setInfo)
                {
                    global.MV.ui.setInfo('载入失败：' + (e && e.message ? e.message : e), false, 'fail');
                }
            });
        }
        else if (autoUrl2)
        {
            this.loadFromUrl(autoUrl2, pickSlot(params.get('slot2'), 'A')).catch(function () {});
        }
    };

    /* 载入历史点一条：
     *   url  —— 直接再取该地址
     *   path —— 由服务端 GET /file?path= 回读（浏览器自己读不了本地路径）
     *   disk —— 拿不到路径，只能提示重新选择 */
    App.prototype.openRecent = function (item)
    {
        if (!item) { return; }

        var slot = item.slot || 'A';

        // 标记本次载入来自历史：成功后只把原条目置顶，不再追加重复记录
        this._recentLoading = item;

        if (item.kind === 'url' && item.url)
        {
            this.loadFromUrl(item.url, slot, item.name);
            return;
        }

        if (item.kind === 'path' && item.path)
        {
            this.loadFromUrl('/file?path=' + encodeURIComponent(item.path), slot, item.name);
            return;
        }

        if (item.kind === 'handle' && item.handleId)
        {
            var self = this;
            global.MV.ui.setInfo('正在恢复「' + item.name + '」…');
            global.MV.ui.reopenHandle(item.handleId).then(function (file)
            {
                return self.addFiles([file], slot);
            }).then(null, function (err)
            {
                global.MV.ui.setInfo('无法恢复「' + item.name + '」：' + err.message +
                    '（文件可能已被移动或删除）');
            });
            return;
        }

        global.MV.ui.setInfo('「' + item.name +
            '」当初由本地选择载入，浏览器拿不到它的路径，请重新选择文件');
        this.pickFiles(slot);
    };

    App.prototype.loadFromUrl = async function (url, slot, nameHint)
    {
        global.MV.ui.setProgress(true, '下载 ' + url, 0, 'download');
        try
        {
            var tDl = global.MV.ui.nowMs();
            var file_dl = 0;
            var resp = await global.fetch(url, { cache: 'no-store' });
            if (!resp.ok)
            {
                throw new Error('HTTP ' + resp.status);
            }
            var buf = await resp.arrayBuffer();
            /* 下载耗时记在 File 上，载入的汇总日志会把它算进总时长 */
            file_dl = global.MV.ui.nowMs() - tDl;
            // /file?path=... 这类地址的末段没有文件名，允许调用方直接给
            var name = nameHint || decodeURIComponent((url.split('/').pop() || 'model').split('?')[0]);
            var file = new global.File([buf], name);
            file._downloadMs = file_dl;
            global.MV.ui.setProgress(false, '', undefined, 'download');

            // 记录完整访问地址（浏览器能拿到的最接近"绝对路径"的信息）
            try
            {
                file.sourceUrl = new global.URL(url, global.location.href).href;
            }
            catch (e)
            {
                file.sourceUrl = url;
            }

            await this.addFiles([file], slot);
        }
        catch (err)
        {
            global.MV.ui.setProgress(false, '', undefined, 'download');
            global.MV.ui.setProgress(false, '', undefined, 'load');
            global.MV.ui.setInfo('URL 载入失败: ' + err.message +
                '（file:// 下无法读取本地文件，请用 serve.bat 启动本地服务）', false, 'fail');
        }
    };

    /* ---------------- 尺寸 / 视图矩形 ---------------- */
    App.prototype.resize = function ()
    {
        var cw = this.canvas.clientWidth;
        var ch = this.canvas.clientHeight;
        var dpr = Math.min(global.devicePixelRatio || 1, 2);

        if (cw !== this.cssW || ch !== this.cssH || dpr !== this.dpr)
        {
            this.cssW = cw;
            this.cssH = ch;
            this.dpr = dpr;

            /* 重新分配 drawing buffer 会立刻清空画面。
             *
             * 上下文是 alpha:false，所以「清空」= 不透明黑。
             * ResizeObserver 的回调发生在 rAF 之后、合成之前 —— 若只把 dirty
             * 置位等下一帧再画，这一帧合成出去的就是那块还没绘制的黑缓冲。
             * 拖日志栏时回调连续触发，于是画面反复闪黑；
             * 深色主题本身就是黑的，所以这个 bug 一直只在浅色下显形。
             *
             * 这里改完尺寸立刻补画一帧，保证任何时刻被合成的都是已绘制的画面。 */
            this.canvas.width = Math.max(1, Math.round(cw * dpr));
            this.canvas.height = Math.max(1, Math.round(ch * dpr));
            this.dirty = true;

            this.updateRects();

            /* 视口宽度变了，分隔线也要跟着挪。
             * 拖侧栏 / 折叠面板都会走到这里（ResizeObserver 观察 canvas），
             * 但这条线原来只在 setSplitRatio 里写过位置 ——
             * 于是拖侧栏时画布已经跟上了，分隔线还停在旧像素处。 */
            this.syncSplitLine();

            if (this.renderer && this.renderer.ready)
            {
                this.renderFrame();
                this.dirty = false;
            }
            /* 视口尺寸变了 HUD 也要跟着重排（角标/比例尺/面板位置） */
            if (this.scheduleHud) { this.scheduleHud(); }
        }
    };

    App.prototype.updateRects = function ()
    {
        var dpr = this.dpr;
        var fullW = Math.max(1, Math.round(this.cssW * dpr));
        var fullH = Math.max(1, Math.round(this.cssH * dpr));

        if (this.settings.singleView)
        {
            this.views[0].rect = { x: 0, y: 0, w: fullW, h: fullH };
            this.views[1].rect = { x: 0, y: 0, w: 1, h: 1 };
            return;
        }

        var gap = 2;
        var ratio = this.settings.splitRatio;
        if (!(ratio > 0 && ratio < 1)) { ratio = 0.5; }

        var left = Math.max(1, (this.cssW - gap) * ratio);

        this.views[0].rect = { x: 0, y: 0, w: Math.round(left * dpr), h: fullH };
        this.views[1].rect = {
            x: Math.round((left + gap) * dpr),
            y: 0,
            w: Math.max(1, Math.round((this.cssW - gap - left) * dpr)),
            h: fullH
        };
    };

    /* ---------------- 图层管理 ---------------- */
    /* 取下一个自动色。返回 { hex, idx }：
     * idx 要记在图层上 —— 切主题时靠它在另一套色卡里找到"同一个位置"的颜色
     * （否则深色下第 3 个图层是紫的，切到浅色会变成别的色相，用户会以为数据变了）。 */
    App.prototype.pickColor = function (slot)
    {
        var set = paletteSet(this.settings.themeLight);
        var list = set[slot] || set.S;

        var idx = this.paletteCursor[slot] % list.length;
        this.paletteCursor[slot] = (this.paletteCursor[slot] + 1) % list.length;

        return { hex: list[idx], idx: idx };
    };

    /* 切主题后重算「自动色」图层：主色换到另一套色卡的同索引位置，派生色一并对齐。
     * 用户手动改过任何一项颜色的图层（autoColor=false）整层跳过 —— 不去覆盖他的选择。 */
    App.prototype.recolorLayers = function ()
    {
        var set = paletteSet(this.settings.themeLight);
        var light = !!this.settings.themeLight;
        var changed = 0;

        for (var i = 0; i < this.layers.length; i++)
        {
            var L = this.layers[i];
            if (!L || L.autoColor === false) { continue; }

            var list = set[L.slot] || set.S;
            var idx = (L.autoIdx || 0) % list.length;
            var hex = list[idx];

            L.color = hex;
            L.colorRgb = global.MV.util.hexToRgb(hex);

            applyDerivedColors(L, hex, light);
            changed++;
        }

        if (changed)
        {
            this.markDirty();
            if (global.MV.ui && global.MV.ui.renderTree) { global.MV.ui.renderTree(); }
        }
    };

    // 同一文件的多个图层之间双向联动的显示属性
    var LINK_KEYS = [
        /* autoColor / autoIdx 也要联动：同一文件在 A/B 两侧必须保持同色，
         * 否则"两侧表现一致"这条设计就破了 */
        'autoColor', 'autoIdx',
        'color', 'colorRgb', 'backColor', 'backColorRgb',
        'wireColor', 'wireColorRgb', 'vertColor', 'vertColorRgb',
        'boundaryColor', 'boundaryColorRgb',
        'opacity', 'pointSize', 'pointColorMode', 'sfIndex', 'sfMin', 'sfMax', 'sfRamp',
        'shadeMode', 'showFaces', 'showWire', 'showVerts', 'showBoundary', 'showNormals', 'normalLen'
    ];


    /* 把网格的唯一顶点抽成一个独立点云图层（挂在源网格下）
     * 用位置量化去重（Q=1e4，0.1 μm），与焊接判重规则一致 */

    /* 选中「vertices」占位项：只显示信息，不创建图层 */
    App.prototype.previewVertices = function (meshId)
    {
        this.vertexPreviewId = meshId;
        this.selectedId = meshId;        // 保持选中：树里 mesh 仍高亮、vertices 仍显示

        global.MV.ui.renderTree();

        // 直接填充顶点信息区（不依赖 renderProps 的分支判断）
        if (global.MV.ui.showVertexInfo)
        {
            global.MV.ui.showVertexInfo(this.getSelected());
        }
    };

    /* 退掉顶点预览（选中别的图层时调用） */
    App.prototype.clearVertexPreview = function ()
    {
        if (this.vertexPreviewId !== null && this.vertexPreviewId !== undefined)
        {
            this.vertexPreviewId = null;
        }
    };


    /* 顶点云统一外观：青色 + 小点径，便于与源网格区分 */
    App.prototype.applyVertexCloudStyle = function (lay)
    {
        /* 青色在深底上很跳，在白底上偏亮（对比度约 2.2:1）——浅色主题压深一档 */
        var hex = this.settings.themeLight ? '#0e8a9c' : '#22d3ee';
        lay.color = hex;
        lay.colorRgb = global.MV.util.hexToRgb(hex);
        lay.pointSize = 2;
        lay.opacity = 1;
        lay.pointColorMode = 0;
    };

    App.prototype.extractVertices = function (targetSlot)
    {
        // 兼容「顶点预览态」：此时 selectedId 为 null，退回用 vertexPreviewId
        var src = this.getSelected();
        if (!src && this.vertexPreviewId != null)
        {
            for (var vi = 0; vi < this.layers.length; vi++)
            {
                if (this.layers[vi].id === this.vertexPreviewId) { src = this.layers[vi]; break; }
            }
        }

        if (!src || src.kind !== 'mesh' || !src.data || !src.data.positions)
        {
            global.MV.ui.setInfo('请先在场景树里选中一个网格图层');
            return;
        }

        // 快路径：STL 焊接时 render 已经算好唯一顶点集，直接拿来用（不重算）
        var cached = (src.data && src.data.uniqVerts) || (src.gpu && src.gpu.uniqVerts);
        if (cached && cached.length)
        {
            var cn = cached.length / 3;
            var cbb = src.data && src.data.bbox ? src.data.bbox : null;
            var cdata = {
                kind: 'points',
                positions: cached,
                count: cn,
                vertCount: cn,
                normals: null,
                colors: null,
                tags: null,
                scalars: [],
                bbox: cbb,
                format: 'vertices',
                truncated: false,
                totalSource: cn,
                note: ''
            };
            var slotOut = targetSlot || src.slot;
            var clayer = this.createLayer('vertices', slotOut, cdata,
                'verts:' + src.id + ':' + cn + ':' + slotOut);
            clayer.parentId = src.id;
            clayer.visible = true;
            this.applyVertexCloudStyle(clayer);
            this.layers.push(clayer);
            this.selectedId = clayer.id;
            if (this.renderer) { this.renderer.uploadLayer(clayer); }   // 新图层必须上传，否则绘制列表跳过
            this.markDirty();
            // 目标分组若折叠着，先展开，否则新图层看不见
            if (global.MV.ui.expandSlot) { global.MV.ui.expandSlot(slotOut); }
            global.MV.ui.refreshUI();
            global.MV.ui.setInfo('已把 ' + cn + ' 个顶点拷成点云（复用焊接结果，无需重算）');
            return;
        }

        /* 优先用规范化顶点表（索引格式 = 解析器顶点表；STL = 焊接结果），
         * 避免把索引格式的顶点表当成 soup 重复展开。 */
        var pos = src.data.uniqVerts || src.data.positions;
        var nSrc = Math.floor(pos.length / 3);
        var map = new Map();
        var out = new Float32Array(pos.length);
        var n = 0;
        var Q = 1e4;

        var minX = Infinity, minY = Infinity, minZ = Infinity;
        var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

        for (var v = 0; v < nSrc; v++)
        {
            var o = v * 3;
            var x = pos[o], y = pos[o + 1], z = pos[o + 2];
            var key = Math.round(x * Q) + ',' + Math.round(y * Q) + ',' + Math.round(z * Q);
            if (map.has(key))
            {
                continue;
            }
            map.set(key, n);
            out[n * 3] = x;
            out[n * 3 + 1] = y;
            out[n * 3 + 2] = z;
            n++;

            if (x < minX) { minX = x; }
            if (y < minY) { minY = y; }
            if (z < minZ) { minZ = z; }
            if (x > maxX) { maxX = x; }
            if (y > maxY) { maxY = y; }
            if (z > maxZ) { maxZ = z; }
        }

        if (n === 0)
        {
            global.MV.ui.setInfo('该网格没有可提取的顶点');
            return;
        }

        var data = {
            kind: 'points',
            positions: out.subarray(0, n * 3),
            count: n,
            vertCount: n,
            normals: null,
            colors: null,
            tags: null,
            scalars: [],
            bbox: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
            format: 'vertices',
            truncated: false,
            totalSource: n,
            note: ''
        };

        var slotOut = targetSlot || src.slot;
        var lay = this.createLayer('vertices', slotOut, data,
            'verts:' + src.id + ':' + n + ':' + slotOut);
        lay.parentId = src.id;
        lay.visible = true;
        this.applyVertexCloudStyle(lay);
        this.layers.push(lay);
        this.selectedId = lay.id;
        if (this.renderer) { this.renderer.uploadLayer(lay); }          // 同上
        this.markDirty();

        if (global.MV.ui.expandSlot) { global.MV.ui.expandSlot(slotOut); }
        global.MV.ui.refreshUI();
        global.MV.ui.setInfo('已把 ' + n + ' 个顶点拷成点云图层（挂在 ' + src.name + ' 下）');
    };

    /* 导入预处理：analyzeMesh / buildIndexed / buildSpaceChunks / 索引自检
     * 串行依赖链一次在 Worker 里做完。结果挂回 data，createLayer / uploadLayer
     * 读到现成字段就跳过各自的同步计算。
     * Worker 不可用（file://）时返回 false，走原来的同步路径。 */
    var preprocessWorker = null;
    var preprocessReqId = 0;
    var preprocessPending = Object.create(null);
    var normalsPending = Object.create(null);
    var normalsReqId = 0;

    /* 点云法向计算：http 下走 worker_io.js（带进度），file:// 回退主线程同步。
     * 返回 Promise<Float32Array|null>。 */
    App.prototype.computePointNormalsAsync = function (positions, count, opts, onProgress)
    {
        var o = opts || {};
        /* Worker 的 onProgress 通过消息回传，不能传函数（不可结构化克隆） */
        var wOpts = { k: o.k, radius: o.radius, viewDir: o.viewDir };
        var W = canUseWorker() ? getPreprocessWorker() : null;
        if (!W || !global.MV.icp || !global.MV.icp.computePointNormals)
        {
            /* file:// 回退：分帧计算，每批让出主线程，进度条可实时刷新、界面不冻结 */
            return new Promise(function (resolve)
            {
                global.MV.icp.computePointNormalsChunked(
                    positions, count, wOpts, onProgress, function (local)
                    {
                        resolve(local || null);
                    });
            });
        }
        var id = ++normalsReqId;
        return new Promise(function (resolve)
        {
            normalsPending[id] = { done: resolve, onProgress: onProgress };
            try
            {
                /* 传副本：transfer 原始 buffer 会清空主线程 d.positions */
                var copy = new Float32Array(positions);
                W.postMessage({ id: id, cmd: 'pointNormals',
                    positions: copy, count: count, opts: wOpts }, [copy.buffer]);
            }
            catch (e)
            {
                delete normalsPending[id];
                global.MV.icp.computePointNormalsChunked(
                    positions, count, wOpts, onProgress, function (local2)
                    {
                        resolve(local2 || null);
                    });
            }
        });
    };

    /* file:// 下 new Worker 会跨域抛错，不能只看构造器是否存在。 */
    function canUseWorker()
    {
        return /^https?:$/.test(global.location.protocol) && !!global.Worker;
    }

    function getPreprocessWorker()
    {
        if (preprocessWorker || !canUseWorker()) { return preprocessWorker; }
        try
        {
            var v = (global.MV.config && global.MV.config.version) || '';
            preprocessWorker = new global.Worker('js/worker_io.js' + (v ? '?v=' + v : ''));
            preprocessWorker.onmessage = function (ev)
            {
                var m = ev.data;
                /* parse 命令的进度 / 结果走独立 pending 表 */
                if (m && m.cmd && parsePending[m.id])
                {
                    var pp = parsePending[m.id];
                    if (m.cmd === 'progress')
                    {
                        if (pp.onProgress) { pp.onProgress(m.frac, m.text); }
                        return;
                    }
                    delete parsePending[m.id];
                    pp.done(m);
                    return;
                }
                /* 点云法向：进度 / 结果走独立 pending 表 */
                if (m && normalsPending[m.id])
                {
                    var np = normalsPending[m.id];
                    if (m.cmd === 'progress')
                    {
                        if (np.onProgress) { np.onProgress(m.frac, m.text); }
                        return;
                    }
                    delete normalsPending[m.id];
                    if (m.cmd === 'pointNormals' && m.normals) { np.done(m.normals); }
                    else { np.done(null); }
                    return;
                }
                var resolve = preprocessPending[m.id];
                delete preprocessPending[m.id];
                if (!resolve) { return; }
                resolve({
                    vertCount: m.vertCount, bbox: m.bbox,
                    uniqVerts: m.uniqVerts, remap: m.remap,
                    verts: m.verts, idx: m.idx, vcount: m.vcount,
                    chunks: m.chunks, lods: m.lods, orderedIdx: m.orderedIdx,
                    idxOk: m.idxOk, badIdx: m.badIdx
                });
            };
            preprocessWorker.onerror = function ()
            {
                /* 让所有等待中的请求 reject，调用方回退同步 */
                for (var k in preprocessPending)
                {
                    preprocessPending[k](null);
                }
                preprocessPending = Object.create(null);
                for (var nk in normalsPending)
                {
                    normalsPending[nk].done(null);
                }
                normalsPending = Object.create(null);
                /* parse 也要结掉，否则导入进度条永远停留（Promise 永不 settle） */
                for (var pk in parsePending)
                {
                    var pp2 = parsePending[pk];
                    if (pp2.done) { pp2.done(null); }
                }
                parsePending = Object.create(null);
                try { preprocessWorker.terminate(); } catch (e) { /* ignore */ }
                preprocessWorker = null;
            };
        }
        catch (e)
        {
            preprocessWorker = null;
        }
        return preprocessWorker;
    }

    var parsePending = Object.create(null);

    /* LOD 缓存：同一文件第二次打开不再重复跑聚类简化。
     * 缓存键含文件名/大小/修改时间/算法版本，源数据变了自动失效。 */
    App.prototype.applyLodCache = async function (data, file)
    {
        if (!data || data.kind !== 'mesh' || !data.preLods ||
            !global.MV.lodCache || (global.MV.config && global.MV.config.lodcache === false))
        {
            return;
        }
        var key = 'lod-v1|' + file.name + '|' + file.size + '|' + (file.lastModified || 0);
        var cached = await global.MV.lodCache.get(key);
        if (cached && cached.length === data.preLods.length)
        {
            data.preLods = cached;
            data.lodCacheHit = true;
        }
        else
        {
            await global.MV.lodCache.put(key, data.preLods);
            data.lodCacheHit = false;
        }
    };

    /* 完整导入（解析 + 预处理）在 Worker 内一次完成。
     * 主线程只负责：发 File、显示进度、收结果。
     * file:// 下 Worker 不可用 → 回退原来的 MV.loaders.loadFile。 */
    App.prototype.parseInWorker = function (file, opts, onProgress)
    {
        var W = getPreprocessWorker && getPreprocessWorker();
        if (!W) { return Promise.resolve(null); }   // 回退标记

        return new Promise(function (resolve)
        {
            var id = 'parse_' + (++preprocessReqId);
            parsePending[id] = { done: resolve, onProgress: onProgress };
            var v = (global.MV.config && global.MV.config.version) || '';
            /* opts.format 是解析完成后才有的，URL/拖放导入时为 undefined；
             * 直接按扩展名判 STL，避免焊接标志漏传。OBJ/PLY/OFF/glTF 本来就有索引。 */
            var weld = !!(opts && opts.format && String(opts.format).indexOf('STL') === 0) ||
                /\.stl$/i.test((file && file.name) || '');
            try
            {
                W.postMessage({
                    id: id, cmd: 'parse', file: file, opts: opts, weld: weld
                });
            }
            catch (e)
            {
                delete parsePending[id];
                resolve(null);
            }
        }).then(function (m)
        {
            if (!m || m.cmd === 'cancelled') { return null; }
            if (m.cmd === 'error') { throw new Error(m.message || '解析失败'); }
            return m.data || null;
        });
    };

    App.prototype.preprocessMesh = function (data)
    {
        /* 旧 worker 解析路径可能留下 uniqVerts=角点、vertCount=唯一顶点的坏组合；
         * 三者不一致时必须重做焊接，不能只看字段是否存在。 */
        var uv = data && data.uniqVerts;
        var uvOk = !!uv && data.vertCount != null &&
            uv.length === data.vertCount * 3 && !!data.remap;
        if (!data || data.kind !== 'mesh' || !data.positions || uvOk)
        {
            return Promise.resolve(false);
        }
        /* 索引格式的 positions 是顶点表，不是 soup，面数必须取 data.count。 */
        var tri = data.count || Math.floor(data.positions.length / 9);
        if (!tri) { return Promise.resolve(false); }

        /* 索引化格式（OBJ/PLY/OFF/glTF）：顶点表+索引已表达拓扑，保留原样不焊接 */
        if (data.indexed && data.indices && data.vertCount)
        {
            /* file:// 回退也能分块：buildSpaceChunks 已上移到双环境共享作用域。 */
            var ix = { verts: data.positions, idx: data.indices, vcount: data.vertCount };
            var topo = global.MV.topology || {};
            var sc = topo.buildSpaceChunks ? topo.buildSpaceChunks(ix, tri)
                : { chunks: null, bbox: data.bbox, n: 1, idx: data.indices };
            var lods = (topo.buildClusterLods && sc.chunks)
                ? topo.buildClusterLods(ix, tri, sc.bbox, sc.n, sc.chunks)
                : null;
            return Promise.resolve({
                vertCount: data.vertCount, bbox: data.bbox,
                uniqVerts: data.positions, remap: data.indices,
                verts: data.positions, idx: data.indices, vcount: data.vertCount,
                chunks: sc.chunks, lods: lods,
                orderedIdx: sc.idx,
                idxOk: true, badIdx: 0
            }).then(function (r)
            {
                data.vertCount = r.vertCount;
                data.uniqVerts = r.uniqVerts;
                data.remap = r.remap;
                data.preChunks = r.chunks;
                data.preLods = r.lods;
                data.preOrderedIdx = r.orderedIdx;
                data.preIdxOk = true;
                data.preBadIdx = 0;
                return true;
            });
        }

        if (tri < 1000) { return Promise.resolve(false); }   // soup 小网格不值得开 Worker

        var W = getPreprocessWorker();
        if (!W) { return Promise.resolve(false); }

        return new Promise(function (resolve)
        {
            var id = ++preprocessReqId;
            preprocessPending[id] = resolve;
            /* 发副本：transfer 后主线程的 data.positions 不能失效（渲染要用） */
            var copy = new Float32Array(data.positions);
            try
            {
                W.postMessage({
                    id: id, positions: copy,
                    weld: (data.format || '').indexOf('STL') === 0   // 只有 STL 非索引
                }, [copy.buffer]);
            }
            catch (e)
            {
                delete preprocessPending[id];
                resolve(false);
            }
        }).then(function (r)
        {
            if (!r) { return false; }
            data.vertCount = r.vertCount;
            data.bbox = r.bbox;
            data.uniqVerts = r.uniqVerts;
            data.remap = r.remap;
            data.preChunks = r.chunks;
            data.preLods = r.lods || null;
            data.preOrderedIdx = r.orderedIdx;
            data.preIdxOk = r.idxOk;
            data.preBadIdx = r.badIdx;
            return true;
        });
    };

    /* 首次拾取前后台建 pickGrid：独立一次性 Worker，避免与导入预处理的
     * onmessage 冲突。大网格拾取索引 O(三角形×覆盖格)，主线程建会卡。 */
    App.prototype.schedulePickGrid = function (layer)
    {
        var d = layer && layer.data;
        if (!d || d.kind !== 'mesh' || !d.positions) { return; }
        var tri = d.count || Math.floor(d.positions.length / 9);
        if (tri < 4000 || !canUseWorker()) { return; }   // 小网格 / file:// 无 Worker：同步兜底
        /* 200 万面以上预建要复制 100+ MiB 并后台扫全量面，和首帧渲染抢资源；
         * 默认跳过，首次点选时走全量拾取。?pickgrid=1 可强制预建。 */
        if (tri > 2000000 && !(global.MV.config && global.MV.config.pickgrid)) { return; }

        var verts = d.uniqVerts || d.positions;
        var triIdx = d.remap || null;
        var copy = new Float32Array(verts);
        var idxCopy = triIdx ? new Uint32Array(triIdx) : null;
        var id = layer.id;
        try
        {
            var v = (global.MV.config && global.MV.config.version) || '';
            var W = new global.Worker('js/worker_io.js' + (v ? '?v=' + v : ''));
            W.onmessage = function (ev)
            {
                var m = ev.data;
                if (m && m.cmd === 'pickgrid' && m.layerId === id)
                {
                    layer._pickGridPending = m.grid;
                }
                W.terminate();                          // 一次性
            };
            W.onerror = function () { try { W.terminate(); } catch (e) { /* ignore */ } };
            var tr = [copy.buffer];
            if (idxCopy) { tr.push(idxCopy.buffer); }
            W.postMessage({
                id: id, cmd: 'pickgrid', layerId: id,
                verts: copy, idx: idxCopy, triCount: tri, N: 8
            }, tr);
        }
        catch (e) { /* 失败不影响拾取（走同步兜底） */ }
    };

    App.prototype.createLayer = function (name, slot, data, key)
    {
        // 树里要立即显示「点数量」：在导入时就统计一次唯一顶点数（焊接结果与它一致）
        // 网格只分析一次：顶点数 / 包围盒 / 去重顶点集，后续（树显示、顶点云拷贝）全部复用
        var uvOkLayer = !!data.uniqVerts && data.vertCount != null &&
            data.uniqVerts.length === data.vertCount * 3 && !!data.remap;
        if (data.kind === 'mesh' && data.positions && !uvOkLayer)
        {
            if (data.indexed && data.indices && data.vertCount)
            {
                /* 索引格式：顶点表 + 面索引本身就是规范表示，不能按 soup 再分析一次。 */
                data.uniqVerts = data.positions;
                data.remap = data.indices;
            }
            else if (global.MV.render && global.MV.render.analyzeMesh)
            {
                var an = global.MV.render.analyzeMesh(data.positions);
                data.vertCount = an.vertCount;
                data.bbox = an.bbox;
                data.uniqVerts = an.uniqVerts;
                data.remap = an.remap;
            }
            else
            {
                data.vertCount = Math.floor(data.positions.length / 9);
            }
        }

        var picked = this.pickColor(slot);
        var hex = picked.hex;
        var layer = {
            id: this.nextId++,
            /* 会话内唯一（树里显示为 #12）；uid 跨会话也唯一，供日志/导出引用 */
            uid: 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name: this.uniqueLayerName(name),
            slot: slot,
            kind: data.kind,
            data: data,
            visible: true,
            shownAt: Date.now(),      // 最近一次被启用/载入的时间，供扩展挑选当前显示的网格
            gpu: null
        };

        // 同一模型（同名同大小）在 A / B 两侧共享一份显示属性：改任一侧，另一侧同步
        var k = key || ('data:' + (data.uid || ''));
        var props = this.propsByKey[k];
        if (!props)
        {
            props = {
                color: hex,
                colorRgb: global.MV.util.hexToRgb(hex),

                /* autoColor / autoIdx：切主题时据此换到另一套色卡的同索引颜色。
                 * 用户手动改过任意一项颜色后 autoColor 置 false，整层不再自动变。 */
                autoColor: true,
                autoIdx: picked.idx,

                /* 以下几项由 applyDerivedColors() 填：线框按面片亮度，
                 * 顶点 / 边界 / 法向是固定的标注色（深浅主题一致） */
                backColor: '#6b7078',
                backColorRgb: global.MV.util.hexToRgb('#6b7078'),
                wireColor: hex,
                wireColorRgb: global.MV.util.hexToRgb(hex),
                vertColor: '#ff3df2',
                vertColorRgb: global.MV.util.hexToRgb('#ff3df2'),
                boundaryColor: '#ff2d55',
                boundaryColorRgb: global.MV.util.hexToRgb('#ff2d55'),
                opacity: 1,
                pointSize: 3,
                /* 默认着色：有标量场→彩虹(5)；否则有顶点色→顶点色(4)；再否则单色(0)。
                 * 之前忽略 colors 导致带 RGB 的 PLY 导入后默认看不到颜色。 */
                pointColorMode: (data.kind === 'points' && data.scalars && data.scalars.length > 0)
                    ? 5 : (data.colors ? 4 : 0),
                sfIndex: 0,
                sfMin: null,
                sfMax: null,
                sfRamp: 0,
                shadeMode: 1,
                showFaces: true,
                showWire: false,
                showVerts: false,
                showBoundary: false,
                showNormals: false,
                normalLen: 1
            };

            applyDerivedColors(props, hex, !!this.settings.themeLight);

            this.propsByKey[k] = props;
        }

        layer.propsKey = k;   // 供移除图层时判断共享属性是否还需保留

        for (var i = 0; i < LINK_KEYS.length; i++)
        {
            (function (propKey)
            {
                Object.defineProperty(layer, propKey, {
                    enumerable: true,
                    configurable: true,
                    get: function () { return props[propKey]; },
                    set: function (v) { props[propKey] = v; }
                });
            })(LINK_KEYS[i]);
        }

        return layer;
    };

    /* 左右相机同步：开启时两个视图共用同一个相机对象，任何操作天然一致；关闭时拆回独立对象 */
    App.prototype.setSyncCamera = function (on)
    {
        this.settings.syncCam = !!on;
        var vi = this.lastActiveView >= 0 ? this.lastActiveView : 0;
        if (on)
        {
            var shared = this.views[vi].camera;
            this.views[0].camera = shared;
            this.views[1].camera = shared;
        }
        else
        {
            var c0 = this.views[0].camera;
            var Ctor = global.MV.math.OrbitCamera;
            this.views[1].camera = new Ctor();
            this.views[1].camera.copyFrom(c0);
        }
        this.markDirty();
    };

    App.prototype.getSelected = function ()
    {
        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.layers[i].id === this.selectedId)
            {
                return this.layers[i];
            }
        }
        return null;
    };

    /* 多选图层集合（Ctrl/Cmd 切换单项、Shift 同侧范围选）。selectedId 仍是"主选中"，
     * 约 50 处依赖单选的 UI 逻辑不用改；批量操作（如导出到文件夹）读这个集合。 */
    App.prototype.getSelectedLayers = function ()
    {
        /* 有代码直接写 selectedId（不经 selectLayer）时，多选集可能滞后；
         * 主选中不在集合里就以主选中为准，保证导出对象与 UI 高亮一致。 */
        if (this.selectedIds && this.selectedId !== null && this.selectedId !== undefined &&
            !this.selectedIds.has(this.selectedId))
        {
            this.selectedIds.clear();
            this.selectedIds.add(this.selectedId);
        }
        var out = [];
        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.selectedIds && this.selectedIds.has(this.layers[i].id))
            {
                out.push(this.layers[i]);
            }
        }
        if (!out.length && this.selectedId !== null && this.selectedId !== undefined)
        {
            var one = this.getSelected();
            if (one) { out.push(one); }
        }
        return out;
    };

    /* mode: 'toggle'(Ctrl/Cmd 切换单项) | 'range'(Shift 范围选) | 默认单选。
     * selectAnchorId 是范围选锚点：每次单选或 Ctrl/Cmd 点击时更新为当前层。 */
    /* 把多选图层拓扑级合并为一个数据对象：源层保留但隐藏，新层显示。
     * 只有同类（mesh-mesh / points-points）可合并。 */
    App.prototype.mergeSelectedLayers = function ()
    {
        var layers = this.getSelectedLayers();
        if (!layers || layers.length < 2)
        {
            global.MV.ui.setInfo('请先在场景树里选中至少两个同类图层（Ctrl/Cmd 或 Shift 多选）',
                false, 'warn');
            return false;
        }
        var mergeData = global.MV.algo && global.MV.algo.mergeData;
        if (!mergeData) { global.MV.ui.setInfo('合并模块未加载'); return false; }

        var t0 = global.MV.ui.nowMs();
        var merged = null;
        try
        {
            var datas = layers.map(function (l) { return l.data; });
            merged = mergeData(datas);
        }
        catch (e)
        {
            global.MV.ui.setInfo('合并失败：' + e.message, false, 'fail');
            return false;
        }
        if (!merged)
        {
            global.MV.ui.setInfo('合并失败：所选图层类型不一致或数据不完整', false, 'fail');
            return false;
        }

        var src = layers[0];
        var key = 'merged|' + Date.now();
        var name = src.name + '_合并' + layers.length;
        var l = this.createLayer(name, src.slot, merged, key);
        /* 合并层是独立对象，不作为任何源层的子层；
         * 源层保留但隐藏，二者在场景树里平级。 */
        l.parentId = null;
        this.renderer.uploadLayer(l);
        this.layers.push(l);
        for (var i = 0; i < layers.length; i++)
        {
            layers[i].visible = false;
            if (this.renderer && this.renderer.releaseLayer && layers[i].gpu)
            {
                this.renderer.releaseLayer(layers[i]);
                layers[i].gpu = null;
            }
        }
        this.selectedId = l.id;
        if (!this.selectedIds) { this.selectedIds = new Set(); }
        this.selectedIds.clear();
        this.selectedIds.add(l.id);
        this.selectLayerAnchor = l.id;

        global.MV.ui.renderTree();
        global.MV.ui.refreshProps();
        this.markDirty();
        var n = merged.kind === 'mesh' ? (merged.count + ' 面') : (merged.count + ' 点');
        global.MV.ui.setInfo('已合并 ' + layers.length + ' 个图层为「' + name + '」：' + n +
            '（源图层已隐藏）');
        global.MV.ui.logTiming('合并图层', global.MV.ui.nowMs() - t0, n);
        return true;
    };

    App.prototype.selectLayer = function (id, mode)
    {
        this.clearVertexPreview();
        if (!this.selectedIds) { this.selectedIds = new Set(); }
        var additive = (mode === true || mode === 'toggle');
        var range = (mode === 'range');

        if (range)
        {
            var anchor = this.selectLayerAnchor;
            var target = null;
            for (var i = 0; i < this.layers.length; i++)
            {
                if (this.layers[i].id === id) { target = this.layers[i]; break; }
            }
            var anchorLay = null;
            if (anchor !== null && anchor !== undefined)
            {
                for (var a = 0; a < this.layers.length; a++)
                {
                    if (this.layers[a].id === anchor) { anchorLay = this.layers[a]; break; }
                }
            }
            this.selectedIds.clear();
            if (target && anchorLay && target.slot === anchorLay.slot)
            {
                var inRange = false;
                var lo = Math.min(target.id, anchorLay.id);
                var hi = Math.max(target.id, anchorLay.id);
                /* 同组内按 id 区间选（id 即创建顺序，与树显示顺序一致） */
                for (var r = 0; r < this.layers.length; r++)
                {
                    var L = this.layers[r];
                    if (L.slot === target.slot && L.id >= lo && L.id <= hi)
                    {
                        this.selectedIds.add(L.id);
                    }
                }
                this.selectedId = id;
            }
            else
            {
                /* 跨组或无锚点：退化为单选当前层 */
                this.selectedIds.add(id);
                this.selectedId = id;
                if (global.MV.ui && global.MV.ui.setInfo && target && anchorLay)
                {
                    global.MV.ui.setInfo('Shift 范围选仅在同一侧（A/B/公共）内有效', false, 'warn');
                }
            }
        }
        else if (additive)
        {
            if (this.selectedIds.has(id)) { this.selectedIds.delete(id); }
            else { this.selectedIds.add(id); }
            /* 主选中跟着最后一次点击走，保证属性面板/快捷键仍作用于刚点的层 */
            this.selectedId = this.selectedIds.has(id) ? id :
                (this.selectedIds.size ? this.selectedIds.values().next().value : null);
            this.selectLayerAnchor = id;
        }
        else
        {
            this.selectedIds.clear();
            this.selectedIds.add(id);
            this.selectedId = id;
            this.selectLayerAnchor = id;
        }
        global.MV.ui.refreshUI();
    };

    App.prototype.removeLayer = function (id)
    {
        // 收集目标层及其所有后代（结果图层挂在源图层下面）
        var targets = [id];
        for (var t = 0; t < targets.length; t++)
        {
            for (var m = 0; m < this.layers.length; m++)
            {
                if (this.layers[m].parentId === targets[t] &&
                    targets.indexOf(this.layers[m].id) < 0)
                {
                    targets.push(this.layers[m].id);
                }
            }
        }

        var removedCount = 0;
        for (var ti = 0; ti < targets.length; ti++)
        {
            removedCount += this.removeSingleLayer(targets[ti]);
        }

        if (removedCount === 0)
        {
            return;
        }

        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo('已移除 ' + removedCount + ' 个图层');
    };

    /* 删除单个图层（不刷新界面），返回删除数量 */
    App.prototype.removeSingleLayer = function (id)
    {
        var removed = null;
        var at = -1;

        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.layers[i].id === id)
            {
                removed = this.layers[i];
                at = i;
                break;
            }
        }

        if (!removed)
        {
            return 0;
        }

        // 释放显存（同一文件在 A/B 两侧时按引用计数递减）
        this.renderer.releaseLayer(removed);
        this.layers.splice(at, 1);

        // 若已无其它图层使用这份共享属性，一并清理，避免下次载入同一文件沿用旧设置
        if (removed.propsKey)
        {
            var stillUsed = false;
            for (var j = 0; j < this.layers.length; j++)
            {
                if (this.layers[j].propsKey === removed.propsKey)
                {
                    stillUsed = true;
                    break;
                }
            }
            if (!stillUsed)
            {
                delete this.propsByKey[removed.propsKey];
            }
        }

        if (this.selectedId === id)
        {
            // 选中相邻的图层，避免属性面板空白
            this.selectedId = this.layers.length
                ? this.layers[Math.min(at, this.layers.length - 1)].id
                : null;
        }

        return 1;
    };


    /* 同名时自动加序号：导入两个同名文件，第二个叫「m (2)」，
     * 避免场景树里两行一模一样、只能靠颜色区分 */
    App.prototype.uniqueLayerName = function (name)
    {
        var base = String(name == null ? '' : name).trim() || 'layer';
        var used = {};
        for (var i = 0; i < this.layers.length; i++)
        {
            used[this.layers[i].name] = 1;
        }
        if (!used[base]) { return base; }

        var k = 2;
        while (used[base + ' (' + k + ')']) { k++; }
        return base + ' (' + k + ')';
    };

    /* 重命名：树里双击、右键菜单、F2 都走这里 */
    App.prototype.renameLayer = function (id, name)
    {
        var l = this.layerById(id);
        if (!l) { return false; }

        var v = String(name == null ? '' : name)
            .replace(/[\r\n\t]+/g, ' ')
            .trim()
            .slice(0, 60);

        if (!v || v === l.name) { return false; }

        var old = l.name;
        l.name = v;

        if (global.MV.ui)
        {
            global.MV.ui.refreshUI();
            /* 重名不拦，但提示一下：树里有 #id，仍然能区分 */
            var dup = false;
            for (var i = 0; i < this.layers.length; i++)
            {
                if (this.layers[i] !== l && this.layers[i].name === v) { dup = true; }
            }
            global.MV.ui.setInfo('已重命名：' + old + ' → ' + v +
                (dup ? '（存在同名图层，可用 #' + l.id + ' 区分）' : ''));
        }
        this.markDirty();
        return true;
    };

    App.prototype.layerById = function (id)
    {
        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.layers[i].id === id)
            {
                return this.layers[i];
            }
        }
        return null;
    };

    function slotLabelOf(slot)
    {
        if (slot === 'A') { return '左侧 (A)'; }
        if (slot === 'B') { return '右侧 (B)'; }
        return '公共图层 (S)';
    }

    /* 移动到另一侧（A <-> B）：只改归属，几何与显存不动；子图层跟随 */
    App.prototype.moveLayerToSlot = function (id, slot)
    {
        var layer = this.layerById(id);
        if (!layer || layer.slot === slot)
        {
            return;
        }

        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.layers[i].parentId === id)
            {
                this.layers[i].slot = slot;
            }
        }
        layer.slot = slot;

        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo('已移动「' + layer.name + '」到 ' + slotLabelOf(slot));
    };

    /* 拷贝到另一侧：共享几何数据与显存（refs+1），显示属性为独立副本 */
    App.prototype.copyLayerToSlot = function (id, slot)
    {
        var src = this.layerById(id);
        if (!src)
        {
            return;
        }

        var copy = this.createLayer(src.name, slot, src.data,
            src.name + '|copy|' + Date.now() + '|' + Math.random());
        copy.parentId = null;

        for (var i = 0; i < LINK_KEYS.length; i++)
        {
            var k = LINK_KEYS[i];
            if (src[k] !== undefined)
            {
                copy[k] = src[k];
            }
        }

        copy.sourceFile = src.sourceFile;
        copy.sourceUrl = src.sourceUrl;
        copy.absPath = src.absPath;
        copy.isResult = src.isResult;

        if (src.gpu)
        {
            copy.gpu = src.gpu;
            src.gpu.refs = (src.gpu.refs || 1) + 1;
        }
        else
        {
            this.renderer.uploadLayer(copy);
        }

        this.layers.push(copy);
        this.selectedId = copy.id;

        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo('已拷贝「' + src.name + '」到 ' + slotLabelOf(slot));
    };

    App.prototype.clearAll = function ()
    {
        if (this.layers.length === 0)
        {
            global.MV.ui.setInfo('当前没有图层可清空');
            return;
        }

        var self = this;
        global.MV.ui.showConfirm('清空全部 ' + this.layers.length +
            ' 个图层？此操作不可撤销，建议先导出需要保留的数据。', function ()
        {
            self.doClearAll();
        });
    };

    App.prototype.doClearAll = function ()
    {
        for (var i = 0; i < this.layers.length; i++)
        {
            this.renderer.releaseLayer(this.layers[i]);
        }
        this.layers = [];
        this.selectedId = null;
        this.selectedIds = new Set();
        this.selectLayerAnchor = null;
        this.paletteCursor = { A: 0, B: 0, S: 0 };
        this.propsByKey = {};
        global.MV.ui.refreshUI();
        document.getElementById('drop-hint').classList.remove('hidden');
        global.MV.ui.setInfo('已清空全部图层');
        this.markDirty();
    };

    App.prototype.markDirty = function ()
    {
        this.dirty = true;
    };

    /* ---------------- 包围盒 / 视图 ---------------- */
    /* 把包围盒 8 个角点按矩阵变换后重新取包络。
     * 刚体变换下「变换后包围盒」比「包围盒变换」更紧，但这里要求简单可靠，
     * 8 个角点已经足够（每帧至多几十次乘法）。 */
    function xformedBBox(bb, m)
    {
        if (!bb || !m || !bb.min || !bb.max) { return bb; }

        var mn = [Infinity, Infinity, Infinity];
        var mx = [-Infinity, -Infinity, -Infinity];

        for (var k = 0; k < 8; k++)
        {
            var x = (k & 1) ? bb.max[0] : bb.min[0];
            var y = (k & 2) ? bb.max[1] : bb.min[1];
            var z = (k & 4) ? bb.max[2] : bb.min[2];

            var tx = m[0] * x + m[1] * y + m[2] * z + m[3];
            var ty = m[4] * x + m[5] * y + m[6] * z + m[7];
            var tz = m[8] * x + m[9] * y + m[10] * z + m[11];

            if (tx < mn[0]) { mn[0] = tx; } if (tx > mx[0]) { mx[0] = tx; }
            if (ty < mn[1]) { mn[1] = ty; } if (ty > mx[1]) { mx[1] = ty; }
            if (tz < mn[2]) { mn[2] = tz; } if (tz > mx[2]) { mx[2] = tz; }
        }

        return { min: mn, max: mx };
    }

    App.prototype.computeBBox = function (slots)
    {
        // 单窗口模式下所有槽位合并显示，忽略槽位过滤
        if (this.settings.singleView)
        {
            slots = null;
        }

        var box = B.empty();
        for (var i = 0; i < this.layers.length; i++)
        {
            var l = this.layers[i];
            if (!l.visible)
            {
                continue;
            }
            if (slots && !slots[l.slot])
            {
                /* 双窗里开了「叠加对面模型」时，对面槽位的图层会以半透明画在
                 * 本视图内。既然看得见，取景就必须把它算进去 ——
                 * 否则一开叠加，对面模型整个落在画面外
                 * （实测偏出视锥 24 倍），开关看起来像没生效。
                 * 判定条件与 rayPick 里一致：ghost 不含公共层 S。 */
                var asGhost = !!(this.settings && this.settings.ghost) && l.slot !== 'S';
                if (!asGhost)
                {
                    continue;
                }
            }
            /* 预览态（配准过程中的 layer.previewMat）必须按变换后的包络参与，
             * 否则场景包围盒/适应视图仍以为它待在原位 —— 相机看着空地，
             * 而目标早就被画到几米之外，表现就是「配准过程中目标看不见」。 */
            B.merge(box, l.previewMat ? xformedBBox(l.data.bbox, l.previewMat) : l.data.bbox);
        }
        return box;
    };

    /* 适应视图：把数据投到相机坐标系，取「最值 + 中心」，就这么两步。
     *
     * 每个顶点在相机坐标系里只有三个分量：(r, u, f) = 右 / 上 / 前。
     *   · 三个分量的 min/max 就是「投影到屏幕 XY 的范围」，其中点即该对准的注视点；
     *   · 距离由逐点约束取最大：d >= f + |u| / tan(fovY/2)（水平方向同理）。
     *
     * 两遍采样（各 ≤ 10 万点）：第一遍求范围 → 移动注视点；第二遍按新注视点求距离。
     * 不迭代、不用包围盒角点、不需要收敛判断。
     *
     * onlyLayer：只算这一层（单图层「适应」用）。
     * 返回 0 表示拿不到顶点（交给包围盒兜底）。注视点在函数内一并修正。 */
    App.prototype.tightFitDistance = function (vi, slots, onlyLayer)
    {
        var v = this.views[vi];
        if (!v || !v.camera) { return 0; }

        var cam = v.camera;
        var b = cam.basis();
        var tanY = Math.tan(cam.fov * 0.5);
        if (!(tanY > 1e-6)) { return 0; }

        var tanX = tanY * ((v.rect && v.rect.h > 0) ? (v.rect.w / v.rect.h) : 1);
        var F = b.forward, U = b.up, R = b.right;

        /* 参与取景的图层 */
        var list = [];
        var totalPts = 0;
        for (var i = 0; i < this.layers.length; i++)
        {
            var l = this.layers[i];
            if (onlyLayer)
            {
                if (l !== onlyLayer) { continue; }
            }
            else
            {
                if (!l.visible) { continue; }
                if (slots && !slots[l.slot])
                {
                    /* 与 computeBBox / rayPick 一致：叠加的对面图层也算 */
                    var asGhost = !!(this.settings && this.settings.ghost) && l.slot !== 'S';
                    if (!asGhost) { continue; }
                }
            }
            if (l.data && l.data.positions && l.data.positions.length >= 3)
            {
                list.push(l);
                totalPts += Math.floor(l.data.positions.length / 3);
            }
        }
        if (!list.length) { return 0; }

        var stride = Math.max(1, Math.ceil(totalPts / 100000));

        /* 扫一遍：返回 (r,u,f) 的最值；need=true 时同时求所需距离 */
        function measure(center, need)
        {
            var u0 = Infinity, u1 = -Infinity;
            var r0 = Infinity, r1 = -Infinity;
            var f0 = Infinity, f1 = -Infinity;
            var dist = 0;
            var n = 0;

            for (var li = 0; li < list.length; li++)
            {
                var lay = list[li];
                var pos = lay.data.positions;
                var cnt = Math.floor(pos.length / 3);
                var M = lay.previewMat || null;

                for (var k = 0; k < cnt; k += stride)
                {
                    var px = pos[k * 3], py = pos[k * 3 + 1], pz = pos[k * 3 + 2];

                    if (M)
                    {
                        var qx = M[0] * px + M[1] * py + M[2] * pz + M[3];
                        var qy = M[4] * px + M[5] * py + M[6] * pz + M[7];
                        var qz = M[8] * px + M[9] * py + M[10] * pz + M[11];
                        px = qx; py = qy; pz = qz;
                    }

                    var dx = px - center[0], dy = py - center[1], dz = pz - center[2];
                    var pr = dx * R[0] + dy * R[1] + dz * R[2];
                    var pu = dx * U[0] + dy * U[1] + dz * U[2];
                    var pf = dx * F[0] + dy * F[1] + dz * F[2];

                    if (pr < r0) { r0 = pr; }
                    if (pr > r1) { r1 = pr; }
                    if (pu < u0) { u0 = pu; }
                    if (pu > u1) { u1 = pu; }
                    if (pf < f0) { f0 = pf; }
                    if (pf > f1) { f1 = pf; }

                    if (need)
                    {
                        var dv = pf + Math.abs(pu) / tanY;
                        var dh = pf + Math.abs(pr) / tanX;
                        if (dv > dist) { dist = dv; }
                        if (dh > dist) { dist = dh; }
                    }
                    n++;
                }
            }
            return { u0: u0, u1: u1, r0: r0, r1: r1, f0: f0, f1: f1, dist: dist, n: n };
        }

        /* 第一遍：求范围 → 注视点挪到范围中心 */
        var c0 = cam.target;
        var a = measure(c0, false);
        if (!a.n) { return 0; }

        var midR = (a.r0 + a.r1) / 2;
        var midU = (a.u0 + a.u1) / 2;
        var midF = (a.f0 + a.f1) / 2;

        cam.target = [
            c0[0] + R[0] * midR + U[0] * midU + F[0] * midF,
            c0[1] + R[1] * midR + U[1] * midU + F[1] * midF,
            c0[2] + R[2] * midR + U[2] * midU + F[2] * midF
        ];

        /* 第二遍：按新注视点求距离。
         * 乘 1.10：采样按步长取点，端部的极值点可能整段跳过 ——
         * 实测 46 万点按 5 取 1 时，真实极值比采样值再远约 11%，
         * 余量给小了会贴边（端部被裁）。宁可留 10%，也不要裁数据。 */
        var b2 = measure(cam.target, true);
        return b2.n ? b2.dist * 1.10 : 0;
    };

    /* slotsOverride：用别的槽位集合来定 bbox。
     * 双窗共享同一个相机，各自 fit 会互相覆盖 —— 见 mergedSlots 的说明。 */
    /* 适应视图白名单：只允许三个入口调用 fitView ——
     *   1) 界面无可见数据时导入   2) 双击画布空白   3) 「适应」按钮 / F 键
     * token 是模块私有的，其它代码拿不到；未授权调用一律静默返回，
     * 从机制上杜绝"开关数据/切布局/切主题时偷偷适应"这类回归。 */
    var FIT_TOKEN = {};

    App.prototype.fitView = function (vi, fitEmpty, slotsOverride, token)
    {
        if (token !== FIT_TOKEN) { return; }
        var v = this.views[vi];
        var useSlots = slotsOverride || v.slots;

        var box = this.computeBBox(useSlots);
        if (!B.valid(box))
        {
            box = this.computeBBox(useSlots, true);
        }
        if (!B.valid(box))
        {
            box = this.computeBBox(null);
        }
        if (B.valid(box))
        {
            /* 传视口宽高比：fit 要按水平/垂直两个方向分别算距离 */
            var aspFit = (v.rect && v.rect.h > 0) ? (v.rect.w / v.rect.h) : 1;
            v.camera.fit(box, aspFit);

            /* 包围盒只用来定「注视点 + min/max 距离」；真正的距离按实际顶点算，
             * 否则弧形/细长模型的空角会把画面撑开一大圈空白。 */
            var tight = this.tightFitDistance(vi, useSlots, null);
            if (tight > 0)
            {
                /* 距离已在函数内按目标占比收敛，这里不再叠边距 */
                v.camera.distance = Math.max(tight, 1e-3);
            }
            if (this.urlZoom > 0)
            {
                v.camera.distance *= this.urlZoom;
            }
            if (this.urlYaw !== null)
            {
                v.camera.yaw = this.urlYaw;
            }
            if (this.urlPitch !== null)
            {
                v.camera.pitch = this.urlPitch;
            }
            this.markDirty();
        }
        else if (fitEmpty)
        {
            v.camera.target = [0, 0, 0];
            v.camera.distance = 500;
            this.markDirty();
        }
    };

    /* 该视图当前有没有「可见图层」参与渲染。
     * 供 UI 查询视口状态；载入流程的自动适应判据已改为「界面全局无可见数据」，
     * 不再使用本函数。隐藏的图层不算（它不在画面上）。 */
    App.prototype.viewHasLayers = function (vi)
    {
        var v = this.views[vi];
        if (!v || !v.slots) { return false; }

        for (var i = 0; i < this.layers.length; i++)
        {
            var L = this.layers[i];
            if (L.visible === false) { continue; }
            if (v.slots[L.slot]) { return true; }
        }
        return false;
    };

    /* 所有视图可见槽位的并集。
     *
     * **双窗共享同一个相机对象**（`camera: sharedCam`），这是"同视角对比"的设计：
     * 但正因如此，`fitView(0)` 框 A、`fitView(1)` 框 B 会互相覆盖 ——
     * 后执行的赢，结果两个窗口都只看得到最后那片数据，另一片完全不可见。
     * 实测 a/b 相距 3 米时，两个视图的相机 target 都停在 b 的位置。
     * 所以"适应"对共享相机只能做一次，且必须框住并集。 */
    App.prototype.mergedSlots = function ()
    {
        /* 单窗：A/B/S 全部在同一个视口里渲染（不在本槽的以 ghost 叠加），
         * slots 不再起过滤作用。这里必须全选 —— 否则只载入 B 槽文件时，
         * 视图 0 的 {A,S} 框不到它，画面停在默认距离，看起来像"载入失败"。 */
        if (this.settings.singleView) { return { A: true, B: true, S: true }; }

        var merged = { A: false, B: false, S: false };
        var n = this.views.length;

        for (var i = 0; i < n; i++)
        {
            var sl = this.views[i].slots;
            for (var k in sl)
            {
                if (sl[k]) { merged[k] = true; }
            }
        }
        return merged;
    };

    App.prototype.fitAll = function ()
    {
        if (this.notifyViewLocked('适应视图')) { return; }
        /* 相机同步时两个视图共用同一个相机对象，「分别 fit」等于互相覆盖
         * （后执行的赢），所以并集只 fit 一次；关掉同步后各自独立，才分开 fit。 */
        if (this.settings.syncCam || this.settings.singleView)
        {
            this.fitView(0, true, this.mergedSlots(), FIT_TOKEN);
            return;
        }

        this.fitView(0, true, null, FIT_TOKEN);
        this.fitView(1, true, null, FIT_TOKEN);
    };

    /* 单窗口 / 双窗口切换：单窗口时 A/B/S 全部图层在同一个视口渲染 */
    /* 双窗分隔比例：0.5 各半，0 全给右视图，1 全给左视图。
     * 拖动分隔线时连续调用；同时把 DOM 上的分隔线挪到对应位置。 */
    /* 只把分隔线（含右侧角标）摆到当前比例对应的像素位置。
     *
     * 与 setSplitRatio 分开的原因：`splitRatio` 没变、但 `#view-area` 的宽度变了
     * 的情况很常见 —— 拖左侧栏、折叠属性面板、进出单窗都会发生。
     * 那种时候只需要挪线，不需要重算比例、也不需要再跑一遍 updateRects。 */
    App.prototype.syncSplitLine = function ()
    {
        var line = document.getElementById('split-line');
        var area = document.getElementById('view-area');
        if (!line || !area)
        {
            return;
        }

        var px = Math.round((area.clientWidth || 0) * this.settings.splitRatio);
        if (this._splitPx === px)
        {
            return;
        }

        this._splitPx = px;
        line.style.left = px + 'px';
        line.style.marginLeft = '-1px';

        /* 右侧角标的 CSS 是固定的 left: calc(50% + 12px)，
         * 分隔线一动它就跟不上了，这里同步成相对分隔线的位置 */
        var tagR = document.getElementById('tag-right');
        if (tagR) { tagR.style.left = (px + 12) + 'px'; }
    };

    App.prototype.setSplitRatio = function (ratio)
    {
        ratio = Math.max(0.02, Math.min(0.98, Number(ratio) || 0.5));
        this.settings.splitRatio = ratio;

        this.syncSplitLine();

        /* 矩形要立刻跟着变：updateRects 平时只在 resize / 切模式时调用，
         * 拖动过程中不重算的话，画面会停在旧切分上 */
        this.updateRects();
        this.markDirty();
    };

    /* 把比例缓动到目标值：拖到极限 / 退出单窗时用它产生「丝滑」的过渡。
     * 用定时器推进而不是 rAF —— 页面切到后台或被遮挡时 rAF 会被节流甚至停发，
     * 那样动画会卡在中间、回调永不触发（单窗就切不过去）。 */
    App.prototype.animateSplitRatio = function (target, ms, done)
    {
        var self = this;
        var from = this.settings.splitRatio;
        var now = function ()
        {
            return (global.performance && global.performance.now)
                ? global.performance.now() : Date.now();
        };
        var t0 = now();
        ms = ms || 180;

        if (this._splitTimer)
        {
            global.clearInterval(this._splitTimer);
            this._splitTimer = null;
        }

        this._splitTimer = global.setInterval(function ()
        {
            var k = Math.min(1, (now() - t0) / ms);
            var e = 1 - Math.pow(1 - k, 3);               // ease-out
            self.setSplitRatio(from + (target - from) * e);

            if (k >= 1)
            {
                global.clearInterval(self._splitTimer);
                self._splitTimer = null;
                if (done) { done(); }
            }
        }, 16);
    };

    /* ==========================================================================
       视角清单（多个命名视角）
       OrbitCamera 完整状态 = target(3) + distance + q(4)。
       q 是单位四元数，直接存数组即可（无万向锁、不丢滚转）。
       结构：{ active: <id>, list: [ { id, name, A:{...}, B:{...} }, ... ] }
       ========================================================================== */
    /* 视角清单只存在内存中：刷新页面即清空，不写 localStorage。
     * 这是有意的设计 —— 视角是"当下这次查看"的状态，不是用户数据；
     * 上次打开的视角在新会话里往往已经没有对应数据了，恢复它反而干扰。 */

    App.prototype.captureView = function (vi)
    {
        var c = this.views[vi] && this.views[vi].camera;
        if (!c) { return null; }
        return {
            target: [c.target[0], c.target[1], c.target[2]],
            distance: c.distance,
            q: [c.q[0], c.q[1], c.q[2], c.q[3]]
        };
    };

    App.prototype.restoreView = function (vi, st)
    {
        var c = this.views[vi] && this.views[vi].camera;
        if (!c || !st) { return false; }
        if (st.target && st.target.length === 3) { c.target = st.target.slice(); }
        if (st.distance > 0) { c.distance = st.distance; }
        if (st.q && st.q.length === 4) { c.q = st.q.slice(); }
        return true;
    };

    /* ---- 会话内清单（刷新即清空） ---- */
    App.prototype.getViewList = function ()
    {
        if (!this._viewList) { this._viewList = { active: '', list: [] }; }
        return this._viewList;
    };

    App.prototype.saveViewList = function (store)
    {
        this._viewList = store;
        return store;
    };

    /* 新增当前视角（快捷键 Shift+V 与菜单共用） */
    /* 自增序号：Date.now() 在同一毫秒内会给出相同值（同步连点两次就撞），
     * 加上序号并对现有清单查重，保证 id 全局唯一。 */
    var viewIdSeq = 0;

    App.prototype.addCurrentView = function (name)
    {
        var store = this.getViewList();
        var id;
        do
        {
            id = 'v' + Date.now().toString(36) + '_' + (++viewIdSeq).toString(36);
        }
        while (store.list.some(function (x) { return x.id === id; }));
        var item = {
            id: id,
            name: name || ('视角 ' + (store.list.length + 1)),
            createdAt: Date.now(),                  // 保存时刻，菜单里显示
            A: this.captureView(0),
            B: this.captureView(1)
        };
        store.list.push(item);
        store.active = id;
        this.saveViewList(store);
        if (global.MV.ui && global.MV.ui.refreshViewMenu) { global.MV.ui.refreshViewMenu(); }
        return item;
    };

    /* 切换到某个命名视角 */
    App.prototype.switchToView = function (id)
    {
        if (this.notifyViewLocked('切换视角')) { return; }
        var store = this.getViewList();
        var item = null;
        for (var i = 0; i < store.list.length; i++)
        {
            if (store.list[i].id === id) { item = store.list[i]; break; }
        }
        if (!item) { return false; }
        this.restoreView(0, item.A);
        this.restoreView(1, item.B || item.A);
        store.active = id;
        this.saveViewList(store);
        this.markDirty();
        if (global.MV.ui && global.MV.ui.refreshViewMenu) { global.MV.ui.refreshViewMenu(); }
        return true;
    };

    App.prototype.deleteView = function (id)
    {
        var store = this.getViewList();
        var next = [];
        for (var i = 0; i < store.list.length; i++)
        {
            if (store.list[i].id !== id) { next.push(store.list[i]); }
        }
        store.list = next;
        if (store.active === id) { store.active = next.length ? next[0].id : ''; }
        this.saveViewList(store);
        if (global.MV.ui && global.MV.ui.refreshViewMenu) { global.MV.ui.refreshViewMenu(); }
        return true;
    };

    /* 切布局时的临时保留：同样只在内存里，页面刷新即失效 */
    App.prototype.saveViews = function ()
    {
        this._viewSession = { A: this.captureView(0), B: this.captureView(1) };
        return this._viewSession;
    };

    App.prototype.restoreSavedViews = function ()
    {
        var st = this._viewSession;
        if (!st) { return false; }
        return this.restoreView(0, st.A) && this.restoreView(1, st.B);
    };

    App.prototype.setSingleView = function (on)
    {
        on = !!on;
        if (this.settings.singleView === on)
        {
            return;
        }
        /* 切布局前记下当前视角，切完原样恢复 —— 不再无条件 fit。
         * 只有「该视图此前没有任何数据」才由调用方（导入路径）另行 fit。 */
        var beforeA = this.captureView(0);
        var beforeB = this.captureView(1);

        this.settings.singleView = on;

        var Ctor = global.MV.math.OrbitCamera;
        if (on)
        {
            // 进入单窗口：右视图相机独立出来，主相机保持原视角
            this.syncBeforeSingle = this.settings.syncCam;
            this.settings.syncCam = false;
            this.views[1].camera = new Ctor();
            this.views[1].camera.copyFrom(this.views[0].camera);
            this.restoreView(0, beforeA);
        }
        else
        {
            // 回到双窗口：右视图用进入单窗前的 B 视角（没有则继承 A）
            this.views[1].camera = new Ctor();
            this.views[1].camera.copyFrom(this.views[0].camera);
            this.restoreView(0, beforeA);
            this.restoreView(1, beforeB || beforeA);

            // 进入单窗口前是同步状态的话，退出后恢复共享相机
            if (this.syncBeforeSingle)
            {
                this.views[1].camera = this.views[0].camera;
                this.settings.syncCam = true;
            }
        }

        this.saveViews();

        if (!on)
        {
            /* 从单窗回到双窗：分隔线一律回到正中（50%），
             * 从贴边缓动展开，避免「啪」地跳出来 */
            this.setSplitRatio(0.04);
            this.animateSplitRatio(0.5, 200);
        }

        this.lastActiveView = 0;
        global.MV.ui.applyLayoutMode();
        this.markDirty();
    };

    App.prototype.focusLayer = function (id)
    {
        var layer = null;
        for (var i = 0; i < this.layers.length; i++)
        {
            if (this.layers[i].id === id)
            {
                layer = this.layers[i];
                break;
            }
        }
        if (!layer)
        {
            return;
        }
        var r0 = this.views[0].rect, r1 = this.views[1].rect;
        var a0 = (r0 && r0.h > 0) ? (r0.w / r0.h) : 1;
        var a1 = (r1 && r1.h > 0) ? (r1.w / r1.h) : 1;

        function fitOne(vi, asp)
        {
            var cam = this.views[vi].camera;
            cam.fit(layer.data.bbox, asp);
            var t = this.tightFitDistance(vi, null, layer);
            if (t > 0) { cam.distance = Math.max(t, 1e-3); }
        }

        var self2 = this;
        if (this.views[0].slots[layer.slot])
        {
            fitOne.call(self2, 0, a0);
        }
        if (this.views[1].slots[layer.slot])
        {
            fitOne.call(self2, 1, a1);
        }
        if (!this.views[0].slots[layer.slot] && !this.views[1].slots[layer.slot])
        {
            fitOne.call(self2, 0, a0);
        }
        this.markDirty();
    };

    /* ---------------- 文件载入 ---------------- */
    App.prototype.pickFiles = function (slot)
    {
        this.pendingSlot = slot;

        /* 支持 File System Access 的浏览器走 showOpenFilePicker：
         * 与拖入一致能拿到 FileSystemFileHandle，历史里就能无损重开。
         * 不支持或调用失败时退回 <input type=file>（只能靠 /locate 补路径）。 */
        if (global.showOpenFilePicker)
        {
            var self = this;
            global.showOpenFilePicker({ multiple: true })
                .then(function (handles)
                {
                    var files = [];
                    var chain = Promise.resolve();
                    for (var i = 0; i < handles.length; i++)
                    {
                        (function (h)
                        {
                            chain = chain.then(function () { return h.getFile(); })
                                .then(function (f)
                                {
                                    files.push(f);
                                    if (global.MV.ui.setHandleOf) { global.MV.ui.setHandleOf(f, h); }
                                });
                        })(handles[i]);
                    }
                    return chain.then(function ()
                    {
                        if (files.length) { return self.addFiles(files, slot); }
                    });
                })
                .catch(function (err)
                {
                    if (err && err.name === 'AbortError') { return; }   // 用户取消
                    document.getElementById('file-input').click();
                });
            return;
        }

        document.getElementById('file-input').click();
    };

    /* 导入文件夹：选目录 → 弹类型筛选 → 按扩展名过滤 → 批量导入。
     * showDirectoryPicker 不可用时（含 file://）回退 <input webkitdirectory>。 */
    App.prototype.pickFolder = function (slot)
    {
        this.pendingSlot = slot;
        var self = this;
        if (!global.showDirectoryPicker)
        {
            document.getElementById('folder-input').click();
            return;
        }

        /* 选目录阶段：AbortError=用户取消，其它错误才回退 <input webkitdirectory>。
         * 读取文件阶段的异常单独处理，不触发回退，避免误弹第二个目录框。 */
        global.showDirectoryPicker().then(function (dir)
        {
            return self._collectDirFiles(dir);
        }).then(function (files)
        {
            self.importFilesWithTypeFilter(files, slot);
        }).catch(function (err)
        {
            if (err && err.name === 'AbortError') { return; }
            if (err && err.name === 'DirReadError')
            {
                global.MV.ui.setInfo('读取文件夹内容失败：' + err.message, false, 'fail');
                return;
            }
            document.getElementById('folder-input').click();
        });
    };

    /* 递归收集目录内所有文件（与 <input webkitdirectory> 行为一致），
     * 并保存 FileHandle 供历史无损重开。 */
    App.prototype._collectDirFiles = async function (dir)
    {
        var files = [];
        async function walk(d)
        {
            for await (var entry of d.values())
            {
                if (entry.kind === 'directory')
                {
                    await walk(entry);
                    continue;
                }
                if (entry.kind !== 'file') { continue; }
                try
                {
                    var f = await entry.getFile();
                    if (global.MV.ui && global.MV.ui.setHandleOf)
                    {
                        global.MV.ui.setHandleOf(f, entry);
                    }
                    files.push(f);
                }
                catch (e)
                {
                    var err = new Error((entry.name || '文件') + '：' +
                        ((e && e.message) || e));
                    err.name = 'DirReadError';
                    throw err;
                }
            }
        }
        await walk(dir);
        return files;
    };

    /* 文件夹导入的类型筛选与批量导入（pickFolder 与 <input webkitdirectory> 共用） */
    App.prototype.importFilesWithTypeFilter = function (files, slot)
    {
        var self = this;
        if (!files || !files.length)
        {
            global.MV.ui.setInfo('文件夹中没有文件', false, 'warn');
            return;
        }
        var ask = global.MV.ui.askImportTypes;
        if (!ask)
        {
            this.addFiles(files, slot);
            return;
        }
        ask().then(function (r)
        {
            if (r.cancel) { return; }
            if (!r.exts.length)
            {
                global.MV.ui.setInfo('未选择任何导入类型', false, 'warn');
                return;
            }
            /* 用户在弹窗里选的放置侧优先（默认公共 S），覆盖入口传入的 slot。 */
            if (r.slot) { slot = r.slot; }
            var exts = {};
            r.exts.forEach(function (e) { exts[e] = true; });
            /* txt 组覆盖常见的点云文本扩展名；glb 组含 glTF；OFF 单独一项 */
            if (exts.txt)
            {
                ['asc', 'pts', 'dat', 'ptx'].forEach(function (e) { exts[e] = true; });
            }
            if (exts.glb) { exts.gltf = true; }
            var chosen = [];
            for (var i = 0; i < files.length; i++)
            {
                var m = /\.([^.]+)$/.exec(files[i].name);
                if (m && exts[m[1].toLowerCase()]) { chosen.push(files[i]); }
            }
            if (!chosen.length)
            {
                global.MV.ui.setInfo('文件夹中没有匹配所选类型的文件', false, 'warn');
                return;
            }
            global.MV.ui.setInfo('文件夹导入：共 ' + files.length + ' 个文件，匹配 ' +
                chosen.length + ' 个，开始导入…');
            self.addFiles(chosen, slot);
        });
    };

    App.prototype.addFiles = async function (files, slotMode)
    {
        if (!files || files.length === 0 || this.loading)
        {
            return;
        }
        this.loading = true;
        this._abortLoad = false;

        // 单窗模式没有左右之分：所有导入统一进公共槽位 S。
        if (this.settings.singleView)
        {
            slotMode = 'S';
        }

        for (var i = 0; i < files.length; i++)
        {
            var file = files[i];
            /* 槽位只有 A/B/S 三种，S = 公共（两个视图都可见的同一份图层），
             * 不再展开成 A+B 两份。 */
            var slots = [slotMode || 'S'];

            try
            {
                // 载入前评估内存/显存：超预算则弹窗让用户选择下采样比例
                var guard = { opts: {}, cancel: false };
                if (global.MV.memguard)
                {
                    guard = await this.guardFile(file);
                }
                if (guard.cancel)
                {
                    global.MV.ui.setInfo('已取消载入：' + file.name, false, 'warn');
                    continue;
                }
                if (guard.pct)
                {
                    global.MV.ui.setInfo('按 ' + guard.pct + '% 下采样载入：' + file.name);
                }
                await this.loadOne(file, slots, guard.opts);
            }
            catch (err)
            {
                global.MV.ui.setProgress(false, '', undefined, 'load');
                if (err && err.message === '__abort__')
                {
                    global.MV.ui.setInfo('已取消载入', false, 'warn');
                    break;
                }
                global.MV.ui.setInfo('载入失败: ' + file.name + ' — ' + err.message, false, 'fail');
                console.error(err);
            }
        }

        this.loading = false;
        global.MV.ui.setProgress(false, '', undefined, 'load');
        global.MV.ui.refreshUI();
        this.markDirty();

        // 通知扩展：加载已完成
        try
        {
            global.dispatchEvent(new global.Event('mv:loaded'));
        }
        catch (e)
        {
            /* 兼容旧浏览器 */
        }
    };

    /* 尽量补全本地文件在磁盘上的绝对路径：
       浏览器拿不到 File 的真实路径，若本机跑着 serve.py / bridge，
       就按"文件名 + 大小"在本地数据目录下反查（命中才填，静默失败） */
    App.prototype.locateSource = function (layer)
    {
        /* 只在「还没有路径」时反查。URL 载入也走这里 —— 用 ?url= 打开
         * 数据目录里的文件时，同样能补出真实路径。 */
        if (layer.absPath || !layer.sourceFile || !global.fetch)
        {
            return;
        }
        /* GitHub Pages 是纯静态托管，没有 /locate 端点；
         * 提前返回，避免必然 404 的控制台噪音（与 optimize.js 的 IS_PAGES 口径一致）。 */
        if (/\.github\.io$/i.test(global.location.hostname)) { return; }
        var f = layer.sourceFile;
        var base = /^https?:$/i.test(global.location.protocol) ? '' : 'http://127.0.0.1:8790';
        var url = base + '/locate?name=' + encodeURIComponent(f.name) + '&size=' + (f.size || 0);

        global.fetch(url, { cache: 'no-store' }).then(function (resp)
        {
            return resp.ok ? resp.json() : null;
        }).then(function (j)
        {
            if (j && j.path)
            {
                layer.absPath = j.path;
                if (global.MV.ui.upgradeRecentPath)
                {
                    // 让历史里那条「需重新选择」变成可按路径重开
                    global.MV.ui.upgradeRecentPath(f.name, f.size, j.path);
                }
                global.MV.ui.refreshUI();
            }
        }).catch(function ()
        {
            /* 服务未启动等情况直接忽略 */
        });
    };

    /* 载入前守卫：估算 →（超预算）弹窗 → 决策；编排职责集中在 app 层 */
    App.prototype.guardFile = async function (file)
    {
        var mg = global.MV.memguard;
        if (!mg || !mg.estimate)
        {
            return { opts: {}, cancel: false };
        }

        var est = mg.estimate(file);
        var limit = mg.budget();
        if (est.bytes <= limit)
        {
            return { opts: {}, cancel: false, est: est, limit: limit };
        }

        var ans = await global.MV.ui.askDownsample(file, est, limit);
        return mg.decide(ans, est, limit);
    };

    /* 取消正在进行的载入（Esc）：解析器是分块异步的，下一次进度回调时抛出中止信号 */
    App.prototype.cancelLoad = function ()
    {
        if (this.loading)
        {
            this._abortLoad = true;
            global.MV.ui.setInfo('正在取消载入…');
        }
    };

    App.prototype.loadOne = async function (file, slots, limitOpts)
    {
        var self = this;
        var UI = global.MV.ui;
        var tOpen = UI.nowMs();
        var dlMs = file._downloadMs || 0;
        /* 仅用于日志区分"重开历史"；_recentLoading 会在本函数中段清空，
         * 所以必须在开头保存。它不参与自动适应视图判据。 */
        var logIsHistory = !!this._recentLoading;
        /* 自动适配视图的唯一判据（用户明确要求）：
         * **界面上完全没有显示数据**时才允许自动 fit。
         * 与数据来源无关（新导入 / 重开历史都一样），与单/双视图无关。
         * 只要当前还有任何可见图层，导入就不许动相机。 */
        var hasAnyVisible = false;
        for (var vi0 = 0; vi0 < this.layers.length; vi0++)
        {
            if (this.layers[vi0].visible !== false) { hasAnyVisible = true; break; }
        }
        var shouldAutoFit = !hasAnyVisible;
        var empty0 = shouldAutoFit;
        var empty1 = shouldAutoFit;

        global.MV.ui.setProgress(true, '读取 ' + file.name, 0, 'load');

        var tParse = UI.nowMs();
        var parseOpts = {
            maxTriangles: (limitOpts && limitOpts.maxTriangles) ||
                this.urlMaxTri || global.MV.loaders.DEFAULT_MAX_TRIANGLES,
            maxPoints: (limitOpts && limitOpts.maxPoints) ||
                this.urlMaxPts || global.MV.loaders.DEFAULT_MAX_POINTS
        };
        var onParseProgress = function (frac, text)
        {
            global.MV.ui.setProgress(true, (text || '读取中') + ' · ' + file.name, frac, 'load');
        };

        /* 解析 + 预处理都在 Worker 内完成；file:// 下回退主线程 */
        var data = await self.parseInWorker(file, parseOpts, onParseProgress);
        var parsedInWorker = !!data;
        if (!data)
        {
            data = await global.MV.loaders.loadFile(file, parseOpts,
                async function (frac, text)
                {
                    if (self._abortLoad) { throw new Error('__abort__'); }
                    onParseProgress(frac, text);
                    await new Promise(function (r) { setTimeout(r, 0); });
                },
                function (info)
                {
                    if (self.noConfirmColumns)
                    {
                        return global.MV.ui.autoColumnPlan(info);
                    }
                    return global.MV.ui.showColumnDialog(info);
                });
        }

        var parseMs = UI.nowMs() - tParse;

        /* LOD 缓存：命中则跳过重新聚类简化；未命中则异步回写 */
        if (data && data.kind === 'mesh') { await self.applyLodCache(data, file); }

        if (!data)
        {
            global.MV.ui.setProgress(false, '', undefined, 'load');
            global.MV.ui.setInfo('已取消导入 ' + file.name, false, 'warn');
            this.loading = false;
            return;
        }

        /* Worker 解析时已顺带完成预处理；仅主线程回退路径才需要补做 */
        if (!parsedInWorker && data.kind === 'mesh')
        {
            var tPre = UI.nowMs();
            await self.preprocessMesh(data);
            global.MV.ui.setProgress(true, '整理 ' + file.name, 0.95, 'load');
            data.preprocessMs = UI.nowMs() - tPre;
        }

        var baseName = file.name.replace(/\.[^.]+$/, '');
        var firstLayer = null;

        for (var i = 0; i < slots.length; i++)
        {
            var layer = self.createLayer(baseName, slots[i], data, file.name + '|' + file.size);
            // 记住原始文件：供本地扩展上传原始字节
            layer.sourceFile = file;
            layer.sourceUrl = file.sourceUrl || '';   // 来源地址（?url= 载入时有值）

            /* /file?path= 这类地址的参数里就是真实绝对路径，直接落成 absPath：
             * 不必再等 /locate 去「按名字猜」，也保证了属性面板一定有路径可显示 */
            if (layer.sourceUrl)
            {
                try
                {
                    var su0 = new global.URL(layer.sourceUrl, global.location.href);
                    if (su0.pathname === '/file')
                    {
                        var pp0 = su0.searchParams.get('path');
                        if (pp0) { layer.absPath = pp0; }
                    }
                }
                catch (e0) { /* 非标准地址，忽略 */ }
            }
            // 拖入 / 选择来的文件持有一个文件句柄（浏览器不给路径，但能重开）
            layer.hasFileRef = !!(global.MV.ui.handleOf && global.MV.ui.handleOf(file));
            self.locateSource(layer);                 // 异步补全磁盘绝对路径（能查到才显示）
            if (layer.kind === 'mesh')
            {
                layer.showFaces = this.urlFaces !== false;
                layer.showWire = !!this.urlWire;
                layer.showVerts = !!this.urlVerts;
                layer.showNormals = !!this.urlNormals;
                if (this.urlShade === 1 || this.urlShade === 2)
                {
                    layer.shadeMode = this.urlShade;
                }
                if (this.urlBoundary)
                {
                    layer.showBoundary = true;
                }
            }
            else if (layer.kind === 'points')
            {
                if (this.urlPointColor === 0 || this.urlPointColor === 1 ||
                    this.urlPointColor === 2 || this.urlPointColor === 5)
                {
                    layer.pointColorMode = this.urlPointColor;
                }
                layer.sfIndex = this.urlSF || 0;
                layer.sfMin = this.urlSfMin;
                layer.sfMax = this.urlSfMax;
                layer.sfRamp = this.urlSfRamp || 0;
            }
            if (firstLayer && firstLayer.gpu)
            {
                // 同时载入两侧时共享 GPU 资源，避免显存翻倍
                layer.gpu = firstLayer.gpu;
                firstLayer.gpu.refs++;
            }
            else
            {
                self.renderer.uploadLayer(layer);
            }
            self.layers.push(layer);
            /* 拾取网格后台预建：首次点选大模型时不卡 */
            self.schedulePickGrid(layer);

        // 调试钩子：首个图层就绪时立刻执行（事件驱动，不依赖定时器）
        if (!self._dbgFired && global.MV.config)
        {
            if (global.MV.config.selone)
            {
                self._dbgFired = true;
                self.selectLayer(layer.id);
                var pcmv = (global.MV.config || {}).pcm;
                if (pcmv === 0 || pcmv === 1 || pcmv === 2 || pcmv === 5)
                {
                    layer.pointColorMode = pcmv;
                }

                // 标量场范围（便于验证与分享链接）
                // 注意：不能用 init() 里的 params，这里不在其作用域
                var q = new global.URLSearchParams(global.location.search);
                function pf(k)
                {
                    var v = parseFloat(q.get(k));
                    return isFinite(v) ? v : null;
                }
                var qmin = pf('sfmin'), qmax = pf('sfmax');
                var qcmin = pf('sfcolmin'), qcmax = pf('sfcolmax');
                if (qmin !== null) { layer.sfMin = qmin; }
                if (qmax !== null) { layer.sfMax = qmax; }
                if (qcmin !== null) { layer.sfColMin = qcmin; }
                if (qcmax !== null) { layer.sfColMax = qcmax; }
                if (q.has('sfout'))
                {
                    layer.sfOutMode = parseInt(q.get('sfout'), 10) || 1;
                }

                if (global.MV.ui) { global.MV.ui.renderProps(); }
                self.markDirty();
            }
            else if (global.MV.config.preview)
            {
                self._dbgFired = true;
                self.selectedId = layer.id;
                global.MV.ui.renderTree();
                self.previewVertices(layer.id);
            }
            else if (global.MV.config.mkverts)
            {
                self._dbgFired = true;
                self.selectedId = layer.id;
                global.MV.ui.renderProps();
                self.extractVertices();
            }
        }
            if (!firstLayer)
            {
                firstLayer = layer;
            }
        }

        /* 记入载入历史：URL 来源直接记完整地址；磁盘来源先记「残条目」，
         * 等 /locate 反查到绝对路径后再升级成可重开的 path 条目。
         * 自动化场景（?demo=）不写，避免污染列表。 */
        if (global.MV.ui && global.MV.ui.pushRecent &&
            !(global.MV.config && global.MV.config.demo))
        {
            var fromHistory = self._recentLoading;
            self._recentLoading = null;

            /* 拿到句柄就存进 IndexedDB —— 句柄是对文件的真实引用，
             * 下次从历史重开时不需要路径、也不需要按文件名去猜。 */
            var fh = global.MV.ui.handleOf ? global.MV.ui.handleOf(file) : null;
            var handleId = '';
            if (fh && global.MV.ui.saveHandle)
            {
                handleId = 'h' + Date.now().toString(36) +
                    Math.random().toString(36).slice(2, 7);
                global.MV.ui.saveHandle(handleId, fh);
            }

            if (fromHistory)
            {
                // 从历史点开的：沿用原条目，别被 /file 地址覆盖成新的 url 记录
                global.MV.ui.pushRecent({
                    kind: fromHistory.kind,
                    path: fromHistory.path,
                    url: fromHistory.url,
                    handleId: fromHistory.handleId || handleId,
                    name: fromHistory.name,
                    size: fromHistory.size,
                    slot: slots[0],
                    t: Date.now()
                });
            }
            else if (handleId)
            {
                global.MV.ui.pushRecent({
                    kind: 'handle',
                    handleId: handleId,
                    name: file.name,
                    size: file.size,
                    slot: slots[0],
                    t: Date.now()
                });
            }
            else
            {
                global.MV.ui.pushRecent({
                    kind: file.sourceUrl ? 'url' : 'disk',
                    url: file.sourceUrl || '',
                    name: file.name,
                    size: file.size,
                    slot: slots[0],
                    t: Date.now()
                });
            }
        }

        if (this.selectedId === null && firstLayer)
        {
            /* 没有选中图层时，新导入的数据自动选中；
             * 已有选中项则保持不动，避免打断当前编辑/对比对象。 */
            this.selectLayer(firstLayer.id);
        }

        /* 只适配「本次之前还是空的那几个视图」：
         * 已有数据的视图不动，避免打断正在看/正在对比的画面。
         *
         * 但**相机是共享的**，所以不能分别 fit —— 用并集一次框住：
         * 双窗先载 A 再载 B 时，第二次要把 A 的范围也算进来，
         * 否则相机只框着 B，A 直接从视图里消失。 */
        /* 导入后自动适配「本次之前还是空的那几个视图」。
         *
         * 注意：这段必须保持完整的 if/else 结构。曾经为了"关闭自动适配"
         * 把它压成 `(void)empty0; (void)empty1;` 两行占位，结果 app.js
         * 解析失败（SyntaxError），MV.app 变成 undefined —— 页面能显示，
         * 但所有交互失效，连主题都切不了。 */
        if (this.settings.syncCam || this.settings.singleView)
        {
            if (empty0 || (!this.settings.singleView && empty1))
            {
                this.fitView(0, false, this.mergedSlots(), FIT_TOKEN);
            }
        }
        else
        {
            if (empty0) { this.fitView(0, false, null, FIT_TOKEN); }
            if (empty1) { this.fitView(1, false, null, FIT_TOKEN); }
        }

        document.getElementById('drop-hint').classList.add('hidden');

        var info = data.format + ' · ' +
            (data.kind === 'mesh' ? (data.count + ' 三角形') : (data.count + ' 点'));
        if (data.note)
        {
            info += ' · ' + data.note;
        }
        global.MV.ui.setInfo(file.name + ' — ' + info);

        /* 载入是唯一「进度条走完就什么都没留下」的耗时操作，
         * 这里补一条汇总：总时长 + 三段明细，方便回看换机/换数据后的差异 */
        var allMs = UI.nowMs() - tOpen + dlMs;
        var buildMs = Math.max(0, allMs - dlMs - parseMs);
        var segs = [];
        if (dlMs > 0) { segs.push('下载 ' + UI.fmtDur(dlMs)); }
        segs.push('解析 ' + UI.fmtDur(parseMs));
        segs.push('建层 ' + UI.fmtDur(buildMs));
        /* 仅用于日志区分"重开历史"，与自动适应视图判据无关（后者只看界面是否无可见数据） */
        UI.logTiming((logIsHistory ? '载入（历史）' : '载入') + ' ' + file.name,
            allMs, segs.join(' / '), true);

        await new Promise(function (r) { setTimeout(r, 0); });
    };

    /* ============ 视口 HUD：DOM/CSS 单一事实源 ============
     * 样式只从 computed style 读取一次并缓存；截图 = WebGL + HUD。 */
    var HUD_BOX_KEYS = [
        'opacity', 'backgroundColor', 'backgroundImage', 'boxShadow', 'backdropFilter',
        'borderTopWidth', 'borderTopColor', 'borderTopStyle',
        'borderRightWidth', 'borderRightColor', 'borderRightStyle',
        'borderBottomWidth', 'borderBottomColor', 'borderBottomStyle',
        'borderLeftWidth', 'borderLeftColor', 'borderLeftStyle',
        'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'
    ];
    var HUD_STYLE_KEYS = HUD_BOX_KEYS.concat([
        'display', 'visibility', 'overflowX', 'overflowY', 'zIndex',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'color', 'fontStyle', 'fontVariant', 'fontWeight', 'fontSize', 'lineHeight', 'fontFamily',
        'letterSpacing', 'textTransform', 'textAlign', 'textOverflow', 'whiteSpace', 'textShadow',
        'alignItems'
    ]);
    var HUD_PSEUDO_KEYS = HUD_BOX_KEYS.concat([
        'content', 'display', 'position', 'left', 'top', 'right', 'bottom', 'width', 'height',
        'marginLeft', 'marginTop', 'color', 'fontStyle', 'fontVariant', 'fontWeight',
        'fontSize', 'lineHeight', 'fontFamily', 'textAlign', 'textShadow'
    ]);

    function hudCssLen(v, base)
    {
        if (v === null || v === undefined) { return null; }
        var s = String(v).trim();
        if (!s || s === 'auto' || s === 'normal' || s === 'none') { return null; }
        /* 伪元素常用 calc(100% + 3px)，旧拾取标记的圆点就靠它指回锚点。 */
        var calc = /^calc\((.*)\)$/.exec(s);
        if (calc)
        {
            var terms = calc[1].trim().match(/[+-]?[^+-]+/g) || [];
            var total = 0, got = false;
            for (var i = 0; i < terms.length; i++)
            {
                var t = terms[i].trim();
                if (!t) { continue; }
                var sign = 1;
                if (t.charAt(0) === '+' || t.charAt(0) === '-')
                {
                    sign = t.charAt(0) === '-' ? -1 : 1;
                    t = t.slice(1).trim();
                }
                var n = hudCssLen(t, base);
                if (n === null) { return null; }
                total += sign * n;
                got = true;
            }
            return got ? total : null;
        }
        if (s.charAt(s.length - 1) === '%') { return parseFloat(s) * base / 100; }
        var px = parseFloat(s);
        return isFinite(px) ? px : null;
    }

    function hudSplitTop(str, sep)
    {
        var out = [], depth = 0, quote = '', start = 0;
        var s = String(str || '');
        for (var i = 0; i < s.length; i++)
        {
            var c = s.charAt(i);
            if (quote) { if (c === quote) { quote = ''; } continue; }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '(') { depth++; }
            else if (c === ')') { depth--; }
            else if (c === sep && depth === 0) { out.push(s.slice(start, i).trim()); start = i + 1; }
        }
        out.push(s.slice(start).trim());
        return out;
    }

    function hudTakeColor(str)
    {
        var s = String(str || '');
        var m = /(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8})/.exec(s);
        if (m) { return { color: m[0], rest: s.replace(m[0], ' ') }; }
        m = /(?:^|\s)([a-zA-Z]+)(?=\s|$)/.exec(s);
        if (m) { return { color: m[1], rest: s.replace(m[0], ' ') }; }
        return { color: null, rest: s };
    }

    function hudParseBoxShadow(v)
    {
        if (!v || v === 'none') { return []; }
        var out = [], parts = hudSplitTop(v, ',');
        for (var i = 0; i < parts.length; i++)
        {
            var s = parts[i].trim();
            if (!s) { continue; }
            var inset = /\binset\b/.test(s);
            s = s.replace(/\binset\b/g, ' ').trim();
            var c = hudTakeColor(s);
            s = c.rest;
            var nums = [], m, re = /(-?(?:\d+\.?\d*|\.\d+))(?:px|%)?/g;
            while ((m = re.exec(s))) { nums.push(parseFloat(m[1])); }
            out.push({ color: c.color || 'rgba(0,0,0,.3)', x: nums[0] || 0, y: nums[1] || 0,
                blur: nums[2] || 0, spread: nums[3] || 0, inset: inset });
        }
        return out;
    }

    function hudParseLinearGradient(v, r)
    {
        var m = /^linear-gradient\((.*)\)$/.exec(String(v || '').trim());
        if (!m) { return null; }
        var parts = hudSplitTop(m[1], ',');
        var dir = parts.shift().trim();
        var horizontal = /to (left|right)$/.test(dir) || /(^|\s)(90deg|270deg)$/.test(dir);
        var reverse = /to (left|top)$/.test(dir) || /(^|\s)(270deg|0deg)$/.test(dir);
        var len = horizontal ? r.w : r.h;
        var a = horizontal ? r.x : r.y;
        var b = horizontal ? r.x + r.w : r.y + r.h;
        if (reverse) { var t = a; a = b; b = t; }
        var stops = [];
        for (var i = 0; i < parts.length; i++)
        {
            var c = hudTakeColor(parts[i]);
            if (!c.color) { continue; }
            var pm = /(-?(?:\d+\.?\d*|\.\d+))(px|%)?/.exec(c.rest);
            var pos = null;
            if (pm) { pos = pm[2] === '%' ? parseFloat(pm[1]) * len / 100 : parseFloat(pm[1]); }
            /* 没写位置的比例 stops 按 CSS 规则分布：之前一律压到 prev，
             * 多 stop 渐变全部挤在 0 —— 画出来是纯色，进度条渐变就这么丢的 */
            stops.push({ color: c.color, at: isFinite(pos) && pos !== null ?
                (len > 0 ? pos / len : 0) : null });
        }
        if (stops.length < 2) { return null; }
        /* 补齐缺省位置：首缺省=0，尾缺省=1，中间在相邻显式 stop 间均匀分布 */
        var nS = stops.length, si;
        var firstX = -1, lastX = -1;
        for (si = 0; si < nS; si++)
        {
            if (stops[si].at !== null)
            {
                if (firstX < 0) { firstX = si; }
                lastX = si;
            }
        }
        if (firstX < 0)
        {
            for (si = 0; si < nS; si++) { stops[si].at = si / (nS - 1); }
        }
        else
        {
            for (si = 0; si < firstX; si++) { stops[si].at = 0; }
            for (si = nS - 1; si > lastX; si--) { stops[si].at = 1; }
            var anchor = firstX;
            for (si = firstX + 1; si <= lastX; si++)
            {
                if (stops[si].at !== null)
                {
                    var span = si - anchor;
                    for (var k2 = 1; k2 < span; k2++)
                    {
                        stops[anchor + k2].at = stops[anchor].at +
                            (stops[si].at - stops[anchor].at) * k2 / span;
                    }
                    anchor = si;
                }
            }
        }
        return { x0: horizontal ? a : r.x, y0: horizontal ? r.y : a,
            x1: horizontal ? b : r.x, y1: horizontal ? r.y : b, stops: stops };
    }

    function hudSnapStyle(cs, keys)
    {
        var s = {};
        for (var i = 0; i < keys.length; i++) { s[keys[i]] = cs[keys[i]] || ''; }
        return s;
    }

    function hudOwnText(el)
    {
        var text = '';
        for (var i = 0; i < el.childNodes.length; i++)
        {
            var n = el.childNodes[i];
            if (n.nodeType === 3) { text += n.nodeValue; }
        }
        return text.trim();
    }

    function hudHasPaint(s, text)
    {
        if (text) { return true; }
        if (s.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            s.backgroundColor !== 'transparent') { return true; }
        if (s.backgroundImage && s.backgroundImage !== 'none') { return true; }
        if (s.boxShadow && s.boxShadow !== 'none') { return true; }
        var sides = ['Top', 'Right', 'Bottom', 'Left'];
        for (var i = 0; i < sides.length; i++)
        {
            if ((parseFloat(s['border' + sides[i] + 'Width']) || 0) > 0) { return true; }
        }
        return false;
    }

    function hudPseudoRect(parent, parentStyle, ps)
    {
        var bl = parseFloat(parentStyle.borderLeftWidth) || 0;
        var br = parseFloat(parentStyle.borderRightWidth) || 0;
        var bt = parseFloat(parentStyle.borderTopWidth) || 0;
        var bb = parseFloat(parentStyle.borderBottomWidth) || 0;
        var innerW = Math.max(0, parent.w - bl - br), innerH = Math.max(0, parent.h - bt - bb);
        var w = hudCssLen(ps.width, innerW), h = hudCssLen(ps.height, innerH);
        if (!(w > 0) || !(h > 0)) { return null; }
        var x = hudCssLen(ps.left, innerW);
        if (x === null)
        {
            var right = hudCssLen(ps.right, innerW);
            x = right === null ? 0 : innerW - right - w;
        }
        var y = hudCssLen(ps.top, innerH);
        if (y === null)
        {
            var bottom = hudCssLen(ps.bottom, innerH);
            y = bottom === null ? 0 : innerH - bottom - h;
        }
        /* 绝对定位的伪元素以 padding box 为基准，补回父元素边框。 */
        x += bl + (hudCssLen(ps.marginLeft, innerW) || 0);
        y += bt + (hudCssLen(ps.marginTop, innerH) || 0);
        return { x: parent.x + x, y: parent.y + y, w: w, h: h };
    }

    function hudRadius(s, r)
    {
        var v = hudCssLen(String(s.borderTopLeftRadius || '0px').split(/[\s,]+/)[0],
            Math.max(r.w, r.h)) || 0;
        return Math.max(0, Math.min(v, r.w / 2, r.h / 2));
    }

    function hudPathRoundRect(g, r, rad)
    {
        rad = Math.max(0, Math.min(rad, r.w / 2, r.h / 2));
        g.beginPath();
        if (rad <= 0) { g.rect(r.x, r.y, r.w, r.h); return; }
        g.moveTo(r.x + rad, r.y);
        g.arcTo(r.x + r.w, r.y, r.x + r.w, r.y + r.h, rad);
        g.arcTo(r.x + r.w, r.y + r.h, r.x, r.y + r.h, rad);
        g.arcTo(r.x, r.y + r.h, r.x, r.y, rad);
        g.arcTo(r.x, r.y, r.x + r.w, r.y, rad);
        g.closePath();
    }

    function hudExpand(r, s)
    {
        var pad = 0, sh = hudParseBoxShadow(s.boxShadow);
        for (var i = 0; i < sh.length; i++)
        {
            if (sh[i].inset) { continue; }
            pad = Math.max(pad, Math.abs(sh[i].x) + sh[i].blur / 2 + sh[i].spread,
                Math.abs(sh[i].y) + sh[i].blur / 2 + sh[i].spread);
        }
        /* text-shadow 也属于绘制范围：文字移动/改字时若不算进脏区，
         * 阴影会留在旧位置，连续缩放就叠成一条糊边。 */
        var ts = hudParseBoxShadow(s.textShadow);
        for (var j = 0; j < ts.length; j++)
        {
            if (ts[j].inset) { continue; }
            pad = Math.max(pad, Math.abs(ts[j].x) + ts[j].blur,
                Math.abs(ts[j].y) + ts[j].blur);
        }
        return { x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad };
    }

    function hudIntersect(a, b)
    {
        if (!a || !b) { return null; }
        var x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
        var x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
        if (!(x1 > x0 && y1 > y0)) { return null; }
        /* 嵌套裁剪取更小的圆角，保持圆角容器的圆头裁剪语义 */
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0,
            rad: Math.min(a.rad || 0, b.rad || 0) || 0 };
    }

    /* 应用裁剪：带圆角的 clip（圆角容器）用圆角路径，普通 clip 用矩形 */
    function hudApplyClip(g, clip)
    {
        g.beginPath();
        if (clip && clip.rad > 0)
        {
            hudPathRoundRect(g, clip, Math.min(clip.rad, clip.w / 2, clip.h / 2));
        }
        else if (clip)
        {
            g.rect(clip.x, clip.y, clip.w, clip.h);
        }
        g.clip();
    }

    function hudHit(a, b)
    {
        return !!(a && b && a.x < b.x + b.w && a.x + a.w > b.x &&
            a.y < b.y + b.h && a.y + a.h > b.y);
    }

    function hudHits(r, rects)
    {
        for (var i = 0; i < rects.length; i++) { if (hudHit(r, rects[i])) { return true; } }
        return false;
    }

    function hudMergeRects(list)
    {
        var out = [];
        for (var i = 0; i < list.length; i++)
        {
            var a = list[i];
            if (!a || a.w <= 0 || a.h <= 0) { continue; }
            var merged = false;
            for (var j = 0; j < out.length; j++)
            {
                if (!hudHit(a, out[j])) { continue; }
                var b = out[j];
                var x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
                var x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h);
                out[j] = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
                a = out[j];
                merged = true;
            }
            if (!merged) { out.push(a); }
        }
        return out;
    }

    function hudDrawShadow(g, r, shadows, rad)
    {
        if (!shadows || !shadows.length) { return; }
        for (var i = 0; i < shadows.length; i++)
        {
            var sh = shadows[i];
            if (sh.inset || !sh.color) { continue; }
            g.save();
            if (sh.blur > 0)
            {
                g.shadowColor = sh.color;
                g.shadowBlur = sh.blur / 2;
                g.shadowOffsetX = sh.x;
                g.shadowOffsetY = sh.y;
                g.fillStyle = sh.color;
                hudPathRoundRect(g, r, rad);
                g.fill();
            }
            else if (sh.spread > 0)
            {
                g.fillStyle = sh.color;
                hudPathRoundRect(g, { x: r.x - sh.spread, y: r.y - sh.spread,
                    w: r.w + 2 * sh.spread, h: r.h + 2 * sh.spread }, rad + sh.spread);
                g.fill();
            }
            g.restore();
        }
    }

    /* inset 阴影必须在底色之上画：旧 .pick-mark 的 1px 内高光就是这种写法。 */
    function hudDrawInsetShadow(g, r, shadows, rad)
    {
        if (!shadows || !shadows.length) { return; }
        for (var i = 0; i < shadows.length; i++)
        {
            var sh = shadows[i];
            if (!sh.inset || !sh.color) { continue; }
            var w = Math.max(1, sh.spread || sh.blur || 1);
            g.save();
            g.strokeStyle = sh.color;
            g.lineWidth = w;
            hudPathRoundRect(g, { x: r.x + w / 2, y: r.y + w / 2,
                w: Math.max(0, r.w - w), h: Math.max(0, r.h - w) },
                Math.max(0, rad - w / 2));
            g.stroke();
            g.restore();
        }
    }

    function hudDrawBorders(g, r, s, rad)
    {
        var sides = ['Top', 'Right', 'Bottom', 'Left'];
        var ws = [], cs = [], ss = [];
        for (var i = 0; i < sides.length; i++)
        {
            var k = sides[i];
            ws.push(parseFloat(s['border' + k + 'Width']) || 0);
            cs.push(s['border' + k + 'Color'] || s.color || '#000');
            ss.push(s['border' + k + 'Style'] || 'solid');
        }
        /* 圆角元素用描边而不是四条直角矩形，否则胶囊边框会把背景方角化，
         * 看起来像在文字外又套了一个矩形框。 */
        var uniform = rad > 0 && ws[0] > 0;
        for (var u = 1; u < 4; u++)
        {
            if (ws[u] !== ws[0] || cs[u] !== cs[0] || ss[u] !== ss[0]) { uniform = false; }
        }
        if (uniform)
        {
            var w = ws[0];
            g.save();
            g.strokeStyle = cs[0];
            g.lineWidth = w;
            if (ss[0] === 'dashed') { g.setLineDash([w * 3, w * 3]); }
            else if (ss[0] === 'dotted')
            {
                g.setLineDash([w, w]);
                g.lineCap = 'round';
            }
            hudPathRoundRect(g, { x: r.x + w / 2, y: r.y + w / 2,
                w: Math.max(0, r.w - w), h: Math.max(0, r.h - w) },
                Math.max(0, rad - w / 2));
            g.stroke();
            g.restore();
            return;
        }
        for (var j = 0; j < 4; j++)
        {
            if (ws[j] <= 0) { continue; }
            g.fillStyle = cs[j];
            /* 边框像素对齐：浏览器把 1px 边框吸附到设备像素，canvas fillRect
             * 落在分数坐标上就糊成 2px（比例尺 U 形刻度线发粗的根因） */
            var x0 = Math.round(r.x), y0 = Math.round(r.y);
            var x1 = Math.round(r.x + r.w), y1 = Math.round(r.y + r.h);
            if (j === 0) { g.fillRect(x0, y0, x1 - x0, ws[j]); }
            else if (j === 2) { g.fillRect(x0, y1 - ws[j], x1 - x0, ws[j]); }
            else if (j === 3) { g.fillRect(x0, y0, ws[j], y1 - y0); }
            else { g.fillRect(x1 - ws[j], y0, ws[j], y1 - y0); }
        }
    }

    function hudEllipsis(g, text, x, y, maxW, paint)
    {
        paint = paint || function (t, tx, ty) { g.fillText(t, tx, ty); };
        if (g.measureText(text).width <= maxW) { paint(text, x, y); return; }
        var lo = 0, hi = text.length;
        while (lo < hi)
        {
            var mid = (lo + hi + 1) >> 1;
            if (g.measureText(text.slice(0, mid) + '…').width <= maxW) { lo = mid; }
            else { hi = mid - 1; }
        }
        paint(text.slice(0, lo) + '…', x, y);
    }

    function hudDrawText(g, r, s, text, tag)
    {
        text = String(text || '').trim();
        if (!text) { return; }
        if (s.textTransform === 'uppercase') { text = text.toUpperCase(); }
        else if (s.textTransform === 'lowercase') { text = text.toLowerCase(); }
        var fs = parseFloat(s.fontSize) || 11;
        var font = [s.fontStyle, s.fontVariant, s.fontWeight, fs + 'px', s.fontFamily]
            .filter(function (v) { return v && v !== 'normal'; }).join(' ');
        g.font = font || (fs + 'px sans-serif');
        g.fillStyle = s.color || '#000';
        /* 字面加粗补偿：DOM 用 ClearType 亚像素渲染，笔画观感比 canvas 灰度 AA
         * 粗一档（11px 中文尤其明显）。用同色 0.4px 级描边把字面加厚，两套显示
         * 观感一致；描边极细，不会出现轮廓晕圈 */
        /* 标定钩子（自动搜索用，生产默认 null）：全局文字平移/加粗微调 */
        var cal = (global.MV && global.MV.app && global.MV.app._hudTextCal) || null;
        var thicken = Math.min(0.5, fs * 0.012);
        if (cal && cal.thicken != null) { thicken = cal.thicken; }
        if (thicken > 0.15)
        {
            g.strokeStyle = g.fillStyle;
            g.lineWidth = thicken;
            g.lineJoin = 'round';
            g.lineCap = 'round';
        }
        var paint = function (t, tx, ty)
        {
            g.fillText(t, tx, ty);
            if (thicken > 0.15) { g.strokeText(t, tx, ty); }
        };
        var pl = parseFloat(s.paddingLeft) || 0, pr = parseFloat(s.paddingRight) || 0;
        var pt = parseFloat(s.paddingTop) || 0;
        var pb = parseFloat(s.paddingBottom) || 0;
        if (s.textAlign === 'center') { g.textAlign = 'center'; }
        else if (s.textAlign === 'right' || s.textAlign === 'end') { g.textAlign = 'right'; }
        else { g.textAlign = 'left'; }
        var calShift = cal;
        var tx = (g.textAlign === 'center' ? r.x + r.w / 2
            : g.textAlign === 'right' ? r.x + r.w - pr : r.x + pl) + (calShift ? (calShift.dx || 0) : 0);
        var flexCenter = (s.display === 'flex' || s.display === 'inline-flex') &&
            s.alignItems === 'center';
        var btnCenter = /^(BUTTON|INPUT)$/i.test(tag || '');   // 按钮 CSS 有固定 line-height，不能拿它判居中
        var singleLine = s.whiteSpace === 'nowrap' || s.textOverflow === 'ellipsis' ||
            flexCenter || btnCenter;
        /* 单行文本基线：用字体度量复刻 CSS 行盒居中 ——
         * textBaseline='middle' 的 em 盒中点与 CSS 的
         * 「(行盒高 - ascent - descent)/2 + ascent」基线公式相差约 1px，
         * 11px 中文下就是角标/进度条文字整体偏移的来源。 */
        var m0 = g.measureText('Mg03');
        var asc = m0.fontBoundingBoxAscent, desc = m0.fontBoundingBoxDescent;
        var hasMetrics = isFinite(asc) && isFinite(desc) && (asc + desc) > 0;
        var lh = parseFloat(s.lineHeight);
        if (!isFinite(lh)) { lh = hasMetrics ? asc + desc : fs * 1.4; }
        var contentH = Math.max(0, r.h - pt - pb);
        var calY=(calShift?(calShift.dy||0):0);
        var ty;
        if (singleLine)
        {
            g.textBaseline = 'alphabetic';
            /* 单行行盒在内容区垂直居中（flex 居中 / 按钮特判同口径） */
            if (hasMetrics)
            {
                ty = r.y + pt + (contentH - (asc + desc)) / 2 + asc + calY;
            }
            else
            {
                g.textBaseline = 'middle';
                ty = r.y + pt + contentH / 2 + calY;
            }
        }
        else
        {
            g.textBaseline = 'alphabetic';
            /* 普通块级：行盒从顶部排，半行距 = (line-height - 字体高) / 2 */
            ty = r.y + pt + (lh - (asc + desc)) / 2 + asc + calY;
        }
        var avail = Math.max(0, r.w - pl - pr);
        var sh = hudParseBoxShadow(s.textShadow);
        var saved = false;
        if (sh.length && sh[0].color)
        {
            g.save(); saved = true;
            g.shadowColor = sh[0].color;
            g.shadowBlur = sh[0].blur || 0;
            g.shadowOffsetX = sh[0].x || 0;
            g.shadowOffsetY = sh[0].y || 0;
        }
        if ('letterSpacing' in g && s.letterSpacing && s.letterSpacing !== 'normal')
        {
            g.letterSpacing = s.letterSpacing;
        }
        /* nowrap 只表示不换行；只有 text-overflow:ellipsis 才允许省略号。
         * 旧拾取窗的 pre-line 文本必须逐行画，不能把 \n 当一个字符量宽。 */
        var ellipsis = s.textOverflow === 'ellipsis';
        var ws = s.whiteSpace || '';
        var nowrap = ws === 'nowrap' || ellipsis || btnCenter;
        var pre = ws === 'pre' || ws === 'pre-wrap' || ws === 'pre-line';
        var lines = pre ? String(text).split(/\r?\n/) : [text];
        if (ws === 'pre-line')
        {
            for (var li = 0; li < lines.length; li++)
            {
                lines[li] = lines[li].replace(/[\t ]+/g, ' ');
            }
        }
        for (var lj = 0; lj < lines.length; lj++)
        {
            var yy = ty + lj * lh, lineText = lines[lj];
            if (ellipsis) { hudEllipsis(g, lineText, tx, yy, avail, paint); continue; }
            if (nowrap || ws === 'pre' || !(avail > 0) || g.measureText(lineText).width <= avail)
            {
                paint(lineText, tx, yy);
                continue;
            }
            var line = '', cy = yy;
            for (var ci = 0; ci < lineText.length; ci++)
            {
                var test = line + lineText.charAt(ci);
                if (g.measureText(test).width > avail && line)
                {
                    paint(line, tx, cy);
                    line = lineText.charAt(ci); cy += lh;
                }
                else { line = test; }
            }
            if (line) { paint(line, tx, cy); }
        }
        if (saved) { g.restore(); }
    }

    function hudSvgDash(v)
    {
        if (!v || v === 'none') { return []; }
        var out = [], parts = String(v).split(/[\s,]+/);
        for (var i = 0; i < parts.length; i++)
        {
            var n = parseFloat(parts[i]);
            if (isFinite(n)) { out.push(n); }
        }
        return out;
    }

    /* 内联 SVG 只有几何属性，通用节点绘制器读不到；这里把简单几何转成绘制指令。 */
    function hudSvgShapes(el, color)
    {
        var vb = String(el.getAttribute('viewBox') || '0 0 20 20').trim()
            .split(/[\s,]+/).map(Number);
        if (vb.length < 4 || !isFinite(vb[2]) || !isFinite(vb[3])) { vb = [0, 0, 20, 20]; }
        var shapes = [];
        for (var i = 0; i < el.children.length; i++)
        {
            var c = el.children[i], tag = String(c.tagName || '').toLowerCase();
            var cs = null;
            try { cs = global.getComputedStyle(c); } catch (e) { }
            var attr = function (n, d)
            {
                var v = parseFloat(c.getAttribute(n));
                return isFinite(v) ? v : d;
            };
            var fill = (cs && cs.fill) || c.getAttribute('fill') || 'none';
            var stroke = (cs && cs.stroke) || c.getAttribute('stroke') || 'none';
            if (fill === 'currentColor') { fill = color; }
            if (stroke === 'currentColor') { stroke = color; }
            var sh = { tag: tag, fill: fill, stroke: stroke,
                sw: parseFloat(cs && cs.strokeWidth) || attr('stroke-width', 1),
                dash: (cs && cs.strokeDasharray !== 'none' && cs.strokeDasharray) ||
                      c.getAttribute('stroke-dasharray') || '',
                cap: (cs && cs.strokeLinecap) || 'butt',
                join: (cs && cs.strokeLinejoin) || 'miter' };
            if (tag === 'rect')
            {
                sh.x = attr('x', 0); sh.y = attr('y', 0);
                sh.w = attr('width', 0); sh.h = attr('height', 0);
            }
            else if (tag === 'circle')
            {
                sh.cx = attr('cx', 0); sh.cy = attr('cy', 0); sh.r = attr('r', 0);
            }
            else if (tag === 'line')
            {
                sh.x1 = attr('x1', 0); sh.y1 = attr('y1', 0);
                sh.x2 = attr('x2', 0); sh.y2 = attr('y2', 0);
            }
            else if (tag === 'polygon' || tag === 'polyline')
            {
                var nums = String(c.getAttribute('points') || '').trim().split(/[\s,]+/);
                sh.points = [];
                for (var p = 0; p + 1 < nums.length; p += 2)
                {
                    var px = parseFloat(nums[p]), py = parseFloat(nums[p + 1]);
                    if (isFinite(px) && isFinite(py)) { sh.points.push([px, py]); }
                }
            }
            else if (tag === 'path') { sh.d = c.getAttribute('d') || ''; }
            else { continue; }
            shapes.push(sh);
        }
        return { vb: { x: vb[0], y: vb[1], w: vb[2], h: vb[3] }, shapes: shapes };
    }

    function hudDrawSvg(g, op)
    {
        var r = op.rect, svg = op.svg;
        if (!r || !svg || !(svg.vb.w > 0) || !(svg.vb.h > 0)) { return; }
        g.save();
        g.globalAlpha = op.alpha == null ? 1 : op.alpha;
        if (op.clip) { hudApplyClip(g, op.clip); }
        var sx = r.w / svg.vb.w, sy = r.h / svg.vb.h;
        g.translate(r.x - svg.vb.x * sx, r.y - svg.vb.y * sy);
        g.scale(sx, sy);
        for (var i = 0; i < svg.shapes.length; i++)
        {
            var sh = svg.shapes[i], path = null, made = false;
            g.beginPath();
            if (sh.tag === 'rect') { g.rect(sh.x, sh.y, sh.w, sh.h); made = true; }
            else if (sh.tag === 'circle')
            {
                g.arc(sh.cx, sh.cy, sh.r, 0, Math.PI * 2); made = true;
            }
            else if (sh.tag === 'line')
            {
                g.moveTo(sh.x1, sh.y1); g.lineTo(sh.x2, sh.y2); made = true;
            }
            else if (sh.points && sh.points.length)
            {
                for (var p = 0; p < sh.points.length; p++)
                {
                    if (p === 0) { g.moveTo(sh.points[p][0], sh.points[p][1]); }
                    else { g.lineTo(sh.points[p][0], sh.points[p][1]); }
                }
                if (sh.tag === 'polygon') { g.closePath(); }
                made = true;
            }
            else if (sh.d && global.Path2D)
            {
                path = new global.Path2D(sh.d); made = true;
            }
            if (!made) { continue; }
            if (sh.fill && sh.fill !== 'none')
            {
                g.fillStyle = sh.fill;
                if (path) { g.fill(path); } else { g.fill(); }
            }
            if (sh.stroke && sh.stroke !== 'none')
            {
                g.strokeStyle = sh.stroke;
                g.lineWidth = sh.sw;
                g.lineCap = sh.cap;
                g.lineJoin = sh.join;
                g.setLineDash(hudSvgDash(sh.dash));
                if (path) { g.stroke(path); } else { g.stroke(); }
            }
        }
        g.restore();
    }

    /* 旧 .pick-mark 用 backdrop-filter 做玻璃底；HUD 是独立 canvas，
     * 只能从 WebGL 底图取同一区域，滤镜后再让半透明底色叠上去。 */
    function hudDrawBackdrop(g, r, s, rad)
    {
        var filter = s.backdropFilter || '';
        if (!filter || filter === 'none' || !('filter' in g)) { return; }
        var gl = document.getElementById('gl');
        if (!gl || !gl.width || !gl.height) { return; }
        var app = global.MV && global.MV.app;
        var dpr = (app && app.dpr) || 1;
        var sx = Math.max(0, Math.round(r.x * dpr)), sy = Math.max(0, Math.round(r.y * dpr));
        var sw = Math.min(gl.width - sx, Math.round(r.w * dpr));
        var sh = Math.min(gl.height - sy, Math.round(r.h * dpr));
        if (sw <= 0 || sh <= 0) { return; }
        g.save();
        hudPathRoundRect(g, r, rad);
        g.clip();
        g.filter = filter;
        g.drawImage(gl, sx, sy, sw, sh, r.x, r.y, r.w, r.h);
        g.restore();
    }

    function hudDrawNode(g, op)
    {
        var r = op.rect, s = op.s;
        if (!r || !s) { return; }
        g.save();
        g.globalAlpha = op.alpha == null ? 1 : op.alpha;
        if (op.clip) { hudApplyClip(g, op.clip); }
        var rad = hudRadius(s, r);
        var shadows = hudParseBoxShadow(s.boxShadow);
        hudDrawShadow(g, r, shadows, rad);
        hudDrawBackdrop(g, r, s, rad);
        /* 背景按边框宽度内缩后再填（等效 CSS 背景裁到边框盒内侧）：
         * 否则圆角胶囊的白底会从彩色描边外露出一档，形成"描边外白圈"。
         * 无描边时 bw=0，退化为原来的整盒填充，行为不变。 */
        var bw = Math.max(parseFloat(s.borderTopWidth) || 0, parseFloat(s.borderBottomWidth) || 0,
            parseFloat(s.borderLeftWidth) || 0, parseFloat(s.borderRightWidth) || 0);
        var bgR = { x: r.x + bw, y: r.y + bw, w: Math.max(0, r.w - 2 * bw), h: Math.max(0, r.h - 2 * bw) };
        var bgRad = Math.max(0, rad - bw);
        if (s.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            s.backgroundColor !== 'transparent')
        {
            g.fillStyle = s.backgroundColor;
            hudPathRoundRect(g, bgR, bgRad);
            g.fill();
        }
        var grad = hudParseLinearGradient(s.backgroundImage, r);
        if (grad)
        {
            var lg = g.createLinearGradient(grad.x0, grad.y0, grad.x1, grad.y1);
            for (var i = 0; i < grad.stops.length; i++)
            {
                lg.addColorStop(Math.max(0, Math.min(1, grad.stops[i].at)), grad.stops[i].color);
            }
            g.fillStyle = lg;
            hudPathRoundRect(g, bgR, bgRad);
            g.fill();
        }
        hudDrawInsetShadow(g, r, shadows, rad);
        hudDrawBorders(g, r, s, rad);
        hudDrawText(g, r, s, op.text, op.tag);
        g.restore();
    }

    function hudDrawCanvas(g, op)
    {
        g.save();
        g.globalAlpha = op.alpha == null ? 1 : op.alpha;
        if (op.clip) { hudApplyClip(g, op.clip); }
        g.drawImage(op.el, op.rect.x, op.rect.y, op.rect.w, op.rect.h);
        g.restore();
    }

    function hudDrawScroll(g, op)
    {
        g.save();
        g.globalAlpha = op.alpha == null ? 1 : op.alpha;
        if (op.clip) { hudApplyClip(g, op.clip); }
        g.fillStyle = op.track;
        g.fillRect(op.rect.x, op.rect.y, op.rect.w, op.rect.h);
        g.fillStyle = op.thumbColor;
        g.beginPath();
        if (g.roundRect) { g.roundRect(op.thumbRect.x, op.thumbRect.y, op.thumbRect.w, op.thumbRect.h, 2); }
        else { g.rect(op.thumbRect.x, op.thumbRect.y, op.thumbRect.w, op.thumbRect.h); }
        g.fill();
        g.restore();
    }

    function hudRootZ(el)
    {
        try
        {
            var z = parseInt(global.getComputedStyle(el).zIndex, 10);
            return isFinite(z) ? z : 0;
        }
        catch (e) { return 0; }
    }

    function hudRootOrder(a, b)
    {
        var za = hudRootZ(a), zb = hudRootZ(b);
        if (za !== zb) { return za - zb; }
        if (a === b) { return 0; }
        return (a.compareDocumentPosition(b) & 4) ? -1 : 1;
    }

    /* 从缓存快照生成显示列表，按 key 差分后只刷变化区域。 */
    App.prototype.drawHud = function ()
    {
        var hud = document.getElementById('hud');
        var area = document.getElementById('view-area');
        if (!hud || !area) { return; }
        var ar = area.getBoundingClientRect();
        this._hudAreaRect = { x: ar.left, y: ar.top, w: ar.width, h: ar.height };
        var dpr = this.dpr || 1;
        var cw = Math.round(ar.width * dpr), ch = Math.round(ar.height * dpr);
        /* 缓存失效必须整帧重画：只重置快照时若样式签名没变，
         * 后面的 diff 会判成无变化直接返回，旧像素（含上次阴影）就留在画布上。 */
        var cacheDirty = this._hudCacheDirty || !this._hudSnap;
        var full = hud.width !== cw || hud.height !== ch || cacheDirty;
        if (full) { hud.width = cw; hud.height = ch; }
        if (cacheDirty)
        {
            this._hudSnap = Object.create(null);
            this._hudCacheDirty = false;
            this._hudCanvasEpoch++;   // canvas 内容无 DOM 特征，靠 epoch 强制更新签名
        }
        var g = hud.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);

        /* 视口覆盖层以 DOM 子节点为准，动态创建的标记层和配准表也会被收集；
         * z-index 决定遮挡顺序，同层级再按 DOM 顺序，和 CSS 叠放一致。 */
        var roots = [];
        for (var ri = 0; ri < area.children.length; ri++)
        {
            var child = area.children[ri];
            if (child.id === 'gl' || child.id === 'hud' || child.id === 'seg-overlay') { continue; }
            roots.push(child);
        }
        roots.sort(hudRootOrder);
        var ops = [];
        for (var ri = 0; ri < roots.length; ri++)
        {
            this.hudCollect(roots[ri], { alpha: 1, clip: null }, ops);
        }

        var prev = this._hudOps || [], prevMap = Object.create(null), newMap = Object.create(null);
        for (var pi = 0; pi < prev.length; pi++) { prevMap[prev[pi].key] = prev[pi]; }
        for (var ni = 0; ni < ops.length; ni++) { newMap[ops[ni].key] = ops[ni]; }
        var changed = [];
        for (var ci = 0; ci < ops.length; ci++)
        {
            var p = prevMap[ops[ci].key];
            if (!p || p.sig !== ops[ci].sig)
            {
                changed.push(ops[ci]);
                if (p) { changed.push(p); }   // 旧位置必须一起清，否则移动元素会拖影
            }
        }
        for (var di = 0; di < prev.length; di++)
        {
            if (!newMap[prev[di].key]) { changed.push(prev[di]); }
        }
        if (!full && changed.length === 0) { return; }

        var rects = [{ x: 0, y: 0, w: ar.width, h: ar.height }];
        if (!full)
        {
            rects = [];
            for (var wi = 0; wi < changed.length; wi++) { rects.push(changed[wi].box); }
            rects = hudMergeRects(rects);
        }
        for (var q = 0; q < rects.length; q++)
        {
            g.clearRect(rects[q].x, rects[q].y, rects[q].w, rects[q].h);
        }
        /* 补画必须限制在脏区内，否则容器背景会整块重画，盖掉区外静态子文字。 */
        if (!full)
        {
            g.save();
            g.beginPath();
            for (var qi = 0; qi < rects.length; qi++)
            {
                g.rect(rects[qi].x, rects[qi].y, rects[qi].w, rects[qi].h);
            }
            g.clip();
        }
        for (var oi = 0; oi < ops.length; oi++)
        {
            var op = ops[oi];
            if (!full && !hudHits(op.box, rects)) { continue; }
            if (op.kind === 'canvas') { hudDrawCanvas(g, op); }
            else if (op.kind === 'scroll') { hudDrawScroll(g, op); }
            else if (op.kind === 'svg') { hudDrawSvg(g, op); }
            else { hudDrawNode(g, op); }
        }
        if (!full) { g.restore(); }
        this._hudOps = ops;
    };

    /* 读取一次 computed style/rect 并缓存，直到 Mutation/ResizeObserver 失效。 */
    App.prototype.hudSnap = function (el, pseudo)
    {
        if (!el) { return null; }
        var base = el.__hudKey || (el.__hudKey = 'hud' + (++this._hudKeySeq));
        var key = base + (pseudo || '');
        var cached = this._hudSnap[key];
        if (cached) { return cached; }
        var cs;
        try { cs = global.getComputedStyle(el, pseudo || null); }
        catch (e) { return null; }
        var r = null;
        if (pseudo)
        {
            var parent = this.hudSnap(el, null);
            if (parent && parent.rect)
            {
                r = hudPseudoRect(parent.rect, parent.s, hudSnapStyle(cs, HUD_PSEUDO_KEYS));
            }
        }
        else
        {
            var br = el.getBoundingClientRect();
            var ar = this._hudAreaRect || { x: 0, y: 0 };
            r = { x: br.left - ar.x, y: br.top - ar.y, w: br.width, h: br.height };
        }
        if (!r) { return null; }
        var s = hudSnapStyle(cs, pseudo ? HUD_PSEUDO_KEYS : HUD_STYLE_KEYS);
        var text = pseudo
            ? (cs.content && cs.content !== 'none' ? String(cs.content).replace(/^["']|["']$/g, '') : '')
            : hudOwnText(el);
        var scroll = !pseudo ? { top: el.scrollTop || 0, h: el.clientHeight || 0, sh: el.scrollHeight || 0 } : null;
        var alpha = parseFloat(s.opacity);
        var renderable = s.display !== 'none' && s.visibility !== 'hidden' && r.w > 0 && r.h > 0;
        var snap = {
            key: key, el: el, s: s, rect: r, text: text, scroll: scroll,
            renderable: renderable,                       // 布局容器无自身绘制也要遍历子节点
            visible: renderable && hudHasPaint(s, text),  // 自身是否需要落到 HUD
            sig: JSON.stringify([[r.x, r.y, r.w, r.h], s, text, scroll])
        };
        this._hudSnap[key] = snap;
        return snap;
    };

    App.prototype.hudPseudoOp = function (el, pseudo, alpha, clip, out)
    {
        var snap = this.hudSnap(el, pseudo);
        if (!snap || !snap.visible) { return; }
        var opA = parseFloat(snap.s.opacity);
        var a = alpha * (isFinite(opA) ? opA : 1);
        var expanded = hudExpand(snap.rect, snap.s);
        var box = clip ? hudIntersect(expanded, clip) : expanded;
        if (!box) { return; }
        out.push({ key: snap.key, kind: 'node', el: el, s: snap.s, rect: snap.rect,
            text: snap.text, tag: '', alpha: a, clip: clip, box: box,
            sig: JSON.stringify([snap.sig, a, clip]) });
    };

    App.prototype.hudCollectScrollbar = function (el, alpha, clip, out)
    {
        if (!el) { return; }
        var snap = this.hudSnap(el, null);
        if (!snap || !snap.renderable) { return; }
        /* 只有真正显示滚动条的容器才画；绝对定位的伪元素会把 scrollHeight 撑大，
         * 不能仅凭 scrollHeight 判定，否则每个标签都会多一个矩形块。 */
        var oy = snap.s.overflowY;
        if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') { return; }
        if (el.scrollHeight <= el.clientHeight + 1) { return; }
        var r = snap.rect, w = 6;
        var track = { x: r.x + r.w - w, y: r.y + 2, w: w, h: Math.max(0, r.h - 4) };
        var thumbH = Math.max(20, track.h * el.clientHeight / Math.max(1, el.scrollHeight));
        var thumbY = track.y + (track.h - thumbH) *
            ((el.scrollTop || 0) / Math.max(1, el.scrollHeight - el.clientHeight));
        var trackCs = null, thumbCs = null;
        try
        {
            trackCs = global.getComputedStyle(el, '::-webkit-scrollbar-track');
            thumbCs = global.getComputedStyle(el, '::-webkit-scrollbar-thumb');
        }
        catch (e) { /* 伪元素不支持时退回继承色 */ }
        /* Chrome 不支持读取 ::-webkit-scrollbar-* 的 computed style，
         * 回退到主题变量，不能拿正文文字色当滑块（会得到一条亮白滚动条）。 */
        var themeTrack = '', themeThumb = '';
        try
        {
            var rootCs = global.getComputedStyle(document.documentElement);
            themeTrack = rootCs.getPropertyValue('--bg-deep').trim();
            themeThumb = rootCs.getPropertyValue('--line').trim();
        }
        catch (e) { /* 变量读不到就保留下面的兜底色 */ }
        var trackColor = trackCs && trackCs.backgroundColor &&
            trackCs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? trackCs.backgroundColor :
            (themeTrack || 'rgba(0,0,0,.08)');
        var thumbColor = thumbCs && thumbCs.backgroundColor &&
            thumbCs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? thumbCs.backgroundColor :
            (themeThumb || snap.s.color || '#888');
        var box = clip ? hudIntersect(track, clip) : track;
        if (!box) { return; }
        out.push({ key: snap.key + '::scroll', kind: 'scroll', rect: track,
            thumbRect: { x: track.x, y: thumbY, w: w, h: thumbH },
            track: trackColor, thumbColor: thumbColor, alpha: alpha, clip: clip, box: box,
            sig: JSON.stringify([box, thumbY, thumbH, trackColor, thumbColor, alpha, clip]) });
    };

    App.prototype.hudCollect = function (el, ctx, out)
    {
        if (!el) { return; }
        var snap = this.hudSnap(el, null);
        if (!snap || !snap.renderable) { return; }
        var s = snap.s, r = snap.rect;
        var clip = ctx.clip;
        if (s.overflowX !== 'visible' || s.overflowY !== 'visible')
        {
            var bl = parseFloat(s.borderLeftWidth) || 0, bt = parseFloat(s.borderTopWidth) || 0;
            var br = parseFloat(s.borderRightWidth) || 0, bb = parseFloat(s.borderBottomWidth) || 0;
            var inner = { x: r.x + bl, y: r.y + bt,
                w: Math.max(0, r.w - bl - br), h: Math.max(0, r.h - bt - bb) };
            var clipped = clip ? hudIntersect(clip, inner) : inner;
            /* 元素自身 overflow 与祖先 clip 完全不相交（滚动后移到可视区外）：
             * 必须直接跳过整棵子树。旧代码把 null 当成"没有 clip"继续递归，
             * 导致滚出面板的文字反而无裁剪地画在面板外。 */
            if (!clipped) { return; }
            /* 圆角容器（如 .pg-bar 圆角 3px 内裹渐变填充条）：clip 带上圆角，
             * 绘制时用圆角路径裁剪 —— 否则子元素画成直角，圆头/容器底色丢失 */
            var rad = hudRadius(s, inner);
            if (rad > 0) { clipped.rad = Math.min(rad, clipped.w / 2, clipped.h / 2); }
            clip = clipped;
        }
        var opA = parseFloat(s.opacity);
        var alpha = (ctx.alpha == null ? 1 : ctx.alpha) * (isFinite(opA) ? opA : 1);
        var box = clip ? hudIntersect(hudExpand(r, s), clip) : hudExpand(r, s);
        if (!box) { return; }
        if (String(el.tagName).toLowerCase() === 'svg')
        {
            var svg = hudSvgShapes(el, s.color);
            out.push({ key: snap.key, kind: 'svg', el: el, rect: r, alpha: alpha,
                clip: clip, box: box, svg: svg,
                sig: JSON.stringify([snap.sig, alpha, clip, svg]) });
            return;
        }
        if (el.tagName === 'CANVAS')
        {
            out.push({ key: snap.key, kind: 'canvas', el: el, rect: r, alpha: alpha,
                clip: clip, box: box,
                sig: JSON.stringify([[r.x, r.y, r.w, r.h], alpha, clip, this._hudCanvasEpoch || 0]) });
            return;
        }
        if (snap.visible)
        {
            out.push({ key: snap.key, kind: 'node', el: el, s: s, rect: r, text: snap.text,
                tag: el.tagName, alpha: alpha, clip: clip, box: box,
                sig: JSON.stringify([snap.sig, alpha, clip]) });
        }
        this.hudPseudoOp(el, '::before', alpha, clip, out);
        for (var i = 0; i < el.children.length; i++)
        {
            this.hudCollect(el.children[i], { alpha: alpha, clip: clip }, out);
        }
        this.hudCollectScrollbar(el, alpha, clip, out);
        this.hudPseudoOp(el, '::after', alpha, clip, out);
    };

    /* 局部失效：只丢变化元素及其子树的快照，不清整帧缓存。 */
    App.prototype.hudInvalidateSubtree = function (el)
    {
        if (!el || el.nodeType !== 1) { return; }
        var base = el.__hudKey;
        if (base && this._hudSnap)
        {
            delete this._hudSnap[base];
            delete this._hudSnap[base + '::before'];
            delete this._hudSnap[base + '::after'];
        }
        for (var i = 0; i < el.children.length; i++)
        {
            this.hudInvalidateSubtree(el.children[i]);
        }
    };

    /* 把观察器记录转成快照失效；根类变化走整帧失效，其余只丢对应子树。 */
    App.prototype.hudApplyMutations = function (muts, noSchedule)
    {
        var hud = document.getElementById('hud');
        var gl = document.getElementById('gl');
        var full = false;
        for (var i = 0; i < muts.length; i++)
        {
            var m = muts[i];
            var t = m.target;
            if (m.type === 'characterData' && t.parentNode) { t = t.parentNode; }
            if (!t || t === hud || t === gl || t.id === 'seg-overlay') { continue; }
            if (t === document.documentElement || t === document.body)
            {
                full = true;   // 主题类/拖拽状态影响大量样式
                continue;
            }
            if (m.type === 'childList')
            {
                for (var a = 0; a < m.addedNodes.length; a++)
                {
                    this.hudInvalidateSubtree(m.addedNodes[a]);
                }
                for (var r = 0; r < m.removedNodes.length; r++)
                {
                    this.hudInvalidateSubtree(m.removedNodes[r]);
                }
            }
            if (t.nodeType === 1) { this.hudInvalidateSubtree(t); }
            /* 子树内容变化会改变【祖先】的布局（rect/滚动高度）：
             * 典型如选点表 tbody.innerHTML 替换后，.pick-table-body 的高度变了，
             * 但它没有自己的 mutation —— 旧的 rect 快照残留，收集时用旧矩形做裁剪，
             * 新增的行被整批裁掉（弹窗只剩前几行 + 底栏悬空）。这里把祖先链的
             * 自身快照一并失效（只删快照不递归，代价是链长级别的）。 */
            var up = t.parentNode;
            var areaEl = document.getElementById('view-area');
            while (up && up !== areaEl && up !== document.documentElement && up !== document.body)
            {
                var ub = up.__hudKey;
                if (ub && this._hudSnap)
                {
                    delete this._hudSnap[ub];
                    delete this._hudSnap[ub + '::before'];
                    delete this._hudSnap[ub + '::after'];
                }
                up = up.parentNode;
            }
        }
        if (full) { this._hudCacheDirty = true; }
        if (!noSchedule) { this.scheduleHud(); }
    };

    App.prototype.invalidateHud = function ()
    {
        if (!this._hudReady) { return; }
        this._hudCacheDirty = true;   // 主题/视口尺寸等全局变化才走整帧失效
        this.scheduleHud();
    };

    /* 标签 DOM 已在同帧更新完：立即绘制 HUD，取消待执行的 rAF，避免落后一帧。 */
    App.prototype.renderHudNow = function ()
    {
        if (!this._hudReady) { return; }
        if (this._hudRaf)
        {
            if (global.cancelAnimationFrame) { global.cancelAnimationFrame(this._hudRaf); }
            this._hudRaf = 0;
        }
        /* 先消费这一帧已发生的 DOM 变化，再读快照，避免拿到旧比例尺/旧标签 */
        if (this._hudMO && this._hudMO.takeRecords)
        {
            var pending = this._hudMO.takeRecords();
            if (pending.length) { this.hudApplyMutations(pending, true); }
        }
        this.drawHud();
    };

    /* 只合并非跟帧事件的绘制节奏。 */
    App.prototype.scheduleHud = function ()
    {
        if (!this._hudReady || this._hudRaf) { return; }
        var self = this;
        this._hudRaf = global.requestAnimationFrame(function ()
        {
            self._hudRaf = 0;
            self.drawHud();
        });
    };

    /* 后台标签页的 rAF 会被暂停甚至丢弃：若 _hudRaf 停在非零，
     * 之后所有 scheduleHud 都会被去重吞掉、HUD 永久停在旧画面。
     * 页面恢复时强制清掉挂起的 rAF 并重绘一次。 */
    App.prototype.onHudVisibility = function ()
    {
        if (document.hidden)
        {
            if (this._hudRaf && global.cancelAnimationFrame)
            {
                global.cancelAnimationFrame(this._hudRaf);
            }
            this._hudRaf = 0;
        }
        else if (this._hudReady)
        {
            this._hudRaf = 0;
            this.invalidateHud && this.invalidateHud();
            this.renderHudNow();
        }
    };

    /* DOM 变化自动失效样式/布局快照；滚动不改变 DOM，需显式失效。 */
    App.prototype.initHud = function ()
    {
        var area = document.getElementById('view-area');
        var hud = document.getElementById('hud');
        if (!area || !hud) { return; }
        area.classList.add('hud-mode');
        var self = this;
        this._hudSnap = Object.create(null);
        this._hudOps = [];
        this._hudCacheDirty = true;
        this._hudCanvasEpoch = 0;
        this._hudKeySeq = 0;

        /* 后台 rAF 停发兜底 */
        document.addEventListener('visibilitychange', function () { self.onHudVisibility(); });

        var pickbar = document.getElementById('pickbar');
        if (pickbar)
        {
            pickbar.addEventListener('scroll', function () { self.invalidateHud(); });
        }
        /* 配准表格是动态创建的，初始化时还不存在；
         * scroll 不冒泡，但 capture 阶段能捕获后代滚动事件。 */
        area.addEventListener('scroll', function () { self.invalidateHud(); }, true);

        if (global.MutationObserver)
        {
            this._hudMO = new global.MutationObserver(function (muts)
            {
                self.hudApplyMutations(muts, false);
            });
            this._hudMO.observe(area, { subtree: true, attributes: true, childList: true,
                characterData: true, attributeFilter: ['style', 'class', 'id'] });
            this._hudMO.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
            this._hudMO.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        }
        if (global.ResizeObserver)
        {
            this._hudRO = new global.ResizeObserver(function () { self.invalidateHud(); });
            this._hudRO.observe(area);
        }
        this.drawHud();
    };

    /* ---------------- 截图 ---------------- */
    /* 生成 WebGL 画布的位图快照（含双窗分隔线的主题色填充）。
     * 静默截图以此为底图，再叠加 HUD canvas。
     * 双窗分隔线是 DOM 元素，直接截 canvas 截不到，故在这里手工补上；
     * hud-mode 下 HUD 也会画分隔线（同位置同色，叠加无视觉差异）。 */
    App.prototype.grabImage = function ()
    {
        var src = this.canvas;

        if (this.settings.singleView || !this.views || this.views.length < 2)
        {
            return src;
        }

        var r0 = this.views[0].rect;
        var r1 = this.views[1].rect;
        if (!r0 || !r1) { return src; }

        // 两个视图之间的空隙（canvas 像素）
        var gx = r0.x + r0.w;
        var gw = r1.x - gx;
        if (gw <= 0) { return src; }

        var out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;

        var g = out.getContext('2d');
        g.drawImage(src, 0, 0);

        // 取主题里定义的分隔线颜色，保持与界面一致
        var splitColor = 'rgba(88, 166, 255, .42)';
        try
        {
            var v = global.getComputedStyle(document.documentElement)
                .getPropertyValue('--split').trim();
            if (v) { splitColor = v; }
        }
        catch (e) { /* 取不到就用默认值 */ }

        g.fillStyle = splitColor;
        g.fillRect(gx, 0, gw, src.height);

        return out;
    };

    /* 静默像素级截图：视口 HUD 已 canvas 化，截图 = 合成 WebGL + HUD。
     * 纯本地 canvas 合成，无需屏幕捕获授权，输出即屏幕上看到的像素。 */
    App.prototype.screenshot = function ()
    {
        var self = this;
        var stamp = new Date();
        var pad = function (n) { return (n < 10 ? '0' : '') + n; };
        var name = '3DViewer_' + stamp.getFullYear() + pad(stamp.getMonth() + 1) + pad(stamp.getDate()) +
            '_' + pad(stamp.getHours()) + pad(stamp.getMinutes()) + pad(stamp.getSeconds()) + '.png';

        /* 与屏幕同帧：先刷新 WebGL 与 HUD */
        this.renderFrame();
        if (this.onAfterRender) { this.onAfterRender(); }
        else if (this._hudReady) { this.renderHudNow(); }   /* 兜底：onAfterRender 内部已画 HUD */

        var src = this.grabImage();
        var hud = document.getElementById('hud');
        var out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;
        var g = out.getContext('2d');
        g.drawImage(src, 0, 0);
        if (hud && hud.width > 0 && hud.height > 0) { g.drawImage(hud, 0, 0, out.width, out.height); }

        out.toBlob(function (blob)
        {
            if (!blob) { global.MV.ui.setInfo('截图失败：无法生成 PNG', false, 'fail'); return; }
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
            setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
            var msg = '已导出 ' + name + '（浏览器下载目录）';
            var clip = global.navigator && global.navigator.clipboard;
            if (global.ClipboardItem && clip && clip.write)
            {
                clip.write([new global.ClipboardItem({ 'image/png': blob })]).then(function ()
                {
                    global.MV.ui.setInfo(msg + ' · 已复制到剪贴板');
                }, function ()
                {
                    global.MV.ui.setInfo(msg + ' · 剪贴板不可用（file:// 需用 serve.bat 打开）');
                });
            }
            else { global.MV.ui.setInfo(msg + ' · 当前环境不支持剪贴板'); }
        }, 'image/png');
    };

    /* 统一的 Blob 下载：网页拿不到绝对路径，只能交给浏览器下载目录 */
    App.prototype.downloadBlob = function (blob, fileName)
    {
        var url = global.URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        global.setTimeout(function () { global.URL.revokeObjectURL(url); }, 5000);
    };

    /* 批量导出到文件夹：Ctrl/Cmd 多选场景树图层后，逐层写文件到用户选择的目录。
     * 浏览器不支持 showDirectoryPicker（含 file://）时回退为逐个下载。 */
    App.prototype.exportToFolder = async function ()
    {
        var layers = this.getSelectedLayers();
        if (!layers || !layers.length)
        {
            global.MV.ui.setInfo('先在场景树里选中图层（Ctrl/Cmd+点击可多选）');
            return false;
        }
        var E = global.MV.exporters;
        if (!E) { global.MV.ui.setInfo('导出模块未加载'); return false; }

        /* 为每层准备 {blob, name}；mesh→OBJ，points→PLY（保留颜色/标量） */
        var files = [];
        try
        {
            for (var i = 0; i < layers.length; i++)
            {
                var l = layers[i];
                var blob = null, ext = '';
                if (l.kind === 'mesh')
                {
                    blob = E.objText(l.data); ext = 'obj';
                }
                else
                {
                    blob = E.ply(l.data); ext = 'ply';
                }
                if (!blob) { continue; }
                files.push({ name: this.exportName(l, ext), blob: blob });
            }
        }
        catch (err)
        {
            global.MV.ui.setInfo('准备导出失败：' + err.message, false, 'fail');
            return false;
        }
        if (!files.length)
        {
            global.MV.ui.setInfo('没有可导出的图层');
            return false;
        }

        /* 支持 File System Access：选一次目录，逐文件写入 */
        if (global.showDirectoryPicker)
        {
            try
            {
                var dir = await global.showDirectoryPicker();
                for (var f = 0; f < files.length; f++)
                {
                    var fh = await dir.getFileHandle(files[f].name, { create: true });
                    var w = await fh.createWritable();
                    await w.write(files[f].blob);
                    await w.close();
                }
                global.MV.ui.setInfo('已导出 ' + files.length + ' 个文件到文件夹「' + dir.name + '」');
                global.MV.ui.logTiming('批量导出到文件夹', 0, files.length + ' 个文件');
                return true;
            }
            catch (err)
            {
                if (err && err.name === 'AbortError') { return false; }
                global.MV.ui.setInfo('文件夹写入失败，改为逐个下载：' + err.message, false, 'warn');
            }
        }

        /* 回退：逐个触发浏览器下载（无目录选择） */
        for (var d = 0; d < files.length; d++) { this.downloadBlob(files[d].blob, files[d].name); }
        global.MV.ui.setInfo('已逐个下载 ' + files.length + ' 个文件（浏览器下载目录）');
        return true;
    };

    /* 导出当前选中图层；fmt: raw / stl / obj / csv / xyz */
    App.prototype.exportSelected = function (fmt)
    {
        var l = this.getSelected();
        if (!l)
        {
            global.MV.ui.setInfo('先在场景树里选中一个图层');
            return false;
        }

        var E = global.MV.exporters;
        if (!E) { global.MV.ui.setInfo('导出模块未加载'); return false; }

        var blob = null;
        var fileName = '';
        var tExp = global.MV.ui.nowMs();

        try
        {
            if (fmt === 'raw')
            {
                if (!l.sourceFile)
                {
                    throw new Error('该图层没有原始文件（URL 载入或派生的图层）');
                }
                blob = l.sourceFile;
                fileName = l.sourceFile.name;
            }
            else if (fmt === 'stl')
            {
                blob = E.stlBinary(l.data);
                fileName = this.exportName(l, 'stl');
            }
            else if (fmt === 'obj')
            {
                blob = E.objText(l.data);
                fileName = this.exportName(l, 'obj');
            }
            else if (fmt === 'csv')
            {
                blob = E.pointsText(l.data, ',', true);
                fileName = this.exportName(l, 'csv');
            }
            else if (fmt === 'xyz')
            {
                blob = E.pointsText(l.data, ' ', false);
                fileName = this.exportName(l, 'xyz');
            }
            else if (fmt === 'ply')
            {
                blob = E.ply(l.data);
                fileName = this.exportName(l, 'ply');
            }
            else if (fmt === 'pcd')
            {
                blob = E.pcd(l.data);
                fileName = this.exportName(l, 'pcd');
            }
            else if (fmt === 'glb')
            {
                blob = E.glb(l.data);
                fileName = this.exportName(l, 'glb');
            }
            else
            {
                throw new Error('未知的导出格式');
            }
        }
        catch (err)
        {
            global.MV.ui.setInfo('导出失败：' + err.message, false, 'fail');
            return false;
        }

        this.downloadBlob(blob, fileName);
        global.MV.ui.setInfo('已导出 ' + fileName + '（浏览器下载目录）');
        global.MV.ui.logTiming('导出 ' + fmt.toUpperCase(), global.MV.ui.nowMs() - tExp,
            global.MV.memguard ? global.MV.memguard.fmtBytes(blob.size) : (blob.size + ' B'));
        return true;
    };

    /* 用图层名做文件名：去掉路径分隔符等非法字符 */
    App.prototype.exportName = function (layer, ext)
    {
        var base = String(layer.name || 'layer')
            .replace(/[\\/:*?"<>|]+/g, '_')
            .replace(/\s+/g, '_')
            .replace(/\.[^.]*$/, '');

        return (base || 'layer') + '.' + ext;
    };

    /* 恢复默认朝向（回到初始的斜 45° 俯视） */
    App.prototype.resetView = function ()
    {
        if (this.notifyViewLocked('视角回正')) { return; }
        var vi = this.settings.singleView ? 0 : (this.lastActiveView >= 0 ? this.lastActiveView : 0);
        var cams = this.settings.syncCam ? [this.views[0].camera] : [this.views[vi].camera];
        for (var i = 0; i < cams.length; i++)
        {
            cams[i].setOrientation(-Math.PI * 0.25, 0.55);
        }
        this.markDirty();
        global.MV.ui.setInfo('已恢复默认视角');
    };

    /* 凸多边形法向（Newell 法，对含共线点的面也稳定） */
    /* ---------------- 渲染 ---------------- */
    App.prototype.buildContext = function ()
    {
        var ctx = {
            dpr: this.dpr,
            settings: this.settings,
            views: []
        };
        // 全场景包围盒：地面网格与坐标轴统一按它生成，两视图尺寸一致
        ctx.sceneBBox = this.computeBBox(null);

        if (this.settings.singleView)
        {
            var single = [];
            for (var si = 0; si < this.layers.length; si++)
            {
                var sl = this.layers[si];
                if (sl.visible)
                {
                    single.push({ layer: sl, ghost: false });
                }
            }
            var sr = this.views[0].rect;
            ctx.views.push({
                x: sr.x,
                y: sr.y,
                w: sr.w,
                h: sr.h,
                camera: this.views[0].camera,
                layers: single,
                bbox: this.computeBBox(null)
            });
            return ctx;
        }

        for (var vi = 0; vi < this.views.length; vi++)
        {
            var v = this.views[vi];
            var list = [];

            // 绘制顺序很重要：depthFunc 是 LEQUAL，同深度的后画者覆盖先画者。
            // 因此先推 ghost（对面模型），再推本视图主图 —— 保证每窗的主图始终压在叠加层之上。
            // 两窗的「主图」本身不同（左 A / 右 B），所以两个列表的内容顺序天然相反。
            var li, l;

            // 第一轮：叠加的对面模型
            for (li = 0; li < this.layers.length; li++)
            {
                l = this.layers[li];
                if (!l.visible || v.slots[l.slot])
                {
                    continue;
                }
                if (this.settings.ghost && l.slot !== 'S')
                {
                    list.push({ layer: l, ghost: true });
                }
            }

            // 第二轮：本视图主图（后画 = 在上）
            for (li = 0; li < this.layers.length; li++)
            {
                l = this.layers[li];
                if (l.visible && v.slots[l.slot])
                {
                    list.push({ layer: l, ghost: false });
                }
            }

            ctx.views.push({
                x: v.rect.x,
                y: v.rect.y,
                w: v.rect.w,
                h: v.rect.h,
                camera: v.camera,
                layers: list,
                bbox: this.computeBBox(v.slots)
            });
        }
        return ctx;
    };

    /* 兜底自愈：任何图层缺 bbox 都就地补算。
     * 渲染、拾取、视锥剔除、适应视图都依赖它；缺一个就会让整帧抛错，
     * 画面冻结在上一帧 —— 从现象上看就是"某个图层怎么都不显示"。 */
    App.prototype.healBBoxes = function ()
    {
        var fixed = 0;

        for (var i = 0; i < this.layers.length; i++)
        {
            var L = this.layers[i];
            var d = L ? L.data : null;
            if (!d || !d.positions || d.positions.length < 3) { continue; }

            if (d.bbox && d.bbox.min && d.bbox.max && isFinite(d.bbox.min[0])) { continue; }

            var mnx = Infinity, mny = Infinity, mnz = Infinity;
            var mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
            var p = d.positions;

            for (var k = 0; k < p.length; k += 3)
            {
                var x = p[k], y = p[k + 1], z = p[k + 2];
                if (x < mnx) { mnx = x; }
                if (y < mny) { mny = y; }
                if (z < mnz) { mnz = z; }
                if (x > mxx) { mxx = x; }
                if (y > mxy) { mxy = y; }
                if (z > mxz) { mxz = z; }
            }

            if (isFinite(mnx))
            {
                d.bbox = { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] };
                fixed++;
            }
        }
        return fixed;
    };

    App.prototype.renderFrame = function ()
    {
        /* resize() 会同步调用这里补画，而 tick 里也会调 —— 加一层重入保护，
         * 避免极端时序下同一帧被绘制两次（也顺带防止将来互相调用成环）。 */
        if (this._inFrame) { return; }
        this._inFrame = true;
        try { this.renderFrameInner(); }
        finally { this._inFrame = false; }

        /* 比例尺跟着视口走：相机移动、分栏拖动、窗口缩放都会经过这里 */
        this.updateScaleHud();
        /* HUD 不在这里每帧重绘：drawHud 含大量 getComputedStyle/getBoundingClientRect
         * （强制同步布局），每帧调用会让拾取/拖动明显卡顿。改由 onAfterRender
         * （uiFrameMarks，仅 dirty 帧）与非 dirty 变化点显式触发。 */
    };

    /* 取 1 / 2 / 5 × 10^n 里最接近 v 的那个，用作"整"刻度值 */
    function niceLength(v)
    {
        if (!(v > 0) || !isFinite(v)) { return 0; }
        var e = Math.floor(Math.log(v) / Math.LN10);
        var base = Math.pow(10, e);
        var f = v / base;
        var m = (f < 1.5) ? 1 : (f < 3.5) ? 2 : (f < 7.5) ? 5 : 10;
        return m * base;
    }

    /* 刻度文字：避免出现 1.0000001 这类小数尾巴 */
    function fmtScaleLen(v)
    {
        if (v >= 100) { return String(Math.round(v)); }
        if (v >= 10) { return String(Math.round(v * 10) / 10); }
        if (v >= 1) { return String(Math.round(v * 100) / 100); }
        if (v >= 0.01) { return String(Math.round(v * 1000) / 1000); }
        return v.toExponential(1);
    }

    /* 亮出「像素尺寸」，3 秒后淡出。
     *
     * 只在**视口尺寸真正变化**时调用（resize）。到期判断放在每帧的
     * updateScaleHud 里做，用时间戳而不是 setTimeout：
     *   - resize 会连续触发（拖分栏、窗口缩放），定时器会被反复重置；
     *   - 页面在后台时 setTimeout 可能被节流，时间戳不受影响。
     * 旋转 / 缩放不改变视口尺寸，因此不会打扰。 */
    App.prototype.flashPixelSize = function ()
    {
        if (!this._hud) { return; }

        var until = Date.now() + 3000;
        for (var i = 0; i < this._hud.length; i++)
        {
            var h = this._hud[i];
            if (!h || !h.px) { continue; }
            h.pxUntil = until;
            h.px.classList.remove('is-off');
        }
    };

    /* 视口尺寸是否变了（边沿检测）。用它驱动"显示 3 秒"，而不是让 resize 去推：
     * resize / ResizeObserver 在拖拽时会高频触发，每次推 3 秒等于永远不隐藏。 */
    function sizeChanged(h, wCss, hCss)
    {
        var key = Math.round(wCss) + 'x' + Math.round(hCss);
        if (h.lastSize === key) { return false; }
        h.lastSize = key;
        return true;
    }

    /* 视口右下角：比例尺（当前缩放下 86 CSS px 对应的世界长度取整）+ 视口像素尺寸。
     * 双窗各一个、单窗只留左边那个；DOM 写入按值变化去重，避免每帧触发重排。 */
    App.prototype.updateScaleHud = function ()
    {
        if (!this._hud)
        {
            this._hud = [
                { box: document.getElementById('scale-hud-0'),
                  bar: null, label: null, px: null, last: '' },
                { box: document.getElementById('scale-hud-1'),
                  bar: null, label: null, px: null, last: '' }
            ];
            for (var k = 0; k < 2; k++)
            {
                var b = this._hud[k].box;
                if (!b) { continue; }
                this._hud[k].bar = b.querySelector('.hud-bar');
                this._hud[k].label = b.querySelector('.hud-label');
                this._hud[k].px = document.getElementById('scale-px-' + k);
            }

            /* 首次建立时亮一次，让用户知道这里有尺寸信息 */
            this.flashPixelSize();
        }

        var dpr = this.dpr || 1;
        var hudChanged = false;

        for (var i = 0; i < 2; i++)
        {
            var h = this._hud[i];
            var v = this.views[i];
            if (!h || !h.box || !v || !v.rect || !v.camera) { continue; }

            var r = v.rect;
            /* 单窗时视图 1 的 rect 是 1×1 的占位，直接按"不可见"处理 */
            var show = (r.w > 8 && r.h > 8) && !(this.settings.singleView && i === 1);
            if (!show)
            {
                if (h.last !== 'hidden')
                {
                    h.box.classList.add('hidden');
                    if (h.px) { h.px.classList.add('hidden'); }
                    h.last = 'hidden';
                    hudChanged = true;
                }
                continue;
            }
            if (h.last === 'hidden') { hudChanged = true; }
            h.box.classList.remove('hidden');
            var wCss = r.w / dpr;
            var hCss = r.h / dpr;

            if (h.px)
            {
                h.px.classList.remove('hidden');

                /* 视口尺寸一变就把到期时间推后 3 秒并亮起（拖分栏时持续显示） */
                if (sizeChanged(h, wCss, hCss))
                {
                    h.pxUntil = Date.now() + 3000;
                    h.px.classList.remove('is-off');
                    hudChanged = true;
                }
                /* 到期隐藏；尺寸不再变化时 3 秒后走到这里 */
                else if (h.pxUntil && Date.now() > h.pxUntil)
                {
                    h.px.classList.add('is-off');
                    h.pxUntil = 0;
                    hudChanged = true;
                }
            }

            /* 每 CSS 像素对应的世界长度：视口高 / (2·d·tan(fov/2))。
             * 这是垂直于视线方向的比例，对透视相机足够准；
             * 斜看时的透视缩短不参与计算，比例尺标注的是"屏幕尺度"。 */
            var cam = v.camera;
            var fov = cam.fov || 0.785;
            var pxPerUnit = hCss / (2 * Math.max(1e-6, cam.distance) * Math.tan(fov * 0.5));

            var targetPx = 86;
            var nice = niceLength(targetPx / pxPerUnit);
            var barPx = Math.max(8, Math.round(nice * pxPerUnit));

            var labelTxt = fmtScaleLen(nice);
            var pxTxt = Math.round(wCss) + ' × ' + Math.round(hCss) + ' px';

            /* 边距 14 CSS px；rect 是设备像素，换算成 CSS 像素。
             * 比例尺贴**右下**，像素尺寸贴**左下**。 */
            var barLeft = Math.round((r.x + r.w) / dpr - 14);
            var barTop = Math.round((r.y + r.h) / dpr - 14);
            var pxLeft = Math.round(r.x / dpr + 14);
            var pxTop = Math.round((r.y + r.h) / dpr - 14);

            /* 位置也纳入去重：每帧写 left/top 会触发样式重算，静止时不该有开销 */
            var key = barPx + '|' + labelTxt + '|' + pxTxt + '|' +
                      barLeft + '|' + barTop + '|' + pxLeft + '|' + pxTop;

            if (h.last !== key)
            {
                h.last = key;
                h.bar.style.width = barPx + 'px';
                h.label.textContent = labelTxt;
                h.box.style.left = barLeft + 'px';
                h.box.style.top = barTop + 'px';
                if (h.px)
                {
                    h.px.textContent = pxTxt;
                    h.px.style.left = pxLeft + 'px';
                    h.px.style.top = pxTop + 'px';
                }
                hudChanged = true;
            }
        }

        /* 比例尺变了就同帧消费 DOM 变更：等下一帧 rAF 会让 HUD 落后相机一格，
         * 连续缩放时看起来就是新旧刻度叠在一起。 */
        if (hudChanged && this._hudReady) { this.renderHudNow(); }
    };

    App.prototype.renderFrameInner = function ()
    {
        // 入口处再兜一次：无论谁调用 renderFrame，缺 bbox 都不会崩
        this.healBBoxes();

        if (!this.renderer || !this.renderer.ready)
        {
            return;
        }
        var ctx = this.buildContext();
        this.renderer.render(ctx);
        this.lastStats = this.renderer.stats;

        if (this.renderer.glError && !this.glErrorShown)
        {
            this.glErrorShown = true;
            global.MV.ui.setInfo('WebGL 错误 code=0x' + this.renderer.glError.toString(16));
        }

        global.MV.ui.updateColorBar();
        this.drawAxisCube();

        if (this.debug && this.layers.length)
        {
            var l0 = this.layers[0];
            var g0 = l0.gpu || {};
            global.MV.ui.setInfo('dbg meshA=' + this.renderer.meshA.pos +
                ' lineA=' + this.renderer.lineA.pos +
                ' pointA=' + this.renderer.pointA.pos +
                ' show=' + (l0.showFaces ? 'F' : '-') + (l0.showWire ? 'W' : '-') + (l0.showVerts ? 'V' : '-') +
                ' wc=' + (g0.wireCount || 0) +
                ' vc=' + (g0.vertCount || 0) +
                ' nc=' + (g0.normalCount || 0) +
                ' idx=' + (this.renderer && this.renderer.idxOk === false ? 'BAD' : 'ok') +
                ' blocks=' + (this.lastStats.chunksDrawn || 0) + '/' + (this.lastStats.chunksTotal || 0) +
                ' calls=' + this.lastStats.meshCalls + '/' + this.lastStats.wireCalls + '/' +
                this.lastStats.vertCalls + '/' + this.lastStats.normalCalls + '/' +
                (this.lastStats.boundaryCalls || 0) +
                ' sync=' + (this.settings.syncCam ? ('v' + this.lastActiveView) : 'off') +
                ' c0=' + this.camTag(0) + ' c1=' + this.camTag(1) +
                ' err=' + (this.renderer.glError || 0));
        }
    };

    App.prototype.camTag = function (vi)
    {
        var c = this.views[vi].camera;
        return (c.yaw * 180 / Math.PI).toFixed(0) + '/' + (c.pitch * 180 / Math.PI).toFixed(0) +
            '/' + c.distance.toFixed(1);
    };

    App.prototype.tick = function (now)
    {
        requestAnimationFrame(this.tickBound);

        // 尺寸测量已改为事件驱动（window.resize / ResizeObserver）：
        // 原先每帧读 clientWidth 会强制浏览器 flush 布局，144Hz 下每秒 144 次。
        // updateRects 是纯计算，保留每帧调用以覆盖单双窗切换。
        this.updateRects();

        /* 比例尺与像素尺寸每帧都要跟上（相机移动、分栏拖动）。
         * 而且"3 秒淡出"的到期判断也在这里 —— 画面静止时 renderFrame 不跑，
         * 靠它触发就永远等不到淡出。 */
        this.updateScaleHud();

        if (this.dirty)
        {
            this.healBBoxes();
            this.renderFrame();
            this.dirty = false;

            /* 逐帧叠加层（N-N 序号标签）必须和画面同帧更新。
             *
             * 挂在这里而不是自己起 rAF/定时器：自带节流的 DOM 叠加层会落后于
             * 相机（实测 50ms 定时器在拖视角时肉眼可见地"黏"在后面），
             * 而且这一帧的相机矩阵此刻才是定稿的，投影结果与画面严格一致。 */
            if (this.onAfterRender) { this.onAfterRender(); }
        }

        this.frameCount++;
        if (now - this.fpsStamp >= 500)
        {
            this.fps = Math.round(this.frameCount * 1000 / Math.max(now - this.fpsStamp, 1));
            this.frameCount = 0;
            this.fpsStamp = now;
        }

        if (now - this.statStamp >= 400)
        {
            this.statStamp = now;
            var rs = this.renderer && this.renderer.stats;
            var detail = rs ? (' · ' + rs.chunksDrawn + '/' + rs.chunksTotal +
                ' chunks · L' + rs.lod0 + '/' + rs.lod1 + '/' + rs.lod2) : '';
            global.MV.ui.setStats(this.fps, this.layers.length, this.lastStats.triangles, this.lastStats.points, detail);
        }
    };

    /* ---------------- 交互 ---------------- */
    App.prototype.viewIndexAt = function (clientX)
    {
        if (this.settings.singleView)
        {
            return 0;
        }
        var r = this.canvas.getBoundingClientRect();
        var ratio = this.settings.splitRatio;
        if (!(ratio > 0 && ratio < 1)) { ratio = 0.5; }
        return (clientX - r.left) < r.width * ratio ? 0 : 1;
    };

    /* 主题：同步 CSS（body class）与 WebGL 画布底色 */
    /* 从 CSS 变量取一条颜色 → [r,g,b] 0..1。支持 #rgb / #rrggbb；取不到回退 fallback。 */
    function cssTri(name, fallback)
    {
        var raw = (global.getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim();
        if (raw.charAt(0) === '#')
        {
            var h = raw;
            if (h.length === 4) { h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3]; }
            return [parseInt(h.substr(1, 2), 16) / 255, parseInt(h.substr(3, 2), 16) / 255, parseInt(h.substr(5, 2), 16) / 255];
        }
        return fallback;
    }

    App.prototype.setTheme = function (light)
    {
        light = !!light;
        this.settings.themeLight = light;
        /* 先把 HTML 主题标记落到位（class 与 palette 属性都在 <html> 上），
         * 之后再读 computed CSS 变量，保证画布/网格/ghost 取到的是目标主题的色，
         * 而不是旧值。 */
        if (global.MV.ui && global.MV.ui.applyTheme)
        {
            global.MV.ui.applyTheme(light);
        }

        // 与 CSS 派生色对齐；用户没自定义背景时才套主题色（自定义过就保留）
        if (!this.settings.bgCustom)
        {
            this.settings.bg = cssTri('--canvas-clear', light ? [0.933, 0.945, 0.961] : [0.051, 0.067, 0.090]);
            var bgInp = document.getElementById('opt-bg');
            if (bgInp)
            {
                var cv = (global.getComputedStyle(document.documentElement).getPropertyValue('--canvas-clear') || '').trim();
                if (cv) { bgInp.value = cv; }
            }
        }

        // 网格 / ghost 由 WebGL 画，跟着主题的 CSS 变量走
        if (this.renderer)
        {
            this.renderer.gridColor = cssTri('--grid', light ? [0.72, 0.76, 0.82] : [0.22, 0.26, 0.32]);
            this.renderer.ghostColor = cssTri('--ghost', light ? [0.42, 0.47, 0.55] : [0.62, 0.68, 0.78]);
            var ga = parseFloat(global.getComputedStyle(document.documentElement).getPropertyValue('--ghost-alpha'));
            this.renderer.ghostAlpha = isFinite(ga) ? ga : (light ? 0.26 : 0.16);
        }

        /* 图层色跟着主题走：换到对应色卡的同索引位置。放在 CSS 变量生效之后。 */
        this.recolorLayers();

        /* 范围条/标量条等 canvas 控件要随主题重画；延后到 rAF 与 HUD 合并为一帧一次。 */
        var selfTheme = this;
        global.requestAnimationFrame(function ()
        {
            if (global.MV.ui && global.MV.ui.renderProps)
            {
                global.MV.ui.renderProps();
            }
            if (selfTheme.scheduleHud) { selfTheme.scheduleHud(); }
        });
        try
        {
            global.localStorage.setItem('viewer3d.theme', light ? 'light' : 'dark');
        }
        catch (e) { /* file:// 下可能禁用 */ }

        this.markDirty();
        /* HUD 颜色来自 computed style，主题切换后要重画；rAF 节流避免连点卡顿。 */
        if (this.scheduleHud) { this.scheduleHud(); }
    };

    /* 配色方案（palette）：default / steel / emerald / amber / acc。
     * 只改 <html data-pal> 并复用 setTheme 重取画布派生色，结构/布局不变。 */
    App.prototype.applyPalette = function (pal)
    {
        pal = (pal || 'default').toLowerCase();
        var ok = ['default', 'emerald', 'amber', 'blueprint'];
        if (ok.indexOf(pal) < 0) { pal = 'default'; }
        this.settings.palette = pal;
        if (pal === 'default') { document.documentElement.removeAttribute('data-pal'); }
        else { document.documentElement.setAttribute('data-pal', pal); }
        try { global.localStorage.setItem('viewer3d.pal', pal); } catch (e) { /* ignore */ }
        var sel = document.getElementById('opt-pal'); if (sel) { sel.value = pal; }
        if (global.MV.ui && global.MV.ui.syncSegmented) { global.MV.ui.syncSegmented(); }
        this.setTheme(this.settings.themeLight);
    };


    /* 相机锁有两个来源：框选临时锁与用户锁定；任一为真都禁止视角操作。 */
    App.prototype._syncCameraLock = function ()
    {
        this.cameraLockSeg = !!this.cameraLockSeg;
        this.cameraLockUser = !!this.cameraLockUser;
        this.cameraLocked = this.cameraLockSeg || this.cameraLockUser;
        /* 准星跟随所有取点类工具，不跟随用户视角锁。 */
        if (typeof this._syncPickCursor === 'function') { this._syncPickCursor(); }
    };

    App.prototype.setCameraLock = function (on)
    {
        this.cameraLockSeg = !!on;
        this._syncCameraLock();
    };

    /* 用户锁定：按钮与 L 共用；提示走状态栏，不进截图/HUD 合成。 */
    App.prototype.setUserViewLock = function (on)
    {
        var next = !!on;
        if (this.userViewLocked === next) { return next; }
        this.userViewLocked = next;
        this.cameraLockUser = next;
        this._syncCameraLock();

        if (global.MV.ui && global.MV.ui.syncViewLock) { global.MV.ui.syncViewLock(next); }
        if (global.MV.ui && global.MV.ui.setInfo)
        {
            global.MV.ui.setInfo(next
                ? '视角已锁定：拖动 / 滚轮 / 立方体 / 适应 / 回正 / 视角切换暂不可用；拾取 / 配准等工具照常可用，按 L 或点「锁定」按钮解锁'
                : '视角已解锁', true);
        }
        return next;
    };

    /* 被拦截的操作统一提示；1.5s 节流，避免连续拖动刷屏。 */
    App.prototype.notifyViewLocked = function (action)
    {
        if (!this.userViewLocked) { return false; }
        var now = Date.now ? Date.now() : 0;
        if (now - (this._lastLockHint || 0) < 1500) { return true; }
        this._lastLockHint = now;
        if (global.MV.ui && global.MV.ui.setInfo)
        {
            global.MV.ui.setInfo('视角已锁定：' + (action || '该操作') + '暂不可用，按 L 或点「锁定」按钮解锁', true);
        }
        return true;
    };

    App.prototype.bindPointer = function ()
    {
        var self = this;
        var canvas = this.canvas;

        canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });

        canvas.addEventListener('pointerdown', function (e)
        {
            if (self.cameraLocked)
            {
                if (!self.userViewLocked)
                {
                    self.notifyViewLocked('拖动视角');
                    return;                      // 框选临时锁：视口整体让给框选工具
                }
                /* 用户锁只锁相机：左键单击仍要选层 / 拾取 / 取点，
                 * 只是不能再借此启动旋转或平移。记下轻量单击状态交给 endDrag。 */
                if (e.button === 0)
                {
                    self.lastActiveView = self.viewIndexAt(e.clientX);
                    self.drag = {
                        vi: self.lastActiveView,
                        mode: 'orbit',
                        x: e.clientX,
                        y: e.clientY,
                        sx: e.clientX,
                        sy: e.clientY,
                        moved: 0,
                        viewLocked: true
                    };
                    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
                }
                return;
            }
            if (e.button !== 0 && e.button !== 1 && e.button !== 2)
            {
                return;
            }
            var vi = self.viewIndexAt(e.clientX);
            self.lastActiveView = vi;
            self.drag = {
                vi: vi,
                mode: (e.button === 0) ? 'orbit' : 'pan',
                x: e.clientX,
                y: e.clientY,
                sx: e.clientX,
                sy: e.clientY,
                moved: 0
            };
            try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
            canvas.classList.add('dragging');
            e.preventDefault();
        });

        canvas.addEventListener('pointermove', function (e)
        {
            var d = self.drag;
            if (!d)
            {
                return;
            }
            var dx = e.clientX - d.x;
            var dy = e.clientY - d.y;
            d.x = e.clientX;
            d.y = e.clientY;
            d.moved += Math.abs(dx) + Math.abs(dy);

            if (d.viewLocked)
            {
                /* 真正拖动了才提示，单击取点不打扰；相机保持不动。 */
                if (d.moved >= 5) { self.notifyViewLocked('拖动视角'); }
                return;
            }

            var cam = self.views[d.vi].camera;
            if (d.mode === 'orbit')
            {
                cam.orbit(dx, dy);
            }
            else
            {
                cam.pan(dx, dy, self.cssH);
            }

            self.markDirty();
        });

        function endDrag(e)
        {
            if (!self.drag)
            {
                return;
            }
            var d = self.drag;
            self.drag = null;
            canvas.classList.remove('dragging');
            try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }

            /* Ctrl + 单击，或点过「重设旋转中心」按钮后的单击：拾取表面点作为新的旋转中心。
             *
             * `suppressPick` 由上层（N-N 选点模式）设置：那时左键单击的语义是
             * "选一个配准点"，不能再顺手改旋转中心、也不能加拾取点 ——
             * 否则同一次单击会同时被两个功能接走。app 不判断 UI 的模式，
             * 只认这个开关（分层：下层提供能力，开关由上层控制）。 */
            var still = d.mode === 'orbit' && (d.moved || 0) < 5;

            /* 视口里「点中某个图层」就把它设为当前对象。
             *
             * W / N / V / B 这些快捷键原来是作用在 app.getSelected() 上的，
             * 而 getSelected() 只跟左侧树的选中项走 —— 用户在视口里对着 B 图层
             * 选点、移动之后按 W，线框却开在树里上一次选中的那个图层上，
             * 看起来像"快捷键没反应"。
             *
             * 只在「没拖动过的单击」时做，避免旋转视角时不停 raycast。 */
            if (still && self.selectLayer)
            {
                var hitSel = self.rayPick ? self.rayPick(d.sx, d.sy) : null;
                var hitLayer = hitSel && hitSel.layer;
                /* 点云用十字形判定，点在点之间的空白处不会命中；
                 * 这种情形退回到「bbox 屏幕投影」宽松判定，
                 * 保证用户点哪块数据就选中哪一层。 */
                if (!hitLayer && self.pickLayerLoose)
                {
                    hitLayer = self.pickLayerLoose(d.sx, d.sy);
                }
                if (hitLayer && (!self.getSelected || self.getSelected() !== hitLayer))
                {
                    self.selectLayer(hitLayer.id);
                }
            }
            var wantPick = (e.ctrlKey || self.pickMode) && still && !self.suppressPick;
            if (wantPick)
            {
                self.pickMode = false;
                canvas.style.cursor = '';
                self._syncPickCursor();
                self.pickTarget(d.sx, d.sy);
            }
            else if (self.pickInfo && still && !self.suppressPick)
            {
                self.addPickPoint(d.sx, d.sy);
            }
        }

        canvas.addEventListener('pointerup', endDrag);
        canvas.addEventListener('pointercancel', endDrag);

        canvas.addEventListener('wheel', function (e)
        {
            if (self.cameraLocked)
            {
                e.preventDefault();
                self.notifyViewLocked('滚轮缩放');
                return;                      // 锁定期间不响应缩放
            }

            e.preventDefault();
            var vi = self.viewIndexAt(e.clientX);
            self.lastActiveView = vi;
            var cam = self.views[vi].camera;
            var delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
            cam.zoom(delta);
            self.markDirty();
        }, { passive: false });

        canvas.addEventListener('dblclick', function (e)
        {
            /* 拾取模式 / N-N 选点模式下双击仍作"取点"，不重设旋转中心：
             * 双击必然伴随两次单击，那两次已经各自取了一个点。 */
            if (self.pickInfo || self.suppressPick)
            {
                return;
            }
            if (self.userViewLocked)
            {
                self.notifyViewLocked('重设旋转中心');
                return;
            }

            // 双击模型表面 → 在该处重设旋转中心；双击空白 → 视图自适应
            var hit = self.rayPick ? self.rayPick(e.clientX, e.clientY) : null;
            if (hit)
            {
                self.views[self.viewIndexAt(e.clientX)].camera.target = hit.pos.slice();
                self.markDirty();
                global.MV.ui.setInfo('旋转中心已设为 (' +
                    hit.pos[0].toFixed(2) + ', ' + hit.pos[1].toFixed(2) + ', ' +
                    hit.pos[2].toFixed(2) + ')');
                return;
            }
            self.fitView(self.viewIndexAt(e.clientX), true, null, FIT_TOKEN);
        });
    };

    App.prototype.bindKeys = function ()
    {
        /* 键位表与守卫统一在 js/keys.js：这里只负责触发初始化。
         * 这里曾挂着一个 window keydown 处理 F/W/N/P/Delete/Esc，
         * 现已全部搬走，避免同一个键两处响应。 */
        if (global.MV.keys && global.MV.keys.init) { global.MV.keys.init(); }
    };


    /* ---------------- 启动 ---------------- */
    global.MV.App = App;

    // 安装下层模块提供的 App 方法（拾取 / 视角器 / 拖放）
    if (global.MV.algo && global.MV.algo.installAppMethods) { global.MV.algo.installAppMethods(); }
    if (global.MV.render && global.MV.render.installAppMethods) { global.MV.render.installAppMethods(); }
    if (global.MV.ui && global.MV.ui.installAppMethods) { global.MV.ui.installAppMethods(); }

    // 下层模块的 UI 通知钩子（分层契约：下层不直接调 MV.ui）
    var uiHooks = {
        notify: global.MV.ui.setInfo,
        refreshTree: global.MV.ui.renderTree,
        refreshProps: global.MV.ui.renderProps,
        renderPickBar: global.MV.ui.renderPickBar,
        // 裁剪应用后回收源图层显存
        releaseGpu: function (layer)
        {
            if (global.MV.app && global.MV.app.renderer && layer)
            {
                global.MV.app.renderer.releaseLayer(layer);
            }
        },
        // 裁剪交互用的三件事：canvas、选择框 DOM、按钮状态 —— 都由界面层实现
        canvas: function () { return document.getElementById('gl'); },
        createOverlay: global.MV.ui.createSegOverlay,
        syncSegButtons: global.MV.ui.syncSegButtons,
        segState: global.MV.ui.updateSegBar,
        cameraLock: function (on) { global.MV.app.setCameraLock(on); }
    };
    if (global.MV.algo && global.MV.algo.bindHooks) { global.MV.algo.bindHooks(uiHooks); }
    if (global.MV.ioBindHooks) { global.MV.ioBindHooks(uiHooks); }
    if (global.MV.render && global.MV.render.bindHooks)
    {
        global.MV.render.bindHooks({
            refreshTree: global.MV.ui.renderTree, notify: global.MV.ui.setInfo,
            refreshProps: global.MV.ui.renderProps, progress: global.MV.ui.setProgress,
            invalidate: function () { if (global.MV.app) { global.MV.app.markDirty(); } } });
    }

    window.addEventListener('load', function ()
    {
        var app = new App();
        global.MV.app = app;
        app.init();

        // file:// 下 Worker / fetch 不可用会静默降级到主线程，记一条日志避免被误判为卡顿
        if (global.location.protocol === 'file:')
        {
            global.MV.ui.setInfo('以 file:// 打开，Worker 与本地文件读取受限，已回退主线程；建议运行 serve.bat 启用全部功能', false, 'warn');
        }

        // ?tab=view 落到视图设置 Tab（config 此时已建立）
        var cfgTab = (global.MV.config || {}).tab;
        if ((cfgTab === 'view' || cfgTab === 'props') &&
            global.MV.ui && global.MV.ui.showSideTab)
        {
            global.MV.ui.showSideTab(cfgTab);
        }

        // 恢复上次选的主题（默认深色）
        var savedTheme = null;
        try { savedTheme = global.localStorage.getItem('viewer3d.theme'); } catch (e) { /* ignore */ }
        // URL 优先：?theme=light / ?theme=dark（便于截图与分享）
        var qs = global.location.search || '';
        if (qs.indexOf('theme=light') >= 0) { savedTheme = 'light'; }
        if (qs.indexOf('theme=dark') >= 0) { savedTheme = 'dark'; }
        app.setTheme(savedTheme === 'light');

        // 配色方案：?pal= 优先，其次 localStorage（head 里已预打 data-pal，这里对齐状态）
        var savedPal = null;
        try { savedPal = global.localStorage.getItem('viewer3d.pal'); } catch (e) { /* ignore */ }
        try { savedPal = (new URLSearchParams(global.location.search)).get('pal') || savedPal; } catch (e) { /* ignore */ }
        app.applyPalette(savedPal && savedPal !== 'default' ? savedPal : (document.documentElement.getAttribute('data-pal') || 'default'));

        // 裁剪交互接线：algo 只提供纯逻辑，按钮与键盘都在这里绑
        (function bindSegmentUi()
        {
            var A = global.MV.algo;
            if (!A)
            {
                return;
            }

            function on(id, fn)
            {
                var el = document.getElementById(id);
                if (el) { el.addEventListener('click', fn); }
            }

            var themeBtn = document.getElementById('btn-theme');
            if (themeBtn)
            {
                themeBtn.addEventListener('click', function ()
                {
                    app.setTheme(!app.settings.themeLight);
                });
            }

            var palSel = document.getElementById('opt-pal');
            if (palSel)
            {
                palSel.addEventListener('change', function () { app.applyPalette(palSel.value); });
            }

            // Shift+T 轮换配色方案（在输入框内不拦截）
            global.addEventListener('keydown', function (e)
            {
                if (!(e.shiftKey && (e.key === 'T' || e.key === 't'))) { return; }
                var tag = (e.target && e.target.tagName || '').toLowerCase();
                if (tag === 'input' || tag === 'select' || tag === 'textarea') { return; }
                e.preventDefault();
                var order = ['default', 'emerald', 'amber', 'blueprint'];
                var i = order.indexOf(app.settings.palette || 'default');
                app.applyPalette(order[(i + 1) % order.length]);
            });

            on('btn-seg', function () { A.setMode('rect'); });
            on('seg-btn-rect', function () { A.setMode('rect'); });
            on('seg-btn-poly', function () { A.setMode('poly'); });
            on('seg-btn-preview', function () { A.togglePreview(); });
            on('seg-btn-append', function () { A.beginAppend(); });
            on('seg-btn-apply', function () { A.applySplit(); });
            on('seg-btn-undo', function () { A.undoSelection(); });
            on('seg-btn-exit', function () { A.cancelEdit(); });

            window.addEventListener('keydown', function (ev)
            {
                if (A.currentMode() && (ev.ctrlKey || ev.metaKey) && (ev.key === 'z' || ev.key === 'Z'))
                {
                    ev.preventDefault();
                    A.undoSelection();
                    return;
                }

                if (A.onKey(ev) && (ev.key === ' ' || ev.code === 'Space'))
                {
                    // 应用后把焦点从按钮挪走，避免下一次空格又触发按钮 click
                    var ae = document.activeElement;
                    if (ae && ae.blur)
                    {
                        ae.blur();
                    }
                }
            });

            if (A.demoIfRequested) { A.demoIfRequested(); }

        })();
    });

})(window);
