/* [L4·渲染] render.js — WebGL 管线 / 拓扑 / 视角器
 * 依赖：core
 * 禁止：DOM 面板（除 own canvas）/ MV.app 状态
 * 导出：MV.Renderer / MV.render.installAppMethods
 */
(function (global)
{
    'use strict';

    global.MV = global.MV || {};

    /* ---- 分层契约：渲染层不直接操作界面，通过 app 注入的 hooks 通知 ---- */
    var renderHooks = {
        notify: function () {},
        refreshProps: function () {},
        refreshTree: function () {},
        invalidate: function () {},
        progress: function () {}
    };

    function bindRenderHooks(h)
    {
        if (!h) { return; }
        // 遍历传入对象，否则新增的 hook 名永远进不来（同 algo 曾经的坑）
        for (var k in h)
        {
            if (typeof h[k] === 'function') { renderHooks[k] = h[k]; }
        }
    }

    /* ==================== WebGL 渲染（原 renderer.js） ==================== */

    var MESH_VS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 aPos;',
        'in vec3 aCol;',                    // 顶点色（PLY 带 red/green/blue 时）
        'uniform mat4 uMVP;',
        'uniform mat4 uModel;',
        'uniform mat4 uView;',
        'out vec3 vViewPos;',
        'out vec3 vCol;',
        'void main()',
        '{',
        '    vViewPos = (uView * uModel * vec4(aPos, 1.0)).xyz;',
        '    vCol = aCol;',
        '    gl_Position = uMVP * uModel * vec4(aPos, 1.0);',
        '}'
    ].join('\n');

    var MESH_FS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 vViewPos;',
        'in vec3 vCol;',
        'uniform int uUseVC;',              // 1 = 用顶点色作为面片基色
        'uniform vec4 uColor;',
        'uniform vec4 uBackColor;',     // 背面颜色（uTwoSided=1 时生效）
        'uniform vec3 uLightView;',
        'uniform int uShade;',
        'uniform int uBackShade;',
        'uniform int uTwoSided;',       // 1 = 一次绘制正/背面（不透明图层的快路径）
        'out vec4 fragColor;',
        'void main()',
        '{',
        '    vec3 n = normalize(cross(dFdx(vViewPos), dFdy(vViewPos)));',
        '    vec4 col = uColor;',
        '    int sm = uShade;',
        '    if (uTwoSided == 1 && !gl_FrontFacing)',
        '    {',
        '        col = uBackColor;',
        '        sm = uBackShade;',
        '    }',
        '    vec3 base;',
        '    vec3 vc = (uUseVC == 1) ? vCol : col.rgb;',
        '    if (sm == 2)',
        '    {',
        '        // 按法向：法向编码为 RGB（n 由屏幕空间导数求得，总朝相机）',
        '        base = n * 0.5 + 0.5;',
        '    }',
        '    else if (sm == 1)',
        '    {',
        '        // 光照：按面法向与光照方向做单向漫反射，背光面为黑',
        '        float diff = max(dot(n, uLightView), 0.0);',
        '        base = vc * (0.08 + 0.92 * diff);',
        '    }',
        '    else',
        '    {',
        '        // 无光照：仅作为法向模式的背面专用色（用户可选模式只剩光照/法向）',
        '        base = vc;',
        '    }',
        '    fragColor = vec4(base, col.a);',
        '}'
    ].join('\n');

    var POINT_VS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 aPos;',
        'in vec3 aAux;',
        'in float aTag;',
        'in vec3 aCol;',
        'in float aSF;',
        'uniform mat4 uMVP;',
        'uniform mat4 uModel;',
        'uniform mat4 uView;',
        'uniform float uPointSize;',
        'uniform float uDepthBias;',
        'uniform int uColorMode;',
        'uniform vec3 uColor;',
        'uniform float uZMin;',
        'uniform float uZMax;',
        'uniform float uSFMin;',
        'uniform float uSFMax;',
        'uniform float uSCMin;',
        'uniform float uSCMax;',
        'out vec3 vColor;',
        'out float vOut;',
        'uniform int uRamp;',
        'vec3 rampJet(float t)',
        '{',
        '    vec3 c0 = vec3(0.15, 0.30, 0.95);',
        '    vec3 c1 = vec3(0.10, 0.85, 0.90);',
        '    vec3 c2 = vec3(0.25, 0.90, 0.35);',
        '    vec3 c3 = vec3(1.00, 0.85, 0.15);',
        '    vec3 c4 = vec3(0.98, 0.22, 0.18);',
        '    if (t < 0.25) { return mix(c0, c1, t / 0.25); }',
        '    if (t < 0.50) { return mix(c1, c2, (t - 0.25) / 0.25); }',
        '    if (t < 0.75) { return mix(c2, c3, (t - 0.50) / 0.25); }',
        '    return mix(c3, c4, (t - 0.75) / 0.25);',
        '}',
        'vec3 rampBGR(float t)',
        '{',
        '    vec3 a = vec3(0.16, 0.34, 0.90);',
        '    vec3 b = vec3(0.16, 0.78, 0.44);',
        '    vec3 c = vec3(0.90, 0.22, 0.18);',
        '    if (t < 0.5) { return mix(a, b, t / 0.5); }',
        '    return mix(b, c, (t - 0.5) / 0.5);',
        '}',
        'vec3 rampGray(float t)',
        '{',
        '    return vec3(mix(0.08, 0.94, t));',
        '}',
        'vec3 rampBWR(float t)',
        '{',
        '    vec3 a = vec3(0.14, 0.36, 0.88);',
        '    vec3 b = vec3(0.96, 0.96, 0.96);',
        '    vec3 c = vec3(0.86, 0.20, 0.18);',
        '    if (t < 0.5) { return mix(a, b, t / 0.5); }',
        '    return mix(b, c, (t - 0.5) / 0.5);',
        '}',
        'vec3 ramp(float t)',
        '{',
        '    if (uRamp == 1) { return rampBGR(t); }',
        '    if (uRamp == 2) { return rampGray(t); }',
        '    if (uRamp == 3) { return rampBWR(t); }',
        '    return rampJet(t);',
        '}',
        'void main()',
        '{',
        '    vOut = 0.0;',
        '    vec3 c = uColor;',
        '    if (uColorMode == 1)',
        '    {',
        '        float t = clamp((aPos.z - uZMin) / max(uZMax - uZMin, 1e-6), 0.0, 1.0);',
        '        c = ramp(t);',
        '    }',
        '    else if (uColorMode == 2)',
        '    {',
        '        // 按法向：法向编码为 RGB，同时按"法向 vs 视线"做朝向衰减，背向视线的点为黑',
        '        // 法向与位置都在模型空间：必须乘 uModel（配准预览正是挂在 uModel 上），',
        '        // 否则预览旋转时颜色不跟着变，看起来像"光照僵在原地"。',
        '        mat4 vp = uView * uModel;',
        '        vec3 n = normalize(aAux);',
        '        vec3 nv = normalize(mat3(vp) * n);',
        '        float facing = dot(nv, normalize(-(vp * vec4(aPos, 1.0)).xyz));',
        '        c = (n * 0.5 + 0.5) * (0.05 + 0.95 * max(facing, 0.0));',
        '    }',
        '    else if (uColorMode == 4)',
        '    {',
        '        c = aCol;',
        '    }',
        '    else if (uColorMode == 5)',
        '    {',
        '        if (aSF < uSFMin || aSF > uSFMax)',
        '        {',
        '            vOut = 1.0;',                      // 超出显示范围
        '            c = vec3(0.74, 0.77, 0.82);',       // 中性灰
        '        }',
        '        else',
        '        {',
        '            vOut = 0.0;',
        '            float t = clamp((aSF - uSCMin) / max(uSCMax - uSCMin, 1e-12), 0.0, 1.0);',
        '            c = ramp(t);',
        '        }',
        '    }',
        '    vColor = c;',
        '    gl_Position = uMVP * uModel * vec4(aPos, 1.0);',
        '    gl_Position.z -= uDepthBias * gl_Position.w;',
        '    gl_PointSize = uPointSize;',
        '}'
    ].join('\n');

    var POINT_FS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 vColor;',
        'in float vOut;',
        'uniform float uAlpha;',
        'uniform int uRound;',
        'uniform int uOutMode;',
        'out vec4 fragColor;',
        'void main()',
        '{',
        '    float a = uAlpha;',
        '    if (vOut > 0.5)',
        '    {',
        '        if (uOutMode == 2) { discard; }',
        '        a *= 0.55;',
        '    }',
        '    if (uRound == 1)',
        '    {',
        '        vec2 d = gl_PointCoord - vec2(0.5);',
        '        if (dot(d, d) > 0.25) { discard; }',
        '    }',
        '    fragColor = vec4(vColor, a);',
        '}'
    ].join('\n');

    /* ---------------- 3D Gaussian Splatting ----------------
     * VS: 读取 splat 纹理 → 协方差投影 / 椭圆轴 / 球谐颜色 → 实例化 quad
     * FS: normExp 高斯衰减 → 预乘 alpha 输出
     */
    var SPLAT_VS = [
        '#version 300 es',
        'precision highp float;',
        'precision highp int;',
        'in int aIndex;',
        'in vec2 aCorner;',
        'uniform mat4 uView;',
        'uniform mat4 uProj;',
        'uniform mat4 uModel;',
        'uniform vec2 uViewport;',
        'uniform float uOpacityMin;',
        'uniform float uScaleMin;',
        'uniform float uScaleMax;',
        'uniform float uMinPx;',
        'uniform float uMaxSplatPx;',
        'uniform float uExposure;',
        'uniform int uSHDegree;',
        'uniform vec3 uCamPos;',
        'uniform int uTexWidth;',
        'uniform sampler2D uPosTex;',
        'uniform sampler2D uScaleTex;',
        'uniform sampler2D uRotTex;',
        'uniform sampler2D uSHTex;',
        'out vec2 vQuad;',
        'out vec3 vColor;',
        'out float vAlpha;',
        'const float SH_C0 = 0.28209479177387814;',
        'const float SH_C1 = 0.4886025119029199;',
        'const float C2_0 = 1.0925484305920792;',
        'const float C2_1 = -1.0925484305920792;',
        'const float C2_2 = 0.31539156525252005;',
        'const float C2_4 = 0.5462742152960396;',
        'const float C3_0 = -0.5900435899266435;',
        'const float C3_1 = 2.890611442640554;',
        'const float C3_2 = -0.4570457994644658;',
        'const float C3_3 = 0.3731763325901154;',
        'const float C3_5 = 1.445305721320277;',
        'const float C3_6 = -0.5900435899266435;',
        'vec4 fetch1(sampler2D tex, int p)',
        '{',
        '    return texelFetch(tex, ivec2(p % uTexWidth, p / uTexWidth), 0);',
        '}',
        'float shCoeff(int id, int k, int ch)',
        '{',
        '    int linear = id * 48 + (k == 0 ? 0 : 3 * k) + ch;',
        '    int p = linear / 4;',
        '    vec4 v = fetch1(uSHTex, p);',
        '    int c = linear % 4;',
        '    if (c == 0) { return v.x; }',
        '    if (c == 1) { return v.y; }',
        '    if (c == 2) { return v.z; }',
        '    return v.w;',
        '}',
        'mat3 quatMat(vec4 q)',
        '{',
        '    float x=q.x, y=q.y, z=q.z, w=q.w;',
        '    return mat3(',
        '        1.0-2.0*(y*y+z*z), 2.0*(x*y+w*z), 2.0*(x*z-w*y),',
        '        2.0*(x*y-w*z), 1.0-2.0*(x*x+z*z), 2.0*(y*z+w*x),',
        '        2.0*(x*z+w*y), 2.0*(y*z-w*x), 1.0-2.0*(x*x+y*y));',
        '}',
        'void main()',
        '{',
        '    int id = aIndex;',
        '    vec4 pd = fetch1(uPosTex, id);',
        '    vec3 pos = pd.xyz;',
        '    vec3 scale = fetch1(uScaleTex, id).xyz;',
        '    vec4 q = fetch1(uRotTex, id);',
        '    float maxScale = max(scale.x, max(scale.y, scale.z));',
        '    if (pd.w < uOpacityMin || maxScale < uScaleMin ||',
        '        (uScaleMax > 0.0 && maxScale > uScaleMax))',
        '    {',
        '        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);',
        '        vQuad = vec2(2.0); vColor = vec3(0.0); vAlpha = 0.0;',
        '        return;',
        '    }',
        '    mat3 A = mat3(uView * uModel) * quatMat(q) *',
        '        mat3(scale.x,0.0,0.0, 0.0,scale.y,0.0, 0.0,0.0,scale.z);',
        '    vec4 vp = uView * uModel * vec4(pos, 1.0);',
        '    if (vp.z > -0.05)',
        '    {',
        '        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);',
        '        vQuad = vec2(2.0); vColor = vec3(0.0); vAlpha = 0.0;',
        '        return;',
        '    }',
        '    mat3 cov = A * transpose(A);',
        '    float fx = uViewport.x * uProj[0][0];',
        '    float fy = uViewport.y * uProj[1][1];',
        '    mat3 J;',
        '    if (abs(uProj[2][3]) < 0.5)',
        '    {',
        '        J = mat3(fx, 0.0, 0.0, 0.0, fy, 0.0, 0.0, 0.0, 0.0);',
        '    }',
        '    else',
        '    {',
        '        vec2 J1 = vec2(fx, fy) / vp.z;',
        '        vec2 J2 = -J1 / vp.z * vp.xy;',
        '        J = mat3(J1.x, 0.0, J2.x, 0.0, J1.y, J2.y, 0.0, 0.0, 0.0);',
        '    }',
        '    mat3 cov2 = J * cov * transpose(J);',
        '    float a = cov2[0][0] + 1.2;',
        '    float b = cov2[0][1];',
        '    float d = cov2[1][1] + 1.2;',
        '    float mid = 0.5 * (a + d);',
        '    float rad = sqrt(max(0.0, 0.25*(a-d)*(a-d) + b*b));',
        '    float lambda1 = max(mid + rad, 0.1);',
        '    float lambda2 = max(mid - rad, 0.1);',
        '    float vmin = min(uMaxSplatPx, min(uViewport.x, uViewport.y));',
        '    float e1 = 2.0 * min(sqrt(2.0 * lambda1), vmin);',
        '    float e2 = 2.0 * min(sqrt(2.0 * lambda2), vmin);',
        '    if (max(e1, e2) < uMinPx)',
        '    {',
        '        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);',
        '        vQuad = vec2(2.0); vColor = vec3(0.0); vAlpha = 0.0;',
        '        return;',
        '    }',
        '    vec2 axis = abs(b) > 1e-6 ? normalize(vec2(b, lambda1 - a)) : vec2(1.0, 0.0);',
        '    vec2 perp = vec2(-axis.y, axis.x);',
        '    gl_Position = uProj * vp;',
        '    vec2 offset = (aCorner.x * axis * e1 + aCorner.y * perp * e2) *',
        '        gl_Position.w / uViewport;',
        '    gl_Position.xy += offset;',

        '    vec3 wp = (uModel * vec4(pos, 1.0)).xyz;',
        '    vec3 dir = normalize(wp - uCamPos);',
        '    float x = dir.x, y = dir.y, z = dir.z;',
        '    float x2=x*x, y2=y*y, z2=z*z, xy=x*y, yz=y*z, xz=x*z;',
        '    vec3 c = vec3(0.5 + SH_C0 * shCoeff(id, 0, 0),',
        '                  0.5 + SH_C0 * shCoeff(id, 0, 1),',
        '                  0.5 + SH_C0 * shCoeff(id, 0, 2));',
        '    if (uSHDegree >= 1)',
        '    {',
        '        c += SH_C1 * (-y) * vec3(shCoeff(id,1,0), shCoeff(id,1,1), shCoeff(id,1,2));',
        '        c += SH_C1 * z * vec3(shCoeff(id,2,0), shCoeff(id,2,1), shCoeff(id,2,2));',
        '        c += SH_C1 * (-x) * vec3(shCoeff(id,3,0), shCoeff(id,3,1), shCoeff(id,3,2));',
        '    }',
        '    if (uSHDegree >= 2)',
        '    {',
        '        c += C2_0 * xy * vec3(shCoeff(id,4,0), shCoeff(id,4,1), shCoeff(id,4,2));',
        '        c += C2_1 * yz * vec3(shCoeff(id,5,0), shCoeff(id,5,1), shCoeff(id,5,2));',
        '        c += C2_2 * (3.0*z2-1.0) * vec3(shCoeff(id,6,0), shCoeff(id,6,1), shCoeff(id,6,2));',
        '        c += C2_1 * xz * vec3(shCoeff(id,7,0), shCoeff(id,7,1), shCoeff(id,7,2));',
        '        c += C2_4 * (x2-y2) * vec3(shCoeff(id,8,0), shCoeff(id,8,1), shCoeff(id,8,2));',
        '    }',
        '    if (uSHDegree >= 3)',
        '    {',
        '        c += C3_0 * y*(3.0*x2-y2) * vec3(shCoeff(id,9,0), shCoeff(id,9,1), shCoeff(id,9,2));',
        '        c += C3_1 * xy*z * vec3(shCoeff(id,10,0), shCoeff(id,10,1), shCoeff(id,10,2));',
        '        c += C3_2 * y*(4.0*z2-x2-y2) * vec3(shCoeff(id,11,0), shCoeff(id,11,1), shCoeff(id,11,2));',
        '        c += C3_3 * z*(2.0*z2-3.0*x2-3.0*y2) * vec3(shCoeff(id,12,0), shCoeff(id,12,1), shCoeff(id,12,2));',
        '        c += C3_2 * x*(4.0*z2-x2-y2) * vec3(shCoeff(id,13,0), shCoeff(id,13,1), shCoeff(id,13,2));',
        '        c += C3_5 * z*(x2-y2) * vec3(shCoeff(id,14,0), shCoeff(id,14,1), shCoeff(id,14,2));',
        '        c += C3_6 * x*(x2-3.0*y2) * vec3(shCoeff(id,15,0), shCoeff(id,15,1), shCoeff(id,15,2));',
        '    }',
        '    c *= uExposure;',
        '    vColor = clamp(c, 0.0, 1.0);',
        '    vAlpha = pd.w;',
        '    vQuad = aCorner;',
        '}'
    ].join('\n');

    var SPLAT_FS = [
        '#version 300 es',
        'precision highp float;',
        'in vec2 vQuad;',
        'in vec3 vColor;',
        'in float vAlpha;',
        'uniform float uGlobalAlpha;',
        'out vec4 fragColor;',
        'const float EXP4 = 0.01831563888873418;',
        'const float INV_EXP4 = 1.0 / (1.0 - EXP4);',
        'void main()',
        '{',
        '    float A = dot(vQuad, vQuad);',
        '    if (A > 1.0) { discard; }',
        '    float a = vAlpha * ((exp(-4.0 * A) - EXP4) * INV_EXP4) * uGlobalAlpha;',
        '    if (a < 0.003) { discard; }',
        '    fragColor = vec4(vColor * a, a);',
        '}'
    ].join('\n');

    var LINE_VS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 aPos;',
        'uniform mat4 uMVP;',
        'uniform mat4 uModel;',
        'uniform float uDepthBias;',
        'void main()',
        '{',
        '    gl_Position = uMVP * uModel * vec4(aPos, 1.0);',
        '    gl_Position.z -= uDepthBias * gl_Position.w;',
        '}'
    ].join('\n');

    /* 单位阵：没有预览变换时统一用它，避免每处写 null 分支 */
    var IDENT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    var LINE_FS = [
        '#version 300 es',
        'precision highp float;',
        'uniform vec4 uColor;',
        'out vec4 fragColor;',
        'void main()',
        '{',
        '    fragColor = uColor;',
        '}'
    ].join('\n');

    /* 法向：颜色来自顶点属性，按方向着色（X→红 / Y→绿 / Z→蓝，取分量绝对值）。
     * 与 MeshLab / Blender 的「法向可视化」一致 —— 颜色由数据决定，
     * 既不参与主题配色，也不需要"固定高亮色"，且任何面片上都醒目。 */
    var NORMAL_VS = [
        '#version 300 es',
        'precision highp float;',
        'layout(location = 0) in vec3 aPos;',
        'layout(location = 1) in vec3 aCol;',
        'uniform mat4 uMVP;',
        'uniform mat4 uModel;',
        'uniform float uDepthBias;',
        'out vec3 vCol;',
        'void main()',
        '{',
        '    vCol = aCol;',
        '    gl_Position = uMVP * uModel * vec4(aPos, 1.0);',
        '    gl_Position.z -= uDepthBias * gl_Position.w;',
        '}'
    ].join('\n');

    var NORMAL_FS = [
        '#version 300 es',
        'precision highp float;',
        'in vec3 vCol;',
        'uniform float uAlpha;',
        'out vec4 fragColor;',
        'void main()',
        '{',
        '    fragColor = vec4(vCol, uAlpha);',
        '}'
    ].join('\n');

    function compile(gl, type, src)
    {
        var sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS))
        {
            var log = gl.getShaderInfoLog(sh);
            gl.deleteShader(sh);
            throw new Error('着色器编译失败: ' + log);
        }
        return sh;
    }

    function program(gl, vsSrc, fsSrc)
    {
        var vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
        var fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
        var p = gl.createProgram();
        gl.attachShader(p, vs);
        gl.attachShader(p, fs);
        gl.linkProgram(p);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS))
        {
            throw new Error('着色器链接失败: ' + gl.getProgramInfoLog(p));
        }
        return p;
    }

    function uniforms(gl, p, names)
    {
        var out = {};
        for (var i = 0; i < names.length; i++)
        {
            out[names[i]] = gl.getUniformLocation(p, names[i]);
        }
        return out;
    }

    /* 空间分块：按三角形质心分配到 N×N×N 格，重排索引让同格三角形连续
     * 与「按顺序切块」相比，每块 AABB 只覆盖局部区域，视锥剔除率高得多 */
    function buildSpaceChunks(ix, tri)
    {
        var N = tri > 2000000 ? 4
              : (tri > 500000 ? 5
              : Math.max(3, Math.min(8, Math.round(Math.cbrt(tri / 4000)) || 3)));

        var mnx = Infinity, mny = Infinity, mnz = Infinity;
        var mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
        var i;
        for (i = 0; i < ix.vcount; i++)
        {
            var vx = ix.verts[i * 3], vy = ix.verts[i * 3 + 1], vz = ix.verts[i * 3 + 2];
            if (vx < mnx) { mnx = vx; } if (vx > mxx) { mxx = vx; }
            if (vy < mny) { mny = vy; } if (vy > mxy) { mxy = vy; }
            if (vz < mnz) { mnz = vz; } if (vz > mxz) { mxz = vz; }
        }

        var sx = ((mxx - mnx) / N) || 1;
        var sy = ((mxy - mny) / N) || 1;
        var sz = ((mxz - mnz) / N) || 1;
        var grid = new Array(N * N * N);

        for (var t = 0; t < tri; t++)
        {
            // 索引数组是「每三角形 3 个」，不是 positions 的 9 float 步长
            var a0 = ix.idx[t * 3] * 3, a1 = ix.idx[t * 3 + 1] * 3, a2 = ix.idx[t * 3 + 2] * 3;
            var cx = (ix.verts[a0] + ix.verts[a1] + ix.verts[a2]) / 3;
            var cy = (ix.verts[a0 + 1] + ix.verts[a1 + 1] + ix.verts[a2 + 1]) / 3;
            var cz = (ix.verts[a0 + 2] + ix.verts[a1 + 2] + ix.verts[a2 + 2]) / 3;

            var gi = Math.min(N - 1, Math.max(0, Math.floor((cx - mnx) / sx)));
            var gj = Math.min(N - 1, Math.max(0, Math.floor((cy - mny) / sy)));
            var gk = Math.min(N - 1, Math.max(0, Math.floor((cz - mnz) / sz)));
            var key = (gi * N + gj) * N + gk;

            if (!grid[key]) { grid[key] = []; }
            grid[key].push(t);
        }

        var newIdx = new Uint32Array(tri * 3);
        var chunks = [];
        var w = 0;

        for (var ck = 0; ck < grid.length; ck++)
        {
            var list = grid[ck];
            if (!list) { continue; }

            var start = w;
            var cmnx = Infinity, cmny = Infinity, cmnz = Infinity;
            var cmxx = -Infinity, cmxy = -Infinity, cmxz = -Infinity;

            for (var q = 0; q < list.length; q++)
            {
                var o2 = list[q] * 3;
                for (var k = 0; k < 3; k++)
                {
                    var id = ix.idx[o2 + k];
                    newIdx[w++] = id;
                    var vo = id * 3;
                    var qx = ix.verts[vo], qy = ix.verts[vo + 1], qz = ix.verts[vo + 2];
                    if (qx < cmnx) { cmnx = qx; } if (qx > cmxx) { cmxx = qx; }
                    if (qy < cmny) { cmny = qy; } if (qy > cmxy) { cmxy = qy; }
                    if (qz < cmnz) { cmnz = qz; } if (qz > cmxz) { cmxz = qz; }
                }
            }

            chunks.push({
                count: w - start,
                offset: start * 4,
                mnx: cmnx, mny: cmny, mnz: cmnz,
                mxx: cmxx, mxy: cmxy, mxz: cmxz
            });
        }

        return { idx: newIdx, chunks: chunks, n: N };
    }

    /* 从 MVP 提取 6 个视锥平面（Gribb–Hartmann，列主序：m 的前 4 个是第 1 列） */
    function frustumFromMVP(m)
    {
        var r0 = [m[0], m[4], m[8], m[12]];
        var r1 = [m[1], m[5], m[9], m[13]];
        var r2 = [m[2], m[6], m[10], m[14]];
        var r3 = [m[3], m[7], m[11], m[15]];

        function nrm(a)
        {
            var l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
            return [a[0] / l, a[1] / l, a[2] / l, a[3] / l];
        }

        return [
            nrm([r3[0] + r0[0], r3[1] + r0[1], r3[2] + r0[2], r3[3] + r0[3]]),
            nrm([r3[0] - r0[0], r3[1] - r0[1], r3[2] - r0[2], r3[3] - r0[3]]),
            nrm([r3[0] + r1[0], r3[1] + r1[1], r3[2] + r1[2], r3[3] + r1[3]]),
            nrm([r3[0] - r1[0], r3[1] - r1[1], r3[2] - r1[2], r3[3] - r1[3]]),
            nrm([r3[0] + r2[0], r3[1] + r2[1], r3[2] + r2[2], r3[3] + r2[3]]),
            nrm([r3[0] - r2[0], r3[1] - r2[1], r3[2] - r2[2], r3[3] - r2[3]])
        ];
    }

    /* AABB 是否与 6 个平面相交（保守：假阳性可以，绝不漏画） */
    function aabbVisible(c, planes)
    {
        if (!isFinite(c.mnx) || !isFinite(c.mxx))
        {
            return true;                 // 包围盒无效时一律画，宁可多画也不漏
        }
        for (var i = 0; i < 6; i++)
        {
            var p = planes[i];
            var x = p[0] > 0 ? c.mxx : c.mnx;
            var y = p[1] > 0 ? c.mxy : c.mny;
            var z = p[2] > 0 ? c.mxz : c.mnz;
            if (p[0] * x + p[1] * y + p[2] * z + p[3] < 0)
            {
                return false;
            }
        }
        return true;
    }

    /* ---------------- 线框 / 顶点的显示开销控制 ----------------
     *
     * 实测（231,200 三角形的小曲面）：
     *   面片   462,400 个三角形（正背面 / 两个视口合计）
     *   线框   694,960 个索引 = 347,480 条边   —— 一次 draw，无剔除
     *   顶点   116,281 个点，点径 3px × dpr
     *
     * 打开线框+顶点后绘制量变成 3 倍多，而这两样既不做剔除也不做 LOD。
     *
     * 线框 / 边界 / 顶点 / 法向一律**全量**绘制：不抽样、不剔除、不做 LOD。
     * 唯一视觉上限是 VERT_MAX_PX（防止点径过大糊成一片）。 */
    var VERT_MAX_PX = 16;          // 点径上限（CSS 像素）

    /* 顶点焊接总开关；实际是否焊接还要看格式（见 uploadLayer，只有 STL 参与）
     * false = 全局关闭，所有格式都不去重 */
    var WELD_VERTICES = true;

    /* 一次遍历同时算出：唯一顶点数 / 包围盒 / 去重后的顶点数组
     * 用数值哈希（不用字符串拼接）做判重，比 Map<string> 快 3~5 倍 */
    function analyzeMesh(positions)
    {
        var n = positions.length;
        var tri = Math.floor(n / 9);

        if (!tri)
        {
            return { vertCount: 0, bbox: null, uniqVerts: null };
        }

        var Q = 1e4;
        var seen = new Map();
        var uniq = new Float32Array(tri * 9);
        var remap = new Uint32Array(tri * 3);   // 每个输入顶点 -> 去重后下标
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

            // 量化后做数值哈希：避免字符串拼接与 GC
            var kx = Math.round(x * Q);
            var ky = Math.round(y * Q);
            var kz = Math.round(z * Q);
            var key = (kx * 73856093) ^ (ky * 19349663) ^ (kz * 83492791);

            var hit = false;
            var hitId = -1;
            var bucket = seen.get(key);
            if (bucket)
            {
                // 哈希冲突时逐个比对量化键（Q=1e4，0.1 μm 容差），与 Worker 版一致
                for (var b = 0; b < bucket.length; b++)
                {
                    var u = bucket[b];
                    var ukx = Math.round(uniq[u * 3] * Q);
                    var uky = Math.round(uniq[u * 3 + 1] * Q);
                    var ukz = Math.round(uniq[u * 3 + 2] * Q);
                    if (ukx === kx && uky === ky && ukz === kz)
                    {
                        hit = true;
                        hitId = u;
                        break;
                    }
                }
                if (!hit)
                {
                    bucket.push(m);
                }
            }
            else
            {
                seen.set(key, [m]);
            }

            if (!hit)
            {
                uniq[m * 3] = x;
                uniq[m * 3 + 1] = y;
                uniq[m * 3 + 2] = z;
                remap[vi] = m;
                m++;
            }
            else
            {
                remap[vi] = hitId;
            }
        }

        return {
            vertCount: m,
            bbox: { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] },
            uniqVerts: uniq.subarray(0, m * 3),
            remap: remap
        };
    }

    /* 顶点去重 + 索引化：非索引三角面（9 float/三角）→ (verts, idx)
     * 量化键 Q=1e4（mm 级坐标 = 0.1 μm 精度），只用于判重，顶点坐标保留原值 */
    function buildIndexed(positions, weld)
    {
        var tri = Math.floor(positions.length / 9);

        // 不焊接：顶点原样复制，索引恒等（几何上完全独立，等价于非索引绘制）
        if (weld === false)
        {
            var flat = new Float32Array(tri * 9);
            flat.set(positions.subarray(0, tri * 9));
            var eidx = new Uint32Array(tri * 3);
            for (var ei = 0; ei < tri * 3; ei++)
            {
                eidx[ei] = ei;
            }
            return { verts: flat, idx: eidx, vcount: tri * 3 };
        }
        var map = new Map();
        var verts = new Float32Array(tri * 9);
        var idx = new Uint32Array(tri * 3);
        var n = 0;
        var Q = 1e4;

        for (var t = 0; t < tri; t++)
        {
            for (var k = 0; k < 3; k++)
            {
                var o = t * 9 + k * 3;
                var x = positions[o];
                var y = positions[o + 1];
                var z = positions[o + 2];

                // 数值哈希：避免字符串拼接与 GC（与 analyzeMesh 一致）
                var key = (Math.round(x * Q) * 73856093) ^
                          (Math.round(y * Q) * 19349663) ^
                          (Math.round(z * Q) * 83492791);

                var bucket = map.get(key);
                var id = -1;
                if (bucket)
                {
                    for (var b = 0; b < bucket.length; b++)
                    {
                        var c = bucket[b];
                        if (verts[c * 3] === x && verts[c * 3 + 1] === y && verts[c * 3 + 2] === z)
                        {
                            id = c;
                            break;
                        }
                    }
                }
                if (id < 0)
                {
                    id = n++;
                    verts[id * 3] = x;
                    verts[id * 3 + 1] = y;
                    verts[id * 3 + 2] = z;
                    if (!bucket)
                    {
                        bucket = [];
                        map.set(key, bucket);
                    }
                    bucket.push(id);
                }
                idx[t * 3 + k] = id;
            }
        }

        return { verts: verts.subarray(0, n * 3), idx: idx, vcount: n };
    }

    /* 3DGS 排序 Worker：按相机前方 + α/尺度过滤生成 far→near 索引；只上传索引，不重排 GPU 数据。 */
    function gsplatSortWorker(self)
    {
        var centers = null, opacities = null, scales = null, order = null, depths = null;
        var buckets = 1024;
        var counts = new Uint32Array(1025);
        var offsets = new Uint32Array(1025);

        self.onmessage = function (e)
        {
            var d = e.data;
            if (d.init)
            {
                centers = new Float32Array(d.centers);
                opacities = d.opacities ? new Float32Array(d.opacities) : null;
                scales = d.scales ? new Float32Array(d.scales) : null;
                order = new Int32Array(d.order);
                depths = new Float32Array(centers.length / 3);
                return;
            }
            if (d.recycle)
            {
                order = new Int32Array(d.order);
                return;
            }
            if (!d.camera || !centers || !order) { return; }

            var dir = d.dir, cam = d.cam;
            var f = d.filter || {};
            var omin = f.opacityMin || 0;
            var smin = f.scaleMin || 0;
            var smax = f.scaleMax || 0;
            function keep(i)
            {
                if (opacities && opacities[i] < omin) { return false; }
                if (scales)
                {
                    var m = Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]);
                    if (m < smin || (smax > 0 && m > smax)) { return false; }
                }
                return true;
            }
            var n = depths.length;
            var mn = Infinity, mx = -Infinity;
            var i;
            for (i = 0; i < n; i++)
            {
                if (!keep(i)) { depths[i] = 0; continue; }
                var dep = centers[i * 3] * dir[0] + centers[i * 3 + 1] * dir[1] +
                    centers[i * 3 + 2] * dir[2];
                depths[i] = dep;
                if (dep < mn) { mn = dep; }
                if (dep > mx) { mx = dep; }
            }
            if (!isFinite(mn))
            {
                self.postMessage({ order: new Int32Array(0).buffer, count: 0 }, []);
                return;
            }
            var span = Math.max(mx - mn, 1e-6);
            counts.fill(0);
            var count = 0;
            for (i = 0; i < n; i++)
            {
                if (!keep(i)) { continue; }
                var px = centers[i * 3] - cam[0];
                var py = centers[i * 3 + 1] - cam[1];
                var pz = centers[i * 3 + 2] - cam[2];
                if (px * dir[0] + py * dir[1] + pz * dir[2] <= 0) { continue; }
                var key = Math.min(buckets - 1,
                    Math.floor((depths[i] - mn) / span * (buckets - 1)));
                counts[key]++;
                count++;
            }
            var acc = 0;
            for (i = buckets - 1; i >= 0; i--)
            {
                offsets[i] = acc;           // 大 depth 的桶排前面
                acc += counts[i];
            }
            for (i = 0; i < n; i++)
            {
                if (!keep(i)) { continue; }
                var qx = centers[i * 3] - cam[0];
                var qy = centers[i * 3 + 1] - cam[1];
                var qz = centers[i * 3 + 2] - cam[2];
                if (qx * dir[0] + qy * dir[1] + qz * dir[2] <= 0) { continue; }
                var kk = Math.min(buckets - 1,
                    Math.floor((depths[i] - mn) / span * (buckets - 1)));
                order[offsets[kk]++] = i;   // far → near
            }
            self.postMessage({ order: order.buffer, count: count }, [order.buffer]);
            order = null;
        };
    }

    function Renderer(canvas)
    {

        // 上下文丢失/恢复：显存被驱动或系统回收时不再黑屏到刷新
        var self = this;
        this.contextLost = false;
        this.onContextEvent = null;      // app 注入：('lost' | 'restored')

        canvas.addEventListener('webglcontextlost', function (e)
        {
            e.preventDefault();          // 必须阻止默认行为，否则不会触发 restored
            self.contextLost = true;
            if (self.onContextEvent) { self.onContextEvent('lost'); }
        }, false);

        canvas.addEventListener('webglcontextrestored', function ()
        {
            self.contextLost = true;
            if (self.init())             // 重建 program / uniform / attribute 位置
            {
                self.contextLost = false;
                if (self.onContextEvent) { self.onContextEvent('restored'); }
            }
        }, false);

        this.canvas = canvas;
        this.gl = null;
        this.idxOk = true;   // 索引值域自检结果（false = 曾有越界）
        this.ready = false;
        this.stats = { triangles: 0, points: 0, draws: 0, meshCalls: 0, wireCalls: 0, vertCalls: 0, normalCalls: 0, boundaryCalls: 0, chunksDrawn: 0, chunksTotal: 0, lod0: 0, lod1: 0, lod2: 0 };

        // 编辑选区预览
        // ghost（对面图层叠加）的基色与透明度，随主题切换
    this.ghostColor = [0.62, 0.68, 0.78];
    this.ghostAlpha = 0.16;

    this.previewGeo = null;
        this.previewVao = null;
        this.previewBuffer = null;
        this.previewCount = 0;

        /* 拾取点标记已改由 DOM 标签绘制（ui.js drawToolMarks），
         * 渲染器不再持有任何拾取标记状态。 */
        this.gridCache = { key: '', buffer: null, count: 0 };
        this.axisBuffer = null;
        this.error = '';
    }

    Renderer.prototype.init = function ()
    {
        var gl = this.canvas.getContext('webgl2', {
            antialias: true,
            alpha: false,
            depth: true,
            powerPreference: 'high-performance'
        });

        if (!gl)
        {
            this.error = '当前浏览器不支持 WebGL2，请使用 Chrome / Edge 最新版';
            return false;
        }
        this.gl = gl;

        var meshP = program(gl, MESH_VS, MESH_FS);
        var pointP = program(gl, POINT_VS, POINT_FS);
        var splatP = program(gl, SPLAT_VS, SPLAT_FS);
        var lineP = program(gl, LINE_VS, LINE_FS);
        var normalP = program(gl, NORMAL_VS, NORMAL_FS);

        this.meshP = meshP;
        this.pointP = pointP;
        this.splatP = splatP;
        this.lineP = lineP;
        this.normalP = normalP;

        this.meshA = {
            pos: gl.getAttribLocation(meshP, 'aPos'),
            col: gl.getAttribLocation(meshP, 'aCol')
        };
        this.pointA = {
            pos: gl.getAttribLocation(pointP, 'aPos'),
            aux: gl.getAttribLocation(pointP, 'aAux'),
            tag: gl.getAttribLocation(pointP, 'aTag'),
            col: gl.getAttribLocation(pointP, 'aCol'),
            sf: gl.getAttribLocation(pointP, 'aSF')
        };
        this.splatA = {
            index: gl.getAttribLocation(splatP, 'aIndex'),
            corner: gl.getAttribLocation(splatP, 'aCorner')
        };
        this.lineA = { pos: gl.getAttribLocation(lineP, 'aPos') };


        this.meshU = uniforms(gl, meshP, ['uMVP', 'uView', 'uModel', 'uColor', 'uBackColor',
            'uLightView', 'uShade', 'uBackShade', 'uTwoSided', 'uUseVC']);
        this.pointU = uniforms(gl, pointP, ['uMVP', 'uView', 'uModel', 'uPointSize', 'uDepthBias', 'uColorMode',
            'uColor', 'uZMin', 'uZMax', 'uSFMin', 'uSFMax', 'uSCMin', 'uSCMax', 'uOutMode',
                            'uRamp', 'uAlpha', 'uRound']);
        this.splatU = uniforms(gl, splatP, ['uView', 'uProj', 'uModel', 'uViewport', 'uCamPos',
            'uOpacityMin', 'uScaleMin', 'uScaleMax', 'uMinPx', 'uMaxSplatPx', 'uExposure',
            'uSHDegree', 'uTexWidth', 'uPosTex', 'uScaleTex', 'uRotTex', 'uSHTex', 'uGlobalAlpha']);
        this.lineU = uniforms(gl, lineP, ['uMVP', 'uModel', 'uColor', 'uDepthBias']);
        this.normalU = uniforms(gl, normalP, ['uMVP', 'uModel', 'uDepthBias', 'uAlpha']);

        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

        this.ready = true;
        return true;
    };

    /* ---------------- 资源上传 ---------------- */
    Renderer.prototype.uploadLayer = function (layer)
    {
        if (!this.ready || layer.gpu || layer._uploadFailed)
        {
            return;
        }
        var gl = this.gl;
        var d = layer.data;

        if (d.kind === 'mesh')
        {
            // 索引化：优先用导入预处理 Worker 的现成结果（零重算）
            var doWeld = WELD_VERTICES && !!d.format && d.format.indexOf('STL') === 0;
            var ix, sc, badIdx;

            if (d.uniqVerts && d.remap && d.preOrderedIdx)
            {
                ix = { verts: d.uniqVerts, idx: d.remap, vcount: d.vertCount };
                sc = { idx: d.preOrderedIdx, chunks: d.preChunks };
                if (!sc.chunks)
                {
                    /* indexed 快路径：单块绘制，跳过 O(索引数) 的分块重排 */
                    sc.chunks = [{ count: d.count * 3, offset: 0,
                        mnx: d.bbox.min[0], mny: d.bbox.min[1], mnz: d.bbox.min[2],
                        mxx: d.bbox.max[0], mxy: d.bbox.max[1], mxz: d.bbox.max[2] }];
                }
                badIdx = d.preBadIdx || 0;
            }
            else
            {
                // 回退：同步路径（Worker 不可用 / 小网格）
                // 索引格式必须保留解析器给的顶点表 + 面索引，不能退化为恒等索引。
                if (d.indexed && d.indices && d.vertCount)
                {
                    ix = { verts: d.positions, idx: d.indices, vcount: d.vertCount };
                }
                else if ((doWeld || d.merged) && d.uniqVerts && d.remap)
                {
                    /* 合并层：uniqVerts/remap 是拼接表（层内焊接、跨层不合并），
                     * 必须用它作 GPU 顶点源，才能与线框/边界的拓扑索引（uniqVerts 下标）
                     * 保持同一坐标系；否则拓扑索引指向 soup 角点，线框全错。 */
                    ix = { verts: d.uniqVerts, idx: d.remap, vcount: d.vertCount };
                }
                else
                {
                    ix = buildIndexed(d.positions, doWeld);
                }
                if (d.vertCount === undefined)
                {
                    d.vertCount = doWeld ? ix.vcount : Math.floor(d.positions.length / 3);
                }
                sc = buildSpaceChunks(ix, d.count);
                badIdx = 0;
                for (var bi = 0; bi < sc.idx.length; bi++)
                {
                    if (sc.idx[bi] >= ix.vcount) { badIdx++; }
                }
            }
            if (badIdx > 0)
            {
                this.idxOk = false;
                layer._uploadFailed = true;
                if (renderHooks && renderHooks.notify)
                {
                    renderHooks.notify('内部错误：索引越界 ' + badIdx + ' 处（顶点数 ' + ix.vcount +
                        '，索引上限 ' + (sc.idx.length / 3 | 0) * 3 + '），已跳过该图层');
                }
                return;
            }

            var vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            var pb = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, pb);
            gl.bufferData(gl.ARRAY_BUFFER, ix.verts, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(this.meshA.pos);
            gl.vertexAttribPointer(this.meshA.pos, 3, gl.FLOAT, false, 0, 0);

            /* 顶点色：PLY 带 red/green/blue 时 d.colors 按顶点表顺序存储，
             * 与 ix.verts 配套。缺失或长度不符时给默认白色（uUseVC=0 时也不会用到）。 */
            var colBuf = null;
            var useVC = false;
            if (d.colors && d.colors.length >= ix.vcount * 3 && this.meshA.col >= 0)
            {
                colBuf = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
                gl.bufferData(gl.ARRAY_BUFFER, d.colors, gl.STATIC_DRAW);
                gl.enableVertexAttribArray(this.meshA.col);
                gl.vertexAttribPointer(this.meshA.col, 3, gl.FLOAT, false, 0, 0);
                useVC = true;
            }
            else if (this.meshA.col >= 0)
            {
                gl.disableVertexAttribArray(this.meshA.col);
                gl.vertexAttrib3f(this.meshA.col, 1, 1, 1);
            }

            var ib = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sc.idx, gl.STATIC_DRAW);

            /* 真实几何 LOD：每级有独立顶点表/索引/空间 tile；level0 复用上面的 VAO。 */
            var srcLevels = d.preLods && d.preLods.length && d.preLods[0].chunks
                ? d.preLods
                : [{ verts: ix.verts, idx: sc.idx, vcount: ix.vcount,
                     triCount: d.count, chunks: sc.chunks, error: 0, ratio: 1 }];
            var lodLevels = [];
            for (var li = 0; li < srcLevels.length; li++)
            {
                var srcLv = srcLevels[li];
                var lvVao = vao, lvPb = pb, lvIb = ib;
                if (li > 0 && srcLv.verts && srcLv.idx)
                {
                    lvVao = gl.createVertexArray();
                    gl.bindVertexArray(lvVao);
                    lvPb = gl.createBuffer();
                    gl.bindBuffer(gl.ARRAY_BUFFER, lvPb);
                    gl.bufferData(gl.ARRAY_BUFFER, srcLv.verts, gl.STATIC_DRAW);
                    gl.enableVertexAttribArray(this.meshA.pos);
                    gl.vertexAttribPointer(this.meshA.pos, 3, gl.FLOAT, false, 0, 0);
                    lvIb = gl.createBuffer();
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lvIb);
                    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, srcLv.idx, gl.STATIC_DRAW);
                }
                lodLevels.push({
                    verts: srcLv.verts, idx: srcLv.idx,
                    vao: lvVao, posBuffer: lvPb, indexBuffer: lvIb,
                    chunks: srcLv.chunks, error: srcLv.error || 0,
                    ratio: srcLv.ratio || 1, triCount: srcLv.triCount || d.count
                });
            }
            gl.bindVertexArray(null);

            layer.gpu = {
                refs: 1,
                vao: vao,
                posBuffer: pb,
                colorBuffer: colBuf,
                useVertexColor: useVC,
                indexBuffer: ib,
                lodLevels: lodLevels,
                srcIndex: ix.idx,          // CPU 侧保留，供线框 / 边界生成边索引
                /* 拓扑必须指向 GPU posBuffer 的同一份顶点表。
                 * 裁剪结果在非 STL 格式下可能仍走 soup 上传，此时 d.uniqVerts 是
                 * createLayer 生成的焊接表，绝不能拿它生成边索引，否则线框全错。 */
                uniqVerts: ix.verts,
                indexed: true,
                vertCount: ix.vcount,
                triCount: d.count,
                chunks: sc.chunks,
                normalVao: null,
                normalBuffer: null,
                normalCount: 0
            };
            this.schedulePrewire(layer);           // 网格：空闲时用 Worker 预建拓扑
        }
        /* 3DGS 上传：pos+opacity / scale / rot / SH 四张 RGBA32F 纹理，
         * 加一个实例索引 buffer（Worker 排序结果）和一个 quad 角点 buffer。 */
        else if (d.splat)
        {
            var R = this;
            var W = 1024;
            function splatTex(src, per)
            {
                var need = Math.max(1, per);
                var h = Math.max(1, Math.ceil(need / W));
                var padded = new Float32Array(W * h * 4);
                padded.set(src);
                var tex = gl.createTexture();
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, W, h, 0, gl.RGBA, gl.FLOAT, padded);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                return tex;
            }

            var pos4 = new Float32Array(d.count * 4);
            var scale4 = new Float32Array(d.count * 4);
            for (var si = 0; si < d.count; si++)
            {
                pos4[si * 4] = d.positions[si * 3];
                pos4[si * 4 + 1] = d.positions[si * 3 + 1];
                pos4[si * 4 + 2] = d.positions[si * 3 + 2];
                pos4[si * 4 + 3] = d.splat.opacities[si];
                scale4[si * 4] = d.splat.scales[si * 3];
                scale4[si * 4 + 1] = d.splat.scales[si * 3 + 1];
                scale4[si * 4 + 2] = d.splat.scales[si * 3 + 2];
            }
            var texPos = splatTex(pos4, d.count);
            var texScale = splatTex(scale4, d.count);
            var texRot = splatTex(d.splat.rotations, d.count);
            var texSH = splatTex(d.splat.sh, d.count * 12);

            var sorted = new Int32Array(d.count);
            for (var ii = 0; ii < d.count; ii++) { sorted[ii] = ii; }
            var idxBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, idxBuf);
            gl.bufferData(gl.ARRAY_BUFFER, sorted, gl.DYNAMIC_DRAW);

            var worker = null;
            try
            {
                var src = '(' + gsplatSortWorker.toString() + ')(self)';
                var url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
                worker = new Worker(url);
                URL.revokeObjectURL(url);
                var centers = new Float32Array(d.count * 3);
                centers.set(d.positions);
                var opacities = new Float32Array(d.splat.opacities);
                var scales = new Float32Array(d.splat.scales);
                var initOrder = new Int32Array(d.count);
                for (var oi = 0; oi < d.count; oi++) { initOrder[oi] = oi; }
                worker.postMessage({
                    init: true,
                    centers: centers.buffer,
                    opacities: opacities.buffer,
                    scales: scales.buffer,
                    order: initOrder.buffer
                }, [centers.buffer, opacities.buffer, scales.buffer, initOrder.buffer]);
            }
            catch (e)
            {
                worker = null;
            }

            var cornerBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
                -1, -1, 1, -1, -1, 1, 1, 1
            ]), gl.STATIC_DRAW);

            var vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, idxBuf);
            gl.enableVertexAttribArray(R.splatA.index);
            gl.vertexAttribIPointer(R.splatA.index, 1, gl.INT, 0, 0);
            gl.vertexAttribDivisor(R.splatA.index, 1);
            gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
            gl.enableVertexAttribArray(R.splatA.corner);
            gl.vertexAttribPointer(R.splatA.corner, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(R.splatA.corner, 0);
            gl.bindVertexArray(null);

            layer.gpu = {
                refs: 1,
                count: d.count,
                splat: {
                    vao: vao, idxBuf: idxBuf, cornerBuf: cornerBuf, sorted: sorted, worker: worker,
                    drawCount: d.count, pendingSorted: null,
                    lastCam: [0, 0, 0], lastDir: [0, 0, 0], lastFilterKey: '',
                    texPos: texPos, texScale: texScale, texRot: texRot, texSH: texSH,
                    texWidth: W, lastKey: ''
                }
            };
            if (worker)
            {
                worker.onmessage = function (ev)
                {
                    var msg = ev.data;
                    if (!msg || !msg.order) { return; }
                    var g2 = layer.gpu && layer.gpu.splat;
                    if (!g2) { return; }
                    g2.pendingSorted = new Int32Array(msg.order.slice(0));
                    g2.drawCount = msg.count || 0;
                    worker.postMessage({ recycle: true, order: msg.order }, [msg.order]);
                };
            }
        }
        else
        {
            var pbuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, pbuf);
            gl.bufferData(gl.ARRAY_BUFFER, d.positions, gl.STATIC_DRAW);

            var auxBuf = null;
            if (d.normals)
            {
                auxBuf = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, auxBuf);
                gl.bufferData(gl.ARRAY_BUFFER, d.normals, gl.STATIC_DRAW);
            }

            var tagBuf = null;
            if (d.tags)
            {
                tagBuf = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, tagBuf);
                gl.bufferData(gl.ARRAY_BUFFER, d.tags, gl.STATIC_DRAW);
            }

            var colBuf = null;
            if (d.colors)
            {
                colBuf = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
                gl.bufferData(gl.ARRAY_BUFFER, d.colors, gl.STATIC_DRAW);
            }

            // 同一批点共用 position/aux/tag/col，按标量场各建一个 VAO（只多绑一个 aSF）
            var R = this;
            var buildPointVao = function (sfBuf)
            {
                var v = gl.createVertexArray();
                gl.bindVertexArray(v);

                gl.bindBuffer(gl.ARRAY_BUFFER, pbuf);
                gl.enableVertexAttribArray(R.pointA.pos);
                gl.vertexAttribPointer(R.pointA.pos, 3, gl.FLOAT, false, 0, 0);

                if (auxBuf)
                {
                    gl.bindBuffer(gl.ARRAY_BUFFER, auxBuf);
                    gl.enableVertexAttribArray(R.pointA.aux);
                    gl.vertexAttribPointer(R.pointA.aux, 3, gl.FLOAT, false, 0, 0);
                }
                else
                {
                    gl.disableVertexAttribArray(R.pointA.aux);
                }

                if (tagBuf && R.pointA.tag >= 0)
                {
                    gl.bindBuffer(gl.ARRAY_BUFFER, tagBuf);
                    gl.enableVertexAttribArray(R.pointA.tag);
                    gl.vertexAttribPointer(R.pointA.tag, 1, gl.FLOAT, false, 0, 0);
                }
                else if (R.pointA.tag >= 0)
                {
                    gl.disableVertexAttribArray(R.pointA.tag);
                }

                if (colBuf && R.pointA.col >= 0)
                {
                    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
                    gl.enableVertexAttribArray(R.pointA.col);
                    gl.vertexAttribPointer(R.pointA.col, 3, gl.FLOAT, false, 0, 0);
                }
                else if (R.pointA.col >= 0)
                {
                    gl.disableVertexAttribArray(R.pointA.col);
                }

                if (lodBuf)
                {
                    /* 元素缓冲是 VAO 状态，每个 VAO 都要绑一次 */
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lodBuf);
                }

                if (sfBuf)
                {
                    gl.bindBuffer(gl.ARRAY_BUFFER, sfBuf);
                    gl.enableVertexAttribArray(R.pointA.sf);
                    gl.vertexAttribPointer(R.pointA.sf, 1, gl.FLOAT, false, 0, 0);
                }
                else
                {
                    gl.disableVertexAttribArray(R.pointA.sf);
                }

                gl.bindVertexArray(null);
                return v;
            };

            /* 显示端抽稀：count 超过上限时按固定步长取点，
             * 用 ELEMENT_ARRAY_BUFFER 画 drawElements。
             * 步长采样对「沿轮廓排序的边点」等价于均匀降采样，不会聚成团。 */
            var lodCap = (global.MV.config && global.MV.config.pointCap) || 0;
            var lodBuf = null;
            var lodCount = 0;
            if (lodCap > 0 && d.count > lodCap)
            {
                var lodStride = Math.ceil(d.count / lodCap);
                lodCount = Math.floor(d.count / lodStride);
                var lodIdx = new Uint32Array(lodCount);
                for (var lq = 0; lq < lodCount; lq++) { lodIdx[lq] = lq * lodStride; }

                lodBuf = gl.createBuffer();
                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lodBuf);
                gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lodIdx, gl.STATIC_DRAW);
            }

            var vao2 = buildPointVao(null);
            var sfVao = null;
            var sfBufs = null;
            if (d.scalars && d.scalars.length > 0)
            {
                sfVao = [];
                sfBufs = [];
                for (var sfi = 0; sfi < d.scalars.length; sfi++)
                {
                    var sb = gl.createBuffer();
                    gl.bindBuffer(gl.ARRAY_BUFFER, sb);
                    gl.bufferData(gl.ARRAY_BUFFER, d.scalars[sfi].values, gl.STATIC_DRAW);
                    sfBufs.push(sb);
                    sfVao.push(buildPointVao(sb));
                }
            }

            layer.gpu = {
                refs: 1,
                vao: vao2,
                posBuffer: pbuf,
                auxBuffer: auxBuf,
                tagBuffer: tagBuf,
                colBuffer: colBuf,
                sfVao: sfVao,
                sfBuffer: sfBufs,
                lodBuffer: lodBuf,
                lodCount: lodCount,
                count: d.count
            };
        }

        // 上传后检查 GL 错误：显存不足 / 驱动拒绝时不要静默失败成白屏
        var upErr = gl.getError();
        if (upErr !== gl.NO_ERROR)
        {
            layer.gpu = null;
            layer._uploadFailed = true;
            if (renderHooks && renderHooks.notify)
            {
                renderHooks.notify('上传失败（GL 0x' + upErr.toString(16) + '）：' +
                    (layer.name || '图层') +
                    '，多为显存不足。可缩小数据量，或用 ?maxtri= / ?maxpts= 限制后重试');
            }
            if (renderHooks && renderHooks.refreshTree)
            {
                renderHooks.refreshTree();
            }
            return;
        }
    };

    /* 仅更新顶点位置缓冲，不重建 VAO / 索引 / 空间分块。
     *
     * 配准预览只是对顶点做刚体变换，拓扑完全没变；而 uploadLayer 会重新
     * buildIndexed + buildSpaceChunks + 全量索引越界自检 + 重建 buffer，
     * 单次就要二三十毫秒。预览每步走一遍，帧率必然崩。
     *
     * 只对"索引化且顶点来自 uniqVerts"的图层生效（STL 焊接路径），
     * 其余（散点、非焊接网格）返回 false，由调用方退回 uploadLayer。
     */
    Renderer.prototype.updateVertices = function (layer)
    {
        if (!this.ready || !layer || !layer.gpu) { return false; }

        var g = layer.gpu;
        var arr = g.uniqVerts;
        if (!arr || !g.posBuffer || !g.vao) { return false; }

        var gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);

        return true;
    };

    Renderer.prototype.releaseLayer = function (layer)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!gl || !g)
        {
            return;
        }
        layer.gpu = null;

        // 共享 GPU 资源（同一文件同时载入左右两侧）按引用计数释放
        if (g.refs && g.refs > 1)
        {
            g.refs--;
            return;
        }

        if (g.splat)
        {
            if (g.splat.worker) { g.splat.worker.terminate(); }
            if (g.splat.idxBuf) { gl.deleteBuffer(g.splat.idxBuf); }
            if (g.splat.cornerBuf) { gl.deleteBuffer(g.splat.cornerBuf); }
            if (g.splat.texPos) { gl.deleteTexture(g.splat.texPos); }
            if (g.splat.texScale) { gl.deleteTexture(g.splat.texScale); }
            if (g.splat.texRot) { gl.deleteTexture(g.splat.texRot); }
            if (g.splat.texSH) { gl.deleteTexture(g.splat.texSH); }
        }

        if (g.vao) { gl.deleteVertexArray(g.vao); }
        if (g.posBuffer) { gl.deleteBuffer(g.posBuffer); }
        if (g.auxBuffer) { gl.deleteBuffer(g.auxBuffer); }
        if (g.tagBuffer) { gl.deleteBuffer(g.tagBuffer); }
        if (g.colBuffer) { gl.deleteBuffer(g.colBuffer); }
        if (g.lodBuffer) { gl.deleteBuffer(g.lodBuffer); }
        if (g.lodLevels)
        {
            var seenLevelBuf = [];
            for (var lvi = 0; lvi < g.lodLevels.length; lvi++)
            {
                var lv = g.lodLevels[lvi];
                if (lv.vao && seenLevelBuf.indexOf(lv.vao) < 0)
                {
                    gl.deleteVertexArray(lv.vao); seenLevelBuf.push(lv.vao);
                }
                if (lv.posBuffer && seenLevelBuf.indexOf(lv.posBuffer) < 0)
                {
                    gl.deleteBuffer(lv.posBuffer); seenLevelBuf.push(lv.posBuffer);
                }
                if (lv.indexBuffer && seenLevelBuf.indexOf(lv.indexBuffer) < 0)
                {
                    gl.deleteBuffer(lv.indexBuffer); seenLevelBuf.push(lv.indexBuffer);
                }
            }
        }
        if (g.normalVao) { gl.deleteVertexArray(g.normalVao); }
        if (g.normalBuffer) { gl.deleteBuffer(g.normalBuffer); }
        if (g.wireVao) { gl.deleteVertexArray(g.wireVao); }
        if (g.wireBuffer) { gl.deleteBuffer(g.wireBuffer); }
        if (g.vertVao) { gl.deleteVertexArray(g.vertVao); }
        if (g.vertBuffer) { gl.deleteBuffer(g.vertBuffer); }
        if (g.sfVao)
        {
            for (var vi = 0; vi < g.sfVao.length; vi++)
            {
                gl.deleteVertexArray(g.sfVao[vi]);
            }
        }
        if (g.sfBuffer)
        {
            for (var bi = 0; bi < g.sfBuffer.length; bi++)
            {
                gl.deleteBuffer(g.sfBuffer[bi]);
            }
        }
        if (g.boundaryVao) { gl.deleteVertexArray(g.boundaryVao); }
        if (g.boundaryBuffer) { gl.deleteBuffer(g.boundaryBuffer); }
    };

    /* ---------------- 法向线段 ---------------- */
    Renderer.prototype.ensureNormals = function (layer, lengthScale)
    {
        if (!layer.gpu) { return; }
        var g = layer.gpu;

        /* 点云：从 data.normals 直接构造线段（起点=点，终点=点+法向×长度）。
         * 长度按 bbox 对角线比例，与点数无关。 */
        if (layer.data.kind === 'points')
        {
            var pn = layer.data.normals;
            if (!pn || !g.count) { return; }
            var pkey = 'pts|' + String(lengthScale) + '|' + layer.data.normalsStamp;
            if (g.normalVao && g.normalKey === pkey) { return; }
            if (g.normalVao)
            {
                this.gl.deleteVertexArray(g.normalVao);
                this.gl.deleteBuffer(g.normalBuffer);
                g.normalVao = null; g.normalBuffer = null;
            }
            var bb = layer.data.bbox;
            var pd = bb ? Math.sqrt((bb.max[0] - bb.min[0]) * (bb.max[0] - bb.min[0]) +
                                    (bb.max[1] - bb.min[1]) * (bb.max[1] - bb.min[1]) +
                                    (bb.max[2] - bb.min[2]) * (bb.max[2] - bb.min[2])) : 10;
            var plen = Math.max(1e-4, pd * 0.012 * lengthScale);
            var np = layer.data.positions;
            var nCount = Math.min(g.count, Math.floor(np.length / 3));
            var pout = new Float32Array(nCount * 12);
            for (var pf = 0; pf < nCount; pf++)
            {
                var s = pf * 3, d = pf * 12;
                var nx = pn[s], ny = pn[s + 1], nz = pn[s + 2];
                var nr = nx * 0.5 + 0.5, ng = ny * 0.5 + 0.5, nb = nz * 0.5 + 0.5;
                pout[d] = np[s]; pout[d + 1] = np[s + 1]; pout[d + 2] = np[s + 2];
                pout[d + 3] = nr; pout[d + 4] = ng; pout[d + 5] = nb;
                pout[d + 6] = np[s] + nx * plen;
                pout[d + 7] = np[s + 1] + ny * plen;
                pout[d + 8] = np[s + 2] + nz * plen;
                pout[d + 9] = nr; pout[d + 10] = ng; pout[d + 11] = nb;
            }
            var pgl = this.gl;
            var pvao = pgl.createVertexArray();
            pgl.bindVertexArray(pvao);
            var pbuf = pgl.createBuffer();
            pgl.bindBuffer(pgl.ARRAY_BUFFER, pbuf);
            pgl.bufferData(pgl.ARRAY_BUFFER, pout, pgl.STATIC_DRAW);
            pgl.enableVertexAttribArray(0);
            pgl.vertexAttribPointer(0, 3, pgl.FLOAT, false, 24, 0);
            pgl.enableVertexAttribArray(1);
            pgl.vertexAttribPointer(1, 3, pgl.FLOAT, false, 24, 12);
            pgl.bindVertexArray(null);
            g.normalVao = pvao;
            g.normalBuffer = pbuf;
            g.normalCount = nCount;
            g.normalKey = pkey;
            return;
        }

        if (layer.data.kind !== 'mesh') { return; }
        var key = String(lengthScale);
        if (g.normalVao && g.normalKey === key) { return; }
        if (g.normalVao)
        {
            this.gl.deleteVertexArray(g.normalVao);
            this.gl.deleteBuffer(g.normalBuffer);
            g.normalVao = null;
            g.normalBuffer = null;
        }

        /* 法向几何来自共享拓扑的 faces（每面 6 float：质心 + 单位法向）。
         * 展开成 12 float 交错缓冲（两端各 xyz+rgb），颜色由单位法向现算。
         * lengthScale 改变时只重算终点坐标，不重扫三角形。 */
        if (g.normalPending) { return; }
        g.normalPending = true;
        var self = this;
        this.ensureTopoAsync(layer, function (topo)
        {
            g.normalPending = false;
            if (layer.gpu !== g || !topo || !topo.faceCount) { return; }

            var src = topo.faces;
            var n = topo.faceCount;
            var out = new Float32Array(n * 12);
            var avgEdge = topo.avgEdge > 0 ? topo.avgEdge : 1;
            var len = avgEdge * 1.2 * lengthScale;

            for (var f = 0; f < n; f++)
            {
                var s0 = f * 6, d0 = f * 12;
                var cx = src[s0], cy = src[s0 + 1], cz = src[s0 + 2];
                var nx = src[s0 + 3], ny = src[s0 + 4], nz = src[s0 + 5];
                var nr = nx * 0.5 + 0.5, ng = ny * 0.5 + 0.5, nb = nz * 0.5 + 0.5;
                out[d0] = cx; out[d0 + 1] = cy; out[d0 + 2] = cz;
                out[d0 + 3] = nr; out[d0 + 4] = ng; out[d0 + 5] = nb;
                out[d0 + 6] = cx + nx * len;
                out[d0 + 7] = cy + ny * len;
                out[d0 + 8] = cz + nz * len;
                out[d0 + 9] = nr; out[d0 + 10] = ng; out[d0 + 11] = nb;
            }

            var gl = self.gl;
            var vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            var buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, out, gl.STATIC_DRAW);
            var strideN = 6 * 4;
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 3, gl.FLOAT, false, strideN, 0);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 3, gl.FLOAT, false, strideN, 12);
            gl.bindVertexArray(null);

            g.normalVao = vao;
            g.normalBuffer = buf;
            g.normalCount = n;
            g.normalKey = key;
            renderHooks.invalidate();
        });
    };

    /* ---------------- 网格 / 坐标轴 ---------------- */
    Renderer.prototype.ensureGrid = function (bbox)
    {
        var gl = this.gl;
        var B = global.MV.math.BBox;
        var c = B.center(bbox);
        var size = B.size(bbox);
        var extent = Math.max(size[0], size[1], size[2]);
        if (!(extent > 0))
        {
            extent = 100;
        }

        var raw = extent / 8;
        var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
        var norm = raw / pow;
        var step = (norm < 2 ? 2 : (norm < 5 ? 5 : 10)) * pow;

        var z = bbox.min[2];
        var half = Math.ceil(extent * 0.8 / step) * step;
        var cx = c[0], cy = c[1];

        var key = [step.toFixed(6), half.toFixed(6), z.toFixed(6), cx.toFixed(6), cy.toFixed(6)].join('|');
        if (this.gridCache.key === key && this.gridCache.buffer)
        {
            return;
        }

        var pts = [];
        for (var v = -half; v <= half + 1e-9; v += step)
        {
            pts.push(cx + v, cy - half, z, cx + v, cy + half, z);
            pts.push(cx - half, cy + v, z, cx + half, cy + v, z);
        }

        if (this.gridCache.buffer)
        {
            gl.deleteBuffer(this.gridCache.buffer);
        }
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pts), gl.STATIC_DRAW);

        var vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.enableVertexAttribArray(this.lineA.pos);
        gl.vertexAttribPointer(this.lineA.pos, 3, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        if (this.gridCache.vao)
        {
            gl.deleteVertexArray(this.gridCache.vao);
        }

        this.gridCache = {
            key: key,
            buffer: buf,
            vao: vao,
            count: pts.length / 3,
            step: step
        };
    };

    Renderer.prototype.ensureAxis = function (len)
    {
        var gl = this.gl;
        if (this.axisBuffer && this.axisLen === len)
        {
            return;
        }
        if (this.axisBuffer)
        {
            gl.deleteVertexArray(this.axisBuffer);
            gl.deleteBuffer(this.axisBufData);
        }
        var vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
            0, 0, 0, len, 0, 0,
            0, 0, 0, 0, len, 0,
            0, 0, 0, 0, 0, len
        ]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.lineA.pos);
        gl.vertexAttribPointer(this.lineA.pos, 3, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        this.axisBuffer = vao;
        this.axisBufData = buf;
        this.axisLen = len;
    };

    /* ---------------- 绘制 ---------------- */
    /* 图层的预览变换：配准面板在应用前用它实时预览，不改动顶点数据 */
    /* 图层模型矩阵（配准预览用）。
     *
     * ⚠ 必须转置：项目内部的 4×4 都是【行主序】（平移在 m[3]、m[7]、m[11]，
     * 见 xformPoints 的 x' = m0*x + m1*y + m2*z + m3），
     * 而 GLSL 的 mat4 是【列主序】。直接传过去，平移会被当成「最后一行」，
     * 齐次坐标的 w 被破坏 → 顶点全部塌到屏幕外一点，
     * 整层点云一个像素都画不出来。
     *
     * 表现极具迷惑性：单位阵（对称）正常，**任何带平移的预览都让图层消失**；
     * 而配准正是靠平移把目标搬到参考上 —— 于是「一点运行，目标就没了」。
     * 端到端实测：平移 X+300 时像素数 769 → 0，转置后恢复正常。
     *
     * 结果按引用缓存：setGpuPreview 每次都新建数组，缓存自然失效，
     * 不会每帧重复转置。 */
    Renderer.prototype.modelOf = function (layer)
    {
        var m = (layer && layer.previewMat) ? layer.previewMat : null;
        if (!m) { return IDENT4; }

        if (this._pmSrc !== m)
        {
            var t = new Float32Array(16);
            for (var r = 0; r < 4; r++)
            {
                for (var c = 0; c < 4; c++)
                {
                    t[c * 4 + r] = m[r * 4 + c];
                }
            }
            this._pmSrc = m;
            this._pmT = t;
        }
        return this._pmT;
    };

    Renderer.prototype.drawMesh = function (layer, mvp, viewM, color, shade, noStat, backCol, backShade, view)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || !g.triCount)
        {
            return;
        }

        /* 开线框时把面片深度整体后移极小量（polygonOffset），
         * 线框按原深度用 LEQUAL 通过共面测试；被其它面片挡住的边仍然失败。
         * 不用裁剪空间深度 bias：远端深度精度不足时会把背面线也放出来。 */
        /* 开线框时把面片压暗一档（shaded with edges 的常规做法）。
         * 线框是固定的高亮白，面片不压暗的话白线压在亮蓝 / 亮橙面上会糊；
         * 压暗到 55%：荧光青线要"跳出来"，靠的就是面片够暗。
         * 这也是 CAD 里 frame/edges 模式的常见观感（暗面 + 亮线）。 */
        if (layer.showWire)
        {
            color = [color[0] * 0.55, color[1] * 0.55, color[2] * 0.55, color[3]];
        }

        gl.useProgram(this.meshP);
        gl.uniformMatrix4fv(this.meshU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.meshU.uModel, false, this.modelOf(layer));
        gl.uniformMatrix4fv(this.meshU.uView, false, viewM);
        gl.uniform4fv(this.meshU.uColor, color);
        // 双面一次绘制：背面用 uBackColor / uBackShade（见 drawMeshLayer 快路径）
        gl.uniform4fv(this.meshU.uBackColor, backCol || color);
        gl.uniform1i(this.meshU.uBackShade, (backShade === undefined || backShade === null) ? shade : backShade);
        gl.uniform1i(this.meshU.uTwoSided, backCol ? 1 : 0);
        gl.uniform3fv(this.meshU.uLightView, this.lightView || [0, 0, 1]);
        gl.uniform1i(this.meshU.uShade, shade);
        gl.uniform1i(this.meshU.uUseVC, g.useVertexColor ? 1 : 0);

        // 分块 + 视锥剔除（?cull=0 可关闭以便对比）
        var cullCfg = !(global.MV.config && global.MV.config.cull === false);
        // 有预览变换时不能按旧 bbox 判断可见性：chunks 的 bbox 是原始位置，
        // 而顶点会被 uModel 搬走，按旧位置判断会把真正可见的块误剔除。
        // 但必须仍然走「分块」这条绘制路径 —— 整体那条用 g.triCount * 3 作索引数，
        // 与实际索引缓冲的长度不一定一致，切过去会导致模型大面积缺失。
        var testVisible = cullCfg && !layer.previewMat;

        /* 全量几何 + 可见性剔除：所有 chunk 都是原始拓扑，不做有损简化。
         * 视锥外的块整体跳过；视锥内按到相机距离近→远排序提交，
         * 让 GPU Early-Z 尽早淘汰被遮挡片元（正确性与 LOD 无关）。 */
        var eye = (view && view.camera && view.camera.getPosition)
            ? view.camera.getPosition() : null;
        var drawnTris = 0;
        var drawnChunks = 0;
        var tiles = g.chunks;

        var wireOffset = !!layer.showWire && !layer.previewMat;
        var wasPoly = wireOffset ? gl.isEnabled(gl.POLYGON_OFFSET_FILL) : false;
        var polyFactor = wireOffset ? gl.getParameter(gl.POLYGON_OFFSET_FACTOR) : 0;
        var polyUnits = wireOffset ? gl.getParameter(gl.POLYGON_OFFSET_UNITS) : 0;
        if (wireOffset)
        {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            gl.polygonOffset(1.0, 1.0);   // 正偏移 = 面片深度后移
        }
        if (tiles && tiles.length > 1)
        {
            var planes = frustumFromMVP(mvp);
            var visible = [];
            for (var ci3 = 0; ci3 < tiles.length; ci3++)
            {
                var ch = tiles[ci3];
                if (!ch.count || (testVisible && !aabbVisible(ch, planes))) { continue; }
                var ccx = (ch.mnx + ch.mxx) * 0.5;
                var ccy = (ch.mny + ch.mxy) * 0.5;
                var ccz = (ch.mnz + ch.mxz) * 0.5;
                var d2 = 0;
                if (eye)
                {
                    var dx = ccx - eye[0], dy = ccy - eye[1], dz = ccz - eye[2];
                    d2 = dx * dx + dy * dy + dz * dz;
                }
                visible.push({ ch: ch, d2: d2 });
            }
            /* 近→远排序：先画近处写深度，远处被覆盖的片元被 Early-Z 丢弃。 */
            if (eye && visible.length > 1)
            {
                visible.sort(function (a, b) { return a.d2 - b.d2; });
            }
            gl.bindVertexArray(g.vao);
            for (var vi = 0; vi < visible.length; vi++)
            {
                var vch = visible[vi].ch;
                gl.drawElements(gl.TRIANGLES, vch.count, gl.UNSIGNED_INT, vch.offset);
                drawnTris += vch.count / 3;
            }
            drawnChunks = visible.length;
            this.stats.lod0 = visible.length;
            this.stats.chunksDrawn = (this.stats.chunksDrawn || 0) + drawnChunks;
            this.stats.chunksTotal = (this.stats.chunksTotal || 0) + tiles.length;
        }
        else
        {
            gl.bindVertexArray(g.vao);
            gl.drawElements(gl.TRIANGLES, g.triCount * 3, gl.UNSIGNED_INT, 0);
            drawnTris = g.triCount;
            this.stats.chunksDrawn = (this.stats.chunksDrawn || 0) + 1;
            this.stats.chunksTotal = (this.stats.chunksTotal || 0) + 1;
        }
        gl.bindVertexArray(null);

        if (wireOffset)
        {
            if (wasPoly)
            {
                gl.polygonOffset(polyFactor, polyUnits);
            }
            else
            {
                gl.disable(gl.POLYGON_OFFSET_FILL);
            }
        }

        if (!noStat)
        {
            this.stats.triangles += drawnTris;
        }
        this.stats.draws++;
        this.stats.meshCalls++;
    };

    /* 按图层当前完整状态绘制网格（面片正/反面、线框、顶点、法向） */
    Renderer.prototype.drawMeshLayer = function (layer, mvp, viewM, ctx, alpha, view)
    {
        var gl = this.gl;
        var col = [layer.colorRgb[0], layer.colorRgb[1], layer.colorRgb[2], alpha];

        /* 当前视口「每毫米多少像素」：线框/顶点是否值得画由它决定 */
        var pxPerMm = 0;
        if (view && view.camera && view.h > 0)
        {
            var fovY = view.camera.fovY || view.camera.fov || 0.785;
            pxPerMm = view.h / (2 * Math.max(1e-6, view.camera.distance) * Math.tan(fovY / 2));
        }

        /* 预览态（layer.previewMat 存在）只画面片。
         * 线框 / 顶点 / 法向 / 边界这些辅助路径在顶点被 uModel 大幅移动后
         * 会出现退化三角形（表现为贯穿全屏的细条），而且它们对"看配准效果"
         * 没有帮助。跳过它们既能消除伪影，也省一半绘制量。 */
        if (layer.previewMat)
        {
            if (layer.showFaces)
            {
                gl.disable(gl.CULL_FACE);
                var bc2 = layer.backColorRgb || [0.42, 0.44, 0.47];
                var backCol2 = [bc2[0], bc2[1], bc2[2], alpha];
                var backShade2 = (layer.shadeMode === 2) ? 0 : layer.shadeMode;
                if (layer.shadeMode === 2) { backCol2 = [0, 0, 0, alpha]; }
                this.drawMesh(layer, mvp, viewM, col, layer.shadeMode, false, backCol2, backShade2, view);
            }
            return;
        }

        if (layer.showFaces)
        {
            // 正面 / 背面分两遍绘制：绕序由 GPU 判定，两面颜色各自独立
            var bc = layer.backColorRgb || [0.42, 0.44, 0.47];
            var backCol = [bc[0], bc[1], bc[2], alpha];
            var shade = layer.shadeMode;
            var backShade = shade;

            if (shade === 2)
            {
                // 按法向模式：正面显示法向 RGB，背面直接黑
                backShade = 0;
                backCol = [0, 0, 0, alpha];
            }

            if (alpha >= 0.999)
            {
                // 快路径：不透明图层一次绘制，正/背面由着色器按 gl_FrontFacing 选色
                // （原先是剔除背面画一遍 + 剔除正面再画一遍，绘制量是两倍）
                gl.disable(gl.CULL_FACE);
                this.drawMesh(layer, mvp, viewM, col, shade, false, backCol, backShade, view);
            }
            else
            {
                // 半透明：仍需两遍（先背面后正面），保证混合顺序
                gl.enable(gl.CULL_FACE);
                gl.cullFace(gl.BACK);
                this.drawMesh(layer, mvp, viewM, col, shade, false, null, null, view);
                gl.cullFace(gl.FRONT);
                this.drawMesh(layer, mvp, viewM, backCol, backShade, true, null, null, view);
                gl.disable(gl.CULL_FACE);
            }
        }
        var g0 = layer.gpu;

        /* 线框不在这里画：改为 renderFrame 末尾的 overlay 统一绘制，
         * 保证任意角度都完整显示、不被后续图层面片覆盖。 */
        // 边界线不在这里画：由 renderFrame 在本视图末尾统一绘制（避免被面片绘制状态影响）
        if (layer.showVerts)
        {
            this.drawVerts(layer, mvp, ctx, alpha);   // 全量，不做密度剔除
            if (g0)
            {
                this.stats.vertPoints = (this.stats.vertPoints || 0) +
                    (g0.vertDrawCount || g0.vertCount || 0);
            }
        }
        if (layer.showNormals)
        {
            this.ensureNormals(layer, layer.normalLen);
            this.drawNormals(layer, mvp, Math.min(1, alpha + 0.15));
        }
    };

    /* ==========================================================================
       网格拓扑（半边信息）：一次遍历同时产出
         · edges    ：所有唯一边（线框）
         · boundary ：只被一个面使用的边（开放边 / 缺陷）
         · faces    ：面法向与质心（法向显示）
         · avgEdge  ：平均边长（法向线长度）
       改前四个 ensure* 各自重扫一遍三角形：线框用 Set、边界用字符串 key 重新焊接、
       法向又单独扫一遍算叉积和边长。这里合并为一次遍历，并复用载入时 analyzeMesh
       已算好的 data.remap 做焊接 id（零哈希、零字符串）。
       ========================================================================== */
    /* 线框/法向共享的拓扑：分帧异步生成 + 进度条，不阻塞渲染。
     * HTTP 与 file:// 统一走主线程分帧（computeTopoAsync），保证进度条一致；
     * 多次请求（线框+法向同时勾选）通过 waiters 队列共享同一次计算。 */
    Renderer.prototype.ensureTopoAsync = function (layer, onReady)
    {
        var g = layer.gpu, d = layer.data;
        if (!g || !d || d.kind !== 'mesh' || !g.triCount) { onReady(null); return; }
        if (g.topo) { onReady(g.topo); return; }
        if (d.topo) { g.topo = d.topo; onReady(g.topo); return; }
        if (g.topoPendingAsync)
        {
            g.topoWaiters.push(onReady);
            return;
        }

        /* 与 GPU posBuffer 共用同一顶点表 / 面索引，避免裁剪后 soup 与焊接表混用。 */
        var verts = g.uniqVerts || null;
        var triIdx = g.srcIndex || null;
        if (!verts || !triIdx || verts.length < 3 || triIdx.length < g.triCount * 3)
        {
            var built = buildIndexed(d.positions, false);
            verts = built.verts;
            triIdx = built.idx;
        }
        if (!global.MV.topology || !global.MV.topology.computeTopoAsync)
        {
            onReady(null);
            return;
        }

        g.topoPendingAsync = true;
        g.topoWaiters = [onReady];
        renderHooks.progress(true, '生成线框/法向', 0, 'topo');
        global.MV.topology.computeTopoAsync(
            verts, triIdx, g.triCount,
            function (frac)
            {
                renderHooks.progress(true,
                    '生成线框/法向 · ' + Math.round(frac * 100) + '%', frac, 'topo');
            },
            function (topo)
            {
                g.topoPendingAsync = false;
                renderHooks.progress(false, '', undefined, 'topo');
                if (layer.gpu !== g) { return; }   // 图层已释放
                g.topo = topo;
                var waiters = g.topoWaiters || [];
                g.topoWaiters = [];
                for (var w = 0; w < waiters.length; w++) { waiters[w](topo); }
            });
    };

    /* 拓扑默认不在导入时算；小网格仍可在 file:// 下用 prewireQueue 分帧兜底。
     * 线框/法向/边界均走 ensureTopoAsync / computeBoundaryAsync，算完 invalidate 重绘。 */
    function pumpPrewireSync()
    {
        if (!prewireQueue.length) { return; }
        var layer = prewireQueue.shift();
        var R = prewireRenderer;
        global.setTimeout(function ()
        {
            try
            {
                if (R && layer.gpu && layer.gpu.triCount && !layer.gpu.topo)
                {
                    R.ensureWire(layer);            // 同步兜底（file:// 大网格）
                }
            }
            catch (e) { /* ignore */ }
            finally
            {
                if (prewireQueue.length) { global.setTimeout(pumpPrewireSync, 16); }
            }
        }, 0);
    }

    var prewireQueue = [];
    var prewireRenderer = null;
    var PREWIRE_MAX_TRI = 5000000;

    Renderer.prototype.schedulePrewire = function (layer)
    {
        var g = layer && layer.gpu;
        if (!g || layer.kind !== 'mesh' || !g.triCount ||
            g.triCount > PREWIRE_MAX_TRI || g.topo)
        {
            return;
        }
        /* http(s) 下 Worker 已产出 data.topo，无需预构建；只有 file:// 回退才排队。 */
        if (layer.data && layer.data.topo) { return; }
        if (prewireQueue.indexOf(layer) >= 0) { return; }
        prewireRenderer = this;
        prewireQueue.push(layer);
        global.setTimeout(pumpPrewireSync, 0);
    };

    /* 线框：上传拓扑去重后的边索引，全部面、不抽稀。 */
    Renderer.prototype.ensureWire = function (layer)
    {
        var g = layer.gpu;
        if (!g || !g.triCount || g.wireVao || g.wirePending) { return; }
        g.wirePending = true;
        var self = this;
        this.ensureTopoAsync(layer, function (topo)
        {
            g.wirePending = false;
            if (layer.gpu !== g || !topo || !topo.edgeCount) { return; }
            var gl = self.gl;
            var vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuffer);
            gl.enableVertexAttribArray(self.lineA.pos);
            gl.vertexAttribPointer(self.lineA.pos, 3, gl.FLOAT, false, 0, 0);
            var ebo = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, topo.edges, gl.STATIC_DRAW);
            gl.bindVertexArray(null);

            g.wireVao = vao;
            g.wireBuffer = ebo;
            g.wireCount = topo.edgeCount * 2;
            renderHooks.invalidate();
        });
    };

    Renderer.prototype.drawWire = function (layer, mvp, overlay, alpha, colorRgb)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g)
        {
            return;
        }
        this.ensureWire(layer);
        if (!g.wireVao)
        {
            return;
        }

        /* overlay = true：由 renderFrame 在所有面片之后统一绘制。
         * 深度测试保持开启：面片已用 polygonOffset(1,1) 后移，线框按原深度
         * 配合 LEQUAL 显示共面边；被其它面片挡住的边仍然失败。
         * 关闭面片时的独立线框仍是 X-ray，显示所有边。 */
        var xray = !overlay && !layer.showFaces;
        if (xray)
        {
            gl.disable(gl.DEPTH_TEST);
        }
        else
        {
            gl.enable(gl.DEPTH_TEST);
        }
        if (overlay)
        {
            gl.depthFunc(gl.LEQUAL);
        }

        var wc = colorRgb || layer.wireColorRgb || [0.20, 0.62, 0.95];
        var wa = (alpha === undefined) ? 1.0 : alpha;
        gl.useProgram(this.lineP);
        gl.uniformMatrix4fv(this.lineU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.lineU.uModel, false, this.modelOf(layer));
        /* 不再用裁剪空间深度 bias：远端深度精度不足时会把背面线也放出来。
         * 共面关系由面片的 polygonOffset(1,1) + 这里 LEQUAL 解决。 */
        gl.uniform1f(this.lineU.uDepthBias, 0.0);
        gl.uniform4f(this.lineU.uColor, wc[0], wc[1], wc[2], wa);
        gl.bindVertexArray(g.wireVao);
        gl.drawElements(gl.LINES, g.wireCount, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);

        if (overlay)
        {
            gl.depthFunc(gl.LESS);
        }
        else if (xray)
        {
            gl.enable(gl.DEPTH_TEST);
        }

        this.stats.draws++;
        this.stats.wireCalls++;
        this.stats.wireLines = (this.stats.wireLines || 0) + g.wireCount / 2;
    };

    /* 边界边：只被一个三角形使用的边（模型开放边界 / 破洞），按需一次性计算。
     * 分帧异步 + 进度条：唯一需要全局去重的拓扑量，大网格同步跑会卡死主线程，
     * 故 computeBoundaryAsync 每 20 万面让出一帧，进度条才能刷新。 */
    Renderer.prototype.ensureBoundary = function (layer)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || !g.triCount || g.boundaryVao || g.boundaryDone || g.boundaryPending)
        {
            return;
        }
        g.boundaryDone = true;

        var notifyStat = function ()
        {
            try { renderHooks.refreshProps(); } catch (e) { /* ignore */ }
        };

        /* 边界是唯一需要全局去重的拓扑量，单独按需计算（computeTopo 已不再算它）。
         * 与线框一样必须用 GPU 正在用的顶点表 / 面索引。 */
        var d = layer.data;
        var verts = g.uniqVerts || null;
        var triIdx = g.srcIndex || null;
        if ((!verts || !triIdx || triIdx.length < g.triCount * 3) ||
            !global.MV.topology || !global.MV.topology.computeBoundaryAsync)
        {
            g.boundaryEdges = 0;
            notifyStat();
            return;
        }

        g.boundaryPending = true;
        renderHooks.progress(true, '统计边界边', 0, 'boundary');
        var self = this;
        global.MV.topology.computeBoundaryAsync(
            verts, triIdx, g.triCount,
            function (frac)
            {
                renderHooks.progress(true,
                    '统计边界边 · ' + Math.round(frac * 100) + '%', frac, 'boundary');
            },
            function (bTopo, errMsg)
            {
                g.boundaryPending = false;
                renderHooks.progress(false, '', undefined, 'boundary');
                /* 计算期间图层可能被释放/替换：此时 g 已失效，只丢弃结果。 */
                if (layer.gpu !== g) { return; }
                if (!bTopo)
                {
                    /* 超上限等错误：显式提示，不静默给出错误边界 */
                    g.boundaryEdges = 0;
                    if (errMsg && global.MV.ui && global.MV.ui.setInfo)
                    {
                        global.MV.ui.setInfo(errMsg, false, 'fail');
                    }
                    notifyStat();
                    return;
                }
                if (!bTopo.boundaryEdges)
                {
                    g.boundaryEdges = 0;
                    notifyStat();
                    return;
                }

                var vao = gl.createVertexArray();
                gl.bindVertexArray(vao);
                gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuffer);
                gl.enableVertexAttribArray(self.lineA.pos);
                gl.vertexAttribPointer(self.lineA.pos, 3, gl.FLOAT, false, 0, 0);
                var ebo = gl.createBuffer();
                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
                gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, bTopo.boundary, gl.STATIC_DRAW);
                gl.bindVertexArray(null);

                g.boundaryVao = vao;
                g.boundaryBuffer = ebo;
                g.boundaryCount = bTopo.boundaryEdges * 2;
                g.boundaryEdges = bTopo.boundaryEdges;
                notifyStat();
                renderHooks.invalidate();
            });
    };

    Renderer.prototype.drawBoundary = function (layer, mvp, alpha)
    {
        var gl = this.gl;
        var ba = (alpha === undefined) ? 1.0 : alpha;
        this.stats.boundaryCalls++;
        var g = layer.gpu;
        if (!g)
        {
            return;
        }
        this.ensureBoundary(layer);
        if (!g.boundaryVao)
        {
            return;
        }

        // 边界属于"检查用"的辅助线：绘制时关闭深度测试，保证任何视角都完整可见
        gl.disable(gl.DEPTH_TEST);

        // 抬升量按模型尺度取（约 3e-4 半径）：足以压过面片，又不会穿透薄板背面
        var bc = layer.boundaryColorRgb || [0.13, 0.83, 0.93];
        gl.useProgram(this.lineP);
        gl.uniformMatrix4fv(this.lineU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.lineU.uModel, false, this.modelOf(layer));
        // 裁剪空间前移（乘 w 等价于按视距等比前移），远近视角都稳定可见
        gl.uniform1f(this.lineU.uDepthBias, 0.0008);
        gl.uniform4f(this.lineU.uColor, bc[0], bc[1], bc[2], ba);

        // 关键：默认 depthFunc 是 LESS，线与面片深度相等时会被判为"更远"而丢弃；
        // 改成 LEQUAL 让共面的边界线稳定通过（只放行相等或更近，不会穿透背面）
        gl.depthFunc(gl.LEQUAL);
        gl.bindVertexArray(g.boundaryVao);
        gl.drawElements(gl.LINES, g.boundaryCount, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);
        gl.depthFunc(gl.LESS);

        gl.enable(gl.DEPTH_TEST);

        this.stats.draws++;
    };

    /* ---------------- 编辑选区预览（半透明高亮待拆分部分） ---------------- */
    Renderer.prototype.setPreview = function (geo)
    {
        var gl = this.gl;
        var self = this;

        this.previewGeo = geo || null;
        this.previewCount = 0;
        this.previewRemCount = 0;
        this.previewOverlayId = (geo && geo.layerId) || null;
        this.previewColor = (geo && geo.color) || [0.44, 0.67, 0.93];
        this.previewBackColor = (geo && geo.backColor) || [0.42, 0.44, 0.47];
        this.previewShade = (geo && geo.shade) || 0;

        var olds = [this.previewVao, this.previewRemVao];
        var oldb = [this.previewBuffer, this.previewRemBuffer];
        for (var i = 0; i < olds.length; i++)
        {
            if (olds[i]) { gl.deleteVertexArray(olds[i]); }
            if (oldb[i]) { gl.deleteBuffer(oldb[i]); }
        }
        this.previewVao = null;
        this.previewRemVao = null;
        this.previewBuffer = null;
        this.previewRemBuffer = null;

        if (!geo)
        {
            return;
        }

        var isPoints = geo.kind === 'points';
        var loc = isPoints ? this.pointA.pos : this.meshA.pos;

        function makeVao(positions)
        {
            var vao = gl.createVertexArray();
            var buf = gl.createBuffer();
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);
            return { vao: vao, buf: buf, n: positions.length / 3 };
        }

        // 选中部分（高亮）
        var segPos = (geo.seg && geo.seg.positions) || (isPoints ? geo.positions : null);
        if (segPos && segPos.length)
        {
            var a = makeVao(segPos);
            this.previewVao = a.vao;
            this.previewBuffer = a.buf;
            this.previewCount = a.n;
        }

        // 剩余部分（原色）—— 只有网格才有
        if (!isPoints && geo.rem && geo.rem.positions && geo.rem.positions.length)
        {
            var b = makeVao(geo.rem.positions);
            this.previewRemVao = b.vao;
            this.previewRemBuffer = b.buf;
            this.previewRemCount = b.n;
        }

        self.previewCalls = 0;
    };

    Renderer.prototype.drawPreviewSeg = function (mvp, viewM, ctx)
    {
        this.previewCalls = (this.previewCalls || 0) + 1;
        var geo = this.previewGeo;
        if (!geo || !this.previewCount || !this.previewVao)
        {
            return;
        }

        var gl = this.gl;
        // 高亮纯色覆盖，但保留正确遮挡：
        //   不透明            → 与原始三角形不会混色
        //   LEQUAL + 偏移     → 与原始三角形共面时能覆盖（切片后顶点不同，深度有微小差异）
        //   不关深度测试      → 真正挡在前面的几何会正确遮住高亮
        gl.disable(gl.BLEND);
        gl.depthMask(false);
        gl.depthFunc(gl.LEQUAL);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(-1.0, -2.0);
        gl.disable(gl.CULL_FACE);

        if (!this.previewVao || !this.previewCount)
        {
            gl.disable(gl.POLYGON_OFFSET_FILL);
            gl.depthFunc(gl.LESS);
            gl.depthMask(true);
            return;
        }
        gl.bindVertexArray(this.previewVao);

        if (geo.kind === 'points')
        {
            gl.useProgram(this.pointP);
            gl.uniformMatrix4fv(this.pointU.uMVP, false, mvp);
            gl.uniformMatrix4fv(this.pointU.uModel, false, IDENT4);
            gl.uniformMatrix4fv(this.pointU.uView, false, viewM);
            gl.uniform1f(this.pointU.uPointSize, 4 * ((ctx && ctx.dpr) || 1));
            gl.uniform1f(this.pointU.uDepthBias, -0.00002);
            gl.uniform1i(this.pointU.uColorMode, 0);
            gl.uniform4f(this.pointU.uColor, 0.10, 0.95, 0.85, 1.0);
            gl.uniform1f(this.pointU.uZMin, 0);
            gl.uniform1f(this.pointU.uZMax, 1);
            gl.uniform1f(this.pointU.uSFMin, 0);
            gl.uniform1f(this.pointU.uSFMax, 1);
            gl.uniform1i(this.pointU.uRamp, 0);
            gl.uniform1f(this.pointU.uAlpha, 0.95);
            gl.uniform1i(this.pointU.uRound, 0);
            if (this.pointA.sf >= 0)
            {
                gl.disableVertexAttribArray(this.pointA.sf);
                gl.vertexAttrib1f(this.pointA.sf, 0);
            }
            gl.drawArrays(gl.POINTS, 0, this.previewCount);
        }
        else
        {
            gl.useProgram(this.meshP);
            gl.uniformMatrix4fv(this.meshU.uMVP, false, mvp);
            gl.uniformMatrix4fv(this.meshU.uModel, false, IDENT4);
            gl.uniformMatrix4fv(this.meshU.uView, false, viewM);
            if (this.meshU.uTwoSided) { gl.uniform1i(this.meshU.uTwoSided, 0); }
            gl.uniform4f(this.meshU.uColor, 0.10, 0.95, 0.85, 1.0);
            gl.uniform3fv(this.meshU.uLightView, this.lightView || [0, 0, 1]);
            gl.uniform1i(this.meshU.uShade, 0);
            gl.drawArrays(gl.TRIANGLES, 0, this.previewCount);
        }

        gl.bindVertexArray(null);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        this.stats.draws++;
    };

    /* 顶点：把网格的三角形顶点作为点绘制（超过上限时按步长抽稀） */
    Renderer.prototype.ensureVerts = function (layer)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || g.vertVao || !g.triCount)
        {
            return;
        }

        // 全量顶点：posBuffer 里已是去重顶点，直接 0..vertCount-1
        var total = g.vertCount || (g.triCount * 3);
        var idx = new Uint32Array(total);
        for (var i = 0; i < total; i++)
        {
            idx[i] = i;
        }

        var vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, g.posBuffer);
        gl.enableVertexAttribArray(this.pointA.pos);
        gl.vertexAttribPointer(this.pointA.pos, 3, gl.FLOAT, false, 0, 0);
        var ibo = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
        gl.bindVertexArray(null);

        g.vertVao = vao;
        g.vertBuffer = ibo;
        g.vertDrawCount = total;
    };

    Renderer.prototype.drawVerts = function (layer, mvp, ctx, alpha)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g)
        {
            return;
        }
        this.ensureVerts(layer);
        if (!g.vertVao)
        {
            return;
        }

        gl.useProgram(this.pointP);
        gl.uniformMatrix4fv(this.pointU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.pointU.uModel, false, this.modelOf(layer));
        var vc = layer.vertColorRgb || [0.95, 0.95, 0.98];
        /* 点径上限：放到 24px 时 10 万个点就是几千万片元，纯 overdraw */
        /* 顶点标记默认比点云大 1.5px：同时打开面片/线框/顶点/边界时，
         * 3px 的点被线框和法向一挤就看不见了。上限仍受 VERT_MAX_PX 约束。 */
        var vptPx = (Math.max(4, (layer.pointSize || 3) + 1.5))
            * (ctx.dpr || 1) * ctx.settings.pointScale;
        gl.uniform1f(this.pointU.uPointSize, Math.min(vptPx, VERT_MAX_PX * (ctx.dpr || 1)));
        /* 网格顶点与面片同深度，正面看会被面片挡住；轻微前移即可。 */
        var meshBias = (layer.data && layer.data.kind === 'mesh') ? 0.00035 : 0;
        /* 预览态（配准过程中 layer.previewMat 存在）必须往前顶一点点。
         *
         * 两片点云对齐后几乎完全重合，深度值相同；参考先画并写了深度，
         * 目标后画时由于多乘了一个 uModel，浮点上略「远」，LEQUAL 判定失败 ——
         * 实测：预览期间目标只剩 8~10 个像素，肉眼就是「目标没了」。
         * 0.0006 与线框用的 0.0008 同量级，视觉上看不出位移。 */
        gl.uniform1f(this.pointU.uDepthBias,
            meshBias + (layer.previewMat ? 0.0006 : 0));
        gl.uniform1i(this.pointU.uColorMode, 0);
        gl.uniform3f(this.pointU.uColor, vc[0], vc[1], vc[2]);
        gl.uniform1f(this.pointU.uZMin, layer.data.bbox.min[2]);
        gl.uniform1f(this.pointU.uZMax, layer.data.bbox.max[2]);
        gl.uniform1f(this.pointU.uAlpha, alpha);
        gl.uniform1i(this.pointU.uRound, 1);
        gl.bindVertexArray(g.vertVao);
        gl.drawElements(gl.POINTS, g.vertDrawCount || g.vertCount, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);

        this.stats.draws++;
        this.stats.vertCalls++;
    };

    Renderer.prototype.drawPoints = function (layer, mvp, viewM, pointSize, alpha, round)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || !g.count)
        {
            return;
        }

        var mode = layer.pointColorMode || 0;
        if (mode === 2 && !layer.data.normals) { mode = 0; }
        if (mode === 4 && !(layer.data.colors && g.colBuffer)) { mode = 0; }
        if (mode === 5 && !(layer.data.scalars && layer.data.scalars.length && g.sfVao)) { mode = 0; }
        if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 4 && mode !== 5) { mode = 0; }

        var vao = g.vao;
        var sfMin = 0;
        var sfMax = 1;
        var scMin = 0;
        var scMax = 1;
        if (mode === 5)
        {
            var si = layer.sfIndex || 0;
            if (si >= g.sfVao.length) { si = 0; }
            vao = g.sfVao[si];

            var sf = layer.data.scalars[si];

            // 显示范围（display）：超出即视为越界
            sfMin = (typeof layer.sfMin === 'number' && isFinite(layer.sfMin)) ? layer.sfMin : sf.min;
            sfMax = (typeof layer.sfMax === 'number' && isFinite(layer.sfMax)) ? layer.sfMax : sf.max;
            if (!(sfMax > sfMin))
            {
                sfMax = sfMin + 1;
            }

            // 颜色范围（saturation）：色带在这段区间上铺满
            // 留空时取数据全范围，而不是显示范围 —— 否则拖显示范围三角时颜色映射会跟着一起缩放
            scMin = (typeof layer.sfColMin === 'number' && isFinite(layer.sfColMin)) ? layer.sfColMin : sf.min;
            scMax = (typeof layer.sfColMax === 'number' && isFinite(layer.sfColMax)) ? layer.sfColMax : sf.max;
            if (!(scMax > scMin))
            {
                scMax = scMin + 1;
            }
        }

        gl.useProgram(this.pointP);
        gl.uniformMatrix4fv(this.pointU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.pointU.uModel, false, this.modelOf(layer));
        gl.uniformMatrix4fv(this.pointU.uView, false, viewM);
        gl.uniform1f(this.pointU.uPointSize, pointSize);
        // 顶点云与网格表面完全共面：点必须比面更靠近相机，否则被网格整片挡掉
        var pBiasV = (layer.data && layer.data.format === 'vertices') ? 0.00035 : 0.0;
        gl.uniform1f(this.pointU.uDepthBias, pBiasV + (layer.previewMat ? 0.0006 : 0));
        gl.uniform1i(this.pointU.uColorMode, mode);
        gl.uniform3fv(this.pointU.uColor, layer.colorRgb);
        gl.uniform1f(this.pointU.uZMin, layer.data.bbox.min[2]);
        gl.uniform1f(this.pointU.uZMax, layer.data.bbox.max[2]);
        gl.uniform1f(this.pointU.uSFMin, sfMin);
        gl.uniform1f(this.pointU.uSFMax, sfMax);
        gl.uniform1f(this.pointU.uSCMin, scMin);
        gl.uniform1f(this.pointU.uSCMax, scMax);
        gl.uniform1i(this.pointU.uOutMode, (layer.sfOutMode | 0) || 1);
        gl.uniform1i(this.pointU.uRamp, layer.sfRamp | 0);
        gl.uniform1f(this.pointU.uAlpha, alpha);
        gl.uniform1i(this.pointU.uRound, round);

        gl.bindVertexArray(vao);

        if (!layer.data.normals && this.pointA.aux >= 0)
        {
            gl.disableVertexAttribArray(this.pointA.aux);
            gl.vertexAttrib3f(this.pointA.aux, 0, 0, 1);
        }
        if (!layer.data.tags && this.pointA.tag >= 0)
        {
            gl.disableVertexAttribArray(this.pointA.tag);
            gl.vertexAttrib1f(this.pointA.tag, 0);
        }
        if (!layer.data.colors && this.pointA.col >= 0)
        {
            gl.disableVertexAttribArray(this.pointA.col);
            gl.vertexAttrib3f(this.pointA.col, 1, 1, 1);
        }
        if (mode !== 5 && this.pointA.sf >= 0)
        {
            gl.disableVertexAttribArray(this.pointA.sf);
            gl.vertexAttrib1f(this.pointA.sf, 0);
        }

        if (g.lodCount)
        {
            gl.drawElements(gl.POINTS, g.lodCount, gl.UNSIGNED_INT, 0);
        }
        else
        {
            gl.drawArrays(gl.POINTS, 0, g.count);
        }
        gl.bindVertexArray(null);

        this.stats.points += (g.lodCount || g.count);
        this.stats.draws++;
    };

    /* 相机或过滤参数变化时请求 Worker 重排；结果异步写回 pendingSorted。 */
    Renderer.prototype.requestSplatSort = function (layer, viewM)
    {
        var gsp = layer.gpu.splat;
        if (!gsp.worker)
        {
            this.sortSplats(layer, viewM);
            return;
        }
        var cam = this.curCamPos || [0, 0, 0];
        var dir = [-viewM[2], -viewM[6], -viewM[10]];
        var gs = layer.gs || {};
        var filter = {
            opacityMin: gs.opacityMin || 0,
            scaleMin: gs.scaleMin || 0,
            scaleMax: gs.scaleMax || 0
        };
        var fkey = filter.opacityMin + ',' + filter.scaleMin + ',' + filter.scaleMax;
        var eps = 0.001;
        var l = gsp.lastCam, ld = gsp.lastDir;
        var moved = !(Math.abs(cam[0] - l[0]) < eps && Math.abs(cam[1] - l[1]) < eps &&
            Math.abs(cam[2] - l[2]) < eps && Math.abs(dir[0] - ld[0]) < eps &&
            Math.abs(dir[1] - ld[1]) < eps && Math.abs(dir[2] - ld[2]) < eps);
        if (!moved && fkey === gsp.lastFilterKey) { return; }
        l[0] = cam[0]; l[1] = cam[1]; l[2] = cam[2];
        ld[0] = dir[0]; ld[1] = dir[1]; ld[2] = dir[2];
        gsp.lastFilterKey = fkey;
        gsp.worker.postMessage({ camera: true, cam: cam.slice(), dir: dir, filter: filter });
    };

    Renderer.prototype.sortSplats = function (layer, viewM)
    {
        var gl = this.gl;
        var g = layer.gpu.splat;
        var key = viewM[0].toFixed(5) + ',' + viewM[1].toFixed(5) + ',' + viewM[2].toFixed(5) + ',' +
            viewM[4].toFixed(5) + ',' + viewM[5].toFixed(5) + ',' + viewM[6].toFixed(5) + ',' +
            viewM[8].toFixed(5) + ',' + viewM[9].toFixed(5) + ',' + viewM[10].toFixed(5);
        if (key === g.lastKey) { return; }
        g.lastKey = key;

        var pos = layer.data.positions;
        var depth = g.depths;
        var n = g.count;
        var mn = Infinity, mx = -Infinity;
        for (var i = 0; i < n; i++)
        {
            var z = viewM[2] * pos[i * 3] + viewM[6] * pos[i * 3 + 1] +
                viewM[10] * pos[i * 3 + 2] + viewM[14];
            depth[i] = z;
            if (z < mn) { mn = z; }
            if (z > mx) { mx = z; }
        }
        var counts = g.counts;
        var offsets = g.offsets;
        counts.fill(0);
        var span = Math.max(mx - mn, 1e-6);
        for (var j = 0; j < n; j++)
        {
            var b = Math.min(1023, Math.floor((depth[j] - mn) / span * 1023));
            counts[b]++;
        }
        var acc = 0;
        for (var c = 1023; c >= 0; c--)
        {
            offsets[c] = acc;   // 大 depth 的桶排前面
            acc += counts[c];
        }
        for (var k = 0; k < n; k++)
        {
            var bk = Math.min(1023, Math.floor((depth[k] - mn) / span * 1023));
            g.sorted[offsets[bk]++] = k;   // far → near
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, g.idxBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, g.sorted);
    };

    /* 每帧 3DGS 绘制：上传排序索引、设置过滤/曝光/SH 参数、实例化 quad 混合。 */
    Renderer.prototype.drawSplats = function (layer, viewM, ctx, view, alpha)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || !g.splat || !g.count) { return; }
        var gsp = g.splat;
        this.requestSplatSort(layer, viewM);
        if (gsp.pendingSorted)
        {
            gsp.sorted.set(gsp.pendingSorted);
            gsp.pendingSorted = null;
            gl.bindBuffer(gl.ARRAY_BUFFER, gsp.idxBuf);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, gsp.sorted);
        }
        var drawCount = gsp.drawCount || 0;

        var wasBlend = gl.isEnabled(gl.BLEND);
        var wasDepth = gl.getParameter(gl.DEPTH_WRITEMASK);
        var bs = gl.getParameter(gl.BLEND_SRC_RGB);
        var bd = gl.getParameter(gl.BLEND_DST_RGB);
        var bsa = gl.getParameter(gl.BLEND_SRC_ALPHA);
        var bda = gl.getParameter(gl.BLEND_DST_ALPHA);

        gl.useProgram(this.splatP);
        gl.uniformMatrix4fv(this.splatU.uView, false, viewM);
        gl.uniformMatrix4fv(this.splatU.uProj, false, this.curProj);
        gl.uniformMatrix4fv(this.splatU.uModel, false, this.modelOf(layer));
        var gs = layer.gs || {
            opacityMin: 0.02, scaleMin: 0, scaleMax: 0, maxPx: 64,
            minPx: 0, exposure: 1, alpha: 1, shDegree: 3
        };
        gl.uniform2f(this.splatU.uViewport, view.w, view.h);
        gl.uniform1f(this.splatU.uOpacityMin, gs.opacityMin || 0);
        gl.uniform1f(this.splatU.uScaleMin, gs.scaleMin || 0);
        gl.uniform1f(this.splatU.uScaleMax, gs.scaleMax || 0);
        gl.uniform1f(this.splatU.uMinPx, gs.minPx || 0);
        gl.uniform1f(this.splatU.uMaxSplatPx, gs.maxPx || 64);
        gl.uniform1f(this.splatU.uExposure, gs.exposure == null ? 1 : gs.exposure);
        gl.uniform1i(this.splatU.uSHDegree, gs.shDegree == null ? 3 : gs.shDegree);
        gl.uniform3fv(this.splatU.uCamPos, this.curCamPos || [0, 0, 0]);
        gl.uniform1i(this.splatU.uTexWidth, g.splat.texWidth);
        gl.uniform1f(this.splatU.uGlobalAlpha, alpha * (gs.alpha == null ? 1 : gs.alpha));

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, g.splat.texPos);
        gl.uniform1i(this.splatU.uPosTex, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, g.splat.texScale);
        gl.uniform1i(this.splatU.uScaleTex, 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, g.splat.texRot);
        gl.uniform1i(this.splatU.uRotTex, 2);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, g.splat.texSH);
        gl.uniform1i(this.splatU.uSHTex, 3);

        gl.depthMask(false);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);   // 片元已预乘 alpha
        gl.bindVertexArray(g.splat.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, drawCount);
        gl.bindVertexArray(null);

        gl.depthMask(wasDepth);
        /* 无论进入时 BLEND 是否开启，都必须恢复 blendFunc。
         * 否则 3DGS 的预乘混合会泄漏给后续非预乘 ghost 图层，使 alpha 失效。 */
        gl.blendFuncSeparate(bs, bd, bsa, bda);
        if (wasBlend)
        {
            gl.enable(gl.BLEND);
        }
        else
        {
            gl.disable(gl.BLEND);
        }

        this.stats.draws++;
        this.stats.points += drawCount;
    };

    Renderer.prototype.drawNormals = function (layer, mvp, alpha)
    {
        var gl = this.gl;
        var g = layer.gpu;
        if (!g || !g.normalCount)
        {
            return;
        }
        /* 法向走独立程序：颜色来自顶点属性（X→红 / Y→绿 / Z→蓝）。
         * 这样既不需要固定配色，也不会在某个面片色上消失。 */
        gl.useProgram(this.normalP);
        gl.uniformMatrix4fv(this.normalU.uMVP, false, mvp);
        gl.uniformMatrix4fv(this.normalU.uModel, false, this.modelOf(layer));
        gl.uniform1f(this.normalU.uDepthBias, 0.00001);
        gl.uniform1f(this.normalU.uAlpha, alpha);
        gl.bindVertexArray(g.normalVao);
        gl.drawArrays(gl.LINES, 0, g.normalCount * 2);
        gl.bindVertexArray(null);
        this.stats.draws++;
        this.stats.normalCalls++;
    };

    Renderer.prototype.render = function (ctx)
    {
        if (!this.ready)
        {
            return;
        }
        var gl = this.gl;
        var W = this.canvas.width;
        var H = this.canvas.height;

        this.stats.triangles = 0;
        this.stats.points = 0;
        this.stats.draws = 0;
        this.stats.meshCalls = 0;
        this.stats.wireCalls = 0;
        this.stats.vertCalls = 0;
        this.stats.normalCalls = 0;
        this.stats.boundaryCalls = 0;
        this.stats.chunksDrawn = 0;
        this.stats.chunksTotal = 0;
        this.stats.lod0 = this.stats.lod1 = this.stats.lod2 = 0;

        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, W, H);
        gl.depthMask(true);
        var bg = ctx.settings.bg;
        gl.clearColor(bg[0], bg[1], bg[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

        var mvp = new Float32Array(16);
        var proj = new Float32Array(16);
        var viewM = new Float32Array(16);

        for (var vi = 0; vi < ctx.views.length; vi++)
        {
            var v = ctx.views[vi];
            if (v.w < 2 || v.h < 2)
            {
                continue;
            }

            var gy = H - (v.y + v.h);
            gl.viewport(v.x, gy, v.w, v.h);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(v.x, gy, v.w, v.h);
            gl.clear(gl.DEPTH_BUFFER_BIT);

            var cam = v.camera;
            cam.viewMatrix(viewM);
            cam.projMatrix(proj, v.w / Math.max(v.h, 1));
            this.curProj = proj;
            global.MV.math.Mat4.multiply(mvp, proj, viewM);

            // 光照方向：世界空间 → 视图空间（跟随相机 / 用户指定方位角+俯仰角）
            var lw;
            if (ctx.settings.lightFollow)
            {
                var ep = cam.getPosition();
                lw = [ep[0] - cam.target[0], ep[1] - cam.target[1], ep[2] - cam.target[2]];
            }
            else
            {
                var laz = ctx.settings.lightAz || 0;
                var lel = ctx.settings.lightEl || 0;
                lw = [Math.cos(lel) * Math.cos(laz), Math.cos(lel) * Math.sin(laz), Math.sin(lel)];
            }
            var llen = Math.sqrt(lw[0] * lw[0] + lw[1] * lw[1] + lw[2] * lw[2]) || 1;
            lw[0] /= llen;
            lw[1] /= llen;
            lw[2] /= llen;

            var lv = [
                viewM[0] * lw[0] + viewM[4] * lw[1] + viewM[8] * lw[2],
                viewM[1] * lw[0] + viewM[5] * lw[1] + viewM[9] * lw[2],
                viewM[2] * lw[0] + viewM[6] * lw[1] + viewM[10] * lw[2]
            ];
            var lvlen = Math.sqrt(lv[0] * lv[0] + lv[1] * lv[1] + lv[2] * lv[2]) || 1;
            this.lightView = [lv[0] / lvlen, lv[1] / lvlen, lv[2] / lvlen];

            // 全场景包围盒：网格与坐标轴统一尺寸，左右视图一致
            var GB = global.MV.math.BBox;
            var gb = (ctx.sceneBBox && GB.valid(ctx.sceneBBox)) ? ctx.sceneBBox : v.bbox;

            // 地面网格
            if (ctx.settings.grid && gb && GB.valid(gb))
            {
                this.ensureGrid(gb);
                if (this.gridCache.vao)
                {
                    gl.useProgram(this.lineP);
                    gl.uniformMatrix4fv(this.lineU.uMVP, false, mvp);
                    gl.uniformMatrix4fv(this.lineU.uModel, false, IDENT4);
                    gl.uniform1f(this.lineU.uDepthBias, 0.0);
                    var gc = this.gridColor || [0.22, 0.26, 0.32];
            gl.uniform4f(this.lineU.uColor, gc[0], gc[1], gc[2], 1.0);
                    gl.bindVertexArray(this.gridCache.vao);
                    gl.drawArrays(gl.LINES, 0, this.gridCache.count);
                    gl.bindVertexArray(null);
                }
            }

            // 坐标轴
            if (ctx.settings.axes && gb && GB.valid(gb))
            {
                var r = GB.radius(gb);
                var alen = Math.max(r * 0.18, 1e-3);
                this.ensureAxis(alen);
                gl.useProgram(this.lineP);
                gl.uniformMatrix4fv(this.lineU.uMVP, false, mvp);
                gl.uniformMatrix4fv(this.lineU.uModel, false, IDENT4);
                gl.uniform1f(this.lineU.uDepthBias, 0.0);
                gl.bindVertexArray(this.axisBuffer);
                gl.uniform4f(this.lineU.uColor, 0.92, 0.28, 0.28, 1.0);
                gl.lineWidth(1);
                // 轴线按比例缩放：直接用 uniform 不好缩放，改为顶点缓冲预乘
                gl.drawArrays(gl.LINES, 0, 2);
                gl.uniform4f(this.lineU.uColor, 0.28, 0.85, 0.35, 1.0);
                gl.drawArrays(gl.LINES, 2, 2);
                gl.uniform4f(this.lineU.uColor, 0.32, 0.55, 1.0, 1.0);
                gl.drawArrays(gl.LINES, 4, 2);
                gl.bindVertexArray(null);
            }

            // 图层：不透明在前
            var opaque = [];
            var trans = [];
            for (var li = 0; li < v.layers.length; li++)
            {
                var item = v.layers[li];
                var lay = item.layer;
                if (!lay.visible || !lay.gpu)
                {
                    continue;
                }
                var ghostSolid = item.ghost && (ctx.settings.ghostMode === 1);
                if ((item.ghost && !ghostSolid) || lay.opacity < 0.995)
                {
                    trans.push(item);
                }
                else
                {
                    opaque.push(item);
                }
            }

            gl.depthMask(true);
            gl.disable(gl.BLEND);
            // 记录当前视图相机位置：边界线据此前移（世界单位）
            this.curCamPos = cam.getPosition();
            this.drawList(opaque, v, mvp, viewM, ctx, false);
            gl.depthMask(false);
            gl.enable(gl.BLEND);
            /* 非 3DGS 图层输出非预乘颜色；显式恢复标准 alpha 混合，
             * 避免任何其它绘制路径遗留 blendFunc。 */
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            this.drawList(trans, v, mvp, viewM, ctx, true);

            // 线框 overlay：所有面片画完后统一绘制，保留深度测试。
            // 开线框的面片已用 polygonOffset(1,1) 后移；线框按原深度用 LEQUAL
            // 显示共面边，其他真实在前的面片仍会遮挡线框，不变成 X-ray。
            // 线框 / 边界叠加：透明 ghost 用与灰点一致的低 alpha，主图与实体 ghost 保持不透明
            var ghostLineAlpha = Math.min(1, (this.ghostAlpha || 0.16) * 1.45);
            gl.enable(gl.DEPTH_TEST);
            gl.depthMask(false);
            for (var wi = 0; wi < v.layers.length; wi++)
            {
                var wiItem = v.layers[wi];
                var wl = wiItem.layer;
                if (!wl || wl.kind !== 'mesh' || !wl.visible || !wl.showWire || !wl.gpu || wl.previewMat)
                {
                    continue;
                }
                var ghostTrans = wiItem.ghost && ctx.settings.ghostMode !== 1;
                this.drawWire(wl, mvp, true,
                    ghostTrans ? ghostLineAlpha : 1.0,
                    ghostTrans ? (this.ghostColor || [0.62, 0.68, 0.78]) : null);
            }
            gl.enable(gl.DEPTH_TEST);

            // 边界线：本视图所有图层画完后单独一遍，避免受面片绘制状态影响
            for (var bi = 0; bi < v.layers.length; bi++)
            {
                var biItem = v.layers[bi];
                var bl = biItem.layer;
                if (!bl || bl.kind !== 'mesh' || !bl.visible || !bl.showBoundary || !bl.gpu)
                {
                    continue;
                }
                var bGhostTrans = biItem.ghost && ctx.settings.ghostMode !== 1;
                this.drawBoundary(bl, mvp, bGhostTrans ? ghostLineAlpha : 1.0);
            }

            /* 拾取点不再画 3D 十字：改成与 N-N 选点同一套 DOM 标签
             * （见 ui.js 的 drawToolMarks）。十字的问题是薄板/点云上
             * 几条 1px 线几乎看不清，而且"最近 3 个点"要靠颜色区分，
             * 标签能直接给编号，也不需要关深度测试。 */

            // 编辑选区预览
            this.drawPreviewSeg(mvp, viewM, ctx);
            gl.depthMask(true);
        }

        gl.disable(gl.SCISSOR_TEST);

        var err = gl.getError();
        if (err !== gl.NO_ERROR)
        {
            this.glError = err;
        }
    };

    Renderer.prototype.drawList = function (list, view, mvp, viewM, ctx, isTransparent)
    {
        var gl = this.gl;

        for (var i = 0; i < list.length; i++)
        {
            var item = list[i];
            var lay = item.layer;

            if (lay.data.kind === 'mesh')
            {
                if (item.ghost)
                {
                    if (ctx.settings.ghostMode === 1)
                    {
                        // 实体叠加：完全按对面图层当前显示状态绘制（颜色、线框、顶点、法向、着色、透明度）
                        this.drawMeshLayer(lay, mvp, viewM, ctx, lay.opacity, view);
                    }
                    else
                    {
                        // 半透明灰色面片；线框 / 边界由 renderFrame 的 overlay 按 ghost alpha 统一绘制
                        var gc = this.ghostColor || [0.62, 0.68, 0.78];
                        this.drawMesh(lay, mvp, viewM, [gc[0], gc[1], gc[2], this.ghostAlpha], 0, false, null, null, view);
                    }
                }
                else
                {
                    this.drawMeshLayer(lay, mvp, viewM, ctx, lay.opacity, view);
                }
            }
            else
            {
                if (lay.data.splat && lay.gpu.splat)
                {
                    var sa = item.ghost && ctx.settings.ghostMode !== 1
                        ? Math.min(1, (this.ghostAlpha || 0.16) * 1.45) : lay.opacity;
                    this.drawSplats(lay, viewM, ctx, view, sa);
                    continue;
                }
                var ps = lay.pointSize * ctx.settings.pointScale * (ctx.dpr || 1);
                if (item.ghost && ctx.settings.ghostMode !== 1)
                {
                    // 透明叠加：固定浅灰
                    var pgc = this.ghostColor || [0.62, 0.68, 0.78];
                    var ga = Math.min(1, (this.ghostAlpha || 0.16) * 1.45);
                    this.drawPoints({
                        gpu: lay.gpu,
                        data: lay.data,
                        colorRgb: [pgc[0], pgc[1], pgc[2]],
                        pointColorMode: 0,
                        pointSize: lay.pointSize,
                        opacity: ga,
                        /* 带着预览矩阵：否则 ghost 副本会停在原位，
                         * 和主视图里的位置对不上（双视图下很显眼）。 */
                        previewMat: lay.previewMat
                    }, mvp, viewM, ps, ga, 1);
                }
                else
                {
                    this.drawPoints(lay, mvp, viewM, ps, lay.opacity, 1);
                    /* 点云法向线段：与 mesh 一致，由 ensureNormals 从 data.normals 构造 VAO。
                     * ghost 副本不画，避免双视图叠加时重复。 */
                    if (lay.showNormals)
                    {
                        this.ensureNormals(lay, lay.normalLen);
                        this.drawNormals(lay, mvp, Math.min(1, lay.opacity + 0.15));
                    }
                }
            }
        }
    };

    /* ==================== 视角器（削角六面体 26 面 + X/Y/Z 箭头） ==================== */
/* App 方法，由 app.js 在启动时调用 MV.render.installAppMethods() 安装 */
    /* ==================== 视角器：纯工具（原在 installGizmoMethods 内） ==================== */

    function polyNormal(p)
    {
        var nx = 0, ny = 0, nz = 0;
        for (var i = 0; i < p.length; i++)
        {
            var a = p[i];
            var b = p[(i + 1) % p.length];
            nx += (a[1] - b[1]) * (a[2] + b[2]);
            ny += (a[2] - b[2]) * (a[0] + b[0]);
            nz += (a[0] - b[0]) * (a[1] + b[1]);
        }
        var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        return [nx / l, ny / l, nz / l];
    }

    /* 去掉共线的中间顶点（棱面会因此从 8 顶点回到 4 顶点） */
    function pruneCollinear(p)
    {
        var out = [];
        var n = p.length;
        for (var i = 0; i < n; i++)
        {
            var a = p[(i - 1 + n) % n];
            var b = p[i];
            var c = p[(i + 1) % n];
            var e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
            var e2x = c[0] - b[0], e2y = c[1] - b[1], e2z = c[2] - b[2];
            var cx = e1y * e2z - e1z * e2y;
            var cy = e1z * e2x - e1x * e2z;
            var cz = e1x * e2y - e1y * e2x;
            if (Math.sqrt(cx * cx + cy * cy + cz * cz) > 1e-9)
            {
                out.push(b);
            }
        }
        return out.length >= 3 ? out : p;
    }

    /* ---------------- 视角器：正六面体削 8 角（角面=正三角）+ 12 个棱中点热区 ---------------- */
    var HEX_GEO = (function ()
    {
        // 轴面偏移 A：轴面 = 2A × 2A 的正方形
        // 棱面 d=(A+1)/√2、角面 d=(A+2)/√3 ⇒ 棱面为 2A × A√2 的矩形，角面为正三角形
        var A = 1.8;
        var faces = [
            [[A, -A, -A], [A, A, -A], [A, A, A], [A, -A, A]],
            [[-A, -A, A], [-A, A, A], [-A, A, -A], [-A, -A, -A]],
            [[-A, A, -A], [-A, A, A], [A, A, A], [A, A, -A]],
            [[-A, -A, A], [-A, -A, -A], [A, -A, -A], [A, -A, A]],
            [[-A, -A, A], [A, -A, A], [A, A, A], [-A, A, A]],
            [[-A, A, -A], [A, A, -A], [A, -A, -A], [-A, -A, -A]]
        ];

        function cutOnce(facesIn, n, d)
        {
            var out = [];
            var ring = [];
            for (var i = 0; i < facesIn.length; i++)
            {
                var poly = facesIn[i];
                var np = [];
                for (var k = 0; k < poly.length; k++)
                {
                    var a = poly[k];
                    var b = poly[(k + 1) % poly.length];
                    var da = n[0] * a[0] + n[1] * a[1] + n[2] * a[2] - d;
                    var db = n[0] * b[0] + n[1] * b[1] + n[2] * b[2] - d;
                    if (da <= 1e-9) { np.push(a); }
                    // 顶点恰好在平面上：它也是新面的顶点（否则新面会缺点、变成 5 边形）
                    if (Math.abs(da) <= 1e-9 && !(Math.abs(db) <= 1e-9)) { ring.push(a); }
                    if ((da < 0 && db > 0) || (da > 0 && db < 0))
                    {
                        var t = da / (da - db);
                        var p = [a[0] + (b[0] - a[0]) * t,
                                 a[1] + (b[1] - a[1]) * t,
                                 a[2] + (b[2] - a[2]) * t];
                        np.push(p);
                        ring.push(p);
                    }
                }
                if (np.length >= 3) { out.push(np); }
            }

            if (ring.length >= 3)
            {
                var uniq = [];
                for (var r = 0; r < ring.length; r++)
                {
                    var dup = false;
                    for (var u = 0; u < uniq.length; u++)
                    {
                        if (Math.abs(uniq[u][0] - ring[r][0]) < 1e-6 &&
                            Math.abs(uniq[u][1] - ring[r][1]) < 1e-6 &&
                            Math.abs(uniq[u][2] - ring[r][2]) < 1e-6)
                        {
                            dup = true;
                            break;
                        }
                    }
                    if (!dup) { uniq.push(ring[r]); }
                }

                if (uniq.length >= 3)
                {
                    var ex = Math.abs(n[0]) > 0.5 ? [0, 1, 0] : [1, 0, 0];
                    var dt = ex[0] * n[0] + ex[1] * n[1] + ex[2] * n[2];
                    ex = [ex[0] - n[0] * dt, ex[1] - n[1] * dt, ex[2] - n[2] * dt];
                    var el = Math.sqrt(ex[0] * ex[0] + ex[1] * ex[1] + ex[2] * ex[2]) || 1;
                    ex = [ex[0] / el, ex[1] / el, ex[2] / el];
                    var ey = [
                        n[1] * ex[2] - n[2] * ex[1],
                        n[2] * ex[0] - n[0] * ex[2],
                        n[0] * ex[1] - n[1] * ex[0]
                    ];
                    uniq.sort(function (a, b)
                    {
                        var aa = Math.atan2(a[0] * ey[0] + a[1] * ey[1] + a[2] * ey[2],
                            a[0] * ex[0] + a[1] * ex[1] + a[2] * ex[2]);
                        var bb = Math.atan2(b[0] * ey[0] + b[1] * ey[1] + b[2] * ey[2],
                            b[0] * ex[0] + b[1] * ex[1] + b[2] * ex[2]);
                        return aa - bb;
                    });
                    out.push(uniq);
                }
            }
            return out;
        }

        var SQ2 = Math.SQRT1_2;
        var SQ3 = 1 / Math.sqrt(3);

        // 12 条棱（棱面 = 矩形）
        var edgeD = (A + 1) / Math.SQRT2;
        var edgeN = [];
        for (var a1 = -1; a1 <= 1; a1 += 2)
        {
            for (var b1 = -1; b1 <= 1; b1 += 2)
            {
                edgeN.push([a1 * SQ2, b1 * SQ2, 0]);
                edgeN.push([a1 * SQ2, 0, b1 * SQ2]);
                edgeN.push([0, a1 * SQ2, b1 * SQ2]);
            }
        }
        for (var e = 0; e < edgeN.length; e++)
        {
            faces = cutOnce(faces, edgeN[e], edgeD);
        }

        // 8 个角（角面 = 正三角形）
        var cornerD = (A + 2) / Math.sqrt(3);
        for (var sx = -1; sx <= 1; sx += 2)
        {
            for (var sy = -1; sy <= 1; sy += 2)
            {
                for (var sz = -1; sz <= 1; sz += 2)
                {
                    faces = cutOnce(faces, [sx * SQ3, sy * SQ3, sz * SQ3], cornerD);
                }
            }
        }

        // 绕序朝外 + 归一到单位球
        var maxR = 0;
        for (var f = 0; f < faces.length; f++)
        {
            // 先去掉共线冗余点：否则前三点可能共线 → 叉积为零 → 绕序判断失效（棱面法向朝内）
            faces[f] = pruneCollinear(faces[f]);

            var nw = polyNormal(faces[f]);
            var cxm = 0, cym = 0, czm = 0;
            for (var v = 0; v < faces[f].length; v++)
            {
                cxm += faces[f][v][0];
                cym += faces[f][v][1];
                czm += faces[f][v][2];
                var rr = Math.sqrt(faces[f][v][0] * faces[f][v][0] +
                    faces[f][v][1] * faces[f][v][1] +
                    faces[f][v][2] * faces[f][v][2]);
                if (rr > maxR) { maxR = rr; }
            }
            if (nw[0] * cxm + nw[1] * cym + nw[2] * czm < 0)
            {
                faces[f].reverse();
            }
        }

        if (maxR > 0)
        {
            for (var fi = 0; fi < faces.length; fi++)
            {
                for (var vi = 0; vi < faces[fi].length; vi++)
                {
                    faces[fi][vi] = [faces[fi][vi][0] / maxR,
                        faces[fi][vi][1] / maxR,
                        faces[fi][vi][2] / maxR];
                }
            }
        }

        // 12 条棱的中点（归一化方向），用于“棱向视角”的小圆点热区
        var mids = [];
        var SQ2 = Math.SQRT1_2;
        for (var a1 = -1; a1 <= 1; a1 += 2)
        {
            for (var b1 = -1; b1 <= 1; b1 += 2)
            {
                mids.push({ d: [a1 * SQ2, b1 * SQ2, 0], p: [a1 * SQ2 * (Math.SQRT2 / maxR), b1 * SQ2 * (Math.SQRT2 / maxR), 0] });
                mids.push({ d: [a1 * SQ2, 0, b1 * SQ2], p: [a1 * SQ2 * (Math.SQRT2 / maxR), 0, b1 * SQ2 * (Math.SQRT2 / maxR)] });
                mids.push({ d: [0, a1 * SQ2, b1 * SQ2], p: [0, a1 * SQ2 * (Math.SQRT2 / maxR), b1 * SQ2 * (Math.SQRT2 / maxR)] });
            }
        }

        var stat = {};
        for (var sf = 0; sf < faces.length; sf++)
        {
            var kk = faces[sf].length;
            stat[kk] = (stat[kk] || 0) + 1;
        }
        return { faces: faces, mids: mids, count: faces.length, stat: stat };
    })();

    function pointInPoly(x, y, poly)
    {
        var inside = false;
        for (var i = 0, j = poly.length - 1; i < poly.length; j = i++)
        {
            var xi = poly[i].x;
            var yi = poly[i].y;
            var xj = poly[j].x;
            var yj = poly[j].y;
            if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi))
            {
                inside = !inside;
            }
        }
        return inside;
    }

    function dirName(n)
    {
        var axes = [
            ['X+', [1, 0, 0]], ['X-', [-1, 0, 0]],
            ['Y+', [0, 1, 0]], ['Y-', [0, -1, 0]],
            ['Z+', [0, 0, 1]], ['Z-', [0, 0, -1]]
        ];
        for (var i = 0; i < axes.length; i++)
        {
            var d = axes[i][1];
            if (n[0] * d[0] + n[1] * d[1] + n[2] * d[2] > 0.985)
            {
                return axes[i][0];
            }
        }
        var xy = Math.abs(n[2]) < 0.35;
        var yz = Math.abs(n[0]) < 0.35;
        var xz = Math.abs(n[1]) < 0.35;
        if (xy) { return 'XY 向 (' + n[0].toFixed(2) + ', ' + n[1].toFixed(2) + ', 0)'; }
        if (yz) { return 'YZ 向 (0, ' + n[1].toFixed(2) + ', ' + n[2].toFixed(2) + ')'; }
        if (xz) { return 'XZ 向 (' + n[0].toFixed(2) + ', 0, ' + n[2].toFixed(2) + ')'; }
        return 'XYZ 向 (' + n[0].toFixed(2) + ', ' + n[1].toFixed(2) + ', ' + n[2].toFixed(2) + ')';
    }


