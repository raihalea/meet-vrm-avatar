// three + @pixiv/three-vrm で VRM を canvas に描画するレンダラ
// M5: 描画モードを 'avatar' / 'passthrough' / 'idle' で切替できる
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { applyBlendshapesToVrm, type ExpressionTarget } from './blendshape-map.js';
import { POSE_KEYS, type PoseKey } from '../shared/protocol.js';

interface RendererSize {
  width: number;
  height: number;
  fps: number;
}

interface TrackingFrame {
  blendshapes: Float32Array;
  headMatrix: Float32Array;
  pose: Float32Array;
  ts: number;
}

export type RenderMode = 'avatar' | 'passthrough' | 'idle';

const CLAMP_HEAD_RAD = (35 * Math.PI) / 180; // ±35°

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * MediaPipe の facialTransformationMatrix (列優先 4x4) から VRM 用回転を抽出。
 * VRM head ボーンに直接適用するためのオイラー角を返す。
 */
function extractHeadEulerFromMatrix(m: Float32Array): THREE.Euler {
  const mat = new THREE.Matrix4().fromArray(m);
  const euler = new THREE.Euler().setFromRotationMatrix(mat, 'YXZ');
  // ピッチ (X軸: 上下) は実機テストで反転していたため符号反転を解除。
  // ヨー (Y軸: 左右) は反転したまま (鏡像で「右を向く=アバターも右」になる)。
  return new THREE.Euler(
    clamp(euler.x, -CLAMP_HEAD_RAD, CLAMP_HEAD_RAD),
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

  // M5: 描画モード
  private mode: RenderMode = 'idle';

  // パススルー用: 実カメラ映像を canvas に描画する
  private passthroughVideo: HTMLVideoElement | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  // スムージング用に保持する補間後の値
  private smoothedBlendshapes: Float32Array | null = null;
  private smoothedHeadEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  // 腕ボーン回転のスムージング (左右 × upper/lower)
  private smoothedArmQuats: Record<string, THREE.Quaternion> = {};

  private smoothing = 0.4;
  private bgColor = new THREE.Color(0x202833);
  private bgPlane: THREE.Mesh | null = null;
  private bgPlaneMaterial: THREE.MeshBasicMaterial | null = null;
  private bgTexture: THREE.Texture | null = null;
  private running = false;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1280;
    this.canvas.height = 720;

    this.scene.background = this.bgColor;
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444466, 1.0);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.5);
    dir.position.set(1, 2, 2);
    this.scene.add(dir);

    this.camera.position.set(0, 1.4, 1.2);
    this.camera.lookAt(0, 1.4, 0);

    // 巨大な不透明背景プレート (アバターの遥か後ろ)。VRM の半透明描画が
    // 残ったとしても背景が「アルファ 0」に抜けないことを保証する。
    // setBackground で色や画像を後から切り替えられる。
    this.bgPlaneMaterial = new THREE.MeshBasicMaterial({
      color: this.bgColor,
      transparent: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.bgPlane = new THREE.Mesh(new THREE.PlaneGeometry(50, 30), this.bgPlaneMaterial);
    this.bgPlane.position.set(0, 1.4, -10);
    this.bgPlane.renderOrder = -1000;
    this.scene.add(this.bgPlane);
  }

  /**
   * 背景の色 / 画像を切り替える。
   * - imageDataUrl が設定されていればテクスチャ表示
   * - null なら color の単色
   */
  setBackground(color: string, imageDataUrl: string | null): void {
    if (!this.bgPlaneMaterial) return;
    const parsedColor = new THREE.Color(color);
    this.bgColor = parsedColor;
    this.scene.background = parsedColor;
    if (this.renderer) this.renderer.setClearColor(parsedColor, 1.0);

    if (imageDataUrl) {
      const loader = new THREE.TextureLoader();
      loader.load(
        imageDataUrl,
        (tex) => {
          tex.colorSpace = THREE.SRGBColorSpace;
          // 古いテクスチャは破棄
          if (this.bgTexture && this.bgTexture !== tex) this.bgTexture.dispose();
          this.bgTexture = tex;
          if (this.bgPlaneMaterial) {
            this.bgPlaneMaterial.map = tex;
            // 画像表示時は白カラーで素のテクスチャ色を出す
            this.bgPlaneMaterial.color.set(0xffffff);
            this.bgPlaneMaterial.needsUpdate = true;
          }
        },
        undefined,
        (err) => console.warn('[MVA/main] background texture load failed', err),
      );
    } else {
      // 画像なし → 単色
      if (this.bgTexture) {
        this.bgTexture.dispose();
        this.bgTexture = null;
      }
      this.bgPlaneMaterial.map = null;
      this.bgPlaneMaterial.color.copy(parsedColor);
      this.bgPlaneMaterial.needsUpdate = true;
    }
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

    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);

    // VRM 0.x のときだけ 180° 回して 1.0 と同じ向き (-Z 前) に揃える
    VRMUtils.rotateVRM0(vrm);

    // 髪などの半透明マテリアルが Meet 側にクロマキー透過として送られないよう、
    // canvas にアルファを書き出さない (alpha:false) と組み合わせ、
    // マテリアル側も全部 blend を切って NoBlending + alphaTest 経路にする。
    vrm.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      const mats = Array.isArray(mesh.material)
        ? mesh.material
        : mesh.material
          ? [mesh.material]
          : [];
      for (const mat of mats) {
        const m = mat as THREE.Material & {
          transparent?: boolean;
          alphaTest?: number;
          depthWrite?: boolean;
          depthTest?: boolean;
          blending?: THREE.Blending;
          opacity?: number;
        };
        m.transparent = false;
        m.blending = THREE.NoBlending;
        m.depthWrite = true;
        m.depthTest = true;
        if (!m.alphaTest || m.alphaTest <= 0) m.alphaTest = 0.5;
        m.opacity = 1;
        m.needsUpdate = true;
      }
    });

    if (this.vrm) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    this.vrm = vrm;
    this.expressionAdapter = new VrmExpressionAdapter(vrm);
    this.scene.add(vrm.scene);

    const metaVersion = (vrm.meta as { metaVersion?: string } | undefined)?.metaVersion ?? '0.x';
    console.debug('[MVA/main] VRM loaded — metaVersion:', metaVersion);
  }

  ensureStarted(size: RendererSize): void {
    this.size = size;
    this.canvas.width = size.width;
    this.canvas.height = size.height;
    this.ensureContext();
    if (!this.running) {
      this.running = true;
      this.loop();
    }
  }

  /** 描画モード切替 (即時) */
  setMode(mode: RenderMode, passthroughVideo?: HTMLVideoElement): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (mode === 'passthrough') {
      this.passthroughVideo = passthroughVideo ?? null;
    } else {
      this.passthroughVideo = null;
    }
    console.debug('[MVA/main] renderer mode ->', mode);
  }

  getMode(): RenderMode {
    return this.mode;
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

  private ensureContext(): void {
    if (this.mode === 'avatar' || this.mode === 'idle') {
      if (!this.renderer) {
        this.renderer = new THREE.WebGLRenderer({
          canvas: this.canvas,
          antialias: true,
          // alpha チャネルを書き出さない (Meet 側でクロマキー透過扱いされるのを防ぐ)
          alpha: false,
          premultipliedAlpha: false,
          preserveDrawingBuffer: false,
        });
        this.renderer.setPixelRatio(1);
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        // 念のため clear alpha を 1 に固定
        this.renderer.setClearColor(this.bgColor, 1.0);
        this.renderer.setClearAlpha(1.0);
      }
      if (this.size) {
        this.renderer.setSize(this.size.width, this.size.height, false);
        this.camera.aspect = this.size.width / this.size.height;
        this.camera.updateProjectionMatrix();
      }
    }
    // passthrough モードは 2D context が必要だが、WebGL コンテキストと同じ canvas に
    // 両立できないため切替時は WebGL を破棄する (M5 の即時切替は実用上 OK)
    if (this.mode === 'passthrough' && !this.ctx2d) {
      if (this.renderer) {
        this.renderer.dispose();
        this.renderer = null;
      }
      const c = this.canvas.getContext('2d');
      if (c) this.ctx2d = c;
    }
    if (this.mode !== 'passthrough' && this.ctx2d) {
      this.ctx2d = null;
    }
  }

  private loop = (): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);

    this.ensureContext();
    const delta = this.clock.getDelta();

    if (this.mode === 'passthrough') {
      this.drawPassthrough();
      return;
    }

    if (this.mode === 'idle') {
      // 静止画 (背景色のみ) を 1 回描画。低負荷で十分。
      if (this.renderer) this.renderer.render(this.scene, this.camera);
      return;
    }

    // avatar mode
    if (this.vrm && this.expressionAdapter && this.latest) {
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
        // 腕 IK: pose が来ているフレームのみ反映
        if (this.latest.pose.length > 0) {
          this.applyArmIK('left');
          this.applyArmIK('right');
        }
      }
    }

    if (this.vrm) this.vrm.update(delta);
    if (this.renderer) this.renderer.render(this.scene, this.camera);
  };

  private drawPassthrough(): void {
    const v = this.passthroughVideo;
    const ctx = this.ctx2d;
    if (!ctx || !v || v.readyState < 2) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    // アスペクト維持の cover 描画
    const sw = v.videoWidth || w;
    const sh = v.videoHeight || h;
    const targetRatio = w / h;
    const srcRatio = sw / sh;
    let sx = 0;
    let sy = 0;
    let sWidth = sw;
    let sHeight = sh;
    if (srcRatio > targetRatio) {
      sWidth = sh * targetRatio;
      sx = (sw - sWidth) / 2;
    } else {
      sHeight = sw / targetRatio;
      sy = (sh - sHeight) / 2;
    }
    ctx.drawImage(v, sx, sy, sWidth, sHeight, 0, 0, w, h);
  }

  getSize(): RendererSize | null {
    return this.size;
  }

  /**
   * MediaPipe pose の正規化画像座標 (x,y in [0,1], z は深さ) を VRM 用 world
   * 方向ベクトルへ変換するヘルパ。
   * - MediaPipe x: 画像右方向 → カメラから見て被写体の左半身が +X 側に映る
   *   (ユーザーが正面ならミラー前提)。VRM ではアバターから見て右が +X。
   *   素直に「画像 x を VRM x に」マップして OK (反転不要)。
   * - MediaPipe y: 画像下方向 → VRM では下が -Y なので符号反転。
   * - MediaPipe z: 手前が負、奥が正 → VRM では前が -Z なのでそのまま使う
   *   (符号合わせは経験則で調整)。
   */
  private getPoseVec(key: PoseKey): THREE.Vector3 | null {
    if (!this.latest || this.latest.pose.length === 0) return null;
    const idx = POSE_KEYS.indexOf(key);
    if (idx < 0) return null;
    const base = idx * 3;
    const x = this.latest.pose[base + 0];
    const y = this.latest.pose[base + 1];
    const z = this.latest.pose[base + 2];
    // x は鏡像化 (ユーザー右手とアバター右手を画面上の同じ側に合わせるため)、
    // y は画像 (上=0,下=1) → world Y (上=+1,下=-1)。
    const worldX = -(x - 0.5) * 2;
    const worldY = -(y - 0.5) * 2;
    // 「手を挙げると体の前に出す」自然な姿勢の補助:
    // worldY が正 (= ランドマークが画面の上半分にあり、 腕を上げている状況) ほど、
    // worldZ を負方向 (カメラ側 = 前) にオフセットする。
    // 肩と肘で同じだけ加算しても upperDir 計算で打ち消されるが、肘の方が肩より
    // 上に行くため lift 差分が残り、結果として「肘→上 + 前」になる。
    const yLift = Math.max(0, worldY);
    const FORWARD_LIFT = 0.5;
    const worldZ = z - yLift * FORWARD_LIFT;
    return new THREE.Vector3(worldX, worldY, worldZ);
  }

  private applyArmIK(side: 'left' | 'right'): void {
    if (!this.vrm) return;
    const humanoid = this.vrm.humanoid;
    if (!humanoid) return;

    // 自撮り鏡像で映るカメラ前提のため、MediaPipe の解剖学左右と VRM の左右を
    // 入れ替えてマップする (ユーザーが右手を挙げたとき、アバターも「自分から見た右」
    // = アバターの解剖学左、を動かす)。
    const poseSide: 'left' | 'right' = side === 'left' ? 'right' : 'left';
    const shoulder = this.getPoseVec(`${poseSide}Shoulder` as PoseKey);
    const elbow = this.getPoseVec(`${poseSide}Elbow` as PoseKey);
    const wrist = this.getPoseVec(`${poseSide}Wrist` as PoseKey);
    if (!shoulder || !elbow || !wrist) return;

    const upperArm = humanoid.getNormalizedBoneNode(`${side}UpperArm`);
    const lowerArm = humanoid.getNormalizedBoneNode(`${side}LowerArm`);
    const hand = humanoid.getNormalizedBoneNode(`${side}Hand`);
    if (!upperArm || !lowerArm) return;

    // 「VRM normalized bone の rest pose で、子 bone がどの方向にあるか」を
    // 子の local position から動的に取得 (決め打ちすると VRM 実装によりズレる)。
    const upperDefaultDir = lowerArm.position.clone().normalize();
    const lowerDefaultDir = hand
      ? hand.position.clone().normalize()
      : upperDefaultDir.clone();

    // 肩 → 肘の方向
    const upperDir = elbow.clone().sub(shoulder);
    if (upperDir.lengthSq() < 1e-6) return;
    upperDir.normalize();

    const upperLocalQuat = new THREE.Quaternion().setFromUnitVectors(
      upperDefaultDir,
      upperDir,
    );

    // 腕は MediaPipe Pose Lite の精度限界で揺れやすいため、表情用 smoothing より
    // 強めの保持率を使う。slider 0 → 0.85, 0.4 → 0.91, 0.9 → 0.985 など、
    // smoothing が大きいほど更に強める。
    const armA = 1 - (1 - this.smoothing) * 0.15;
    const upperKey = `${side}Upper`;
    if (!this.smoothedArmQuats[upperKey]) {
      this.smoothedArmQuats[upperKey] = upperLocalQuat.clone();
    } else {
      this.smoothedArmQuats[upperKey].slerp(upperLocalQuat, 1 - armA);
    }
    upperArm.quaternion.copy(this.smoothedArmQuats[upperKey]);

    // lowerArm: 肘 → 手首の world 方向を、upperArm の world 回転を考慮して
    // local 回転に変換する
    const lowerDir = wrist.clone().sub(elbow);
    if (lowerDir.lengthSq() < 1e-6) return;
    lowerDir.normalize();

    upperArm.updateMatrixWorld(true);
    const upperWorldQuat = new THREE.Quaternion();
    upperArm.getWorldQuaternion(upperWorldQuat);
    const lowerWorldQuat = new THREE.Quaternion().setFromUnitVectors(
      lowerDefaultDir,
      lowerDir,
    );
    const lowerLocalQuat = upperWorldQuat.clone().invert().multiply(lowerWorldQuat);

    const lowerKey = `${side}Lower`;
    if (!this.smoothedArmQuats[lowerKey]) {
      this.smoothedArmQuats[lowerKey] = lowerLocalQuat.clone();
    } else {
      this.smoothedArmQuats[lowerKey].slerp(lowerLocalQuat, 1 - armA);
    }

    // 手のひらと甲を入れ替える: lowerArm の長さ方向 (= lowerDefaultDir) まわり
    // 180°ひねりを最終回転に乗せる。これで肘から先全体がねじれ、メッシュも
    // 裏返らないので消えない。
    const wristTwist = new THREE.Quaternion().setFromAxisAngle(
      lowerDefaultDir,
      Math.PI,
    );
    const finalLowerQuat = this.smoothedArmQuats[lowerKey].clone().multiply(wristTwist);
    lowerArm.quaternion.copy(finalLowerQuat);

    if (hand) hand.quaternion.identity();
  }
}
