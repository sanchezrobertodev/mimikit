import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { errorText } from "../api";
import { t } from "../lib/i18n";
import { addLights, dispose, frame, loadModel, stats } from "../lib/models";
import { onThemeColors, reducedMotion, themeColor } from "../lib/prefs";
import type { Asset } from "../types";
import { chip, Note, toggleChip, usePreviewFailure } from "./Viewers";

// Its own chunk: three.js loads on the first model preview, not at startup.
type ModelProps = { asset: Asset; full: boolean; hidden: boolean };

// Recreating a large texture and WebGL context on every quick toggle can leave
// several decodes pending GPU cleanup. Stop drawing now, release the scene once
// the window has stayed in the tray for a moment.
export default function ModelView({ hidden = false, ...props }: Omit<ModelProps, "hidden"> & { hidden?: boolean }) {
  const [released, setReleased] = useState(hidden);
  useEffect(() => {
    if (!hidden) {
      setReleased(false);
      return;
    }
    const timeout = setTimeout(() => setReleased(true), 1500);
    return () => clearTimeout(timeout);
  }, [hidden]);
  // A long stay unmounts Scene. On the first render back, seed the new
  // mixer paused, just like the still-mounted mixer on a quick return.
  return hidden && released ? null : <Scene {...props} hidden={hidden} startPaused={released} />;
}

