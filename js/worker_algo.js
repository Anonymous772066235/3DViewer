/* [W·后台] worker_algo.js — 拾取/裁剪 + 配准 Worker
 * 协议：拾取/裁剪 {cmd:'initScene'|'pick'|'clip'|'updateVisibility'|'dispose', ...}
 *       配准     {cmd:'coarseInit'|'coarseStep'|'init'|'solve'|'cancel', ...}
 * 依赖：core.js / algo.js（importScripts，?v= 与页面一致）
 * 同一脚本两处实例化：拾取/裁剪与配准互不共享状态。 */
self.window = self;

var QS = location.search || '';
importScripts('core.js' + QS, 'algo.js' + QS);

var scenes = Object.create(null);
var signature = '';

/* 配准状态与 pick/clip 完全隔离；两个 Worker 实例各有一份。 */
var alignState = {
    fixedPos: null,
    fixedNrm: null,
    kdFixed: null,
    cancelled: false,
    activeCoarse: null,
    activeSolver: null
};

function postAlign(id, m)
{
    m.id = id;
    self.postMessage(m);
}

function ensureAlignKd()
{
    if (!alignState.kdFixed && alignState.fixedPos)
    {
        alignState.kdFixed = self.MV.kdtree.build(alignState.fixedPos);
    }
    return alignState.kdFixed;
}

/* 网格样本的法向在 Worker 内算，口径与 three.js 一致。 */
function alignNormalsOf(sample)
{
    if (!sample) { return null; }
    if (sample.nrm) { return sample.nrm; }
    if (sample.kind !== 'mesh' || !sample.pos) { return null; }
    var fn = self.MV.icp && self.MV.icp.computeVertexNormals;
    if (!fn) { return null; }
    var r = fn(sample.pos, sample.remap || null, sample.vertCount || null);
    return r.normals;
}

function doAlignCoarseInit(id, msg)
{
    if (!self.MV.super4pcs || !self.MV.super4pcs.createRegistration)
    {
        postAlign(id, { type: 'error', message: 'Super4PCS 不可用' });
        return;
    }
    alignState.activeCoarse = self.MV.super4pcs.createRegistration(
        { positions: msg.moving.pos, count: msg.moving.count },
        { positions: msg.fixed.pos, count: msg.fixed.count },
        msg.opts || {});
    if (!alignState.activeCoarse)
    {
        postAlign(id, { type: 'error', message: '粗配准求解器创建失败' });
        return;
    }
    postAlign(id, { type: 'coarseReady' });
}

function doAlignCoarseStep(id)
{
    if (!alignState.activeCoarse)
    {
        postAlign(id, { type: 'error', message: '尚未 coarseInit' });
        return;
    }
    if (alignState.cancelled)
    {
        postAlign(id, { type: 'cancelled' });
        return;
    }
    try
    {
        var cs = alignState.activeCoarse.step();
        var out = {
            type: 'coarseStep',
            progress: cs.progress, trial: cs.trial, trials: cs.trials,
            lcp: cs.lcp, done: cs.done,
            matrix: cs.matrix ? Array.prototype.slice.call(cs.matrix) : null
        };
        if (cs.done)
        {
            var r = alignState.activeCoarse.result();
            out.result = r ? {
                matrix: r.matrix ? Array.prototype.slice.call(r.matrix) : null,
                lcp: r.lcp, usedBaseline: !!r.usedBaseline,
                baselineLcp: r.baselineLcp || 0,
                baselineMatrix: r.baselineMatrix ? Array.prototype.slice.call(r.baselineMatrix) : null,
                trial: r.trial, trials: r.trials
            } : null;
            alignState.activeCoarse = null;
        }
        postAlign(id, out);
    }
    catch (err)
    {
        postAlign(id, { type: 'error', message: String((err && err.message) || err) });
        alignState.activeCoarse = null;
    }
}

function doAlignInit(id, msg)
{
    var t = Date.now();
    alignState.fixedPos = msg.fixed.pos;
    alignState.fixedNrm = alignNormalsOf(msg.fixed);
    alignState.kdFixed = null;

    var kd = ensureAlignKd();
    if (!kd)
    {
        postAlign(id, { type: 'error', message: '固定点集 KD 建树失败' });
        return;
    }
    postAlign(id, { type: 'ready', ms: Date.now() - t });
}

function alignStepLoop(id)
{
    if (alignState.cancelled || !alignState.activeSolver)
    {
        postAlign(id, { type: 'cancelled' });
        alignState.activeSolver = null;
        return;
    }

    var r = null;
    try
    {
        alignState.activeSolver.step();
        r = alignState.activeSolver.result();
    }
    catch (err)
    {
        postAlign(id, { type: 'error', message: String((err && err.message) || err) });
        alignState.activeSolver = null;
        return;
    }

    var done = alignState.activeSolver.isDone();
    postAlign(id, {
        type: 'step',
        iters: r.iters, rms: r.rms, used: r.used, done: done,
        mat: Array.prototype.slice.call(r.mat)
    });

    if (done)
    {
        postAlign(id, {
            type: 'done',
            mat: Array.prototype.slice.call(r.mat),
            iters: r.iters,
            rms: r.rms,
            used: r.used,
            hasNormals: r.hasNormals
        });
        alignState.activeSolver = null;
        return;
    }

    setTimeout(function () { alignStepLoop(id); }, 0);
}

