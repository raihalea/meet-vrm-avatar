// three + @pixiv/three-vrm で VRM を canvas に描画するレンダラ
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { applyBlendshapesToVrm, type ExpressionTarget } from './blendshape-map.js';

interface RendererSize {
  width: number;
  height: number;
  fps: number;
}

interface TrackingFrame {
  blendshapes: Float32Array;
  headMatrix: Float32Array;
  ts: number;
}

const CLAMP_HEAD_RAD = (35 * Math.PI) / 180; // ±35°

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * MediaPipe の facialTransformationMatrix (列優先 4x4) から VRM 用回転を抽出。
 * VRM head ボーンに直接適用するためのオイラー角を返す。
 */
function extractHeadEulerFromMatrix(m: Float32Array): THREE.Euler {
  // MediaPipe matrix は列優先 (data[col*4 + row])
  const mat = new THREE.Matrix4().fromArray(m);
  const euler = new THREE.Euler().setFromRotationMatrix(mat, 'YXZ');
  // 座標系の差を吸収: MediaPipe の x/y は画像座標寄りなので符号反転して
  // 「カメラに対して右を向いたらアバターも右を向く」ように合わせる。
  return new THREE.Euler(
    clamp(-euler.x, -CLAMP_HEAD_RAD, CLAMP_HEAD_RAD),
    clamp(-euler.y, -CLAMP_HEAD_RAD, CLAMP_HEAD_RAD),
    clamp(euler.z, -CLAMP_HEAD_RAD, CLAMP_HEAD_RAD),
    'YXZ',
  );
}

class VrmExpressionAdapter implements ExpressionTarget {
  constructor(private vrm: VRM) {}
  setValue(name: string, value: number): boolean {
    const em = this.vrm.expressionManager;
    if (!em) return false;
    const expr = em.getExpression(name);
    if (!expr) return false;
    em.setValue(name, value);
    return true;
  }
}

export class VrmRenderer {
  readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
  private clock = new THREE.Clock();
  private vrm: VRM | null = null;
  private expressionAdapter: VrmExpressionAdapter | null = null;
  private size: RendererSize | null = null;
  private rafId: number | null = null;
  private latest: TrackingFrame | null = null;

  // スムージング用に保持する補間後の値
  private smoothedBlendshapes: Float32Array | null = null;
  private smoothedHeadEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  private smoothing = 0.4;
  private bgColor = new THREE.Color(0x202833);
  private running = false;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1280;
    this.canvas.height = 720;

    // シーンの基本構成
    this.scene.background = this.bgColor;
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444466, 1.0);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.5);
    dir.position.set(1, 2, 2);
    this.scene.add(dir);

    this.camera.position.set(0, 1.4, 1.2);
    this.camera.lookAt(0, 1.4, 0);
  }

  setSmoothing(v: number): void {
    this.smoothing = clamp(v, 0, 0.95);
  }

  /**
   * VRM バイト列から VRM をロード。fetch は発生させない (CSP 回避)。
   */
  async loadVrm(buffer: ArrayBuffer): Promise<void> {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.parseAsync(buffer, '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) throw new Error('VRM data not found in gltf');

    // 不要要素を除去して軽量化
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);

    // 旧 VRM 0.x は Z+ 方向が後ろなので 180° 回す
    vrm.scene.rotation.y = Math.PI;

    if (this.vrm) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    this.vrm = vrm;
    this.expressionAdapter = new VrmExpressionAdapter(vrm);
    this.scene.add(vrm.scene);
  }

  ensureStarted(size: RendererSize): void {
    if (!this.renderer) {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: false,
      });
      this.renderer.setPixelRatio(1);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    }
    this.size = size;
    this.canvas.width = size.width;
    this.canvas.height = size.height;
    this.renderer.setSize(size.width, size.height, false);
    this.camera.aspect = size.width / size.height;
    this.camera.updateProjectionMatrix();

    if (!this.running) {
      this.running = true;
      this.loop();
    }
  }

  stop(): void {
    this.running = false;
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  pushTracking(frame: TrackingFrame): void {
    this.latest = frame;
  }

  private loop = (): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);

    const delta = this.clock.getDelta();
    if (this.vrm && this.expressionAdapter && this.latest) {
      // ブレンドシェイプ スムージング
      const incoming = this.latest.blendshapes;
      if (!this.smoothedBlendshapes || this.smoothedBlendshapes.length !== incoming.length) {
        this.smoothedBlendshapes = new Float32Array(incoming);
      } else {
        const a = this.smoothing;
        for (let i = 0; i < incoming.length; i++) {
          this.smoothedBlendshapes[i] = this.smoothedBlendshapes[i] * a + incoming[i] * (1 - a);
        }
      }
      applyBlendshapesToVrm(this.smoothedBlendshapes, this.expressionAdapter);

      // 頭部回転 スムージング
      const targetEuler = extractHeadEulerFromMatrix(this.latest.headMatrix);
      const a = this.smoothing;
      this.smoothedHeadEuler.x = this.smoothedHeadEuler.x * a + targetEuler.x * (1 - a);
      this.smoothedHeadEuler.y = this.smoothedHeadEuler.y * a + targetEuler.y * (1 - a);
      this.smoothedHeadEuler.z = this.smoothedHeadEuler.z * a + targetEuler.z * (1 - a);

      const humanoid = this.vrm.humanoid;
      if (humanoid) {
        const head = humanoid.getNormalizedBoneNode('head');
        if (head) {
          head.rotation.set(
            this.smoothedHeadEuler.x,
            this.smoothedHeadEuler.y,
            this.smoothedHeadEuler.z,
            'YXZ',
          );
        }
      }
    }

    if (this.vrm) this.vrm.update(delta);
    if (this.renderer) this.renderer.render(this.scene, this.camera);
  };

  getSize(): RendererSize | null {
    return this.size;
  }
}
