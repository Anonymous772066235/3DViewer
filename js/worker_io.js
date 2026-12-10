/* [L2·IO] worker_io.js — 导入解析 / 规模预检 / 导出（双环境内核）
 * 依赖：core（MV.math）
 * 禁止：render / GL / DOM
 * 导出：MV.loaders / MV.memguard / MV.exporters / MV.ioBindHooks
 *
 * 一份代码两处加载：
 *   主线程  index.html <script src="js/worker_io.js">   （file:// 回退路径）
 *   Worker  new Worker('js/worker_io.js')  （http(s) 主路径；解析+预处理+拓扑+拾取索引）
 * 交互（列确认弹窗 / hooks 注入）留在 ui.js + app.js，内核只做计算。
 */
(function (global)
{
    'use strict';

    global.MV = global.MV || {};

    /* ---- 分层契约：本层不直接碰 UI，通过 app 注入的 hooks 通知 ---- */
    var hooks = {
        notify: function () {},
        refreshTree: function () {},
        refreshProps: function () {},
        renderPickBar: function () {}
    };

    function bindHooks(h)
    {
        if (!h) { return; }
        for (var k in hooks)
        {
            if (typeof h[k] === 'function') { hooks[k] = h[k]; }
        }
    }

    /* 取小写扩展名（loaders 与 memguard 共用，原先各有一份重复实现） */
    function extOf(name)
    {
        var s = name || '';
        var i = s.lastIndexOf('.');
        return i < 0 ? '' : s.substring(i + 1).toLowerCase();
    }

    /* ==================== 文件解析（原 loaders.js） ==================== */
    (function ()
    {
    var CHUNK = 4 << 20;
    var MAX_CARRY = 2 << 20;

    // 默认不限制：Infinity 让所有“超限判断”恒为 false，数据全量载入
    var DEFAULT_MAX_TRIANGLES = Number.POSITIVE_INFINITY;
    var DEFAULT_MAX_POINTS = Number.POSITIVE_INFINITY;

    function yieldToUI()
    {
        return new Promise(function (resolve) { setTimeout(resolve, 0); });
    }

    function readSlice(file, start, end)
    {
        return file.slice(start, end).arrayBuffer();
    }

    /* ---------------- 动态数组 ---------------- */
    function F32Accum(cap)
    {
        this.data = new Float32Array(cap || 4096);
        this.n = 0;
    }

    F32Accum.prototype.reserve = function (extra)
    {
        if (this.n + extra <= this.data.length)
        {
            return;
        }
        var cap = this.data.length * 2;
        while (cap < this.n + extra)
        {
            cap *= 2;
        }
        var nd = new Float32Array(cap);
        nd.set(this.data.subarray(0, this.n));
        this.data = nd;
    };

    F32Accum.prototype.push = function (v)
    {
        if (this.n >= this.data.length)
        {
            this.reserve(1);
        }
        this.data[this.n++] = v;
    };

    F32Accum.prototype.push3 = function (a, b, c)
    {
        this.reserve(3);
        this.data[this.n++] = a;
        this.data[this.n++] = b;
        this.data[this.n++] = c;
    };

    F32Accum.prototype.result = function ()
    {
        return this.data.subarray(0, this.n);
    };

    function I32Accum(cap)
    {
        this.data = new Int32Array(cap || 4096);
        this.n = 0;
    }

    I32Accum.prototype.push = function (v)
    {
        if (this.n >= this.data.length)
        {
            var cap = this.data.length * 2;
            var nd = new Int32Array(cap);
            nd.set(this.data.subarray(0, this.n));
            this.data = nd;
        }
        this.data[this.n++] = v;
    };

    I32Accum.prototype.result = function ()
    {
        return this.data.subarray(0, this.n);
    };

    /* ---------------- 逐行读取 ---------------- */
    async function forEachLine(file, onLines, onProgress, startOffset)
    {
        var pos = startOffset || 0;
        var dec = new TextDecoder('utf-8');
        var carry = '';

        while (pos < file.size)
        {
            var end = Math.min(pos + CHUNK, file.size);
            var buf = await readSlice(file, pos, end);
            var text = carry + dec.decode(buf, { stream: true });
            var lines = text.split('\n');

            carry = lines.pop();
            if (carry.length > MAX_CARRY)
            {
                carry = '';
            }

            if (onLines(lines) === false) { return; }
            pos = end;

            if (onProgress)
            {
                await onProgress(pos / file.size);
            }
            await yieldToUI();
        }

        if (carry.trim().length > 0)
        {
            onLines([carry]);
        }
    }

    /* ---------------- 数字扫描（比 split 快） ---------------- */
    function scanNumbers(line, out)
    {
        var n = 0;
        var i = 0;
        var len = line.length;
        var cap = out.length;

        while (i < len && n < cap)
        {
            var c = line.charCodeAt(i);
            if (c === 32 || c === 9 || c === 13 || c === 44 || c === 59 || c === 124)
            {
                i++;
                continue;
            }
            if (c === 35 /* # */)
            {
                break;
            }

            var start = i;
            var hasDigit = false;
            while (i < len)
            {
                c = line.charCodeAt(i);
                if (c >= 48 && c <= 57)
                {
                    hasDigit = true;
                    i++;
                }
                else if (c === 46 || c === 43 || c === 45 || c === 101 || c === 69)
                {
                    i++;
                }
                else
                {
                    break;
                }
            }

            if (!hasDigit)
            {
                // 非数字 token（如 vertex / endloop），跳过
                if (i === start)
                {
                    i++;
                }
                continue;
            }

            out[n++] = parseFloat(line.substring(start, i));
        }
        return n;
    }

    /* ---------------- STL ---------------- */
    async function looksLikeBinarySTL(file)
    {
        if (file.size < 84)
        {
            return false;
        }
        var buf = await readSlice(file, 0, 84);
        var dv = new DataView(buf);
        var n = dv.getUint32(80, true);
        var expect = 84 + n * 50;
        return n > 0 && Math.abs(expect - file.size) <= 64;
    }

    async function parseBinarySTL(file, opts, onProgress)
    {
        var maxTri = opts.maxTriangles || DEFAULT_MAX_TRIANGLES;
        var head = new DataView(await readSlice(file, 0, 84));
        var total = head.getUint32(80, true);

        var step = Math.max(1, Math.ceil(total / maxTri));
        var outTri = Math.ceil(total / step);
        var pos = new Float32Array(outTri * 9);
        var bbox = global.MV.math.BBox.empty();
        var w = 0;

        // 小文件一次读入：file.slice 每次都要走一遍 Blob 复制，
        // 20000 三角形一块对几 MB 的 STL 纯属浪费，还会带来多次 yieldToUI 的调度开销。
        // 大文件保持分块，控制内存峰值 + 保留进度反馈。
        var chunkTri = (file.size <= 8 * 1024 * 1024) ? Math.max(20000, total) : 20000;
        var src = 0;

        while (src < total)
        {
            var cnt = Math.min(chunkTri, total - src);
            var buf = await readSlice(file, 84 + src * 50, 84 + (src + cnt) * 50);
            var dv = new DataView(buf);

            for (var i = 0; i < cnt; i++)
            {
                if ((src + i) % step !== 0)
                {
                    continue;
                }
                var o = i * 50 + 12;
                for (var k = 0; k < 9; k += 3)
                {
                    var x = dv.getFloat32(o + k * 4, true);
                    var y = dv.getFloat32(o + k * 4 + 4, true);
                    var z = dv.getFloat32(o + k * 4 + 8, true);
                    pos[w++] = x;
                    pos[w++] = y;
                    pos[w++] = z;
                    if (x < bbox.min[0]) { bbox.min[0] = x; }
                    if (y < bbox.min[1]) { bbox.min[1] = y; }
                    if (z < bbox.min[2]) { bbox.min[2] = z; }
                    if (x > bbox.max[0]) { bbox.max[0] = x; }
                    if (y > bbox.max[1]) { bbox.max[1] = y; }
                    if (z > bbox.max[2]) { bbox.max[2] = z; }
                }
            }

            src += cnt;
            if (onProgress)
            {
                await onProgress(src / total, 'STL 解析 ' + Math.round(src / total * 100) + '%');
            }
            await yieldToUI();
        }

        return {
            kind: 'mesh',
            positions: pos.subarray(0, w),
            count: Math.floor(w / 9),
            bbox: bbox,
            format: 'STL(binary)',
            truncated: step > 1,
            totalSource: total,
            note: step > 1 ? ('按 1/' + step + ' 抽样') : ''
        };
    }

    async function parseAsciiSTL(file, opts, onProgress)
    {
        var maxTri = opts.maxTriangles || DEFAULT_MAX_TRIANGLES;
        var buf9 = new Float64Array(9);
        var body = new F32Accum(1 << 20);
        var numBuf = new Float64Array(8);
        var bbox = global.MV.math.BBox.empty();
        var triIdx = 0;
        var accepted = 0;
        var full = false;

        await forEachLine(file, function (lines)
        {
            if (full)
            {
                return;
            }
            for (var i = 0; i < lines.length; i++)
            {
                var s = lines[i];
                if (s.length < 6)
                {
                    continue;
                }
                var t = s.trim();
                if (t.length < 6 || t.substring(0, 6) !== 'vertex')
                {
                    continue;
                }
                var n = scanNumbers(t.substring(6), numBuf);
                if (n < 3)
                {
                    continue;
                }
                // 每 3 个顶点构成一个三角形
                var slot = triIdx % 3;
                triIdx++;
                buf9[slot * 3] = numBuf[0];
                buf9[slot * 3 + 1] = numBuf[1];
                buf9[slot * 3 + 2] = numBuf[2];

                if (slot === 2)
                {
                    if (accepted < maxTri)
                    {
                        for (var k = 0; k < 9; k += 3)
                        {
                            var x = buf9[k], y = buf9[k + 1], z = buf9[k + 2];
                            body.push3(x, y, z);
                            if (x < bbox.min[0]) { bbox.min[0] = x; }
                            if (y < bbox.min[1]) { bbox.min[1] = y; }
                            if (z < bbox.min[2]) { bbox.min[2] = z; }
                            if (x > bbox.max[0]) { bbox.max[0] = x; }
                            if (y > bbox.max[1]) { bbox.max[1] = y; }
                            if (z > bbox.max[2]) { bbox.max[2] = z; }
                        }
                        accepted++;
                    }
                    else
                    {
                        full = true;
                        return;
                    }
                }
            }
        }, async function (f)
        {
            if (onProgress)
            {
                await onProgress(f, 'STL(ascii) 读取 ' + Math.round(f * 100) + '%');
            }
        });

        return {
            kind: 'mesh',
            positions: body.result(),
            count: Math.floor(body.n / 9),
            bbox: bbox,
            format: 'STL(ascii)',
            truncated: full,
            totalSource: Math.floor(triIdx / 3),
            note: full ? ('仅载入前 ' + accepted + ' 个三角形') : ''
        };
    }

    async function parseSTL(file, opts, onProgress)
    {
        var isBin = await looksLikeBinarySTL(file);
        if (isBin)
        {
            return parseBinarySTL(file, opts, onProgress);
        }
        return parseAsciiSTL(file, opts, onProgress);
    }

    /* ---------------- OBJ ---------------- */
    async function parseOBJ(file, opts, onProgress)
    {
        var maxTri = opts.maxTriangles || DEFAULT_MAX_TRIANGLES;
        var verts = new F32Accum(1 << 20);
        var faces = new I32Accum(1 << 20);
        /* 8 个槽：v 行可能是 x y z r g b（带顶点色的 OBJ） */
        var numBuf = new Float64Array(8);
        var idxBuf = new Int32Array(64);
        var triCount = 0;
        var srcTri = 0;
        var vcount = 0;
        /* 顶点色：懒分配，只有真的出现 6 列 v 行时才占内存 */
        var vcolors = null;
        var full = false;
        var bbox = global.MV.math.BBox.empty();

        await forEachLine(file, function (lines)
        {
            if (full)
            {
                return;
            }
            for (var li = 0; li < lines.length; li++)
            {
                var line = lines[li];
                if (line.length < 2)
                {
                    continue;
                }
                var c0 = line.charCodeAt(0);
                var c1 = line.charCodeAt(1);

                // v
                if (c0 === 118 && (c1 === 32 || c1 === 9))
                {
                    var n = scanNumbers(line.substring(1), numBuf);
                    if (n >= 3)
                    {
                        var x = numBuf[0], y = numBuf[1], z = numBuf[2];
                        verts.push3(x, y, z);
                        vcount++;

                        /* v x y z r g b —— 有的导出器把顶点色写在坐标后面。
                         * 混合出现时补白，保证颜色索引与顶点索引一一对应。 */
                        if (n >= 6)
                        {
                            if (!vcolors) { vcolors = new F32Accum(1 << 20); }
                            var cr = numBuf[3], cg = numBuf[4], cb = numBuf[5];
                            if (cr > 1.0 || cg > 1.0 || cb > 1.0)
                            {
                                cr /= 255; cg /= 255; cb /= 255;
                            }
                            vcolors.push3(cr, cg, cb);
                        }
                        else if (vcolors)
                        {
                            vcolors.push3(1, 1, 1);
                        }
                        if (x < bbox.min[0]) { bbox.min[0] = x; }
                        if (y < bbox.min[1]) { bbox.min[1] = y; }
                        if (z < bbox.min[2]) { bbox.min[2] = z; }
                        if (x > bbox.max[0]) { bbox.max[0] = x; }
                        if (y > bbox.max[1]) { bbox.max[1] = y; }
                        if (z > bbox.max[2]) { bbox.max[2] = z; }
                    }
                    continue;
                }

                // f
                if (c0 === 102 && (c1 === 32 || c1 === 9))
                {
                    var m = scanFace(line, vcount, idxBuf);
                    if (m >= 3)
                    {
                        for (var k = 1; k + 1 < m; k++)
                        {
                            srcTri++;
                            if (triCount >= maxTri)
                            {
                                full = true;
                                return;
                            }
                            faces.push(idxBuf[0]);
                            faces.push(idxBuf[k]);
                            faces.push(idxBuf[k + 1]);
                            triCount++;
                        }
                    }
                }
            }
        }, async function (f)
        {
            if (onProgress)
            {
                await onProgress(f, 'OBJ 读取 ' + Math.round(f * 100) + '%');
            }
        });

        /* 顶点表必须按实际 vcount 压实：F32Accum 初始容量 1<<20，
         * 直接返回 .data 会把 unused 空间当成顶点，破坏「positions 长度=3×vertCount」约定。 */
        var vdata = verts.result();
        var fdata = faces.data;

        /* 只有顶点、没有面（扫描点云常这么导出）→ 按点云返回。
         * 以前会返回 0 个三角形的网格，被下游判成"文件中没有可显示的数据"。 */
        if (triCount === 0 && vcount > 0)
        {
            return {
                kind: 'points',
                positions: verts.result(),
                count: vcount,
                colors: vcolors ? vcolors.result() : null,
                tags: null,
                bbox: bbox,
                format: 'OBJ',
                truncated: false,
                totalSource: vcount,
                note: ''
            };
        }

        /* OBJ 的 f 行是顶点索引，直接保留，不展开成坐标。
         * 顶点表 + 索引已表达拓扑；焊接只适用于无索引的 STL。 */
        var objRes = {
            kind: 'mesh',
            positions: vdata,                          // 顶点表（含所有 v）
            indices: fdata.subarray(0, triCount * 3),  // 面索引
            indexed: true,
            vertCount: vcount,
            count: triCount,
            bbox: bbox,
            format: 'OBJ',
            truncated: full,
            totalSource: srcTri,
            note: full ? ('仅载入前 ' + triCount + ' 个三角形') : ''
        };
        if (vcolors) { objRes.colors = vcolors.result(); }   // 顶点表对应的颜色
        return objRes;
    }

    function scanFace(line, vcount, out)
    {
        var n = 0;
        var i = 1;
        var len = line.length;

        while (i < len && n < out.length)
        {
            while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9))
            {
                i++;
            }
            if (i >= len)
            {
                break;
            }

            var start = i;
            while (i < len)
            {
                var c = line.charCodeAt(i);
                if (c === 32 || c === 9 || c === 47 /* / */)
                {
                    break;
                }
                i++;
            }
            var raw = parseInt(line.substring(start, i), 10);
            if (isNaN(raw))
            {
                break;
            }
            // 负索引：相对于当前已解析的顶点数
            var idx = raw < 0 ? (vcount + raw) : (raw - 1);
            out[n++] = idx;

            // 跳过 /vt/normal
            while (i < len)
            {
                var c2 = line.charCodeAt(i);
                if (c2 === 32 || c2 === 9)
                {
                    break;
                }
                i++;
            }
        }
        return n;
    }

    /* ---------------- PLY ---------------- */
    var PLY_TYPES = {
        char: 1, uchar: 1, int8: 1, uint8: 1,
        short: 2, ushort: 2, int16: 2, uint16: 2,
        int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4,
        double: 8, float64: 8
    };

    function plyReadValue(dv, off, type)
    {
        switch (type)
        {
            case 'char': case 'int8': return dv.getInt8(off);
            case 'uchar': case 'uint8': return dv.getUint8(off);
            case 'short': case 'int16': return dv.getInt16(off, true);
            case 'ushort': case 'uint16': return dv.getUint16(off, true);
            case 'int': case 'int32': return dv.getInt32(off, true);
            case 'uint': case 'uint32': return dv.getUint32(off, true);
            case 'float': case 'float32': return dv.getFloat32(off, true);
            case 'double': case 'float64': return dv.getFloat64(off, true);
            default: return 0;
        }
    }

    function parsePlyHeader(text)
    {
        var lines = text.split('\n');
        var format = null;
        var elements = [];
        var current = null;

        for (var i = 0; i < lines.length; i++)
        {
            var t = lines[i].trim();
            if (t.length === 0 || t.charAt(0) === '#')
            {
                continue;
            }
            var tok = t.split(/\s+/);
            if (tok[0] === 'format')
            {
                format = tok[1];
            }
            else if (tok[0] === 'element')
            {
                current = { name: tok[1], count: parseInt(tok[2], 10), props: [] };
                elements.push(current);
            }
            else if (tok[0] === 'property' && current)
            {
                if (tok[1] === 'list')
                {
                    current.props.push({
                        list: true,
                        countType: tok[2],
                        type: tok[3],
                        name: tok[4]
                    });
                }
                else
                {
                    current.props.push({
                        list: false,
                        type: tok[1],
                        name: tok[2]
                    });
                }
            }
            else if (tok[0] === 'end_header')
            {
                break;
            }
        }
        return { format: format, elements: elements };
    }

    /* Gaussian PLY 变体字段别名。
     * 标准 3DGS：f_dc_* + opacity(logit) + scale_*(log) + rot_*(w,x,y,z)。
     * 常见变体：dc_* / color_* 颜色、scale_x/y/z 线性尺度、alpha 直接透明度、
     * qw/qx/qy/qz 四元数、rest_* 球谐。 */
    var GS_ALIASES = {
        dc: [
            ['f_dc_0', 'f_dc_1', 'f_dc_2'],
            ['dc_0', 'dc_1', 'dc_2'],
            ['sh_dc_0', 'sh_dc_1', 'sh_dc_2']
        ],
        color: [
            ['red', 'green', 'blue'],
            ['r', 'g', 'b'],
            ['diffuse_red', 'diffuse_green', 'diffuse_blue'],
            ['color_r', 'color_g', 'color_b']
        ],
        scale: [
            ['scale_0', 'scale_1', 'scale_2'],
            ['scale_x', 'scale_y', 'scale_z'],
            ['sx', 'sy', 'sz']
        ],
        rot: [
            ['rot_0', 'rot_1', 'rot_2', 'rot_3'],
            ['rot_w', 'rot_x', 'rot_y', 'rot_z'],
            ['quat_w', 'quat_x', 'quat_y', 'quat_z'],
            ['qw', 'qx', 'qy', 'qz']
        ],
        opacity: ['opacity', 'alpha'],
        restPrefix: ['f_rest_', 'rest_']
    };

    function gsHas(v)
    {
        return v !== null && v !== undefined && v !== false && v !== -1;
    }

    function gsPick(find, names)
    {
        for (var i = 0; i < names.length; i++)
        {
            var v = find(names[i]);
            if (gsHas(v)) { return { value: v, name: names[i] }; }
        }
        return null;
    }

    function gsPickSet(find, sets)
    {
        for (var s = 0; s < sets.length; s++)
        {
            var vals = [];
            var ok = true;
            for (var k = 0; k < sets[s].length; k++)
            {
                var v = find(sets[s][k]);
                if (!gsHas(v)) { ok = false; break; }
                vals.push(v);
            }
            if (ok) { return { values: vals, names: sets[s] }; }
        }
        return null;
    }

    function gsPlan(find)
    {
        var dc = gsPickSet(find, GS_ALIASES.dc);
        var color = gsPickSet(find, GS_ALIASES.color);
        var scale = gsPickSet(find, GS_ALIASES.scale);
        var rot = gsPickSet(find, GS_ALIASES.rot);
        var opacity = gsPick(find, GS_ALIASES.opacity);
        var restPrefix = null;
        for (var ri = 0; ri < GS_ALIASES.restPrefix.length; ri++)
        {
            if (gsHas(find(GS_ALIASES.restPrefix[ri] + '0')))
            {
                restPrefix = GS_ALIASES.restPrefix[ri];
                break;
            }
        }
        var is3dgs = !!((dc || color) && scale && rot && opacity);
        return {
            dc: dc,
            color: color,
            scale: scale,
            rot: rot,
            opacity: opacity,
            restPrefix: restPrefix,
            scaleLinear: !!(scale && scale.names[0] !== 'scale_0'),
            opacityLinear: !!(opacity && opacity.name !== 'opacity'),
            is3dgs: is3dgs
        };
    }

    async function parsePLY(file, opts, onProgress)
    {
        var headerLimit = Math.min(file.size, 256 * 1024);
        var headBuf = await readSlice(file, 0, headerLimit);
        var headText = new TextDecoder('utf-8').decode(headBuf);

        var endPos = headText.indexOf('end_header');
        if (endPos < 0)
        {
            throw new Error('PLY 头缺少 end_header');
        }
        var nl = headText.indexOf('\n', endPos);
        if (nl < 0)
        {
            nl = headText.length;
        }
        var headerStr = headText.substring(0, nl + 1);
        var dataStart = new TextEncoder().encode(headerStr).length;

        var head = parsePlyHeader(headerStr);
        var vElem = null;
        var fElem = null;
        for (var i = 0; i < head.elements.length; i++)
        {
            if (head.elements[i].name === 'vertex') { vElem = head.elements[i]; }
            if (head.elements[i].name === 'face') { fElem = head.elements[i]; }
        }
        if (!vElem)
        {
            throw new Error('PLY 中没有 vertex 元素');
        }

        if (head.format !== 'ascii' && head.format !== 'binary_little_endian' &&
            head.format !== 'binary_big_endian')
        {
            throw new Error('不支持的 PLY format "' + head.format +
                '"（支持 ascii / binary_little_endian / binary_big_endian）');
        }
        if (head.format === 'ascii')
        {
            return parsePLYAscii(file, dataStart, vElem, fElem, opts, onProgress);
        }
        return parsePLYBinary(file, dataStart, vElem, fElem, head.format, opts, onProgress);
    }

    async function parsePLYBinary(file, dataStart, vElem, fElem, format, opts, onProgress)
    {
        var little = (format !== 'binary_big_endian');
        var maxTri = opts.maxTriangles || DEFAULT_MAX_TRIANGLES;

        // 顶点属性偏移
        var vNames = {};
        var vOff = 0;
        var stride = 0;
        for (var i = 0; i < vElem.props.length; i++)
        {
            var p = vElem.props[i];
            vNames[p.name] = { off: vOff, type: p.type };
            vOff += PLY_TYPES[p.type] || 4;
        }
        stride = vOff;

        var bodySize = file.size - dataStart;
        var totalV = vElem.count;

        var bbox = global.MV.math.BBox.empty();
        var verts = new Float32Array(totalV * 3);
        var normals = null;
        var colors = null;

        var hasN = vNames.nx && vNames.ny && vNames.nz;
        /* Gaussian PLY 变体统一走 gsPlan：标准 f_dc/opacity/scale/rot、
         * color_* 颜色 + alpha、scale_x/y/z 线性尺度、qw/qx/qy/qz 四元数都可识别。 */
        var plan = gsPlan(function (name) { return vNames[name] || null; });
        var cProps = plan.color ? plan.color.values : null;
        var dcProps = plan.dc ? plan.dc.values : null;
        var scaleProps = plan.scale ? plan.scale.values : null;
        var rotProps = plan.rot ? plan.rot.values : null;
        var opProp = plan.opacity ? plan.opacity.value : null;
        var hasC = !!cProps;
        var is3dgs = plan.is3dgs;
        var SH_C0 = 0.28209479177387814;
        function shColor(v)
        {
            var c = 0.5 + SH_C0 * v;
            return c < 0 ? 0 : (c > 1 ? 1 : c);
        }
        function sigmoid(v)
        {
            var e = Math.exp(v);
            return e / (1 + e);
        }
        function normColor(v, t)
        {
            return (t === 'uchar' || t === 'char') ? v / 255 : v;
        }
        var splat = null;
        var fxSum = 0, fySum = 0, fzSum = 0, fwSum = 0;
        if (is3dgs)
        {
            splat = {
                scales: new Float32Array(totalV * 3),
                rotations: new Float32Array(totalV * 4),
                opacities: new Float32Array(totalV),
                sh: new Float32Array(totalV * 48)
            };
        }
        var restProps = [];
        if (is3dgs && plan.restPrefix)
        {
            for (var ri = 0; ri < 45; ri++)
            {
                restProps.push(vNames[plan.restPrefix + ri] || null);
            }
        }
        if (hasN) { normals = new Float32Array(totalV * 3); }
        if (hasC || is3dgs) { colors = new Float32Array(totalV * 3); }

        var vBuf = await readSlice(file, dataStart, dataStart + totalV * stride);
        var dv = new DataView(vBuf);

        for (var vi = 0; vi < totalV; vi++)
        {
            var base = vi * stride;
            var x = plyReadValue(dv, base + vNames.x.off, vNames.x.type);
            var y = plyReadValue(dv, base + vNames.y.off, vNames.y.type);
            var z = plyReadValue(dv, base + vNames.z.off, vNames.z.type);

            verts[vi * 3] = x;
            verts[vi * 3 + 1] = y;
            verts[vi * 3 + 2] = z;

            if (x < bbox.min[0]) { bbox.min[0] = x; }
            if (y < bbox.min[1]) { bbox.min[1] = y; }
            if (z < bbox.min[2]) { bbox.min[2] = z; }
            if (x > bbox.max[0]) { bbox.max[0] = x; }
            if (y > bbox.max[1]) { bbox.max[1] = y; }
            if (z > bbox.max[2]) { bbox.max[2] = z; }

            if (hasN)
            {
                normals[vi * 3] = plyReadValue(dv, base + vNames.nx.off, vNames.nx.type);
                normals[vi * 3 + 1] = plyReadValue(dv, base + vNames.ny.off, vNames.ny.type);
                normals[vi * 3 + 2] = plyReadValue(dv, base + vNames.nz.off, vNames.nz.type);
            }
            if (hasC && !is3dgs)
            {
                var r = plyReadValue(dv, base + cProps[0].off, cProps[0].type);
                var g = plyReadValue(dv, base + cProps[1].off, cProps[1].type);
                var b = plyReadValue(dv, base + cProps[2].off, cProps[2].type);
                colors[vi * 3] = normColor(r, cProps[0].type);
                colors[vi * 3 + 1] = normColor(g, cProps[1].type);
                colors[vi * 3 + 2] = normColor(b, cProps[2].type);
            }
            else if (is3dgs)
            {
                var shBase = vi * 48;
                for (var sk = 0; sk < 3; sk++)
                {
                    var rawC = dcProps
                        ? plyReadValue(dv, base + dcProps[sk].off, dcProps[sk].type)
                        : normColor(plyReadValue(dv, base + cProps[sk].off, cProps[sk].type),
                                    cProps[sk].type);
                    var dcv = dcProps ? rawC : (rawC - 0.5) / SH_C0;
                    colors[vi * 3 + sk] = dcProps ? shColor(rawC) : rawC;
                    splat.sh[shBase + sk] = dcv;

                    var sv = plyReadValue(dv, base + scaleProps[sk].off, scaleProps[sk].type);
                    splat.scales[vi * 3 + sk] = plan.scaleLinear ? sv : Math.exp(sv);
                }
                var qx = plyReadValue(dv, base + rotProps[1].off, rotProps[1].type);
                var qy = plyReadValue(dv, base + rotProps[2].off, rotProps[2].type);
                var qz = plyReadValue(dv, base + rotProps[3].off, rotProps[3].type);
                var qw = plyReadValue(dv, base + rotProps[0].off, rotProps[0].type);
                var ql = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1;
                splat.rotations[vi * 4] = qx / ql;
                splat.rotations[vi * 4 + 1] = qy / ql;
                splat.rotations[vi * 4 + 2] = qz / ql;
                splat.rotations[vi * 4 + 3] = qw / ql;

                var maxScale = Math.max(splat.scales[vi * 3], splat.scales[vi * 3 + 1],
                    splat.scales[vi * 3 + 2]);
                var wgt = 1 / (1 + maxScale);
                fxSum += x * wgt; fySum += y * wgt; fzSum += z * wgt; fwSum += wgt;
                var ov = plyReadValue(dv, base + opProp.off, opProp.type);
                splat.opacities[vi] = plan.opacityLinear
                    ? Math.max(0, Math.min(1, ov)) : sigmoid(ov);
                for (var rk = 0; rk < 45; rk++)
                {
                    if (restProps[rk])
                    {
                        splat.sh[shBase + 3 + rk] = plyReadValue(
                            dv, base + restProps[rk].off, restProps[rk].type);
                    }
                }
            }
        }

        if (is3dgs && fwSum > 0)
        {
            splat.focalPoint = [fxSum / fwSum, fySum / fwSum, fzSum / fwSum];
        }

        if (onProgress)
        {
            await onProgress(0.5, 'PLY 顶点读取完成');
        }

        // 面无数据（点云）则直接返回点
        if (!fElem || fElem.count === 0)
        {
            return {
                kind: 'points',
                positions: verts,
                count: totalV,
                normals: normals,
                colors: colors,
                splat: splat,
                tags: null,
                bbox: bbox,
                format: is3dgs ? 'PLY(3DGS)' : 'PLY(binary)',
                truncated: false,
                totalSource: totalV,
                note: is3dgs ? '完整 3DGS 高斯；GPU 协方差投影 + 球谐渲染' : ''
            };
        }

        var faceBuf = await readSlice(file, dataStart + totalV * stride, file.size);
        var fdv = new DataView(faceBuf);
        var off = 0;

        var idxList = fElem.props.filter(function (p) { return p.list; });
        var otherProps = fElem.props.filter(function (p) { return !p.list; });
        var faceStrideOther = 0;
        for (var oi = 0; oi < otherProps.length; oi++)
        {
            faceStrideOther += PLY_TYPES[otherProps[oi].type] || 4;
        }
        var listProp = idxList.length > 0 ? idxList[0] : null;

        /* 三角形数上限按「索引个数」估，而不是「面数 × 9」——
         * 一个四边形面会扇形拆成 2 个三角形、五边形 3 个……
         * 早先按面数分配，四边形只会写出第 1 个三角形，其余被 stop 截断。
         * 索引数 = 面块字节数 / 单索引字节数（fan 的三角形数恒小于索引数）。 */
        var idxSize = PLY_TYPES[listProp ? listProp.type : 'int'] || 4;
        var faceBytes = Math.max(0, file.size - dataStart - totalV * stride);
        var idxCount = Math.floor(faceBytes / idxSize);
        var capTri = Math.max(1, Math.min(maxTri, idxCount));
        /* 保留顶点索引（PLY 规范：face 存 vertex_indices），不展开成坐标。
         * 索引本身表达拓扑，焊接只适用于无索引的 STL。 */
        var outIdx = new Uint32Array(capTri * 3);
        var w = 0;
        var tri = 0;
        var stop = false;

        for (var fi = 0; fi < fElem.count && !stop; fi++)
        {
            var cnt = 0;
            if (listProp)
            {
                cnt = plyReadValue(fdv, off, listProp.countType);
                off += PLY_TYPES[listProp.countType] || 1;
            }

            var i0 = 0, i1 = 0, i2 = 0;
            for (var k = 0; k < cnt; k++)
            {
                var idx = plyReadValue(fdv, off, listProp ? listProp.type : 'int');
                off += PLY_TYPES[listProp ? listProp.type : 'int'] || 4;
                if (k === 0) { i0 = idx; }
                else if (k === 1) { i1 = idx; }
                else if (k === 2) { i2 = idx; }
                if (k >= 2)
                {
                    if (tri >= maxTri || w + 3 > outIdx.length)
                    {
                        stop = true;
                        break;
                    }
                    outIdx[w++] = i0; outIdx[w++] = i1; outIdx[w++] = i2;
                    tri++;
                    i1 = i2;
                }
            }
            off += faceStrideOther;
        }

        return {
            kind: 'mesh',
            positions: verts,                          // 顶点表（原样）
            indices: outIdx.subarray(0, w),            // 面索引
            indexed: true,
            vertCount: totalV,
            count: tri,
            bbox: bbox,
            normals: normals,                          // 属性数组按顶点表组织，无需重映射
            colors: colors,
            format: 'PLY(binary)',
            truncated: stop,
            totalSource: fElem ? fElem.count : totalV,
            note: stop ? ('仅载入前 ' + tri + ' 个三角形') : ''
        };
    }

    async function parsePLYAscii(file, dataStart, vElem, fElem, opts, onProgress)
    {
        var maxTri = opts.maxTriangles || DEFAULT_MAX_TRIANGLES;
        var numBuf = new Float64Array(64);
        var verts = new Float32Array(vElem.count * 3);
        var bbox = global.MV.math.BBox.empty();
        var vnames = vElem.props.map(function (p) { return p.name; });
        var ix = vnames.indexOf('x'), iy = vnames.indexOf('y'), iz = vnames.indexOf('z');

        /* ASCII 与 binary 使用同一套 Gaussian PLY 变体识别规则。 */
        var plan = gsPlan(function (name)
        {
            var idx = vnames.indexOf(name);
            return idx >= 0 ? idx : null;
        });
        var cIdx = plan.color ? plan.color.values : null;
        var dcIdx = plan.dc ? plan.dc.values : null;
        var hasC = !!cIdx;
        var is3dgs = plan.is3dgs;
        var SH_C0 = 0.28209479177387814;
        function shColor(v)
        {
            var c = 0.5 + SH_C0 * v;
            return c < 0 ? 0 : (c > 1 ? 1 : c);
        }
        function sigmoid(v)
        {
            var e = Math.exp(v);
            return e / (1 + e);
        }
        var splat = null;
        var restIdx = [];
        var scaleIdx = null, rotIdx = null, opIdx = -1;
        var fxSum = 0, fySum = 0, fzSum = 0, fwSum = 0;
        if (is3dgs)
        {
            splat = {
                scales: new Float32Array(vElem.count * 3),
                rotations: new Float32Array(vElem.count * 4),
                opacities: new Float32Array(vElem.count),
                sh: new Float32Array(vElem.count * 48)
            };
            scaleIdx = plan.scale.values;
            rotIdx = plan.rot.values;
            opIdx = plan.opacity.value;
            for (var ari = 0; ari < 45; ari++)
            {
                restIdx.push(plan.restPrefix ? vnames.indexOf(plan.restPrefix + ari) : -1);
            }
        }
        /* uchar/char 类型的颜色分量需要 /255 */
        var cScale = cIdx ? ((vElem.props[cIdx[0]].type === 'uchar' ||
                              vElem.props[cIdx[0]].type === 'char') ? 1 / 255 : 1) : 1;
        var colors = (hasC || is3dgs) ? new Float32Array(vElem.count * 3) : null;

        var seen = 0;
        var inFace = 0;
        var tri = 0;
        var out = new I32Accum(1 << 18);            // 面索引（PLY face 存 vertex_indices）
        var full = false;

        await forEachLine(file, function (lines)
        {
            for (var li = 0; li < lines.length && !full; li++)
            {
                var t = lines[li].trim();
                if (t.length === 0 || t.charAt(0) === '#')
                {
                    continue;
                }
                if (seen < vElem.count)
                {
                    var n = scanNumbers(t, numBuf);
                    if (n >= 3)
                    {
                        var x = numBuf[ix], y = numBuf[iy], z = numBuf[iz];
                        verts[seen * 3] = x;
                        verts[seen * 3 + 1] = y;
                        verts[seen * 3 + 2] = z;
                        if (x < bbox.min[0]) { bbox.min[0] = x; }
                        if (y < bbox.min[1]) { bbox.min[1] = y; }
                        if (z < bbox.min[2]) { bbox.min[2] = z; }
                        if (x > bbox.max[0]) { bbox.max[0] = x; }
                        if (y > bbox.max[1]) { bbox.max[1] = y; }
                        if (z > bbox.max[2]) { bbox.max[2] = z; }

                        if (hasC && !is3dgs && n > cIdx[0] && n > cIdx[1] && n > cIdx[2])
                        {
                            colors[seen * 3] = numBuf[cIdx[0]] * cScale;
                            colors[seen * 3 + 1] = numBuf[cIdx[1]] * cScale;
                            colors[seen * 3 + 2] = numBuf[cIdx[2]] * cScale;
                        }
                        else if (is3dgs)
                        {
                            var ash = seen * 48;
                            for (var ask = 0; ask < 3; ask++)
                            {
                                var rawC = dcIdx
                                    ? numBuf[dcIdx[ask]] : numBuf[cIdx[ask]] * cScale;
                                var dcv = dcIdx ? rawC : (rawC - 0.5) / SH_C0;
                                colors[seen * 3 + ask] = dcIdx ? shColor(rawC) : rawC;
                                splat.sh[ash + ask] = dcv;
                                var av = numBuf[scaleIdx[ask]];
                                splat.scales[seen * 3 + ask] = plan.scaleLinear ? av : Math.exp(av);
                            }
                            var aqx = numBuf[rotIdx[1]], aqy = numBuf[rotIdx[2]],
                                aqz = numBuf[rotIdx[3]], aqw = numBuf[rotIdx[0]];
                            var aql = Math.sqrt(aqx * aqx + aqy * aqy + aqz * aqz + aqw * aqw) || 1;
                            splat.rotations[seen * 4] = aqx / aql;
                            splat.rotations[seen * 4 + 1] = aqy / aql;
                            splat.rotations[seen * 4 + 2] = aqz / aql;
                            splat.rotations[seen * 4 + 3] = aqw / aql;
                            var amax = Math.max(splat.scales[seen * 3], splat.scales[seen * 3 + 1],
                                splat.scales[seen * 3 + 2]);
                            var aw = 1 / (1 + amax);
                            fxSum += x * aw; fySum += y * aw; fzSum += z * aw; fwSum += aw;
                            var aov = numBuf[opIdx];
                            splat.opacities[seen] = plan.opacityLinear
                                ? Math.max(0, Math.min(1, aov)) : sigmoid(aov);
                            for (var ark = 0; ark < 45; ark++)
                            {
                                if (restIdx[ark] >= 0) { splat.sh[ash + 3 + ark] = numBuf[restIdx[ark]]; }
                            }
                        }
                    }
                    seen++;
                }
                else if (fElem && inFace < fElem.count)
                {
                    var m = scanNumbers(t, numBuf);
                    if (m >= 4)
                    {
                        var c = numBuf[0];

                        /* 扇形三角化：顶点索引在 numBuf[1..c]，第一个三角形是
                         * (numBuf[1], numBuf[2], numBuf[3])，所以 k 必须从 2 起。
                         * k=1 会得到 (v0, v0, v1) 的退化面 —— 一个三角面被读成两个，
                         * 四边形被读成三个，三角形总数凭空翻倍。 */
                        for (var k = 2; k + 1 <= c; k++)
                        {
                            if (tri >= maxTri)
                            {
                                full = true;
                                break;
                            }
                            var a = numBuf[1], b = numBuf[k], d = numBuf[k + 1];
                            out.push(a); out.push(b); out.push(d);
                            tri++;
                        }
                    }
                    inFace++;
                }
            }
        }, async function (f)
        {
            if (onProgress)
            {
                await onProgress(f, 'PLY(ascii) 读取 ' + Math.round(f * 100) + '%');
            }
        }, dataStart);

        if (is3dgs && fwSum > 0)
        {
            splat.focalPoint = [fxSum / fwSum, fySum / fwSum, fzSum / fwSum];
        }

        /* face 元素在 PLY 里是**可选**的：扫描仪导出的点云通常只有 vertex。
         * 没有 face（或一个面片都没读到）就按点云返回，不能当成"0 个三角形的网格"。 */
        if (!fElem || fElem.count === 0 || tri === 0)
        {
            var vn = Math.max(0, Math.min(seen, vElem.count));
            return {
                kind: 'points',
                positions: (vn === vElem.count) ? verts : verts.subarray(0, vn * 3),
                count: vn,
                colors: colors ? ((vn === vElem.count) ? colors : colors.subarray(0, vn * 3)) : null,
                splat: splat,
                tags: null,
                bbox: bbox,
                format: is3dgs ? 'PLY(3DGS)' : 'PLY(ascii)',
                truncated: false,
                totalSource: vElem.count,
                note: is3dgs ? '完整 3DGS 高斯；GPU 协方差投影 + 球谐渲染' : ''
            };
        }

        return {
            kind: 'mesh',
            positions: verts,                          // 顶点表原样
            indices: out.result(),                     // 面索引
            indexed: true,
            vertCount: vElem.count,
            count: tri,
            bbox: bbox,
            normals: null,
            colors: colors,                            // 属性数组按顶点表组织
            format: 'PLY(ascii)',
            truncated: full,
            totalSource: fElem ? fElem.count : 0,
            note: full ? ('仅载入前 ' + tri + ' 个三角形') : ''
        };
    }

    /* ---------------- 点云文本 ---------------- */
    var POINT_COL_MAX = 32;
    var POINT_SF_MAX = 8;

    function normColName(s)
    {
        return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function parseHeaderNames(line)
    {
        var t = line.trim();
        var ok = false;
        if (t.substring(0, 2) === '//')
        {
            t = t.substring(2);
            ok = true;
        }
        else if (t.charAt(0) === '#' || t.charAt(0) === ';')
        {
            t = t.substring(1);
            ok = true;
        }
        if (!ok)
        {
            return null;
        }

        var parts = t.split(/[\s,;|\t]+/);
        var out = [];
        for (var i = 0; i < parts.length; i++)
        {
            if (parts[i].length > 0)
            {
                out.push(parts[i]);
            }
        }
        return out.length >= 3 ? out : null;
    }

    function isUnitVector(a, b, c)
    {
        var l2 = a * a + b * b + c * c;
        return l2 > 0.5 && l2 < 1.6 &&
            Math.abs(a) <= 1.001 && Math.abs(b) <= 1.001 && Math.abs(c) <= 1.001;
    }

    function isColor255(a, b, c)
    {
        return a >= 0 && a <= 255 && b >= 0 && b <= 255 && c >= 0 && c <= 255 &&
            Math.floor(a) === a && Math.floor(b) === b && Math.floor(c) === c;
    }

    /* 读取文件头部，探测列数 / 列名 / 首个数据行样例（供列含义确认对话框使用） */
    async function probeTextColumns(file)
    {
        var size = Math.min(file.size, 128 * 1024);
        var buf = await readSlice(file, 0, size);
        var text = new TextDecoder('utf-8').decode(buf);
        var lines = text.split('\n');
        var names = null;
        var sample = null;
        var width = 0;
        var numBuf = new Float64Array(POINT_COL_MAX);

        for (var i = 0; i < lines.length; i++)
        {
            var t = lines[i].replace(/\r$/, '');
            if (t.length === 0)
            {
                continue;
            }
            var c0 = t.charCodeAt(0);
            if (c0 === 35 || c0 === 59 || (c0 === 47 && t.charCodeAt(1) === 47))
            {
                if (!names)
                {
                    names = parseHeaderNames(t);
                }
                continue;
            }

            var n = scanNumbers(t, numBuf);
            if (n < 3)
            {
                if (!names && n === 0 && /[a-z]/i.test(t))
                {
                    var hm = t.trim().split(/[\s,;|\t]+/);
                    if (hm.length >= 3)
                    {
                        names = hm;
                    }
                }
                continue;
            }

            width = n;
            sample = [];
            for (var k = 0; k < n; k++)
            {
                sample.push(numBuf[k]);
            }
            break;
        }

        if (width < 3)
        {
            return null;
        }
        return { width: width, names: names, sample: sample };
    }

    async function parsePointText(file, opts, onProgress, planOverride)
    {
        var maxPoints = opts.maxPoints || DEFAULT_MAX_POINTS;
        var numBuf = new Float64Array(POINT_COL_MAX);

        // 等间隔抽样：按行号每 pstep 行取 1 行（空间均匀，而不是只保留前 N 个）
        var pstep = 1;
        if (maxPoints > 0 && isFinite(maxPoints))
        {
            var estTotal = Math.max(1, Math.round(file.size / 40));
            pstep = Math.max(1, Math.ceil(estTotal / maxPoints));
        }
        var lineNo = 0;

        var pos = new F32Accum(1 << 20);
        var nrm = new F32Accum(1 << 18);
        var tags = new F32Accum(1 << 16);
        var cols = new F32Accum(1 << 16);
        var sfAccums = [];
        var sfMin = [];
        var sfMax = [];

        var headerNames = null;
        var plan = null;
        var colorDiv = 1;
        var count = 0;
        var full = false;
        var bbox = global.MV.math.BBox.empty();

        function findIdx(map, keys)
        {
            for (var i = 0; i < keys.length; i++)
            {
                if (map[keys[i]] !== undefined)
                {
                    return map[keys[i]];
                }
            }
            return -1;
        }

        function buildPlan(width)
        {
            var p = { normal: null, color: null, tag: -1, sf: [] };

            if (headerNames)
            {
                var names = headerNames.slice();
                // 列名可能含空格（如 CloudCompare 的 "Scalar field"），把多余项合并到最后一列
                if (names.length > width)
                {
                    names[width - 1] = names.slice(width - 1).join(' ');
                    names.length = width;
                }

                if (names.length === width)
                {
                    var map = {};
                    for (var i = 0; i < names.length; i++)
                    {
                        map[normColName(names[i])] = i;
                    }

                    var nx = findIdx(map, ['nx', 'normalx']);
                    var ny = findIdx(map, ['ny', 'normaly']);
                    var nz = findIdx(map, ['nz', 'normalz']);
                    var cr = findIdx(map, ['r', 'red']);
                    var cg = findIdx(map, ['g', 'green']);
                    var cb = findIdx(map, ['b', 'blue']);
                    var tg = findIdx(map, ['label', 'id', 'tag', 'class', 'hid', 'index']);

                    var used = { 0: 1, 1: 1, 2: 1 };
                    if (nx >= 0 && ny >= 0 && nz >= 0)
                    {
                        p.normal = [nx, ny, nz];
                        used[nx] = used[ny] = used[nz] = 1;
                    }
                    if (cr >= 0 && cg >= 0 && cb >= 0)
                    {
                        p.color = [cr, cg, cb];
                        used[cr] = used[cg] = used[cb] = 1;
                        colorDiv = 255;
                    }
                    if (tg >= 0)
                    {
                        p.tag = tg;
                        used[tg] = 1;
                    }
                    for (var k = 0; k < names.length && p.sf.length < POINT_SF_MAX; k++)
                    {
                        if (used[k])
                        {
                            continue;
                        }
                        p.sf.push({ i: k, name: names[k] });
                    }
                    return p;
                }
            }

            // 无表头：按列数启发式（兼容 3 / 4 / 6 列以及 x y z + 标量场）
            if (width >= 6)
            {
                if (isUnitVector(numBuf[3], numBuf[4], numBuf[5]))
                {
                    p.normal = [3, 4, 5];
                }
                else if (isColor255(numBuf[3], numBuf[4], numBuf[5]))
                {
                    p.color = [3, 4, 5];
                    colorDiv = 255;
                }

                var start = (p.normal || p.color) ? 6 : 3;
                for (var s = start; s < width && p.sf.length < POINT_SF_MAX; s++)
                {
                    p.sf.push({ i: s, name: 'SF' + (p.sf.length + 1) });
                }
            }
            else if (width === 4)
            {
                p.tag = 3;
                p.sf.push({ i: 3, name: 'SF1' });
            }
            else if (width === 5)
            {
                p.sf.push({ i: 3, name: 'SF1' });
                p.sf.push({ i: 4, name: 'SF2' });
            }
            return p;
        }

        await forEachLine(file, function (lines)
        {
            for (var li = 0; li < lines.length; li++)
            {
                if (full)
                {
                    return;
                }
                var t = lines[li];
                if (t.length === 0)
                {
                    continue;
                }

                var c0 = t.charCodeAt(0);
                if (c0 === 35 || c0 === 59 || (c0 === 47 && t.charCodeAt(1) === 47))
                {
                    if (!headerNames && count === 0)
                    {
                        headerNames = parseHeaderNames(t);
                    }
                    continue;
                }

                var n = scanNumbers(t, numBuf);
                if (n < 3)
                {
                    // 无注释前缀的纯文本列名行
                    if (count === 0 && !headerNames && n === 0 && /[a-z]/i.test(t))
                    {
                        var hm = t.trim().split(/[\s,;|\t]+/);
                        if (hm.length >= 3)
                        {
                            headerNames = hm;
                        }
                    }
                    continue;
                }

                if (!plan)
                {
                    plan = planOverride || buildPlan(n);
                    for (var pi = 0; pi < plan.sf.length; pi++)
                    {
                        sfAccums.push(new F32Accum(1 << 16));
                        sfMin.push(Infinity);
                        sfMax.push(-Infinity);
                    }
                }

                lineNo++;
                if (pstep > 1 && (lineNo % pstep) !== 0)
                {
                    continue;   // 抽样跳过
                }

                var x = numBuf[0], y = numBuf[1], z = numBuf[2];
                pos.push3(x, y, z);
                count++;

                if (x < bbox.min[0]) { bbox.min[0] = x; }
                if (y < bbox.min[1]) { bbox.min[1] = y; }
                if (z < bbox.min[2]) { bbox.min[2] = z; }
                if (x > bbox.max[0]) { bbox.max[0] = x; }
                if (y > bbox.max[1]) { bbox.max[1] = y; }
                if (z > bbox.max[2]) { bbox.max[2] = z; }

                if (plan.normal)
                {
                    nrm.push3(numBuf[plan.normal[0]], numBuf[plan.normal[1]], numBuf[plan.normal[2]]);
                }
                if (plan.color)
                {
                    var cr2 = numBuf[plan.color[0]];
                    var cg2 = numBuf[plan.color[1]];
                    var cb2 = numBuf[plan.color[2]];
                    if (colorDiv === 1 && (cr2 > 1.5 || cg2 > 1.5 || cb2 > 1.5))
                    {
                        colorDiv = 255;
                    }
                    cols.push3(cr2 / colorDiv, cg2 / colorDiv, cb2 / colorDiv);
                }
                if (plan.tag >= 0 && !(plan.sf.length > 0 && plan.sf[0].i === plan.tag))
                {
                    tags.push(numBuf[plan.tag]);
                }
                for (var si = 0; si < plan.sf.length; si++)
                {
                    var sv = numBuf[plan.sf[si].i];
                    sfAccums[si].push(sv);
                    if (sv < sfMin[si]) { sfMin[si] = sv; }
                    if (sv > sfMax[si]) { sfMax[si] = sv; }
                }

                if (count >= maxPoints)
                {
                    full = true;
                    return;
                }
            }
        }, async function (f)
        {
            if (onProgress)
            {
                await onProgress(f, '点云读取 ' + Math.round(f * 100) + '%');
            }
        });

        var scalars = null;
        if (sfAccums.length > 0 && plan)
        {
            scalars = [];
            for (var si2 = 0; si2 < sfAccums.length; si2++)
            {
                scalars.push({
                    name: plan.sf[si2] ? plan.sf[si2].name : ('SF' + (si2 + 1)),
                    values: sfAccums[si2].result(),
                    min: isFinite(sfMin[si2]) ? sfMin[si2] : 0,
                    max: isFinite(sfMax[si2]) ? sfMax[si2] : 1
                });
            }
        }

        var tagArr = null;
        if (plan && plan.tag >= 0)
        {
            tagArr = (plan.sf.length > 0 && plan.sf[0].i === plan.tag) ? scalars[0].values : tags.result();
        }

        var extras = [];
        if (plan && plan.normal) { extras.push('法向'); }
        if (plan && plan.color) { extras.push('颜色'); }
        if (tagArr) { extras.push('标签'); }
        if (scalars)
        {
            var names = [];
            for (var ni = 0; ni < scalars.length; ni++)
            {
                names.push(scalars[ni].name);
            }
            extras.push('标量场 ' + names.join(', '));
        }

        var note = '';
        if (full)
        {
            note = '仅载入前 ' + count + ' 个点';
        }
        else if (extras.length > 0)
        {
            note = extras.join(' · ');
        }

        return {
            kind: 'points',
            positions: pos.result(),
            count: count,
            normals: (plan && plan.normal) ? nrm.result() : null,
            tags: tagArr,
            colors: (plan && plan.color) ? cols.result() : null,
            scalars: scalars,
            bbox: bbox,
            format: 'POINTS(text)',
            truncated: full,
            totalSource: count,
            note: note
        };
    }

    /* ==================== 新增格式：OFF / PCD / glTF ==================== */

    /* 逐点统计包围盒（BBox 只有 empty/merge，没有累加器） */
    function bboxAccum(pos, count)
    {
        var b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        for (var i = 0; i < count; i++)
        {
            var x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
            if (x < b.min[0]) { b.min[0] = x; }
            if (y < b.min[1]) { b.min[1] = y; }
            if (z < b.min[2]) { b.min[2] = z; }
            if (x > b.max[0]) { b.max[0] = x; }
            if (y > b.max[1]) { b.max[1] = y; }
            if (z > b.max[2]) { b.max[2] = z; }
        }
        if (!isFinite(b.min[0])) { b.min = [0, 0, 0]; b.max = [0, 0, 0]; }
        return b;
    }

    function readText(file)
    {
        if (file.text) { return file.text(); }
        return new Promise(function (resolve, reject)
        {
            var fr = new global.FileReader();
            fr.onload = function () { resolve(fr.result); };
            fr.onerror = function () { reject(fr.error || new Error('读取失败')); };
            fr.readAsText(file);
        });
    }

    /* ---------------- OFF / COFF ---------------- */
    async function parseOFF(file, opts, onProgress)
    {
        var o = opts || {};
        var dec = new TextDecoder('utf-8');

        /* 流式解析：OFF 大文件可达数百 MB / 数百万行。
         * 改前 readAsText 一次性读入整文件再 split('\n') 成约 1000 万行字符串，
         * 内存 3-4 GB、载入极卡。现在用 forEachLine 按 4MB 块流式读，
         * 顶点直接写进预分配 TypedArray，面逐行三角化进 F32Accum。 */
        var headBuf = await readSlice(file, 0, Math.min(file.size, 4096));
        var headText = dec.decode(headBuf);
        var lines0 = headText.split(/\r?\n/);
        var hi = 0;
        function nextHeadLine()
        {
            while (hi < lines0.length)
            {
                var t = (lines0[hi++] || '').trim();
                if (t && t.charAt(0) !== '#') { return t; }
            }
            return '';
        }
        var head = nextHeadLine();
        var m = /^(C?OFF)\b(.*)$/i.exec(head);
        if (!m) { throw new Error('不是有效的 OFF 文件：首行应为 OFF 或 COFF'); }
        var withColor = /^C/i.test(m[1]);

        var counts = (m[2] || '').trim() || nextHeadLine();
        var c = counts.split(/\s+/);
        var nv = parseInt(c[0], 10) || 0;
        var nf = parseInt(c[1], 10) || 0;
        if (!nv) { throw new Error('OFF 文件里没有顶点'); }

        /* 头部实际消耗的字节数：找到计数行结束的位置，从那里开始流式读 */
        var reHead = /(?:^|\r?\n)[^\r\n]*\r?\n[^\r\n]*\r?\n/;
        var hm = reHead.exec(headText);
        var startOffset = hm ? hm[0].length : headText.length;
        /* 若计数行与 OFF 在同一行（headText 第一行已含两行信息），需重算 */
        if (m[2] && m[2].trim())
        {
            var firstNl = headText.indexOf('\n');
            startOffset = firstNl >= 0 ? firstNl + 1 : headText.length;
        }

        var pos = new Float32Array(nv * 3);
        var col = withColor ? new Float32Array(nv * 3) : null;
        var maxTri = o.maxTriangles || DEFAULT_MAX_TRIANGLES;

        /* 面顶点是索引，展开后每条三角形 9 float；按 nf 预分配避免反复扩容。
         * 若 nf 异常大（头声明不可信）则退回动态累加。 */
        /* OFF 面行本身是顶点索引，直接保留！不再展开成角点坐标 ——
         * 既省 2/3 内存，又让下游跳过 analyzeMesh 的 O(9N) 焊接哈希。 */
        var idxAcc = new I32Accum(Math.min(nf, 1 << 24) * 3);
        var colAcc = col ? new F32Accum(Math.min(nf, 1 << 24) * 9) : null;
        var viCount = 0;                             // 已读顶点行
        var fiCount = 0;                             // 已读面行
        var tri = 0;
        var full = false;
        var numBuf = new Float64Array(64);           // scanNumbers 复用的输出缓冲

        function onLine(line)
        {
            var t = line.charCodeAt(0) === 35 ? '' : line;   // '#' 注释
            if (!t) { return; }

            if (viCount < nv)
            {
                scanNumbers(t, numBuf);
                var k = viCount * 3;
                pos[k] = numBuf[0] || 0; pos[k + 1] = numBuf[1] || 0; pos[k + 2] = numBuf[2] || 0;
                if (col)
                {
                    var r = numBuf[3] || 0, g = numBuf[4] || 0, b = numBuf[5] || 0;
                    if (r > 1 || g > 1 || b > 1) { r /= 255; g /= 255; b /= 255; }
                    col[k] = r; col[k + 1] = g; col[k + 2] = b;
                }
                viCount++;
                return;
            }

            if (fiCount < nf && !full)
            {
                fiCount++;
                var nq = scanNumbers(t, numBuf);
                var q = numBuf;
                var n = q[0] | 0;
                if (n < 3) { return; }
                for (var j = 0; j + 2 < n; j++)
                {
                    if (tri >= maxTri) { full = true; break; }
                    var a = q[1 + j] | 0, b2 = q[2 + j] | 0, d2 = q[3 + j] | 0;
                    if (!(a >= 0 && a < nv && b2 >= 0 && b2 < nv && d2 >= 0 && d2 < nv))
                    {
                        continue;
                    }
                    idxAcc.push(a); idxAcc.push(b2); idxAcc.push(d2);
                    tri++;
                }
            }
        }

        function onLines(lines)
        {
            for (var i = 0; i < lines.length; i++)
            {
                onLine(lines[i].replace(/\r$/, '').trim());
                if (full) { return false; }           // 达到 maxTri，立即停止读文件
            }
            if (onProgress)
            {
                var frac = (viCount + fiCount) / Math.max(1, nv + nf);
                onProgress(0.1 + 0.85 * Math.min(1, frac));
            }
        }

        await forEachLine(file, onLines, null, startOffset);

        if (!tri)
        {
            if (nv > 0)
            {
                return {
                    kind: 'points', positions: pos, count: nv, colors: col, tags: null,
                    bbox: bboxAccum(pos, nv),
                    format: withColor ? 'COFF' : 'OFF',
                    truncated: false, totalSource: nv, note: ''
                };
            }
            throw new Error('OFF 文件里没有面片');
        }

        var outIdx = idxAcc.result();
        var res = {
            kind: 'mesh', positions: pos, indices: outIdx, indexed: true,
            vertCount: nv, count: tri,
            bbox: bboxAccum(pos, nv),
            format: withColor ? 'COFF' : 'OFF',
            truncated: full, totalSource: nf,
            note: full ? ('仅载入前 ' + tri + ' 个三角形') : ''
        };
        return res;
    }

    /* ---------------- PCD（ascii / binary） ---------------- */
    async function parsePCD(file, opts, onProgress)
    {
        var o = opts || {};
        var headLen = Math.min(file.size, 1 << 20);
        var headBuf = await readSlice(file, 0, headLen);
        var headText = new global.TextDecoder('utf-8').decode(new Uint8Array(headBuf));

        var mData = /(?:^|\r?\n)\s*DATA\s+(\S+)/i.exec(headText);
        if (!mData) { throw new Error('不是有效的 PCD 文件：缺少 DATA 行'); }

        var dataType = (mData[1] || 'ascii').toLowerCase();
        var dataStart = mData.index + mData[0].length + 1;   /* 换行之后 */
        var header = headText.slice(0, mData.index);

        function hval(key)
        {
            var mm = new RegExp('^\\s*' + key + '\\s+(.*)$', 'im').exec(header);
            return mm ? mm[1].trim() : '';
        }

        var fields = hval('FIELDS').split(/\s+/).filter(Boolean);
        var sizes = hval('SIZE').split(/\s+/).map(Number);
        var types = hval('TYPE').split(/\s+/);
        var counts = hval('COUNT').split(/\s+/).filter(Boolean).map(Number);
        if (!counts.length) { counts = fields.map(function () { return 1; }); }

        var nPts = parseInt(hval('POINTS'), 10) || 0;
        if (!nPts)
        {
            nPts = (parseInt(hval('WIDTH'), 10) || 0) * (parseInt(hval('HEIGHT'), 10) || 1);
        }

        var ix = fields.indexOf('x'), iy = fields.indexOf('y'), iz = fields.indexOf('z');
        if (ix < 0 || iy < 0 || iz < 0) { throw new Error('PCD 缺少 x / y / z 字段'); }
        if (!nPts) { throw new Error('PCD 头里没有点数'); }

        if (onProgress) { await onProgress(0.2, 'PCD ' + nPts + ' 点'); }

        var pos = new Float32Array(nPts * 3);
        var col = null;
        var irgb = fields.indexOf('rgb') >= 0 ? fields.indexOf('rgb') : fields.indexOf('rgba');

        if (dataType === 'ascii')
        {
            var tail = await readText(file.slice(dataStart));
            var nums = tail.split(/[\s,]+/);

            var tokOff = [];
            var per = 0;
            for (var ti = 0; ti < counts.length; ti++)
            {
                tokOff.push(per);
                per += counts[ti];
            }

            for (var pi = 0; pi < nPts; pi++)
            {
                var base = pi * per;
                pos[pi * 3] = +nums[base + tokOff[ix]];
                pos[pi * 3 + 1] = +nums[base + tokOff[iy]];
                pos[pi * 3 + 2] = +nums[base + tokOff[iz]];
            }

            if (irgb >= 0)
            {
                /* rgb 字段存的是「32 位颜色的浮点表示」，要按位还原：
                 * 先把十进制转成 float32，再读同一块内存的 uint32 */
                var scratchF = new Float32Array(1);
                var scratchU = new Uint32Array(scratchF.buffer);
                col = new Float32Array(nPts * 3);

                for (var pj = 0; pj < nPts; pj++)
                {
                    scratchF[0] = +nums[pj * per + tokOff[irgb]];
                    var packed = scratchU[0];
                    col[pj * 3] = ((packed >> 16) & 255) / 255;
                    col[pj * 3 + 1] = ((packed >> 8) & 255) / 255;
                    col[pj * 3 + 2] = (packed & 255) / 255;
                }
            }
        }
        else if (dataType === 'binary')
        {
            var offs = [];
            var stride = 0;
            for (var fi = 0; fi < fields.length; fi++)
            {
                offs.push(stride);
                stride += sizes[fi] * counts[fi];
            }

            var buf = await readSlice(file, dataStart, dataStart + nPts * stride);
            var dv = new DataView(buf);

            for (var pk = 0; pk < nPts; pk++)
            {
                var b0 = pk * stride;
                pos[pk * 3] = dv.getFloat32(b0 + offs[ix], true);
                pos[pk * 3 + 1] = dv.getFloat32(b0 + offs[iy], true);
                pos[pk * 3 + 2] = dv.getFloat32(b0 + offs[iz], true);
            }

            if (irgb >= 0)
            {
                /* 二进制里无论 TYPE 写 F 还是 U，都是同一块 4 字节位模式，
                 * 直接按 uint32 读即可 */
                col = new Float32Array(nPts * 3);
                for (var pm = 0; pm < nPts; pm++)
                {
                    var packed = dv.getUint32(pm * stride + offs[irgb], true);
                    col[pm * 3] = ((packed >> 16) & 255) / 255;
                    col[pm * 3 + 1] = ((packed >> 8) & 255) / 255;
                    col[pm * 3 + 2] = (packed & 255) / 255;
                }
            }
        }
        else
        {
            throw new Error('PCD 的 ' + dataType + ' 压缩格式暂不支持，请另存为 ascii 或 binary');
        }

        var res = {
            kind: 'points',
            positions: pos,
            count: nPts,
            bbox: bboxAccum(pos, nPts),
            format: 'PCD(' + dataType + ')',
            truncated: false,
            totalSource: nPts,
            note: ''
        };
        if (col) { res.colors = col; }
        return res;
    }

    /* ---------------- glTF 2.0（.glb / .gltf） ---------------- */
    var GLTF_COMP = {
        5120: ['Int8', 1], 5121: ['Uint8', 1], 5122: ['Int16', 2],
        5123: ['Uint16', 2], 5125: ['Uint32', 4], 5126: ['Float32', 4]
    };
    var GLTF_NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

    function base64ToBytes(b64)
    {
        var bin = global.atob(b64);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
        return out;
    }

    function readAccessor(gltf, buffers, index)
    {
        var acc = gltf.accessors[index];
        if (!acc || acc.bufferView === undefined) { return null; }

        var bv = gltf.bufferViews[acc.bufferView];
        var buf = buffers[bv.buffer];
        if (!buf) { return null; }

        var comp = GLTF_COMP[acc.componentType];
        var num = GLTF_NUM[acc.type] || 1;
        var elem = comp[1] * num;
        var stride = bv.byteStride || elem;
        var base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
        var getter = 'get' + comp[0];

        var out = new Float32Array(acc.count * num);
        var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

        for (var i = 0; i < acc.count; i++)
        {
            for (var k = 0; k < num; k++)
            {
                var val = dv[getter](base + i * stride + k * comp[1], true);
                /* 归一化整数颜色（Uint8/Uint16 + normalized） */
                if (acc.normalized && (acc.componentType === 5121 || acc.componentType === 5123))
                {
                    val = val / (acc.componentType === 5121 ? 255 : 65535);
                }
                out[i * num + k] = val;
            }
        }
        return out;
    }

    function quatToMat4(q)
    {
        var x = q[0], y = q[1], z = q[2], w = q[3];
        var x2 = x + x, y2 = y + y, z2 = z + z;
        var xx = x * x2, xy = x * y2, xz = x * z2;
        var yy = y * y2, yz = y * z2, zz = z * z2;
        var wx = w * x2, wy = w * y2, wz = w * z2;

        return [
            1 - (yy + zz), xy + wz, xz - wy, 0,
            xy - wz, 1 - (xx + zz), yz + wx, 0,
            xz + wy, yz - wx, 1 - (xx + yy), 0,
            0, 0, 0, 1
        ];
    }

    function mulMat4(a, b)
    {
        var o = new Array(16);
        for (var c = 0; c < 4; c++)
        {
            for (var r = 0; r < 4; r++)
            {
                o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] +
                    a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
            }
        }
        return o;
    }

    function localMat4(node)
    {
        if (node.matrix) { return node.matrix.slice(); }

        var t = node.translation || [0, 0, 0];
        var q = node.rotation || [0, 0, 0, 1];
        var sc = node.scale || [1, 1, 1];

        var m = quatToMat4(q);
        for (var i = 0; i < 3; i++)
        {
            m[i] *= sc[0];
            m[4 + i] *= sc[1];
            m[8 + i] *= sc[2];
        }
        m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
        return m;
    }

    async function parseGLTF(file, opts, onProgress, isGLB)
    {
        var o = opts || {};
        var json = null;
        var bin = null;

        if (isGLB)
        {
            var headBuf = await readSlice(file, 0, Math.min(file.size, 12));
            if (headBuf.byteLength < 12) { throw new Error('不是有效的 GLB 文件'); }
            var hdv = new DataView(headBuf);
            if (hdv.getUint32(0, true) !== 0x46546C67) { throw new Error('不是有效的 GLB 文件'); }

            var total = Math.min(hdv.getUint32(8, true), file.size);
            var all = await readSlice(file, 0, total);
            var ad = new DataView(all);

            var off = 12;
            while (off + 8 <= all.byteLength)
            {
                var len = ad.getUint32(off, true);
                var type = ad.getUint32(off + 4, true);
                var body = new Uint8Array(all, off + 8, Math.min(len, all.byteLength - off - 8));

                if (type === 0x4E4F534A)
                {
                    json = JSON.parse(new global.TextDecoder('utf-8').decode(body));
                }
                else if (type === 0x004E4942)
                {
                    bin = body;
                }
                off += 8 + len + ((4 - (len % 4)) % 4);
            }
            if (!json) { throw new Error('GLB 里没有 JSON 块'); }
        }
        else
        {
            json = JSON.parse(await readText(file));
        }

        var req = json.extensionsRequired || [];
        if (req.indexOf('KHR_draco_mesh_compression') >= 0)
        {
            throw new Error('该 glTF 使用了 Draco 压缩，暂不支持；请导出未压缩的 .glb');
        }

        /* 取 buffer：GLB 的 BIN 块，或 .gltf 里的 data: base64 */
        var buffers = [];
        var blist = json.buffers || [];
        for (var bi = 0; bi < blist.length; bi++)
        {
            var uri = blist[bi].uri;
            if (!uri)
            {
                if (bi === 0 && bin) { buffers[0] = bin; }
                continue;
            }
            var mm = /^data:[^,]*;base64,(.*)$/i.exec(uri);
            if (!mm)
            {
                throw new Error('.gltf 引用了外部文件「' + uri + '」，请改用自包含的 .glb');
            }
            buffers[bi] = base64ToBytes(mm[1]);
        }

        if (onProgress) { await onProgress(0.25, 'glTF 解析'); }

        var maxTri = o.maxTriangles || DEFAULT_MAX_TRIANGLES;
        var posAcc = new F32Accum(4096);
        var colAcc = null;
        var tri = 0;
        var full = false;
        var hasColor = false;

        /* 点云累加器：glTF 的 primitive.mode = 0（POINTS）是合法的点云。
         * 以前不看 mode，直接把每 3 个顶点拼成三角形，得到一堆垃圾几何。 */
        var ptAcc = null;
        var ptColAcc = null;
        var pts = 0;

        /* 全局顶点表 + 索引：glTF 每个 primitive 有自己的顶点空间，
         * 变换到世界坐标后按 primitive 内索引用，再加全局偏移合并。 */
        var allVerts = new F32Accum(1 << 18);
        var allCols = new F32Accum(1 << 18);
        var allIdx = new I32Accum(1 << 18);
        var globalBase = 0;

        function pushPrimitive(prim, world)
        {
            if (full) { return; }

            var attrs = prim.attributes || {};
            if (attrs.POSITION === undefined) { return; }

            var P = readAccessor(json, buffers, attrs.POSITION);
            if (!P) { return; }

            var C = (attrs.COLOR_0 !== undefined) ? readAccessor(json, buffers, attrs.COLOR_0) : null;
            var idx = (prim.indices !== undefined) ? readAccessor(json, buffers, prim.indices) : null;

            var vertCount = P.length / 3;
            var iCount = idx ? idx.length : vertCount;

            /* 缺省 4 = TRIANGLES */
            var mode = (prim.mode === undefined) ? 4 : (prim.mode | 0);

            function vidx(k)
            {
                return idx ? (idx[k] | 0) : k;
            }

            function emit(vi, outP, outC)
            {
                if (vi < 0 || vi >= vertCount) { vi = 0; }

                var x = P[vi * 3], y = P[vi * 3 + 1], z = P[vi * 3 + 2];

                /* 列主序矩阵变换 */
                var wx = world[0] * x + world[4] * y + world[8] * z + world[12];
                var wy = world[1] * x + world[5] * y + world[9] * z + world[13];
                var wz = world[2] * x + world[6] * y + world[10] * z + world[14];

                /* glTF 是 Y 轴向上，本工具按 Z 轴向上显示 */
                outP.push3(wx, -wz, wy);

                if (outC)
                {
                    if (C) { outC.push3(C[vi * 3] || 0, C[vi * 3 + 1] || 0, C[vi * 3 + 2] || 0); }
                    else { outC.push3(1, 1, 1); }
                }
            }

            /* ① POINTS：每个顶点就是一个点 */
            if (mode === 0)
            {
                if (!ptAcc)
                {
                    ptAcc = new F32Accum(4096);
                    if (C) { ptColAcc = new F32Accum(4096); }
                }
                for (var pi = 0; pi < iCount; pi++)
                {
                    emit(vidx(pi), ptAcc, ptColAcc);
                    pts++;
                }
                return;
            }

            /* ② LINES（1/2/3）：既不是面也不是点云，跳过 */
            if (mode >= 1 && mode <= 3) { return; }

            if (C && !colAcc) { colAcc = new F32Accum(4096); hasColor = true; }

            /* ③ TRIANGLES(4) / TRIANGLE_STRIP(5) / TRIANGLE_FAN(6)
             * 本 primitive 的局部顶点 → 全局顶点表的偏移映射 */
            var localMap = Object.create(null);
            function globalVertex(localVi)
            {
                if (localVi < 0 || localVi >= vertCount) { localVi = 0; }
                if (localMap[localVi] !== undefined) { return localMap[localVi]; }
                var g = globalBase + localVi;
                /* 把该顶点变换后写进全局顶点表对应槽位（按顺序补齐） */
                while (allVerts.n < (g + 1) * 3)
                {
                    allVerts.push(0); allVerts.push(0); allVerts.push(0);
                    if (C || hasColor) { allCols.push(1); allCols.push(1); allCols.push(1); }
                }
                var x = P[localVi * 3], y = P[localVi * 3 + 1], z = P[localVi * 3 + 2];
                var wx = world[0]*x + world[4]*y + world[8]*z + world[12];
                var wy = world[1]*x + world[5]*y + world[9]*z + world[13];
                var wz = world[2]*x + world[6]*y + world[10]*z + world[14];
                allVerts.data[g*3] = wx; allVerts.data[g*3+1] = -wz; allVerts.data[g*3+2] = wy;
                if (C)
                {
                    allCols.data[g*3] = C[localVi*3] || 0;
                    allCols.data[g*3+1] = C[localVi*3+1] || 0;
                    allCols.data[g*3+2] = C[localVi*3+2] || 0;
                }
                localMap[localVi] = g;
                return g;
            }
            globalBase += vertCount;                  // 本 primitive 预留顶点区间

            function emitTri(a, b, c)
            {
                if (tri >= maxTri) { full = true; return false; }
                allIdx.push(globalVertex(vidx(a)));
                allIdx.push(globalVertex(vidx(b)));
                allIdx.push(globalVertex(vidx(c)));
                tri++;
                return true;
            }

            if (mode === 5)
            {
                /* strip：奇数面带一次绕序翻转，否则法向会交替反向 */
                for (var si = 0; si + 2 < iCount; si++)
                {
                    var okS = (si & 1) ? emitTri(si + 1, si, si + 2) : emitTri(si, si + 1, si + 2);
                    if (!okS) { return; }
                }
                return;
            }

            if (mode === 6)
            {
                /* fan：首个顶点与相邻两点成面 */
                for (var fi = 1; fi + 1 < iCount; fi++)
                {
                    if (!emitTri(0, fi, fi + 1)) { return; }
                }
                return;
            }

            for (var i = 0; i + 2 < iCount; i += 3)
            {
                if (!emitTri(i, i + 1, i + 2)) { return; }
            }
        }

        var IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        var nodes = json.nodes || [];
        var scenes = json.scenes || [];

        function walk(nodeIndex, parent, depth)
        {
            if (full || depth > 64) { return; }
            var node = nodes[nodeIndex];
            if (!node) { return; }

            var world = mulMat4(parent, localMat4(node));

            if (node.mesh !== undefined && json.meshes)
            {
                var mesh = json.meshes[node.mesh];
                var prims = (mesh && mesh.primitives) || [];
                for (var pi = 0; pi < prims.length; pi++) { pushPrimitive(prims[pi], world); }
            }

            var kids = node.children || [];
            for (var ki = 0; ki < kids.length; ki++) { walk(kids[ki], world, depth + 1); }
        }

        if (scenes.length)
        {
            var roots = scenes[json.scene || 0] ? scenes[json.scene || 0].nodes || [] : [];
            for (var ri = 0; ri < roots.length; ri++) { walk(roots[ri], IDENT, 0); }
        }
        else if (nodes.length)
        {
            for (var ni = 0; ni < nodes.length; ni++) { walk(ni, IDENT, 0); }
        }
        else if (json.meshes)
        {
            for (var mi = 0; mi < json.meshes.length; mi++)
            {
                var ps = json.meshes[mi].primitives || [];
                for (var pj = 0; pj < ps.length; pj++) { pushPrimitive(ps[pj], IDENT); }
            }
        }

        /* 全是点云（mode 0）→ 返回点图层；三角面优先 */
        if (!tri)
        {
            if (pts > 0 && ptAcc)
            {
                var ppos = ptAcc.result();
                return {
                    kind: 'points',
                    positions: ppos,
                    count: pts,
                    colors: ptColAcc ? ptColAcc.result() : null,
                    tags: null,
                    bbox: bboxAccum(ppos, ppos.length / 3),
                    format: isGLB ? 'GLB' : 'glTF',
                    truncated: false,
                    totalSource: pts,
                    note: ''
                };
            }
            throw new Error('glTF 里没有可显示的三角面');
        }

        /* 压缩顶点表：primitive 预留区间可能含未使用的占位顶点，
         * 按实际被引用的索引压实并重映射。 */
        var oldIdx = allIdx.result();
        var used = new Uint8Array(allVerts.n / 3);
        for (var ui = 0; ui < oldIdx.length; ui++) { used[oldIdx[ui]] = 1; }
        var remapG = new Int32Array(used.length);
        var nv2 = 0;
        for (var uj = 0; uj < used.length; uj++)
        {
            remapG[uj] = used[uj] ? nv2++ : -1;
        }
        var compactVerts = new Float32Array(nv2 * 3);
        var compactCols = (hasColor && allCols.n >= allVerts.n) ? new Float32Array(nv2 * 3) : null;
        for (var uk = 0; uk < used.length; uk++)
        {
            if (remapG[uk] < 0) { continue; }
            var dst = remapG[uk] * 3, src = uk * 3;
            compactVerts[dst] = allVerts.data[src];
            compactVerts[dst+1] = allVerts.data[src+1];
            compactVerts[dst+2] = allVerts.data[src+2];
            if (compactCols)
            {
                compactCols[dst] = allCols.data[src];
                compactCols[dst+1] = allCols.data[src+1];
                compactCols[dst+2] = allCols.data[src+2];
            }
        }
        var compactIdx = new Uint32Array(oldIdx.length);
        for (var ul = 0; ul < oldIdx.length; ul++) { compactIdx[ul] = remapG[oldIdx[ul]]; }

        var pos = compactVerts;
        var res = {
            kind: 'mesh',
            positions: pos,
            indices: compactIdx,
            indexed: true,
            vertCount: nv2,
            count: tri,
            bbox: bboxAccum(pos, pos.length / 3),
            format: isGLB ? 'GLB' : 'glTF',
            truncated: full,
            totalSource: tri,
            note: full ? ('仅载入前 ' + tri + ' 个三角形') : ''
        };
        if (compactCols) { res.colors = compactCols; }
        return res;
    }

    /* ---------------- 入口 ---------------- */

    /* 扩展名 → 解析器。用表而不是 if 链，新增格式只加一行。
     * 3DGS 结果同样走 ply，解析阶段按 f_dc / opacity / scale / rot 字段自动识别。 */
    var KIND_BY_EXT = {
        stl: 'stl', obj: 'obj', ply: 'ply', splat: 'splat', off: 'off',
        pcd: 'pcd', glb: 'glb', gltf: 'gltf',
        png: 'image', jpg: 'image', jpeg: 'image', webp: 'image',
        bmp: 'image', gif: 'image', avif: 'image',
        txt: 'points', xyz: 'points', csv: 'points', asc: 'points',
        pts: 'points', dat: 'points', ptx: 'points'
    };

    /* 认得但做不了的格式：直接给下一步动作，而不是让用户自己猜 */
    var UNSUPPORTED_HINT = {
        step: 'STEP 是 B-rep 格式，需要几何内核，请先导出为 STL 或 GLB',
        stp: 'STEP 是 B-rep 格式，请先导出为 STL 或 GLB',
        iges: 'IGES 是 B-rep 格式，请先导出为 STL 或 GLB',
        igs: 'IGES 是 B-rep 格式，请先导出为 STL 或 GLB',
        fbx: 'FBX 暂不支持，请导出为 GLB 或 OBJ',
        dae: 'Collada 暂不支持，请导出为 GLB 或 OBJ',
        '3mf': '3MF 暂不支持，请导出为 STL 或 GLB',
        '3ds': '3DS 暂不支持，请导出为 GLB 或 OBJ',
        usdz: 'USDZ 暂不支持，请导出为 GLB',
        las: 'LAS 暂不支持，请先转换为 PCD 或 XYZ',
        laz: 'LAZ 是压缩 LAS，请先解压并转换为 PCD 或 XYZ',
        e57: 'E57 暂不支持，请先转换为 PCD 或 XYZ',
        wrl: 'VRML 暂不支持，请导出为 OBJ',
        ksplat: '3DGS .ksplat 暂不支持，请导出为 Gaussian PLY 或 .splat',
        tif: 'TIFF 多波段暂不支持，请先导出为 PNG / JPEG / WebP（RGB 波段）',
        tiff: 'TIFF 多波段暂不支持，请先导出为 PNG / JPEG / WebP（RGB 波段）'
    };

    function isLikelyText(str)
    {
        if (!str) { return false; }
        var ok = 0;
        for (var i = 0; i < str.length; i++)
        {
            var c = str.charCodeAt(i);
            if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) { ok++; }
        }
        return ok / str.length > 0.9;
    }

    function unsupportedMessage(file)
    {
        var ext = extOf(file.name);
        var head = ext ? ('不支持的格式 .' + ext) : '无法识别的文件格式';
        var hint = UNSUPPORTED_HINT[ext];
        return head + '（当前支持 STL / OBJ / PLY / OFF / GLB / glTF / PCD / 点云文本 / 3DGS Gaussian PLY / .splat / PNG / JPEG / WebP / BMP / GIF / AVIF）' +
            (hint ? '：' + hint : '');
    }

    async function detectKind(file)
    {
        var ext = extOf(file.name);
        if (KIND_BY_EXT[ext]) { return KIND_BY_EXT[ext]; }

        /* 认得但做不了的格式（STEP / FBX / LAS …）必须在嗅探之前拦下，
         * 否则它们内容像文本，会被当成点云去解析，最后报“没有可显示的数据” */
        if (UNSUPPORTED_HINT[ext]) { return ''; }

        // 无扩展名：读取头部嗅探
        var buf = await readSlice(file, 0, Math.min(file.size, 84));
        var dv = new DataView(buf);
        if (isLikelyImage(buf)) { return 'image'; }
        if (file.size >= 84)
        {
            var n = dv.getUint32(80, true);
            if (n > 0 && Math.abs(84 + n * 50 - file.size) <= 64)
            {
                return 'stl';
            }
        }
        if (file.size >= 12 && dv.getUint32(0, true) === 0x46546C67) { return 'glb'; }

        var raw = new TextDecoder('utf-8').decode(buf).trim();
        var txt = raw.toLowerCase();
        if (txt.indexOf('ply') === 0) { return 'ply'; }
        if (txt.indexOf('solid') === 0) { return 'stl'; }
        if (txt.indexOf('off') === 0 || txt.indexOf('coff') === 0) { return 'off'; }
        if (txt.indexOf('#') === 0 && txt.indexOf('pcd') > 0) { return 'pcd'; }
        if (txt.charAt(0) === '{') { return 'gltf'; }

        /* 无扩展名但内容像文本：仍按点云尝试（兼容手工改名的 CSV / XYZ） */
        if (ext === '' || isLikelyText(raw)) { return 'points'; }

        return '';
    }

    /* indexed 网格（OFF 等）的焊接：顶点表本身是 nv 个唯一坐标，
     * 按坐标去重后重映射面索引。焊接是正确性步骤，不因性能跳过。 */
    function weldIndexed(verts, indices, nv)
    {
        var Q = 1e4;
        var seen = new Map();
        var uniq = new Float32Array(nv * 3);
        var oldToNew = new Uint32Array(nv);
        var m = 0;
        var mnx = Infinity, mny = Infinity, mnz = Infinity;
        var mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;

        for (var v = 0; v < nv; v++)
        {
            var o = v * 3;
            var x = verts[o], y = verts[o + 1], z = verts[o + 2];
            if (x < mnx) { mnx = x; }
            if (y < mny) { mny = y; }
            if (z < mnz) { mnz = z; }
            if (x > mxx) { mxx = x; }
            if (y > mxy) { mxy = y; }
            if (z > mxz) { mxz = z; }

            var kx = Math.round(x * Q), ky = Math.round(y * Q), kz = Math.round(z * Q);
            var key = (kx * 73856093) ^ (ky * 19349663) ^ (kz * 83492791);
            var bucket = seen.get(key);
            var hitId = -1;
            if (bucket)
            {
                for (var b = 0; b < bucket.length; b++)
                {
                    var u = bucket[b];
                    /* 与 CloudCompare STL 导入一致：按量化容差判重，而非浮点严格相等。
                     * Q 已把坐标分桶到 0.1 μm，桶内再比较量化键即可。 */
                    var ukx = Math.round(uniq[u * 3] * Q);
                    var uky = Math.round(uniq[u * 3 + 1] * Q);
                    var ukz = Math.round(uniq[u * 3 + 2] * Q);
                    if (ukx === kx && uky === ky && ukz === kz)
                    {
                        hitId = u;
                        break;
                    }
                }
                if (hitId < 0) { bucket.push(m); }
            }
            else { seen.set(key, [m]); }

            if (hitId < 0)
            {
                uniq[m * 3] = x; uniq[m * 3 + 1] = y; uniq[m * 3 + 2] = z;
                hitId = m++;
            }
            oldToNew[v] = hitId;
        }

        /* 重映射索引 */
        var newIdx = new Uint32Array(indices.length);
        for (var i = 0; i < indices.length; i++)
        {
            var old = indices[i];
            newIdx[i] = (old >= 0 && old < nv) ? oldToNew[old] : 0;
        }
        return {
            vertCount: m,
            bbox: { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] },
            uniqVerts: uniq.slice(0, m * 3),
            remap: newIdx                    // 重映射后的面索引
        };
    }

    /* .splat：无头定长二进制，32 字节/高斯。
     * 布局（little-endian）：x/y/z float32、scale_x/y/z float32（线性尺度）、
     * color_r/g/b/opacity uint8、rot_w/x/y/z uint8（(b-128)/128 后归一化）。
     * 只有 0 阶颜色：把 RGB 反算成 DC 球谐系数，高阶 SH 保持 0。 */
    async function parseSPLAT(file, opts, onProgress)
    {
        var SIZE = 32;
        if (!file.size || file.size % SIZE !== 0)
        {
            throw new Error('.splat 文件大小必须是 32 字节的整数倍');
        }
        var n = Math.floor(file.size / SIZE);
        var buf = await readSlice(file, 0, file.size);
        var dv = new DataView(buf);
        var SH_C0 = 0.28209479177387814;

        var positions = new Float32Array(n * 3);
        var scales = new Float32Array(n * 3);
        var rotations = new Float32Array(n * 4);
        var opacities = new Float32Array(n);
        var sh = new Float32Array(n * 48);
        var colors = new Float32Array(n * 3);
        var bbox = global.MV.math.BBox.empty();
        var fxSum = 0, fySum = 0, fzSum = 0, fwSum = 0;

        for (var i = 0; i < n; i++)
        {
            var off = i * SIZE;
            var x = dv.getFloat32(off, true);
            var y = dv.getFloat32(off + 4, true);
            var z = dv.getFloat32(off + 8, true);
            positions[i * 3] = x;
            positions[i * 3 + 1] = y;
            positions[i * 3 + 2] = z;
            if (x < bbox.min[0]) { bbox.min[0] = x; }
            if (y < bbox.min[1]) { bbox.min[1] = y; }
            if (z < bbox.min[2]) { bbox.min[2] = z; }
            if (x > bbox.max[0]) { bbox.max[0] = x; }
            if (y > bbox.max[1]) { bbox.max[1] = y; }
            if (z > bbox.max[2]) { bbox.max[2] = z; }

            for (var k = 0; k < 3; k++)
            {
                scales[i * 3 + k] = dv.getFloat32(off + 12 + k * 4, true);
                var c = dv.getUint8(off + 24 + k) / 255;
                colors[i * 3 + k] = c;
                sh[i * 48 + k] = (c - 0.5) / SH_C0;
            }
            opacities[i] = dv.getUint8(off + 27) / 255;

            var qw = (dv.getUint8(off + 28) - 128) / 128;
            var qx = (dv.getUint8(off + 29) - 128) / 128;
            var qy = (dv.getUint8(off + 30) - 128) / 128;
            var qz = (dv.getUint8(off + 31) - 128) / 128;
            var ql = Math.sqrt(qw * qw + qx * qx + qy * qy + qz * qz) || 1;
            /* 内部统一按 x/y/z/w 存储，与 Gaussian PLY 及 SPLAT_VS 一致。 */
            rotations[i * 4] = qx / ql;
            rotations[i * 4 + 1] = qy / ql;
            rotations[i * 4 + 2] = qz / ql;
            rotations[i * 4 + 3] = qw / ql;

            var maxScale = Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]);
            var wgt = 1 / (1 + maxScale);
            fxSum += x * wgt; fySum += y * wgt; fzSum += z * wgt; fwSum += wgt;
        }
        var focal = fwSum > 0 ? [fxSum / fwSum, fySum / fwSum, fzSum / fwSum] : null;

        return {
            kind: 'points',
            positions: positions,
            count: n,
            colors: colors,
            splat: {
                scales: scales,
                rotations: rotations,
                opacities: opacities,
                sh: sh,
                focalPoint: focal
            },
            tags: null,
            bbox: bbox,
            format: 'SPLAT(3DGS)',
            note: '3DGS .splat；仅 0 阶颜色，无高阶 SH'
        };
    }

    /* 图像点化：像素中心映射到 z=0 平面，像素色作为顶点色。
     * 多波段（RGB，必要时 A）保留为字节数组，主线程再生成默认隐藏的子图层。 */
    var IMAGE_MAX_POINTS = 2000000;
    var IMAGE_SF_BINS = 48;   /* 与 ui.js HIST_BINS 保持一致 */

    function isLikelyImage(buf)
    {
        if (!buf || buf.byteLength < 12) { return false; }
        var b = new Uint8Array(buf);
        var png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        var ok = true;
        for (var i = 0; i < png.length; i++) { if (b[i] !== png[i]) { ok = false; break; } }
        if (ok) { return true; }
        if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { return true; }
        if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) { return true; }
        if (b[0] === 0x42 && b[1] === 0x4d) { return true; }
        if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
            b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) { return true; }
        if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 &&
            ((b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && b[11] === 0x66) ||
             (b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && b[11] === 0x73))) { return true; }
        return false;
    }

    async function parseIMAGE(file, opts, onProgress)
    {
        if (typeof createImageBitmap !== 'function')
        {
            throw new Error('当前浏览器不支持 createImageBitmap，无法导入图像');
        }
        function progress(frac, text) { if (onProgress) { onProgress(frac, text); } }
        progress(0.02, '解码图像 ' + file.name);

        var bmp;
        try
        {
            bmp = await createImageBitmap(file);
        }
        catch (e)
        {
            throw new Error('图像解码失败：' + (e && e.message || e));
        }
        var w = bmp.width, h = bmp.height;
        if (!w || !h) { throw new Error('图像尺寸无效'); }

        var canvas;
        if (typeof OffscreenCanvas !== 'undefined')
        {
            canvas = new OffscreenCanvas(w, h);
        }
        else if (typeof document !== 'undefined')
        {
            canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
        }
        else
        {
            throw new Error('当前环境无法读取图像像素');
        }
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) { throw new Error('无法创建 2D 画布读取图像像素'); }
        ctx.drawImage(bmp, 0, 0);
        progress(0.20, '读取像素 ' + w + '×' + h);
        var pixels = ctx.getImageData(0, 0, w, h).data;
        if (bmp.close) { bmp.close(); }

        var maxPts = Math.max(1, (opts && opts.imageMaxPoints) || IMAGE_MAX_POINTS);
        var stride = Math.max(1, Math.ceil(Math.sqrt((w * h) / maxPts)));
        var cap = Math.ceil(w / stride) * Math.ceil(h / stride);
        var positions = new Float32Array(cap * 3);
        var colors = new Float32Array(cap * 3);
        var gBytes = new Uint8Array(cap), rBytes = new Uint8Array(cap);
        var g2Bytes = new Uint8Array(cap), bBytes = new Uint8Array(cap), aBytes = new Uint8Array(cap);
        /* 256 级精确计数：直方图直接由这些计数归并，避免 UI 再抽样。 */
        var histY = new Uint32Array(256), histR = new Uint32Array(256);
        var histG = new Uint32Array(256), histB = new Uint32Array(256), histA = new Uint32Array(256);
        var mnx = Infinity, mny = Infinity, mxX = -Infinity, mxY = -Infinity;
        var count = 0, isGray = true, firstAlpha = -1, alphaVaries = false;

        for (var row = 0; row < h; row += stride)
        {
            var y = (h - 1) / 2 - row;
            for (var col = 0; col < w; col += stride)
            {
                var p = (row * w + col) * 4;
                var r = pixels[p], g = pixels[p + 1], b = pixels[p + 2], a = pixels[p + 3];
                if (a === 0) { continue; }              // 全透明像素不参与点化
                if (r !== g || g !== b) { isGray = false; }
                if (firstAlpha < 0) { firstAlpha = a; }
                else if (a !== firstAlpha) { alphaVaries = true; }

                var q = count * 3;
                var x = col - (w - 1) / 2;
                positions[q] = x; positions[q + 1] = y; positions[q + 2] = 0;
                if (x < mnx) { mnx = x; } if (x > mxX) { mxX = x; }
                if (y < mny) { mny = y; } if (y > mxY) { mxY = y; }
                colors[q] = r / 255; colors[q + 1] = g / 255; colors[q + 2] = b / 255;
                var yv = Math.round((r + g + b) / 3);
                gBytes[count] = yv; histY[yv]++;
                rBytes[count] = r; histR[r]++;
                g2Bytes[count] = g; histG[g]++;
                bBytes[count] = b; histB[b]++;
                aBytes[count] = a; histA[a]++;
                count++;
            }
            if ((row / stride) % 64 === 0)
            {
                progress(0.20 + 0.72 * ((row / stride) / Math.ceil(h / stride)),
                    '点化像素 ' + count.toLocaleString());
            }
        }
        if (!count) { throw new Error('图像没有可见像素（全透明）'); }

        positions = positions.slice(0, count * 3);
        colors = colors.slice(0, count * 3);
        gBytes = gBytes.slice(0, count);
        rBytes = rBytes.slice(0, count);
        g2Bytes = g2Bytes.slice(0, count);
        bBytes = bBytes.slice(0, count);
        aBytes = aBytes.slice(0, count);

        var bandNames = isGray ? ['Y'] : ['R', 'G', 'B'];
        if (alphaVaries) { bandNames.push('A'); }
        var valuesByName = { Y: gBytes, R: rBytes, G: g2Bytes, B: bBytes, A: aBytes };
        var histByName = { Y: histY, R: histR, G: histG, B: histB, A: histA };
        var bands = bandNames.map(function (name)
        {
            return { name: name, values: valuesByName[name] };
        });
        /* 与普通点云一致：每个波段同时登记为标量场，可在属性面板切换 SF 着色。
         * 标量值保留原始 0~255；min/max 与直方图均由 256 级计数精确统计，不抽样。 */
        function binsFromHist(hist256, lo, hi)
        {
            var span = (hi - lo) || 1;
            var bins = new Uint32Array(IMAGE_SF_BINS);
            for (var bvi = lo; bvi <= hi; bvi++)
            {
                var cnt = hist256[bvi];
                if (!cnt) { continue; }
                var bi = Math.floor((bvi - lo) / span * IMAGE_SF_BINS);
                if (bi < 0) { bi = 0; }
                if (bi >= IMAGE_SF_BINS) { bi = IMAGE_SF_BINS - 1; }
                bins[bi] += cnt;
            }
            return bins;
        }

        var scalars = [];
        if (!isGray)
        {
            /* 父图层默认展示“RGB 合计”直方图：R/G/B 三个通道的计数直接相加，
             * 值字段用灰度均值，供切换到 SF 着色时有合理颜色。 */
            var histTotal = new Uint32Array(256);
            for (var tvi = 0; tvi < 256; tvi++)
            {
                histTotal[tvi] = histR[tvi] + histG[tvi] + histB[tvi];
            }
            var totalVals = new Float32Array(gBytes.length);
            for (var tpi = 0; tpi < gBytes.length; tpi++) { totalVals[tpi] = gBytes[tpi]; }
            scalars.push({
                name: 'RGB(合计)',
                values: totalVals,
                min: 0,
                max: 255,
                histBins: binsFromHist(histTotal, 0, 255)
            });
        }
        bandNames.forEach(function (name)
        {
            var bytes = valuesByName[name];
            var hist256 = histByName[name];
            var lo = 255, hi = 0;
            for (var lvi = 0; lvi < 256; lvi++)
            {
                if (hist256[lvi]) { lo = lvi; break; }
            }
            for (var hvi = 255; hvi >= 0; hvi--)
            {
                if (hist256[hvi]) { hi = hvi; break; }
            }
            var vals = new Float32Array(bytes.length);
            for (var vi = 0; vi < bytes.length; vi++) { vals[vi] = bytes[vi]; }
            scalars.push({
                name: name,
                values: vals,
                min: lo,
                max: hi,
                histBins: binsFromHist(hist256, lo, hi)
            });
        });

        progress(0.98, '图像点化完成');
        return {
            kind: 'points',
            positions: positions,
            count: count,
            colors: colors,
            bbox: { min: [mnx, mny, 0], max: [mxX, mxY, 0] },
            format: isGray ? 'IMAGE(GRAY)' : 'IMAGE(RGB)',
            note: '图像点化：z=0；' + w + '×' + h + '；采样步长 ' + stride +
                '；' + count.toLocaleString() + ' 点' + (alphaVaries ? '；A 波段单独隐藏' : ''),
            image: {
                width: w,
                height: h,
                stride: stride,
                bands: bands
            },
            normals: null,
            tags: null,
            scalars: scalars
        };
    }

    async function loadFile(file, opts, onProgress, confirmColumns)
    {
        var o = opts || {};
        var kind = await detectKind(file);
        var res;

        if (kind === 'stl') { res = await parseSTL(file, o, onProgress); }
        else if (kind === 'obj') { res = await parseOBJ(file, o, onProgress); }
        else if (kind === 'ply') { res = await parsePLY(file, o, onProgress); }
        else if (kind === 'splat') { res = await parseSPLAT(file, o, onProgress); }
        else if (kind === 'off') { res = await parseOFF(file, o, onProgress); }
        else if (kind === 'pcd') { res = await parsePCD(file, o, onProgress); }
        else if (kind === 'glb') { res = await parseGLTF(file, o, onProgress, true); }
        else if (kind === 'gltf') { res = await parseGLTF(file, o, onProgress, false); }
        else if (kind === 'image') { res = await parseIMAGE(file, o, onProgress); }
        else if (kind === 'points')
        {
            var plan = null;
            var probe = await probeTextColumns(file);

            // 列数 > 3 时让用户确认各列含义（前三列固定为 X/Y/Z）
            if (probe && probe.width > 3 && typeof confirmColumns === 'function')
            {
                plan = await confirmColumns(probe);
                if (!plan)
                {
                    return null;
                }
            }
            res = await parsePointText(file, o, onProgress, plan);
        }
        else
        {
            throw new Error(unsupportedMessage(file));
        }

        if (!res || !res.positions || res.positions.length === 0)
        {
            if (!res)
            {
                return null;
            }
            throw new Error('文件中没有可显示的数据');
        }
        res.fileSize = file.size;
        return res;
    }

    global.MV.loaders = {
        loadFile: loadFile,
        weldIndexed: weldIndexed,
        extOf: extOf,
        DEFAULT_MAX_TRIANGLES: DEFAULT_MAX_TRIANGLES,
        DEFAULT_MAX_POINTS: DEFAULT_MAX_POINTS
    };

    })();

    global.MV.ioBindHooks = bindHooks;


    /* ==================== 载入前规模估算与下采样（原 memguard.js） ==================== */
    (function ()
    {
    var MB = 1024 * 1024;
    var MIN_BUDGET = 512 * MB;
    var MAX_BUDGET = 2500 * MB;

    // 每单位数据的字节数（positions 为主，另加解析中间开销的系数）
    var BYTES_PER_TRI = 9 * 4;      // 3 顶点 × 3 float
    var BYTES_PER_POINT = 3 * 4;    // 1 顶点 × 3 float
    var OVERHEAD = 1.7;             // 解析中间数组 / 上传副本 / 索引缓冲

    function fmtBytes(n)
    {
        if (!(n > 0)) { return '0 B'; }
        var u = ['B', 'KB', 'MB', 'GB'];
        var i = 0;
        while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
        return n.toFixed(i === 0 ? 0 : (n < 10 ? 2 : 1)) + ' ' + u[i];
    }

    function budget()
    {
        var cfg = global.MV.config || {};
        if (cfg.memlimit > 0) { return cfg.memlimit * MB; }

        var limit = 0;
        try
        {
            if (global.performance && global.performance.memory &&
                global.performance.memory.jsHeapSizeLimit)
            {
                limit = global.performance.memory.jsHeapSizeLimit * 0.25;
            }
        }
        catch (e) { /* ignore */ }

        if (!(limit > 0))
        {
            var gb = (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0)
                ? navigator.deviceMemory : 8;
            limit = gb * 1024 * MB * 0.12;
        }
        return Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, limit));
    }

    /* 规模估算：{ kind, count, bytes, note } */
    function estimate(file)
    {
        var size = file.size || 0;
        var ext = extOf(file.name);
        var count = 0;
        var kind = 'points';
        var note = '按文件大小估算';

        if (ext === 'stl')
        {
            kind = 'mesh';
            var n = Math.floor((size - 84) / 50);
            if (n > 0 && Math.abs(84 + n * 50 - size) <= 64)
            {
                count = n;
                note = '按 STL 头部精确读取';
            }
            else
            {
                count = Math.floor(size / 200);
                note = '按 ASCII STL 行数估算';
            }
        }
        else if (ext === 'obj')
        {
            kind = 'mesh';
            count = Math.floor(size / 120);
        }
        else if (ext === 'ply')
        {
            kind = 'mesh';                 // 保守按 mesh 估（字节/面更大）
            count = Math.floor(size / 60);
        }
        else if (ext === 'splat')
        {
            kind = 'points';
            count = Math.floor(size / 32);
            note = '按 .splat 32 字节/高斯估算';
        }
        else if (ext === 'off')
        {
            kind = 'mesh';
            count = Math.floor(size / 60);
        }
        else if (ext === 'glb' || ext === 'gltf')
        {
            kind = 'mesh';
            count = Math.floor(size / 48);
        }
        else if (ext === 'pcd')
        {
            kind = 'points';
            count = Math.floor(size / 16);
        }
        else
        {
            kind = 'points';
            count = Math.floor(size / 40); // 每行 ~40 字节
        }

        var per = (kind === 'mesh') ? BYTES_PER_TRI : BYTES_PER_POINT;
        return {
            kind: kind,
            count: count,
            bytes: Math.round(count * per * OVERHEAD),
            note: note,
            size: size
        };
    }

    /* 弹窗：返回 Promise<{mode:'sample'|'full'|'cancel', pct}> */
    /* 纯计算：把弹窗的选择翻译成载入参数（不涉及 DOM） */
    function decide(ans, est, limit)
    {
        if (!ans || ans.mode === 'cancel')
        {
            return { opts: {}, cancel: true, est: est, limit: limit };
        }
        if (ans.mode === 'full')
        {
            return { opts: {}, cancel: false, est: est, limit: limit, forced: true };
        }

        var pct = Math.max(1, Math.min(100, ans.pct || 100));
        var cap = Math.max(1, Math.floor(est.count * pct / 100));
        var opts = {};
        if (est.kind === 'mesh')
        {
            opts.maxTriangles = cap;
        }
        else
        {
            opts.maxPoints = cap;
        }
        return { opts: opts, cancel: false, est: est, limit: limit, pct: pct };
    }

    global.MV.memguard = {
        estimate: estimate,
        decide: decide,
        budget: budget,
        fmtBytes: fmtBytes
    };
    })();

    /* ==================== 导出（与解析对称） ====================
     * 输入统一是图层数据 data：
     *   kind       'mesh' | 'points'
     *   positions  Float32Array；网格为「每 3 顶点一个三角形」的解索引形式
     *   uniqVerts / remap   网格的唯一顶点表与索引（载入时已算好，无需重新焊接）
     *   colors / normals / scalars  可选
     * 输出 Blob，由调用方触发下载。
     *
     * 一律分块拼接：百万级三角形时一次性拼出一个字符串会爆内存。
     */
    (function ()
    {
        var CHUNK_TRI = 20000;
        var CHUNK_ROW = 50000;

        /* 6 位小数足够表达几何，又比 toString 短 */
        function fx(v)
        {
            if (!isFinite(v)) { return '0'; }
            var t = v.toFixed(6);
            if (t.indexOf('.') >= 0)
            {
                t = t.replace(/0+$/, '');
                if (t.charAt(t.length - 1) === '.') { t = t.slice(0, -1); }
            }
            return t === '-0' ? '0' : t;
        }

        function triCountOf(data)
        {
            return Math.floor((data.positions ? data.positions.length : 0) / 9);
        }

        function pointCountOf(data)
        {
            return Math.floor((data.positions ? data.positions.length : 0) / 3);
        }

        /* ---------------- STL（binary） ---------------- */
        function stlBinary(data)
        {
            var pos = data.positions;
            var tris = triCountOf(data);
            if (!tris) { throw new Error('当前图层没有三角形'); }

            var parts = [];
            var head = new ArrayBuffer(84);
            var hv = new DataView(head);
            var title = 'binary STL exported by 3DViewer';
            for (var i = 0; i < title.length && i < 80; i++)
            {
                hv.setUint8(i, title.charCodeAt(i));
            }
            hv.setUint32(80, tris, true);
            parts.push(head);

            for (var base = 0; base < tris; base += CHUNK_TRI)
            {
                var n = Math.min(CHUNK_TRI, tris - base);
                var buf = new ArrayBuffer(n * 50);
                var dv = new DataView(buf);
                var off = 0;

                for (var t = 0; t < n; t++)
                {
                    var ti = (base + t) * 9;
                    var ax = pos[ti], ay = pos[ti + 1], az = pos[ti + 2];
                    var bx = pos[ti + 3], by = pos[ti + 4], bz = pos[ti + 5];
                    var cx = pos[ti + 6], cy = pos[ti + 7], cz = pos[ti + 8];

                    /* 面法向由叉积现算，不依赖 data.normals（它是按角点存的，与面不对应） */
                    var ux = bx - ax, uy = by - ay, uz = bz - az;
                    var vx = cx - ax, vy = cy - ay, vz = cz - az;
                    var nx = uy * vz - uz * vy;
                    var ny = uz * vx - ux * vz;
                    var nz = ux * vy - uy * vx;
                    var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
                    if (len > 1e-12) { nx /= len; ny /= len; nz /= len; }
                    else { nx = ny = nz = 0; }

                    dv.setFloat32(off, nx, true); off += 4;
                    dv.setFloat32(off, ny, true); off += 4;
                    dv.setFloat32(off, nz, true); off += 4;

                    dv.setFloat32(off, ax, true); off += 4;
                    dv.setFloat32(off, ay, true); off += 4;
                    dv.setFloat32(off, az, true); off += 4;
                    dv.setFloat32(off, bx, true); off += 4;
                    dv.setFloat32(off, by, true); off += 4;
                    dv.setFloat32(off, bz, true); off += 4;
                    dv.setFloat32(off, cx, true); off += 4;
                    dv.setFloat32(off, cy, true); off += 4;
                    dv.setFloat32(off, cz, true); off += 4;

                    dv.setUint16(off, 0, true); off += 2;
                }
                parts.push(buf);
            }

            return new Blob(parts, { type: 'model/stl' });
        }

        /* ---------------- OBJ ---------------- */
        function objText(data)
        {
            if (data.kind !== 'mesh') { throw new Error('OBJ 只支持网格图层'); }

            var verts = data.uniqVerts;
            var idx = data.remap;
            if (!verts || !idx)
            {
                throw new Error('缺少唯一顶点表，无法导出 OBJ');
            }

            var parts = ['# exported by 3DViewer\n'];
            var vCount = Math.floor(verts.length / 3);

            for (var v0 = 0; v0 < vCount; v0 += CHUNK_TRI)
            {
                var v1 = Math.min(vCount, v0 + CHUNK_TRI);
                var s = '';
                for (var v = v0; v < v1; v++)
                {
                    s += 'v ' + fx(verts[v * 3]) + ' ' +
                        fx(verts[v * 3 + 1]) + ' ' + fx(verts[v * 3 + 2]) + '\n';
                }
                parts.push(s);
            }

            var triCount = Math.floor(idx.length / 3);
            for (var t0 = 0; t0 < triCount; t0 += CHUNK_TRI)
            {
                var t1 = Math.min(triCount, t0 + CHUNK_TRI);
                var s2 = '';
                for (var t = t0; t < t1; t++)
                {
                    /* OBJ 的索引从 1 开始 */
                    s2 += 'f ' + (idx[t * 3] + 1) + ' ' +
                        (idx[t * 3 + 1] + 1) + ' ' + (idx[t * 3 + 2] + 1) + '\n';
                }
                parts.push(s2);
            }

            return new Blob(parts, { type: 'text/plain' });
        }

        /* ---------------- 点云文本（CSV / XYZ） ---------------- */
        function pointsText(data, sep, withHeader)
        {
            var pos = data.positions;
            var n = pointCountOf(data);
            if (!n) { throw new Error('当前图层没有点'); }

            var sfs = data.scalars || [];
            var parts = [];

            if (withHeader)
            {
                var head = 'x' + sep + 'y' + sep + 'z';
                for (var h = 0; h < sfs.length; h++)
                {
                    head += sep + (sfs[h].name || ('SF' + (h + 1)));
                }
                parts.push(head + '\n');
            }

            for (var r0 = 0; r0 < n; r0 += CHUNK_ROW)
            {
                var r1 = Math.min(n, r0 + CHUNK_ROW);
                var s = '';
                for (var r = r0; r < r1; r++)
                {
                    s += fx(pos[r * 3]) + sep + fx(pos[r * 3 + 1]) + sep + fx(pos[r * 3 + 2]);
                    for (var k = 0; k < sfs.length; k++)
                    {
                        var vals = sfs[k].values;
                        s += sep + (vals ? fx(vals[r]) : '');
                    }
                    s += '\n';
                }
                parts.push(s);
            }

            return new Blob(parts, { type: 'text/plain' });
        }

        /* ---------------- 顶点色映射到唯一顶点 ----------------
         * 载入时颜色按「角点」存放（每三角形 3 份），导出 PLY / GLB 需要每顶点一份，
         * 用 remap 取每个唯一顶点的首次出现即可。 */
        function vertexColors(data, vCount)
        {
            var col = data.colors;
            if (!col) { return null; }

            var idx = data.remap;
            if (!idx)
            {
                return col.length >= vCount * 3 ? col : null;
            }

            var out = new Float32Array(vCount * 3);
            var seen = new Uint8Array(vCount);
            var n = Math.min(idx.length, Math.floor(col.length / 3));

            for (var i = 0; i < n; i++)
            {
                var u = idx[i];
                if (u >= vCount || seen[u]) { continue; }
                seen[u] = 1;
                out[u * 3] = col[i * 3];
                out[u * 3 + 1] = col[i * 3 + 1];
                out[u * 3 + 2] = col[i * 3 + 2];
            }
            return out;
        }

        function safeName(str, fallback)
        {
            var t = String(str || '').replace(/[^0-9A-Za-z_\u4e00-\u9fa5]/g, '_');
            return t || fallback;
        }

        /* ---------------- PLY（binary_little_endian） ----------------
         * 网格写成「索引顶点 + 面表」，点云写成纯顶点元素。 */
        function ply(data)
        {
            var isMesh = data.kind === 'mesh';
            var verts;
            var faces = null;
            var vCount;

            if (isMesh)
            {
                verts = data.uniqVerts;
                faces = data.remap;
                if (!verts || !faces) { throw new Error('缺少唯一顶点表，无法导出 PLY'); }
                vCount = Math.floor(verts.length / 3);
            }
            else
            {
                verts = data.positions;
                vCount = pointCountOf(data);
            }
            if (!vCount) { throw new Error('当前图层没有可导出的顶点'); }

            var col = vertexColors(data, vCount);
            var sfs = isMesh ? [] : (data.scalars || []);
            var triCount = faces ? Math.floor(faces.length / 3) : 0;

            var head = 'ply\n';
            head += 'format binary_little_endian 1.0\n';
            head += 'comment exported by 3DViewer\n';
            head += 'element vertex ' + vCount + '\n';
            head += 'property float x\nproperty float y\nproperty float z\n';
            if (col)
            {
                head += 'property uchar red\nproperty uchar green\nproperty uchar blue\n';
            }
            for (var si = 0; si < sfs.length; si++)
            {
                head += 'property float ' + safeName(sfs[si].name, 'sf' + (si + 1)) + '\n';
            }
            if (triCount > 0)
            {
                head += 'element face ' + triCount + '\n';
                head += 'property list uchar int vertex_indices\n';
            }
            head += 'end_header\n';

            var parts = [head];
            var stride = 12 + (col ? 3 : 0) + sfs.length * 4;

            for (var v0 = 0; v0 < vCount; v0 += CHUNK_TRI)
            {
                var v1 = Math.min(vCount, v0 + CHUNK_TRI);
                var buf = new ArrayBuffer((v1 - v0) * stride);
                var dv = new DataView(buf);
                var off = 0;

                for (var v = v0; v < v1; v++)
                {
                    dv.setFloat32(off, verts[v * 3], true); off += 4;
                    dv.setFloat32(off, verts[v * 3 + 1], true); off += 4;
                    dv.setFloat32(off, verts[v * 3 + 2], true); off += 4;

                    if (col)
                    {
                        dv.setUint8(off, Math.max(0, Math.min(255, Math.round(col[v * 3] * 255)))); off += 1;
                        dv.setUint8(off, Math.max(0, Math.min(255, Math.round(col[v * 3 + 1] * 255)))); off += 1;
                        dv.setUint8(off, Math.max(0, Math.min(255, Math.round(col[v * 3 + 2] * 255)))); off += 1;
                    }

                    for (var sk = 0; sk < sfs.length; sk++)
                    {
                        var vals = sfs[sk].values;
                        dv.setFloat32(off, vals ? vals[v] : 0, true); off += 4;
                    }
                }
                parts.push(buf);
            }

            if (triCount > 0)
            {
                for (var t0 = 0; t0 < triCount; t0 += CHUNK_TRI)
                {
                    var t1 = Math.min(triCount, t0 + CHUNK_TRI);
                    var fbuf = new ArrayBuffer((t1 - t0) * 13);
                    var fdv = new DataView(fbuf);
                    var fo = 0;

                    for (var t = t0; t < t1; t++)
                    {
                        fdv.setUint8(fo, 3); fo += 1;
                        fdv.setInt32(fo, faces[t * 3], true); fo += 4;
                        fdv.setInt32(fo, faces[t * 3 + 1], true); fo += 4;
                        fdv.setInt32(fo, faces[t * 3 + 2], true); fo += 4;
                    }
                    parts.push(fbuf);
                }
            }

            return new Blob(parts, { type: 'application/octet-stream' });
        }

        /* ---------------- PCD（binary） ----------------
         * rgb 写成 32 位打包的 U 字段，与本工具的 PCD 解析互为逆运算。 */
        function pcd(data)
        {
            if (data.kind !== 'points') { throw new Error('PCD 只支持点云图层'); }

            var n = pointCountOf(data);
            if (!n) { throw new Error('当前图层没有点'); }

            var col = data.colors;
            var sfs = data.scalars || [];

            var fields = ['x', 'y', 'z'];
            var sizes = [4, 4, 4];
            var types = ['F', 'F', 'F'];
            if (col) { fields.push('rgb'); sizes.push(4); types.push('U'); }
            for (var i = 0; i < sfs.length; i++)
            {
                fields.push(safeName(sfs[i].name, 'sf' + (i + 1)));
                sizes.push(4);
                types.push('F');
            }

            var head = '# .PCD v0.7 - Point Cloud Data file format\n';
            head += 'VERSION 0.7\n';
            head += 'FIELDS ' + fields.join(' ') + '\n';
            head += 'SIZE ' + sizes.join(' ') + '\n';
            head += 'TYPE ' + types.join(' ') + '\n';
            head += 'COUNT ' + fields.map(function () { return 1; }).join(' ') + '\n';
            head += 'WIDTH ' + n + '\nHEIGHT 1\n';
            head += 'VIEWPOINT 0 0 0 1 0 0 0\n';
            head += 'POINTS ' + n + '\n';
            head += 'DATA binary\n';

            var parts = [head];
            var stride = 12 + (col ? 4 : 0) + sfs.length * 4;

            for (var r0 = 0; r0 < n; r0 += CHUNK_ROW)
            {
                var r1 = Math.min(n, r0 + CHUNK_ROW);
                var buf = new ArrayBuffer((r1 - r0) * stride);
                var dv = new DataView(buf);
                var off = 0;

                for (var r = r0; r < r1; r++)
                {
                    dv.setFloat32(off, data.positions[r * 3], true); off += 4;
                    dv.setFloat32(off, data.positions[r * 3 + 1], true); off += 4;
                    dv.setFloat32(off, data.positions[r * 3 + 2], true); off += 4;

                    if (col)
                    {
                        var cr = Math.max(0, Math.min(255, Math.round(col[r * 3] * 255)));
                        var cg = Math.max(0, Math.min(255, Math.round(col[r * 3 + 1] * 255)));
                        var cb = Math.max(0, Math.min(255, Math.round(col[r * 3 + 2] * 255)));
                        dv.setUint32(off, (cr << 16) | (cg << 8) | cb, true);
                        off += 4;
                    }

                    for (var sk = 0; sk < sfs.length; sk++)
                    {
                        var vals = sfs[sk].values;
                        dv.setFloat32(off, vals ? vals[r] : 0, true); off += 4;
                    }
                }
                parts.push(buf);
            }

            return new Blob(parts, { type: 'application/octet-stream' });
        }

        /* ---------------- GLB（glTF 2.0 单文件） ----------------
         * 导出时把 Z 轴向上转回 glTF 的 Y 轴向上：(x, z, -y)，
         * 与载入时的 (x, -z, y) 互为逆运算。 */
        function glb(data)
        {
            if (data.kind !== 'mesh') { throw new Error('GLB 只支持网格图层'); }

            var verts = data.uniqVerts;
            var faces = data.remap;
            if (!verts || !faces) { throw new Error('缺少唯一顶点表，无法导出 GLB'); }

            var vCount = Math.floor(verts.length / 3);
            var triCount = Math.floor(faces.length / 3);
            if (!vCount || !triCount) { throw new Error('当前图层没有三角形'); }

            /* 位置：Z-up -> Y-up */
            var pos = new Float32Array(vCount * 3);
            var mn = [Infinity, Infinity, Infinity];
            var mx = [-Infinity, -Infinity, -Infinity];

            for (var i = 0; i < vCount; i++)
            {
                var x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
                var gx = x, gy = z, gz = -y;

                pos[i * 3] = gx;
                pos[i * 3 + 1] = gy;
                pos[i * 3 + 2] = gz;

                if (gx < mn[0]) { mn[0] = gx; }
                if (gy < mn[1]) { mn[1] = gy; }
                if (gz < mn[2]) { mn[2] = gz; }
                if (gx > mx[0]) { mx[0] = gx; }
                if (gy > mx[1]) { mx[1] = gy; }
                if (gz > mx[2]) { mx[2] = gz; }
            }

            var idx = new Uint32Array(triCount * 3);
            for (var t = 0; t < triCount * 3; t++) { idx[t] = faces[t]; }

            var col = vertexColors(data, vCount);

            /* 组装 BIN：位置 → 索引 → 颜色，每段按 4 字节对齐 */
            var posBytes = pos.byteLength;
            var idxBytes = idx.byteLength;
            var colBytes = col ? col.byteLength : 0;
            var binLength = posBytes + idxBytes + colBytes;

            var bin = new Uint8Array(binLength);
            bin.set(new Uint8Array(pos.buffer, pos.byteOffset, posBytes), 0);
            bin.set(new Uint8Array(idx.buffer, idx.byteOffset, idxBytes), posBytes);
            if (col)
            {
                bin.set(new Uint8Array(col.buffer, col.byteOffset, colBytes), posBytes + idxBytes);
            }

            var bufferViews = [
                { buffer: 0, byteOffset: 0, byteLength: posBytes, target: 34962 },
                { buffer: 0, byteOffset: posBytes, byteLength: idxBytes, target: 34963 }
            ];
            var accessors = [
                {
                    bufferView: 0, componentType: 5126, count: vCount, type: 'VEC3',
                    min: [mn[0], mn[1], mn[2]], max: [mx[0], mx[1], mx[2]]
                },
                { bufferView: 1, componentType: 5125, count: triCount * 3, type: 'SCALAR' }
            ];
            var attrs = { POSITION: 0 };

            if (col)
            {
                bufferViews.push({
                    buffer: 0, byteOffset: posBytes + idxBytes, byteLength: colBytes, target: 34962
                });
                accessors.push({
                    bufferView: 2, componentType: 5126, count: vCount, type: 'VEC3'
                });
                attrs.COLOR_0 = 2;
            }

            var gltf = {
                asset: { version: '2.0', generator: '3DViewer' },
                scene: 0,
                scenes: [{ nodes: [0] }],
                nodes: [{ mesh: 0 }],
                meshes: [{ primitives: [{ attributes: attrs, indices: 1 }] }],
                buffers: [{ byteLength: binLength }],
                bufferViews: bufferViews,
                accessors: accessors
            };

            var jsonStr = JSON.stringify(gltf);
            var jsonBytes = new global.TextEncoder().encode(jsonStr);
            var jsonPad = (4 - (jsonBytes.length % 4)) % 4;
            var binPad = (4 - (binLength % 4)) % 4;

            var total = 12 + 8 + jsonBytes.length + jsonPad + 8 + binLength + binPad;
            var out = new ArrayBuffer(total);
            var dv = new DataView(out);
            var u8 = new Uint8Array(out);

            dv.setUint32(0, 0x46546C67, true);      /* 'glTF' */
            dv.setUint32(4, 2, true);
            dv.setUint32(8, total, true);

            dv.setUint32(12, jsonBytes.length + jsonPad, true);
            dv.setUint32(16, 0x4E4F534A, true);     /* 'JSON' */
            u8.set(jsonBytes, 20);
            for (var jp = 0; jp < jsonPad; jp++) { u8[20 + jsonBytes.length + jp] = 0x20; }

            var binOff = 20 + jsonBytes.length + jsonPad;
            dv.setUint32(binOff, binLength + binPad, true);
            dv.setUint32(binOff + 4, 0x004E4942, true);  /* 'BIN' */
            u8.set(bin, binOff + 8);

            return new Blob([out], { type: 'model/gltf-binary' });
        }

        global.MV.exporters = {
            stlBinary: stlBinary,
            objText: objText,
            pointsText: pointsText,
            ply: ply,
            pcd: pcd,
            glb: glb,
            /* 供 UI 判断按钮是否可用 */
            triCount: triCountOf,
            pointCount: pointCountOf
        };
    })();

    /* ==================== 拓扑（双环境共享） ====================
     * 数据约定与 CloudCompare / three.js / Open3D 一致：
     *   positions = 顶点表（3 float / 顶点）
     *   triangles = 面顶点索引（3 uint / 三角形，指向 positions）
     * STL 这类无索引格式先焊接成唯一顶点表 + 重映射索引，再走同一条路径。
     * 线框/边界 EBO 必须直接写顶点表下标，焊接 id 只用于去重键。
     */
    /* 线框 + 面法向：逐面算法向，边按焊接顶点 id 去重。
     * 去重键用 Float64 原生排序，避免百万级 Map；下标超过 2^26 时退化为逐面边。 */
    function computeTopoAsync(positions, triangles, tri, onProgress, onDone)
    {
        var nTri = triangles ? Math.floor(triangles.length / 3)
                             : Math.floor(positions.length / 9);
        if (tri > nTri) { tri = nTri; }
        var CHUNK = 200000;
        var LIM = BOUND_LIM;
        var canDedup = Math.floor(positions.length / 3) < LIM;
        var faces = new Float32Array(tri * 6);
        var edgeKeys = canDedup ? new Float64Array(tri * 3) : null;
        var edges = canDedup ? null : new Uint32Array(tri * 6);
        var nf = 0, ne = 0, nk = 0, i = 0;
        var sumEdge = 0, cntEdge = 0;
        var probe = Math.max(1, Math.floor(tri / 512));

        function addEdge(a, b)
        {
            if (canDedup)
            {
                edgeKeys[nk++] = (a < b ? a : b) * LIM + (a < b ? b : a);
            }
            else
            {
                edges[ne++] = a; edges[ne++] = b;
            }
        }

        function step()
        {
            var end = Math.min(tri, i + CHUNK);
            for (; i < end; i++)
            {
                var t3 = i * 3;
                var v0 = triangles ? triangles[t3] : t3;
                var v1 = triangles ? triangles[t3 + 1] : t3 + 1;
                var v2 = triangles ? triangles[t3 + 2] : t3 + 2;
                if (v0 === v1 || v1 === v2 || v2 === v0) { continue; }

                var o0 = v0 * 3, o1 = v1 * 3, o2 = v2 * 3;
                var x0 = positions[o0], y0 = positions[o0 + 1], z0 = positions[o0 + 2];
                var x1 = positions[o1], y1 = positions[o1 + 1], z1 = positions[o1 + 2];
                var x2 = positions[o2], y2 = positions[o2 + 1], z2 = positions[o2 + 2];

                var ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
                var bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
                var nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
                var nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
                if (nl >= 1e-12)
                {
                    nx /= nl; ny /= nl; nz /= nl;
                    var q = nf * 6;
                    faces[q] = (x0 + x1 + x2) / 3;
                    faces[q + 1] = (y0 + y1 + y2) / 3;
                    faces[q + 2] = (z0 + z1 + z2) / 3;
                    faces[q + 3] = nx; faces[q + 4] = ny; faces[q + 5] = nz;
                    nf++;
                }
                if ((i % probe) === 0)
                {
                    var ex = x2 - x1, ey = y2 - y1, ez = z2 - z1;
                    sumEdge += (Math.sqrt(ax * ax + ay * ay + az * az) +
                                Math.sqrt(bx * bx + by * by + bz * bz) +
                                Math.sqrt(ex * ex + ey * ey + ez * ez)) / 3;
                    cntEdge++;
                }
                addEdge(v0, v1);
                addEdge(v1, v2);
                addEdge(v2, v0);
            }
            if (onProgress) { onProgress(tri > 0 ? i / tri : 1); }
            if (i < tri)
            {
                global.setTimeout(step, 0);
                return;
            }
            if (canDedup)
            {
                var keys = edgeKeys.subarray(0, nk);
                keys.sort();
                var uniq = 0, prev = -1;
                for (var k0 = 0; k0 < keys.length; k0++)
                {
                    if (keys[k0] !== prev) { uniq++; prev = keys[k0]; }
                }
                edges = new Uint32Array(uniq * 2);
                prev = -1;
                for (var k1 = 0; k1 < keys.length; k1++)
                {
                    if (keys[k1] === prev) { continue; }
                    prev = keys[k1];
                    var lo = Math.floor(prev / LIM);
                    edges[ne++] = lo;
                    edges[ne++] = prev - lo * LIM;
                }
            }
            if (onDone)
            {
                onDone({
                    edges: edges.subarray(0, ne),
                    faces: faces.subarray(0, nf * 6),
                    faceCount: nf, edgeCount: ne / 2,
                    boundary: new Uint32Array(0), boundaryEdges: 0,
                    avgEdge: cntEdge > 0 ? sumEdge / cntEdge : 1
                });
            }
        }
        global.setTimeout(step, 0);
    }

    /* 边界计算的分帧异步版 —— 排序法（零 Map）：
     * 每条边编码成一个数值 key = min(v0,v1)*LIM + max(v0,v1)，
     * 全部写入 Float64Array 后原生 sort()，排序后「落单的 key」即边界边。
     * 相比 Map 方案：无百万次 JS 对象操作，内存从 200~400MB 降到 ~80MB。
     * LIM=2^26 可支持约 6710 万顶点；key 最大 ~2^52 < 2^53，Float64 仍精确无误。
     * 超过上限会通过 onDone(null) 显式报错，绝不静默给出错误边界。
     * 阶段 1（写 key）分帧让出，阶段 2（原生 sort）一次性，阶段 3（扫描落单）一次性。 */
    var BOUND_LIM = 67108864;   // 2^26，key 最大 2^52 仍在 Float64 精确整数范围内
    function computeBoundaryAsync(positions, triangles, tri, onProgress, onDone)
    {
        var nTri = triangles ? Math.floor(triangles.length / 3)
                             : Math.floor(positions.length / 9);
        if (tri > nTri) { tri = nTri; }

        /* 编码上限检查：顶点下标必须 < LIM，否则不同边会撞到同一个 key，
         * 边界统计静默出错（漏报/多报）。这里显式拒绝并回报 null，
         * 由调用方给用户明确提示，绝不返回错误结果。 */
        var maxVerts = positions ? Math.floor(positions.length / 3) : 0;
        if (maxVerts >= BOUND_LIM)
        {
            if (onDone)
            {
                onDone(null, '边界统计失败：顶点数 ' + maxVerts +
                    ' 超过上限 ' + BOUND_LIM + '（键编码空间不足）');
            }
            return;
        }

        var CHUNK = 200000;                        // 每帧 20 万面
        var keys = new Float64Array(tri * 3);      // 每面 3 条边
        var ne = 0, i = 0;

        function writeEdges()
        {
            var end = Math.min(tri, i + CHUNK);
            for (; i < end; i++)
            {
                var t3 = i * 3;
                var v0 = triangles ? triangles[t3] : t3;
                var v1 = triangles ? triangles[t3 + 1] : t3 + 1;
                var v2 = triangles ? triangles[t3 + 2] : t3 + 2;
                if (v0 === v1 || v1 === v2 || v2 === v0) { continue; }
                keys[ne++] = (v0 < v1 ? v0 * BOUND_LIM + v1 : v1 * BOUND_LIM + v0);
                keys[ne++] = (v1 < v2 ? v1 * BOUND_LIM + v2 : v2 * BOUND_LIM + v1);
                keys[ne++] = (v2 < v0 ? v2 * BOUND_LIM + v0 : v0 * BOUND_LIM + v2);
            }
            /* 写 key 占 0~0.7，排序 0.7~0.85，扫描 0.85~1 */
            if (onProgress) { onProgress(tri > 0 ? (i / tri) * 0.7 : 0.7); }
            if (i < tri)
            {
                global.setTimeout(writeEdges, 0);
                return;
            }
            global.setTimeout(sortAndExtract, 0);
        }

        function sortAndExtract()
        {
            if (onProgress) { onProgress(0.72); }
            var sorted = keys.subarray(0, ne);
            sorted.sort();                         // 原生 TypedArray 数值排序

            if (onProgress) { onProgress(0.88); }
            /* 扫描：相邻相等 = 内部边（出现 2 次），落单 = 边界边。
             * 正常流形网格每条边最多 2 面共享；>2 次的非流形边同样不输出。 */
            var bCount = 0;
            for (var k = 0; k < ne;)
            {
                var key = sorted[k];
                var j = k + 1;
                while (j < ne && sorted[j] === key) { j++; }
                if (j - k === 1) { bCount++; }
                k = j;
            }
            var boundary = new Uint32Array(bCount * 2);
            var bw = 0;
            for (var k2 = 0; k2 < ne;)
            {
                var key2 = sorted[k2];
                var j2 = k2 + 1;
                while (j2 < ne && sorted[j2] === key2) { j2++; }
                if (j2 - k2 === 1)
                {
                    boundary[bw++] = Math.floor(key2 / BOUND_LIM);
                    boundary[bw++] = key2 % BOUND_LIM;
                }
                k2 = j2;
            }
            if (onProgress) { onProgress(1); }
            if (onDone) { onDone({ boundary: boundary, boundaryEdges: bCount }); }
        }

        global.setTimeout(writeEdges, 0);
    }

    /* 超大网格分块：参考 three.js per-object 视锥剔除 + 3D Tiles boundingVolume。
     * 把面按质心分到固定 N³ 空间格，用计数排序重排索引；chunk AABB 按真实顶点
     * min/max 计算（含越格顶点），供 renderer 做视锥剔除，几何本身不做任何简化。 */

    /* 空间 tile：固定 N³ 网格，chunk 下标即 tile id，全量几何不分级。 */
    function buildSpaceChunks(ix, tri, opts)
    {
        opts = opts || {};
        if (!tri || !ix || !ix.verts || !ix.idx)
        {
            return { idx: ix && ix.idx, chunks: [], n: 1,
                     bbox: opts.bbox || { min: [0, 0, 0], max: [0, 0, 0] } };
        }
        var N = opts.N || (tri > 2000000 ? 4
              : (tri > 500000 ? 5
              : Math.max(3, Math.min(8, Math.round(Math.cbrt(tri / 4000)) || 3))));
        var mnx, mny, mnz, mxx, mxy, mxz;
        if (opts.bbox)
        {
            mnx = opts.bbox.min[0]; mny = opts.bbox.min[1]; mnz = opts.bbox.min[2];
            mxx = opts.bbox.max[0]; mxy = opts.bbox.max[1]; mxz = opts.bbox.max[2];
        }
        else
        {
            mnx = mny = mnz = Infinity; mxx = mxy = mxz = -Infinity;
            for (var i = 0; i < ix.vcount; i++)
            {
                var vx = ix.verts[i * 3], vy = ix.verts[i * 3 + 1], vz = ix.verts[i * 3 + 2];
                if (vx < mnx) { mnx = vx; } if (vx > mxx) { mxx = vx; }
                if (vy < mny) { mny = vy; } if (vy > mxy) { mxy = vy; }
                if (vz < mnz) { mnz = vz; } if (vz > mxz) { mxz = vz; }
            }
        }
        var sx = ((mxx - mnx) / N) || 1;
        var sy = ((mxy - mny) / N) || 1;
        var sz = ((mxz - mnz) / N) || 1;
        var cells = N * N * N;
        var counts = new Uint32Array(cells);

        for (var t = 0; t < tri; t++)
        {
            var o = t * 3;
            var a0 = ix.idx[o] * 3, a1 = ix.idx[o + 1] * 3, a2 = ix.idx[o + 2] * 3;
            var cx = (ix.verts[a0] + ix.verts[a1] + ix.verts[a2]) / 3;
            var cy = (ix.verts[a0 + 1] + ix.verts[a1 + 1] + ix.verts[a2 + 1]) / 3;
            var cz = (ix.verts[a0 + 2] + ix.verts[a1 + 2] + ix.verts[a2 + 2]) / 3;
            var gi = Math.min(N - 1, Math.max(0, Math.floor((cx - mnx) / sx)));
            var gj = Math.min(N - 1, Math.max(0, Math.floor((cy - mny) / sy)));
            var gk = Math.min(N - 1, Math.max(0, Math.floor((cz - mnz) / sz)));
            counts[(gi * N + gj) * N + gk]++;
        }

        var starts = new Uint32Array(cells);
        var total = 0;
        for (var c = 0; c < cells; c++) { starts[c] = total; total += counts[c]; }
        var newIdx = new Uint32Array(total * 3);
        var cursor = new Uint32Array(starts);
        var chunks = [];

        for (var ck = 0; ck < cells; ck++)
        {
            var ci = Math.floor(ck / (N * N));
            var rem = ck % (N * N);
            var cj = Math.floor(rem / N);
            var ckz = rem % N;
            var cmnx = mnx + ci * sx, cmny = mny + cj * sy, cmnz = mnz + ckz * sz;
            var cmxx = cmnx + sx, cmxy = cmny + sy, cmxz = cmnz + sz;
            var dx = cmxx - cmnx, dy = cmxy - cmny, dz = cmxz - cmnz;
            chunks.push({
                count: counts[ck] * 3, offset: starts[ck] * 12,
                mnx: cmnx, mny: cmny, mnz: cmnz,
                mxx: cmxx, mxy: cmxy, mxz: cmxz,
                diag: Math.sqrt(dx * dx + dy * dy + dz * dz)
            });
        }

        /* 每个 chunk 的真实 AABB 初值设为空；下面的重排循环按顶点 min/max 扩充。
         * 旧版直接用格边界当 AABB，但三角形按质心入格、顶点可越格，
         * 导致 AABB 偏小、视锥边缘的 chunk 被误剔除成片消失。 */
        for (var cInit = 0; cInit < cells; cInit++)
        {
            var ci0 = chunks[cInit];
            ci0.mnx = Infinity; ci0.mny = Infinity; ci0.mnz = Infinity;
            ci0.mxx = -Infinity; ci0.mxy = -Infinity; ci0.mxz = -Infinity;
        }
        for (var t2 = 0; t2 < tri; t2++)
        {
            var o2 = t2 * 3;
            var i0 = ix.idx[o2] * 3, i1 = ix.idx[o2 + 1] * 3, i2 = ix.idx[o2 + 2] * 3;
            var mx = (ix.verts[i0] + ix.verts[i1] + ix.verts[i2]) / 3;
            var my = (ix.verts[i0 + 1] + ix.verts[i1 + 1] + ix.verts[i2 + 1]) / 3;
            var mz = (ix.verts[i0 + 2] + ix.verts[i1 + 2] + ix.verts[i2 + 2]) / 3;
            var ii = Math.min(N - 1, Math.max(0, Math.floor((mx - mnx) / sx)));
            var jj = Math.min(N - 1, Math.max(0, Math.floor((my - mny) / sy)));
            var kk = Math.min(N - 1, Math.max(0, Math.floor((mz - mnz) / sz)));
            var key2 = (ii * N + jj) * N + kk;
            var w = cursor[key2] * 3;
            newIdx[w] = ix.idx[o2]; newIdx[w + 1] = ix.idx[o2 + 1]; newIdx[w + 2] = ix.idx[o2 + 2];
            cursor[key2]++;

            /* 用三个真实顶点扩充所在 chunk 的 AABB（含越格顶点） */
            var aabb = chunks[key2];
            var vx0 = ix.verts[i0], vy0 = ix.verts[i0 + 1], vz0 = ix.verts[i0 + 2];
            var vx1 = ix.verts[i1], vy1 = ix.verts[i1 + 1], vz1 = ix.verts[i1 + 2];
            var vx2 = ix.verts[i2], vy2 = ix.verts[i2 + 1], vz2 = ix.verts[i2 + 2];
            var tmnx = Math.min(vx0, vx1, vx2), tmny = Math.min(vy0, vy1, vy2), tmnz = Math.min(vz0, vz1, vz2);
            var tmxx = Math.max(vx0, vx1, vx2), tmxy = Math.max(vy0, vy1, vy2), tmxz = Math.max(vz0, vz1, vz2);
            if (tmnx < aabb.mnx) { aabb.mnx = tmnx; }
            if (tmny < aabb.mny) { aabb.mny = tmny; }
            if (tmnz < aabb.mnz) { aabb.mnz = tmnz; }
            if (tmxx > aabb.mxx) { aabb.mxx = tmxx; }
            if (tmxy > aabb.mxy) { aabb.mxy = tmxy; }
            if (tmxz > aabb.mxz) { aabb.mxz = tmxz; }
        }
        /* 空 chunk 保留格边界，避免 AABB 无效导致 aabbVisible 误判 */
        for (var cFin = 0; cFin < cells; cFin++)
        {
            var cf = chunks[cFin];
            if (!isFinite(cf.mnx))
            {
                var fi = Math.floor(cFin / (N * N));
                var frem = cFin % (N * N);
                var fj = Math.floor(frem / N);
                var fk = frem % N;
                cf.mnx = mnx + fi * sx; cf.mny = mny + fj * sy; cf.mnz = mnz + fk * sz;
                cf.mxx = cf.mnx + sx; cf.mxy = cf.mny + sy; cf.mxz = cf.mnz + sz;
            }
            var ddx = cf.mxx - cf.mnx, ddy = cf.mxy - cf.mny, ddz = cf.mxz - cf.mnz;
            cf.diag = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
        }
        return { idx: newIdx, chunks: chunks, n: N,
                 bbox: { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] } };
    }

    /* 全量几何层级：只返回一级 L0，顶点/索引/分块都是原始拓扑。
     * 不再做空间聚类简化（那会随机连顶点、产生错面/缝隙）；
     * 可见性由视锥剔除 + 近→远排序 + 遮挡剔除负责，绝不改变拓扑。 */
    function buildClusterLods(ix, tri, bbox, N, level0Chunks)
    {
        return [{
            verts: ix.verts, idx: ix.idx, vcount: ix.vcount, triCount: tri,
            chunks: level0Chunks, error: 0, ratio: 1
        }];
    }

    global.MV.topology = {
        computeTopoAsync: computeTopoAsync,
        computeBoundaryAsync: computeBoundaryAsync,
        buildSpaceChunks: buildSpaceChunks,
        buildClusterLods: buildClusterLods
    };

})(typeof self !== 'undefined' ? self : window);


