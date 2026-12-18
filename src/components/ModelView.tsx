import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { errorText } from "../api";
import { t } from "../lib/i18n";
import { addLights, dispose, frame, loadModel, modelTextureFilter, stats } from "../lib/models";
import { onThemeColors, reducedMotion, themeColor } from "../lib/prefs";
import { useStore } from "../store";
import type { Asset } from "../types";
import { useTextureFilter } from "./TextureFilter";
import { chip, toggleChip, usePreviewFailure } from "./Viewers";

/** GridHelper bakes its colours into the geometry. Rebuild only while the striped view is active. */
function showGrid(scene: THREE.Scene, size: number, floor: THREE.Vector3) {
  let grid: THREE.GridHelper;
  const draw = () => {
    grid?.removeFromParent().dispose();
    grid = new THREE.GridHelper(size, 20, new THREE.Color(themeColor("--line-x")), new THREE.Color(themeColor("--line")));
    grid.position.copy(floor);
    scene.add(grid);
  };
  draw();
  const stop = onThemeColors(draw);
  return () => {
    stop();
    grid.removeFromParent().dispose();
  };
}

/** Move the shadow layer with the model's projected centre. Orbiting leaves the ellipse horizontal. */
function trackShadow(camera: THREE.PerspectiveCamera, center: THREE.Vector3, layer: HTMLElement) {
  const home = camera.position.distanceTo(center);
  const point = new THREE.Vector3();
  return () => {
    if (layer.hidden) return;
    camera.updateMatrixWorld();
    point.copy(center).applyMatrix4(camera.matrixWorldInverse);
    const depth = -point.z;
    if (depth <= camera.near) {
      layer.style.transform = "scale(0)";
      return;
    }
    point.applyMatrix4(camera.projectionMatrix);
    // Avoid tiny style changes from floating-point noise as the camera orbits its target.
    const x = (point.x * 50).toFixed(3);
    const y = (point.y * -50).toFixed(3);
    layer.style.transform = `translate(${x}%, ${y}%) scale(${(home / depth).toFixed(4)})`;
  };
}

// Its own chunk: three.js loads on the first model preview, not at startup.
export default function ModelView({ asset, full }: { asset: Asset; full: boolean }) {
  const nearest = useTextureFilter(asset);
  const background = useStore((s) => s.modelBackground);
  const sampler = useRef<ReturnType<typeof modelTextureFilter> | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const shadow = useRef<HTMLDivElement>(null);
  const projectShadow = useRef<() => void>(() => {});
  const mountGrid = useRef<() => VoidFunction>(null);
  const [wireframe, setWireframe] = useState(false);
  // Turning the model without dragging it (WCAG 2.5.7).
  const [spin, setSpin] = useState(false);
  // Animated models play their first clip unless the OS asks for reduced motion; full screen can toggle it.
  const [playClip, setPlayClip] = useState(() => !reducedMotion());
  const playing = useRef(playClip);
  playing.current = playClip;
  const [info, setInfo] = useState<{ vertices: number; triangles: number; clips: number } | null>(null);
  const fail = usePreviewFailure();
  const wire = useRef<(on: boolean) => void>(() => {});
  const reset = useRef<() => void>(() => {});
  const rotate = useRef<(on: boolean) => void>(() => {});

  useEffect(() => {
    const el = box.current;
    const layer = shadow.current;
    if (!el || !layer) return;
    setInfo(null);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    addLights(scene);
    const camera = new THREE.PerspectiveCamera(40, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    rotate.current = (on) => {
      controls.autoRotate = on;
    };
    const clock = new THREE.Clock();
    let mixer: THREE.AnimationMixer | null = null;
    let object: THREE.Object3D | null = null;
    let raf = 0;
    let live = true;

    const resize = () => {
      const { clientWidth: w, clientHeight: h } = el;
      if (!w || !h) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      projectShadow.current();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = clock.getDelta();
      if (playing.current) mixer?.update(dt);
      controls.update();
      renderer.render(scene, camera);
    };
    loop();

    loadModel(asset, renderer)
      .then(({ object: o, animations }) => {
        if (!live) return dispose(o);
        object = o;
        sampler.current = modelTextureFilter(o);
        scene.add(o);
        const r = frame(camera, o, controls.target);
        reset.current = () => frame(camera, o, controls.target);
        const center = controls.target.clone();
        const floor = center.clone().setY(new THREE.Box3().setFromObject(o).min.y);
        mountGrid.current = () => showGrid(scene, r * 4, floor);
        projectShadow.current = trackShadow(camera, center, layer);
        controls.addEventListener("change", projectShadow.current);
        if (animations.length) {
          mixer = new THREE.AnimationMixer(o);
          mixer.clipAction(animations[0]).play();
          mixer.update(0);
        }
        wire.current = (on) =>
          o.traverse((c) => {
            const m = (c as THREE.Mesh).material;
            for (const mat of Array.isArray(m) ? m : m ? [m] : []) (mat as THREE.MeshStandardMaterial).wireframe = on;
          });
        setInfo({ ...stats(o), clips: animations.length });
      })
      .catch((e) => live && fail(errorText(e)));

    return () => {
      live = false;
      sampler.current = null;
      mountGrid.current = null;
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.removeEventListener("change", projectShadow.current);
      projectShadow.current = () => {};
      controls.dispose();
      if (object) dispose(object);
      renderer.dispose();
      // Frees the WebGL context now, not at garbage collection: past 16 live contexts the browser kills the oldest,
      // which is the one model thumbnails render with.
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [asset.id, asset.path, asset.mtime, asset.cacheStamp, fail]);

  useEffect(() => {
    if (!info) return;
    if (background === "stripes") return mountGrid.current?.();
    if (background === "studio") projectShadow.current();
  }, [background, info]);
  useEffect(() => wire.current(wireframe), [wireframe, info]);
  useEffect(() => sampler.current?.(nearest), [nearest, info]);
  useEffect(() => rotate.current(spin), [spin, info]);

  return (
    <div className="model-backdrop model-viewport relative isolate size-full overflow-hidden">
      <div ref={shadow} aria-hidden hidden={!info || background !== "studio"} className="studio-shadow pointer-events-none absolute inset-0" />
      <div ref={box} className="relative size-full cursor-grab active:cursor-grabbing" />
      {!info && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <span role="status" className={chip}>{t("modelView.loading")}</span>
        </div>
      )}
      {info && (
        <div className="absolute bottom-2.5 left-2.5 flex max-w-[calc(100%-1.25rem)] flex-wrap items-center gap-1.5">
          <span className={chip}>
            {t("modelView.triangles", { count: info.triangles })} · {t("modelView.vertices", { count: info.vertices })}
            {info.clips > 0 && ` · ${t("modelView.clips", { count: info.clips })}`}
          </span>
          {full && (
            <>
              <button type="button" aria-pressed={wireframe} onClick={() => setWireframe((w) => !w)} className={toggleChip(wireframe)}>
                {t("modelView.wireframe")}
              </button>
              {info.clips > 0 && (
                <button type="button" aria-pressed={playClip} onClick={() => setPlayClip((p) => !p)} className={toggleChip(playClip)}>
                  {t("modelView.animate")}
                </button>
              )}
              <button type="button" aria-pressed={spin} onClick={() => setSpin((on) => !on)} className={toggleChip(spin)}>
                {t("modelView.autoRotate")}
              </button>
              <button type="button" onClick={() => reset.current()} className={clsx(chip, "font-sans")}>
                {t("modelView.resetView")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
