/* [L6·编排] app.js — 状态 / 图层 / 加载 / 输入分派 / 渲染循环
 * 依赖：core / algo / io / render / ui
 * 含：快捷键表、拾取/裁剪交互与 Worker 桥接（原 algo.js）
 * 导出：MV.app / MV.algo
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
        { k: 'Ctrl+g', g: '图层', label: '将选中图层分组',
            run: function (a) { a.groupSelectedLayers(); } },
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
            '<tr><td><kbd>Space</kbd></td><td>拾取：暂停 / 继续取点；裁剪：浏览 / 继续框选</td></tr>' +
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

    function blurFocusedControl()
    {
        var ae = document.activeElement;
        if (ae && ae.blur) { ae.blur(); }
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
        /* 只有正在打字的输入框让位；下拉/按钮/复选框都不拦快捷键。 */
        if (inEditable(e)) { return; }

        /* 模式内空格：裁剪优先，其次拾取。
         * 捕获阶段吃掉事件，避免空格同时触发焦点按钮 click 或裁剪模块的第二份监听。 */
        if ((e.key === ' ' || e.code === 'Space') &&
            !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey)
        {
            var algo = global.MV && global.MV.algo;
            if (algo && algo.currentMode && algo.currentMode())
            {
                e.preventDefault();
                e.stopImmediatePropagation();
                if (algo.toggleSpaceBrowse) { algo.toggleSpaceBrowse(); }
                blurFocusedControl();
                return;
            }

            var aMode = app();
            if (aMode && aMode.pickInfo)
            {
                e.preventDefault();
                e.stopImmediatePropagation();
                aMode.setPickSuspended(!aMode.pickSuspended);
                blurFocusedControl();
                return;
            }
        }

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
        this.pickSuspended = false;  // 拾取模式内空格暂停取点，保留已有点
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
            pointScale: 1.0,
            globalPointSize: 3     /* 图层未单独调整点大小时继承此值 */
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
                    Promise.resolve(self.rayPick(x, y)).then(function (hit)
                    {
                        if (hit) { self.addPickPoint(x, y, hit); }
                    });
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
        });
        this.cubeCanvas.addEventListener('mouseleave', function ()
        {
            self.cubeHover = null;
            self.drawAxisCube();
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

        // 服务运行期间从 cmd 输入的 load 命令，由页面轮询 /commands 接收
        this.startCommandPolling();

        // ?scenario=/scenario：按 JSON 场景自动执行并回传截图 / 报告
        var scenarioUrl = params.get('scenario');
        if (scenarioUrl)
        {
            this.runScenario(scenarioUrl);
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
            // /file?path=... 这类地址的末段没有文件名，优先从 path 参数取 basename
            var name = nameHint;
            if (!name)
            {
                var pm = /[?&]path=([^&]+)/.exec(url);
                if (pm)
                {
                    try { name = decodeURIComponent(pm[1]).split(/[\\/]/).pop(); }
                    catch (e) { name = pm[1].split(/[\\/]/).pop(); }
                }
            }
            name = name || decodeURIComponent((url.split('/').pop() || 'model').split('?')[0]);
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

    /* 运行时命令：serve.bat 的 cmd 窗口里输入 load <path> [slot] 后，
     * 服务端放入 /commands 队列；页面每秒取一次并串行导入，避免并发 addFiles。 */
    App.prototype.startCommandPolling = function ()
    {
        if (this._commandTimer || global.location.protocol === 'file:')
        {
            return;
        }
        var self = this;
        this._commandTimer = global.setInterval(function ()
        {
            global.fetch('/commands', { cache: 'no-store' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (data)
                {
                    var cmds = data && data.commands;
                    if (!cmds || !cmds.length) { return; }
                    var chain = Promise.resolve();
                    for (var i = 0; i < cmds.length; i++)
                    {
                        (function (cmd)
                        {
                            if (!cmd || !cmd.path) { return; }
                            chain = chain.then(function ()
                            {
                                return self.loadFromUrl(
                                    '/file?path=' + encodeURIComponent(cmd.path),
                                    cmd.slot || 'A');
                            }).catch(function () { /* 单条失败不影响后续 */ });
                        })(cmds[i]);
                    }
                })
                .catch(function () { /* 服务未就绪时静默重试 */ });
        }, 1000);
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
        'opacity', 'pointSize', 'pointSizeCustom', 'pointColorMode', 'sfIndex', 'sfMin', 'sfMax', 'sfRamp',
        'gs', 'shadeMode', 'showFaces', 'showWire', 'showVerts', 'showBoundary', 'showNormals', 'normalLen'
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

    /* 图像多波段：RGB（及可变 A）各建一个默认隐藏的子图层，挂在父图层下。
     * 顶点色按通道本色显示（R 红 / G 绿 / B 蓝；Y / A 无固有色调用灰度），
     * 并登记为同名标量场；主图层继续显示 RGB 顶点色。 */
    App.prototype.addImageBandLayers = function (parent, data, baseName)
    {
        var img = data && data.image;
        if (!img || !img.bands || img.bands.length < 2) { return; }
        for (var bi = 0; bi < img.bands.length; bi++)
        {
            var band = img.bands[bi];
            var values = band.values;
            if (!values || !values.length) { continue; }
            var parentScalar = null;
            if (data.scalars)
            {
                for (var si = 0; si < data.scalars.length; si++)
                {
                    if (data.scalars[si].name === band.name) { parentScalar = data.scalars[si]; break; }
                }
            }
            var sfValues = parentScalar ? parentScalar.values : new Float32Array(values.length);
            var sfMin = 255, sfMax = 0;
            if (parentScalar)
            {
                sfMin = parentScalar.min; sfMax = parentScalar.max;
            }
            else
            {
                for (var vi = 0; vi < values.length; vi++)
                {
                    var raw = values[vi];
                    sfValues[vi] = raw;
                    if (raw < sfMin) { sfMin = raw; }
                    if (raw > sfMax) { sfMax = raw; }
                }
            }
            var colors = new Float32Array(values.length * 3);
            for (var i = 0; i < values.length; i++)
            {
                var v = sfValues[i] / 255;   // 顶点色 0~1，SF 保留 0~255
                if (band.name === 'R')
                {
                    colors[i * 3] = v; colors[i * 3 + 1] = 0; colors[i * 3 + 2] = 0;
                }
                else if (band.name === 'G')
                {
                    colors[i * 3] = 0; colors[i * 3 + 1] = v; colors[i * 3 + 2] = 0;
                }
                else if (band.name === 'B')
                {
                    colors[i * 3] = 0; colors[i * 3 + 1] = 0; colors[i * 3 + 2] = v;
                }
                else
                {
                    colors[i * 3] = v; colors[i * 3 + 1] = v; colors[i * 3 + 2] = v;
                }
            }
            var bandData = {
                kind: 'points',
                positions: data.positions,
                count: data.count,
                colors: colors,
                normals: null,
                bbox: data.bbox,
                format: 'IMAGE(BAND ' + band.name + ')',
                note: (data.note || '') + '；波段 ' + band.name,
                imageBand: { name: band.name, parentUid: parent.uid, colorSource: band.name },
                tags: null,
                scalars: [{
                    name: band.name,
                    values: sfValues,
                    min: sfMin,
                    max: sfMax,
                    histBins: parentScalar ? parentScalar.histBins : null
                }]
            };
            var key = 'image-band|' + parent.uid + '|' + band.name;
            var child = this.createLayer(baseName + '.' + band.name, parent.slot, bandData, key);
            child.parentId = parent.id;
            child.visible = false;
            child.pointSizeCustom = false;   // 继承全局点大小
            child.pointColorMode = 4;        // 显示按通道本色复制的顶点色
            child.sourceFile = parent.sourceFile;
            child.sourceUrl = parent.sourceUrl || '';
            child.absPath = parent.absPath;
            child.hasFileRef = parent.hasFileRef;
            child.isImageBand = true;
            this.renderer.uploadLayer(child);
            this.layers.push(child);
        }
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
            src.kidsExpanded = false;   // 顶点点云作为派生层默认折叠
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
        src.kidsExpanded = false;   // 顶点点云作为派生层默认折叠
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

    /* 拾取索引由 worker_algo.js 常驻 Worker 在首次拾取时构建；
     * 这里保留入口以兼容调用点，不再开一次性 Worker。 */
    App.prototype.schedulePickGrid = function (layer)
    {
        return;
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

        // 显式传入 key 的派生层沿用共享显示属性；普通导入使用唯一 key，避免同名文件撞色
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
                pointSize: this.settings.globalPointSize || 3,
                pointSizeCustom: false,   /* true = 用户单独调过，不再继承全局点大小 */
                /* 默认着色：有标量场→彩虹(5)；否则有顶点色→顶点色(4)；再否则单色(0)。
                 * 图像点图层虽有波段 SF，但默认仍显示 RGB 顶点色。 */
                pointColorMode: data.image
                    ? 4
                    : ((data.kind === 'points' && data.scalars && data.scalars.length > 0)
                        ? 5 : (data.colors ? 4 : 0)),
                sfIndex: 0,
                sfMin: null,
                sfMax: null,
                sfRamp: 0,
                /* 3DGS 工具箱：默认不过滤，只限制超大 splat 的屏幕覆盖。 */
                gs: {
                    opacityMin: 0.02,
                    scaleMin: 0,
                    scaleMax: 0,       // 0 = 不按世界尺度过滤
                    maxPx: 64,
                    minPx: 0,
                    exposure: 1,
                    alpha: 1,
                    shDegree: 3
                },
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
     * 约 50 处依赖单选的 UI 逻辑不用改；批量操作（导出 / 移动 / 拷贝 / 删除）读这个集合。 */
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

    /* 批量操作对象：传入 id 属于当前多选集合时取整个集合，否则只取该层。
     * 右键菜单 / 行内按钮 / 快捷键都沿用同一规则，避免多选后只作用于主选中。 */
    App.prototype.batchTargets = function (id, opts)
    {
        var one = this.layerById(id);
        if (!one) { return []; }
        if (opts && opts.excludeGroups && one.isGroup) { return []; }

        if (this.selectedIds && this.selectedIds.size > 1 && this.selectedIds.has(id))
        {
            var out = [];
            for (var i = 0; i < this.layers.length; i++)
            {
                var l = this.layers[i];
                if (!this.selectedIds.has(l.id)) { continue; }
                if (opts && opts.excludeGroups && l.isGroup) { continue; }
                out.push(l);
            }
            return out;
        }
        return [one];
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

    /* 图层分组：创建一个纯树节点，把同侧多选图层挂到它下面。
     * 分组本身不参与渲染/拾取；删除分组只解散关系，子图层保留。 */
    App.prototype.groupSelectedLayers = function ()
    {
        var layers = (this.getSelectedLayers ? this.getSelectedLayers() : []).filter(function (l)
        {
            return l && !l.isGroup;
        });
        if (layers.length < 2)
        {
            global.MV.ui.setInfo('请在场景树中选中至少两个图层（Ctrl/Cmd 或 Shift 多选）',
                false, 'warn');
            return false;
        }

        var slot = layers[0].slot;
        for (var si = 1; si < layers.length; si++)
        {
            if (layers[si].slot !== slot)
            {
                global.MV.ui.setInfo('图层分组仅支持同一侧（A / B / 公共）的图层',
                    false, 'warn');
                return false;
            }
        }

        var groupColor = '#8fa3ff';
        var group = {
            id: this.nextId++,
            uid: 'G' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name: this.uniqueLayerName('分组'),
            slot: slot,
            kind: 'group',
            data: { kind: 'group', count: layers.length, bbox: null, note: '' },
            visible: true,
            shownAt: Date.now(),
            gpu: null,
            isGroup: true,
            color: groupColor,
            colorRgb: global.MV.util.hexToRgb(groupColor),
            opacity: 1,
            pointSize: this.settings.globalPointSize || 3,
            pointColorMode: 0,
            sfIndex: 0,
            sfRamp: 0
        };

        var minAt = this.layers.length;
        layers.forEach(function (l)
        {
            var at = this.layers.indexOf(l);
            if (at >= 0 && at < minAt) { minAt = at; }
        }, this);
        this.layers.splice(minAt, 0, group);
        layers.forEach(function (l) { l.parentId = group.id; });

        this.selectedId = group.id;
        if (!this.selectedIds) { this.selectedIds = new Set(); }
        this.selectedIds.clear();
        this.selectedIds.add(group.id);
        this.selectLayerAnchor = group.id;

        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo('已将 ' + layers.length + ' 个图层加入分组「' + group.name + '」');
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

    /* 删除入口：目标属于多选集合时整批删除，分组在 removeLayerOne 里按“解散”处理 */
    App.prototype.removeLayer = function (id)
    {
        var roots = this.batchTargets(id);
        if (!roots.length) { return; }
        if (roots.length === 1)
        {
            this.removeLayerOne(id, false);
            return;
        }

        var removedCount = 0;
        for (var ri = 0; ri < roots.length; ri++)
        {
            removedCount += this.removeLayerOne(roots[ri].id, true);
        }
        if (!removedCount) { return; }
        if (this.selectedIds)
        {
            this.selectedIds.clear();
            if (this.selectedId !== null && this.selectedId !== undefined)
            {
                this.selectedIds.add(this.selectedId);
            }
        }
        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo('已移除选中的 ' + removedCount + ' 个图层');
    };

    /* 删除单个目标（含其后代）；quiet=true 时由批量入口统一刷新与提示 */
    App.prototype.removeLayerOne = function (id, quiet)
    {
        // 分组只是树节点：解散后子图层回到原槽位根级，不随分组一起删除
        var target = this.layerById(id);
        if (!target) { return 0; }
        if (target.isGroup)
        {
            var childCount = 0;
            for (var gi = 0; gi < this.layers.length; gi++)
            {
                if (this.layers[gi].parentId === id)
                {
                    this.layers[gi].parentId = null;
                    childCount++;
                }
            }
            if (!this.removeSingleLayer(id)) { return 0; }
            if (!quiet)
            {
                global.MV.ui.refreshUI();
                this.markDirty();
                global.MV.ui.setInfo('已解散分组「' + target.name + '」；' +
                    childCount + ' 个子图层已保留');
            }
            return 1;
        }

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
        if (!removedCount) { return 0; }
        if (!quiet)
        {
            global.MV.ui.refreshUI();
            this.markDirty();
            global.MV.ui.setInfo('已移除 ' + removedCount + ' 个图层');
        }
        return removedCount;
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

    /* 移动到另一侧（A <-> B）：只改归属，几何与显存不动；子图层跟随。
     * 若传入 id 属于当前多选集合，整组一起移动。 */
    App.prototype.moveLayerToSlot = function (id, slot)
    {
        var layers = this.batchTargets(id);
        if (!layers.length) { return; }

        var moved = [];
        for (var li = 0; li < layers.length; li++)
        {
            var layer = layers[li];
            if (layer.slot === slot) { continue; }

            var ids = [layer.id];
            for (var t = 0; t < ids.length; t++)
            {
                for (var m = 0; m < this.layers.length; m++)
                {
                    if (this.layers[m].parentId === ids[t] && ids.indexOf(this.layers[m].id) < 0)
                    {
                        ids.push(this.layers[m].id);
                    }
                }
            }
            for (var i = 0; i < this.layers.length; i++)
            {
                if (ids.indexOf(this.layers[i].id) >= 0)
                {
                    this.layers[i].slot = slot;
                }
            }
            moved.push(layer);
        }

        if (!moved.length) { return; }
        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo((moved.length > 1
            ? '已移动选中的 ' + moved.length + ' 个图层到 '
            : '已移动「' + moved[0].name + '」到 ') + slotLabelOf(slot));
    };

    /* 拷贝到另一侧：共享几何数据与显存（refs+1），显示属性为独立副本。
     * 多选时逐层拷贝，并把新副本作为新的多选集合。 */
    App.prototype.copyLayerToSlot = function (id, slot)
    {
        var srcs = this.batchTargets(id, { excludeGroups: true });
        if (!srcs.length) { return; }

        var copies = [];
        for (var si = 0; si < srcs.length; si++)
        {
            copies.push(this.copyLayerToSlotOne(srcs[si], slot));
        }
        if (!copies.length) { return; }

        if (!this.selectedIds) { this.selectedIds = new Set(); }
        this.selectedIds.clear();
        for (var ci = 0; ci < copies.length; ci++) { this.selectedIds.add(copies[ci].id); }
        this.selectedId = copies[0].id;
        this.selectLayerAnchor = copies[0].id;

        global.MV.ui.refreshUI();
        this.markDirty();
        global.MV.ui.setInfo((copies.length > 1
            ? '已拷贝选中的 ' + copies.length + ' 个图层到 '
            : '已拷贝「' + copies[0].name + '」到 ') + slotLabelOf(slot));
    };

    App.prototype.copyLayerToSlotOne = function (src, slot)
    {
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
        return copy;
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
    App.prototype.tightFitDistance = function (vi, slots, onlyLayer, centerOverride)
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
        var c0 = centerOverride || cam.target;
        var a = measure(c0, false);
        if (!a.n) { return 0; }

        if (!centerOverride)
        {
            var midR = (a.r0 + a.r1) / 2;
            var midU = (a.u0 + a.u1) / 2;
            var midF = (a.f0 + a.f1) / 2;

            cam.target = [
                c0[0] + R[0] * midR + U[0] * midU + F[0] * midF,
                c0[1] + R[1] * midR + U[1] * midU + F[1] * midF,
                c0[2] + R[2] * midR + U[2] * midU + F[2] * midF
            ];
        }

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
            /* 3DGS：背景大 splat 会把 bbox 撑很大，注视点改用按尺度加权的高斯焦点。 */
            var gsFocal = null;
            for (var gl = 0; gl < this.layers.length; gl++)
            {
                var gL = this.layers[gl];
                if (!gL.visible || !gL.data || !gL.data.splat || !gL.data.splat.focalPoint) { continue; }
                if (useSlots && !useSlots[gL.slot]) { continue; }
                gsFocal = gL.data.splat.focalPoint.slice();
                break;
            }
            if (gsFocal) { v.camera.target = gsFocal.slice(); }

            var tight = this.tightFitDistance(vi, useSlots, null, gsFocal);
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

        function bboxOf(l)
        {
            if (!l || !l.isGroup) { return l && l.data && l.data.bbox; }
            var lo = null, hi = null;
            for (var i = 0; i < this.layers.length; i++)
            {
                var c = this.layers[i];
                if (c.parentId !== l.id) { continue; }
                var bb = bboxOf.call(this, c);
                if (!bb || !bb.min || !bb.max) { continue; }
                if (!lo) { lo = bb.min.slice(); hi = bb.max.slice(); }
                else
                {
                    for (var k = 0; k < 3; k++)
                    {
                        if (bb.min[k] < lo[k]) { lo[k] = bb.min[k]; }
                        if (bb.max[k] > hi[k]) { hi[k] = bb.max[k]; }
                    }
                }
            }
            return lo ? { min: lo, max: hi } : null;
        }

        var focusBBox = bboxOf.call(this, layer);
        if (!focusBBox) { return; }

        function fitOne(vi, asp)
        {
            var cam = this.views[vi].camera;
            cam.fit(focusBBox, asp);
            if (!layer.isGroup)
            {
                var t = this.tightFitDistance(vi, null, layer);
                if (t > 0) { cam.distance = Math.max(t, 1e-3); }
            }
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
        /* 每次导入生成独立属性键：同名 / 同大小文件不再共用默认配色。
         * 派生层（波段、顶点云、裁剪结果）仍通过自己的 key 共享或继承属性。 */
        var importKey = file.name + '|' + file.size + '|' +
            Date.now() + '|' + Math.random();

        for (var i = 0; i < slots.length; i++)
        {
            var layer = self.createLayer(baseName, slots[i], data, importKey + '|' + slots[i]);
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
            if (data.image)
            {
                layer.pointColorMode = 4;   // 虽有波段 SF，图像默认仍显示 RGB 顶点色
                self.addImageBandLayers(layer, data, baseName);
            }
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

    /* ---------------- 截图 ---------------- */
    /* 生成 WebGL 画布快照；hideSplit 时把双窗空隙清成透明。 */
    App.prototype.grabImage = function (opts)
    {
        var hideSplit = !!(opts && opts.hideSplit);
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

        if (hideSplit)
        {
            g.clearRect(gx, 0, gw, src.height);
            return out;
        }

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

    /* 把计算样式逐项写到克隆节点，foreignObject 不会解析外部 CSS。 */
    function domRasterCopyStyle(cs, dst)
    {
        for (var i = 0; i < cs.length; i++)
        {
            var prop = cs[i];
            if (prop === 'content') { continue; }
            try { dst.style.setProperty(prop, cs.getPropertyValue(prop)); }
            catch (e) { /* 忽略不可写属性 */ }
        }
    }

    /* 伪元素无法随 DOM 克隆，转成真实节点参与栅格化。 */
    function domRasterPseudo(el, pseudo)
    {
        var cs = global.getComputedStyle(el, pseudo);
        var content = String(cs.content || '');
        if (!content || content === 'none' || content === 'normal' || cs.display === 'none') { return null; }
        var span = document.createElement('span');
        span.setAttribute('data-domraster-pseudo', pseudo);
        domRasterCopyStyle(cs, span);
        if (content.length >= 2 && content.charAt(0) === '"' && content.charAt(content.length - 1) === '"')
        {
            span.textContent = content.slice(1, -1);
        }
        span.style.pointerEvents = 'none';
        return span;
    }

    /* 递归复制节点：canvas 转位图，伪元素转真实节点。 */
    function domRasterPrepare(src, dst)
    {
        if (src.tagName === 'CANVAS')
        {
            var img = document.createElement('img');
            domRasterCopyStyle(global.getComputedStyle(src), img);
            img.setAttribute('width', src.width);
            img.setAttribute('height', src.height);
            try { img.src = src.toDataURL('image/png'); } catch (e) { /* 保留空图 */ }
            if (dst.parentNode) { dst.parentNode.replaceChild(img, dst); }
            return;
        }

        domRasterCopyStyle(global.getComputedStyle(src), dst);
        var kids = Array.prototype.slice.call(src.children);
        for (var i = 0; i < kids.length && i < dst.children.length; i++)
        {
            domRasterPrepare(kids[i], dst.children[i]);
        }
        var before = domRasterPseudo(src, '::before');
        if (before && dst.insertBefore) { dst.insertBefore(before, dst.firstChild); }
        var after = domRasterPseudo(src, '::after');
        if (after && dst.appendChild) { dst.appendChild(after); }
    }

    function domRasterOverlay(area, done, hideSplit)
    {
        var dpr = global.MV && global.MV.app ? (global.MV.app.dpr || 1) : 1;
        var ar = area.getBoundingClientRect();
        var w = Math.round(ar.width), h = Math.round(ar.height);
        var root = document.createElement('div');
        root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        root.style.cssText = 'position:relative;left:0;top:0;width:' + w + 'px;height:' + h + 'px;overflow:hidden;';

        for (var i = 0; i < area.children.length; i++)
        {
            var child = area.children[i];
            if (child.id === 'gl' || (hideSplit && child.id === 'split-line')) { continue; }
            var clone = child.cloneNode(true);
            root.appendChild(clone);
            domRasterPrepare(child, clone);
        }

        var xml = new global.XMLSerializer().serializeToString(root);
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' +
            '<foreignObject width="100%" height="100%">' + xml + '</foreignObject></svg>';
        var url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        var img = new global.Image();
        img.onload = function ()
        {
            var cv = null;
            try
            {
                cv = document.createElement('canvas');
                cv.width = Math.round(w * dpr);
                cv.height = Math.round(h * dpr);
                var g = cv.getContext('2d');
                g.setTransform(dpr, 0, 0, dpr, 0, 0);
                g.drawImage(img, 0, 0, w, h);
            }
            catch (e)
            {
                cv = null;
                if (global.MV && global.MV.ui) { global.MV.ui.setInfo('截图栅格化失败：' + e.message, false, 'fail'); }
            }
            done(cv);
        };
        img.onerror = function ()
        {
            if (global.MV && global.MV.ui) { global.MV.ui.setInfo('截图栅格化失败：SVG 加载失败', false, 'fail'); }
            done(null);
        };
        img.src = url;
    }

    /* 场景自动化用：与截图完全相同的合成逻辑，但返回 Blob 而不是下载。 */
    App.prototype.capturePngBlob = function (callback)
    {
        this.renderFrame();
        if (this.onAfterRender) { this.onAfterRender(); }

        // 截图固定隐藏分隔线，空隙保持透明
        var hideSplit = true;
        var src = this.grabImage({ hideSplit: hideSplit });
        var out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;
        var g = out.getContext('2d');
        g.drawImage(src, 0, 0);

        var finish = function ()
        {
            out.toBlob(function (blob) { callback(blob || null); }, 'image/png');
        };
        var area = document.getElementById('view-area');
        if (!area) { finish(); return; }
        area.classList.add('domraster-capture');
        try
        {
            domRasterOverlay(area, function (overlay)
            {
                area.classList.remove('domraster-capture');
                if (overlay) { g.drawImage(overlay, 0, 0, out.width, out.height); }
                finish();
            }, hideSplit);
        }
        catch (e)
        {
            area.classList.remove('domraster-capture');
            finish();
        }
    };

    /* 场景自动化：按服务端下发的 JSON 步骤串行执行，最后回传截图与报告。 */
    App.prototype.runScenario = function (url)
    {
        var self = this;
        var report = { startedAt: new Date().toISOString(), steps: [] };

        function postJson(path, payload)
        {
            return global.fetch(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
        }

        function wait(ms)
        {
            return new Promise(function (resolve) { global.setTimeout(resolve, ms); });
        }

        function blobUrl(blob)
        {
            return new Promise(function (resolve)
            {
                var fr = new global.FileReader();
                fr.onload = function () { resolve(fr.result); };
                fr.readAsDataURL(blob);
            });
        }

        function setSegmented(id, value)
        {
            var sel = document.getElementById(id);
            if (!sel) { return; }
            sel.value = value;
            var ev = document.createEvent('HTMLEvents');
            ev.initEvent('change', true, false);
            sel.dispatchEvent(ev);
        }

        function setCheckbox(id, checked)
        {
            var el = document.getElementById(id);
            if (!el || el.checked === !!checked) { return; }
            el.checked = !!checked;
            var ev = document.createEvent('HTMLEvents');
            ev.initEvent('change', true, false);
            el.dispatchEvent(ev);
        }

        global.fetch(url, { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (scenario)
            {
                var chain = Promise.resolve();
                (scenario.steps || []).forEach(function (step)
                {
                    chain = chain.then(function ()
                    {
                        var rec = { op: step.op || '', ok: true };
                        var p = Promise.resolve();

                        if (step.op === 'load')
                        {
                            if (step.error) { throw new Error(step.error); }
                            p = self.loadFromUrl('/file?path=' +
                                encodeURIComponent(step.path || step.file), step.slot || 'A');
                        }
                        else if (step.op === 'projection')
                        {
                            setSegmented('opt-projection', step.mode === 'perspective' ? 'perspective' : 'ortho');
                        }
                        else if (step.op === 'ghost')
                        {
                            setCheckbox('opt-ghost', step.enabled !== false);
                            var radio = document.getElementById(step.mode === 'solid'
                                ? 'opt-ghost-solid' : 'opt-ghost-trans');
                            if (radio)
                            {
                                radio.checked = true;
                                var rev = document.createEvent('HTMLEvents');
                                rev.initEvent('change', true, false);
                                radio.dispatchEvent(rev);
                            }
                        }
                        else if (step.op === 'fit')
                        {
                            self.fitAll();
                            self.markDirty();
                        }
                        else if (step.op === 'camera')
                        {
                            var cam = self.views[0].camera;
                            if (typeof step.yaw === 'number') { cam.yaw = step.yaw * Math.PI / 180; }
                            if (typeof step.pitch === 'number') { cam.pitch = step.pitch * Math.PI / 180; }
                            if (typeof step.distance === 'number') { cam.distance = step.distance; }
                            if (step.target && step.target.length === 3) { cam.target = step.target.slice(); }
                            self.markDirty();
                        }
                        else if (step.op === 'wait')
                        {
                            p = wait(Math.max(0, Number(step.ms) || 300));
                        }
                        else if (step.op === 'screenshot')
                        {
                            var name = step.name || 'shot.png';
                            p = new Promise(function (resolve, reject)
                            {
                                self.capturePngBlob(function (blob)
                                {
                                    if (!blob) { reject(new Error('capture failed')); return; }
                                    blobUrl(blob).then(function (data)
                                    {
                                        resolve(postJson('/artifact', { name: name, data: data }));
                                    });
                                });
                            });
                            rec.name = name;
                        }
                        else
                        {
                            rec.ok = false;
                            rec.error = 'unknown op';
                        }

                        return p.then(function ()
                        {
                            report.steps.push(rec);
                        }, function (err)
                        {
                            rec.ok = false;
                            rec.error = String(err && err.message ? err.message : err);
                            report.steps.push(rec);
                        });
                    });
                });
                return chain;
            })
            .then(function ()
            {
                report.finishedAt = new Date().toISOString();
                report.layers = self.layers.map(function (l)
                {
                    return {
                        name: l.name, slot: l.slot, kind: l.kind,
                        visible: !!l.visible,
                        count: l.data && l.data.count || 0
                    };
                });
                report.ok = report.steps.every(function (s) { return s.ok !== false; });
                return postJson('/scenario-result', report);
            })
            .catch(function (err)
            {
                report.finishedAt = new Date().toISOString();
                report.ok = false;
                report.error = String(err && err.message ? err.message : err);
                postJson('/scenario-result', report);
            });
    };

    /* 静默像素级截图：WebGL 底图 + DOM 覆盖层原生栅格化。 */
    App.prototype.screenshot = function ()
    {
        var stamp = new Date();
        var pad = function (n) { return (n < 10 ? '0' : '') + n; };
        var name = '3DViewer_' + stamp.getFullYear() + pad(stamp.getMonth() + 1) + pad(stamp.getDate()) +
            '_' + pad(stamp.getHours()) + pad(stamp.getMinutes()) + pad(stamp.getSeconds()) + '.png';

        /* 与屏幕同帧：刷新 WebGL 和 DOM 标签位置后截图。 */
        this.renderFrame();
        if (this.onAfterRender) { this.onAfterRender(); }

        // 截图固定隐藏分隔线，空隙保持透明
        var hideSplit = true;
        var src = this.grabImage({ hideSplit: hideSplit });
        var out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;
        var g = out.getContext('2d');
        g.drawImage(src, 0, 0);

        var finish = function ()
        {
            out.toBlob(function (blob)
            {
                if (!blob) { global.MV.ui.setInfo('截图失败：无法生成 PNG', false, 'fail'); return; }
                var url = global.URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url; a.download = name;
                document.body.appendChild(a); a.click(); document.body.removeChild(a);
                global.setTimeout(function () { global.URL.revokeObjectURL(url); }, 5000);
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

        var area = document.getElementById('view-area');
        if (!area) { finish(); return; }
        area.classList.add('domraster-capture');
        try
        {
            domRasterOverlay(area, function (overlay)
            {
                area.classList.remove('domraster-capture');
                if (overlay) { g.drawImage(overlay, 0, 0, out.width, out.height); }
                finish();
            }, hideSplit);
        }
        catch (e)
        {
            area.classList.remove('domraster-capture');
            if (global.MV && global.MV.ui) { global.MV.ui.setInfo('截图失败：' + e.message, false, 'fail'); }
            finish();
        }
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
        this.updateViewportScale();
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

    /* 亮出像素尺寸，3 秒后由 updateViewportScale 按时间戳淡出。 */
    App.prototype.flashPixelSize = function ()
    {
        if (!this._viewportScale) { return; }
        var until = Date.now() + 3000;
        for (var i = 0; i < this._viewportScale.length; i++)
        {
            var h = this._viewportScale[i];
            if (!h) { continue; }
            h.pxUntil = until;
            if (h.px) { h.px.classList.remove('is-off'); }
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
    App.prototype.updateViewportScale = function ()
    {
        if (!this._viewportScale)
        {
            this._viewportScale = [
                { box: document.getElementById('viewport-scale-0'), bar: null, label: null,
                  px: document.getElementById('scale-px-0'),
                  last: '', lastSize: '', pxUntil: 0, shown: false },
                { box: document.getElementById('viewport-scale-1'), bar: null, label: null,
                  px: document.getElementById('scale-px-1'),
                  last: '', lastSize: '', pxUntil: 0, shown: false }
            ];
            for (var k = 0; k < 2; k++)
            {
                var b = this._viewportScale[k].box;
                if (!b) { continue; }
                this._viewportScale[k].bar = b.querySelector('.viewport-scale-bar');
                this._viewportScale[k].label = b.querySelector('.viewport-scale-label');
            }
            this.flashPixelSize();
        }

        var dpr = this.dpr || 1;

        for (var i = 0; i < 2; i++)
        {
            var h = this._viewportScale[i];
            var v = this.views[i];
            if (!h || !v || !v.rect || !v.camera) { continue; }

            var r = v.rect;
            var show = (r.w > 8 && r.h > 8) && !(this.settings.singleView && i === 1);
            if (!show)
            {
                if (h.shown)
                {
                    if (h.box) { h.box.classList.add('hidden'); }
                    if (h.px) { h.px.classList.add('hidden'); }
                    h.shown = false; h.last = 'hidden';
                }
                continue;
            }

            var wCss = r.w / dpr;
            var hCss = r.h / dpr;
            if (sizeChanged(h, wCss, hCss))
            {
                h.pxUntil = Date.now() + 3000;
                if (h.px) { h.px.classList.remove('is-off'); }
            }
            else if (h.pxUntil && Date.now() > h.pxUntil)
            {
                h.pxUntil = 0;
                if (h.px) { h.px.classList.add('is-off'); }
            }

            var cam = v.camera;
            var fov = cam.fov || 0.785;
            var pxPerUnit = hCss / (2 * Math.max(1e-6, cam.distance) * Math.tan(fov * 0.5));
            var nice = niceLength(86 / pxPerUnit);
            var barPx = Math.max(8, Math.round(nice * pxPerUnit));
            var labelTxt = fmtScaleLen(nice);
            var pxTxt = Math.round(wCss) + ' × ' + Math.round(hCss) + ' px';
            var barLeft = Math.round((r.x + r.w) / dpr - 14);
            var barTop = Math.round((r.y + r.h) / dpr - 14);
            var pxLeft = Math.round(r.x / dpr + 14);
            var pxTop = Math.round((r.y + r.h) / dpr - 14);

            var key = barPx + '|' + labelTxt + '|' + pxTxt + '|' +
                barLeft + '|' + barTop + '|' + pxLeft + '|' + pxTop + '|' + (h.pxUntil ? 1 : 0);
            if (h.last !== key)
            {
                h.last = key;
                if (h.box) { h.box.classList.remove('hidden'); }
                if (h.bar) { h.bar.style.width = barPx + 'px'; }
                if (h.label) { h.label.textContent = labelTxt; }
                if (h.box) { h.box.style.left = barLeft + 'px'; h.box.style.top = barTop + 'px'; }
                if (h.px)
                {
                    h.px.classList.remove('hidden');
                    h.px.textContent = pxTxt;
                    h.px.style.left = pxLeft + 'px';
                    h.px.style.top = pxTop + 'px';
                }
            }
            h.shown = true;
        }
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
        this.updateViewportScale();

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

    /* 全局点大小：只改写未单独调整过点大小的图层。
     * pointSizeCustom=true 的图层保留自身值，不再继承全局设置。 */
    App.prototype.setGlobalPointSize = function (value)
    {
        var v = parseFloat(value);
        if (!isFinite(v)) { return this.settings.globalPointSize; }
        v = Math.max(1, Math.min(24, v));
        this.settings.globalPointSize = v;
        for (var i = 0; i < this.layers.length; i++)
        {
            var l = this.layers[i];
            if (!l.pointSizeCustom) { l.pointSize = v; }
        }
        if (global.MV.ui && global.MV.ui.renderProps) { global.MV.ui.renderProps(); }
        this.markDirty();
        return v;
    };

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

        /* 范围条/标量条等 canvas 控件随主题重画，延后到 rAF。 */
        global.requestAnimationFrame(function ()
        {
            if (global.MV.ui && global.MV.ui.renderProps)
            {
                global.MV.ui.renderProps();
            }
        });
        try
        {
            global.localStorage.setItem('viewer3d.theme', light ? 'light' : 'dark');
        }
        catch (e) { /* file:// 下可能禁用 */ }

        this.markDirty();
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

    /* 用户锁定：按钮与 L 共用；提示走状态栏，不进入截图。 */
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
            var q = self.ndcAt(e.clientX, e.clientY);
            var cam = self.views[vi].camera;
            var d = {
                vi: vi,
                mode: (e.button === 0) ? 'orbit' : 'pan',
                x: e.clientX,
                y: e.clientY,
                sx: e.clientX,
                sy: e.clientY,
                moved: 0,
                pivot: null,
                ndcX: q.ndcX,
                ndcY: q.ndcY,
                aspect: q.aspect
            };
            if (d.mode === 'orbit')
            {
                d.pivot = cam.screenFocus(q.ndcX, q.ndcY, q.aspect);
                /* 异步精确拾取：拖动未开始前替换为真实表面点 */
                Promise.resolve(self.rayPick ? self.rayPick(e.clientX, e.clientY) : null)
                    .then(function (hit)
                    {
                        if (self.drag === d && d.moved < 5 && hit && hit.pos)
                        {
                            d.pivot = hit.pos.slice();
                        }
                    })
                    .catch(function () { /* 拾取失败就保留投影平面焦点 */ });
            }
            self.drag = d;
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
                cam.orbitAround(dx, dy, d.pivot);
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
                Promise.resolve(self.rayPick ? self.rayPick(d.sx, d.sy) : null)
                    .then(function (hitSel)
                    {
                        var hitLayer = hitSel && hitSel.layer;
                        /* 点云十字判定落空时退回 bbox 投影，保证点哪块数据选哪层。 */
                        if (!hitLayer && self.pickLayerLoose)
                        {
                            hitLayer = self.pickLayerLoose(d.sx, d.sy);
                        }
                        if (hitLayer && (!self.getSelected || self.getSelected() !== hitLayer))
                        {
                            self.selectLayer(hitLayer.id);
                        }
                    });
            }
            var wantPick = (e.ctrlKey || self.pickMode) && still && !self.suppressPick;
            if (wantPick)
            {
                self.pickMode = false;
                canvas.style.cursor = '';
                self._syncPickCursor();
                self.pickTarget(d.sx, d.sy);
            }
            else if (self.pickInfo && !self.pickSuspended && still && !self.suppressPick)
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
            var q = self.ndcAt(e.clientX, e.clientY);
            self.lastActiveView = q.vi;
            var cam = self.views[q.vi].camera;
            var delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
            cam.zoomAt(delta, q.ndcX, q.ndcY, q.aspect);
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
            Promise.resolve(self.rayPick ? self.rayPick(e.clientX, e.clientY) : null)
                .then(function (hit)
                {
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
        });
    };

    App.prototype.bindKeys = function ()
    {
        /* 键位表与守卫统一在 js/keys.js：这里只负责触发初始化。
         * 这里曾挂着一个 window keydown 处理 F/W/N/P/Delete/Esc，
         * 现已全部搬走，避免同一个键两处响应。 */
        if (global.MV.keys && global.MV.keys.init) { global.MV.keys.init(); }
    };


    /* ---------------- algo 交互桥接（原 js/algo.js） ---------------- */
    /* 裁剪 / 拾取状态 / Worker 桥接；纯算法在 algo.js。 */
    (function (global)
    {
        'use strict';

        global.MV = global.MV || {};

        /* ---- 分层契约：本层不直接碰 UI，通过 app 注入的 hooks 通知 ---- */
        var hooks = {
            notify: function () {},
            refreshTree: function () {},
            refreshProps: function () {},
            renderPickBar: function () {},
            releaseGpu: function () {}, // 由上层释放某图层的显存（裁剪应用后回收源图层）
            canvas: null,               // 由界面层提供，返回主 canvas
            createOverlay: null,        // 由界面层创建裁剪选择框
            syncSegButtons: null        // 由界面层同步裁剪按钮状态
        };

        function bindHooks(h)
        {
            if (!h) { return; }
            // 遍历注入对象（而不是 hooks 自身），否则新增的 hook 永远进不来
            for (var k in h)
            {
                if (typeof h[k] === 'function')
                {
                    hooks[k] = h[k];
                }
            }
        }

        /* ==================== 三维裁剪（原 segment.js） ==================== */

        // ===== 功能开关：改 false 即整体关闭 =====
        var ENABLE_SEGMENT = true;
        if (!ENABLE_SEGMENT)
        {
            return;
        }

        var NS = 'http://www.w3.org/2000/svg';
        var overlay = null;
        var rectEl = null;
        var polyEl = null;

        var mode = null;          // 'rect' | 'poly' | null
        var rect = null;          // {x0,y0,x1,y1}（CSS px，相对画布左上角）
        var poly = [];            // [{x,y}] CSS px
        var dragging = false;
        var startPt = null;
        var preview = null;       // { layer, seg, rem, planes } —— planes 记录每次追加的棱柱
        var pendingAppend = false; // 等待用户框选「第二块」
        var spaceBrowse = false;   // 空格暂停裁剪输入，切到浏览视角

        function app()
        {
            return global.MV && global.MV.app;
        }

        function say(msg)
        {
            try
            {
                hooks.notify(msg);
            }
            catch (e)
            {
                /* ignore */
            }
        }

        function toCanvasCSS(ev)
        {
            // canvas 由界面层提供（algo 不碰 DOM）
            var cv = hooks.canvas ? hooks.canvas() : null;
            if (!cv)
            {
                return { x: 0, y: 0 };
            }
            var r = cv.getBoundingClientRect();
            return { x: ev.clientX - r.left, y: ev.clientY - r.top };
        }

        function ensureOverlay()
        {
            if (overlay)
            {
                return overlay;
            }
            // 选择框由界面层创建（ui.createSegOverlay），algo 只拿引用做几何绘制
            var made = hooks.createOverlay ? hooks.createOverlay() : null;
            if (!made)
            {
                return null;
            }
            overlay = made.overlay;
            rectEl = made.rect;
            polyEl = made.poly;

            bindEvents();
            return overlay;
        }

        /* 选择框是否吃指针事件：
         *   true  → 框选中，锁住相机（事件被 overlay 接走）
         *   false → 选区已定，事件穿透到 canvas，可以自由转视角看高亮 */
        function setOverlayInteractive(on)
        {
            if (!overlay)
            {
                return;
            }
            overlay.style.pointerEvents = on ? 'auto' : 'none';
            overlay.style.cursor = on ? 'crosshair' : '';
            if (hooks.cameraLock)
            {
                hooks.cameraLock(!!on);
            }
        }

        function redrawShape()
        {
            if (!overlay)
            {
                return;
            }
            if (mode === 'rect' && rect)
            {
                var x = Math.min(rect.x0, rect.x1);
                var y = Math.min(rect.y0, rect.y1);
                rectEl.setAttribute('x', x);
                rectEl.setAttribute('y', y);
                rectEl.setAttribute('width', Math.abs(rect.x1 - rect.x0));
                rectEl.setAttribute('height', Math.abs(rect.y1 - rect.y0));
                rectEl.style.display = '';
            }
            else
            {
                rectEl.style.display = 'none';
            }

            if (mode === 'poly' && poly.length)
            {
                var pts = poly.map(function (p) { return p.x + ',' + p.y; }).join(' ');
                polyEl.setAttribute('points', pts);
                polyEl.style.display = '';
            }
            else
            {
                polyEl.style.display = 'none';
            }
        }

        /* 只清「正在拖拽的临时形状」，不动已算出的 preview
         * （preview 的清空由 setMode(null) / computePreview 的空结果 / applySplit 负责） */
        function clearShape()
        {
            rect = null;
            poly = [];
            dragging = false;
            if (rectEl) { rectEl.style.display = 'none'; }
            if (polyEl) { polyEl.style.display = 'none'; }
        }

        /* ---------------- 模式切换 ---------------- */

        function setMode(m)
        {
            // 幂等：已是目标模式则不变，避免重复点「矩形选择」清空已有选区或退出
            if (mode === m)
            {
                return;
            }
            ensureOverlay();
            mode = m;
            spaceBrowse = false;
            if (typeof clipSeq === 'number') { clipSeq++; }

            if (!m)
            {
                clearShape();
                preview = null;
                pendingAppend = false;
                setOverlayInteractive(false);
                var a0 = app();
                if (a0 && a0.renderer)
                {
                    a0.renderer.setPreview(null);
                    a0.markDirty();
                }
                syncButtons();
                return;
            }

            var a = app();
            if (!a)
            {
                return;
            }
            var layer = a.getSelected();
            if (!layer)
            {
                // 未选中时自动选中第一个可见的可裁剪图层，降低使用门槛
                // （不再要求用户先手动去场景树里点一下）
                for (var i = 0; i < a.layers.length; i++)
                {
                    var cand = a.layers[i];
                    if ((cand.kind === 'mesh' || cand.kind === 'points') && cand.visible !== false)
                    {
                        layer = cand;
                        if (typeof a.selectLayer === 'function')
                        {
                            a.selectLayer(cand.id);
                        }
                        else
                        {
                            a.selectedId = cand.id;
                        }
                        break;
                    }
                }
            }
            if (!layer)
            {
                say('请先导入要裁剪的网格 / 点云 / 3DGS');
                mode = null;
                syncButtons();
                return;
            }

            clearShape();
            setOverlayInteractive(true);
            syncButtons();
            say(m === 'rect'
                ? '矩形选择：拖动框选（松手预览），再点「应用拆分」'
                : '多边形选择：单击加点，双击闭合，再点「应用拆分」（Esc 取消）');
        }

        function syncButtons()
        {
            if (hooks.syncSegButtons)
            {
                hooks.syncSegButtons(mode, !!preview);
            }
            if (hooks.segState)
            {
                hooks.segState({
                    visible: !!mode,
                    mode: mode,
                    hasPreview: hasPreview(),
                    count: selectionCount(),
                    canUndo: selectionCount() > 0,
                    appending: pendingAppend
                });
            }
        }

        /* ---------------- 屏幕 → 世界 ---------------- */

        function mvpOf(vi)
        {
            var a = app();
            var v = a.views[vi];
            var M = global.MV.math.Mat4;
            var vm = new Float32Array(16);
            var pm = new Float32Array(16);
            var mvp = new Float32Array(16);
            v.camera.viewMatrix(vm);
            v.camera.projMatrix(pm, v.w / Math.max(v.h, 1));
            M.multiply(mvp, pm, vm);
            return mvp;
        }

        function projectIndex(mvp, rect, pos, i, out)
        {
            var o = i * 3;
            var x = pos[o], y = pos[o + 1], z = pos[o + 2];
            var cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
            var cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
            var cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
            var cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
            if (!(cw > 1e-6))
            {
                return false;
            }
            out[0] = rect.x + (cx / cw * 0.5 + 0.5) * rect.w;      // 设备像素
            out[1] = rect.y + (0.5 - cy / cw * 0.5) * rect.h;
            out[2] = cz / cw;
            return true;
        }

        function cross2(ax, ay, bx, by, cx, cy)
        {
            return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        }

        /* 相邻重复点会让耳切产生退化三角形，闭合点也一并去掉 */
        function cleanPolyPoints(pts)
        {
            var out = [];
            for (var i = 0; i < pts.length; i++)
            {
                var p = pts[i];
                var last = out[out.length - 1];
                if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5)
                {
                    continue;
                }
                out.push(p);
            }
            if (out.length > 1)
            {
                var first = out[0];
                var end = out[out.length - 1];
                if (Math.abs(first.x - end.x) < 0.5 && Math.abs(first.y - end.y) < 0.5)
                {
                    out.pop();
                }
            }
            return out;
        }

        function pointInTri(px, py, a, b, c)
        {
            var EPS = 1e-6;
            var c1 = cross2(a.x, a.y, b.x, b.y, px, py);
            var c2 = cross2(b.x, b.y, c.x, c.y, px, py);
            var c3 = cross2(c.x, c.y, a.x, a.y, px, py);
            var neg = c1 < -EPS || c2 < -EPS || c3 < -EPS;
            var pos = c1 > EPS || c2 > EPS || c3 > EPS;
            return !(neg && pos);
        }

        /* 简单多边形耳切三角化：凹多边形拆成多块凸三角形，
         * 每块仍转成棱柱半空间，保持选区与相机状态无关。 */
        function triangulatePoly(pts)
        {
            var p = cleanPolyPoints(pts);
            var n = p.length;
            if (n < 3) { return []; }

            var area = 0;
            for (var i = 0; i < n; i++)
            {
                var q = p[(i + 1) % n];
                area += p[i].x * q.y - q.x * p[i].y;
            }
            var idx = [];
            for (var k = 0; k < n; k++) { idx.push(k); }
            if (area < 0) { idx.reverse(); }

            var triangles = [];
            var guard = n * n;
            while (idx.length > 3 && guard-- > 0)
            {
                var cut = false;
                var len = idx.length;
                for (var e = 0; e < len; e++)
                {
                    var ia = idx[(e - 1 + len) % len];
                    var ib = idx[e];
                    var ic = idx[(e + 1) % len];
                    var a = p[ia], b = p[ib], c = p[ic];
                    if (cross2(a.x, a.y, b.x, b.y, c.x, c.y) <= 1e-6) { continue; }

                    var occupied = false;
                    for (var j = 0; j < len; j++)
                    {
                        var k2 = idx[j];
                        if (k2 === ia || k2 === ib || k2 === ic) { continue; }
                        if (pointInTri(p[k2].x, p[k2].y, a, b, c))
                        {
                            occupied = true;
                            break;
                        }
                    }
                    if (occupied) { continue; }

                    triangles.push([a, b, c]);
                    idx.splice(e, 1);
                    cut = true;
                    break;
                }
                if (!cut) { break; }
            }
            if (idx.length === 3)
            {
                triangles.push([p[idx[0]], p[idx[1]], p[idx[2]]]);
            }
            return triangles;
        }

        /* 选择区域（CSS px）→ 统一为点数组 */
        function selPoints()
        {
            if (mode === 'rect' && rect)
            {
                var x0 = Math.min(rect.x0, rect.x1), x1 = Math.max(rect.x0, rect.x1);
                var y0 = Math.min(rect.y0, rect.y1), y1 = Math.max(rect.y0, rect.y1);
                return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
            }
            if (mode === 'poly' && poly.length >= 3)
            {
                return cleanPolyPoints(poly);
            }
            return null;
        }

        /* 三角形 → 框选棱柱平面（内侧 = dot(n,p) <= d）
         * 透视：平面过视点；正交：平面由平行射线与该边共同确定。 */
        function prismPlanes(tri)
        {
            var V = global.MV.math.Vec3;
            var a = app();
            var vi = a.lastActiveView >= 0 ? a.lastActiveView : 0;
            var cam = a.views[vi].camera;
            var rect = a.views[vi].rect;
            var dpr = a.dpr || 1;
            var isOrtho = cam.projection === 'ortho';
            var b = cam.basis();
            var aspect = rect.w / Math.max(rect.h, 1);

            function rayOf(p)
            {
                var nx = (p.x * dpr - rect.x) / Math.max(rect.w, 1) * 2 - 1;
                var ny = 1 - (p.y * dpr - rect.y) / Math.max(rect.h, 1) * 2;
                return cam.screenRay(nx, ny, aspect);
            }

            var centerP = {
                x: (tri[0].x + tri[1].x + tri[2].x) / 3,
                y: (tri[0].y + tri[1].y + tri[2].y) / 3
            };
            var centerRay = rayOf(centerP);
            var centerRef = isOrtho ? centerRay.origin : b.eye;

            var planes = [];
            for (var i = 0; i < 3; i++)
            {
                var r0 = rayOf(tri[i]);
                var r1 = rayOf(tri[(i + 1) % 3]);
                var raw = isOrtho
                    ? V.cross(b.forward, V.sub(r1.origin, r0.origin))
                    : V.cross(r0.dir, r1.dir);
                var len = Math.sqrt(raw[0] * raw[0] + raw[1] * raw[1] + raw[2] * raw[2]);
                if (len < 1e-9) { return null; }
                var n = [raw[0] / len, raw[1] / len, raw[2] / len];
                var ref = isOrtho ? r0.origin : b.eye;
                if (V.dot(n, V.sub(centerRef, ref)) > 0)
                {
                    n = [-n[0], -n[1], -n[2]];
                }
                planes.push({ n: n, d: V.dot(n, ref) });
            }
            return planes;
        }

        /* 一次框选 → 若干凸块；每块是一组三角棱柱平面 */
        function selectionPieces(sel)
        {
            var tris = triangulatePoly(sel);
            var pieces = [];
            for (var i = 0; i < tris.length; i++)
            {
                var planes = prismPlanes(tris[i]);
                if (planes) { pieces.push(planes); }
            }
            return pieces;
        }

        function insidePlanes(x, y, z, planes)
        {
            for (var p = 0; p < planes.length; p++)
            {
                var nm = planes[p].n;
                if (nm[0] * x + nm[1] * y + nm[2] * z > planes[p].d)
                {
                    return false;
                }
            }
            return true;
        }

        /* 多块选区取并集：任意一块三角形棱柱命中即算选中 */
        function insideRegions(x, y, z, regions)
        {
            for (var r = 0; r < regions.length; r++)
            {
                var pieces = regions[r];
                for (var k = 0; k < pieces.length; k++)
                {
                    if (insidePlanes(x, y, z, pieces[k])) { return true; }
                }
            }
            return false;
        }

        function bboxOf(pos)
        {
            return global.MV.algoCore.bboxOfPositions(pos);
        }

        /* 网格按棱柱选区拆分：按三角形「质心」整体判定归属，不做几何切割。
         *
         * 与逐平面裁剪 + 三角化的做法不同，这里原始三角形原样复制到 seg 或 rem 一侧：
         *   - 顶点数恒等于 面数 × 3，拓扑完全不变，不会产生新的交点顶点；
         *   - 代价是选区边界以三角形为粒度（边界处整片三角形归入某一侧）。
         *
         * regions 是一组框选块，每块含若干凸三角棱柱；质心命中任意一块即入选。
         * 凹多边形已被拆成多块，因此不再受半平面交只能表示凸集的限制。 */
        function splitMesh(layer, regions)
        {
            return global.MV.algoCore.splitMeshByRegions(layer, regions);
        }

        /* 按多块棱柱选区分类点（与网格共用同一套判定，避免屏幕投影误差） */
        function splitPointsByRegions(layer, regions)
        {
            return global.MV.algoCore.splitPointsByRegions(layer, regions);
        }

        /* ---------------- 预览 ---------------- */

        var clipSeq = 0;

        function splitLayerAsync(layer, regions, seq)
        {
            var api = global.MV && global.MV.clipComputeAsync;
            var fallback = function ()
            {
                return layer.kind === 'mesh'
                    ? splitMesh(layer, regions)
                    : splitPointsByRegions(layer, regions);
            };
            if (!api) { return Promise.resolve(fallback()); }
            return api(layer, regions).then(function (res)
            {
                if (seq !== clipSeq || !res) { return null; }
                return res;
            }, function ()
            {
                return seq === clipSeq ? fallback() : null;
            });
        }

        function computePreview()
        {
            if (pendingAppend)
            {
                doAppend();
                return;
            }

            var a = app();
            var layer = a.getSelected();
            if (!layer)
            {
                say('请先选中要编辑的图层');
                return;
            }

            var sel = selPoints();
            if (!sel)
            {
                say('选区太小或未完成');
                return;
            }

            var pieces = selectionPieces(sel);
            if (!pieces.length)
            {
                say('选区太小或未完成');
                return;
            }
            var regions = [pieces];
            var seq = ++clipSeq;
            say('正在计算预览…');

            splitLayerAsync(layer, regions, seq).then(function (res)
            {
                if (!res || seq !== clipSeq) { return; }

                if (!res.seg.positions.length)
                {
                    say('选区内没有数据，请重新框选');
                    a.renderer.setPreview(null);
                    a.markDirty();
                    preview = null;
                    syncButtons();
                    return;
                }

                preview = { layer: layer, seg: res.seg, rem: res.rem, regions: regions };

                // 点云：预览只用状态栏数字，不做 GPU 高亮（点云预览与属性状态易冲突）
                refreshPreviewVisual();
                clearShape();
                setOverlayInteractive(false);
                syncButtons();

                var segUnit = res.seg.kind === 'mesh' ? ' 面'
                    : (res.seg.splat ? ' 高斯' : ' 点');
                var remUnit = res.rem.kind === 'mesh' ? ' 面'
                    : (res.rem.splat ? ' 高斯' : ' 点');
                var segCount = res.seg.kind === 'mesh'
                    ? res.seg.positions.length / 9 : res.seg.positions.length / 3;
                var remCount = res.rem.kind === 'mesh'
                    ? res.rem.positions.length / 9 : res.rem.positions.length / 3;
                say('预览：选区 ' + segCount.toFixed(0) + segUnit +
                    '，剩余 ' + remCount.toFixed(0) + remUnit +
                    ' — 点「应用拆分」生成图层');
            });
        }

        /* ---------------- 追加选区 / 撤销 ---------------- */

        /* 两个 mesh 顶点数组拼接（seg 累积用） */
        function concatMesh(a, b)
        {
            var n1 = a.positions.length;
            var n2 = b.positions.length;
            var out = new Float32Array(n1 + n2);
            out.set(a.positions, 0);
            out.set(b.positions, n1);
            return {
                kind: 'mesh',
                positions: out,
                count: (n1 + n2) / 9,
                format: a.format || b.format || 'MESH'
            };
        }

        /* 连续裁剪的分段合并：mesh 走 soup 拼接，点云/3DGS 走属性级合并。 */
        function concatSeg(a, b)
        {
            if (!a) { return b; }
            if (!b) { return a; }
            return (a.kind === 'mesh' || b.kind === 'mesh')
                ? concatMesh(a, b)
                : mergeData([a, b]);
        }

        /* 拓扑级合并：把多个同类 data 合成一个 data 对象。
         * mesh 走 soup 路线：直接拼角点表，不保留各自的 uniqVerts/remap，
         * 由 createLayer 的 analyzeMesh 统一焊接、重建全局索引（避免索引偏移错误）。
         * points 按点序拼属性；scalars 同名同长度才合并。
         * 返回 null 表示类型不一致或数据不完整。 */
        function mergeData(list)
        {
            if (!list || list.length < 2) { return null; }
            var kind = list[0].kind;
            if (kind !== 'mesh' && kind !== 'points') { return null; }
            for (var i = 1; i < list.length; i++)
            {
                if (list[i].kind !== kind) { return null; }
            }

            /* mesh 合并的关键：**不能跨层焊接**。
             * 若把各层 soup 拼起来后交给 createLayer 的 analyzeMesh，
             * 空间上重合/接近的顶点（两个物体贴合处）会被焊成一个 → 边界消失、粘连。
             *
             * 做法：每层取自己的 {顶点表, 面索引}，顶点表按偏移拼接成全局 uniqVerts，
             * 面索引加偏移拼成 remap；直接产出这两个字段，createLayer 便跳过 analyzeMesh。
             * 各层内部原有的焊接保留，层与层之间绝不合并顶点。 */
            function tableOf(d)
            {
                if (d.uniqVerts && d.remap)
                {
                    return { verts: d.uniqVerts, idx: d.remap };
                }
                if (d.indexed && d.indices && d.positions)
                {
                    return { verts: d.positions, idx: d.indices };
                }
                /* 纯 soup：顶点表就是角点表，索引为恒等（不焊接） */
                var n = Math.floor(d.positions.length / 3);
                var eidx = new Uint32Array(n);
                for (var e = 0; e < n; e++) { eidx[e] = e; }
                return { verts: d.positions, idx: eidx };
            }

            var isGS = kind === 'points' && list.every(function (d)
                { return !!(d && d.splat); });
            var out = {
                kind: kind,
                format: kind === 'mesh' ? 'MESH'
                    : (isGS ? (list[0].format || 'PLY(3DGS)') : 'POINTS'),
                merged: true
            };

            if (kind === 'mesh')
            {
                var tables = [];
                var uvFloats = 0, idxCount = 0;
                for (var p = 0; p < list.length; p++)
                {
                    var d = list[p];
                    if (!d || !d.positions) { return null; }
                    var tb = tableOf(d);
                    tables.push(tb);
                    uvFloats += tb.verts.length;
                    idxCount += tb.idx.length;
                }
                var uv = new Float32Array(uvFloats);
                var rm = new Uint32Array(idxCount);
                var uoff = 0, ioff = 0, vbase = 0;
                for (var q = 0; q < tables.length; q++)
                {
                    uv.set(tables[q].verts, uoff);
                    var tq = tables[q].idx;
                    for (var ri = 0; ri < tq.length; ri++) { rm[ioff + ri] = tq[ri] + vbase; }
                    uoff += tables[q].verts.length;
                    ioff += tq.length;
                    vbase += tables[q].verts.length / 3;
                }
                out.uniqVerts = uv;
                out.remap = rm;
                out.vertCount = Math.floor(uv.length / 3);
                out.count = Math.floor(rm.length / 3);
                /* 不设 indexed/indices：uploadLayer 回退会用 buildIndexed(positions, false)
                 * 得到恒等索引配 soup，渲染与导出各自用自己的配套表，互不干扰。 */

                /* positions 保留为 soup（STL 导出按 soup 读 positions） */
                var pos2 = new Float32Array(rm.length * 3);
                for (var pi = 0; pi < rm.length; pi++)
                {
                    var s = rm[pi] * 3, t = pi * 3;
                    pos2[t] = uv[s]; pos2[t + 1] = uv[s + 1]; pos2[t + 2] = uv[s + 2];
                }
                out.positions = pos2;
            }
            else
            {
                var ptFloats = 0;
                for (var pp = 0; pp < list.length; pp++)
                {
                    if (!list[pp] || !list[pp].positions) { return null; }
                    ptFloats += list[pp].positions.length;
                }
                var posP = new Float32Array(ptFloats);
                var poff = 0;
                for (var pq = 0; pq < list.length; pq++)
                {
                    posP.set(list[pq].positions, poff);
                    poff += list[pq].positions.length;
                }
                out.positions = posP;
                out.count = Math.floor(posP.length / 3);
            }

            /* 按点序拼接的属性数组（长度必须与 positions/3 对应的顶点数一致时才拼） */
            function concatAttr(name, stride)
            {
                var srcs = [];
                var need = 0;
                for (var a = 0; a < list.length; a++)
                {
                    var arr = list[a][name];
                    if (!arr) { return; }
                    srcs.push(arr);
                    need += arr.length;
                }
                var tgt = new Float32Array(need);
                var o = 0;
                for (var b = 0; b < srcs.length; b++) { tgt.set(srcs[b], o); o += srcs[b].length; }
                out[name] = tgt;
            }
            /* mesh 的属性数组按各层自己的顶点表组织，而合并后的 positions 是 soup
             * （角点表），长度口径不同——强行拼会越界。丢弃这些属性，由渲染层用默认值；
             * 几何拓扑本身完整，配准/导出不受影响。点云按点序组织，可安全拼接。 */
            if (kind === 'points')
            {
                concatAttr('normals', 3);
                concatAttr('colors', 3);

                /* 3DGS：高斯属性必须随点序拼接，否则追加/撤销后仍是普通点云。 */
                if (isGS)
                {
                    function concatSplat(name)
                    {
                        var arrs = [], need = 0;
                        for (var sa = 0; sa < list.length; sa++)
                        {
                            var arr = list[sa].splat && list[sa].splat[name];
                            if (!arr) { return null; }
                            arrs.push(arr);
                            need += arr.length;
                        }
                        var merged = new Float32Array(need);
                        var off = 0;
                        for (var sb = 0; sb < arrs.length; sb++)
                        {
                            merged.set(arrs[sb], off);
                            off += arrs[sb].length;
                        }
                        return merged;
                    }
                    var gs = {
                        scales: concatSplat('scales'),
                        rotations: concatSplat('rotations'),
                        opacities: concatSplat('opacities'),
                        sh: concatSplat('sh')
                    };
                    if (gs.scales && gs.rotations && gs.opacities && gs.sh)
                    {
                        var fx = 0, fy = 0, fz = 0, fw = 0;
                        for (var fi = 0; fi < out.count; fi++)
                        {
                            var ms = Math.max(gs.scales[fi * 3], gs.scales[fi * 3 + 1],
                                gs.scales[fi * 3 + 2]);
                            var wt = 1 / (1 + ms);
                            fx += posP[fi * 3] * wt;
                            fy += posP[fi * 3 + 1] * wt;
                            fz += posP[fi * 3 + 2] * wt;
                            fw += wt;
                        }
                        if (fw > 0) { gs.focalPoint = [fx / fw, fy / fw, fz / fw]; }
                        out.splat = gs;
                    }
                }
            }

            /* tags：按点序（长度 = 顶点数），仅点云 */
            var tagsOk = kind === 'points' && list.every(function (d)
                { return !!d.tags && d.tags.length === d.count; });
            if (tagsOk)
            {
                var tg = new (list[0].tags.constructor)(list.reduce(function (s, d) { return s + d.tags.length; }, 0));
                var to = 0;
                for (var t = 0; t < list.length; t++) { tg.set(list[t].tags, to); to += list[t].tags.length; }
                out.tags = tg;
            }

            /* scalars：仅当所有层都含同名标量才合并 */
            var firstSc = kind === 'points' ? list[0].scalars : null;
            if (firstSc && firstSc.length)
            {
                var okSc = true;
                for (var s0 = 1; s0 < list.length; s0++)
                {
                    var ss = list[s0].scalars;
                    if (!ss || ss.length !== firstSc.length) { okSc = false; break; }
                    for (var si = 0; si < firstSc.length; si++)
                    {
                        if (!ss[si] || ss[si].name !== firstSc[si].name) { okSc = false; break; }
                    }
                    if (!okSc) { break; }
                }
                if (okSc)
                {
                    out.scalars = firstSc.map(function (sc, si)
                    {
                        var vals = [];
                        var mn = Infinity, mx = -Infinity;
                        for (var k = 0; k < list.length; k++)
                        {
                            var v = list[k].scalars[si].values;
                            for (var vi = 0; vi < v.length; vi++)
                            {
                                vals.push(v[vi]);
                                if (v[vi] < mn) { mn = v[vi]; }
                                if (v[vi] > mx) { mx = v[vi]; }
                            }
                        }
                        return { name: sc.name, values: vals, min: mn, max: mx };
                    });
                }
            }

            /* bbox 合并 */
            var bb = list[0].bbox;
            if (bb && bb.min && bb.max)
            {
                out.bbox = { min: bb.min.slice(), max: bb.max.slice() };
                for (var bi = 1; bi < list.length; bi++)
                {
                    var b2 = list[bi].bbox;
                    if (!b2) { continue; }
                    for (var c = 0; c < 3; c++)
                    {
                        if (b2.min[c] < out.bbox.min[c]) { out.bbox.min[c] = b2.min[c]; }
                        if (b2.max[c] > out.bbox.max[c]) { out.bbox.max[c] = b2.max[c]; }
                    }
                }
            }
            return out;
        }

        function hasPreview()
        {
            return !!(preview && preview.seg && preview.seg.positions.length);
        }

        /* 预览高亮的显示开关（编辑栏上的「预览」按钮） */
        var previewVisible = true;

        /* 所有预览高亮的刷新都走这里，保证「隐藏」状态下不会被其它操作意外点亮 */
        function refreshPreviewVisual()
        {
            var a = app();
            if (!a || !a.renderer)
            {
                return;
            }
            if (previewVisible && preview && preview.seg &&
                preview.seg.positions && preview.seg.positions.length)
            {
                var L = preview.layer || {};
                a.renderer.setPreview({
                    kind: preview.seg.kind,
                    positions: preview.seg.positions,
                    seg: preview.seg,
                    rem: preview.rem,
                    layerId: L.id,
                    color: L.colorRgb,
                    backColor: L.backColorRgb,
                    shade: L.shadeMode
                });
            }
            else
            {
                a.renderer.setPreview(null);
            }
            a.markDirty();
        }

        function togglePreview()
        {
            previewVisible = !previewVisible;
            refreshPreviewVisual();
            syncButtons();
            say(previewVisible ? '预览：显示' : '预览：已隐藏');
        }

        function selectionCount()
        {
            return preview && preview.regions ? preview.regions.length : 0;
        }

        /* 「继续裁剪」：进入等待第二次框选的状态（不动当前选区） */
        function beginAppend()
        {
            if (!preview)
            {
                say('请先框选一块，再点「继续裁剪」');
                return;
            }
            if (preview.layer.kind !== 'mesh' && preview.layer.kind !== 'points')
            {
                say('该图层类型暂不支持追加选区');
                return;
            }

            pendingAppend = true;
            clearShape();
            setOverlayInteractive(true);     // 追加时重新锁相机等第二次框选
            syncButtons();
            say('追加选区：再框一块，会并入当前选区（重叠部分不重复计入）');
        }

        /* 真正追加：只对「剩余部分」再裁，天然不会重复 */
        function doAppend()
        {
            var sel = selPoints();
            if (!sel)
            {
                say('选区太小或未完成');
                pendingAppend = false;
                syncButtons();
                return;
            }

            var pieces = selectionPieces(sel);
            if (!pieces.length)
            {
                say('选区太小或未完成');
                pendingAppend = false;
                syncButtons();
                return;
            }

            /* 对剩余部分继续裁剪：直接使用当前预览的剩余 data，
             * 网格 / 点云 / 3DGS 各自的配套属性都随 rem 一起传递。 */
            var pseudo = { kind: preview.layer.kind, data: preview.rem };
            var seq = ++clipSeq;
            say('正在计算追加选区…');

            splitLayerAsync(pseudo, [pieces], seq).then(function (r)
            {
                if (!r || seq !== clipSeq) { return; }
                pendingAppend = false;

                if (!r.seg.positions.length)
                {
                    say('追加区域内没有数据，选区保持 ' + selectionCount() + ' 块');
                    syncButtons();
                    return;
                }

                var merged = concatSeg(preview.seg, r.seg);
                if (!merged)
                {
                    say('追加失败：两次裁剪结果类型不一致');
                    syncButtons();
                    return;
                }
                preview.seg = merged;
                preview.rem = r.rem;
                preview.regions.push(pieces);

                refreshPreviewVisual();
                clearShape();
                setOverlayInteractive(false);
                syncButtons();
                var unit = preview.seg.kind === 'mesh' ? ' 面'
                    : (preview.seg.splat ? ' 高斯' : ' 点');
                var n = preview.seg.kind === 'mesh'
                    ? preview.seg.positions.length / 9
                    : preview.seg.positions.length / 3;
                say('已追加：选区 ' + n.toFixed(0) + unit +
                    '（' + preview.regions.length + ' 块）');
            });
        }

        /* 撤销一步：弹出最后一块选区，从原始数据重放剩下的 */
        function undoSelection()
        {
            if (!preview || !preview.regions || !preview.regions.length)
            {
                return;
            }

            preview.regions.pop();
            pendingAppend = false;

            var layer = preview.layer;
            var seg = null;
            var srcD = layer.data;
            var rem = {
                kind: srcD.kind || (layer.kind === 'mesh' ? 'mesh' : 'points'),
                positions: srcD.uniqVerts || srcD.positions,
                remap: srcD.remap || null,
                count: srcD.count,
                vertCount: srcD.vertCount,
                format: srcD.format,
                normals: srcD.normals || null,
                tags: srcD.tags || null,
                colors: srcD.colors || null,
                scalars: srcD.scalars || null,
                splat: srcD.splat || null
            };
            var regions = preview.regions.slice();
            var seq = ++clipSeq;
            say('正在重算撤销…');

            function step(i)
            {
                if (seq !== clipSeq) { return; }
                if (i >= regions.length)
                {
                    var a = app();
                    if (!seg)
                    {
                        preview = null;
                        a.renderer.setPreview(null);
                        a.markDirty();
                        syncButtons();
                        say('已撤销到空选区');
                        return;
                    }
                    preview.seg = seg;
                    preview.rem = rem;
                    refreshPreviewVisual();
                    syncButtons();
                    var unit = seg.kind === 'mesh' ? ' 面'
                        : (seg.splat ? ' 高斯' : ' 点');
                    var n = seg.kind === 'mesh'
                        ? seg.positions.length / 9
                        : seg.positions.length / 3;
                    say('已撤销一步，剩 ' + regions.length + ' 块 · ' +
                        n.toFixed(0) + unit);
                    return;
                }

                splitLayerAsync({ kind: layer.kind, data: rem }, [regions[i]], seq)
                    .then(function (r)
                {
                    if (!r || seq !== clipSeq) { return; }
                    seg = seg ? concatSeg(seg, r.seg) : r.seg;
                    rem = r.rem;
                    step(i + 1);
                });
            }
            step(0);
        }

        /* ---------------- 应用 ---------------- */

        function applySplit()
        {
            var tSplit = global.MV.ui.nowMs();
            if (!preview)
            {
                say('还没有可应用的预览');
                return;
            }

            var a = app();
            var src = preview.layer;
            var seg = preview.seg;
            var rem = preview.rem;

            if (!seg.positions.length || !rem.positions.length)
            {
                say('拆分结果为空，请调整选区');
                return;
            }

            seg.bbox = bboxOf(seg.positions);
            rem.bbox = bboxOf(rem.positions);

            var key = src.name + '|' + Date.now();
            var lSeg = a.createLayer(src.name + '_segmented', src.slot, seg, key + '|seg');
            var lRem = a.createLayer(src.name + '_remaining', src.slot, rem, key + '|rem');
            lSeg.parentId = src.id;      // 结果挂到源图层的下一级
            lRem.parentId = src.id;

            a.renderer.uploadLayer(lSeg);
            a.renderer.uploadLayer(lRem);
            a.layers.push(lSeg);
            a.layers.push(lRem);

            src.visible = false;

            // 源图层已隐藏且不再参与渲染：释放其显存（data 仍在内存，重新勾选会自动重建）
            if (hooks.releaseGpu) { hooks.releaseGpu(src); }

            a.selectedId = lSeg.id;
            if (typeof clipSeq === 'number') { clipSeq++; }
            a.renderer.setPreview(null);
            preview = null;
            pendingAppend = false;
            setOverlayInteractive(false);

            hooks.refreshTree();
            hooks.refreshProps();
            a.markDirty();
            setMode(null);
            say('已拆分：' + lSeg.name + ' / ' + lRem.name + '（原图层已隐藏）');

            var totalV = seg.positions.length + rem.positions.length;
            var keepPct = totalV > 0 ? Math.round(seg.positions.length * 100 / totalV) : 0;
            global.MV.ui.logTiming('裁剪拆分', global.MV.ui.nowMs() - tSplit, '保留 ' + keepPct + '%');
        }

        /* ---------------- 事件 ---------------- */

        function bindEvents()
        {
            overlay.addEventListener('pointerdown', function (ev)
            {
                if (!mode)
                {
                    return;
                }
                ev.preventDefault();
                var p = toCanvasCSS(ev);

                if (mode === 'rect')
                {
                    dragging = true;
                    startPt = p;
                    rect = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
                    redrawShape();
                }
                else
                {
                    poly.push(p);
                    redrawShape();
                }
            });

            overlay.addEventListener('pointermove', function (ev)
            {
                if (mode !== 'rect' || !dragging || !rect)
                {
                    return;
                }
                var p = toCanvasCSS(ev);
                rect.x1 = p.x;
                rect.y1 = p.y;
                redrawShape();
            });

            overlay.addEventListener('pointerup', function (ev)
            {
                if (mode !== 'rect' || !dragging)
                {
                    return;
                }
                dragging = false;
                if (Math.abs(rect.x1 - rect.x0) > 3 && Math.abs(rect.y1 - rect.y0) > 3)
                {
                    computePreview();
                }
                else
                {
                    rect = null;
                    redrawShape();
                    say('框选太小，请重新拖动');
                }
            });

            overlay.addEventListener('dblclick', function (ev)
            {
                if (mode !== 'poly')
                {
                    return;
                }
                ev.preventDefault();
                // 双击会产生两次 pointerdown，去掉重复点
                if (poly.length >= 2)
                {
                    var a = poly[poly.length - 1];
                    var b = poly[poly.length - 2];
                    if (Math.abs(a.x - b.x) < 3 && Math.abs(a.y - b.y) < 3)
                    {
                        poly.pop();
                    }
                }
                if (poly.length >= 3)
                {
                    computePreview();
                }
                else
                {
                    say('多边形至少需要 3 个点');
                }
            });
        }

        /* ---------------- 导出 ---------------- */

        /* 自测 / 演示：?demo=seg 自动框选模型左侧一块（&segapply=1 直接应用拆分） */
        function demoIfRequested()
        {
            var cfg = global.MV.config || {};
            if (cfg.demo !== 'seg')
            {
                return;
            }

            var tries = 0;
            function tick()
            {
                var a = app();
                var target = null;
                if (a)
                {
                    for (var i = 0; i < a.layers.length; i++)
                    {
                        if ((a.layers[i].kind === 'mesh' || a.layers[i].kind === 'points') &&
                            a.layers[i].visible)
                        {
                            target = a.layers[i];
                            break;
                        }
                    }
                }
                var v0 = a && a.views[0];
                if (!target || !v0 || !v0.rect || !(v0.rect.w > 0) || tries++ > 60)
                {
                    // 用 setTimeout 而非 rAF：无头浏览器里 rAF 可能不再推进，导致 demo 永不执行
                    return global.setTimeout(tick, 16);
                }

                a.selectedId = target.id;
                hooks.refreshTree();
                hooks.refreshProps();

                setMode('rect');

                var cv = hooks.canvas ? hooks.canvas() : null;
                var w = (cv && cv.clientWidth) || 800;
                var h = (cv && cv.clientHeight) || 600;
                rect = { x0: w * 0.44, y0: h * 0.36, x1: w * 0.66, y1: h * 0.70 };
                redrawShape();
                computePreview();

                // 无头浏览器里 rAF 可能不再推进，这里主动画一帧
                try
                {
                    a.renderFrame();
                }
                catch (e)
                {
                    /* ignore */
                }


                if (cfg.segapply)
                {
                    applySplit();
                }
            }
            global.requestAnimationFrame(tick);
        }

        /* 交互接线交给 app：这里只暴露纯逻辑入口 */
        function currentMode()
        {
            return mode;
        }

        function toggleMode(m)
        {
            setMode(mode === m ? null : m);
        }

        function cancelEdit()
        {
            setMode(null);
            say('已取消编辑');
        }

        /* 空格在裁剪模式内的双态语义：
         *   绘制中（相机锁定）-> 释放到浏览，保留已算出的 preview / 选区；
         *   浏览中（相机自由）-> 继续绘制 / 追加下一块选区。 */
        function toggleSpaceBrowse()
        {
            if (!mode) { return false; }

            if (spaceBrowse)
            {
                spaceBrowse = false;
                if (hasPreview())
                {
                    beginAppend();
                }
                else
                {
                    setOverlayInteractive(true);
                    syncButtons();
                    say(mode === 'poly' ? '继续多边形选点' : '继续框选');
                }
                return true;
            }

            /* 已有预览时本来就是浏览态，空格沿用旧语义“继续追加”。 */
            if (hasPreview())
            {
                beginAppend();
                return true;
            }

            spaceBrowse = true;
            clearShape();
            setOverlayInteractive(false);
            syncButtons();
            say('裁剪已暂停：可自由转视角，空格继续框选');
            return true;
        }

        function onKey(ev)
        {
            // 兼容直接调用：全局快捷键已在捕获阶段优先分发 Space，这里保留裁剪兜底
            if ((ev.key === ' ' || ev.code === 'Space') && mode)
            {
                ev.preventDefault();
                toggleSpaceBrowse();
                return true;
            }

            if (ev.key === 'Escape' && mode)
            {
                setMode(null);
                return true;
            }
            if (ev.key === 'Enter' && mode === 'poly' && poly.length >= 3)
            {
                computePreview();
                return true;
            }
            return false;
        }

        /* 拾取查询：纯几何计算在 algo.js，这里只组装参数与还原结果。 */
        var pickWorker = null;
        var pickWorkerBroken = false;
        var pickPending = Object.create(null);
        var pickReqId = 0;
        var clipPending = Object.create(null);
        var clipReqId = 0;
        var workerSceneSig = '';
        var coreSceneSig = '';
        var coreScenes = null;

        function pickScriptVersion()
        {
            if (typeof document === 'undefined') { return ''; }
        var s = document.querySelector('script[src*="algo.js"]') ||
                document.querySelector('script[src*="app.js"]');
            if (!s) { return ''; }
            var m = /[?&]v=([^&]+)/.exec(s.src);
            return m ? m[1] : '';
        }

        function getPickWorker()
        {
            if (pickWorker || pickWorkerBroken) { return pickWorker; }
            if (!/^https?:$/.test(global.location.protocol) || !global.Worker)
            {
                pickWorkerBroken = true;
                return null;
            }
            try
            {
                var v = pickScriptVersion();
                pickWorker = new global.Worker('js/worker_algo.js' + (v ? ('?v=' + v) : ''));
                pickWorker.onmessage = function (ev)
                {
                    var m = ev.data || {};
                    if (m.cmd === 'error' || m.cmd === 'clipError')
                    {
                        var ids = [];
                        for (var k in pickPending) { ids.push(k); }
                        for (var i = 0; i < ids.length; i++)
                        {
                            var pe = pickPending[ids[i]];
                            delete pickPending[ids[i]];
                            pe.resolve(pickSync(pe.app, pe.ray, pe.layers));
                        }
                        for (var ck in clipPending)
                        {
                            var cp = clipPending[ck];
                            delete clipPending[ck];
                            cp.reject(new Error(m.message || 'clip worker error'));
                        }
                        if (m.cmd === 'error')
                        {
                            pickWorkerBroken = true;
                            workerSceneSig = '';
                        }
                        return;
                    }
                    if (m.cmd === 'clip')
                    {
                        var c = clipPending[m.id];
                        if (!c) { return; }
                        delete clipPending[m.id];
                        c.resolve(m.result);
                        return;
                    }
                    if (m.cmd !== 'pick') { return; }
                    var p = pickPending[m.id];
                    if (!p) { return; }
                    delete pickPending[m.id];
                    p.resolve(hydrateHit(m.hit, p.app));
                };
                pickWorker.onerror = function ()
                {
                    pickWorkerBroken = true;
                    workerSceneSig = '';
                    var keys = [];
                    for (var k2 in pickPending) { keys.push(k2); }
                    for (var j = 0; j < keys.length; j++)
                    {
                        var pj = pickPending[keys[j]];
                        delete pickPending[keys[j]];
                        pj.resolve(pickSync(pj.app, pj.ray, pj.layers));
                    }
                    for (var ckey in clipPending)
                    {
                        var cj = clipPending[ckey];
                        delete clipPending[ckey];
                        cj.reject(new Error('clip worker unavailable'));
                    }
                    try { pickWorker.terminate(); } catch (e) { }
                    pickWorker = null;
                };
            }
            catch (e)
            {
                pickWorkerBroken = true;
                pickWorker = null;
            }
            return pickWorker;
        }

        function sceneSignature(app)
        {
            var parts = [];
            for (var i = 0; i < app.layers.length; i++)
            {
                var l = app.layers[i];
                if (!l.gpu) { continue; }
                var n = l.kind === 'mesh' ? (l.gpu.triCount || 0) : (l.gpu.count || 0);
                var typ = (l.data && l.data.splat) ? 'gsplat' : l.kind;
                parts.push(l.id + ':' + typ + ':' + n);
            }
            return parts.join('|');
        }

        function buildScenes(app, copy)
        {
            var scenes = Object.create(null);
            var transfers = [];
            for (var i = 0; i < app.layers.length; i++)
            {
                var l = app.layers[i];
                if (!l.gpu) { continue; }
                var d = l.data || {};
                var sc = { kind: l.kind === 'mesh' ? 'mesh' : 'points' };
                if (sc.kind === 'mesh')
                {
                    var src = d.uniqVerts || d.positions;
                    sc.positions = copy ? new Float32Array(src) : src;
                    var ri = d.remap || null;
                    sc.remap = ri ? (copy ? new Uint32Array(ri) : ri) : null;
                    sc.count = l.gpu.triCount || d.count || 0;
                    if (copy && sc.positions.buffer) { transfers.push(sc.positions.buffer); }
                    if (copy && sc.remap && sc.remap.buffer) { transfers.push(sc.remap.buffer); }
                }
                else
                {
                    sc.positions = copy ? new Float32Array(d.positions) : d.positions;
                    sc.count = l.gpu.count || 0;
                    sc.format = d.format || null;
                    sc.normals = d.normals ? (copy ? new Float32Array(d.normals) : d.normals) : null;
                    sc.tags = d.tags ? (copy ? d.tags.slice() : d.tags) : null;
                    sc.colors = d.colors ? (copy ? new Float32Array(d.colors) : d.colors) : null;
                    sc.scalars = d.scalars ? d.scalars.map(function (s)
                    {
                        return { name: s.name,
                            values: s.values ? (copy ? new Float32Array(s.values) : s.values) : null };
                    }) : null;
                    if (d.splat)
                    {
                        var sp = d.splat;
                        sc.splat = {
                            scales: copy ? new Float32Array(sp.scales) : sp.scales,
                            rotations: copy ? new Float32Array(sp.rotations) : sp.rotations,
                            opacities: copy ? new Float32Array(sp.opacities) : sp.opacities,
                            sh: copy ? new Float32Array(sp.sh) : sp.sh
                        };
                    }
                    if (copy)
                    {
                        if (sc.positions && sc.positions.buffer) { transfers.push(sc.positions.buffer); }
                        if (sc.normals && sc.normals.buffer) { transfers.push(sc.normals.buffer); }
                        if (sc.colors && sc.colors.buffer) { transfers.push(sc.colors.buffer); }
                        if (sc.splat)
                        {
                            ['scales', 'rotations', 'opacities', 'sh'].forEach(function (key)
                            {
                                if (sc.splat[key] && sc.splat[key].buffer)
                                {
                                    transfers.push(sc.splat[key].buffer);
                                }
                            });
                        }
                        if (sc.scalars)
                        {
                            for (var si = 0; si < sc.scalars.length; si++)
                            {
                                if (sc.scalars[si].values && sc.scalars[si].values.buffer)
                                {
                                    transfers.push(sc.scalars[si].values.buffer);
                                }
                            }
                        }
                    }
                }
                scenes[l.id] = sc;
            }
            return { scenes: scenes, transfers: transfers };
        }

        function hydrateHit(hit, app)
        {
            if (!hit) { return null; }
            var layer = null;
            for (var i = 0; i < app.layers.length; i++)
            {
                if (app.layers[i].id === hit.layerId) { layer = app.layers[i]; break; }
            }
            if (!layer) { return null; }
            hit.layer = layer;
            return hit;
        }

        function pickSync(app, ray, layers)
        {
            var sig = sceneSignature(app);
            if (sig !== coreSceneSig || !coreScenes)
            {
                coreScenes = buildScenes(app, false).scenes;
                coreSceneSig = sig;
            }
            return global.MV.algoCore.pickScene(ray.eye, ray.dir, layers, coreScenes);
        }

        function pickAsync(app, ray, layers)
        {
            var total = 0;
            for (var i = 0; i < layers.length; i++)
            {
                var l = null;
                for (var j = 0; j < app.layers.length; j++)
                {
                    if (app.layers[j].id === layers[i].id) { l = app.layers[j]; break; }
                }
                if (!l || !l.gpu) { continue; }
                total += l.kind === 'mesh' ? (l.gpu.triCount || 0) : (l.gpu.count || 0);
            }
            if (total < 4000) { return Promise.resolve(pickSync(app, ray, layers)); }
            var W = getPickWorker();
            if (!W) { return Promise.resolve(pickSync(app, ray, layers)); }

            var sig = sceneSignature(app);
            if (sig !== workerSceneSig)
            {
                var snap = buildScenes(app, true);
                W.postMessage({ cmd: 'initScene', scenes: snap.scenes, signature: sig }, snap.transfers);
                workerSceneSig = sig;
            }
            var id = ++pickReqId;
            return new Promise(function (resolve)
            {
                pickPending[id] = { resolve: resolve, app: app, ray: ray, layers: layers };
                W.postMessage({ id: id, cmd: 'pick', req: {
                    eye: ray.eye, dir: ray.dir, layers: layers
                } });
            });
        }

        function clipSync(layer, regions)
        {
            var core = global.MV.algoCore;
            if (!core || !core.splitMeshByRegions) { return null; }
            return layer.kind === 'mesh'
                ? core.splitMeshByRegions(layer, regions)
                : core.splitPointsByRegions(layer, regions);
        }

        function sceneSnapshotOfLayer(layer)
        {
            var d = layer.data || {};
            var sc = { kind: layer.kind === 'mesh' ? 'mesh' : 'points' };
            var transfers = [];
            if (sc.kind === 'mesh')
            {
                var src = d.uniqVerts || d.positions;
                sc.positions = new Float32Array(src);
                if (d.remap) { sc.remap = new Uint32Array(d.remap); }
                sc.count = d.count || Math.floor(src.length / 9);
                transfers.push(sc.positions.buffer);
                if (sc.remap) { transfers.push(sc.remap.buffer); }
            }
            else
            {
                sc.positions = new Float32Array(d.positions);
                sc.count = d.count || Math.floor(sc.positions.length / 3);
                sc.format = d.format || null;
                if (d.normals) { sc.normals = new Float32Array(d.normals); }
                if (d.tags) { sc.tags = new Float32Array(d.tags); }
                if (d.colors) { sc.colors = new Float32Array(d.colors); }
                if (d.scalars)
                {
                    sc.scalars = d.scalars.map(function (s)
                    {
                        var o = { name: s.name, values: s.values ? new Float32Array(s.values) : null };
                        if (o.values) { transfers.push(o.values.buffer); }
                        return o;
                    });
                }
                if (d.splat)
                {
                    var sp = d.splat;
                    sc.splat = {
                        scales: new Float32Array(sp.scales),
                        rotations: new Float32Array(sp.rotations),
                        opacities: new Float32Array(sp.opacities),
                        sh: new Float32Array(sp.sh)
                    };
                }
                transfers.push(sc.positions.buffer);
                if (sc.normals) { transfers.push(sc.normals.buffer); }
                if (sc.tags) { transfers.push(sc.tags.buffer); }
                if (sc.colors) { transfers.push(sc.colors.buffer); }
                if (sc.splat)
                {
                    ['scales', 'rotations', 'opacities', 'sh'].forEach(function (key)
                    {
                        if (sc.splat[key] && sc.splat[key].buffer)
                        {
                            transfers.push(sc.splat[key].buffer);
                        }
                    });
                }
            }
            return { scene: sc, transfers: transfers };
        }

        function clipAsync(layer, regions)
        {
            var W = getPickWorker();
            if (!W || !layer) { return Promise.resolve(clipSync(layer, regions)); }
            var snap = sceneSnapshotOfLayer(layer);
            var id = ++clipReqId;
            return new Promise(function (resolve, reject)
            {
                clipPending[id] = { resolve: resolve, reject: reject };
                W.postMessage({ id: id, cmd: 'clip', req: {
                    scene: snap.scene, kind: layer.kind, regions: regions
                } }, snap.transfers);
            });
        }

        global.MV.clipComputeAsync = function (layer, regions)
        {
            if (!layer) { return Promise.resolve(null); }
            return clipAsync(layer, regions).catch(function ()
            {
                return clipSync(layer, regions);
            });
        };

        function pickableLayers(app, clientX, onlyId)
        {
            var vi = app.viewIndexAt ? app.viewIndexAt(clientX) : 0;
            var v = app.views && app.views[vi];
            var out = [];
            for (var i = 0; i < app.layers.length; i++)
            {
                var l = app.layers[i];
                if (onlyId && l.id !== onlyId) { continue; }
                if (!l.visible || !l.gpu) { continue; }
                /* 双窗：当前视口槽位（左 A / 右 B）+ 公共 S 可拾取，对侧槽位不参与。
                 * 当前槽位优先级更高，S 作为两侧共享基准仍可被命中。
                 * 单窗：所有可见图层可拾取；显式 rayPickLayer(layerId) 不受此限制。 */
                if (!onlyId && !(app.settings && app.settings.singleView))
                {
                    var activeSlot = vi === 0 ? 'A' : (vi === 1 ? 'B' : null);
                    if (activeSlot && l.slot !== activeSlot && l.slot !== 'S') { continue; }
                }
                var req = { id: l.id, kind: l.kind === 'mesh' ? 'mesh' : 'points' };
                req.slot = l.slot;
                req.priority = (l.slot === 'S') ? 0 : 1;
                if (req.kind === 'points')
                {
                    req.shape = app.pickShape(l, vi);
                    req.camB = v && v.camera ? v.camera.basis() : null;
                }
                out.push(req);
            }
            out.sort(function (a, b)
            {
                return (b.priority || 0) - (a.priority || 0);
            });
            return out;
        }

        function installPickQueryMethods()
        {
            var App = global.MV && global.MV.App;
            if (!App) { return; }

        App.prototype.pickShape = function (layer, vi)
        {
            var bb0 = layer.data && layer.data.bbox;
            var fallbackR = (bb0 && bb0.min && bb0.max)
                ? Math.max(global.MV.math.BBox.radius(bb0) * 0.012, 1e-6)
                : 1.0;
            var v = this.views && this.views[vi];
            if (!v || !v.camera || !v.rect)
            {
                return { core: fallbackR, arm: fallbackR, thick: fallbackR, perPx: fallbackR / 8 };
            }
            var bb = layer.data.bbox;
            if (!bb || !bb.min || !bb.max)
            {
                return { core: fallbackR, arm: fallbackR, thick: fallbackR, perPx: fallbackR / 8 };
            }
            var b = v.camera.basis();
            var cx = (bb.min[0] + bb.max[0]) * 0.5 - b.eye[0];
            var cy = (bb.min[1] + bb.max[1]) * 0.5 - b.eye[1];
            var cz = (bb.min[2] + bb.max[2]) * 0.5 - b.eye[2];
            var depth = cx * b.forward[0] + cy * b.forward[1] + cz * b.forward[2];
            if (depth <= 1e-6) { depth = Math.sqrt(cx * cx + cy * cy + cz * cz); }
            if (depth <= 1e-6)
            {
                return { core: fallbackR, arm: fallbackR, thick: fallbackR, perPx: fallbackR / 8 };
            }
            var viewH = Math.max(v.rect.h / (this.dpr || 1), 1);
            var perPx = 2 * depth * Math.tan(v.camera.fov * 0.5) / viewH;
            var scale = (this.settings && this.settings.pointScale) || 1;
            var ptPx = (layer.pointSize || 3) * scale;
            var radiusPx = Math.max(ptPx * 0.5, 1);
            var corePx = Math.max(radiusPx + 8, 12);
            var thickPx = Math.max(radiusPx + 4, 6);
            var armPx = Math.max(radiusPx + 16, 22);
            return {
                core: perPx * corePx,
                arm: perPx * armPx,
                thick: perPx * thickPx,
                perPx: perPx
            };
        };

        App.prototype.rayPickLayer = function (clientX, clientY, layerId)
        {
            var ray = this.rayFromScreen(clientX, clientY);
            var layers = pickableLayers(this, clientX, layerId);
            if (!layers.length) { return Promise.resolve(null); }
            var self = this;
            return pickAsync(this, ray, layers).then(function (hit)
            {
                return hydrateHit(hit, self);
            });
        };

        App.prototype.rayPick = function (clientX, clientY)
        {
            var ray = this.rayFromScreen(clientX, clientY);
            var layers = pickableLayers(this, clientX, null);
            if (!layers.length) { return Promise.resolve(null); }
            var self = this;
            return pickAsync(this, ray, layers).then(function (hit)
            {
                return hydrateHit(hit, self);
            });
        };

        }

        /* 射线基础：屏幕坐标与相机互转 */
        function installRayMethods()
        {
            var App = global.MV && global.MV.App;
            if (!App) { return; }

        App.prototype.worldToScreen = function (p, vi)
        {
            vi = vi || 0;
            var v = this.views && this.views[vi];
            if (!v || !v.camera) { return null; }

            var cam = v.camera;
            var rect = v.rect;
            var dpr = this.dpr || 1;
            var b = cam.basis();

            var dx = p[0] - b.eye[0];
            var dy = p[1] - b.eye[1];
            var dz = p[2] - b.eye[2];

            var zc = dx * b.forward[0] + dy * b.forward[1] + dz * b.forward[2];
            if (zc <= 1e-9) { return null; }            // 在相机背后

            var xc = dx * b.right[0] + dy * b.right[1] + dz * b.right[2];
            var yc = dx * b.up[0] + dy * b.up[1] + dz * b.up[2];

            var tanH = Math.tan(cam.fov * 0.5);
            var aspect = rect.w / Math.max(rect.h, 1);

            var isOrtho = cam.projection === 'ortho';
            var scaleH = isOrtho ? Math.max(cam.orthoScale, 1e-6) : zc * tanH;
            var scaleW = scaleH * aspect;
            var px = ((xc / Math.max(scaleW, 1e-12)) + 1) / 2 * rect.w + rect.x;
            var py = (1 - (yc / Math.max(scaleH, 1e-12))) / 2 * rect.h + rect.y;

            /* 落在本视图矩形外就不返回 —— 双视图并排时，
             * 一个点只应出现在真正看得到它的那一侧。 */
            if (px < rect.x || px > rect.x + rect.w ||
                py < rect.y || py > rect.y + rect.h)
            {
                return null;
            }

            return { x: px / dpr, y: py / dpr, depth: zc };
        };

        /* 宽松拾取图层：把每个可见图层的 bbox 8 角点投影到屏幕，
         * 点击落在其包围矩形内就算命中；多个命中时取投影面积最小（最贴近点击处）的。
         * 仅用于"点数据切换选中层"的兜底，不返回精确交点。 */
        App.prototype.pickLayerLoose = function (clientX, clientY)
        {
            var vi = this.viewIndexAt ? this.viewIndexAt(clientX, clientY) : 0;
            var best = null, bestArea = Infinity;
            for (var i = 0; i < this.layers.length; i++)
            {
                var L = this.layers[i];
                if (!L.visible || !L.gpu) { continue; }
                var v = this.views && this.views[vi];
                if (v && v.slots && !(this.settings && this.settings.singleView) &&
                    !v.slots[L.slot] && L.slot !== 'S') { continue; }
                var bb = L.data && L.data.bbox;
                if (!bb || !bb.min || !bb.max) { continue; }
                var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                var ok = false;
                for (var c = 0; c < 8; c++)
                {
                    var p = [
                        (c & 1) ? bb.max[0] : bb.min[0],
                        (c & 2) ? bb.max[1] : bb.min[1],
                        (c & 4) ? bb.max[2] : bb.min[2]
                    ];
                    var s = this.worldToScreen(p, vi);
                    if (!s) { continue; }
                    ok = true;
                    if (s.x < minX) { minX = s.x; }
                    if (s.x > maxX) { maxX = s.x; }
                    if (s.y < minY) { minY = s.y; }
                    if (s.y > maxY) { maxY = s.y; }
                }
                if (!ok) { continue; }
                /* 留一点容差，避免点在边缘时选不中 */
                var pad = 4;
                if (clientX < minX - pad || clientX > maxX + pad ||
                    clientY < minY - pad || clientY > maxY + pad) { continue; }
                var area = (maxX - minX) * (maxY - minY);
                if (area < bestArea) { bestArea = area; best = L; }
            }
            return best;
        };

        /* 屏幕坐标 → 当前视图 NDC，透视 / 正交共用 */
        App.prototype.ndcAt = function (clientX, clientY)
        {
            var vi = this.viewIndexAt(clientX);
            var v = this.views[vi];
            var rect = v.rect;
            var cr = this.canvas.getBoundingClientRect();
            var dpr = this.dpr || 1;
            var px = (clientX - cr.left) * dpr - rect.x;
            var py = (clientY - cr.top) * dpr - rect.y;
            return {
                vi: vi,
                ndcX: px / Math.max(rect.w, 1) * 2 - 1,
                ndcY: 1 - py / Math.max(rect.h, 1) * 2,
                aspect: rect.w / Math.max(rect.h, 1)
            };
        };

        App.prototype.rayFromScreen = function (clientX, clientY)
        {
            var q = this.ndcAt(clientX, clientY);
            var v = this.views[q.vi];
            var cam = v.camera;
            var ray = cam.screenRay(q.ndcX, q.ndcY, q.aspect);
            return {
                eye: ray.origin,
                vi: q.vi,
                dir: ray.dir
            };
        };

        }

        /* 拾取查询：按层求交、十字判定、命中信息组装 */

        /* 拾取状态：光标、模式开关、点列表、旋转中心 */
        function installPickStateMethods()
        {
            var App = global.MV && global.MV.App;
            if (!App) { return; }

        App.prototype.pickTarget = function (clientX, clientY)
        {
            var self = this;
            Promise.resolve(this.rayPick(clientX, clientY)).then(function (hit)
            {
                if (!hit)
                {
                    hooks.notify('未拾取到数据（Ctrl + 左键单击模型，或先点「重设」）');
                    return;
                }
                self.views[self.viewIndexAt(clientX)].camera.target = hit.pos.slice();
                self.markDirty();
                hooks.notify('旋转中心已设为 (' + hit.pos[0].toFixed(2) + ', ' +
                    hit.pos[1].toFixed(2) + ', ' + hit.pos[2].toFixed(2) + ')');
            });
        };

        App.prototype.setPickCursor = function (on)
        {
            if (!this.canvas) { return; }
            if (on) { this.canvas.classList.add('picking'); }
            else { this.canvas.classList.remove('picking'); }
        };

        /* 光标由四个来源共享：拾取模式、设旋转中心、N-N 选点、框选临时锁。
         * 用户视角锁不参与：锁定后这些工具照常用，准星不能被锁掉。 */
        App.prototype._syncPickCursor = function ()
        {
            this.setPickCursor(!!((this.pickInfo && !this.pickSuspended) ||
                this.pickMode || this.suppressPick || this.cameraLockSeg));
        };

        App.prototype.setPickInfo = function (on)
        {
            this.pickInfo = !!on;
            this.pickSuspended = false;  // 每次进入 / 退出都回到活动取点态
            if (this.pickInfo)
            {
                this.pickPoints = this.pickPoints || [];
                this._syncPickCursor();
                hooks.notify('拾取模式：在数据上单击取点，Esc 退出');
            }
            else
            {
                /* 退出即清空。原来只切光标、保留 pickPoints，于是：
                 *   - 视图里的序号标签一直挂着
                 *   - renderPickBar 的判断是「未激活且无点才隐藏」，
                 *     点还在就照样显示，信息栏也留在那儿
                 * 下次进入拾取模式还会看到上次的残留。 */
                this.pickPoints = [];
                this._syncPickCursor();
                hooks.notify('已退出拾取模式');
            }

            // pickPoints 已清空，这里传进去的就是空数组，信息栏随之隐藏
            hooks.renderPickBar(this.pickPoints || [], this.pickInfo);


            this.markDirty();
        };

        App.prototype.togglePickInfo = function ()
        {
            this.setPickInfo(!this.pickInfo);
        };

        /* 空格暂停拾取：只关掉“单击加点”，不清空 pickPoints，
         * 视角照常旋转 / 缩放；再按空格继续取点。 */
        App.prototype.setPickSuspended = function (on)
        {
            var next = !!on;
            if (!this.pickInfo || this.pickSuspended === next) { return; }
            this.pickSuspended = next;
            this._syncPickCursor();
            hooks.renderPickBar(this.pickPoints || [], this.pickInfo);
            hooks.notify(next
                ? '已暂停拾取：可自由转视角，空格继续取点（已拾取点保留）'
                : '继续拾取：单击数据取点');
            this.markDirty();
        };

        App.prototype.addPickPoint = function (clientX, clientY, hit0)
        {
            var self = this;
            Promise.resolve(hit0 || this.rayPick(clientX, clientY)).then(function (hit)
            {
                if (!hit)
                {
                    hooks.notify('未拾取到数据（点在模型或点云上）');
                    return;
                }
                self.pickPoints = self.pickPoints || [];
                /* 不限个数：边长 / 角度取最近几个点计算，其余照样在信息栏列出坐标。
                 * 网格命中已由 pickScene 带回 tri（0 基面片索引），渲染清单时直接展示。 */
                self.pickPoints.push(hit);
                hooks.renderPickBar(self.pickPoints, true);
                hooks.notify('已拾取 ' + self.pickPoints.length + ' 个点（Esc 退出）');
                self.markDirty();
            });
        };

        App.prototype.clearPicks = function ()
        {
            this.pickPoints = [];
            hooks.renderPickBar([], this.pickInfo);
            this.markDirty();
        };

        App.prototype.beginPickCenter = function ()
        {
            this.pickMode = true;
            this._syncPickCursor();
            hooks.notify('点击模型表面设置旋转中心（Esc 取消）');
        };

        App.prototype.cancelPickCenter = function ()
        {
            if (!this.pickMode)
            {
                return;
            }
            this.pickMode = false;
            if (this.canvas) { this.canvas.style.cursor = ''; }
            this._syncPickCursor();
            hooks.notify('已取消设置旋转中心');
        };

        }

        function installPickMethods()
        {
            installRayMethods();
            installPickQueryMethods();
            installPickStateMethods();
        }

        global.MV.algo = global.MV.algo || {};
        global.MV.algo.installAppMethods = installPickMethods;
        global.MV.algo.bindHooks = bindHooks;

        /* 裁剪的交互入口（app 绑定按钮 / 键盘后调用） */
        global.MV.algo.currentMode = currentMode;
        global.MV.algo.toggleMode = toggleMode;
        global.MV.algo.applySplit = applySplit;
        global.MV.algo.mergeData = mergeData;
        global.MV.algo.cancelEdit = cancelEdit;
        global.MV.algo.onKey = onKey;
        global.MV.algo.toggleSpaceBrowse = toggleSpaceBrowse;
        global.MV.algo.demoIfRequested = demoIfRequested;

        /* 裁剪改造：追加选区 / 撤销 / 状态查询 */
        global.MV.algo.setMode = setMode;
        global.MV.algo.togglePreview = togglePreview;
        global.MV.algo.beginAppend = beginAppend;
        global.MV.algo.undoSelection = undoSelection;
        global.MV.algo.hasPreview = hasPreview;
        global.MV.algo.selectionCount = selectionCount;

    })(window);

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
                if (inEditable(e)) { return; }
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