/* ==================== Worker 专属：预处理 / 拾取网格 / 消息协议 ====================
 * 仅当在 Worker 中运行时注册（主线程加载 worker_io.js 时不执行）。
 * 由 worker_algo.js 同一手法保证 core.js 的 window IIFE 可用。
 */
if (typeof importScripts === 'function')
{
    self.window = self;
    var __QS = location.search || '';
    importScripts('core.js' + __QS, 'algo.js' + __QS);

    /* 分块/LOD 计算复用双环境共享的 MV.topology，Worker 与主线程口径一致。 */
    var buildSpaceChunks = self.MV.topology.buildSpaceChunks;
    var buildClusterLods = self.MV.topology.buildClusterLods;

    (function ()
    {
        'use strict';



        function analyzeMesh(positions)
        {
            var n = positions.length;
            var tri = Math.floor(n / 9);
            if (!tri) { return { vertCount: 0, bbox: null, uniqVerts: null, remap: null }; }

            var Q = 1e4;
            var seen = new Map();
            var uniq = new Float32Array(tri * 9);
            var remap = new Uint32Array(tri * 3);
            var m = 0;
            var mnx = Infinity, mny = Infinity, mnz = Infinity;
            var mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;

            for (var i = 0; i < tri * 9; i += 3)
            {
                var vi = i / 3;
                var x = positions[i], y = positions[i + 1], z = positions[i + 2];
                if (x < mnx) { mnx = x; }
                if (y < mny) { mny = y; }
                if (z < mnz) { mnz = z; }
                if (x > mxx) { mxx = x; }
                if (y > mxy) { mxy = y; }
                if (z > mxz) { mxz = z; }

                var kx = Math.round(x * Q), ky = Math.round(y * Q), kz = Math.round(z * Q);
                var key = (kx * 73856093) ^ (ky * 19349663) ^ (kz * 83492791);
                var hit = false, hitId = -1;
                var bucket = seen.get(key);
                if (bucket)
                {
                    for (var b = 0; b < bucket.length; b++)
                    {
                        var u = bucket[b];
                        /* 量化键相等即视为同一顶点（Q=1e4，0.1 μm 容差）。
                         * 分桶哈希只负责缩小比较范围，真正的判据必须是量化键，
                         * 否则相邻浮点值仍会被当成两个顶点，边界被高估。 */
                        var ukx = Math.round(uniq[u * 3] * Q);
                        var uky = Math.round(uniq[u * 3 + 1] * Q);
                        var ukz = Math.round(uniq[u * 3 + 2] * Q);
                        if (ukx === kx && uky === ky && ukz === kz)
                        {
                            hit = true; hitId = u;
                            break;
                        }
                    }
                    if (!hit) { bucket.push(m); }
                }
                else { seen.set(key, [m]); }

                if (!hit)
                {
                    uniq[m * 3] = x; uniq[m * 3 + 1] = y; uniq[m * 3 + 2] = z;
                    remap[vi] = m;
                    m++;
                }
                else { remap[vi] = hitId; }
            }
            return {
                vertCount: m,
                bbox: { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] },
                uniqVerts: uniq.slice(0, m * 3),
                remap: remap
            };
        }

        function buildIndexed(positions, weld, an)
        {
            var tri = Math.floor(positions.length / 9);
            if (!weld)
            {
                var flat = new Float32Array(tri * 9);
                flat.set(positions.subarray(0, tri * 9));
                var eidx = new Uint32Array(tri * 3);
                for (var ei = 0; ei < tri * 3; ei++) { eidx[ei] = ei; }
                return { verts: flat, idx: eidx, vcount: tri * 3 };
            }
            return { verts: an.uniqVerts, idx: an.remap, vcount: an.vertCount };
        }

        /* 拾取网格统一走 algo.js 的 CSR 实现，避免两套口径。 */
        function buildPickGrid(positions, indices, tri, N)
        {
            return self.MV.algoCore.buildPickGrid(positions, indices, tri, N);
        }

        self.onmessage = async function (ev)
        {
            var m = ev.data;

            /* 完整导入：解析 + 预处理一次做完，结果一次性 transfer 回主线程 */
            if (m.cmd === 'parse')
            {
                try
                {
                    var opts = m.opts || {};
                    var data = await self.MV.loaders.loadFile(m.file, opts,
                        function (frac, text)
                        {
                            self.postMessage({ id: m.id, cmd: 'progress',
                                frac: frac, text: text });
                        },
                        null);                       // 列确认走 needConfirm 两阶段

                    if (!data) { self.postMessage({ id: m.id, cmd: 'cancelled' }); return; }

                    /* 点云（无面片）不需要预处理，直接回传；
                     * 图像点化会带顶点色与多波段字节，一并 transfer，避免大数组复制。 */
                    if (data.kind !== 'mesh')
                    {
                        var ptTransfers = [];
                        var ptSeen = [];
                        function addPtTransfer(buf)
                        {
                            if (buf && ptSeen.indexOf(buf) < 0)
                            {
                                ptSeen.push(buf); ptTransfers.push(buf);
                            }
                        }
                        addPtTransfer(data.positions && data.positions.buffer);
                        addPtTransfer(data.colors && data.colors.buffer);
                        addPtTransfer(data.normals && data.normals.buffer);
                        addPtTransfer(data.tags && data.tags.buffer);
                        if (data.scalars)
                        {
                            for (var si = 0; si < data.scalars.length; si++)
                            {
                                addPtTransfer(data.scalars[si].values && data.scalars[si].values.buffer);
                                addPtTransfer(data.scalars[si].histBins && data.scalars[si].histBins.buffer);
                            }
                        }
                        if (data.image && data.image.bands)
                        {
                            for (var bi = 0; bi < data.image.bands.length; bi++)
                            {
                                addPtTransfer(data.image.bands[bi].values.buffer);
                            }
                        }
                        if (data.splat)
                        {
                            ['scales', 'rotations', 'opacities', 'sh'].forEach(function (key)
                            {
                                addPtTransfer(data.splat[key] && data.splat[key].buffer);
                            });
                        }
                        self.postMessage({ id: m.id, cmd: 'parsed', data: data }, ptTransfers);
                        return;
                    }

                    /* 网格：在 Worker 内接着做预处理，省一次主线程往返 */
                    var pos = data.positions;
                    var tri, an, ix, sc, badIdx = 0;
                    /* URL/拖放导入时主线程拿不到 format，这里按解析结果兜底：
                     * STL 必须焊接，否则 uniqVerts 与 remap 的顶点域不一致。 */
                    var weldSoup = !!m.weld || /^STL/i.test(data.format || '');

                    if (data.indexed && data.indices && data.vertCount)
                    {
                        /* OFF 等自带索引：顶点表 + 索引已经表达了拓扑，
                         * 不需要也不能按坐标焊接（会把硬边/接缝合并）。
                         * 直接用解析器的索引，面数用 data.count。 */
                        tri = data.count;
                        an = { vertCount: data.vertCount, bbox: data.bbox,
                               uniqVerts: pos, remap: data.indices };
                        ix = { verts: pos, idx: data.indices, vcount: data.vertCount };
                        /* 计数排序分块：620 万面也只做两趟线性扫描，不再因"分钟级重排"跳过 */
                        sc = buildSpaceChunks(ix, tri);
                        var maxId2 = data.vertCount - 1;
                        badIdx = 0;
                        for (var bi2 = 0; bi2 < sc.idx.length; bi2++)
                        {
                            if (sc.idx[bi2] >= maxId2 + 1) { badIdx++; }
                        }
                        data.preIdxOk = badIdx === 0;
                        data.preBadIdx = badIdx;
                    }
                    else
                    {
                        tri = Math.floor(pos.length / 9);
                        an = analyzeMesh(pos);
                        ix = buildIndexed(pos, weldSoup, an);
                        sc = buildSpaceChunks(ix, tri);
                        var maxId = ix.vcount - 1;
                        for (var bi = 0; bi < sc.idx.length; bi++)
                        {
                            if (sc.idx[bi] >= maxId + 1) { badIdx++; }
                        }
                        data.preIdxOk = badIdx === 0;
                        data.preBadIdx = badIdx;
                    }

                    /* 三个字段必须同源：vertCount 指向 ix.verts 的顶点数，
                     * 不能再用 an.vertCount（未焊接时它只描述候选唯一顶点表）。 */
                    data.vertCount = ix.vcount;
                    data.bbox = an.bbox;
                    /* 唯一顶点表字段：positions 保留解析器的原始 soup 语义（STL 导出保真），
                     * uniqVerts/remap 是焊接后唯一顶点 + 面索引（渲染/拓扑/导出共用）。
                     * 已废弃 preVerts/preIdx/preVcount 三个同值别名字段。 */
                    data.uniqVerts = ix.verts;
                    data.remap = ix.idx;
                    data.preChunks = sc.chunks;
                    data.preLods = buildClusterLods(ix, tri, sc.bbox, sc.n, sc.chunks);
                    data.preOrderedIdx = sc.idx;

                    /* 拓扑改为按需计算：默认只画面，导入时不构建 edges/boundary/faces，
                     * 省下 621 万面时约 213 MiB 常驻缓冲和一次千万级 Map 构建。 */

                    /* transfer 列表必须去重：indexed 焊接后 an.remap / ix.idx / sc.idx
                     * 可能是同一个 ArrayBuffer，重复 transfer 会抛 "duplicate" 错误。 */
                    var transfers = [];
                    var seenBuf = [];
                    function addTransfer(buf)
                    {
                        if (buf && seenBuf.indexOf(buf) < 0)
                        {
                            seenBuf.push(buf); transfers.push(buf);
                        }
                    }
                    addTransfer(pos.buffer);
                    addTransfer(an.uniqVerts && an.uniqVerts.buffer);
                    addTransfer(an.remap && an.remap.buffer);
                    addTransfer(ix.idx && ix.idx.buffer);
                    addTransfer(sc.idx && sc.idx.buffer);
                    for (var lodi = 0; lodi < data.preLods.length; lodi++)
                    {
                        var lv = data.preLods[lodi];
                        addTransfer(lv.verts && lv.verts.buffer);
                        addTransfer(lv.idx && lv.idx.buffer);
                    }
                    self.postMessage({ id: m.id, cmd: 'parsed', data: data }, transfers);
                }
                catch (e)
                {
                    self.postMessage({ id: m.id, cmd: 'error', message: String(e && e.message || e) });
                }
                return;
            }

            /* 点云法向计算：k 近邻协方差最小特征向量，分帧回进度 */
            if (m.cmd === 'pointNormals')
            {
                var fn = self.MV.icp && self.MV.icp.computePointNormals;
                if (!fn || !m.positions)
                {
                    self.postMessage({ id: m.id, cmd: 'error', message: '法向计算不可用' });
                    return;
                }
                var opts = m.opts || {};
                opts.onProgress = function (frac)
                {
                    self.postMessage({ id: m.id, cmd: 'progress',
                        frac: frac, text: '法向计算 ' + Math.round(frac * 100) + '%' });
                };
                var nrm = fn(m.positions, m.count || 0, opts);
                self.postMessage({ id: m.id, cmd: 'pointNormals', normals: nrm },
                    [nrm.buffer]);
                return;
            }

            /* 拾取网格命令：与导入预处理共用同一 Worker，不额外开线程 */
            if (m.cmd === 'pickgrid')
            {
                var pg = buildPickGrid(m.verts || m.positions, m.idx || null, m.triCount, m.N);
                self.postMessage({ id: m.id, cmd: 'pickgrid', grid: pg });
                return;
            }

            var pos = m.positions;
            var tri = Math.floor(pos.length / 9);
            var weld = !!m.weld;

            var an = analyzeMesh(pos);
            var ix = buildIndexed(pos, weld, an);
            var sc = buildSpaceChunks(ix, tri);

            /* 索引越界自检 */
            var maxId = ix.vcount - 1;
            var badIdx = 0;
            for (var i = 0; i < sc.idx.length; i++)
            {
                if (sc.idx[i] >= maxId + 1) { badIdx++; }
            }

            var outBufs = [], seenOut = [];
            function addOut(buf)
            {
                if (buf && seenOut.indexOf(buf) < 0) { seenOut.push(buf); outBufs.push(buf); }
            }
            var lods = buildClusterLods(ix, tri, sc.bbox, sc.n, sc.chunks);
            addOut(an.uniqVerts.buffer); addOut(an.remap.buffer);
            addOut(ix.verts.buffer); addOut(ix.idx.buffer); addOut(sc.idx.buffer);
            for (var li2 = 0; li2 < lods.length; li2++)
            {
                addOut(lods[li2].verts && lods[li2].verts.buffer);
                addOut(lods[li2].idx && lods[li2].idx.buffer);
            }
            self.postMessage({
                id: m.id,
                uniqVerts: an.uniqVerts, remap: an.remap,
                vertCount: an.vertCount, bbox: an.bbox,
                verts: ix.verts, idx: ix.idx, vcount: ix.vcount,
                chunks: sc.chunks, lods: lods, orderedIdx: sc.idx,
                idxOk: badIdx === 0, badIdx: badIdx
            }, outBufs);
        };
    })();
}
