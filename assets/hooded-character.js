/* Hooded character made of ASCII: a procedural Three.js figure (hood, tactical mask, orange spectacles) is sampled into
   ~15k glyph points (one letter/digit/symbol each, chosen by lighting) whose head tracks the cursor. Meshes only occlude.
   Classic script that needs the global THREE (three@0.149 UMD) so index.html also works from disk.
   Sections: config · textures · materials · model · particles · fragments · lighting · tracking · input · loop. */
(function () {
  "use strict";
  const root = document.getElementById("entity");
  if (!root || !window.THREE) return;
  const T = window.THREE;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");

  /* ---------------- config ---------------- */
  const CFG = {
    yawLimit: 0.8, pitchUp: -0.42, pitchDown: 0.5, // radians, natural neck range
    headShare: 0.65, neckShare: 0.3, torsoYaw: 0.12, torsoPitch: 0.04,
    headRate: 8, neckRate: 4.5, torsoRate: 2,       // 1/s, head reacts first
    lookDepth: 2.2,                                 // cursor is projected onto the plane z = lookDepth
    particlesHood: 700, particlesBody: 500, fragments: 16
  };
  const ORANGE = 0xff6a14;
  const FRAGMENTS = ["function()", "const", "=>", "return", "if()", "null", "while()", "true", "0x1F", "{ }", "await", "</>", "false", "yield", "let", "import"];

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

  /* ---------------- renderer, scene, camera ---------------- */
  let renderer;
  try { renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" }); }
  catch (e) { return; } // no WebGL: the hero simply shows no character
  const canvas = renderer.domElement;
  canvas.setAttribute("aria-hidden", "true");
  root.appendChild(canvas);
  renderer.setClearColor(0x000000, 0);

  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(30, 1, 0.1, 50);
  const camBase = new T.Vector3(0, 0.1, 5.0), camLook = new T.Vector3(0, -0.42, 0);
  const disposables = [];
  const keep = x => (disposables.push(x), x);

  /* ---------------- procedural textures ---------------- */
  function canvasTex(w, h, draw) {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    draw(c.getContext("2d"), w, h);
    return keep(new T.CanvasTexture(c));
  }
  // glyph atlas: 16 x 6 cells, glyphs sorted from sparse to dense ink so brightness can pick the glyph
  const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@#$%&*+=-/\\|[]{}()<>";
  const CELL = 48, AC = 16, AR = 6;
  const atlas = canvasTex(CELL * AC, CELL * AR, (g, w, h) => {
    g.font = `bold ${CELL * 0.8}px ui-monospace, Menlo, Consolas, monospace`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = "#fff";
    const ink = [...CHARS].map(c => { // measure each glyph's coverage
      g.clearRect(0, 0, CELL, CELL); g.fillText(c, CELL / 2, CELL / 2);
      const d = g.getImageData(0, 0, CELL, CELL).data; let s = 0; for (let i = 3; i < d.length; i += 4) s += d[i];
      return { c, s };
    }).sort((a, b) => a.s - b.s);
    g.clearRect(0, 0, w, h);
    ink.forEach(({ c }, i) => g.fillText(c, (i % AC + 0.5) * CELL, (Math.floor(i / AC) + 0.5) * CELL));
  });
  const GLYPH_GLSL = `
    uniform sampler2D uAtlas;
    float glyph(float idx) { // ink of glyph idx at this point-sprite pixel
      vec2 cell = vec2(mod(idx, ${AC}.0), floor(idx / ${AC}.0));
      return texture2D(uAtlas, vec2((cell.x + gl_PointCoord.x) / ${AC}.0, 1.0 - (cell.y + gl_PointCoord.y) / ${AR}.0)).a;
    }`;

  const glowTex = canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gr.addColorStop(0, "rgba(255,170,90,1)"); gr.addColorStop(0.3, "rgba(255,110,30,.45)"); gr.addColorStop(1, "rgba(255,90,20,0)");
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });

  /* ---------------- part tags ---------------- */
  // meshes are never drawn in colour: they are sampled into glyphs, then kept as invisible depth occluders.
  // kind: 0 cloth, 1 mask/metal/skin, 2 lens, 3 lens frame; density = glyphs per unit of surface area
  const part = (kind, density, side = T.FrontSide) => ({ kind, density, side });
  const M = {
    fabric: { ...part(0, 0, T.DoubleSide), grid: true }, jacket: { ...part(0, 0), grid: true }, skin: part(1, 400),
    mask: part(1, 1300, T.DoubleSide), metal: part(1, 1600), lens: part(2, 3200), led: part(1, 1600)
  };
  const FRAME = part(3, 2600);

  /* ---------------- model ---------------- */
  // hierarchy: character > torso (pivot at chest) > neck (pivot at neck base) > head > headContent
  const character = new T.Group(); scene.add(character);
  const torso = new T.Group(); torso.position.set(0, -1.3, 0); character.add(torso);
  const neck = new T.Group(); neck.position.set(0, 0.8, 0); torso.add(neck);
  const head = new T.Group(); neck.add(head);
  const headContent = new T.Group(); headContent.position.set(0, 0.5, 0); head.add(headContent); // head centre = world origin

  const occluders = {
    [T.FrontSide]: keep(new T.MeshBasicMaterial({ colorWrite: false, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 })),
    [T.DoubleSide]: keep(new T.MeshBasicMaterial({ colorWrite: false, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2, side: T.DoubleSide }))
  };
  function mesh(geo, tag, parent) {
    const m = new T.Mesh(keep(geo), occluders[tag.side]); m.userData.tag = tag; parent.add(m); return m;
  }
  function tube(points, r, mat, parent) {
    return mesh(new T.TubeGeometry(new T.CatmullRomCurve3(points.map(p => new T.Vector3(...p))), 32, r, 8, false), mat, parent);
  }

  // hood: a parametric shell whose grid follows the face opening (smooth edge), with soft folds,
  // a peak at the back, a brim over the brow and a drape onto the shoulders
  const hoodEdgeL = [], hoodEdgeR = [];
  function hoodPoint(phi, th, out) {
    let y = 0.6 * Math.cos(th), r = 0.6 * Math.sin(th);
    r *= 1 + 0.03 * Math.sin(phi * 5 + y * 2.5) * smooth(0.2, -0.5, y) + 0.012 * Math.sin(phi * 11 + y * 6) * smooth(0.45, -0.1, y) + 0.004 * Math.sin(phi * 23 + y * 9);
    const back = -Math.cos(phi);
    const nearPole = Math.min(1, Math.sin(th) * 5); // shaping fades out at the crown so the shell stays closed
    if (y > 0.2 && back > 0) r += (y - 0.2) * 0.3 * back * nearPole;        // peak
    if (back < 0 && y > 0.05) r += 0.05 * smooth(0.05, 0.25, y) * -back * nearPole; // brim overhang
    let x = r * Math.sin(phi), z = r * Math.cos(phi);
    if (y < -0.15) { const k = -0.15 - y; x *= 1 + k * 1.4; z *= 1 + k * 1.1; y -= k * 0.7; } // drape
    return out.set(x, y + 0.04, z - 0.03);
  }
  function openingAt(y) { // half-angle of the face opening, measured from the front
    return 0.66 * Math.sqrt(smooth(0.25, 0.12, y)) * (1 - 0.3 * smooth(-0.25, -0.55, y));
  }
  function buildHood() {
    const SU = 112, SV = 40, th0 = 0.0005, th1 = 0.76 * Math.PI, v = new T.Vector3();
    const pos = [], uv = [], idx = [];
    for (let j = 0; j <= SV; j++) {
      const th = th0 + (th1 - th0) * j / SV, open = openingAt(0.6 * Math.cos(th));
      for (let i = 0; i <= SU; i++) {
        hoodPoint(open + (Math.PI * 2 - 2 * open) * i / SU, th, v);
        pos.push(v.x, v.y, v.z); uv.push(i / SU * 4, j / SV * 2);
      }
      if (open > 0.01) { hoodEdgeL.push(hoodPoint(open, th, new T.Vector3())); hoodEdgeR.push(hoodPoint(-open, th, new T.Vector3())); }
    }
    for (let j = 0; j < SV; j++) for (let i = 0; i < SU; i++) {
      const a = j * (SU + 1) + i, b = a + SU + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
    g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
    g.setIndex(idx); g.computeVertexNormals();
    return g;
  }

  // spectacle lens outline (right lens, outer edge at +x)
  function lensShape(scale) {
    const raw = [[-0.13, 0.062], [0.05, 0.07], [0.135, 0.058], [0.15, 0.02], [0.115, -0.055], [0.06, -0.075], [-0.09, -0.07], [-0.135, -0.035], [-0.14, 0.035]];
    const curve = new T.CatmullRomCurve3(raw.map(([x, y]) => new T.Vector3(x * scale, y * scale, 0)), true, "centripetal");
    return curve.getPoints(64).map(v => new T.Vector2(v.x, v.y));
  }

  const lenses = [], glows = [];
  (function buildCharacter() {
    // head and hood
    mesh(new T.SphereGeometry(0.4, 48, 36), M.skin, headContent).scale.set(0.86, 1.06, 0.95);
    mesh(buildHood(), M.fabric, headContent);
    // rolled hem along the opening: down the left side, over the brow, down the right side
    const hem = hoodEdgeL.slice().reverse().concat(hoodEdgeR);
    mesh(new T.TubeGeometry(new T.CatmullRomCurve3(hem), 160, 0.022, 10, false), M.fabric, headContent);

    // tactical mask over nose and mouth
    const maskG = new T.SphereGeometry(0.41, 56, 28, Math.PI / 2 - 1.3, 2.6, 1.5, 1.3);
    const mask = mesh(maskG, M.mask, headContent); mask.scale.set(0.9, 1.06, 1.02); mask.position.set(0, -0.02, 0.01);
    const edge = []; for (let k = 0; k <= 16; k++) { const ph = Math.PI / 2 - 1.3 + 2.6 * k / 16, th = 1.5;
      edge.push([-0.412 * Math.cos(ph) * Math.sin(th) * 0.9, 0.412 * Math.cos(th) * 1.06 - 0.02, 0.412 * Math.sin(ph) * Math.sin(th) * 1.02 + 0.01]); }
    tube(edge, 0.011, M.metal, headContent);
    const ridge = mesh(new T.BoxGeometry(0.05, 0.17, 0.05), M.metal, headContent); ridge.position.set(0, -0.2, 0.385); ridge.rotation.x = -0.3;
    for (let k = 0; k < 3; k++) { const s = mesh(new T.BoxGeometry(0.14, 0.012, 0.02), M.metal, headContent); s.position.set(0, -0.255 - k * 0.032, 0.37 - k * 0.012); s.rotation.x = -0.3; }
    const Z = new T.Vector3(0, 0, 1);
    for (const sx of [-1, 1]) { // filter canisters with a faint orange ring
      const dir = new T.Vector3(0.62 * sx, -0.3, 0.72).normalize();
      const f = new T.Group(); f.position.set(0.215 * sx, -0.2, 0.28); f.quaternion.setFromUnitVectors(Z, dir); headContent.add(f);
      mesh(new T.CylinderGeometry(0.085, 0.078, 0.08, 28).rotateX(Math.PI / 2), M.metal, f).position.z = 0.03;
      mesh(new T.TorusGeometry(0.07, 0.006, 8, 32), M.led, f).position.z = 0.072;
      for (let k = -1; k <= 1; k++) mesh(new T.BoxGeometry(0.1, 0.01, 0.01), M.mask, f).position.set(0, k * 0.025, 0.074);
    }

    // spectacles: dark metal frames, glowing lenses, bridge and temple arms
    const ex = { depth: 0.018, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.005, bevelSegments: 2 };
    for (const sx of [-1, 1]) {
      const g = new T.Group(); g.position.set(0.165 * sx, 0.085, 0.352); g.rotation.set(-0.05, 0.34 * sx, 0); g.scale.x = sx; headContent.add(g);
      const fs = new T.Shape(lensShape(1.17)); fs.holes.push(new T.Path(lensShape(1)));
      mesh(new T.ExtrudeGeometry(fs, { ...ex, depth: 0.03 }), FRAME, g).position.z = -0.012;
      const lens = mesh(new T.ExtrudeGeometry(new T.Shape(lensShape(1)), ex), M.lens, g); lenses.push(lens);
      const glow = new T.Sprite(keep(new T.SpriteMaterial({ map: glowTex, blending: T.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0.45 })));
      glow.scale.set(0.62, 0.42, 1); glow.position.set(0, 0, 0.05); g.add(glow); glows.push(glow);
    }
    tube([[-0.045, 0.115, 0.39], [0, 0.1, 0.405], [0.045, 0.115, 0.39]], 0.012, FRAME, headContent);
    for (const sx of [-1, 1]) tube([[0.3 * sx, 0.12, 0.27], [0.355 * sx, 0.12, 0.08], [0.36 * sx, 0.1, -0.12]], 0.01, FRAME, headContent);

    // torso: shoulders, chest, a cowl where the hood meets the jacket, armour plates with LED strips
    const profile = pts => new T.SplineCurve(pts.map(([x, y]) => new T.Vector2(x, y))).getPoints(40);
    mesh(new T.LatheGeometry(profile([[0.3, 0.64], [0.45, 0.55], [0.66, 0.47], [0.86, 0.38], [1.02, 0.26], [1.12, 0.1], [1.15, -0.1], [1.15, -0.6], [1.1, -1.4]]), 140), M.jacket, torso).scale.z = 0.55;
    mesh(new T.LatheGeometry(profile([[0.36, 0.86], [0.44, 0.74], [0.56, 0.6], [0.68, 0.5], [0.74, 0.44]]), 64), M.fabric, torso).scale.z = 0.7; // cowl
    mesh(new T.BoxGeometry(0.03, 0.9, 0.03), M.metal, torso).position.set(0, -0.55, 0.6);
  })();

  /* ---------------- the character as glyphs ---------------- */
  // every mesh surface is sampled into points; each point draws one glyph whose density follows the lighting
  const gUniforms = {
    uTime: { value: 0 }, uPixel: { value: 1 }, uSize: { value: 0.085 }, uLens: { value: 1 }, uAtlas: { value: atlas }
  };
  const gMat = keep(new T.ShaderMaterial({
    uniforms: gUniforms,
    vertexShader: `
      uniform float uTime, uPixel, uSize, uLens;
      attribute vec3 aNormal; attribute float aSeed, aKind;
      varying vec3 vCol; varying float vGlyph;
      float hash(float x) { return fract(sin(x) * 43758.5453); }
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vec4 mv = viewMatrix * world;
        vec3 n = normalize(normalMatrix * aNormal);
        float diff = max(dot(n, normalize(vec3(-0.45, 0.6, 0.65))), 0.0); // key light, upper left
        float rim = pow(1.0 - abs(n.z), 3.0);
        float b = (0.05 + 0.62 * diff + 0.35 * rim) * (1.0 - 0.65 * smoothstep(0.1, -0.5, n.z));
        float flick = floor(uTime * (0.08 + aSeed * 0.2) + aSeed * 97.0);  // each glyph swaps every few seconds
        if (aKind > 1.5) {                                                  // spectacles: the only orange
          b = 0.65 + 0.35 * hash(aSeed * 7.0 + flick);
          vCol = mix(vec3(1.0, 0.36, 0.04), vec3(1.0, 0.8, 0.42), b * 0.6) * (aKind > 2.5 ? 0.85 : 1.0) * uLens;
        } else {
          b *= aKind > 0.5 ? 0.62 : 1.0;                                    // mask and metal read darker than cloth
          vCol = mix(vec3(0.16, 0.16, 0.17), vec3(0.96, 0.96, 0.97), clamp(b, 0.0, 1.0));
        }
        vGlyph = floor(clamp(b + (hash(aSeed * 13.0 + flick) - 0.5) * 0.12, 0.0, 0.999) * ${CHARS.length}.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (aKind > 1.5 ? 0.7 : 1.0) * uPixel * 600.0 / -mv.z;
      }`,
    fragmentShader: `
      varying vec3 vCol; varying float vGlyph;
      ${GLYPH_GLSL}
      void main() {
        if (glyph(vGlyph) < 0.4) discard;
        gl_FragColor = vec4(vCol, 1.0);
      }`
  }));

  // cloth: glyphs sit on the mesh's own vertex grid, so they line up in rows that follow the folds like a weave.
  // Vertices closer than GAP to a kept one are dropped (where rows bunch up at the crown and seams).
  const GAP = 0.024;
  function gridPoints(m, out) {
    const P = m.geometry.attributes.position, N = m.geometry.attributes.normal, cells = new Map(), p = new T.Vector3();
    const key = (x, y, z) => x + "," + y + "," + z;
    for (let i = 0; i < P.count; i++) {
      p.fromBufferAttribute(P, i).multiply(m.scale);
      const cx = Math.floor(p.x / GAP), cy = Math.floor(p.y / GAP), cz = Math.floor(p.z / GAP);
      let close = false;
      for (let dx = -1; dx <= 1 && !close; dx++) for (let dy = -1; dy <= 1 && !close; dy++) for (let dz = -1; dz <= 1 && !close; dz++)
        for (const q of cells.get(key(cx + dx, cy + dy, cz + dz)) || []) if (q.distanceTo(p) < GAP) { close = true; break; }
      if (close) continue;
      const k = key(cx, cy, cz); (cells.get(k) || cells.set(k, []).get(k)).push(p.clone());
      out.push([P.getX(i), P.getY(i), P.getZ(i), N.getX(i), N.getY(i), N.getZ(i)]);
    }
  }
  // everything else: area-weighted random points on the surface
  function randomPoints(m, out) {
    const { density } = m.userData.tag;
    const geo = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry;
    const P = geo.attributes.position, N = geo.attributes.normal, tris = P.count / 3;
    const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), cum = new Float32Array(tris);
    let area = 0;
    for (let i = 0; i < tris; i++) {
      a.fromBufferAttribute(P, i * 3).multiply(m.scale); b.fromBufferAttribute(P, i * 3 + 1).multiply(m.scale); c.fromBufferAttribute(P, i * 3 + 2).multiply(m.scale);
      area += b.sub(a).cross(c.sub(a)).length() / 2; cum[i] = area;
    }
    const count = Math.round(area * density);
    const p = new T.Vector3(), n = new T.Vector3(), n2 = new T.Vector3(), n3 = new T.Vector3();
    for (let k = 0; k < count; k++) {
      const r = Math.random() * area; let lo = 0, hi = tris - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < r) lo = mid + 1; else hi = mid; }
      let u = Math.random(), v = Math.random(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
      const i = lo * 3;
      p.fromBufferAttribute(P, i).multiplyScalar(1 - u - v).add(a.fromBufferAttribute(P, i + 1).multiplyScalar(u)).add(b.fromBufferAttribute(P, i + 2).multiplyScalar(v));
      n.fromBufferAttribute(N, i).multiplyScalar(1 - u - v).add(n2.fromBufferAttribute(N, i + 1).multiplyScalar(u)).add(n3.fromBufferAttribute(N, i + 2).multiplyScalar(v)).normalize();
      out.push([p.x, p.y, p.z, n.x, n.y, n.z]);
    }
    if (geo !== m.geometry) geo.dispose();
  }
  function glyphCloud(m) {
    const tag = m.userData.tag, pts = [];
    (tag.grid ? gridPoints : randomPoints)(m, pts);
    if (tag.side === T.DoubleSide && tag.kind === 0) // the inside of the hood, seen through the face opening
      for (let k = 0; k < pts.length; k += 3) { const [x, y, z, a, b, c] = pts[k]; pts.push([x, y, z, -a, -b, -c]); }
    const count = pts.length;
    const pos = new Float32Array(count * 3), nor = new Float32Array(count * 3), seed = new Float32Array(count), kinds = new Float32Array(count).fill(tag.kind);
    pts.forEach(([x, y, z, a, b, c], k) => { // nudge out along the normal so the glyph clears its occluder
      pos.set([x + a * 0.02, y + b * 0.02, z + c * 0.02], k * 3); nor.set([a, b, c], k * 3); seed[k] = Math.random();
    });
    const g = keep(new T.BufferGeometry());
    g.setAttribute("position", new T.BufferAttribute(pos, 3));
    g.setAttribute("aNormal", new T.BufferAttribute(nor, 3));
    g.setAttribute("aSeed", new T.BufferAttribute(seed, 1));
    g.setAttribute("aKind", new T.BufferAttribute(kinds, 1));
    const cloud = new T.Points(g, gMat); cloud.frustumCulled = false; m.add(cloud);
    return count;
  }
  let glyphCount = 0;
  character.traverse(o => { if (o.isMesh && o.userData.tag) glyphCount += glyphCloud(o); });

  /* ---------------- particles (orange glyph dust, shader driven) ---------------- */
  const pUniforms = {
    uTime: gUniforms.uTime, uPixel: gUniforms.uPixel, uSize: { value: 34 },
    uMouse: { value: new T.Vector3(99, 99, 0) }, uMouseOn: { value: 0 },
    uPulse: { value: new T.Vector3() }, uPulseT: { value: -10 }, uAtlas: gUniforms.uAtlas
  };
  const pMat = keep(new T.ShaderMaterial({
    uniforms: pUniforms, transparent: true, depthWrite: false, blending: T.AdditiveBlending,
    vertexShader: `
      uniform float uTime, uPixel, uSize, uMouseOn, uPulseT;
      uniform vec3 uMouse, uPulse;
      attribute vec3 aNormal; attribute float aSeed; attribute float aDrift;
      varying float vAlpha; varying float vSeed;
      void main() {
        vec3 p = position;
        float t = uTime * 0.6 + aSeed * 40.0;
        p += vec3(sin(t * 1.3 + aSeed * 7.0), cos(t * 1.1 + aSeed * 3.0), sin(t * 0.9 + aSeed * 5.0)) * 0.018;
        float life = fract(uTime * 0.07 * (0.5 + aSeed) + aSeed * 17.0);
        float away = aDrift * life * life;                  // some particles break away and fade
        p += aNormal * away * 0.9 + vec3(0.0, away * 0.5, 0.0);
        vec4 world = modelMatrix * vec4(p, 1.0);
        vec2 dm = world.xy - uMouse.xy;                     // cursor pushes nearby dust aside
        world.xy += uMouseOn * normalize(dm + 1e-4) * 0.16 * smoothstep(0.6, 0.0, length(dm));
        float age = uTime - uPulseT;                        // click: an expanding ring that pushes outward
        vec3 dp = world.xyz - uPulse; float dl = length(dp);
        float ring = exp(-pow((dl - age * 2.4) * 4.0, 2.0)) * exp(-age * 2.2);
        world.xyz += normalize(dp + 1e-4) * ring * 0.35;
        vec4 mv = viewMatrix * world;
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uSize * (0.35 + aSeed * 0.9) * uPixel / -mv.z;
        vAlpha = mix(1.0, 1.0 - life, aDrift) * (0.65 + 0.35 * sin(uTime * 3.0 + aSeed * 50.0)) + ring * 1.5;
        vSeed = aSeed;
      }`,
    fragmentShader: `
      varying float vAlpha; varying float vSeed;
      ${GLYPH_GLSL}
      void main() {
        float ink = glyph(floor(fract(vSeed * 7.13) * ${CHARS.length}.0));
        if (ink < 0.3) discard;
        vec3 col = vSeed < 0.8 ? vec3(0.62, 0.63, 0.66) : vec3(0.95, 0.95, 0.97);
        gl_FragColor = vec4(col, ink * vAlpha * 0.55);
      }`
  }));

  function particles(count, sampler, parent) {
    const pos = new Float32Array(count * 3), nor = new Float32Array(count * 3), seed = new Float32Array(count), drift = new Float32Array(count);
    const v = new T.Vector3(), n = new T.Vector3();
    for (let i = 0; i < count; i++) {
      sampler(v, n);
      pos.set([v.x, v.y, v.z], i * 3); nor.set([n.x, n.y, n.z], i * 3);
      seed[i] = Math.random(); drift[i] = Math.random() < 0.22 ? 1 : 0;
    }
    const g = keep(new T.BufferGeometry());
    g.setAttribute("position", new T.BufferAttribute(pos, 3));
    g.setAttribute("aNormal", new T.BufferAttribute(nor, 3));
    g.setAttribute("aSeed", new T.BufferAttribute(seed, 1));
    g.setAttribute("aDrift", new T.BufferAttribute(drift, 1));
    const pts = new T.Points(g, pMat); pts.frustumCulled = false; parent.add(pts);
  }
  // around the hood, never in front of the face
  particles(CFG.particlesHood, (v, n) => {
    for (;;) {
      n.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
      if (n.lengthSq() > 1 || n.lengthSq() < 0.01) continue;
      n.normalize();
      const fx = n.x / 0.8, fy = (n.y + 0.25) / 0.9;
      if (n.z > -0.05 && fx * fx + fy * fy < 1) continue;
      v.copy(n).multiplyScalar(0.62 + Math.pow(Math.random(), 3) * 0.25); v.y += 0.04; v.z -= 0.03;
      return;
    }
  }, headContent);
  // across the shoulders, weighted to the silhouette edge
  particles(CFG.particlesBody, (v, n) => {
    for (;;) {
      n.set(Math.random() * 2 - 1, Math.random() * 0.9, Math.random() * 2 - 1).normalize();
      if (Math.random() > Math.abs(n.x) * 0.8 + n.y * 0.6) continue;
      v.set(n.x * 1.18, n.y * 0.5 + 0.05, n.z * 0.6).addScaledVector(n, Math.pow(Math.random(), 3) * 0.3);
      if (v.z > 0.2 && Math.abs(v.x) < 0.45 && v.y > 0.35) continue; // keep the chin clear
      return;
    }
  }, torso);

  /* ---------------- floating code fragments ---------------- */
  const frags = [];
  for (let i = 0; i < CFG.fragments; i++) {
    const text = FRAGMENTS[i % FRAGMENTS.length];
    const tex = canvasTex(256, 64, (g, w, h) => {
      g.font = "600 34px ui-monospace, Menlo, Consolas, monospace"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillStyle = i % 5 === 0 ? "#e5e7eb" : "#9ca3af"; g.fillText(text, w / 2, h / 2);
    });
    const s = new T.Sprite(keep(new T.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0 })));
    s.scale.set(0.5, 0.125, 1);
    const side = i % 2 ? 1 : -1;
    s.userData = { x: side * (0.75 + Math.random() * 0.9), y: -1.9 + Math.random() * 2.8, z: -0.6 + Math.random() * 0.9,
      speed: 0.04 + Math.random() * 0.06, ph: Math.random() * 6.28, ox: 0, oy: 0, max: 0.18 + Math.random() * 0.22 };
    scene.add(s); frags.push(s);
  }

  // lighting lives in the glyph shader (key light, rim, orange spill from the lenses);
  // the soft orange aura behind the figure is CSS (.entity::before), so it can fade past the canvas edges

  /* ---------------- tracking (cursor -> head rotation) ---------------- */
  const look = { yaw: 0, pitch: 0.04 }, rest = { yaw: 0, pitch: 0.04 };
  const qT = new T.Quaternion(), eul = new T.Euler(0, 0, 0, "YXZ");
  function turn(obj, pitch, yaw, roll, rate, dt) {
    eul.set(pitch, yaw, roll); qT.setFromEuler(eul);
    obj.quaternion.slerp(qT, 1 - Math.exp(-rate * dt));
  }
  let t = 0, alert = 0, still = false;
  const lensScreen = new T.Vector3();

  function update(dt) {
    t += dt;
    const idle = still ? 0 : 1;
    const yaw = look.yaw + idle * 0.025 * Math.sin(t * 0.5), pitch = look.pitch + idle * 0.02 * Math.sin(t * 0.73 + 1);
    turn(head, pitch * CFG.headShare, yaw * CFG.headShare, -yaw * 0.06, CFG.headRate, dt);
    turn(neck, pitch * CFG.neckShare, yaw * CFG.neckShare, 0, CFG.neckRate, dt);
    turn(torso, pitch * CFG.torsoPitch, yaw * CFG.torsoYaw, 0, CFG.torsoRate, dt);
    const breath = idle * Math.sin(t * 1.3);
    torso.scale.set(1 + breath * 0.006, 1 + breath * 0.012, 1 + breath * 0.008);
    torso.position.y = -1.3 + breath * 0.008;

    // cursor proximity to the spectacles -> alertness
    let near = 0;
    if (ptr.active) {
      lenses[0].getWorldPosition(lensScreen).project(camera);
      const r = canvas.getBoundingClientRect();
      const lx = (lensScreen.x + 1) / 2 * r.width + r.left, ly = (1 - lensScreen.y) / 2 * r.height + r.top;
      near = 1 - smooth(90, 460, Math.hypot(ptr.cx - lx, ptr.cy - ly));
    }
    alert += (near - alert) * (1 - Math.exp(-4 * dt));
    const flick = idle * (0.08 * Math.sin(t * 2.3) + 0.04 * Math.sin(t * 7.1));
    gUniforms.uLens.value = 0.85 + 0.3 * alert + flick;
    for (const g of glows) g.material.opacity = 0.12 + 0.2 * alert + flick * 0.3;

    pUniforms.uTime.value = t;
    pUniforms.uMouseOn.value += ((ptr.active ? 1 : 0) - pUniforms.uMouseOn.value) * (1 - Math.exp(-5 * dt));

    for (const s of frags) {
      const u = s.userData;
      u.y += u.speed * dt; if (u.y > 1.1) u.y = -2.0;
      let ox = 0, oy = 0;
      if (ptr.active) { // fragments slide away from the cursor
        const dx = u.x - mouseWorld.x, dy = u.y - mouseWorld.y, d = Math.hypot(dx, dy);
        if (d < 0.7) { const f = (0.7 - d) / 0.7 * 0.35; ox = dx / (d || 1) * f; oy = dy / (d || 1) * f; }
      }
      u.ox += (ox - u.ox) * (1 - Math.exp(-6 * dt)); u.oy += (oy - u.oy) * (1 - Math.exp(-6 * dt));
      s.position.set(u.x + Math.sin(t * 0.4 + u.ph) * 0.05 + u.ox, u.y + u.oy, u.z);
      s.material.opacity = u.max * smooth(-2.0, -1.6, u.y) * smooth(1.1, 0.7, u.y);
    }

    camera.position.set(camBase.x + idle * Math.sin(t * 0.13) * 0.08, camBase.y + idle * Math.sin(t * 0.17) * 0.05, camBase.z);
    camera.lookAt(camLook);
  }

  /* ---------------- input ---------------- */
  const ptr = { active: false, cx: 0, cy: 0 };
  const ndc = new T.Vector2(), ray = new T.Raycaster();
  const lookPlane = new T.Plane(new T.Vector3(0, 0, 1), -CFG.lookDepth), bodyPlane = new T.Plane(new T.Vector3(0, 0, 1), 0);
  const lookTarget = new T.Vector3(), mouseWorld = new T.Vector3(99, 99, 0), headPos = new T.Vector3(0, 0, 0);
  let touchTimer = 0;

  function aim(cx, cy) {
    const r = canvas.getBoundingClientRect();
    ptr.active = true; ptr.cx = cx; ptr.cy = cy;
    ndc.set((cx - r.left) / r.width * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    if (ray.ray.intersectPlane(bodyPlane, mouseWorld)) pUniforms.uMouse.value.copy(mouseWorld);
    if (!ray.ray.intersectPlane(lookPlane, lookTarget)) return;
    const d = lookTarget.sub(headPos);
    look.yaw = clamp(Math.atan2(d.x, d.z), -CFG.yawLimit, CFG.yawLimit);
    look.pitch = clamp(Math.atan2(-d.y, Math.hypot(d.x, d.z)), CFG.pitchUp, CFG.pitchDown);
  }
  function neutral() { ptr.active = false; look.yaw = rest.yaw; look.pitch = rest.pitch; }
  const onPointerMove = e => { if (e.pointerType !== "touch") aim(e.clientX, e.clientY); };
  const onTouch = e => { const tch = e.touches[0]; if (tch) { clearTimeout(touchTimer); aim(tch.clientX, tch.clientY); } };
  const onTouchEnd = () => { clearTimeout(touchTimer); touchTimer = setTimeout(neutral, 1500); };
  const onPointerDown = e => {
    if (still) return;
    const r = root.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    aim(e.clientX, e.clientY);
    pUniforms.uPulse.value.copy(mouseWorld); pUniforms.uPulseT.value = t; alert = 1;
  };

  /* ---------------- loop, resize, visibility ---------------- */
  let raf = 0, last = 0, running = false, onScreen = true;
  const draw = () => renderer.render(scene, camera);
  function resize() {
    const r = canvas.parentElement.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
    const w = Math.max(1, cr.width || r.width), h = Math.max(1, cr.height || r.height);
    const px = Math.min(2, window.devicePixelRatio || 1);
    renderer.setPixelRatio(px); renderer.setSize(w, h, false);
    gUniforms.uPixel.value = px * h / 600;            // glyph size stays proportional to the canvas
    camera.aspect = w / h;
    camBase.z = 5.0 * Math.max(1, 0.78 / camera.aspect); // narrow screens: step back so the shoulders fit
    camera.updateProjectionMatrix();
    if (!running) { update(0); draw(); }
  }
  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    update(dt); draw();
  }
  function sync() {
    still = reduce.matches;
    const go = onScreen && !document.hidden && !still;
    if (go && !running) { running = true; last = performance.now(); raf = requestAnimationFrame(frame); }
    else if (!go && running) { running = false; cancelAnimationFrame(raf); }
    if (still) { // reduced motion: a single calm, front-facing frame
      neutral(); head.quaternion.identity(); neck.quaternion.identity(); torso.quaternion.identity();
      update(0); draw();
    }
  }

  const ro = "ResizeObserver" in window ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(root); else window.addEventListener("resize", resize);
  const io = "IntersectionObserver" in window ? new IntersectionObserver(es => { onScreen = es[0].isIntersecting; sync(); }) : null;
  if (io) io.observe(root);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerdown", onPointerDown, { passive: true });
  window.addEventListener("touchstart", onTouch, { passive: true });
  window.addEventListener("touchmove", onTouch, { passive: true });
  window.addEventListener("touchend", onTouchEnd, { passive: true });
  document.documentElement.addEventListener("mouseleave", neutral);
  window.addEventListener("blur", neutral);
  document.addEventListener("visibilitychange", sync);
  if (reduce.addEventListener) reduce.addEventListener("change", sync);
  resize(); sync();

  window.hoodedCharacter = {
    look, head, neck, torso,
    destroy() {
      running = false; cancelAnimationFrame(raf); clearTimeout(touchTimer);
      if (ro) ro.disconnect(); else window.removeEventListener("resize", resize);
      if (io) io.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("touchstart", onTouch);
      window.removeEventListener("touchmove", onTouch);
      window.removeEventListener("touchend", onTouchEnd);
      document.documentElement.removeEventListener("mouseleave", neutral);
      window.removeEventListener("blur", neutral);
      document.removeEventListener("visibilitychange", sync);
      if (reduce.removeEventListener) reduce.removeEventListener("change", sync);
      disposables.forEach(d => d.dispose && d.dispose());
      renderer.dispose(); canvas.remove();
    }
  };
})();
