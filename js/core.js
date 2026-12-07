/* [L1·基础] core.js — 数学 / 相机 / KD 树
 * 依赖：无
 * 禁止：DOM / GL / MV.ui / MV.app
 * 导出：MV.math（Vec3 / Mat4 / Quat / BBox / OrbitCamera）
 */
(function (global)
{
    'use strict';

    global.MV = global.MV || {};

    /* ==================== 数学与相机（原 math3d.js） ==================== */

    var Vec3 = {
        create: function (x, y, z) { return [x || 0, y || 0, z || 0]; },
        sub: function (a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; },
        add: function (a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; },
        scale: function (a, s) { return [a[0] * s, a[1] * s, a[2] * s]; },
        dot: function (a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; },
        cross: function (a, b)
        {
            return [
                a[1] * b[2] - a[2] * b[1],
                a[2] * b[0] - a[0] * b[2],
                a[0] * b[1] - a[1] * b[0]
            ];
        },
        length: function (a) { return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]); },
        normalize: function (a)
        {
            var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
            if (l < 1e-12)
            {
                return [0, 0, 0];
            }
            return [a[0] / l, a[1] / l, a[2] / l];
        }
    };

    var Mat4 = {
        create: function ()
        {
            var m = new Float32Array(16);
            m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
            return m;
        },

        identity: function (out)
        {
            out[0] = 1; out[1] = 0; out[2] = 0; out[3] = 0;
            out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0;
            out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
            out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 1;
            return out;
        },

        // out = a * b
        multiply: function (out, a, b)
        {
            var a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
            var a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
            var a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
            var a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];

            for (var i = 0; i < 4; i++)
            {
                var b0 = b[i * 4], b1 = b[i * 4 + 1], b2 = b[i * 4 + 2], b3 = b[i * 4 + 3];
                out[i * 4] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
                out[i * 4 + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
                out[i * 4 + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
                out[i * 4 + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
            }
            return out;
        },

        perspective: function (out, fovy, aspect, near, far)
        {
            var f = 1.0 / Math.tan(fovy * 0.5);
            var nf = 1.0 / (near - far);

            out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0;
            out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
            out[8] = 0; out[9] = 0; out[10] = (far + near) * nf; out[11] = -1;
            out[12] = 0; out[13] = 0; out[14] = 2 * far * near * nf; out[15] = 0;
            return out;
        },

        ortho: function (out, left, right, bottom, top, near, far)
        {
            var lr = 1.0 / (right - left);
            var bt = 1.0 / (top - bottom);
            var nf = 1.0 / (near - far);

            out[0] = 2 * lr; out[1] = 0; out[2] = 0; out[3] = 0;
            out[4] = 0; out[5] = 2 * bt; out[6] = 0; out[7] = 0;
            out[8] = 0; out[9] = 0; out[10] = 2 * nf; out[11] = 0;
            out[12] = -(right + left) * lr;
            out[13] = -(top + bottom) * bt;
            out[14] = (far + near) * nf;
            out[15] = 1;
            return out;
        },

        lookAt: function (out, eye, center, up)
        {
            var z = Vec3.normalize(Vec3.sub(eye, center));
            var x = Vec3.normalize(Vec3.cross(up, z));
            var y = Vec3.cross(z, x);

            out[0] = x[0]; out[1] = y[0]; out[2] = z[0]; out[3] = 0;
            out[4] = x[1]; out[5] = y[1]; out[6] = z[1]; out[7] = 0;
            out[8] = x[2]; out[9] = y[2]; out[10] = z[2]; out[11] = 0;
            out[12] = -Vec3.dot(x, eye);
            out[13] = -Vec3.dot(y, eye);
            out[14] = -Vec3.dot(z, eye);
            out[15] = 1;
            return out;
        }
    };

    /* ---------------- 包围盒 ---------------- */
    var BBox = {
        empty: function ()
        {
            return {
                min: [Infinity, Infinity, Infinity],
                max: [-Infinity, -Infinity, -Infinity]
            };
        },

        valid: function (b)
        {
            // 以前直接读 b.min，传入 null / undefined 会抛 TypeError，
            // 而渲染循环每帧都会调到它 —— 一处 bbox 缺失就会让整帧渲染失败、
            // 画面停在上一帧不再更新（表现为"数据不显示了"）。
            return !!(b && b.min && b.max &&
                      isFinite(b.min[0]) && isFinite(b.max[0]));
        },

        merge: function (a, b)
        {
            if (!BBox.valid(b))
            {
                return a;
            }
            for (var i = 0; i < 3; i++)
            {
                if (b.min[i] < a.min[i]) { a.min[i] = b.min[i]; }
                if (b.max[i] > a.max[i]) { a.max[i] = b.max[i]; }
            }
            return a;
        },

        center: function (b)
        {
            return [(b.min[0] + b.max[0]) * 0.5, (b.min[1] + b.max[1]) * 0.5, (b.min[2] + b.max[2]) * 0.5];
        },

        size: function (b)
        {
            return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
        },

        radius: function (b)
        {
            var s = BBox.size(b);
            return 0.5 * Math.sqrt(s[0] * s[0] + s[1] * s[1] + s[2] * s[2]);
        }
    };

    /* ---------------- 四元数（轨迹球旋转用） ---------------- */
    var Quat = {
        identity: function () { return [0, 0, 0, 1]; },

        fromAxisAngle: function (axis, ang)
        {
            var h = ang * 0.5;
            var s = Math.sin(h);
            var l = Math.sqrt(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]);
            if (!(l > 1e-12))
            {
                return [0, 0, 0, 1];
            }
            return [axis[0] / l * s, axis[1] / l * s, axis[2] / l * s, Math.cos(h)];
        },

        mul: function (a, b)
        {
            return [
                a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
                a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
                a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
                a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
            ];
        },

        normalize: function (q)
        {
            var l = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
            if (!(l > 1e-12))
            {
                return [0, 0, 0, 1];
            }
            return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
        },

        conjugate: function (q)
        {
            return [-q[0], -q[1], -q[2], q[3]];
        },

        rotate: function (q, v)
        {
            var x = q[0], y = q[1], z = q[2], w = q[3];
            var tx = 2 * (y * v[2] - z * v[1]);
            var ty = 2 * (z * v[0] - x * v[2]);
            var tz = 2 * (x * v[1] - y * v[0]);
            return [
                v[0] + w * tx + (y * tz - z * ty),
                v[1] + w * ty + (z * tx - x * tz),
                v[2] + w * tz + (x * ty - y * tx)
            ];
        },

        /* 由正交基（右 / 上 / 后）构造四元数：相机本地轴 → 世界 */
        fromBasis: function (r, u, b)
        {
            var m00 = r[0], m01 = u[0], m02 = b[0];
            var m10 = r[1], m11 = u[1], m12 = b[1];
            var m20 = r[2], m21 = u[2], m22 = b[2];
            var tr = m00 + m11 + m22;
            var q;

            if (tr > 0)
            {
                var s0 = Math.sqrt(tr + 1) * 2;
                q = [(m21 - m12) / s0, (m02 - m20) / s0, (m10 - m01) / s0, 0.25 * s0];
            }
            else if (m00 > m11 && m00 > m22)
            {
                var s1 = Math.sqrt(1 + m00 - m11 - m22) * 2;
                q = [0.25 * s1, (m01 + m10) / s1, (m02 + m20) / s1, (m21 - m12) / s1];
            }
            else if (m11 > m22)
            {
                var s2 = Math.sqrt(1 + m11 - m00 - m22) * 2;
                q = [(m01 + m10) / s2, 0.25 * s2, (m12 + m21) / s2, (m02 - m20) / s2];
            }
            else
            {
                var s3 = Math.sqrt(1 + m22 - m00 - m11) * 2;
                q = [(m02 + m20) / s3, (m12 + m21) / s3, 0.25 * s3, (m10 - m01) / s3];
            }
            return Quat.normalize(q);
        }
    };

    /* ---------------- 轨道相机（轨迹球：无极旋转，无俯仰限制） ---------------- */
    function OrbitCamera()
    {
        this.target = [0, 0, 0];
        this.distance = 500;
        this.fov = 45 * Math.PI / 180;
        this.projection = 'ortho';             // 'perspective' | 'ortho'，默认正交便于尺寸对照
        this.orthoScale = 250;                 // 正交半高（世界单位）
        this.minDistance = 1e-3;
        this.maxDistance = 1e9;
        this.q = Quat.identity();               // 相机本地 → 世界
        this.setOrientation(-Math.PI * 0.25, 0.55);
    }

    /* 用 yaw/pitch（Z 向上）重建朝向，滚转归零 */
    OrbitCamera.prototype.setOrientation = function (yaw, pitch)
    {
        var lim = Math.PI * 0.5 - 0.002;
        if (pitch > lim) { pitch = lim; }
        if (pitch < -lim) { pitch = -lim; }

        var cp = Math.cos(pitch);
        var sp = Math.sin(pitch);
        var back = [cp * Math.cos(yaw), cp * Math.sin(yaw), sp];   // target → eye
        var fwd = [-back[0], -back[1], -back[2]];

        var right = Vec3.cross(fwd, [0, 0, 1]);
        if (Math.sqrt(right[0] * right[0] + right[1] * right[1] + right[2] * right[2]) < 1e-6)
        {
            right = [1, 0, 0];
        }
        right = Vec3.normalize(right);
        var up = Vec3.cross(right, fwd);

        this.q = Quat.fromBasis(right, up, back);
    };

    /* yaw / pitch 作为派生属性保留（URL 参数、视角立方体、状态栏仍可用） */
    Object.defineProperty(OrbitCamera.prototype, 'yaw', {
        get: function ()
        {
            var b = Quat.rotate(this.q, [0, 0, 1]);
            return Math.atan2(b[1], b[0]);
        },
        set: function (v) { this.setOrientation(v, this.pitch); }
    });

    Object.defineProperty(OrbitCamera.prototype, 'pitch', {
        get: function ()
        {
            var b = Quat.rotate(this.q, [0, 0, 1]);
            return Math.asin(Math.max(-1, Math.min(1, b[2])));
        },
        set: function (v) { this.setOrientation(this.yaw, v); }
    });

    /* 清除滚转：保持当前朝向的水平角/俯仰角，把滚转归零 */
    OrbitCamera.prototype.level = function ()
    {
        this.setOrientation(this.yaw, this.pitch);
    };

    OrbitCamera.prototype.getPosition = function ()
    {
        var b = Quat.rotate(this.q, [0, 0, 1]);
        return [
            this.target[0] + this.distance * b[0],
            this.target[1] + this.distance * b[1],
            this.target[2] + this.distance * b[2]
        ];
    };

    OrbitCamera.prototype.basis = function ()
    {
        var back = Quat.rotate(this.q, [0, 0, 1]);
        return {
            forward: [-back[0], -back[1], -back[2]],
            right: Quat.rotate(this.q, [1, 0, 0]),
            up: Quat.rotate(this.q, [0, 1, 0]),
            eye: this.getPosition()
        };
    };

    /* 屏幕 NDC → 世界射线；正交与透视共用同一入口 */
    OrbitCamera.prototype.screenRay = function (ndcX, ndcY, aspect)
    {
        var b = this.basis();
        if (this.projection === 'ortho')
        {
            var h = Math.max(this.orthoScale, 1e-6);
            var w = h * Math.max(aspect, 1e-6);
            return {
                origin: [
                    b.eye[0] + b.right[0] * ndcX * w + b.up[0] * ndcY * h,
                    b.eye[1] + b.right[1] * ndcX * w + b.up[1] * ndcY * h,
                    b.eye[2] + b.right[2] * ndcX * w + b.up[2] * ndcY * h
                ],
                dir: b.forward.slice()
            };
        }
        var tanY = Math.tan(this.fov * 0.5);
        var tanX = tanY * Math.max(aspect, 1e-6);
        return {
            origin: b.eye.slice(),
            dir: Vec3.normalize([
                b.forward[0] + b.right[0] * ndcX * tanX + b.up[0] * ndcY * tanY,
                b.forward[1] + b.right[1] * ndcX * tanX + b.up[1] * ndcY * tanY,
                b.forward[2] + b.right[2] * ndcX * tanX + b.up[2] * ndcY * tanY
            ])
        };
    };

    /* 屏幕 NDC → 过 target 且垂直于视线的平面上的点（无拾取时的缩放/旋转焦点） */
    OrbitCamera.prototype.screenFocus = function (ndcX, ndcY, aspect)
    {
        var ray = this.screenRay(ndcX, ndcY, aspect);
        var b = this.basis();
        var den = Vec3.dot(ray.dir, b.forward);
        if (Math.abs(den) < 1e-6)
        {
            return this.target.slice();
        }
        var t = Vec3.dot(Vec3.sub(this.target, ray.origin), b.forward) / den;
        return [
            ray.origin[0] + ray.dir[0] * t,
            ray.origin[1] + ray.dir[1] * t,
            ray.origin[2] + ray.dir[2] * t
        ];
    };

    OrbitCamera.prototype.viewMatrix = function (out)
    {
        var b = this.basis();
        return Mat4.lookAt(out, b.eye, this.target, b.up);
    };

    OrbitCamera.prototype.projMatrix = function (out, aspect)
    {
        var near = Math.max(this.distance * 0.002, 1e-4);
        var far = this.distance * 60 + 1e6 * 0.0 + 1e5;
        far = Math.max(far, near * 1000);
        if (this.projection === 'ortho')
        {
            var h = Math.max(this.orthoScale, 1e-6);
            var w = h * Math.max(aspect, 1e-6);
            return Mat4.ortho(out, -w, w, -h, h, near, far);
        }
        return Mat4.perspective(out, this.fov, aspect, near, far);
    };

    /* 无极旋转：绕“相机本地轴”累积四元数 —— 没有俯仰限制，也没有极点/翻转 */
    OrbitCamera.prototype.orbit = function (dxPix, dyPix)
    {
        var sens = 0.0075;
        if (dxPix)
        {
            this.q = Quat.normalize(Quat.mul(this.q,
                Quat.fromAxisAngle([0, 1, 0], -dxPix * sens)));
        }
        if (dyPix)
        {
            this.q = Quat.normalize(Quat.mul(this.q,
                Quat.fromAxisAngle([1, 0, 0], -dyPix * sens)));
        }
    };

    /* 绕任意世界点旋转：先按本地轴改朝向，再让 target 跟着绕同一 pivot 转，
     * 这样鼠标下的点在拖动过程中始终停在原地。 */
    OrbitCamera.prototype.orbitAround = function (dxPix, dyPix, pivot)
    {
        var q0 = this.q.slice();
        this.orbit(dxPix, dyPix);
        if (!pivot)
        {
            return;
        }
        var dq = Quat.mul(this.q, Quat.conjugate(q0));
        var rel = Vec3.sub(this.target, pivot);
        var rot = Quat.rotate(dq, rel);
        this.target = [
            pivot[0] + rot[0],
            pivot[1] + rot[1],
            pivot[2] + rot[2]
        ];
    };

    OrbitCamera.prototype.pan = function (dxPix, dyPix, viewportH)
    {
        var b = this.basis();
        var wpp = this.projection === 'ortho'
            ? (2 * this.orthoScale / Math.max(viewportH, 1))
            : (2 * this.distance * Math.tan(this.fov * 0.5) / Math.max(viewportH, 1));
        this.target[0] += (-b.right[0] * dxPix + b.up[0] * dyPix) * wpp;
        this.target[1] += (-b.right[1] * dxPix + b.up[1] * dyPix) * wpp;
        this.target[2] += (-b.right[2] * dxPix + b.up[2] * dyPix) * wpp;
    };

    OrbitCamera.prototype.zoom = function (deltaPix)
    {
        var k = Math.exp(deltaPix * 0.0015);
        if (this.projection === 'ortho')
        {
            this.orthoScale *= k;
            var r = this.orthoScaleR || 1;
            if (this.orthoScale < r * 1e-5) { this.orthoScale = r * 1e-5; }
            if (this.orthoScale > r * 1e5) { this.orthoScale = r * 1e5; }
            return;
        }
        this.distance *= k;
        if (this.distance < this.minDistance) { this.distance = this.minDistance; }
        if (this.distance > this.maxDistance) { this.distance = this.maxDistance; }
    };

    /* 朝屏幕位置缩放：缩放前后同一 NDC 对应的焦点保持不动 */
    OrbitCamera.prototype.zoomAt = function (deltaPix, ndcX, ndcY, aspect)
    {
        var before = this.screenFocus(ndcX, ndcY, aspect);
        this.zoom(deltaPix);
        var after = this.screenFocus(ndcX, ndcY, aspect);
        this.target[0] += before[0] - after[0];
        this.target[1] += before[1] - after[1];
        this.target[2] += before[2] - after[2];
    };

    /* 取景：按包围盒在相机「右 / 上」方向上的**投影范围**算距离。
     *
     * 旧写法 distance = R / sin(fov/2) * 1.25 有两处多余留白：
     *   1) R 是「半个对角线」。扁长模型的实际屏幕范围远小于它 ——
     *      水平方向的跨度吃满，垂直方向就空着；
     *   2) 固定 1.25 的边距再吃掉 25%。
     *
     * 现在把 8 个角点投到相机的 right / up / forward 三个轴上，取真实半宽、
     * 半高，分别按水平与垂直视场角求所需距离、取大者，再乘一点呼吸余量。
     *
     *   aspect：视口宽高比（w/h），默认 1（正方形，偏保守）
     *   margin：额外留白系数，默认 1.04
     */
    OrbitCamera.prototype.fit = function (bbox, aspect, margin)
    {
        if (!BBox.valid(bbox))
        {
            return;
        }

        var c = BBox.center(bbox);
        this.target = [c[0], c[1], c[2]];

        var asp = (aspect > 0) ? aspect : 1;
        var m = (margin > 0) ? margin : 1.04;

        var b = this.basis();
        var R = b.right, U = b.up, F = b.forward;

        var tanY = Math.tan(this.fov * 0.5);
        var tanX = tanY * asp;

        /* 逐角点解约束，而不是「max(深度) + max(横向)/tan」。
         *
         * 一个角点在相机坐标系里是 (r_i, u_i, f_i)，它在距离 d 处的投影落在
         * 视锥内的条件是：
         *      |u_i| / (d - f_i) <= tanY      →  d >= f_i + |u_i| / tanY
         * 水平方向同理。对 8 个角点取最大即可。
         *
         * 之前写成 max(f_i) + max(|u_i|) / tanY —— 把「最深的角」和「最偏的角」
         * 当成同一个点，扁平模型斜着看时深度项被无谓地放大：
         * 实测 800×90×210 的点云相机被推到 961，画面只占 55%×67%。
         * 精确约束后距离明显收紧，留白只剩 margin。 */
        var dist = 0;
        var orthoHalf = 0;
        for (var i = 0; i < 8; i++)
        {
            var dx = ((i & 1) ? bbox.max[0] : bbox.min[0]) - c[0];
            var dy = ((i & 2) ? bbox.max[1] : bbox.min[1]) - c[1];
            var dz = ((i & 4) ? bbox.max[2] : bbox.min[2]) - c[2];

            var pr = dx * R[0] + dy * R[1] + dz * R[2];
            var pu = dx * U[0] + dy * U[1] + dz * U[2];
            var pf = dx * F[0] + dy * F[1] + dz * F[2];

            var needV = pf + Math.abs(pu) / tanY;
            var needH = pf + Math.abs(pr) / tanX;

            var oh = Math.max(Math.abs(pu), Math.abs(pr) / asp);
            if (oh > orthoHalf) { orthoHalf = oh; }

            if (needV > dist) { dist = needV; }
            if (needH > dist) { dist = needH; }
        }

        /* 自校正：解析式再对，也可能因为 fov / 视口比例的细微出入差几个百分点。
         * 这里直接按角点的实际 NDC 迭代缩放距离，把「最外那个角」钉在
         * 1/margin 的位置 —— 无论模型形状、视角，最终占比都是稳定的。 */
        var target = 1 / m;
        for (var it = 0; it < 4; it++)
        {
            var mxN = 0;
            for (var k = 0; k < 8; k++)
            {
                var ex = ((k & 1) ? bbox.max[0] : bbox.min[0]) - c[0];
                var ey = ((k & 2) ? bbox.max[1] : bbox.min[1]) - c[1];
                var ez = ((k & 4) ? bbox.max[2] : bbox.min[2]) - c[2];

                var dep = dist - (ex * F[0] + ey * F[1] + ez * F[2]);
                if (dep < 1e-6) { mxN = 1e9; break; }

                var nx = Math.abs(ex * R[0] + ey * R[1] + ez * R[2]) / (dep * tanX);
                var ny = Math.abs(ex * U[0] + ey * U[1] + ez * U[2]) / (dep * tanY);
                if (nx > mxN) { mxN = nx; }
                if (ny > mxN) { mxN = ny; }
            }

            if (!(mxN > 1e-6) || !isFinite(mxN)) { break; }
            var scale = mxN / target;
            if (Math.abs(scale - 1) < 0.005) { break; }
            dist *= scale;
        }

        var r = BBox.radius(bbox);
        if (!(r > 1e-6)) { r = 1; }
        if (!(dist > r * 1e-3)) { dist = r * 2.5; }   // 退化包围盒（点/线）兜底

        this.distance = dist;
        this.minDistance = r * 1e-4;
        this.maxDistance = r * 1e4;
        this.orthoScaleR = r;
        this.orthoScale = Math.max(orthoHalf * m, r * 1e-3);
    };

    OrbitCamera.prototype.copyFrom = function (other)
    {
        this.target = [other.target[0], other.target[1], other.target[2]];
        this.distance = other.distance;
        this.q = [other.q[0], other.q[1], other.q[2], other.q[3]];
        this.fov = other.fov;
        this.projection = other.projection || 'perspective';
        this.orthoScale = other.orthoScale || 250;
        this.orthoScaleR = other.orthoScaleR || 1;
        this.minDistance = other.minDistance;
        this.maxDistance = other.maxDistance;
    };

    global.MV.math = {
        Vec3: Vec3,
        Quat: Quat,
        Mat4: Mat4,
        BBox: BBox,
        OrbitCamera: OrbitCamera
    };



})(window);


