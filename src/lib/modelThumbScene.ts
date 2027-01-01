// Keep the worker independent of window-only APIs and the full viewer's other loaders.
import * as THREE from "three";

export function addLights(scene: THREE.Scene) {
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 2.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(3, 5, 4);
  scene.add(key);
}

/** Points the camera at the object from a three-quarter angle so it fills the view. Returns the object's radius. */
export function frame(camera: THREE.PerspectiveCamera, object: THREE.Object3D, target?: THREE.Vector3): number {
  const box = new THREE.Box3().setFromObject(object);
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const r = sphere.radius || 1;
  const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
  camera.position.copy(sphere.center).add(new THREE.Vector3(1, 0.7, 1).normalize().multiplyScalar(dist * 1.05));
  camera.near = dist / 100;
  camera.far = dist * 100;
  camera.updateProjectionMatrix();
  camera.lookAt(sphere.center);
  target?.copy(sphere.center);
  return r;
}

export function dispose(object: THREE.Object3D) {
  object.traverse((c) => {
    const m = c as THREE.Mesh;
    m.geometry?.dispose();
    if (m instanceof THREE.SkinnedMesh) m.skeleton?.dispose();
    const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
    for (const mat of mats) {
      for (const v of Object.values(mat)) {
        if (!(v instanceof THREE.Texture)) continue;
        // These loaders own their decoded bitmaps. Texture.dispose only frees
        // the GPU allocation, leaving the CPU-side copy until collection.
        if (typeof ImageBitmap !== "undefined" && v.image instanceof ImageBitmap) v.image.close();
        v.dispose();
      }
      mat.dispose();
    }
  });
}
