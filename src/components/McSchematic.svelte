<svelte:options customElement="mc-schematic" />

<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    parseLitematic,
    blockColor,
    isTransparent,
    normalizeStateKey,
    type Litematic,
    type ModelAtlas,
    type ModelFace,
    type BlockModel,
    type AtlasInfo,
  } from "@/lib/litematic";

  let { src = "" }: { src?: string } = $props();

  let mount: HTMLDivElement;
  let status = $state<"idle" | "loading" | "ready" | "error">("idle");
  let message = $state("");
  let schematic = $state<Litematic | null>(null);

  let THREE: typeof import("three") | null = null;
  let OrbitControls: typeof import("three/examples/jsm/controls/OrbitControls.js").OrbitControls | null = null;
  let scene: import("three").Scene | null = null;
  let camera: import("three").PerspectiveCamera | null = null;
  let renderer: import("three").WebGLRenderer | null = null;
  let controls: InstanceType<typeof OrbitControls> | null = null;
  let frameId = 0;
  let resizeObserver: ResizeObserver | null = null;
  let initialCamera: [number, number, number] = [10, 10, 14];
  let loadToken = 0;

  let modelAtlas: ModelAtlas | null = null;
  let atlasTexture: import("three").Texture | null = null;
  let atlasPromise: Promise<void> | null = null;

  function disposeViewer() {
    if (frameId) cancelAnimationFrame(frameId);
    frameId = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    controls?.dispose();
    controls = null;
    if (scene) {
      scene.traverse((object) => {
        const mesh = object as import("three").Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const material = mesh.material as import("three").Material | import("three").Material[];
        if (Array.isArray(material)) material.forEach((m) => m.dispose());
        else material?.dispose?.();
      });
    }
    scene = null;
    renderer?.dispose();
    renderer?.domElement.remove();
    renderer = null;
    camera = null;
  }

  async function ensureThree() {
    if (THREE) return;
    THREE = await import("three");
    ({ OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js"));
  }

  async function ensureAtlas() {
    if (modelAtlas && atlasTexture) return;
    if (atlasPromise) return atlasPromise;
    atlasPromise = (async () => {
      const [modelsRes, atlasRes, tex] = await Promise.all([
        fetch("/mc/models.json"),
        fetch("/mc/atlas.json"),
        new Promise<import("three").Texture>((resolve, reject) => {
          THREE!.TextureLoader.prototype.load.call(
            new THREE!.TextureLoader(),
            "/mc/atlas.png",
            resolve,
            undefined,
            reject,
          );
        }),
      ]);
      if (!modelsRes.ok || !atlasRes.ok) throw new Error(`模型/纹理映射加载失败`);
      const [models, atlas] = await Promise.all([modelsRes.json(), atlasRes.json()]) as [Record<string, any>, AtlasInfo];
      modelAtlas = { models, atlas };
      // Keep crisp pixels up close, but downsample with mipmaps + anisotropy:
      // nearest-neighbour minification turns 16px tiles into aliasing noise.
      tex.magFilter = THREE!.NearestFilter;
      tex.minFilter = THREE!.LinearMipmapLinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = 4;
      tex.colorSpace = THREE!.SRGBColorSpace;
      tex.needsUpdate = true;
      atlasTexture = tex;
    })();
    try { await atlasPromise; } finally { atlasPromise = null; }
  }

  function animate() {
    frameId = requestAnimationFrame(animate);
    controls?.update();
    renderer?.render(scene!, camera!);
  }

  /** Convert a face's 0..16 UV into atlas-normalised (s,t) with t flipped for WebGL. */
  function mapUV(tu: number, tv: number, rect: { u0: number; v0: number; u1: number; v1: number }, info: AtlasInfo): [number, number] {
    const tile = info.tile;
    const px = rect.u0 + (tu / 16) * tile;
    const pyTop = rect.v0 + (tv / 16) * tile; // pixel, from image top
    const s = px / info.atlasW;
    const t = 1 - pyTop / info.atlasH; // TextureLoader flipY=true -> image top is t=1
    return [s, t];
  }

  /**
   * Build one BufferGeometry from all parts of a block model. Positions are in
   * model space 0..16; caller scales by 1/16. A vertex colour flags emissive
   * faces so they can be brightened in the shader-free Lambert material.
   */
  function geometryFromModel(model: BlockModel, info: AtlasInfo): import("three").BufferGeometry | null {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const A = THREE!;

    for (const part of model.parts) {
      for (const face of Object.values(part.faces)) {
        if (!face) continue;
        const rect = info.atlas[face.texture];
        if (!rect) continue;
        const base = positions.length / 3;
        for (let i = 0; i < 4; i++) {
          const c = face.corners[i];
          positions.push((c[0] - 8) / 16, (c[1] - 8) / 16, (c[2] - 8) / 16);
          const [s, t] = mapUV(face.uv[i][0], face.uv[i][1], rect, info);
          uvs.push(s, t);
        }
        // Same triangulation as three.js BoxGeometry's buildPlane for its
        // non-ring vertex layout: (0,2,1) and (2,3,1). A naive (0,1,2)/(0,2,3)
        // yields opposite winding and half of every face gets back-face culled.
        indices.push(base, base + 2, base + 1, base + 2, base + 3, base + 1);
      }
    }
    if (!positions.length) return null;
    const geo = new A.BufferGeometry();
    geo.setAttribute("position", new A.Float32BufferAttribute(positions, 3));
    geo.setAttribute("uv", new A.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    // Faces do not share vertices, so computed normals are exact face normals –
    // this stays correct for rotated elements/blockstates (a static dir->normal
    // table would not).
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }

  function buildViewer(data: Litematic) {
    disposeViewer();
    if (!THREE || !OrbitControls || !mount) return;

    const blocks = data.regions.flatMap((r) => r.blocks);
    if (!blocks.length) throw new Error("这个投影文件里没有非空方块");

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const b of blocks) {
      minX = Math.min(minX, b.x); minY = Math.min(minY, b.y); minZ = Math.min(minZ, b.z);
      maxX = Math.max(maxX, b.x); maxY = Math.max(maxY, b.y); maxZ = Math.max(maxZ, b.z);
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
    const dx = maxX - minX + 1, dy = maxY - minY + 1, dz = maxZ - minZ + 1;
    const maxDim = Math.max(dx, dy, dz);

    scene = new THREE.Scene();
    scene.add(new THREE.AmbientLight(0xffffff, 0.8));
    const key = new THREE.DirectionalLight(0xffffff, 0.75);
    key.position.set(maxDim, maxDim * 2, maxDim);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xa9c8ff, 0.3);
    fill.position.set(-maxDim, maxDim, -maxDim);
    scene.add(fill);

    // Group blocks by exact state key (each has its own real geometry).
    type Group = { key: string; blocks: typeof blocks; model: BlockModel | null; color: string; transparent: boolean };
    const groups = new Map<string, Group>();
    for (const block of blocks) {
      const key = normalizeStateKey(block.state);
      const model = modelAtlas?.models[key] ?? null;
      const transparent = model?.transparent ?? isTransparent(block.state);
      const group = groups.get(key) ?? { key, blocks: [], model, color: blockColor(block.state), transparent };
      group.blocks.push(block);
      groups.set(key, group);
    }

    const matrix = new THREE.Matrix4();
    for (const group of groups.values()) {
      const textured = !!(group.model && atlasTexture && modelAtlas);
      const geometry = textured
        ? geometryFromModel(group.model!, modelAtlas!.atlas)
        : new THREE.BoxGeometry(0.98, 0.98, 0.98);

      if (!geometry) continue;
      const material = new THREE.MeshLambertMaterial({
        map: textured ? atlasTexture : null,
        color: textured ? 0xffffff : group.color,
        alphaTest: textured ? 0.5 : 0,
        transparent: group.transparent,
        opacity: group.transparent ? 0.55 : 1,
        depthWrite: !group.transparent,
        side: group.transparent ? THREE.DoubleSide : THREE.FrontSide,
        emissive: textured && group.model!.emissive ? new THREE.Color(0x333333) : new THREE.Color(0x000000),
      });
      const mesh = new THREE.InstancedMesh(geometry, material, group.blocks.length);
      group.blocks.forEach((block, i) => {
        matrix.makeTranslation(block.x - cx, block.y - cy, block.z - cz);
        mesh.setMatrixAt(i, matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      scene.add(mesh);
    }

    const grid = new THREE.GridHelper(
      Math.max(dx, dz) * 1.4,
      Math.min(20, Math.max(4, Math.max(dx, dz))),
      0x8fa6c4,
      0xccd4e0,
    );
    grid.position.y = -dy / 2 - 0.02;
    (grid.material as import("three").Material).transparent = true;
    (grid.material as import("three").Material).opacity = 0.35;
    scene.add(grid);

    const width = mount.clientWidth || 640;
    const height = mount.clientHeight || 420;
    camera = new THREE.PerspectiveCamera(45, width / height, 0.1, maxDim * 40);
    initialCamera = [maxDim * 1.15, maxDim * 0.85, maxDim * 1.5];
    camera.position.set(...initialCamera);

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    renderer.domElement.setAttribute("aria-label", "Minecraft 投影 3D 预览");
    mount.appendChild(renderer.domElement);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxDistance = maxDim * 12;
    controls.minDistance = 1;
    controls.target.set(0, 0, 0);
    controls.update();

    resizeObserver = new ResizeObserver(() => {
      if (!mount || !renderer || !camera) return;
      const w = mount.clientWidth, h = mount.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    });
    resizeObserver.observe(mount);

    animate();
  }

  async function load(url: string) {
    const token = ++loadToken;
    disposeViewer();
    status = "loading";
    message = "";
    schematic = null;
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`下载投影失败：HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      const parsed = await parseLitematic(buffer);
      if (token !== loadToken) return;
      schematic = parsed;
      await ensureThree();
      if (token !== loadToken) return;
      try { await ensureAtlas(); } catch { message = ""; }
      if (token !== loadToken) return;
      buildViewer(parsed);
      if (token !== loadToken) { disposeViewer(); return; }
      status = "ready";
    } catch (error) {
      if (token !== loadToken) return;
      message = error instanceof Error ? error.message : String(error);
      status = "error";
    }
  }

  function resetView() {
    if (!camera || !controls) return;
    camera.position.set(...initialCamera);
    controls.target.set(0, 0, 0);
    controls.update();
  }

  $effect(() => {
    const url = src;
    if (url) void load(url);
  });

  onDestroy(() => {
    loadToken++;
    disposeViewer();
  });
</script>

<div class="mc-viewer">
  <div class="viewport" bind:this={mount}>
    {#if status === "loading"}
      <div class="state">正在加载投影…</div>
    {:else if status === "error"}
      <div class="state error">加载失败：{message}</div>
    {/if}
  </div>

  {#if schematic}
    <div class="info">
      <strong>{schematic.name}</strong>
      {#if schematic.author}<span>作者：{schematic.author}</span>{/if}
      <span>{schematic.size.x} × {schematic.size.y} × {schematic.size.z} · {schematic.blockCount} 方块</span>
    </div>
    <button class="reset" onclick={resetView} type="button">重置视角</button>
  {/if}
</div>

<style>
  .mc-viewer {
    position: relative;
    margin: 1.5rem 0;
    border: 1px solid #d7dce5;
    border-radius: 0.75rem;
    overflow: hidden;
    background: linear-gradient(160deg, #f6f8fc, #e9eef6);
    box-shadow: 0 8px 24px rgb(20 35 60 / 8%);
  }
  .viewport {
    position: relative;
    width: 100%;
    height: min(60vh, 520px);
    min-height: 320px;
  }
  .viewport :global(canvas) {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
  }
  .state {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font: 0.95rem system-ui, sans-serif;
    color: #526075;
  }
  .state.error {
    color: #b42318;
    padding: 1rem;
    text-align: center;
  }
  .info {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem 1rem;
    padding: 0.7rem 1rem;
    font: 0.85rem/1.5 system-ui, sans-serif;
    color: #4b5568;
    background: rgb(255 255 255 / 82%);
    border-top: 1px solid #d7dce5;
  }
  .info strong { color: #1f2937; }
  .reset {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    padding: 0.35rem 0.7rem;
    border: 1px solid #c9d2e0;
    border-radius: 0.5rem;
    background: rgb(255 255 255 / 90%);
    color: #334155;
    font: 0.8rem system-ui, sans-serif;
    cursor: pointer;
  }
  .reset:hover { background: white; }
  @media (prefers-color-scheme: dark) {
    .mc-viewer {
      background: linear-gradient(160deg, #1b2230, #111827);
      border-color: #334155;
    }
    .info {
      color: #cbd5e1;
      background: rgb(17 24 39 / 85%);
      border-color: #334155;
    }
    .info strong { color: #f3f4f6; }
    .reset {
      background: rgb(30 41 59 / 90%);
      border-color: #475569;
      color: #e2e8f0;
    }
  }
</style>