/* ==================== KD 树：最近邻 / 半径查询（原 js/kdtree.js） ==================== */

/* KD-tree：三维点集的最近邻 / 半径 / 环形查询
 *
 * 为 ICP 配准与 4PCS 点对提取提供查找。设计上刻意避开对象与闭包：
 *   - 点数据只引用不拷贝，索引用 Int32Array 存
 *   - 节点用多个平行类型化数组（dim / split / left / right / start / count）
 *   - 查询状态放在模块级变量，避免每次调用创建闭包
 *
 * 构建 O(n log n)，单次最近邻平均 O(log n)。
 *
 * 实测（19 万点点云、12 万次查询，Chrome）：
 *   近场（查询点贴着表面）    0.75 µs/次
 *   远场（整体偏 60mm）       7.3  µs/次  ← 剪枝失效，见 nearestIndex 的 maxDist
 *   远场 + maxDist=5mm        0.28 µs/次
 * 也就是说，**查询代价由"上界有多紧"决定，而不是由树有多大决定**。
 */
(function (global)
{
    'use strict';

    global.MV = global.MV || {};

    var LEAF = 8;                 // 叶子最多容纳的点数

    function build(positions, count)
    {
        var n = count || Math.floor(positions.length / 3);
        if (!positions || n <= 0)
        {
            return null;
        }

        var pts = positions;
        var idx = new Int32Array(n);
        for (var i = 0; i < n; i++) { idx[i] = i; }

        // 完全平衡时叶子数可达 2^ceil(log2(n/LEAF))，节点数约为叶子的两倍，
        // 最坏接近 4n/LEAF；预留裕量避免越界（Int8Array 越界赋值是静默失败的）
        var maxNodes = Math.ceil(4 * n / LEAF) + 64;
        var nodeDim = new Int8Array(maxNodes);
        var nodeSplit = new Float32Array(maxNodes);
        var nodeLeft = new Int32Array(maxNodes);
        var nodeRight = new Int32Array(maxNodes);
        var nodeStart = new Int32Array(maxNodes);
        var nodeCount = new Int32Array(maxNodes);
        var nn = 0;

        function valOf(pi, dim)
        {
            return pts[pi * 3 + dim];
        }

        function swap(a, b)
        {
            var t = idx[a];
            idx[a] = idx[b];
            idx[b] = t;
        }

        /* 部分排序：让 idx[k] 落在排序后应在的位置（其左侧都不大于它，右侧都不小于它） */
        function nthElement(lo, hi, k, dim)
        {
            var i = lo;
            var j = hi - 1;

            while (i < j)
            {
                // 三数取中选 pivot，避免有序数据退化
                var m = (i + j) >> 1;
                var va = valOf(idx[i], dim);
                var vb = valOf(idx[m], dim);
                var vc = valOf(idx[j], dim);
                var pivot;
                if ((va <= vb && vb <= vc) || (vc <= vb && vb <= va)) { pivot = vb; }
                else if ((vb <= va && va <= vc) || (vc <= va && va <= vb)) { pivot = va; }
                else { pivot = vc; }

                var l = i;
                var r = j;
                while (l <= r)
                {
                    while (valOf(idx[l], dim) < pivot) { l++; }
                    while (valOf(idx[r], dim) > pivot) { r--; }
                    if (l <= r) { swap(l, r); l++; r--; }
                }

                if (k <= r) { j = r; }
                else if (k >= l) { i = l; }
                else { break; }
            }
        }

        function buildNode(lo, hi, depth)
        {
            var node = nn++;

            // 容量保护：剩余空间不足 3 个节点时强制收成叶子，绝不允许越界
            if (hi - lo <= LEAF || node + 2 >= maxNodes)
            {
                nodeDim[node] = -1;
                nodeStart[node] = lo;
                nodeCount[node] = hi - lo;
                return node;
            }

            // 按深度轮换分隔轴：坐标轴数量为 3，轮换足以避免单一轴反复切分
            var dim = depth % 3;
            var mid = (lo + hi) >> 1;

            nthElement(lo, hi, mid, dim);

            nodeDim[node] = dim;
            nodeSplit[node] = valOf(idx[mid], dim);
            nodeLeft[node] = buildNode(lo, mid, depth + 1);
            nodeRight[node] = buildNode(mid, hi, depth + 1);
            return node;
        }

        buildNode(0, n, 0);

        /* ---------------- 查询状态（模块级，避免闭包分配） ---------------- */

        var qx = 0, qy = 0, qz = 0;
        var bestIdx = -1, bestD2 = Infinity;
        var rad2 = 0;
        var minRad2 = 0;      // 环形查询的下界（平方）；0 表示不设下界
        var radOut = [];

        function nearestRec(node)
        {
            var d = nodeDim[node];

            if (d < 0)
            {
                var s = nodeStart[node];
                var e = s + nodeCount[node];
                for (var i = s; i < e; i++)
                {
                    var pi = idx[i];
                    var p = pi * 3;
                    var dx = pts[p] - qx;
                    var dy = pts[p + 1] - qy;
                    var dz = pts[p + 2] - qz;
                    var d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 < bestD2)
                    {
                        bestD2 = d2;
                        bestIdx = pi;
                    }
                }
                return;
            }

            var sv = nodeSplit[node];
            var diff = (d === 0 ? qx : (d === 1 ? qy : qz)) - sv;
            var L = nodeLeft[node];
            var R = nodeRight[node];

            if (diff < 0)
            {
                nearestRec(L);
                if (diff * diff < bestD2) { nearestRec(R); }
            }
            else
            {
                nearestRec(R);
                if (diff * diff < bestD2) { nearestRec(L); }
            }
        }

        function radiusRec(node)
        {
            var d = nodeDim[node];

            if (d < 0)
            {
                var s = nodeStart[node];
                var e = s + nodeCount[node];
                for (var i = s; i < e; i++)
                {
                    var pi = idx[i];
                    var p = pi * 3;
                    var dx = pts[p] - qx;
                    var dy = pts[p + 1] - qy;
                    var dz = pts[p + 2] - qz;
                    var dd2 = dx * dx + dy * dy + dz * dz;
                    if (dd2 <= rad2 && dd2 >= minRad2)
                    {
                        radOut.push(pi);
                    }
                }
                return;
            }

            var sv = nodeSplit[node];
            var diff = (d === 0 ? qx : (d === 1 ? qy : qz)) - sv;
            var L = nodeLeft[node];
            var R = nodeRight[node];

            if (diff < 0)
            {
                radiusRec(L);
                if (diff * diff <= rad2) { radiusRec(R); }
            }
            else
            {
                radiusRec(R);
                if (diff * diff <= rad2) { radiusRec(L); }
            }
        }

        return {
            /* 点数 */
            size: n,

            /* 返回 { index, dist2 }，点集为空时返回 null
             *
             * maxDist 可选：只关心这个距离以内的最近点，超了就当没有。
             * 这不只是"过滤结果"，更是把初值 bestD2 直接设成上界 ——
             * 剪枝条件 diff² < bestD2 从一开始就紧，位姿差、查询点远离
             * 点云时不必把整棵树翻到底。实测（19 万点树、12 万次查询）：
             * ICP 首轮位姿被拉歪时单轮 4.1s → 0.5s，收敛后 0.82s → 0.2s。 */
            nearest: function (x, y, z, maxDist)
            {
                qx = x; qy = y; qz = z;
                bestIdx = -1;
                bestD2 = (maxDist > 0) ? maxDist * maxDist : Infinity;
                nearestRec(0);
                return bestIdx >= 0 ? { index: bestIdx, dist2: bestD2 } : null;
            },

            /* 只返回索引，未命中返回 -1（ICP 热路径用，省去对象分配）。
             * 传了 maxDist 时，"最近点也超出 maxDist" 同样返回 -1。 */
            nearestIndex: function (x, y, z, maxDist)
            {
                qx = x; qy = y; qz = z;
                bestIdx = -1;
                bestD2 = (maxDist > 0) ? maxDist * maxDist : Infinity;
                nearestRec(0);
                return bestIdx;
            },

            /* 树的实际节点数，便于诊断容量是否够 */
            nodeCount: function () { return nn; },

            /* 半径内所有点索引（含边界） */
            /* rMin 可选：给了就只返回 [rMin, r] 之间的点（环形查询）。
             * 4PCS 找"与源点对等距"的目标点时必须要下界，
             * 否则返回的近处点会把上层过滤全部挡掉。 */
            radius: function (x, y, z, r, rMin)
            {
                qx = x; qy = y; qz = z;
                rad2 = r * r;
                minRad2 = (rMin && rMin > 0) ? rMin * rMin : 0;
                radOut = [];
                radiusRec(0);
                return radOut;
            },

            /* 构建信息，便于诊断 */
            stats: function ()
            {
                var leaves = 0;
                for (var i = 0; i < nn; i++)
                {
                    if (nodeDim[i] < 0) { leaves++; }
                }
                return { points: n, nodes: nn, leaves: leaves, leafSize: LEAF };
            }
        };
    }

    global.MV.kdtree = { build: build };
})(window);