function Scene({ asset, full, hidden, startPaused }: ModelProps & { startPaused: boolean }) {
  const suspended = useRef(hidden);
  suspended.current = hidden;
  const box = useRef<HTMLDivElement>(null);
  const [wireframe, setWireframe] = useState(false);
  // Turning the model without dragging it (WCAG 2.5.7).
  const [spin, setSpin] = useState(false);
  // Animated models play their first clip unless the OS asks for reduced motion; full screen can toggle it.
  const [playClip, setPlayClip] = useState(() => !startPaused && !reducedMotion());
  const playing = useRef(playClip);
  playing.current = playClip;
  // Which of the model's animations shows; full screen can pick another.
  const [clip, setClip] = useState(0);
  const [info, setInfo] = useState<{ vertices: number; triangles: number; clips: string[] } | null>(null);
  const fail = usePreviewFailure();
  const wire = useRef<(on: boolean) => void>(() => {});
  const showClip = useRef<(i: number) => void>(() => {});
  const reset = useRef<() => void>(() => {});
  const rotate = useRef<(on: boolean) => void>(() => {});
  const redraw = useRef<() => void>(() => {});

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setInfo(null);
    setClip(0);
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
    let mixer: THREE.AnimationMixer | null = null;
    let object: THREE.Object3D | null = null;
    let grid: THREE.GridHelper | null = null;
    // The grid bakes its colours in, so a theme change builds a new one.
    const placeGrid = (size: number, y: number) => {
      if (grid) {
        scene.remove(grid);
        grid.dispose();
      }
      grid = new THREE.GridHelper(size, 20, new THREE.Color(themeColor("--line-x")), new THREE.Color(themeColor("--line")));
      grid.position.y = y;
      scene.add(grid);
    };
    let regrid = () => {};
    let live = true;
    let raf: number | undefined;
    let lastFrame: number | undefined;

    // Static models can be millions of triangles. Draw only when the view
    // changes. OrbitControls emits changes during damping as well as input.
    const requestDraw = () => {
      if (live && !suspended.current && object && raf === undefined) raf = requestAnimationFrame(draw);
    };
    function draw(now: number) {
      raf = undefined;
      if (!live || suspended.current) return;
      const dt = lastFrame === undefined ? 0 : Math.min((now - lastFrame) / 1000, 0.1);
      if (playing.current) mixer?.update(dt);
      controls.update(dt);
      renderer.render(scene, camera);
      if (controls.autoRotate || (playing.current && mixer)) requestDraw();
      lastFrame = raf === undefined ? undefined : now;
    }
    redraw.current = requestDraw;
    controls.addEventListener("change", requestDraw);
    renderer.domElement.addEventListener("webglcontextrestored", requestDraw);
    const offTheme = onThemeColors(() => { regrid(); requestDraw(); });

    const resize = () => {
      const { clientWidth: w, clientHeight: h } = el;
      renderer.setSize(w, h);
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
      requestDraw();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    loadModel(asset, renderer)
      .then(({ object: o, animations }) => {
        if (!live) return dispose(o);
        object = o;
        scene.add(o);
        const r = frame(camera, o, controls.target);
        reset.current = () => { frame(camera, o, controls.target); requestDraw(); };
        const floor = new THREE.Box3().setFromObject(o).min.y;
        regrid = () => placeGrid(r * 4, floor);
        regrid();
        if (animations.length) {
          const m = new THREE.AnimationMixer(o);
          mixer = m;
          // Stopping a clip puts back what it moved, so the next one starts from the model's own pose.
          showClip.current = (i) => {
            m.stopAllAction();
            m.clipAction(animations[i]).play();
            m.update(0);
            requestDraw();
          };
          showClip.current(0);
        }
        wire.current = (on) =>
          o.traverse((c) => {
            const m = (c as THREE.Mesh).material;
            for (const mat of Array.isArray(m) ? m : m ? [m] : []) (mat as THREE.MeshStandardMaterial).wireframe = on;
          });
        setInfo({ ...stats(o), clips: animations.map((a, i) => a.name.trim() || `#${i + 1}`) });
      })
      .catch((e) => live && fail(errorText(e)));

    return () => {
      live = false;
      offTheme();
      if (raf !== undefined) cancelAnimationFrame(raf);
      controls.removeEventListener("change", requestDraw);
      renderer.domElement.removeEventListener("webglcontextrestored", requestDraw);
      ro.disconnect();
      controls.dispose();
      grid?.dispose();
      if (object) dispose(object);
      renderer.dispose();
      // Frees the WebGL context now, not at garbage collection: past 16 live contexts the browser kills the oldest,
      // which is the one model thumbnails render with.
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [asset.id, asset.path, asset.mtime, asset.cacheStamp, fail]);

  useEffect(() => { wire.current(wireframe); redraw.current(); }, [wireframe, info]);
  useEffect(() => { rotate.current(spin); redraw.current(); }, [spin, info]);
  useEffect(() => { redraw.current(); }, [playClip]);
  useEffect(() => {
    if (hidden) {
      setSpin(false);
      setPlayClip(false);
    } else redraw.current();
  }, [hidden]);

  return (
    <div className={clsx("stripes relative w-full overflow-hidden rounded-xl", full ? "h-full" : "h-[200px]")}>
      <div ref={box} className="h-full w-full" />
      {!info && (
        <div className="pointer-events-none absolute inset-0">
          <Note busy>{t("modelView.loading")}</Note>
        </div>
      )}
      {info && (
        <div className="absolute bottom-2.5 left-2.5 flex flex-wrap items-center gap-1.5">
          <span className={chip}>
            {t("modelView.triangles", { count: info.triangles })} · {t("modelView.vertices", { count: info.vertices })}
            {info.clips.length > 0 && ` · ${t("modelView.clips", { count: info.clips.length })}`}
          </span>
          {full && (
            <>
              <button type="button" aria-pressed={wireframe} onClick={() => setWireframe((w) => !w)} className={toggleChip(wireframe)}>
                {t("modelView.wireframe")}
              </button>
              {info.clips.length > 0 && (
                <button type="button" aria-pressed={playClip} onClick={() => setPlayClip((p) => !p)} className={toggleChip(playClip)}>
                  {t("modelView.animate")}
                </button>
              )}
              {info.clips.length > 1 && (
                <select
                  aria-label={t("modelView.clip")}
                  title={info.clips[clip]}
                  value={clip}
                  onChange={(e) => {
                    const i = Number(e.target.value);
                    setClip(i);
                    showClip.current(i);
                  }}
                  className={clsx(toggleChip(false), "max-w-64 truncate")}
                >
                  {info.clips.map((name, i) => (
                    <option key={i} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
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