function doAlignSolve(id, msg)
{
    if (!alignState.fixedPos)
    {
        postAlign(id, { type: 'error', message: '尚未 init 固定点集' });
        return;
    }

    var kd = ensureAlignKd();
    if (!kd)
    {
        postAlign(id, { type: 'error', message: 'KD 树不可用' });
        return;
    }

    var opts = msg.opts || {};
    opts.kd = kd;
    alignState.activeSolver = self.MV.icp.createSolver(
        msg.moving.pos, alignNormalsOf(msg.moving), alignState.fixedPos, alignState.fixedNrm, opts);

    if (!alignState.activeSolver)
    {
        postAlign(id, { type: 'error', message: '求解器创建失败（数据不足）' });
        return;
    }

    alignStepLoop(id);
}

function isAlignCmd(cmd)
{
    return cmd === 'coarseInit' || cmd === 'coarseStep' || cmd === 'init' ||
           cmd === 'solve' || cmd === 'cancel';
}

function handleAlignMessage(msg)
{
    var id = msg.id || 0;
    if (msg.cmd === 'cancel')
    {
        alignState.cancelled = true;
        if (alignState.activeSolver && alignState.activeSolver.cancel) { alignState.activeSolver.cancel(); }
        if (alignState.activeCoarse && alignState.activeCoarse.cancel) { alignState.activeCoarse.cancel(); }
        return;
    }

    try
    {
        if (msg.cmd === 'coarseInit') { alignState.cancelled = false; doAlignCoarseInit(id, msg); return; }
        if (msg.cmd === 'coarseStep') { doAlignCoarseStep(id); return; }
        if (msg.cmd === 'init') { alignState.cancelled = false; doAlignInit(id, msg); return; }
        if (msg.cmd === 'solve') { alignState.cancelled = false; doAlignSolve(id, msg); return; }
    }
    catch (err)
    {
        postAlign(id, { type: 'error', message: String((err && err.message) || err) });
    }
}

function ensureIndex(sc)
{
    if (!sc) { return; }
    if (sc.kind === 'mesh' && !sc.grid && sc.positions && sc.count)
    {
        sc.grid = self.MV.algoCore.buildPickGrid(sc.positions, sc.remap, sc.count, 8);
    }
    if (sc.kind === 'points' && !sc.pointGrid && sc.positions && sc.count)
    {
        sc.pointGrid = self.MV.algoCore.buildPointGrid(sc.positions, sc.count, 8);
    }
}

self.onmessage = function (ev)
{
    var m = ev.data || {};
    if (isAlignCmd(m.cmd)) { handleAlignMessage(m); return; }
    try
    {
        if (m.cmd === 'initScene')
        {
            scenes = m.scenes || Object.create(null);
            signature = m.signature || '';
            for (var k in scenes) { ensureIndex(scenes[k]); }
            self.postMessage({ cmd: 'ready', signature: signature });
            return;
        }
        if (m.cmd === 'updateVisibility')
        {
            var vis = m.visible || {};
            for (var id in vis)
            {
                if (scenes[id]) { scenes[id].visible = !!vis[id]; }
            }
            return;
        }
        if (m.cmd === 'pick')
        {
            var req = m.req || {};
            var hit = self.MV.algoCore.pickScene(req.eye, req.dir, req.layers || [], scenes);
            self.postMessage({ id: m.id, cmd: 'pick', hit: hit });
            return;
        }
        if (m.cmd === 'clip')
        {
            var req = m.req || {};
            var sc = req.scene || scenes[req.layerId];
            if (!sc)
            {
                self.postMessage({ id: m.id, cmd: 'clipError', message: 'scene not ready' });
                return;
            }
            var res = sc.kind === 'mesh'
                ? self.MV.algoCore.splitMeshByRegions(sc, req.regions || [])
                : self.MV.algoCore.splitPointsByRegions(sc, req.regions || []);
            var transfers = [];
            [res.seg, res.rem].forEach(function (part)
            {
                if (part.positions && part.positions.buffer) { transfers.push(part.positions.buffer); }
                if (part.normals && part.normals.buffer) { transfers.push(part.normals.buffer); }
                if (part.tags && part.tags.buffer) { transfers.push(part.tags.buffer); }
                if (part.colors && part.colors.buffer) { transfers.push(part.colors.buffer); }
                if (part.splat)
                {
                    ['scales', 'rotations', 'opacities', 'sh'].forEach(function (key)
                    {
                        var arr = part.splat[key];
                        if (arr && arr.buffer) { transfers.push(arr.buffer); }
                    });
                }
                if (part.scalars)
                {
                    part.scalars.forEach(function (s)
                    {
                        if (s.values && s.values.buffer) { transfers.push(s.values.buffer); }
                    });
                }
            });
            self.postMessage({ id: m.id, cmd: 'clip', result: res }, transfers);
            return;
        }
        if (m.cmd === 'dispose')
        {
            scenes = Object.create(null);
            signature = '';
            return;
        }
        self.postMessage({ id: m.id, cmd: 'error', message: 'unknown cmd' });
    }
    catch (e)
    {
        self.postMessage({ id: m.id, cmd: 'error', message: String(e && e.message || e) });
    }
};