function installGizmoMethods()
    {
    var App = global.MV && global.MV.App;
    if (!App)
    {
        return;
    }

    App.prototype.drawAxisCube = function ()
    {
        var cv = this.cubeCanvas;
        if (!cv)
        {
            return;
        }

        var g = cv.getContext('2d');
        var W = cv.width;
        var H = cv.height;
        g.clearRect(0, 0, W, H);

        var V = global.MV.math.Vec3;
        var vi = this.settings.singleView ? 0 : (this.lastActiveView >= 0 ? this.lastActiveView : 0);
        var cam = this.views[vi].camera;
        var b = cam.basis();
        var fwd = b.forward;
        var right = b.right;
        var up = b.up;

        var s = W * 0.238;
        var cx = W * 0.5;
        var cy = H * 0.5;

        var faces = [];
        for (var i = 0; i < HEX_GEO.faces.length; i++)
        {
            var poly3 = HEX_GEO.faces[i];
            var n = polyNormal(poly3);
            if (V.dot(n, fwd) > -0.02)
            {
                continue;
            }

            var cxm = 0, cym = 0, czm = 0;
            var poly = [];
            for (var k = 0; k < poly3.length; k++)
            {
                cxm += poly3[k][0];
                cym += poly3[k][1];
                czm += poly3[k][2];
                poly.push({
                    x: cx + V.dot(poly3[k], right) * s,
                    y: cy - V.dot(poly3[k], up) * s
                });
            }
            cxm /= poly3.length;
            cym /= poly3.length;
            czm /= poly3.length;

            faces.push({ poly: poly, n: n, depth: cxm * fwd[0] + cym * fwd[1] + czm * fwd[2] });
        }
        faces.sort(function (a, b2) { return b2.depth - a.depth; });

        var hov = this.cubeHover || null;
        this.cubeHit = [];

        for (var j = 0; j < faces.length; j++)
        {
            var fc = faces[j];
            var nz = V.dot(fc.n, fwd);
            // 统一底色：只按“面朝向相机”的程度做轻微明暗（0.74~1.0），
            // 不再用方向光，否则背光面的棱面会暗成黑色
            var lum = 0.74 + 0.26 * Math.max(0, -nz);
            var hovered = hov && pointInPoly(hov.x, hov.y, fc.poly);

            g.beginPath();
            g.moveTo(fc.poly[0].x, fc.poly[0].y);
            for (var m = 1; m < fc.poly.length; m++)
            {
                g.lineTo(fc.poly[m].x, fc.poly[m].y);
            }
            g.closePath();

            var base = hovered ? [96, 176, 255] : [156, 172, 192];
            g.fillStyle = 'rgb(' +
                Math.round(base[0] * lum + 16) + ',' +
                Math.round(base[1] * lum + 18) + ',' +
                Math.round(base[2] * lum + 22) + ')';
            g.fill();

            g.lineWidth = hovered ? 1.4 : 0.85;
            g.strokeStyle = hovered ? 'rgba(120,200,255,0.95)' : 'rgba(12,17,24,0.65)';
            g.stroke();

            this.cubeHit.push({ poly: fc.poly, n: fc.n });
        }

        // XYZ 正方向指示
        var AXES = [
            { d: [1, 0, 0], col: '#e05a4f', label: 'X' },
            { d: [0, 1, 0], col: '#4fbf62', label: 'Y' },
            { d: [0, 0, 1], col: '#4d8ee0', label: 'Z' }
        ];
        var L = s * 1.62;

        for (var ai = 0; ai < AXES.length; ai++)
        {
            var ax = AXES[ai];
            var ex = V.dot(ax.d, right);
            var ey = V.dot(ax.d, up);
            var ez = V.dot(ax.d, fwd);

            g.save();
            g.lineWidth = 2;
            g.strokeStyle = ax.col;
            g.fillStyle = ax.col;

            var tx, ty;
            if (Math.abs(ez) > 0.94)
            {
                g.beginPath();
                g.arc(cx, cy, 3.4, 0, Math.PI * 2);
                g.fill();
                /* 轴正对相机时只画一个圆点，补上对应命中区让点击可切视角 */
                var dotN = ax.d.slice();
                if (ez > 0)
                {
                    dotN = [-dotN[0], -dotN[1], -dotN[2]];
                }
                this.cubeHit.push({ isDot: true, cx: cx, cy: cy, r: 6, n: dotN });
                tx = cx + 8;
                ty = cy - 8;
            }
            else
            {
                var x2 = cx + ex * L;
                var y2 = cy - ey * L;
                g.beginPath();
                g.moveTo(cx, cy);
                g.lineTo(x2, y2);
                g.stroke();

                var dx = x2 - cx;
                var dy = y2 - cy;
                var dl = Math.sqrt(dx * dx + dy * dy) || 1;
                var ux = dx / dl;
                var uy = dy / dl;
                g.beginPath();
                g.moveTo(x2, y2);
                g.lineTo(x2 - ux * 9 - uy * 4, y2 - uy * 9 + ux * 4);
                g.lineTo(x2 - ux * 9 + uy * 4, y2 - uy * 9 - ux * 4);
                g.closePath();
                g.fill();
                tx = x2 + ux * 9;
                ty = y2 + uy * 9;
            }

            g.font = 'bold 10px sans-serif';
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.lineWidth = 3;
            g.strokeStyle = 'rgba(8,12,18,0.85)';
            g.strokeText(ax.label, tx, ty);
            g.fillStyle = ax.col;
            g.fillText(ax.label, tx, ty);
            g.restore();
        }
    };

    App.prototype.hitAxisCube = function (ev)
    {
        var cv = this.cubeCanvas;
        if (!cv || !this.cubeHit)
        {
            return false;
        }

        var r = cv.getBoundingClientRect();
        var x = (ev.clientX - r.left) * cv.width / Math.max(r.width, 1);
        var y = (ev.clientY - r.top) * cv.height / Math.max(r.height, 1);

        for (var pass = 0; pass < 2; pass++)
        {
            for (var i = 0; i < this.cubeHit.length; i++)
            {
                var h = this.cubeHit[i];
                if (pass === 0 && !h.isDot) { continue; }
                if (pass === 1 && h.isDot) { continue; }

                var hitNow = h.isDot
                    ? ((x - h.cx) * (x - h.cx) + (y - h.cy) * (y - h.cy) <= h.r * h.r)
                    : pointInPoly(x, y, h.poly);
                if (!hitNow)
                {
                    continue;
                }

            var vi = this.settings.singleView ? 0 : (this.lastActiveView >= 0 ? this.lastActiveView : 0);
            var cam = this.views[vi].camera;

            var yaw = Math.atan2(h.n[1], h.n[0]);
            var pitch = Math.asin(Math.max(-1, Math.min(1, h.n[2])));
            cam.setOrientation(yaw, pitch);

            if (this.settings.syncCam)
            {
                this.views[1 - vi].camera.copyFrom(cam);
            }

                this.markDirty();
                renderHooks.notify('视角：' + dirName(h.n));
                return true;
            }
        }
        return false;
    };

    global.MV.gizmoGeo = HEX_GEO;   // 供 app.js 读取面数等元信息

    }

global.MV.Renderer = Renderer;


    global.MV.render = global.MV.render || {};
    global.MV.render.bindHooks = bindRenderHooks;
    global.MV.render.installAppMethods = installGizmoMethods;
            global.MV.render.analyzeMesh = analyzeMesh;

})(window);