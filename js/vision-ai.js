/**
 * SeñaSegura · Módulo "Cámara IA (LSP · TensorFlow.js + MediaPipe)" (Vanilla JS ES6+)
 *
 * - Depende de window.SenaSeguraVisionMath (`js/vision-math.js`) y se integra con `js/main.js` y `js/gemini-lsp.js`.
 * - Precarga silenciosa en segundo plano al iniciar (requestIdleCallback / setTimeout 800 ms, sin bloquear arranque).
 * - Motor continuo responsive con pose_landmarker_full en escritorio (pose_landmarker_lite en dispositivos ligeros),
 *   sincronización dinámica de video/rotación, escalado proporcional de trazos, tolerancia a micro-cortes (8 frames),
 *   auto-pulido LSP silencioso y compatibilidad 100 % con GitHub Pages (rutas relativas sin '/' inicial).
 */
(() => {
  'use strict';

  const M = window.SenaSeguraVisionMath;
  if (!M) return;

  const {
    HAND_FEATURES_16,
    HAND_FEATURES_90,
    HAND_FEATURES_96,
    KINEMATIC_SEQ_LEN,
    KINEMATIC_NUM_FEATURES,
    TRAJ_SEQ_LEN,
    TRAJ_NUM_FEATURES,
    TRAJ_DYNAMIC_LABELS,
    TRAJ_STATIC_LABEL,
    TRAJ_HISTORY_MAX_MS,
    TRAJ_HISTORY_MAX_FRAMES,
    DYNAMIC_SEQ_LEN,
    DYNAMIC_NUM_FEATURES,
    VOTE_WINDOW,
    IGNORED_GLOSSES,
    SPACE_TOKEN_LABEL,
    PALM_LABEL,
    ZONE_LABEL,
    EXPRESSION_LABEL,
    GESTURES,
    GESTURE_BY_ID,
    HAND_CONNECTIONS_FALLBACK,
    clamp,
    dist3,
    angleDeg,
    normalizeHandedness,
    computePalmOrientation3D,
    computeSpatialContext,
    analyzeNonManualExpressions,
    analyzeTrajectory3D,
    classifyHand,
    resolveMultiHandGesture,
    majorityVoteGesture,
    humanizeGloss,
    filterPrimarySignerHands,
    assignAnatomicalHands,
    extractDynamicFrameFeatures,
    computeDynamicSequenceMotion,
    smoothLandmarksEMA,
    createOneEuroFilter,
    smoothLandmarksOneEuro,
    canonicalizeHand3D,
    computePalmNormalUnit,
    extractHand16Angles,
    extractHand90Features,
    extractHand96Features,
    extractKinematic18dSequence,
    applyTemperatureScaling,
    standardizeFeatures,
    standardizeTrajectorySequence,
    resampleTrajectorySequence,
    detectCanonicalHandPostures,
    refineStatic3DLabel,
    analyzeTrajectoryMotion,
    analyzeBiomechanics,
    isWristSteady,
    isHandSettled,
    detectWideArmMotion,
    composeSentence
  } = M;

  /* =========================================================
     1. CONSTANTES DE EJECUCIÓN, UMBRALES Y TEXTOS DE UI
     ========================================================= */
  const TASKS_VISION_VERSION = '0.10.14';
  const VISION_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/vision_bundle.mjs`;
  const VISION_WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;
  const TFJS_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
  const HAND_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
  const POSE_MODEL_FULL_URL =
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';
  const POSE_MODEL_LITE_URL =
    'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
  const FACE_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

  const LEGACY_HANDS_BASE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/';
  const LEGACY_HANDS_SCRIPT_URL = `${LEGACY_HANDS_BASE_URL}hands.js`;

  const VISION_CONFIG = Object.freeze({
    minHandDetectionConfidence: 0.44,
    minHandPresenceConfidence: 0.32,
    minTrackingConfidence: 0.30,
    handDropoutGraceMs: 220,
    handDropoutGraceFrames: 8,
    staticEmaAlpha: 0.52,
    unstableResetFrames: 3,
    kinematicEnieThreshold: 0.64,
    kinematicEnieInstantThreshold: 0.80,
    kinematicStaticCeiling: 0.35,
    kinematicEnieMinSpanRatio: 0.16,
    kinematicZMinSpanXRatio: 0.28,
    kinematicZMinSpanYRatio: 0.18
  });

  const CONFIRM_MS = 320;
  const CONFIRM_FAST_MS = 210;
  const CONFIRM_INDEX_MS = 520;
  const CONFIRM_SPELL_MS = 500;
  const COOLDOWN_MS = 900;
  const DYNAMIC_REPEAT_COOLDOWN_MS = 1600;
  const SPELL_COOLDOWN_MS = 450;
  const SAME_LETTER_COOLDOWN_MS = 2200;
  const GRACE_MS = 180;
  const HAND_DROPOUT_GRACE_FRAMES = VISION_CONFIG.handDropoutGraceFrames;
  const POSE_DROPOUT_GRACE_FRAMES = 8;
  const STATIC_HISTORY_MAX_MS = 900;
  const DYNAMIC_EMIT_LOCK_MS = 1450;
  const DYNAMIC_REPLACE_WINDOW_MS = 1200;
  const ENIE_GRU_MIN_CONF = 0.72;
  const ENIE_STREAK_REQUIRED = 2;
  const ZJ_GRU_MIN_CONF = 0.72;
  const ZJ_STREAK_REQUIRED = 2;
  const ENIE_COMPATIBLE_LABELS = new Set(['N']);
  const ENIE_INCOMPATIBLE_LABELS = new Set([
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'K', 'L',
    'O', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'Y', 'X'
  ]);
  const Z_INCOMPATIBLE_LABELS = new Set([
    'Y', 'W', 'V', 'U', 'B', 'C', 'O', 'A', 'S', 'E', 'M', 'N', 'P', 'Q'
  ]);
  const J_INCOMPATIBLE_LABELS = new Set([
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Z'
  ]);
  const STATIC_SPACE_LABEL = 'ESPACIO';
  const SPELL_SESSION_HOLD_MS = 2800;
  const SPELL_CANDIDATE_PAUSE_WORDS_MS = 180;
  const DYNAMIC_MAX_THRESHOLD = 0.78;
  const DYNAMIC_SECOND_MARGIN = 0.25;
  const MAX_TRAIL_POINTS = 14;
  const HUD_TOP2_THROTTLE_MS = 140;
  const AUX_DETECT_STRIDE = 3;
  const MOTION_WINDOW = 24;
  const DYNAMIC_STREAK_REQUIRED = 3;
  const CONFIRM_MS_TWO_HANDS = 650;
  const AUTO_SEND_PAUSE_MS = 3200;
  const AUTO_POLISH_DEBOUNCE_MS = 800;
  const LOAD_TIMEOUT_MS = 30000;
  const SCRIPT_TIMEOUT_MS = 15000;

  const CHAT_SENDER = 'Ciudadano (Cámara IA)';
  const DEFAULT_SENTENCE = 'Muestra una seña y mantenla un instante para empezar la oración.';
  const DEFAULT_LAST_DETECT = 'Última seña: — · Confianza: —';
  const DEFAULT_PROGRESS_LABEL = 'Reconocimiento unificado LSP (palabras + alfabeto)';

  const STATUS_TEXT = {
    idle: 'Cámara inactiva',
    loading: 'Cargando modelo…',
    live: 'En vivo'
  };

  const PLACEHOLDER_TEXT = {
    idle: 'Pulsa “Activar Cámara” y muestra una o ambas manos. El video se procesa en tu dispositivo: no se graba ni se envía.',
    loading: 'Cargando percepción 3D de señas, orientación y expresión... Permite el acceso a la cámara si el navegador lo solicita.'
  };

  const POSE_UPPER_EDGES = [
    [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
    [11, 23], [12, 24], [23, 24]
  ];

  /* =========================================================
     2. ESTADO COMPARTIDO Y PRECARGA DE MODELOS TF.JS + MEDIAPIPE
     ========================================================= */
  let latestDescriptorSnapshot = null;
  const TF_STATUS_IDLE = Object.freeze({
    ready: false,
    loading: false,
    dynamicReady: false,
    alphabetReady: false,
    trajectoryReady: false,
    error: null
  });
  let activeTfStatusSnapshot = { ...TF_STATUS_IDLE };

  function getLastDescriptor() {
    return latestDescriptorSnapshot;
  }

  function getTfEngineStatus() {
    return Object.freeze({ ...activeTfStatusSnapshot });
  }

  let visionModulePromise = null;
  let loadedHandConnections = HAND_CONNECTIONS_FALLBACK;
  const scriptPromises = new Map();
  let tfModelsPromise = null;
  let loadedTfModels = null;
  let tfProgressCallback = null;

  function resolveRelativeModelsRoot() {
    const pathname = String(window.location && window.location.pathname ? window.location.pathname : '');
    return /\/pages(?:\/[^/]*)?$/.test(pathname) ? '../models' : './models';
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), ms);
      promise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        }
      );
    });
  }

  function loadLegacyScript(src) {
    if (scriptPromises.has(src)) return scriptPromises.get(src);

    const promise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      const timer = setTimeout(() => fail(new Error(`script-timeout: ${src}`)), SCRIPT_TIMEOUT_MS);

      function fail(err) {
        clearTimeout(timer);
        el.remove();
        scriptPromises.delete(src);
        reject(err);
      }

      el.src = src;
      el.async = true;
      el.crossOrigin = 'anonymous';
      el.setAttribute('data-vision-src', src);
      el.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      el.onerror = () => fail(new Error(`script-network: ${src}`));
      document.head.appendChild(el);
    });

    scriptPromises.set(src, promise);
    return promise;
  }

  function normalizeKeras3WeightName(rawName, layerClassMap) {
    const slashIdx = typeof rawName === 'string' ? rawName.lastIndexOf('/') : -1;
    if (slashIdx <= 0) return rawName;
    const layerName = rawName.slice(0, slashIdx);
    const slot = rawName.slice(slashIdx + 1);
    const layerClass = layerClassMap.get(layerName);
    if (layerClass === 'Dense') {
      if (slot === 'w_0') return `${layerName}/kernel`;
      if (slot === 'w_1') return `${layerName}/bias`;
    } else if (layerClass === 'BatchNormalization') {
      if (slot === 'w_0') return `${layerName}/gamma`;
      if (slot === 'w_1') return `${layerName}/beta`;
      if (slot === 'w_2') return `${layerName}/moving_mean`;
      if (slot === 'w_3') return `${layerName}/moving_variance`;
    }
    return rawName;
  }

  function normalizeKeras3Dtype(dtypeVal) {
    if (typeof dtypeVal === 'string') return dtypeVal;
    if (dtypeVal && typeof dtypeVal === 'object' && dtypeVal.config && typeof dtypeVal.config.name === 'string') {
      return dtypeVal.config.name;
    }
    return 'float32';
  }

  function normalizeKeras3LayersTopology(topo) {
    const normalizeRefList = (refs) => {
      if (!Array.isArray(refs) || refs.length === 0) return refs;
      return typeof refs[0] === 'string' ? [refs] : refs;
    };
    const layers = Array.isArray(topo.layers)
      ? topo.layers.map((layer) => {
          const cfg = { ...(layer.config || {}) };
          if (Object.prototype.hasOwnProperty.call(cfg, 'dtype')) {
            cfg.dtype = normalizeKeras3Dtype(cfg.dtype);
          }
          if (layer.class_name === 'InputLayer' && Array.isArray(cfg.batch_shape)) {
            cfg.batch_input_shape = cfg.batch_shape;
            delete cfg.batch_shape;
          }
          const inboundNodes = Array.isArray(layer.inbound_nodes)
            ? layer.inbound_nodes.map((node) => {
                if (Array.isArray(node)) return node;
                const args = node && Array.isArray(node.args) ? node.args : [];
                const kwargs = node && node.kwargs && typeof node.kwargs === 'object' ? node.kwargs : {};
                return args
                  .filter((arg) => arg && arg.config && Array.isArray(arg.config.keras_history))
                  .map((arg) => {
                    const h = arg.config.keras_history;
                    return [h[0], h[1] || 0, h[2] || 0, kwargs];
                  });
              })
            : [];
          return {
            class_name: layer.class_name,
            name: layer.name || cfg.name,
            config: cfg,
            inbound_nodes: inboundNodes
          };
        })
      : [];

    return {
      class_name: 'Model',
      config: {
        name: topo.name || 'layers_model',
        layers,
        input_layers: normalizeRefList(topo.input_layers),
        output_layers: normalizeRefList(topo.output_layers)
      },
      keras_version: '2.15.0',
      backend: 'tensorflow'
    };
  }

  function createKeras3LayersIOHandler(dir, modelJson) {
    return {
      async load() {
        const topo = modelJson.modelTopology || {};
        const layerClassMap = new Map();
        if (Array.isArray(topo.layers)) {
          topo.layers.forEach((layer) => {
            if (layer && layer.name) layerClassMap.set(layer.name, layer.class_name);
          });
        }

        const manifests = Array.isArray(modelJson.weightsManifest) ? modelJson.weightsManifest : [];
        const weightSpecs = [];
        const shardBuffers = [];
        let totalBytes = 0;

        for (let g = 0; g < manifests.length; g += 1) {
          const group = manifests[g];
          const groupWeights = Array.isArray(group.weights) ? group.weights : [];
          groupWeights.forEach((w) => {
            weightSpecs.push({
              ...w,
              name: normalizeKeras3WeightName(w.name, layerClassMap)
            });
          });
          const paths = Array.isArray(group.paths) ? group.paths : [];
          for (let p = 0; p < paths.length; p += 1) {
            const shardRes = await withTimeout(fetch(`${dir}/${paths[p]}`, { cache: 'default' }), LOAD_TIMEOUT_MS);
            if (!shardRes.ok) throw new Error(`weights-http-${shardRes.status}`);
            const ab = await shardRes.arrayBuffer();
            shardBuffers.push(new Uint8Array(ab));
            totalBytes += ab.byteLength;
          }
        }

        const merged = new Uint8Array(totalBytes);
        let byteOffset = 0;
        for (let i = 0; i < shardBuffers.length; i += 1) {
          merged.set(shardBuffers[i], byteOffset);
          byteOffset += shardBuffers[i].byteLength;
        }

        return {
          modelTopology: normalizeKeras3LayersTopology(topo),
          format: 'layers-model',
          generatedBy: modelJson.generatedBy,
          convertedBy: modelJson.convertedBy,
          weightSpecs,
          weightData: merged.buffer
        };
      }
    };
  }

  async function loadTfModelAuto(modelUrl) {
    const modelRes = await withTimeout(fetch(modelUrl, { cache: 'default' }), LOAD_TIMEOUT_MS);
    if (!modelRes.ok) throw new Error(`model-http-${modelRes.status}`);
    const modelJson = await modelRes.json();
    const declaredFormat = modelJson && typeof modelJson.format === 'string'
      ? modelJson.format.toLowerCase()
      : 'graph-model';
    const dir = modelUrl.replace(/\/model\.json(?:\?.*)?$/, '');

    if (declaredFormat === 'layers-model') {
      if (typeof window.tf.loadLayersModel !== 'function') {
        throw new Error('tfjs-layers-loader-unavailable');
      }
      try {
        const model = await withTimeout(window.tf.loadLayersModel(modelUrl), LOAD_TIMEOUT_MS);
        return { model, modelFormat: 'layers-model', modelJson };
      } catch (layersErr) {
        const topo = modelJson && modelJson.modelTopology;
        if (topo && !topo.class_name && Array.isArray(topo.layers)) {
          const model = await withTimeout(
            window.tf.loadLayersModel(createKeras3LayersIOHandler(dir, modelJson)),
            LOAD_TIMEOUT_MS
          );
          return { model, modelFormat: 'layers-model', modelJson };
        }
        throw layersErr;
      }
    }

    const model = await withTimeout(window.tf.loadGraphModel(modelUrl), LOAD_TIMEOUT_MS);
    return { model, modelFormat: 'graph-model', modelJson };
  }

  async function loadModelBundleAtDir(dir, expectedMetadataName) {
    const metaRes = await withTimeout(fetch(`${dir}/metadata.json`, { cache: 'default' }), LOAD_TIMEOUT_MS);
    if (!metaRes.ok) throw new Error(`metadata-http-${metaRes.status}`);
    const [metadata, loaded] = await Promise.all([
      metaRes.json(),
      loadTfModelAuto(`${dir}/model.json`)
    ]);
    return {
      dir,
      metadata,
      model: loaded.model,
      modelFormat: loaded.modelFormat,
      name: expectedMetadataName
    };
  }

  function runTfModelSync(entry, inputTensor) {
    return window.tf.tidy(() => {
      const preferPredict =
        entry.modelFormat === 'layers-model' || typeof entry.model.execute !== 'function';
      let out = null;
      if (preferPredict) {
        out = entry.model.predict(inputTensor);
      } else {
        try {
          out = entry.model.execute(inputTensor);
        } catch (_execErr) {
          out = entry.model.predict(inputTensor);
        }
      }
      if (Array.isArray(out)) {
        for (let i = 1; i < out.length; i += 1) {
          if (out[i] && typeof out[i].dispose === 'function') out[i].dispose();
        }
        return out[0];
      }
      return out;
    });
  }

  function warmupTfModel(entry, shape) {
    if (!entry || !entry.model || !window.tf) return;
    const dummy = window.tf.zeros(shape, 'float32');
    try {
      const out = runTfModelSync(entry, dummy);
      if (out) {
        if (typeof out.dataSync === 'function') out.dataSync();
        if (typeof out.dispose === 'function') out.dispose();
      }
    } finally {
      if (dummy && typeof dummy.dispose === 'function') dummy.dispose();
    }
  }

  function getMetaLabels(meta) {
    if (!meta) return [];
    if (Array.isArray(meta.labels)) return meta.labels;
    if (Array.isArray(meta.classes)) return meta.classes;
    return [];
  }

  function resolveStaticFeatureCount(meta) {
    if (!meta) return HAND_FEATURES_16;
    if (meta.featureMode === 'hand_96d' || meta.inputDim === HAND_FEATURES_96 || meta.numFeatures === HAND_FEATURES_96) {
      return HAND_FEATURES_96;
    }
    if (meta.featureMode === 'hand_90d' || meta.inputDim === HAND_FEATURES_90 || meta.numFeatures === HAND_FEATURES_90) {
      return HAND_FEATURES_90;
    }
    if (meta.featureMode === 'angles_16d' || meta.inputDim === HAND_FEATURES_16 || meta.numFeatures === HAND_FEATURES_16) {
      return HAND_FEATURES_16;
    }
    const rawDim = meta.inputDim || meta.numFeatures;
    return typeof rawDim === 'number' && rawDim > 0 ? rawDim : HAND_FEATURES_16;
  }

  function resolveTrajectorySpec(meta) {
    const seqLen = (meta && (meta.seqLen || meta.sequenceLength)) || TRAJ_SEQ_LEN;
    const numFeatures = (meta && (meta.inputDim || meta.numFeatures)) || TRAJ_NUM_FEATURES;
    const featureMode = (meta && meta.featureMode) ||
      (seqLen === KINEMATIC_SEQ_LEN && numFeatures === KINEMATIC_NUM_FEATURES ? 'kinematic_18d' : 'micro_gru_12d');
    return { featureMode, seqLen, numFeatures };
  }

  function logSettledModelBundle(label, result) {
    if (result.status === 'fulfilled' && result.value) {
      const bundle = result.value;
      const meta = bundle.metadata || {};
      const labels = getMetaLabels(meta);
      const classCount = labels.length || meta.numClasses || 0;
      const seqLen = meta.seqLen || meta.sequenceLength;
      const numFeat = meta.inputDim || meta.numFeatures;
      const featMode = meta.featureMode || (seqLen ? `${seqLen}x${numFeat}` : `${numFeat || '?'}d`);
      console.info(
        `[SeñaSegura · TF.js] Modelo cargado: ${bundle.name} | formato=${bundle.modelFormat} | clases=${classCount} | features=${featMode}`
      );
      return bundle;
    }
    console.warn(`[SeñaSegura · TF.js] Falló la carga de ${label}:`, result.reason);
    return null;
  }

  function resolveComputeProfile() {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    const isCoarse = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
    const minViewport = typeof window !== 'undefined'
      ? Math.min(window.innerWidth || 1024, window.innerHeight || 768)
      : 1024;
    const isTabletUa = /iPad|Tablet/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
    const isPhoneUa = /Android.*Mobile|iPhone|iPod|Mobile/i.test(ua);
    const deviceMem = (typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number')
      ? navigator.deviceMemory
      : 8;
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;

    const isMobile = isPhoneUa || (isCoarse && !isTabletUa && minViewport <= 600) || deviceMem <= 4 || cores <= 4;
    const isTablet = !isMobile && (isTabletUa || (isCoarse && minViewport > 600));
    const tier = isMobile ? 'mobile' : (isTablet ? 'tablet' : 'desktop');

    if (tier === 'mobile') {
      return {
        tier: 'mobile',
        lowPower: true,
        tfBackend: 'cpu',
        baseIntervalMs: 40,
        maxAdaptiveIntervalMs: 96,
        poseStride: 6,
        trajEvalStride: 2,
        maxCanvasWidth: 540,
        liteOverlay: true,
        preloadDelayMs: 1400,
        cameraPortrait: { w: 480, h: 360, maxW: 640, maxH: 480, fps: 24 },
        cameraLandscape: { w: 640, h: 360, maxW: 640, maxH: 480, fps: 24 }
      };
    }
    if (tier === 'tablet') {
      return {
        tier: 'tablet',
        lowPower: true,
        tfBackend: 'cpu',
        baseIntervalMs: 28,
        maxAdaptiveIntervalMs: 72,
        poseStride: 4,
        trajEvalStride: 1,
        maxCanvasWidth: 768,
        liteOverlay: false,
        preloadDelayMs: 1000,
        cameraPortrait: { w: 640, h: 480, maxW: 960, maxH: 720, fps: 30 },
        cameraLandscape: { w: 960, h: 540, maxW: 1280, maxH: 720, fps: 30 }
      };
    }
    return {
      tier: 'desktop',
      lowPower: false,
      tfBackend: 'default',
      baseIntervalMs: 16,
      maxAdaptiveIntervalMs: 40,
      poseStride: 2,
      trajEvalStride: 1,
      maxCanvasWidth: 1280,
      liteOverlay: false,
      preloadDelayMs: 800,
      cameraPortrait: { w: 640, h: 480, maxW: 1280, maxH: 720, fps: 30 },
      cameraLandscape: { w: 1280, h: 720, maxW: 1280, maxH: 720, fps: 30 }
    };
  }

  const COMPUTE_PROFILE = Object.freeze(resolveComputeProfile());

  function loadTfModels({ onProgress } = {}) {
    if (typeof onProgress === 'function') {
      tfProgressCallback = onProgress;
    }
    if (loadedTfModels) return Promise.resolve(loadedTfModels);
    if (tfModelsPromise) return tfModelsPromise;
    if (window.location.protocol === 'file:') {
      const err = new Error('file-protocol');
      activeTfStatusSnapshot = { ...TF_STATUS_IDLE, error: err.message };
      return Promise.reject(err);
    }

    activeTfStatusSnapshot = { ...TF_STATUS_IDLE, loading: true };
    const report = (msg) => {
      if (typeof tfProgressCallback === 'function') tfProgressCallback(msg);
    };

    tfModelsPromise = (async () => {
      try {
        report('Descargando motor TensorFlow.js…');
        await loadLegacyScript(TFJS_SCRIPT_URL);
        if (!window.tf || typeof window.tf.loadGraphModel !== 'function') {
          throw new Error('tfjs-unavailable');
        }
        if (COMPUTE_PROFILE.tfBackend === 'cpu' && typeof window.tf.setBackend === 'function') {
          await window.tf.setBackend('cpu').catch(() => {});
        }
        await window.tf.ready();

        const root = resolveRelativeModelsRoot();
        report('Descargando modelos IA LSP (palabras, alfabeto estático y trayectorias)…');
        const [dynRes, alphaRes, trajRes] = await Promise.allSettled([
          loadModelBundleAtDir(`${root}/model_palabras_lsp_core`, 'model_palabras_lsp_core'),
          loadModelBundleAtDir(`${root}/model_alfabeto_estatico_lsp`, 'model_alfabeto_estatico_lsp'),
          loadModelBundleAtDir(`${root}/model_alfabeto_lsp_dinamico`, 'model_alfabeto_lsp_dinamico')
        ]);

        let dynamic = logSettledModelBundle('model_palabras_lsp_core', dynRes);
        let alphabet = logSettledModelBundle('model_alfabeto_estatico_lsp', alphaRes);
        let trajectory = logSettledModelBundle('model_alfabeto_lsp_dinamico', trajRes);

        report('Preparando redes neuronales en tu navegador…');
        if (dynamic) {
          try {
            warmupTfModel(dynamic, [
              1,
              dynamic.metadata.sequenceLength || DYNAMIC_SEQ_LEN,
              dynamic.metadata.numFeatures || DYNAMIC_NUM_FEATURES
            ]);
          } catch (warmErr) {
            console.warn('[SeñaSegura · TF.js] Error en warmup de model_palabras_lsp_core:', warmErr);
            dynamic = null;
          }
        }

        if (alphabet) {
          const staticDim = resolveStaticFeatureCount(alphabet.metadata);
          if (staticDim !== HAND_FEATURES_16 && staticDim !== HAND_FEATURES_90 && staticDim !== HAND_FEATURES_96) {
            console.warn('[SeñaSegura · TF.js] Dimensión estática no soportada:', staticDim);
            alphabet = null;
          } else {
            try {
              warmupTfModel(alphabet, [1, staticDim]);
            } catch (warmErr) {
              console.warn('[SeñaSegura · TF.js] Error en warmup de model_alfabeto_estatico_lsp:', warmErr);
              alphabet = null;
            }
          }
        }

        if (trajectory) {
          const trajSpec = resolveTrajectorySpec(trajectory.metadata);
          const isKinematic = trajSpec.seqLen === KINEMATIC_SEQ_LEN && trajSpec.numFeatures === KINEMATIC_NUM_FEATURES;
          const isLegacyTraj = trajSpec.seqLen === TRAJ_SEQ_LEN && trajSpec.numFeatures === TRAJ_NUM_FEATURES;
          if (!isKinematic && !isLegacyTraj) {
            console.warn('[SeñaSegura · TF.js] Shape incompatible en model_alfabeto_lsp_dinamico');
            trajectory = null;
          } else {
            try {
              warmupTfModel(trajectory, [1, trajSpec.seqLen, trajSpec.numFeatures]);
            } catch (warmErr) {
              console.warn('[SeñaSegura · TF.js] Error en warmup de model_alfabeto_lsp_dinamico:', warmErr);
              trajectory = null;
            }
          }
        }

        if (!dynamic && !alphabet && !trajectory) {
          throw new Error('all-tf-models-failed');
        }

        loadedTfModels = { dynamic, alphabet, trajectory };
        console.info(`[SeñaSegura · Perfil Adaptativo] tier=${COMPUTE_PROFILE.tier} | tfBackend=${window.tf.getBackend()} | poseStride=${COMPUTE_PROFILE.poseStride}`);
        activeTfStatusSnapshot = {
          ready: true,
          loading: false,
          dynamicReady: Boolean(dynamic && dynamic.model),
          alphabetReady: Boolean(alphabet && alphabet.model),
          trajectoryReady: Boolean(trajectory && trajectory.model),
          error: null
        };
        return loadedTfModels;
      } catch (err) {
        tfModelsPromise = null;
        activeTfStatusSnapshot = {
          ...TF_STATUS_IDLE,
          error: err ? String(err.message || err) : 'tfjs-load-error'
        };
        throw err;
      }
    })();

    return tfModelsPromise;
  }

  async function loadTasksVision() {
    if (!visionModulePromise) {
      visionModulePromise = withTimeout(import(VISION_BUNDLE_URL), LOAD_TIMEOUT_MS).catch((err) => {
        visionModulePromise = null;
        throw err;
      });
    }
    const mod = await visionModulePromise;
    if (!mod || !mod.FilesetResolver || !mod.HandLandmarker) {
      visionModulePromise = null;
      throw new Error('tasks-vision-unavailable');
    }
    if (Array.isArray(mod.HandLandmarker.HAND_CONNECTIONS)) {
      loadedHandConnections = mod.HandLandmarker.HAND_CONNECTIONS;
    }
    return mod;
  }

  async function loadLegacyHandsModule() {
    await loadLegacyScript(LEGACY_HANDS_SCRIPT_URL);
    if (typeof window.Hands !== 'function') {
      throw new Error('legacy-hands-unavailable');
    }
    if (Array.isArray(window.HAND_CONNECTIONS)) {
      loadedHandConnections = window.HAND_CONNECTIONS;
    }
  }

  window.SenaSeguraVision = Object.freeze({
    getPerformanceProfile: () => COMPUTE_PROFILE,
    HAND_FEATURES_96,
    KINEMATIC_SEQ_LEN,
    KINEMATIC_NUM_FEATURES,
    clamp,
    classifyHand,
    resolveMultiHandGesture,
    majorityVoteGesture,
    computePalmOrientation3D,
    computeSpatialContext,
    analyzeNonManualExpressions,
    analyzeTrajectory3D,
    extractDynamicFrameFeatures,
    canonicalizeHand3D,
    extractHand16Angles,
    extractHand90Features,
    extractHand96Features,
    extractKinematic18dSequence,
    applyTemperatureScaling,
    standardizeFeatures,
    standardizeTrajectorySequence,
    resampleTrajectorySequence,
    detectCanonicalHandPostures,
    refineStatic3DLabel,
    analyzeTrajectoryMotion,
    smoothLandmarksEMA,
    createOneEuroFilter,
    smoothLandmarksOneEuro,
    analyzeBiomechanics,
    detectWideArmMotion,
    isWristSteady,
    isHandSettled,
    humanizeGloss,
    composeSentence,
    loadTfModels,
    getLastDescriptor,
    getTfEngineStatus,
    GESTURES
  });

  /* =========================================================
     3. MÓDULO DE INTERFAZ Y CÁMARA
     ========================================================= */
  function init() {
    const $ = (id) => document.getElementById(id);
    const panel = $('vision-panel');
    const stage = $('vision-stage');
    const video = $('vision-video');
    const canvas = $('vision-canvas');
    const statusBox = $('vision-status');
    const statusText = $('vision-status-text');
    const aiReadyEl = $('vision-ai-ready');
    const btnOverlay = $('btn-vision-overlay');
    const btnMirror = $('btn-vision-mirror');
    const btnExpand = $('btn-vision-expand');
    const btnAiToggle = $('btn-vision-ai-toggle');
    const pausedInlineNote = $('vision-paused-inline-note');
    const visionOutputEl = $('vision-output');
    const chatInput = $('sim-chat-input');
    const simMainGrid = $('sim-main-grid');
    const hudEl = $('vision-hud');
    const hudFramingEl = $('vision-hud-framing');
    const hudActivityEl = $('vision-hud-activity');
    const hudTop2El = $('vision-hud-top2');
    const handsCountEl = $('vision-hands-count');
    const notice = $('vision-notice');
    const placeholder = $('vision-placeholder');
    const placeholderText = $('vision-placeholder-text');
    const btnStart = $('btn-vision-start');
    const btnSpeak = $('btn-vision-speak');
    const btnSpace = $('btn-vision-space');
    const btnUndo = $('btn-vision-undo');
    const btnClear = $('btn-vision-clear');
    const sentenceEl = $('vision-sentence');
    const lastDetectEl = $('vision-last-detect');
    const sentNote = $('vision-sent-note');
    const rawGlossEl = $('vision-raw-gloss');
    const textActionsEl = visionOutputEl ? visionOutputEl.querySelector('.vision-text-actions') : null;
    const progressWrapEl = visionOutputEl ? visionOutputEl.querySelector('.vision-stability') : null;
    const progressBar = $('vision-progress');
    const progressFill = $('vision-progress-fill');
    const progressLabel = $('vision-progress-label');
    const progressValue = $('vision-progress-value');

    if (
      !panel || !video || !canvas || !btnStart || !btnSpeak || !btnUndo ||
      !sentenceEl || !lastDetectEl
    ) {
      return;
    }

    const ctx = canvas.getContext('2d');
    const btnStartLabel = btnStart.querySelector('span') || btnStart;
    const lowPowerDevice = COMPUTE_PROFILE.lowPower;

    const COMPLEMENTARY_GESTURE_IDS = new Set(['dni', 'dos_palmas', 'dos_pulgares', 'gracias', 'por_favor', 'dolor']);

    let avgFrameCostMs = 0;
    let trajEvalStrideCounter = 0;
    let lastUiStateSig = '';
    let mode = 'idle'; // idle | loading | live
    let cameraAiEnabled = true;
    let sessionToken = 0;
    let stream = null;
    let visionEngine = null;
    let enginePromise = null;
    let tfModels = null;
    let staticProbEma = null;
    let preloadHandle = null;
    let preloadUsingIdle = false;
    let viewportSyncTimer = 0;
    let viewportResizeListener = null;
    let overlayEnabled = true;
    let mirrorEnabled = true;
    let visionExpanded = false;
    let running = false;
    let rafId = 0;
    let frameCounter = 0;
    let isLegacyProcessing = false;
    let lastVideoTime = -1;
    let lastSendAt = 0;
    let lastDetectTs = 0;
    let lastAuxDetectTs = 0;
    let latestPoseLandmarks = null;
    let smoothedPoseLandmarks = null;
    let latestFaceLandmarks = null;
    let latestFaceBlendshapes = null;
    let prevPalmOrientation = null;
    let activeSentenceExpression = 'neutro';
    let lastConfirmed = null;
    let lastProgressPct = -1;
    let currentProgressPct = 0;
    let handsDownSince = null;
    let lastLetterConfirmedAt = 0;
    let lastHandSeenAt = 0;
    let unstableSteadyFrames = 0;
    let handDropoutFrames = 0;
    let missingPoseFrames = 0;
    let speechTimer = null;
    let autoPolishTimer = 0;
    let polishRequestId = 0;
    let sentenceTokens = [];
    let polishedSentenceText = '';
    let polishedTokensSignature = '';
    let dynamicEvalCounter = 0;
    let dynamicMotionEpoch = 0;
    let isDynamicInferring = false;
    let isAlphabetInferring = false;
    let isTrajectoryInferring = false;
    let trajEpoch = 0;
    let lastDynamicEmitAt = 0;
    let lastHudTop2At = 0;
    let lastHudTop2Text = '';
    const dynamicFlatInput = new Float32Array(DYNAMIC_SEQ_LEN * DYNAMIC_NUM_FEATURES);
    const smoothedHandSlots = { Left: null, Right: null };
    const smoothedWorldSlots = { Left: null, Right: null };
    const handOneEuroFilters = {
      Left: createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 }),
      Right: createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 })
    };
    const worldOneEuroFilters = {
      Left: createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 }),
      Right: createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 })
    };
    let primaryWorldFilter = createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 });
    let poseOneEuroFilter = createOneEuroFilter({ minCutoff: 1.0, beta: 0.06 });
    const trajHistory = [];
    const recentStaticHistory = [];
    const trajectoryState = { label: null, prob: 0, at: 0 };
    const trajStreak = { label: null, count: 0 };
    const lastStaticConfirmed = { label: null, at: 0 };
    const trailPoints = [];
    const wristMacroBuffer = [];
    const MAX_WRIST_MACRO = 10;
    const lastAddedAt = {};
    const motionBuffer = [];
    const voteBuffer = [];
    const dynamicSeqBuffer = [];
    const spellTrackBuffer = [];
    const alphaVoteBuffer = [];
    const twoHandSettleBuffer = [];
    const detection = { id: null, since: 0, lastSeen: 0, confirmed: false, scoreSum: 0, scoreN: 0, meta: null };
    const dynCandidate = { id: null, streak: 0, lastProb: 0, since: 0 };
    const spellCandidate = { label: null, since: 0, lastSeen: 0, confirmed: false, scoreSum: 0, scoreN: 0, alts: null, progress: 0 };

    function resetHandFilter(side) {
      handOneEuroFilters[side] = createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 });
    }

    function resetWorldFilter(side) {
      worldOneEuroFilters[side] = createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 });
    }

    function resetPrimaryWorldFilter() {
      primaryWorldFilter = createOneEuroFilter({ minCutoff: 1.5, beta: 0.14 });
    }

    function resetPoseFilter() {
      poseOneEuroFilter = createOneEuroFilter({ minCutoff: 1.0, beta: 0.06 });
    }

    function setAiReadyState(state) {
      if (!aiReadyEl) return;
      aiReadyEl.setAttribute('data-ready', state);
      if (state === 'ready') aiReadyEl.textContent = 'IA lista';
      else if (state === 'fallback') aiReadyEl.textContent = 'IA básica';
      else if (state === 'paused') aiReadyEl.textContent = 'Solo video (IA pausada)';
      else aiReadyEl.textContent = 'Preparando IA…';
    }

    function syncHudVisibility() {
      if (!hudEl) return;
      const shouldShow = mode === 'live' && overlayEnabled && cameraAiEnabled;
      hudEl.hidden = !shouldShow;
      hudEl.setAttribute('aria-hidden', String(!shouldShow));
    }

    function updateHud({ framingText, framingTone, activityText, activityTone, top2Text } = {}, now = performance.now()) {
      syncHudVisibility();
      if (!hudEl || hudEl.hidden) return;
      if (hudFramingEl && framingText) {
        hudFramingEl.textContent = framingText;
        hudFramingEl.setAttribute('data-tone', framingTone || 'ok');
      }
      if (hudActivityEl && activityText) {
        hudActivityEl.textContent = activityText;
        hudActivityEl.setAttribute('data-tone', activityTone || 'idle');
      }
      if (hudTop2El && typeof top2Text === 'string' && top2Text !== lastHudTop2Text) {
        if (now - lastHudTop2At >= HUD_TOP2_THROTTLE_MS || top2Text === 'Enfoque: esperando seña…') {
          lastHudTop2Text = top2Text;
          lastHudTop2At = now;
          hudTop2El.textContent = top2Text;
        }
      }
    }

    function setVisionExpanded(nextExpanded) {
      visionExpanded = Boolean(nextExpanded);
      if (simMainGrid) simMainGrid.classList.toggle('is-vision-expanded', visionExpanded);
      if (btnExpand) {
        btnExpand.classList.toggle('is-active', visionExpanded);
        btnExpand.setAttribute('aria-pressed', String(visionExpanded));
        btnExpand.textContent = visionExpanded ? 'Vista normal' : 'Ampliar vista';
      }
    }

    function setCameraAiEnabled(enabled, { focusChat = false } = {}) {
      cameraAiEnabled = Boolean(enabled);
      if (btnAiToggle) {
        btnAiToggle.setAttribute('aria-checked', String(cameraAiEnabled));
      }
      if (cameraAiEnabled) {
        if (placeholderText) {
          placeholderText.textContent = 'Pulsa “Activar Cámara” y muestra una o ambas manos. El video se procesa en tu dispositivo: no se graba ni se envía.';
        }
        if (btnOverlay) btnOverlay.disabled = false;
        if (aiReadyEl) aiReadyEl.hidden = false;
        setAiReadyState(tfModels || loadedTfModels ? 'ready' : 'loading');
        if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
        syncVisionOutputUI();
        if (mode === 'live') {
          statusText.textContent = STATUS_TEXT.live;
          const resume = Promise.allSettled([
            visionEngine ? Promise.resolve(visionEngine) : getVisionEngine({ silent: true }),
            tfModels || loadedTfModels ? Promise.resolve(tfModels || loadedTfModels) : loadTfModels()
          ]).then(([engineResult, tfResult]) => {
            if (engineResult.status === 'fulfilled') visionEngine = engineResult.value;
            if (tfResult.status === 'fulfilled') tfModels = tfResult.value;
            if (cameraAiEnabled && mode === 'live' && visionEngine) {
              running = true;
              lastVideoTime = -1;
              syncHudVisibility();
              syncVisionOutputUI();
              scheduleNextFrame();
            }
          });
          return resume;
        }
        return;
      }

      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      isLegacyProcessing = false;
      clearCanvas();
      resetDetection();
      updateHandsCount(0);
      syncHudVisibility();
      if (btnOverlay) btnOverlay.disabled = true;
      if (placeholderText) {
        placeholderText.textContent = 'Modo solo video activo (traducción IA en pausa). Puedes escribir en Mensajería Asistida o activar “IA Cámara” para señar.';
      }
      setAiReadyState('paused');
      if (mode === 'live') statusText.textContent = 'Video en vivo (IA pausada)';
      else if (mode === 'idle') statusText.textContent = 'Cámara inactiva';
      if (progressLabel) progressLabel.textContent = 'Traducción IA pausada (solo video)';
      syncVisionOutputUI();
      if (focusChat && chatInput) chatInput.focus();
    }

    function resetSpellCandidate() {
      spellCandidate.label = null;
      spellCandidate.since = 0;
      spellCandidate.lastSeen = 0;
      spellCandidate.confirmed = false;
      spellCandidate.scoreSum = 0;
      spellCandidate.scoreN = 0;
      spellCandidate.alts = null;
      spellCandidate.progress = 0;
    }

    function resetTrajectory() {
      trajEpoch += 1;
      trajHistory.length = 0;
      trajectoryState.label = null;
      trajectoryState.prob = 0;
      trajectoryState.at = 0;
      trajStreak.label = null;
      trajStreak.count = 0;
    }

    function resetDynamicCandidate() {
      dynCandidate.id = null;
      dynCandidate.streak = 0;
      dynCandidate.lastProb = 0;
      dynCandidate.since = 0;
    }

    function updateHandsCount(count) {
      if (!handsCountEl) return;
      const safeCount = Math.max(0, Math.min(2, Number(count) || 0));
      handsCountEl.textContent = `Manos: ${safeCount} / 2`;
      handsCountEl.setAttribute('aria-label', `Manos detectadas: ${safeCount} de 2`);
      handsCountEl.setAttribute('data-count', String(safeCount));
    }

    function resetGestureDetection() {
      detection.id = null;
      detection.since = 0;
      detection.lastSeen = 0;
      detection.confirmed = false;
      detection.scoreSum = 0;
      detection.scoreN = 0;
      detection.meta = null;
    }

    function invalidatePolishedSentence() {
      cancelAutoPolish();
      polishedSentenceText = '';
      polishedTokensSignature = '';
    }

    function getBridgeContext() {
      const bridge = window.SenaSegura;
      return bridge && typeof bridge.getContext === 'function' ? bridge.getContext() : {};
    }

    function getActiveProgressLabel() {
      return cameraAiEnabled ? DEFAULT_PROGRESS_LABEL : 'Traducción IA pausada (solo video)';
    }

    async function attachStreamToVideo(mediaStream, token) {
      stream = mediaStream;
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      await video.play().catch((playErr) => console.warn('[Cámara IA]', playErr));
      await waitForVideoReady();
      if (token !== sessionToken) return false;
      syncCanvasToVideo();
      bindViewportSyncListeners();
      return true;
    }

    function setStatus(nextMode) {
      mode = nextMode;
      lastUiStateSig = '';
      if (panel) panel.dataset.live = String(nextMode === 'live');
      statusBox.setAttribute('data-state', nextMode);
      statusText.textContent = STATUS_TEXT[nextMode];
      if (handsCountEl) {
        handsCountEl.hidden = nextMode !== 'live';
        if (nextMode !== 'live') updateHandsCount(0);
      }
      placeholder.hidden = nextMode === 'live';
      if (nextMode !== 'live') {
        placeholderText.textContent = (nextMode === 'idle' && !cameraAiEnabled)
          ? 'Modo solo video activo (traducción IA en pausa). Puedes escribir en Mensajería Asistida o activar “IA Cámara” para señar.'
          : PLACEHOLDER_TEXT[nextMode];
      }
      const cameraOn = nextMode === 'loading' || nextMode === 'live';
      btnStartLabel.textContent = cameraOn ? 'Detener Cámara' : 'Activar Cámara';
      if (nextMode === 'live' && !cameraAiEnabled) {
        statusText.textContent = 'Video en vivo (IA pausada)';
        if (handsCountEl) handsCountEl.hidden = true;
      }
      syncHudVisibility();
      syncVisionOutputUI();
    }

    function showNotice(message, { showFallbackAction = false } = {}) {
      if (!notice) return;
      if (!message) {
        notice.hidden = true;
        notice.replaceChildren();
        return;
      }
      if (!showFallbackAction) {
        notice.textContent = message;
        notice.hidden = false;
        return;
      }
      const textSpan = document.createElement('span');
      textSpan.className = 'vision-notice-text';
      textSpan.textContent = message;

      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'btn btn-secondary btn-sm vision-notice-action';
      switchBtn.textContent = 'Desactivar IA y usar solo Texto';
      switchBtn.addEventListener('click', () => {
        setCameraAiEnabled(false, { focusChat: true });
      });

      notice.replaceChildren(textSpan, switchBtn);
      notice.hidden = false;
    }

    function failCameraToNotice(message) {
      stopCamera({ keepStatus: true });
      setStatus('idle');
      showNotice(message || 'No se pudo acceder a la cámara.', { showFallbackAction: true });
    }

    function syncVisionOutputUI() {
      const hasTokens = sentenceTokens.length > 0;
      const isLive = mode === 'live';
      const rawText = hasTokens ? composeSentence(sentenceTokens, activeSentenceExpression) : '';
      const uiSig = `${mode}|${cameraAiEnabled ? 1 : 0}|${hasTokens ? 1 : 0}|${currentProgressPct > 0 ? 1 : 0}|${polishedSentenceText && polishedSentenceText !== rawText ? rawText : ''}`;
      if (uiSig === lastUiStateSig) return;
      lastUiStateSig = uiSig;

      if (progressWrapEl) {
        progressWrapEl.hidden = currentProgressPct <= 0;
      }

      if (!isLive && !hasTokens) {
        if (visionOutputEl) {
          visionOutputEl.hidden = true;
          delete visionOutputEl.dataset.state;
        }
        if (pausedInlineNote) {
          pausedInlineNote.hidden = cameraAiEnabled;
        }
        if (rawGlossEl) {
          rawGlossEl.hidden = true;
          rawGlossEl.textContent = '';
        }
        return;
      }

      if (isLive && !cameraAiEnabled && !hasTokens) {
        if (visionOutputEl) {
          visionOutputEl.hidden = true;
          delete visionOutputEl.dataset.state;
        }
        if (pausedInlineNote) pausedInlineNote.hidden = false;
        if (rawGlossEl) {
          rawGlossEl.hidden = true;
          rawGlossEl.textContent = '';
        }
        return;
      }

      if (isLive && cameraAiEnabled && !hasTokens) {
        if (pausedInlineNote) pausedInlineNote.hidden = true;
        if (visionOutputEl) {
          visionOutputEl.hidden = false;
          visionOutputEl.dataset.state = 'listening';
        }
        if (textActionsEl) textActionsEl.hidden = true;
        if (rawGlossEl) {
          rawGlossEl.hidden = true;
          rawGlossEl.textContent = '';
        }
        return;
      }

      if (pausedInlineNote) pausedInlineNote.hidden = true;
      if (visionOutputEl) {
        visionOutputEl.hidden = false;
        visionOutputEl.dataset.state = 'building';
      }
      if (textActionsEl) textActionsEl.hidden = false;
      if (rawGlossEl) {
        const showGloss = Boolean(polishedSentenceText && polishedSentenceText !== rawText);
        rawGlossEl.hidden = !showGloss;
        rawGlossEl.textContent = showGloss ? `Señas captadas: ${rawText}` : '';
      }
    }

    function setProgress(fraction) {
      const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
      currentProgressPct = pct;
      if (pct !== lastProgressPct) {
        lastProgressPct = pct;
        if (progressFill) progressFill.style.transform = `scaleX(${pct / 100})`;
        if (progressValue) progressValue.textContent = `${pct}%`;
        if (progressBar) progressBar.setAttribute('aria-valuenow', String(pct));
      }
      syncVisionOutputUI();
    }

    function getTokensSignature(tokens) {
      if (!Array.isArray(tokens) || !tokens.length) return '';
      return tokens.map((token) => `${token.kind}:${token.text || ''}`).join('|');
    }

    function countTrailingSpelledLetters(tokens) {
      if (!Array.isArray(tokens) || !tokens.length) return 0;
      let count = 0;
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        if (tokens[i].kind !== 'letter') break;
        count += 1;
      }
      return count;
    }

    function cancelAutoPolish() {
      if (autoPolishTimer) {
        clearTimeout(autoPolishTimer);
        autoPolishTimer = 0;
      }
      polishRequestId += 1;
    }

    function shouldPolishTokens(tokens) {
      if (!Array.isArray(tokens) || !tokens.length) return false;
      return tokens.filter((t) => t && t.kind === 'word').length >= 2;
    }

    function runAutoPolish(reason) {
      autoPolishTimer = 0;
      const geminiApi = window.SenaSeguraGemini;
      if (!geminiApi || typeof geminiApi.isConfigured !== 'function' || !geminiApi.isConfigured()) return;
      if (!shouldPolishTokens(sentenceTokens)) {
        polishedSentenceText = '';
        polishedTokensSignature = '';
        return;
      }
      if (reason === 'spell' && countTrailingSpelledLetters(sentenceTokens) < 3) return;
      const snapshotTokens = sentenceTokens.slice();
      const targetSignature = getTokensSignature(snapshotTokens);
      if (!targetSignature || polishedTokensSignature === targetSignature) return;
      const baseText = composeSentence(snapshotTokens, activeSentenceExpression);
      if (!baseText) return;
      const reqId = ++polishRequestId;
      const sessionAtCall = sessionToken;
      const ctxInfo = getBridgeContext();
      geminiApi.refineLspSentence({
        tokens: snapshotTokens,
        rawText: baseText,
        sector: ctxInfo.sector || '',
        procedure: ctxInfo.procedure || '',
        timeoutMs: 2200
      }).then((result) => {
        if (reqId !== polishRequestId || sessionAtCall !== sessionToken) return;
        if (getTokensSignature(sentenceTokens) !== targetSignature) return;
        if (result && result.text && result.text.trim()) {
          polishedSentenceText = result.text.trim();
          polishedTokensSignature = targetSignature;
          renderSentence();
        }
      }).catch(() => {});
    }

    function scheduleAutoPolish(reason) {
      cancelAutoPolish();
      const geminiApi = window.SenaSeguraGemini;
      if (!geminiApi || typeof geminiApi.isConfigured !== 'function' || !geminiApi.isConfigured()) return;
      if (!shouldPolishTokens(sentenceTokens)) {
        polishedSentenceText = '';
        polishedTokensSignature = '';
        return;
      }
      if (reason === 'spell' && countTrailingSpelledLetters(sentenceTokens) < 3) return;
      autoPolishTimer = setTimeout(() => {
        runAutoPolish(reason);
      }, AUTO_POLISH_DEBOUNCE_MS);
    }

    function renderSentence() {
      const text = composeSentence(sentenceTokens, activeSentenceExpression);
      const shownText = (polishedSentenceText && sentenceTokens.length > 0) ? polishedSentenceText : text;
      const hasTrailingSpace = !polishedSentenceText && sentenceTokens.length > 0 && sentenceTokens[sentenceTokens.length - 1].kind === 'space';
      sentenceEl.textContent = shownText ? (hasTrailingSpace ? `${shownText} ␣` : shownText) : DEFAULT_SENTENCE;
      sentenceEl.classList.toggle('is-empty', !shownText);
      const hasTokens = sentenceTokens.length > 0;
      const canReset = hasTokens || Boolean(lastConfirmed);
      btnSpeak.disabled = !hasTokens;
      if (btnSpace) btnSpace.disabled = !hasTokens || hasTrailingSpace;
      btnUndo.disabled = !canReset;
      if (btnClear) btnClear.disabled = !canReset;
      syncVisionOutputUI();
    }

    function resetOutput() {
      lastUiStateSig = '';
      invalidatePolishedSentence();
      lastConfirmed = null;
      sentenceTokens = [];
      activeSentenceExpression = 'neutro';
      latestDescriptorSnapshot = null;
      lastStaticConfirmed.label = null;
      lastStaticConfirmed.at = 0;
      Object.keys(lastAddedAt).forEach((key) => delete lastAddedAt[key]);
      lastDetectEl.textContent = DEFAULT_LAST_DETECT;
      sentNote.hidden = true;
      sentNote.textContent = '';
      setProgress(0);
      if (progressLabel) progressLabel.textContent = getActiveProgressLabel();
      renderSentence();
    }

    function resetDetection() {
      resetGestureDetection();
      twoHandSettleBuffer.length = 0;
      resetDynamicCandidate();
      resetSpellCandidate();
      dynamicEvalCounter = 0;
      trajEvalStrideCounter = 0;
      avgFrameCostMs = 0;
      isDynamicInferring = false;
      isAlphabetInferring = false;
      isTrajectoryInferring = false;
      lastDynamicEmitAt = 0;
      resetTrajectory();
      lastHandSeenAt = 0;
      unstableSteadyFrames = 0;
      handDropoutFrames = 0;
      missingPoseFrames = 0;
      lastLetterConfirmedAt = 0;
      recentStaticHistory.length = 0;
      lastStaticConfirmed.label = null;
      lastStaticConfirmed.at = 0;
      smoothedHandSlots.Left = null;
      smoothedHandSlots.Right = null;
      smoothedWorldSlots.Left = null;
      smoothedWorldSlots.Right = null;
      resetHandFilter('Left');
      resetHandFilter('Right');
      resetWorldFilter('Left');
      resetWorldFilter('Right');
      resetPrimaryWorldFilter();
      resetPoseFilter();
      trailPoints.length = 0;
      wristMacroBuffer.length = 0;
      lastHudTop2At = 0;
      lastHudTop2Text = '';
      if (hudTop2El) hudTop2El.textContent = 'Enfoque: esperando seña…';
      motionBuffer.length = 0;
      voteBuffer.length = 0;
      dynamicSeqBuffer.length = 0;
      spellTrackBuffer.length = 0;
      alphaVoteBuffer.length = 0;
      staticProbEma = null;
      prevPalmOrientation = null;
      latestPoseLandmarks = null;
      smoothedPoseLandmarks = null;
      latestFaceLandmarks = null;
      latestFaceBlendshapes = null;
      handsDownSince = null;
      setProgress(0);
      if (progressLabel) progressLabel.textContent = getActiveProgressLabel();
    }

    /* ---------- Cámara, sincronización responsive y ciclo de vida ---------- */
    function syncCanvasToVideo() {
      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;
      if (vw <= 0 || vh <= 0) return;
      const isPortraitMobile = window.matchMedia('(max-width: 767px) and (orientation: portrait)').matches;
      const clampedAr = isPortraitMobile ? 4 / 3 : 16 / 9;
      if (stage) stage.style.setProperty('--vision-ar', clampedAr.toFixed(4));
      let cw = vw;
      let ch = vh;
      if (vw > COMPUTE_PROFILE.maxCanvasWidth) {
        const scale = COMPUTE_PROFILE.maxCanvasWidth / vw;
        cw = Math.round(vw * scale);
        ch = Math.round(vh * scale);
      }
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
        trailPoints.length = 0;
      }
    }

    function scheduleViewportSync() {
      if (viewportSyncTimer) clearTimeout(viewportSyncTimer);
      viewportSyncTimer = setTimeout(() => {
        viewportSyncTimer = 0;
        if (mode === 'live') syncCanvasToVideo();
      }, 120);
    }

    function bindViewportSyncListeners() {
      if (viewportResizeListener) return;
      viewportResizeListener = scheduleViewportSync;
      video.addEventListener('resize', viewportResizeListener);
      window.addEventListener('orientationchange', viewportResizeListener);
      window.addEventListener('resize', viewportResizeListener);
    }

    function unbindViewportSyncListeners() {
      if (viewportSyncTimer) {
        clearTimeout(viewportSyncTimer);
        viewportSyncTimer = 0;
      }
      if (!viewportResizeListener) return;
      video.removeEventListener('resize', viewportResizeListener);
      window.removeEventListener('orientationchange', viewportResizeListener);
      window.removeEventListener('resize', viewportResizeListener);
      viewportResizeListener = null;
    }

    function releaseStream() {
      if (stream) {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch (_) {
            /* pista ya detenida */
          }
        });
        stream = null;
      }
      if (video) {
        try {
          video.pause();
        } catch (_) {
          /* ignore */
        }
        video.srcObject = null;
      }
    }

    function clearCanvas() {
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    function stopCamera({ keepStatus = false } = {}) {
      sessionToken += 1;
      running = false;
      isLegacyProcessing = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      unbindViewportSyncListeners();
      releaseStream();
      clearCanvas();
      if (stage) stage.style.removeProperty('--vision-ar');
      updateHandsCount(0);
      resetDetection();
      if (!keepStatus) setStatus('idle');
    }

    function resetToIdle() {
      stopCamera();
      showNotice('');
      resetOutput();
    }

    async function openCamera() {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        const err = new Error('unsupported');
        err.name = 'UnsupportedError';
        throw err;
      }
      const isPortraitMobile = window.matchMedia('(max-width: 767px) and (orientation: portrait)').matches;
      const cfg = isPortraitMobile ? COMPUTE_PROFILE.cameraPortrait : COMPUTE_PROFILE.cameraLandscape;
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'user',
            aspectRatio: { ideal: isPortraitMobile ? 4 / 3 : 16 / 9 },
            width: { ideal: cfg.w, max: cfg.maxW },
            height: { ideal: cfg.h, max: cfg.maxH },
            frameRate: { ideal: cfg.fps, max: 30 }
          },
          audio: false
        });
      } catch (err) {
        const retryable =
          err &&
          (err.name === 'OverconstrainedError' ||
            err.name === 'ConstraintNotSatisfiedError' ||
            err.name === 'NotFoundError' ||
            err.name === 'DevicesNotFoundError');
        if (retryable) {
          console.warn('[Cámara IA]', err);
          return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        throw err;
      }
    }

    function cameraErrorMessage(err) {
      if (window.location.protocol === 'file:' || (!window.isSecureContext && err && err.name === 'UnsupportedError')) {
        return 'No se puede usar la cámara desde archivo local (file://). Abre SeñaSegura mediante HTTPS o localhost.';
      }
      switch (err && err.name) {
        case 'NotAllowedError':
        case 'PermissionDeniedError':
        case 'SecurityError':
          return 'Permiso de cámara denegado. Habilita el acceso a la cámara en tu navegador.';
        case 'NotFoundError':
        case 'DevicesNotFoundError':
        case 'OverconstrainedError':
        case 'ConstraintNotSatisfiedError':
          return 'No se encontró una cámara disponible o compatible en este dispositivo.';
        case 'NotReadableError':
        case 'TrackStartError':
        case 'AbortError':
          return 'La cámara está en uso por otra aplicación o no responde.';
        case 'UnsupportedError':
          return 'Este navegador o protocolo no permite usar la cámara (se requiere HTTPS o localhost).';
        default:
          return 'No se pudo iniciar la cámara.';
      }
    }

    function modelErrorMessage(err) {
      if (navigator.onLine === false) {
        return 'Sin conexión a internet (red): no se pudo descargar el modelo de visión.';
      }
      if (window.location.protocol === 'file:') {
        return 'Protocolo file:// bloquea el motor de IA. Sirve el proyecto en HTTPS o localhost.';
      }
      if (err && String(err.message || '').includes('timeout')) {
        return 'Tiempo de espera agotado al descargar el modelo de visión por red lenta.';
      }
      return 'No se pudo inicializar el modelo de visión por red o navegador.';
    }

    async function createTaskWithCpuFallback(TaskClass, vision, options) {
      if (!TaskClass) return null;
      try {
        return await withTimeout(
          TaskClass.createFromOptions(vision, {
            ...options,
            baseOptions: { ...options.baseOptions, delegate: 'GPU' }
          }),
          LOAD_TIMEOUT_MS
        );
      } catch (gpuErr) {
        console.warn('[Cámara IA · CPU fallback]', gpuErr);
        return withTimeout(
          TaskClass.createFromOptions(vision, {
            ...options,
            baseOptions: { ...options.baseOptions, delegate: 'CPU' }
          }),
          LOAD_TIMEOUT_MS
        );
      }
    }

    async function createTasksEngine({ forceCpu = false } = {}) {
      const { FilesetResolver, HandLandmarker, PoseLandmarker, FaceLandmarker } = await loadTasksVision();
      const vision = await withTimeout(FilesetResolver.forVisionTasks(VISION_WASM_URL), LOAD_TIMEOUT_MS);

      const makeTask = (TaskClass, opts) => {
        if (!TaskClass) return Promise.resolve(null);
        if (forceCpu) {
          return withTimeout(
            TaskClass.createFromOptions(vision, {
              ...opts,
              baseOptions: { ...opts.baseOptions, delegate: 'CPU' }
            }),
            LOAD_TIMEOUT_MS
          );
        }
        return createTaskWithCpuFallback(TaskClass, vision, opts);
      };

      const createPoseLandmarker = () => {
        if (!PoseLandmarker) return Promise.resolve(null);
        const preferredPoseUrl = lowPowerDevice ? POSE_MODEL_LITE_URL : POSE_MODEL_FULL_URL;
        const poseOpts = (url) => ({
          baseOptions: { modelAssetPath: url },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.35,
          minPosePresenceConfidence: 0.35,
          minTrackingConfidence: 0.35
        });
        return makeTask(PoseLandmarker, poseOpts(preferredPoseUrl))
          .catch((fullErr) => {
            if (preferredPoseUrl === POSE_MODEL_FULL_URL) {
              console.warn('[Cámara IA · Pose Full fallback]', fullErr);
              return makeTask(PoseLandmarker, poseOpts(POSE_MODEL_LITE_URL));
            }
            throw fullErr;
          })
          .catch((err) => {
            console.warn('[Cámara IA]', err);
            return null;
          });
      };

      const [handLandmarker, poseRes] = await Promise.all([
        makeTask(HandLandmarker, {
          baseOptions: { modelAssetPath: HAND_MODEL_URL },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: VISION_CONFIG.minHandDetectionConfidence,
          minHandPresenceConfidence: VISION_CONFIG.minHandPresenceConfidence,
          minTrackingConfidence: VISION_CONFIG.minTrackingConfidence
        }),
        createPoseLandmarker()
      ]);

      const poseLandmarker = poseRes || null;

      if (tfModelsPromise && !loadedTfModels) {
        await tfModelsPromise.catch(() => null);
      }
      const tfAvailable = Boolean(loadedTfModels || tfModels);

      let faceLandmarker = null;
      if (!tfAvailable && !lowPowerDevice && FaceLandmarker) {
        try {
          faceLandmarker = await makeTask(FaceLandmarker, {
            baseOptions: { modelAssetPath: FACE_MODEL_URL },
            runningMode: 'VIDEO',
            numFaces: 1,
            outputFaceBlendshapes: true,
            minFaceDetectionConfidence: 0.45,
            minTrackingConfidence: 0.45
          });
        } catch (faceErr) {
          console.warn('[Cámara IA]', faceErr);
        }
      }

      const level = poseLandmarker || faceLandmarker ? 1 : 2;
      return { type: 'tasks', level, handLandmarker, poseLandmarker, faceLandmarker, cpuFallbackUsed: forceCpu };
    }

    async function createLegacyEngine() {
      await loadLegacyHandsModule();
      const instance = new window.Hands({
        locateFile: (file) => LEGACY_HANDS_BASE_URL + file
      });
      instance.setOptions({
        maxNumHands: 2,
        modelComplexity: lowPowerDevice ? 0 : 1,
        minDetectionConfidence: VISION_CONFIG.minHandDetectionConfidence,
        minTrackingConfidence: VISION_CONFIG.minTrackingConfidence
      });
      instance.onResults((legacyRes) => {
        if (!running || !legacyRes) return;
        const adapted = {
          landmarks: Array.isArray(legacyRes.multiHandLandmarks) ? legacyRes.multiHandLandmarks : [],
          worldLandmarks: [],
          handedness: Array.isArray(legacyRes.multiHandedness)
            ? legacyRes.multiHandedness.map((entry) => [entry])
            : []
        };
        handleResults(adapted, performance.now());
      });
      await withTimeout(instance.initialize(), LOAD_TIMEOUT_MS);
      return { type: 'legacy', level: 3, hands: instance };
    }

    function getVisionEngine({ silent = false } = {}) {
      if (visionEngine) return Promise.resolve(visionEngine);
      if (enginePromise) return enginePromise;
      if (navigator.onLine === false || window.location.protocol === 'file:') {
        return Promise.reject(new Error(navigator.onLine === false ? 'offline' : 'file-protocol'));
      }
      enginePromise = createTasksEngine()
        .then((eng) => {
          visionEngine = eng;
          return eng;
        })
        .catch((tasksErr) => {
          if (!silent) console.warn('[Cámara IA]', tasksErr);
          return createLegacyEngine().then((legacyEng) => {
            visionEngine = legacyEng;
            return legacyEng;
          });
        })
        .catch((fallbackErr) => {
          if (!silent) console.warn('[Cámara IA]', fallbackErr);
          enginePromise = null;
          throw fallbackErr;
        });
      return enginePromise;
    }

    function waitForVideoReady() {
      return new Promise((resolve, reject) => {
        if (video.readyState >= 2 && video.videoWidth > 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('video-timeout'));
        }, 6000);
        function onReady() {
          if (video.videoWidth > 0) {
            cleanup();
            resolve();
          }
        }
        function cleanup() {
          clearTimeout(timer);
          video.removeEventListener('loadeddata', onReady);
          video.removeEventListener('loadedmetadata', onReady);
        }
        video.addEventListener('loadeddata', onReady);
        video.addEventListener('loadedmetadata', onReady);
      });
    }

    function scheduleNextFrame() {
      if (running && mode === 'live') {
        rafId = requestAnimationFrame(loop);
      }
    }

    async function startCamera() {
      if (mode === 'loading' || mode === 'live') return;
      stopCamera({ keepStatus: true });
      const token = sessionToken;
      showNotice('');
      resetOutput();
      if (!cameraAiEnabled) {
        setStatus('loading');
        const camResult = await Promise.allSettled([openCamera()]);
        if (token !== sessionToken || camResult[0].status !== 'fulfilled') {
          if (camResult[0].status === 'rejected') failCameraToNotice(cameraErrorMessage(camResult[0].reason));
          return;
        }
        try {
          const attached = await attachStreamToVideo(camResult[0].value, token);
          if (!attached) return;
          running = false;
          setStatus('live');
          if (progressLabel) progressLabel.textContent = 'Traducción IA pausada (solo video)';
        } catch (_) {
          if (token === sessionToken) failCameraToNotice('No se pudo mostrar el video de la cámara.');
        }
        return;
      }
      setStatus('loading');

      const readyModels = tfModels || loadedTfModels;
      const preloadedReady = Boolean(visionEngine && readyModels);
      if (preloadedReady) {
        tfModels = readyModels;
        statusText.textContent = 'Abriendo cámara…';
        placeholderText.textContent = 'Modelos IA listos. Permite el acceso a la cámara si el navegador lo solicita.';
      } else {
        statusText.textContent = 'Descargando modelos IA…';
        placeholderText.textContent = 'Cargando motor MediaPipe y redes neuronales LSP (palabras y alfabeto)… Permite el acceso a la cámara si el navegador lo solicita.';
      }
      btnStart.focus();

      const updateProgressMsg = (msg) => {
        if (token !== sessionToken || mode !== 'loading' || preloadedReady) return;
        statusText.textContent = 'Descargando modelos IA…';
        placeholderText.textContent = `${msg} Permite el acceso a la cámara si el navegador lo solicita.`;
      };

      const [tfResult, libResult, camResult] = await Promise.allSettled([
        loadTfModels({ onProgress: updateProgressMsg }),
        getVisionEngine({ silent: false }),
        openCamera()
      ]);

      if (token !== sessionToken) {
        if (camResult.status === 'fulfilled') {
          camResult.value.getTracks().forEach((t) => t.stop());
        }
        return;
      }

      if (camResult.status === 'rejected') {
        console.warn('[Cámara IA]', camResult.reason);
        failCameraToNotice(cameraErrorMessage(camResult.reason));
        return;
      }
      stream = camResult.value;
      if (libResult.status === 'rejected') {
        console.warn('[Cámara IA]', libResult.reason);
        failCameraToNotice(modelErrorMessage(libResult.reason));
        return;
      }
      visionEngine = libResult.value;

      if (tfResult.status === 'fulfilled') {
        tfModels = tfResult.value;
        setAiReadyState('ready');
      } else {
        tfModels = null;
        setAiReadyState('fallback');
        console.warn('[Cámara IA · TF.js]', tfResult.reason);
        showNotice('Modelos neuronales TF.js no disponibles en esta red: operando con reconocimiento geométrico base.');
      }

      try {
        const attached = await attachStreamToVideo(camResult.value, token);
        if (!attached) return;
        if (!cameraAiEnabled) {
          running = false;
          setStatus('live');
          if (progressLabel) progressLabel.textContent = 'Traducción IA pausada (solo video)';
          return;
        }
        running = true;
        frameCounter = 0;
        isLegacyProcessing = false;
        lastVideoTime = -1;
        lastSendAt = 0;
        setStatus('live');
        if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
        scheduleNextFrame();
      } catch (err) {
        console.warn('[Cámara IA]', err);
        if (token !== sessionToken) return;
        failCameraToNotice('No se pudo mostrar el video de la cámara.');
      }
    }

    let consecutiveFrameErrors = 0;

    /** Bucle de video ~60 fps: Manos cada frame; Pose cada 2 frames; Face omitido si TF.js activo. */
    function loop() {
      rafId = 0;
      if (!cameraAiEnabled) return;
      if (!running || !visionEngine || mode !== 'live') return;
      if (video.readyState < 2 || video.paused || video.ended) {
        scheduleNextFrame();
        return;
      }

      const now = performance.now();
      const adaptiveIntervalMs = COMPUTE_PROFILE.lowPower
        ? Math.min(COMPUTE_PROFILE.maxAdaptiveIntervalMs, Math.max(COMPUTE_PROFILE.baseIntervalMs, avgFrameCostMs * 1.3))
        : COMPUTE_PROFILE.baseIntervalMs;
      if (now - lastSendAt < adaptiveIntervalMs || video.currentTime === lastVideoTime) {
        scheduleNextFrame();
        return;
      }
      lastVideoTime = video.currentTime;
      lastSendAt = now;

      if (visionEngine.type === 'tasks') {
        const frameStartAt = performance.now();
        let handRes = null;
        let ts = 0;
        try {
          ts = Math.max(lastDetectTs + 1, Math.round(now));
          lastDetectTs = ts;
          handRes = visionEngine.handLandmarker.detectForVideo(video, ts);

          const tfActive = Boolean(tfModels || loadedTfModels);
          const runPoseNow = Boolean(visionEngine.poseLandmarker) && frameCounter % COMPUTE_PROFILE.poseStride === 0;
          const runFaceNow = !tfActive && Boolean(visionEngine.faceLandmarker) && frameCounter % AUX_DETECT_STRIDE === 0;

          if (runPoseNow || runFaceNow) {
            const auxTs = Math.max(lastAuxDetectTs + 1, ts);
            lastAuxDetectTs = auxTs;
            if (runPoseNow) {
              try {
                const poseRes = visionEngine.poseLandmarker.detectForVideo(video, auxTs);
                const rawPose =
                  poseRes && Array.isArray(poseRes.landmarks) && poseRes.landmarks[0] ? poseRes.landmarks[0] : null;
                if (rawPose) {
                  missingPoseFrames = 0;
                  latestPoseLandmarks = rawPose;
                  smoothedPoseLandmarks = smoothLandmarksOneEuro(poseOneEuroFilter, rawPose, auxTs);
                } else {
                  missingPoseFrames += 1;
                  if (missingPoseFrames > POSE_DROPOUT_GRACE_FRAMES) {
                    latestPoseLandmarks = null;
                    smoothedPoseLandmarks = null;
                    resetPoseFilter();
                  }
                }
              } catch (poseErr) {
                console.warn('[Cámara IA]', poseErr);
                visionEngine.poseLandmarker = null;
                latestPoseLandmarks = null;
                smoothedPoseLandmarks = null;
                resetPoseFilter();
              }
            }
            if (runFaceNow) {
              try {
                const faceRes = visionEngine.faceLandmarker.detectForVideo(video, auxTs);
                latestFaceLandmarks =
                  faceRes && Array.isArray(faceRes.landmarks) && faceRes.landmarks[0] ? faceRes.landmarks[0] : null;
                latestFaceBlendshapes =
                  faceRes && Array.isArray(faceRes.faceBlendshapes) && faceRes.faceBlendshapes[0]
                    ? faceRes.faceBlendshapes[0]
                    : null;
              } catch (faceErr) {
                console.warn('[Cámara IA]', faceErr);
                visionEngine.faceLandmarker = null;
              }
            }
          }
          frameCounter += 1;
        } catch (err) {
          console.warn('[Cámara IA]', err);
          if (running && visionEngine && !visionEngine.cpuFallbackUsed) {
            const tokenAtFail = sessionToken;
            visionEngine.cpuFallbackUsed = true;
            running = false;
            createTasksEngine({ forceCpu: true })
              .catch(() => createLegacyEngine())
              .then((cpuEngine) => {
                if (tokenAtFail !== sessionToken || mode !== 'live') return;
                visionEngine = cpuEngine;
                enginePromise = Promise.resolve(cpuEngine);
                running = true;
                lastVideoTime = -1;
                scheduleNextFrame();
              })
              .catch(() => {
                if (tokenAtFail !== sessionToken) return;
                failCameraToNotice('Ocurrió un error al analizar la cámara.');
              });
            return;
          }
          if (running) {
            failCameraToNotice('Ocurrió un error al analizar la cámara.');
          }
          return;
        }

        try {
          handleResults(handRes, ts);
          consecutiveFrameErrors = 0;
          const cost = performance.now() - frameStartAt;
          avgFrameCostMs = avgFrameCostMs > 0 ? (avgFrameCostMs * 0.78 + cost * 0.22) : cost;
        } catch (frameErr) {
          consecutiveFrameErrors += 1;
          console.error('[Cámara IA] Error procesando frame:', frameErr);
          if (consecutiveFrameErrors > 15 && running) {
            failCameraToNotice('Ocurrió un error al analizar la cámara.');
            return;
          }
        }
        scheduleNextFrame();
      } else if (visionEngine.type === 'legacy') {
        if (!isLegacyProcessing) {
          isLegacyProcessing = true;
          visionEngine.hands
            .send({ image: video })
            .catch((err) => {
              console.warn('[Cámara IA]', err);
              if (running) {
                failCameraToNotice('Ocurrió un error al analizar la cámara.');
              }
            })
            .then(() => {
              isLegacyProcessing = false;
            });
        }
        scheduleNextFrame();
      }
    }

    /* ---------- Overlay biomecánico escalable (#vision-canvas) ---------- */
    function getCanvasUiScale() {
      const minDim = Math.min(canvas.width || 640, canvas.height || 480);
      return clamp(minDim / 480, 0.75, 1.8);
    }

    function drawUpperBodySkeleton(poseLandmarks, framing = 'optimo', handEntries = []) {
      if (!overlayEnabled || !Array.isArray(poseLandmarks) || poseLandmarks.length < 17) return;
      const w = canvas.width;
      const h = canvas.height;
      const uiScale = getCanvasUiScale();
      const high = document.documentElement.getAttribute('data-contrast') === 'high';
      const warn = framing === 'muy_cerca' || framing === 'hombros_cortados';
      const vis = (pt) => (pt && typeof pt.visibility === 'number' ? pt.visibility : 1);
      const points = poseLandmarks.slice();
      [15, 16].forEach((wristIdx) => {
        const poseWrist = points[wristIdx];
        if (!poseWrist || !Array.isArray(handEntries) || !handEntries.length) return;
        let nearest = null;
        let nearestDistance = Infinity;
        handEntries.forEach((entry) => {
          const handWrist = entry && entry.landmarks && entry.landmarks[0];
          if (!handWrist) return;
          const distance = Math.hypot(poseWrist.x - handWrist.x, poseWrist.y - handWrist.y);
          if (distance < nearestDistance) {
            nearest = handWrist;
            nearestDistance = distance;
          }
        });
        if (nearest && nearestDistance < 0.22) {
          points[wristIdx] = { ...poseWrist, x: nearest.x, y: nearest.y };
        }
      });
      const hips = [points[23], points[24]];
      const hipsVisible = hips.every((pt) => pt && vis(pt) >= 0.55 && pt.y <= 0.94);

      const halo = high ? '#121820' : '#FFFFFF';
      const stroke = high ? '#F59E0B' : (warn ? '#D97706' : '#0284C7');
      const nodeFill = high ? '#FFFFFF' : (warn ? '#FEF3C7' : '#38BDF8');

      ctx.save();
      ctx.globalAlpha = 0.88;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const drawSegmentList = (color, lineW) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = lineW * uiScale;
        ctx.beginPath();

        const nose = points[0];
        const ls = points[11];
        const rs = points[12];
        if (nose && ls && rs && vis(nose) >= 0.45 && vis(ls) >= 0.45 && vis(rs) >= 0.45) {
          ctx.moveTo(nose.x * w, nose.y * h);
          ctx.lineTo(((ls.x + rs.x) / 2) * w, ((ls.y + rs.y) / 2) * h);
        }

        POSE_UPPER_EDGES.forEach(([a, b]) => {
          const pa = points[a];
          const pb = points[b];
          if (!pa || !pb || vis(pa) < 0.45 || vis(pb) < 0.45) return;
          if ((a === 23 || a === 24 || b === 23 || b === 24) && !hipsVisible) return;
          ctx.moveTo(pa.x * w, pa.y * h);
          ctx.lineTo(pb.x * w, pb.y * h);
        });
        ctx.stroke();
      };

      if (COMPUTE_PROFILE.liteOverlay) {
        drawSegmentList(stroke, 3.2);
      } else {
        drawSegmentList(halo, 6);
        drawSegmentList(stroke, 3);
      }

      [0, 11, 12, 13, 14, 15, 16, 23, 24].forEach((idx) => {
        const pt = points[idx];
        if (!pt || vis(pt) < 0.45 || ((idx === 23 || idx === 24) && !hipsVisible)) return;
        ctx.beginPath();
        ctx.arc(pt.x * w, pt.y * h, (idx === 0 ? 5.5 : 4.5) * uiScale, 0, Math.PI * 2);
        ctx.fillStyle = nodeFill;
        ctx.fill();
        ctx.lineWidth = 2 * uiScale;
        ctx.strokeStyle = halo;
        ctx.stroke();
      });
      ctx.restore();
    }

    function drawHandEnhanced(landmarks, anatomicalSide = 'Right', palm = null) {
      if (!overlayEnabled || !Array.isArray(landmarks) || landmarks.length < 21) return;
      const uiScale = getCanvasUiScale();
      const high = document.documentElement.getAttribute('data-contrast') === 'high';
      const isLeft = anatomicalSide === 'Left';
      const haloColor = high ? '#121820' : '#FFFFFF';
      const progressActive = spellCandidate.progress >= 0.45 || dynCandidate.streak >= 1;
      const lineColor = progressActive
        ? (high ? '#F59E0B' : '#15803D')
        : (high ? (isLeft ? '#FFFFFF' : '#F59E0B') : (isLeft ? '#15803D' : '#0F4C81'));
      const dotColor = high ? (isLeft ? '#F59E0B' : '#FFFFFF') : (isLeft ? '#86EFAC' : '#F59E0B');
      const thumbColor = high ? '#F59E0B' : '#D97706';

      const w = canvas.width;
      const h = canvas.height;
      ctx.save();
      const strokePasses = COMPUTE_PROFILE.liteOverlay
        ? [[lineColor, 2.4, 1]]
        : [[haloColor, 4, 0.42], [lineColor, 2.4, 1]];
      strokePasses.forEach(([color, width, alpha]) => {
        ctx.strokeStyle = color;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = width * uiScale;
        ctx.lineCap = 'round';
        ctx.beginPath();
        loadedHandConnections.forEach((conn) => {
          const a = Array.isArray(conn) ? conn[0] : conn.start;
          const b = Array.isArray(conn) ? conn[1] : conn.end;
          if (!landmarks[a] || !landmarks[b]) return;
          ctx.moveTo(landmarks[a].x * w, landmarks[a].y * h);
          ctx.lineTo(landmarks[b].x * w, landmarks[b].y * h);
        });
        ctx.stroke();
      });

      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = '#121820';
      ctx.lineWidth = 1.8 * uiScale;
      landmarks.forEach((p, idx) => {
        const radius = clamp(3.2 - (p.z || 0) * 14, 2.2, 4.8) * uiScale;
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, radius, 0, Math.PI * 2);
        ctx.fillStyle = idx >= 1 && idx <= 4 ? thumbColor : dotColor;
        ctx.fill();
        ctx.stroke();
      });

      if (palm) {
        const cx = ((landmarks[0].x + landmarks[5].x + landmarks[9].x + landmarks[17].x) / 4) * w;
        const cy = ((landmarks[0].y + landmarks[5].y + landmarks[9].y + landmarks[17].y) / 4) * h;
        ctx.beginPath();
        ctx.arc(cx, cy, 3.5 * uiScale, 0, Math.PI * 2);
        ctx.globalAlpha = 0.55;
        ctx.fillStyle = palm.orientation === 'frente' ? lineColor : haloColor;
        ctx.fill();
        ctx.lineWidth = 2.5 * uiScale;
        ctx.strokeStyle = lineColor;
        ctx.stroke();

        if (palm.dir) {
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx + palm.dir.dx * 16 * uiScale, cy + palm.dir.dy * 16 * uiScale);
          ctx.lineWidth = 2.5 * uiScale;
          ctx.strokeStyle = dotColor;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      ctx.restore();
    }

    function pushTrailPoint(primaryHand, now) {
      if (!Array.isArray(primaryHand) || primaryHand.length < 21) return;
      const pinkyUp =
        angleDeg(primaryHand[17], primaryHand[18], primaryHand[19]) > 142 &&
        angleDeg(primaryHand[13], primaryHand[14], primaryHand[15]) < 125;
      const indexUp =
        angleDeg(primaryHand[5], primaryHand[6], primaryHand[7]) > 142 &&
        angleDeg(primaryHand[9], primaryHand[10], primaryHand[11]) < 125;
      const trackedIdx = pinkyUp ? 20 : (indexUp ? 8 : 0);
      const pt = primaryHand[trackedIdx];
      if (!pt) return;

      if (trailPoints.length >= MAX_TRAIL_POINTS) trailPoints.shift();
      trailPoints.push({ x: pt.x * canvas.width, y: pt.y * canvas.height, t: now, idx: trackedIdx });
    }

    function drawMotionTrail() {
      if (COMPUTE_PROFILE.liteOverlay || !overlayEnabled || trailPoints.length < 3) return;
      const uiScale = getCanvasUiScale();
      let totalMove = 0;
      for (let i = 1; i < trailPoints.length; i += 1) {
        totalMove += Math.hypot(trailPoints[i].x - trailPoints[i - 1].x, trailPoints[i].y - trailPoints[i - 1].y);
      }
      if (totalMove < 12 * uiScale) return;

      const high = document.documentElement.getAttribute('data-contrast') === 'high';
      const trailColor = high ? '#F59E0B' : '#38BDF8';

      ctx.save();
      ctx.lineCap = 'round';
      for (let i = 1; i < trailPoints.length; i += 1) {
        const frac = i / trailPoints.length;
        ctx.globalAlpha = 0.14 + frac * 0.72;
        ctx.strokeStyle = trailColor;
        ctx.lineWidth = (2 + frac * 4) * uiScale;
        ctx.beginPath();
        ctx.moveTo(trailPoints[i - 1].x, trailPoints[i - 1].y);
        ctx.lineTo(trailPoints[i].x, trailPoints[i].y);
        ctx.stroke();
      }
      const tip = trailPoints[trailPoints.length - 1];
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 4.5 * uiScale, 0, Math.PI * 2);
      ctx.fillStyle = trailColor;
      ctx.fill();
      ctx.restore();
    }

    function pushMotionFrame(landmarks, worldPts, spatial, aspect, now) {
      const wristX = landmarks[0].x * aspect;
      const wristY = landmarks[0].y;
      const palmSize = Math.hypot(landmarks[9].x * aspect - wristX, landmarks[9].y - wristY) || 1e-6;
      const wristZ =
        Array.isArray(worldPts) && worldPts[0]
          ? worldPts[0].z || 0
          : typeof landmarks[0].z === 'number'
            ? landmarks[0].z * aspect
            : 0;

      if (motionBuffer.length >= MOTION_WINDOW) motionBuffer.shift();
      motionBuffer.push({
        t: now,
        palmSize,
        wristX,
        wristY,
        z: wristZ,
        tipX: landmarks[8].x * aspect,
        tipY: landmarks[8].y,
        pinkyX: landmarks[20].x * aspect,
        pinkyY: landmarks[20].y,
        zone: spatial ? spatial.zone : 'espacio_neutro'
      });
    }

    function formatTop2Text(label1, prob1, label2 = '', prob2 = 0) {
      const p1 = Math.round((prob1 || 0) * 100);
      const p2 = Math.round((prob2 || 0) * 100);
      if (label2 && p2 >= 5) {
        return `Enfoque: “${label1}” (${p1}%) · sig: “${label2}” (${p2}%)`;
      }
      return `Enfoque: “${label1}” (${p1}%)`;
    }

    function areTwoHandsSettled(handEntries, aspect) {
      if (!Array.isArray(handEntries) || handEntries.length !== 2) {
        twoHandSettleBuffer.length = 0;
        return false;
      }
      const pointIndices = [0, 8, 12, 20];
      const points = [];
      let palmSum = 0;
      handEntries.forEach((entry) => {
        const hand = entry.landmarks;
        palmSum += Math.hypot((hand[9].x - hand[0].x) * aspect, hand[9].y - hand[0].y);
        pointIndices.forEach((idx) => points.push({ x: hand[idx].x * aspect, y: hand[idx].y }));
      });
      twoHandSettleBuffer.push({ points, palmSize: palmSum / 2 || 0.1 });
      if (twoHandSettleBuffer.length > 4) twoHandSettleBuffer.shift();
      if (twoHandSettleBuffer.length < 4) return false;

      const avgPalm = twoHandSettleBuffer.reduce((sum, frame) => sum + frame.palmSize, 0) / twoHandSettleBuffer.length;
      const maxTravel = 0.14 * (avgPalm || 0.1);
      for (let idx = 0; idx < points.length; idx += 1) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        twoHandSettleBuffer.forEach((frame) => {
          minX = Math.min(minX, frame.points[idx].x);
          maxX = Math.max(maxX, frame.points[idx].x);
          minY = Math.min(minY, frame.points[idx].y);
          maxY = Math.max(maxY, frame.points[idx].y);
        });
        if (Math.hypot(maxX - minX, maxY - minY) > maxTravel) return false;
      }
      return true;
    }

    function evaluateComplementaryLspGestures(
      handEntries,
      allWorldLandmarks,
      poseForFrame,
      bio,
      aspect,
      now,
      { spellingSessionActive, dynActive }
    ) {
      const hands = handEntries.map((entry) => entry.landmarks);
      const spatial = computeSpatialContext(hands[0], allWorldLandmarks[0] || null, poseForFrame, hands);
      const nonManual = analyzeNonManualExpressions(latestFaceBlendshapes, latestFaceLandmarks);
      pushMotionFrame(hands[0], allWorldLandmarks[0] || null, spatial, aspect, now);
      const trajectory = analyzeTrajectory3D(motionBuffer);
      const classifiedHands = handEntries.map((entry, idx) => {
        const worldPts = allWorldLandmarks[idx] || null;
        const palm = computePalmOrientation3D(
          worldPts || entry.landmarks.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect })),
          entry.rawMpSide
        );
        const classified = classifyHand(entry.landmarks, aspect, worldPts, {
          handedness: entry.rawMpSide,
          palmOrientation: palm
        });
        return { id: classified.id, score: classified.score || 0.85, palm };
      });
      const resolved = resolveMultiHandGesture(classifiedHands, detection.id, { spatial, nonManual, trajectory });
      const twoHandsStable = handEntries.length === 2 && areTwoHandsSettled(handEntries, aspect);
      const twoHandAllowed = handEntries.length === 2 && twoHandsStable && !bio.inRestZone && !dynActive &&
        ['dni', 'dos_palmas', 'dos_pulgares'].includes(resolved && resolved.id);
      const bodyZone = spatial && spatial.zone && !['espacio_neutro', 'neutro', 'desconocido'].includes(spatial.zone);
      const oneHandAllowed = handEntries.length === 1 && !spellingSessionActive && !dynActive && bodyZone &&
        trajectory && trajectory.type !== 'quieto' &&
        ['gracias', 'por_favor', 'dolor'].includes(resolved && resolved.id);
      const gestureId = twoHandAllowed || oneHandAllowed ? resolved.id : null;

      if (!COMPLEMENTARY_GESTURE_IDS.has(gestureId)) {
        voteBuffer.length = 0;
        resetGestureDetection();
        return;
      }

      if (voteBuffer.length >= VOTE_WINDOW) voteBuffer.shift();
      voteBuffer.push({ id: gestureId, score: resolved.score || 0.85 });
      const voted = majorityVoteGesture(voteBuffer);
      const palm = classifiedHands[0] && classifiedHands[0].palm;
      const meta = {
        level: visionEngine ? visionEngine.level : 2,
        source: 'complementary_lsp',
        palm,
        palmText: palm ? (PALM_LABEL[palm.orientation] || 'Frente') : 'Frente',
        spatial,
        nonManual,
        trajectory,
        bio
      };
      latestDescriptorSnapshot = Object.freeze({
        level: meta.level,
        source: 'complementary_lsp',
        gestureId: voted.id,
        confidence: voted.score,
        timestamp: now
      });
      if (COMPLEMENTARY_GESTURE_IDS.has(voted.id)) {
        const targetMs = voted.id === 'dos_palmas' ? CONFIRM_MS_TWO_HANDS : null;
        feedGesture(voted.id, voted.score || 0.85, now, { meta, targetMs });
      }
    }

    /* ---------- Inferencia TensorFlow.js (Palabras Core LSP + Micro-GRU + Alfabeto 16D/90D) ---------- */
    function evaluateDynamicWordsTf(results, now, handCount, bio, options = {}) {
      const dynEntry = tfModels && tfModels.dynamic;
      if (!dynEntry || !dynEntry.model || !window.tf) return;

      const { pauseWordDispatch = false, wideArmMotion = false } = options;
      if (pauseWordDispatch) {
        dynamicSeqBuffer.length = 0;
        dynamicMotionEpoch += 1;
        resetDynamicCandidate();
        return;
      }
      if (handCount === 1 && !wideArmMotion) {
        dynamicSeqBuffer.length = 0;
        dynamicMotionEpoch += 1;
        resetDynamicCandidate();
        return;
      }

      const meta = dynEntry.metadata || {};
      const seqLen = meta.sequenceLength || DYNAMIC_SEQ_LEN;
      const numFeat = meta.numFeatures || DYNAMIC_NUM_FEATURES;
      const threshold = Math.max(
        typeof meta.confidenceThreshold === 'number' ? meta.confidenceThreshold : DYNAMIC_MAX_THRESHOLD,
        DYNAMIC_MAX_THRESHOLD
      );
      const labels = Array.isArray(meta.labels) ? meta.labels : [];
      const spellPossible = Boolean(
        tfModels && tfModels.alphabet && handCount === 1 && bio.activity === 'estatico' && spellCandidate.label
      );

      const vec = extractDynamicFrameFeatures(smoothedPoseLandmarks || latestPoseLandmarks, results);
      if (dynamicSeqBuffer.length >= seqLen) dynamicSeqBuffer.shift();
      dynamicSeqBuffer.push(vec);

      if (dynamicSeqBuffer.length < seqLen) {
        if (!spellPossible || (!spellCandidate.label && handCount >= 2)) {
          setProgress((dynamicSeqBuffer.length / seqLen) * 0.4);
          if (progressLabel) {
            progressLabel.textContent = `Analizando contexto LSP (${dynamicSeqBuffer.length}/${seqLen})…`;
          }
        }
        return;
      }

      const minMotion = handCount === 1 ? 0.58 : 0.36;
      if (computeDynamicSequenceMotion(dynamicSeqBuffer) < minMotion) {
        dynamicMotionEpoch += 1;
        resetDynamicCandidate();
        return;
      }

      if (isDynamicInferring) return;
      dynamicEvalCounter += 1;
      const evalStride = dynCandidate.streak > 0 ? 1 : 2;
      if (dynamicEvalCounter % evalStride !== 0) return;

      const tokenAtCall = sessionToken;
      const motionEpochAtCall = dynamicMotionEpoch;
      isDynamicInferring = true;

      const total = seqLen * numFeat;
      const flat = total === dynamicFlatInput.length ? dynamicFlatInput : new Float32Array(total);
      for (let t = 0; t < seqLen; t += 1) {
        flat.set(dynamicSeqBuffer[t], t * numFeat);
      }

      let inputTensor = null;
      let outTensor = null;
      try {
        inputTensor = window.tf.tensor3d(flat, [1, seqLen, numFeat], 'float32');
        outTensor = runTfModelSync(dynEntry, inputTensor);
      } catch (err) {
        isDynamicInferring = false;
        console.warn('[Cámara IA · Dinámico]', err);
        return;
      } finally {
        if (inputTensor && typeof inputTensor.dispose === 'function') {
          inputTensor.dispose();
        }
      }

      if (!outTensor || typeof outTensor.data !== 'function') {
        isDynamicInferring = false;
        return;
      }

      outTensor
        .data()
        .then((probs) => {
          if (
            tokenAtCall !== sessionToken || motionEpochAtCall !== dynamicMotionEpoch || !running
          ) return;
          const evalNow = performance.now();

          const backgroundClass = meta.backgroundClass || '_fondo_reposo';
          let backgroundProbability = 0;
          let rawBestIdx = -1;
          let rawBestProb = -1;
          let bestIdx = -1;
          let bestProb = -1;
          let secondIdx = -1;
          let secondProb = -1;

          for (let i = 0; i < probs.length; i += 1) {
            const p = probs[i];
            if (labels[i] === backgroundClass) backgroundProbability = p;
            if (p > rawBestProb) {
              rawBestProb = p;
              rawBestIdx = i;
            }
            const lbl = labels[i];
            if (lbl && !IGNORED_GLOSSES.has(lbl)) {
              if (p > bestProb) {
                secondProb = bestProb;
                secondIdx = bestIdx;
                bestProb = p;
                bestIdx = i;
              } else if (p > secondProb) {
                secondProb = p;
                secondIdx = i;
              }
            }
          }

          const topRawLabel = rawBestIdx >= 0 ? labels[rawBestIdx] : '';
          if (backgroundProbability >= 0.12 || topRawLabel === backgroundClass) {
            resetDynamicCandidate();
            return;
          }
          const gloss = bestIdx >= 0 ? labels[bestIdx] : '';
          const word = humanizeGloss(gloss);
          const secondWord = secondIdx >= 0 ? humanizeGloss(labels[secondIdx]) : '';
          const safeSecondProb = secondProb >= 0 ? secondProb : 0;
          const marginOk = bestProb - safeSecondProb >= DYNAMIC_SECOND_MARGIN;

          if (word && (!spellPossible || bestProb >= 0.4)) {
            updateHud(
              { top2Text: formatTop2Text(word, bestProb, secondWord, safeSecondProb) },
              evalNow
            );
          }

          if (IGNORED_GLOSSES.has(topRawLabel) || !word || bestProb < threshold || !marginOk) {
            resetDynamicCandidate();
            if (!spellPossible) {
              setProgress(0);
              if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
            }
            return;
          }

          const pct = Math.round(bestProb * 100);
          if (dynCandidate.id === gloss) {
            dynCandidate.streak += 1;
            dynCandidate.lastProb = bestProb;
          } else {
            dynCandidate.id = gloss;
            dynCandidate.streak = 1;
            dynCandidate.lastProb = bestProb;
            dynCandidate.since = evalNow;
          }

          setProgress(Math.min(1, 0.45 + (dynCandidate.streak / DYNAMIC_STREAK_REQUIRED) * 0.55));
          if (progressLabel) progressLabel.textContent = `Confirmando seña: ${word}…`;
          lastDetectEl.textContent = `Seña detectada: ${word} · Confianza: ${pct}%`;

          latestDescriptorSnapshot = Object.freeze({
            level: visionEngine ? visionEngine.level : 2,
            source: 'dynamic_lsp_core',
            gestureId: `dyn:${gloss}`,
            gloss,
            word,
            confidence: bestProb,
            timestamp: evalNow
          });

          if (dynCandidate.streak >= DYNAMIC_STREAK_REQUIRED) {
            const tokenId = `dyn:${gloss}`;
            const last = lastAddedAt[tokenId];
            if (typeof last !== 'number' || evalNow - last >= DYNAMIC_REPEAT_COOLDOWN_MS) {
              lastAddedAt[tokenId] = evalNow;
              const confirmedToken = { id: tokenId, kind: 'word', text: word, phrase: word, label: word };
              lastConfirmed = confirmedToken;
              const wordAlts = [{ label: word, score: Number(bestProb.toFixed(3)) }];
              if (secondWord && secondWord !== word && secondProb >= 0.08) {
                wordAlts.push({ label: secondWord, score: Number(secondProb.toFixed(3)) });
              }
              invalidatePolishedSentence();
              sentenceTokens.push({ id: tokenId, kind: 'word', text: word, alts: wordAlts });
              lastDetectEl.textContent = `Última seña: ${word} · Confianza: ${pct}%`;
              renderSentence();
              sentNote.textContent = 'Pausa ~3 s sin manos para enviar o pulsa “Enviar y leer al funcionario”.';
              sentNote.hidden = false;
              scheduleAutoPolish('word');
            }
            dynamicSeqBuffer.length = 0;
            resetDynamicCandidate();
            resetSpellCandidate();
            resetTrajectory();
            spellTrackBuffer.length = 0;
          }
        })
        .catch((err) => {
          console.warn('[Cámara IA · Dinámico]', err);
        })
        .finally(() => {
          isDynamicInferring = false;
          if (outTensor && typeof outTensor.dispose === 'function') {
            outTensor.dispose();
          }
        });
    }

    function feedSpellLetter(label, score, now, alts = null) {
      if (label && label === spellCandidate.label) {
        spellCandidate.lastSeen = now;
        spellCandidate.scoreSum += score;
        spellCandidate.scoreN += 1;
        if (Array.isArray(alts) && alts.length > 0) spellCandidate.alts = alts;
      } else if (spellCandidate.label && now - spellCandidate.lastSeen < GRACE_MS) {
        // Mantiene progreso ante micro-parpadeos
      } else {
        if (spellCandidate.label && spellCandidate.label !== label && spellCandidate.label !== SPACE_TOKEN_LABEL) {
          delete lastAddedAt[`spell:${spellCandidate.label}`];
        }
        spellCandidate.label = label;
        spellCandidate.since = now;
        spellCandidate.lastSeen = now;
        spellCandidate.confirmed = false;
        spellCandidate.scoreSum = label ? score : 0;
        spellCandidate.scoreN = label ? 1 : 0;
        spellCandidate.alts = label && Array.isArray(alts) && alts.length > 0 ? alts : null;
      }

      if (!spellCandidate.label) {
        setProgress(0);
        if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
        return;
      }

      const displayChar = spellCandidate.label === SPACE_TOKEN_LABEL ? 'Espacio' : `Letra ${spellCandidate.label}`;
      const avgProb = spellCandidate.scoreN ? spellCandidate.scoreSum / spellCandidate.scoreN : score;
      const pct = Math.round(avgProb * 100);
      const progress = Math.min(1, (now - spellCandidate.since) / CONFIRM_SPELL_MS);
      setProgress(progress);

      if (progressLabel) progressLabel.textContent = `Estabilizando: ${displayChar} (${CONFIRM_SPELL_MS} ms)`;
      lastDetectEl.textContent = `Deletreo en vivo: ${displayChar} · Confianza: ${pct}%`;
      spellCandidate.progress = progress;

      if (progress >= 1 && !spellCandidate.confirmed) {
        spellCandidate.confirmed = true;
        alphaVoteBuffer.length = 0;
      staticProbEma = null;
        const isSpace = spellCandidate.label === SPACE_TOKEN_LABEL;
        const tokenId = `spell:${spellCandidate.label}`;
        const last = lastAddedAt[tokenId];
        const requiredCooldownMs = isSpace
          ? SPELL_COOLDOWN_MS
          : (typeof last === 'number' ? SAME_LETTER_COOLDOWN_MS : SPELL_COOLDOWN_MS);
        const canSpace =
          !isSpace || (sentenceTokens.length > 0 && sentenceTokens[sentenceTokens.length - 1].kind !== 'space');

        if (canSpace && (typeof last !== 'number' || now - last >= requiredCooldownMs)) {
          lastAddedAt[tokenId] = now;
          lastLetterConfirmedAt = now;
          if (isSpace) {
            lastStaticConfirmed.label = null;
            lastStaticConfirmed.at = 0;
          } else {
            lastStaticConfirmed.label = spellCandidate.label;
            lastStaticConfirmed.at = now;
          }
          const token = {
            id: tokenId,
            kind: isSpace ? 'space' : 'letter',
            text: isSpace ? ' ' : spellCandidate.label,
            label: displayChar
          };
          invalidatePolishedSentence();
          lastConfirmed = token;
          const pushedToken = { id: token.id, kind: token.kind, text: token.text };
          if (!isSpace && Array.isArray(spellCandidate.alts) && spellCandidate.alts.length > 0) {
            pushedToken.alts = spellCandidate.alts.slice(0, 3);
          }
          sentenceTokens.push(pushedToken);
          renderSentence();
          lastDetectEl.textContent = `Última letra: ${displayChar} · Confianza: ${pct}%`;
          sentNote.textContent = 'Letra confirmada. Sigue deletreando, pulsa “Espacio” o “Enviar y leer al funcionario”.';
          sentNote.hidden = false;
          scheduleAutoPolish(isSpace ? 'space' : 'spell');
          resetDynamicCandidate();
        }
      }
    }

    function displaySpellLabel(label) {
      return label === STATIC_SPACE_LABEL || label === '' ? 'Espacio' : label;
    }

    /** Registra la trayectoria timestamped para remuestreo activo [450–1400 ms]. */
    function pushTrajectoryFrame(rawHand, side, aspect, palmNormal, now = performance.now(), worldHand = null) {
      const cur = rawHand.map((p) => ({ x: p.x, y: p.y, z: p.z || 0 }));
      const curW = Array.isArray(worldHand) && worldHand.length >= 21
        ? worldHand.map((p) => ({ x: p.x, y: p.y, z: p.z || 0 }))
        : null;
      const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
      const palm = Math.hypot(
        (cur[9].x - cur[0].x) * safeAspect,
        cur[9].y - cur[0].y,
        ((cur[9].z || 0) - (cur[0].z || 0)) * safeAspect
      );
      if (!(palm > 1e-6)) return;

      const worldPalm = curW ? Math.max(1e-4, dist3(curW[9], curW[0])) : palm;
      const rawPalm2d = Math.hypot(cur[9].x - cur[0].x, cur[9].y - cur[0].y);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < cur.length; k += 1) {
        const pt = cur[k];
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      const rawBbox2d = Number.isFinite(minX) ? Math.hypot(maxX - minX, maxY - minY) * 0.52 : 0;
      trajHistory.push({
        at: now,
        wrist: [cur[0].x, cur[0].y, cur[0].z || 0],
        index: [cur[8].x, cur[8].y, cur[8].z || 0],
        pinky: [cur[20].x, cur[20].y, cur[20].z || 0],
        knuckle: [cur[9].x, cur[9].y, cur[9].z || 0],
        worldWrist: curW ? [curW[0].x, curW[0].y, curW[0].z || 0] : null,
        worldIndex: curW ? [curW[8].x, curW[8].y, curW[8].z || 0] : null,
        worldPinky: curW ? [curW[20].x, curW[20].y, curW[20].z || 0] : null,
        palm,
        worldPalm,
        rawPalm2d,
        rawBbox2d,
        normal: palmNormal && palmNormal.length >= 3 ? [palmNormal[0], palmNormal[1], palmNormal[2]] : [0, 0, 1],
        flip: normalizeHandedness(side) === 'Left' ? -1 : 1,
        mirrorSign: 1,
        aspect: safeAspect
      });
      while (
        trajHistory.length > TRAJ_HISTORY_MAX_FRAMES ||
        (trajHistory.length > 0 && now - trajHistory[0].at > TRAJ_HISTORY_MAX_MS)
      ) {
        trajHistory.shift();
      }
    }

    function emitDynamicLetter(label, score, now) {
      const pct = Math.round(score * 100);
      const tokenId = `spell:${label}`;
      lastDynamicEmitAt = now;
      lastLetterConfirmedAt = now;
      lastAddedAt[tokenId] = now;

      const lastTok = sentenceTokens.length > 0 ? sentenceTokens[sentenceTokens.length - 1] : null;
      const replaceBase =
        lastTok &&
        lastTok.kind === 'letter' &&
        lastStaticConfirmed.at > 0 &&
        now - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS &&
        ((label === 'Z' && lastStaticConfirmed.label === 'D' && lastTok.text === 'D') ||
         (label === 'J' && lastStaticConfirmed.label === 'I' && lastTok.text === 'I') ||
         (label === 'Ñ' && (lastStaticConfirmed.label === 'N' || lastStaticConfirmed.label === 'M') &&
           (lastTok.text === 'N' || lastTok.text === 'M')));

      if (replaceBase) {
        delete lastAddedAt[`spell:${lastStaticConfirmed.label}`];
        const dynAlts = [{ label, score: Number(score.toFixed(3)) }];
        if (lastStaticConfirmed.label && lastStaticConfirmed.label !== label) {
          dynAlts.push({ label: lastStaticConfirmed.label, score: 0.45 });
        }
        sentenceTokens[sentenceTokens.length - 1] = { id: tokenId, kind: 'letter', text: label, alts: dynAlts };
      } else {
        sentenceTokens.push({
          id: tokenId,
          kind: 'letter',
          text: label,
          alts: [{ label, score: Number(score.toFixed(3)) }]
        });
      }
      invalidatePolishedSentence();
      lastStaticConfirmed.label = null;
      lastStaticConfirmed.at = 0;

      lastConfirmed = { id: tokenId, kind: 'letter', text: label, label: `Letra ${label}` };
      renderSentence();
      lastDetectEl.textContent = `Última letra: Letra ${label} · Confianza: ${pct}%`;
      sentNote.textContent = replaceBase
        ? `Letra ${label} confirmada (reemplazó postura base previa). Sigue deletreando.`
        : 'Letra con trazo confirmada. Sigue deletreando, pulsa “Espacio” o “Enviar y leer al funcionario”.';
      sentNote.hidden = false;
      updateHud({ top2Text: formatTop2Text(label, score) }, now);
      scheduleAutoPolish('spell');

      latestDescriptorSnapshot = Object.freeze({
        level: visionEngine ? visionEngine.level : 2,
        source: 'alphabet_trajectory_gru',
        gestureId: tokenId,
        confidence: score,
        timestamp: now
      });

      resetDynamicCandidate();
      resetSpellCandidate();
      spellTrackBuffer.length = 0;
      dynamicSeqBuffer.length = 0;
      recentStaticHistory.length = 0;
      resetTrajectory();
      setProgress(0);
      if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
    }

    function resolveDynamicPostureEmission(probs, labels, motion, postures, evalNow, isKinematicV2 = false) {
      const probMap = Object.create(null);
      let bestIdx = 0;
      let bestProb = -1;
      for (let i = 0; i < probs.length; i += 1) {
        const lbl = i < labels.length ? labels[i] : TRAJ_STATIC_LABEL;
        probMap[lbl] = probs[i];
        if (probs[i] > bestProb) {
          bestProb = probs[i];
          bestIdx = i;
        }
      }
      const label = bestIdx < labels.length ? labels[bestIdx] : TRAJ_STATIC_LABEL;
      const pJ = probMap.J || 0;
      const pZ = probMap.Z || 0;
      const pEnie = probMap['Ñ'] || 0;
      const pStatic = probMap[TRAJ_STATIC_LABEL] || 0;

      const freshStatic = recentStaticHistory.filter((item) => item && evalNow - item.at <= STATIC_HISTORY_MAX_MS);
      const latestStatic = freshStatic.length > 0 ? freshStatic[freshStatic.length - 1] : null;
      const hasStaticCandidate = (targetSet, minTopScore = 0.20) => freshStatic.some((entry) => {
        if (entry.top1 && targetSet.has(entry.top1) && entry.top1Prob >= 0.45) return true;
        return Array.isArray(entry.top3) && entry.top3.some((c) => c && targetSet.has(c.label) && c.score >= minTopScore);
      });

      let matchedDyn = null;
      const lastPalmNow = trajHistory.length ? (trajHistory[trajHistory.length - 1].palm || 0.08) : 0.08;
      const alphaLabels =
        tfModels &&
        tfModels.alphabet &&
        tfModels.alphabet.metadata
          ? getMetaLabels(tfModels.alphabet.metadata)
          : [];
      const staticHasFullAlphabet = alphaLabels.length >= 15;

      const activeIncompatible =
        latestStatic &&
        evalNow - latestStatic.at <= 500 &&
        (staticHasFullAlphabet || latestStatic.refinedByGeom) &&
        ENIE_INCOMPATIBLE_LABELS.has(latestStatic.top1) &&
        latestStatic.top1Prob >= 0.48;
      const foldedNMPosture = Boolean(postures && postures.enieFoldedPosture);
      const compatibleEnieHistory = Boolean(
        (postures && postures.lspNDownPosture) ||
        hasStaticCandidate(ENIE_COMPATIBLE_LABELS, 0.22) ||
        (lastStaticConfirmed.label === 'N' && evalNow - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS)
      );
      const eniePostureOk = foldedNMPosture && compatibleEnieHistory && !(postures && postures.lspMDownPosture) &&
        !isWristSteady(spellTrackBuffer, 4) && !activeIncompatible;
      const enieGruStrong = motion.enieMotionOk && motion.reversals >= 2 &&
        motion.spanX >= 0.24 * lastPalmNow && pEnie >= ENIE_GRU_MIN_CONF;
      const enieHybridConsensus = motion.enieMotionOk && pEnie >= 0.52 && motion.spanX >= 0.28 * lastPalmNow && motion.reversals >= 3;

      if (isKinematicV2) {
        const enieV2ContextOk = Boolean(
          (postures &&
            (postures.handPointingDown ||
              postures.enieFoldedPosture ||
              postures.lspNDownPosture)) ||
          hasStaticCandidate(new Set(['N', 'M', 'P']), 0.25) ||
          ((lastStaticConfirmed.label === 'N' || lastStaticConfirmed.label === 'M') &&
            lastStaticConfirmed.at > 0 &&
            evalNow - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS)
        );
        if (
          pEnie >= VISION_CONFIG.kinematicEnieThreshold &&
          pStatic < VISION_CONFIG.kinematicStaticCeiling &&
          !(postures && postures.pinkyExt) &&
          !activeIncompatible &&
          !isWristSteady(spellTrackBuffer, 4) &&
          motion.spanX >= VISION_CONFIG.kinematicEnieMinSpanRatio * lastPalmNow &&
          (motion.reversals || 0) >= 1 &&
          enieV2ContextOk
        ) {
          matchedDyn = {
            label: 'Ñ',
            score: Math.min(0.99, pEnie),
            rawProb: Math.max(bestProb, pEnie),
            streakReq: pEnie >= VISION_CONFIG.kinematicEnieInstantThreshold ? 1 : 2
          };
        }
      } else if (eniePostureOk && pStatic < 0.75 && (enieGruStrong || enieHybridConsensus)) {
        const enieScore = Math.min(0.99, Math.max(pEnie, enieGruStrong ? ENIE_GRU_MIN_CONF : 0.72));
        matchedDyn = {
          label: 'Ñ',
          score: enieScore,
          rawProb: Math.max(bestProb, pEnie),
          streakReq: ENIE_STREAK_REQUIRED
        };
      }

      if (!matchedDyn && postures) {
        const zActiveIncompatible = Boolean(
          latestStatic &&
          evalNow - latestStatic.at <= 500 &&
          (staticHasFullAlphabet || latestStatic.refinedByGeom) &&
          Z_INCOMPATIBLE_LABELS.has(latestStatic.top1) &&
          latestStatic.top1Prob >= 0.45
        );
        const zIndexPosture = Boolean(
          postures.indexExt &&
          !postures.middleExt &&
          !postures.ringExt &&
          !postures.pinkyExt &&
          !postures.pointingDownIndex &&
          !postures.thumbAbductedL &&
          !postures.indexLateral
        );
        const zPostureOk = Boolean(zIndexPosture && !postures.pinkyExt && !zActiveIncompatible);
        const zGruStrong = pZ >= 0.72 && motion.zSpanX >= 0.28 * lastPalmNow && motion.zSpanY >= 0.20 * lastPalmNow;
        const zHybridConsensus =
          motion.zMotionOk &&
          pStatic < 0.85 &&
          (pZ >= 0.18 || (motion.zSpanX >= 0.38 * lastPalmNow && motion.zSpanY >= 0.26 * lastPalmNow));
        if (isKinematicV2) {
          const zV2MotionOk =
            pZ >= 0.72 &&
            pStatic < 0.30 &&
            zPostureOk &&
            motion.zSpanX >= VISION_CONFIG.kinematicZMinSpanXRatio * lastPalmNow &&
            motion.zSpanY >= VISION_CONFIG.kinematicZMinSpanYRatio * lastPalmNow &&
            (motion.zMotionOk || (motion.reversals || 0) >= 2);
          if (zV2MotionOk || (zPostureOk && zHybridConsensus)) {
            matchedDyn = {
              label: 'Z',
              score: Math.min(0.99, Math.max(pZ, 0.74)),
              rawProb: Math.max(bestProb, pZ),
              streakReq: motion.zMotionOk ? 1 : 2
            };
          }
        } else if (zPostureOk && (zGruStrong || zHybridConsensus)) {
          const zScore = Math.max(pZ, zGruStrong ? 0.72 : 0.74);
          matchedDyn = {
            label: 'Z',
            score: zScore,
            rawProb: Math.max(bestProb, pZ),
            streakReq: motion.zMotionOk ? 1 : ZJ_STREAK_REQUIRED
          };
        }
      }

      if (!matchedDyn && postures) {
        const jActiveIncompatible = Boolean(
          latestStatic &&
          evalNow - latestStatic.at <= 500 &&
          (staticHasFullAlphabet || latestStatic.refinedByGeom) &&
          J_INCOMPATIBLE_LABELS.has(latestStatic.top1) &&
          latestStatic.top1Prob >= 0.48
        );
        const jPostureOk = Boolean(
          !postures.indexExt &&
          !postures.lspUHornsPosture &&
          !postures.yThumbPinkyPosture &&
          !jActiveIncompatible &&
          (postures.pinkyOnlyExtended ||
            (hasStaticCandidate(new Set(['I']), 0.30) && !postures.middleExt && !postures.ringExt) ||
            (lastStaticConfirmed.label === 'I' && evalNow - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS))
        );
        const jMotionOk = motion.dropY >= 0.32 * lastPalmNow && Math.abs(motion.hookDx) >= 0.18 * lastPalmNow;
        const jGruStrong = pJ >= ZJ_GRU_MIN_CONF && jMotionOk;
        const jHybridConsensus = motion.jMotionOk && pJ >= 0.30 && jMotionOk;
        if (isKinematicV2) {
          if ((pJ >= 0.72 && pStatic < 0.30 && jPostureOk && motion.dropY >= 0.18 * lastPalmNow) || (jPostureOk && pStatic < 0.70 && jHybridConsensus)) {
            matchedDyn = {
              label: 'J',
              score: Math.min(0.99, Math.max(pJ, ZJ_GRU_MIN_CONF)),
              rawProb: Math.max(bestProb, pJ),
              streakReq: pJ >= 0.86 ? 1 : 2
            };
          }
        } else if (jPostureOk && pStatic < 0.70 && (jGruStrong || jHybridConsensus)) {
          const jScore = Math.max(pJ, jGruStrong ? ZJ_GRU_MIN_CONF : 0.72);
          matchedDyn = {
            label: 'J',
            score: jScore,
            rawProb: Math.max(bestProb, pJ),
            streakReq: ZJ_STREAK_REQUIRED
          };
        }
      }

      if (matchedDyn) {
        if (trajStreak.label === matchedDyn.label) {
          trajStreak.count += 1;
        } else {
          trajStreak.label = matchedDyn.label;
          trajStreak.count = 1;
        }
        if (trajStreak.count >= matchedDyn.streakReq) {
          return {
            emit: true,
            label: matchedDyn.label,
            score: matchedDyn.score,
            rawLabel: matchedDyn.label,
            rawProb: matchedDyn.rawProb
          };
        }
        return {
          emit: false,
          label: matchedDyn.label,
          score: matchedDyn.rawProb,
          rawLabel: label,
          rawProb: bestProb
        };
      }

      trajStreak.label = null;
      trajStreak.count = 0;
      return { emit: false, label, score: bestProb, rawLabel: label, rawProb: bestProb };
    }

    function evaluateTrajectoryGru(postures, now = performance.now()) {
      const entry = tfModels && tfModels.trajectory;
      if (!entry || !entry.model || !window.tf || isTrajectoryInferring) return;

      const meta = entry.metadata || {};
      const spec = resolveTrajectorySpec(meta);
      const labels = getMetaLabels(meta);
      const isKinematicV2 = spec.featureMode === 'kinematic_18d';
      let flat = null;
      if (isKinematicV2) {
        flat = extractKinematic18dSequence(trajHistory, spec.seqLen, now, meta.scalerMean, meta.scalerStd);
        if (!flat) return;
      } else {
        const resampled = resampleTrajectorySequence(trajHistory, spec.seqLen, now, { dzDamping: 0.35 });
        if (!resampled || resampled.length < spec.seqLen) return;
        flat = standardizeTrajectorySequence(resampled, meta.scalerMean, meta.scalerStd);
      }

      const tokenAtCall = sessionToken;
      const epochAtCall = trajEpoch;
      const postureSnapshot = postures ? { ...postures } : null;
      isTrajectoryInferring = true;

      let outTensor = null;
      try {
        outTensor = window.tf.tidy(() => {
          const input = window.tf.tensor3d(flat, [1, spec.seqLen, spec.numFeatures], 'float32');
          const out = entry.model.predict(input);
          return Array.isArray(out) ? out[0] : out;
        });
      } catch (err) {
        isTrajectoryInferring = false;
        console.warn('[Cámara IA · Trayectorias]', err);
        return;
      }

      outTensor
        .data()
        .then((probs) => {
          if (tokenAtCall !== sessionToken || epochAtCall !== trajEpoch || !running) return;
          const evalNow = performance.now();
          const motion = analyzeTrajectoryMotion(trajHistory, evalNow);
          const decision = resolveDynamicPostureEmission(probs, labels, motion, postureSnapshot || {}, evalNow, isKinematicV2);

          trajectoryState.label = decision.rawLabel;
          trajectoryState.prob = decision.rawProb;
          trajectoryState.at = evalNow;

          if (decision.emit && evalNow - lastDynamicEmitAt >= DYNAMIC_EMIT_LOCK_MS) {
            emitDynamicLetter(decision.label, decision.score, evalNow);
          }
        })
        .catch((err) => {
          console.warn('[Cámara IA · Trayectorias]', err);
        })
        .finally(() => {
          isTrajectoryInferring = false;
          if (outTensor && typeof outTensor.dispose === 'function') {
            outTensor.dispose();
          }
        });
    }

    function evaluateStaticAlphabetTf(pts, quickSteady, now, singleHandCtx, aspect = 4 / 3) {
      const alphaEntry = tfModels && tfModels.alphabet;
      if (!alphaEntry || !alphaEntry.model || !window.tf || !singleHandCtx || isAlphabetInferring) return;

      const meta = alphaEntry.metadata || {};
      const threshold = typeof meta.confidenceThreshold === 'number' ? meta.confidenceThreshold : 0.70;
      const labels = getMetaLabels(meta);
      const expectedDim = resolveStaticFeatureCount(meta);
      const featureAspect = (video.videoWidth || 16) / (video.videoHeight || 9);
      const featureLandmarks = meta.coordSpace === '2d_image' && expectedDim === HAND_FEATURES_16
        ? singleHandCtx.primaryHand.map((p) => ({ x: p.x * featureAspect, y: p.y, z: 0 }))
        : singleHandCtx.worldFor90;
      let rawFeatures;
      if (expectedDim === HAND_FEATURES_96) {
        rawFeatures = extractHand96Features(singleHandCtx.worldFor90);
      } else if (expectedDim === HAND_FEATURES_16) {
        rawFeatures = extractHand16Angles(featureLandmarks, singleHandCtx.rawMpSide);
      } else {
        rawFeatures = extractHand90Features(singleHandCtx.worldFor90, singleHandCtx.rawMpSide);
      }

      const modelInputs = alphaEntry.model && alphaEntry.model.inputs;
      const modelInputShape = Array.isArray(modelInputs) && modelInputs[0] && Array.isArray(modelInputs[0].shape)
        ? modelInputs[0].shape
        : null;
      const modelExpectedDim = modelInputShape ? modelInputShape[modelInputShape.length - 1] : expectedDim;
      if (rawFeatures.length !== expectedDim || (typeof modelExpectedDim === 'number' && modelExpectedDim > 0 && modelExpectedDim !== rawFeatures.length)) {
        return;
      }

      const features = standardizeFeatures(rawFeatures, meta.scalerMean, meta.scalerStd);
      const tokenAtCall = sessionToken;
      const epochAtCall = trajEpoch;
      const spellTrackSnapshot = spellTrackBuffer.slice(-5);
      const ptsSnapshot = Array.isArray(pts) ? pts.map((p) => ({ x: p.x, y: p.y, z: p.z })) : null;
      const posturesSnapshot = singleHandCtx.curPostures || detectCanonicalHandPostures(ptsSnapshot);
      const isHand96dModel = meta.featureMode === 'hand_96d' || expectedDim === HAND_FEATURES_96;
      const geometricId = isHand96dModel
        ? null
        : classifyHand(
          singleHandCtx.primaryHand,
          aspect,
          singleHandCtx.worldFor90,
          { handedness: singleHandCtx.rawMpSide }
        ).id;
      const steadyAtCall = Boolean(quickSteady);
      isAlphabetInferring = true;

      let inputTensor = null;
      let outTensor = null;
      try {
        inputTensor = window.tf.tensor2d(features, [1, rawFeatures.length], 'float32');
        outTensor = runTfModelSync(alphaEntry, inputTensor);
      } catch (err) {
        isAlphabetInferring = false;
        console.warn('[Cámara IA · Alfabeto Estático]', err);
        return;
      } finally {
        if (inputTensor && typeof inputTensor.dispose === 'function') {
          inputTensor.dispose();
        }
      }

      if (!outTensor || typeof outTensor.data !== 'function') {
        isAlphabetInferring = false;
        return;
      }

      outTensor
        .data()
        .then((probs) => {
          if (
            tokenAtCall !== sessionToken || epochAtCall !== trajEpoch || !running ||
            (dynCandidate.streak > 0 && !steadyAtCall)
          ) return;
          const evalNow = performance.now();
          const isHand96d = meta.featureMode === 'hand_96d';
          let effectiveProbs = probs;
          if (isHand96d) {
            const calibrated = applyTemperatureScaling(
              probs,
              typeof meta.temperature === 'number' ? meta.temperature : 1.0
            );
            if (!staticProbEma || staticProbEma.length !== calibrated.length) {
              staticProbEma = new Float32Array(calibrated);
            } else {
              const emaAlpha = VISION_CONFIG.staticEmaAlpha;
              const emaPrev = 1 - emaAlpha;
              for (let i = 0; i < calibrated.length; i += 1) {
                staticProbEma[i] = emaPrev * staticProbEma[i] + emaAlpha * calibrated[i];
              }
            }
            effectiveProbs = staticProbEma;
          }

          const ranked = [];
          for (let i = 0; i < effectiveProbs.length; i += 1) {
            ranked.push({ label: i < labels.length ? labels[i] : '', score: effectiveProbs[i] });
          }
          ranked.sort((a, b) => b.score - a.score);
          const top3 = ranked.slice(0, 3);
          const refined = refineStatic3DLabel(top3, ptsSnapshot, posturesSnapshot, {
            knownLabels: labels,
            geometricId,
            featureMode: meta.featureMode
          });

          const rawLabel = ptsSnapshot ? (refined ? refined.label : '') : (top3[0] ? top3[0].label : '');
          const bestProb = ptsSnapshot ? (refined ? refined.score : 0) : (top3[0] ? top3[0].score : 0);
          const secondCandidate =
            top3.find((c) => c && c.label && c.label !== rawLabel && (isHand96d || c.label !== 'U')) || top3[1];
          const secondLabelRaw = rawLabel && secondCandidate ? secondCandidate.label : '';
          const secondProb = rawLabel && secondCandidate ? secondCandidate.score : 0;

          if (rawLabel) {
            recentStaticHistory.push({
              at: evalNow,
              top1: rawLabel,
              top1Prob: bestProb,
              top3,
              postures: posturesSnapshot,
              refinedByGeom: Boolean(refined && refined.refined)
            });
          }
          while (
            recentStaticHistory.length > 0 &&
            (evalNow - recentStaticHistory[0].at > STATIC_HISTORY_MAX_MS || recentStaticHistory.length > 24)
          ) {
            recentStaticHistory.shift();
          }

          const staticSteady = (
            isWristSteady(spellTrackBuffer, 5) && isHandSettled(spellTrackBuffer) &&
            isWristSteady(spellTrackSnapshot, 5) && isHandSettled(spellTrackSnapshot)
          ) || false;
          const staticAllowed = staticSteady && evalNow - lastDynamicEmitAt >= DYNAMIC_EMIT_LOCK_MS;

          let resolvedLabel = null;
          let resolvedScore = 0;
          if (staticAllowed && rawLabel && bestProb >= threshold) {
            if (rawLabel === STATIC_SPACE_LABEL) {
              const canInsertSpace =
                sentenceTokens.length > 0 && sentenceTokens[sentenceTokens.length - 1].kind !== 'space';
              if (canInsertSpace) {
                resolvedLabel = SPACE_TOKEN_LABEL;
                resolvedScore = bestProb;
              }
            } else {
              resolvedLabel = rawLabel;
              resolvedScore = bestProb;
            }
          }

          if (rawLabel && (steadyAtCall || bestProb >= threshold)) {
            updateHud(
              {
                top2Text: formatTop2Text(
                  displaySpellLabel(rawLabel),
                  bestProb,
                  displaySpellLabel(secondLabelRaw),
                  secondProb
                )
              },
              evalNow
            );
          }

          latestDescriptorSnapshot = Object.freeze({
            level: visionEngine ? visionEngine.level : 2,
            source: 'alphabet_estatico_lsp',
            gestureId: resolvedLabel ? `spell:${resolvedLabel}` : null,
            trajectory: trajectoryState.label,
            confidence: resolvedScore || bestProb,
            timestamp: evalNow
          });

          const spellAlts = [];
          if (rawLabel && rawLabel !== STATIC_SPACE_LABEL) {
            spellAlts.push({ label: rawLabel, score: Number(bestProb.toFixed(3)) });
          }
          top3.forEach((cand) => {
            if (
              cand &&
              cand.label &&
              cand.label !== STATIC_SPACE_LABEL &&
              cand.label !== rawLabel &&
              (isHand96d || cand.label !== 'U') &&
              cand.score >= 0.05 &&
              spellAlts.length < 3
            ) {
              spellAlts.push({ label: cand.label, score: Number(cand.score.toFixed(3)) });
            }
          });
          if (staticSteady && resolvedLabel) {
            unstableSteadyFrames = 0;
            alphaVoteBuffer.push({ label: resolvedLabel, score: resolvedScore, alts: spellAlts });
            if (alphaVoteBuffer.length > (isHand96d ? 3 : 4)) alphaVoteBuffer.shift();
            const matchingVotes = alphaVoteBuffer.filter((vote) => vote.label === resolvedLabel);
            if (matchingVotes.length >= (isHand96d ? 2 : 3)) {
              const averageScore = matchingVotes.reduce((sum, vote) => sum + vote.score, 0) / matchingVotes.length;
              feedSpellLetter(resolvedLabel, averageScore, evalNow, matchingVotes[matchingVotes.length - 1].alts);
            }
          } else if (staticSteady) {
            unstableSteadyFrames = 0;
            alphaVoteBuffer.length = 0;
            staticProbEma = null;
            feedSpellLetter(null, 0, evalNow);
          } else {
            unstableSteadyFrames += 1;
            alphaVoteBuffer.length = 0;
            if (unstableSteadyFrames >= VISION_CONFIG.unstableResetFrames) {
              staticProbEma = null;
            }
            if (spellCandidate.label) {
              resetSpellCandidate();
              setProgress(0);
              if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
            }
          }
        })
        .catch((err) => {
          console.warn('[Cámara IA · Alfabeto Estático]', err);
        })
        .finally(() => {
          isAlphabetInferring = false;
          if (outTensor && typeof outTensor.dispose === 'function') {
            outTensor.dispose();
          }
        });
    }

    /* ---------- Procesamiento de resultados MediaPipe (helpers desacoplados) ---------- */
    function handleNoHandsFrame(poseForFrame, aspect, now) {
      const withinGrace =
        lastHandSeenAt > 0 &&
        (now - lastHandSeenAt) <= VISION_CONFIG.handDropoutGraceMs &&
        handDropoutFrames < VISION_CONFIG.handDropoutGraceFrames;

      if (withinGrace) {
        handDropoutFrames += 1;
        const bioNoHands = analyzeBiomechanics(poseForFrame, [], true, aspect);
        drawUpperBodySkeleton(poseForFrame, bioNoHands.framing);
        updateHud(
          {
            framingText: bioNoHands.framingLabel,
            framingTone: bioNoHands.framingTone,
            activityText: 'En reposo',
            activityTone: 'idle'
          },
          now
        );
        drawMotionTrail();
        ctx.save();
        ctx.globalAlpha = 0.72;
        ['Right', 'Left'].forEach((side) => {
          const cachedLm = smoothedHandSlots[side];
          if (cachedLm) {
            const palm = computePalmOrientation3D(
              cachedLm.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect })),
              side
            );
            drawHandEnhanced(cachedLm, side, palm);
          }
        });
        ctx.restore();
        return;
      }

      handDropoutFrames += 1;
      alphaVoteBuffer.length = 0;
      staticProbEma = null;
      unstableSteadyFrames = 0;
      resetHandFilter('Left');
      resetHandFilter('Right');
      resetWorldFilter('Left');
      resetWorldFilter('Right');
      resetPrimaryWorldFilter();
      const bioNoHands = analyzeBiomechanics(poseForFrame, [], true, aspect);
      drawUpperBodySkeleton(poseForFrame, bioNoHands.framing);
      updateHud(
        {
          framingText: bioNoHands.framingLabel,
          framingTone: bioNoHands.framingTone,
          activityText: 'En reposo',
          activityTone: 'idle',
          top2Text: 'Enfoque: esperando seña…'
        },
        now
      );

      smoothedHandSlots.Left = null;
      smoothedHandSlots.Right = null;
      if (lastStaticConfirmed.label) delete lastAddedAt[`spell:${lastStaticConfirmed.label}`];
      lastStaticConfirmed.label = null;
      lastStaticConfirmed.at = 0;
      smoothedWorldSlots.Left = null;
      smoothedWorldSlots.Right = null;
      resetPoseFilter();
      trailPoints.length = 0;
      wristMacroBuffer.length = 0;
      motionBuffer.length = 0;
      voteBuffer.length = 0;
      dynamicSeqBuffer.length = 0;
      spellTrackBuffer.length = 0;
      resetDynamicCandidate();
      resetSpellCandidate();
      resetTrajectory();
      prevPalmOrientation = null;
      feedGesture(null, 0, now);

      if (sentenceTokens.length > 0) {
        const hasSpelledLetters = sentenceTokens.some((t) => t.kind === 'letter' || t.kind === 'space');
        if (hasSpelledLetters) {
          handsDownSince = null;
          sentNote.textContent = 'Pausa en deletreo: tus letras se conservan. Usa “Espacio” o “Enviar y leer al funcionario” cuando termines.';
          sentNote.hidden = false;
        } else {
          if (handsDownSince === null) handsDownSince = now;
          const elapsed = now - handsDownSince;
          const remainingSec = Math.max(1, Math.ceil((AUTO_SEND_PAUSE_MS - elapsed) / 1000));
          sentNote.textContent = `Enviando en ${remainingSec} s… Levanta la mano para continuar o pulsa “Enviar y leer al funcionario”.`;
          sentNote.hidden = false;
          if (elapsed >= AUTO_SEND_PAUSE_MS) {
            sendSentence({ auto: true });
          }
        }
      }
    }

    function buildSmoothedHandEntries(rawLandmarks, allHandedness, allWorldLandmarks, poseForFrame, now) {
      const assigned = assignAnatomicalHands(rawLandmarks, allHandedness, poseForFrame);
      smoothedHandSlots.Left = assigned.Left
        ? smoothLandmarksOneEuro(handOneEuroFilters.Left, assigned.Left, now)
        : (resetHandFilter('Left'), null);
      smoothedHandSlots.Right = assigned.Right
        ? smoothLandmarksOneEuro(handOneEuroFilters.Right, assigned.Right, now)
        : (resetHandFilter('Right'), null);

      const rawMpPrimarySide = rawLandmarks.length === 1
        ? normalizeHandedness(allHandedness[0] && allHandedness[0][0])
        : null;

      let smoothedPrimaryWorld = null;
      if (rawLandmarks.length === 1) {
        if (Array.isArray(allWorldLandmarks[0]) && allWorldLandmarks[0].length >= 21) {
          smoothedPrimaryWorld = smoothLandmarksOneEuro(primaryWorldFilter, allWorldLandmarks[0], now);
          const otherSide = rawMpPrimarySide === 'Right' ? 'Left' : 'Right';
          smoothedWorldSlots[rawMpPrimarySide] = smoothedPrimaryWorld;
          smoothedWorldSlots[otherSide] = null;
          resetWorldFilter(otherSide);
        } else {
          smoothedWorldSlots.Left = null;
          smoothedWorldSlots.Right = null;
        }
      } else {
        resetPrimaryWorldFilter();
        smoothedWorldSlots.Left = null;
        smoothedWorldSlots.Right = null;
        resetWorldFilter('Left');
        resetWorldFilter('Right');
      }

      const handEntries = [];
      ['Right', 'Left'].forEach((side) => {
        if (smoothedHandSlots[side]) {
          const defaultRawSide = side === 'Left' ? 'Right' : 'Left';
          handEntries.push({
            side,
            landmarks: smoothedHandSlots[side],
            rawMpSide: rawLandmarks.length === 1 && rawMpPrimarySide ? rawMpPrimarySide : defaultRawSide,
            worldLandmarks: rawLandmarks.length === 1 ? smoothedPrimaryWorld : null
          });
        }
      });

      if (!handEntries.length) {
        rawLandmarks.forEach((lm, idx) => {
          const rawMpSide = normalizeHandedness(allHandedness[idx] && allHandedness[idx][0]);
          const side = rawMpSide === 'Left' ? 'Right' : 'Left';
          const landmarks = smoothLandmarksOneEuro(handOneEuroFilters[side], lm, now);
          smoothedHandSlots[side] = landmarks;
          handEntries.push({
            side,
            landmarks,
            rawMpSide,
            worldLandmarks: rawLandmarks.length === 1 ? smoothedPrimaryWorld : null
          });
        });
      }
      return handEntries;
    }

    function renderVisionOverlay(handEntries, poseForFrame, bio, aspect, now) {
      pushTrailPoint(handEntries[0].landmarks, now);
      drawUpperBodySkeleton(poseForFrame, bio.framing, handEntries);
      drawMotionTrail();

      handEntries.forEach(({ side, landmarks }) => {
        const palm = computePalmOrientation3D(
          landmarks.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect })),
          side
        );
        drawHandEnhanced(landmarks, side, palm);
      });
    }

    function runNeuralVisionFlow(activeTf, handEntries, allWorldLandmarks, poseForFrame, quickSteady, bio, aspect, now) {
      tfModels = activeTf;

      if (bio.activity === 'reposo') {
        resetDynamicCandidate();
        resetSpellCandidate();
        resetTrajectory();
        setProgress(0);
        if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
        updateHud(
          {
            framingText: bio.framingLabel,
            framingTone: bio.framingTone,
            activityText: 'En reposo',
            activityTone: 'idle',
            top2Text: 'Enfoque: manos en reposo'
          },
          now
        );
        return;
      }

      let spellingSessionActive = false;
      let singleHandCtx = null;
      let wideArmMotion = false;
      if (handEntries.length >= 2) {
        alphaVoteBuffer.length = 0;
      staticProbEma = null;
        lastLetterConfirmedAt = 0;
        wristMacroBuffer.length = 0;
        recentStaticHistory.length = 0;
        resetTrajectory();
        if (spellCandidate.label || spellTrackBuffer.length > 0) {
          resetSpellCandidate();
          spellTrackBuffer.length = 0;
        }
      } else {
        const primaryEntry = handEntries[0];
        const h0 = primaryEntry.landmarks;
        const rawMpSide = primaryEntry.rawMpSide;
        const worldFor90 =
          primaryEntry.worldLandmarks ||
          smoothedWorldSlots[rawMpSide] ||
          h0.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect }));
        const pts3d = canonicalizeHand3D(worldFor90, rawMpSide);
        const curPostures = detectCanonicalHandPostures(pts3d);
        singleHandCtx = { primaryHand: h0, rawMpSide, worldFor90, pts3d, curPostures };

        const palmSize0 = Math.hypot((h0[9].x - h0[0].x) * aspect, h0[9].y - h0[0].y) || 0.1;
        if (wristMacroBuffer.length >= MAX_WRIST_MACRO) wristMacroBuffer.shift();
        wristMacroBuffer.push({
          x: h0[0].x,
          y: h0[0].y,
          palmSize: palmSize0,
          elbowDeg: bio.rightElbowDeg !== null ? bio.rightElbowDeg : bio.leftElbowDeg
        });
        wideArmMotion = detectWideArmMotion(wristMacroBuffer);
        const enieBaseContext = Boolean(
          curPostures.handPointingDown ||
          curPostures.lspNDownPosture ||
          curPostures.enieFoldedPosture ||
          recentStaticHistory.some((entry) => {
            if (!entry || now - entry.at > STATIC_HISTORY_MAX_MS) return false;
            if ((entry.top1 === 'N' || entry.top1 === 'M' || entry.top1 === 'P') && entry.top1Prob >= 0.45) return true;
            return Array.isArray(entry.top3) && entry.top3.some(
              (c) => c && (c.label === 'N' || c.label === 'M' || c.label === 'P') && c.score >= 0.25
            );
          }) ||
          ((lastStaticConfirmed.label === 'N' || lastStaticConfirmed.label === 'M') &&
            lastStaticConfirmed.at > 0 &&
            now - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS)
        );
        const tracingDynamicLetter = Boolean(
          (!quickSteady &&
            (curPostures.pinkyOnlyExtended ||
              (curPostures.indexExt && !curPostures.middleExt && !curPostures.ringExt && !curPostures.pinkyExt))) ||
          enieBaseContext ||
          (lastStaticConfirmed.at > 0 &&
            now - lastStaticConfirmed.at <= DYNAMIC_REPLACE_WINDOW_MS &&
            !quickSteady &&
            (lastStaticConfirmed.label === 'I' ||
              lastStaticConfirmed.label === 'D' ||
              lastStaticConfirmed.label === 'N' ||
              lastStaticConfirmed.label === 'M'))
        );
        if (wideArmMotion && !tracingDynamicLetter) lastLetterConfirmedAt = 0;
        const recentSpell = lastLetterConfirmedAt > 0 && now - lastLetterConfirmedAt <= SPELL_SESSION_HOLD_MS;
        const stableSpellCandidate = Boolean(
          spellCandidate.label &&
          spellCandidate.since > 0 &&
          now - spellCandidate.since >= SPELL_CANDIDATE_PAUSE_WORDS_MS &&
          (bio.activity === 'estatico' || quickSteady)
        );
        const staticPriorityNow = quickSteady && !wideArmMotion;
        spellingSessionActive = Boolean(
          tracingDynamicLetter ||
          staticPriorityNow ||
          (!wideArmMotion && (recentSpell || stableSpellCandidate))
        );
        if (spellingSessionActive && dynCandidate.streak > 0) {
          resetDynamicCandidate();
        }
      }

      updateHud(
        {
          framingText: bio.framingLabel,
          framingTone: bio.framingTone,
          activityText: spellingSessionActive ? 'Deletreo activo' : 'Escuchando seña',
          activityTone: spellingSessionActive ? 'spell' : 'active'
        },
        now
      );

      const smoothedResults = {
        landmarks: handEntries.map((entry) => entry.landmarks),
        handedness: handEntries.map((entry) => [
          { categoryName: entry.side === 'Left' ? 'Right' : 'Left', score: 0.92 }
        ])
      };

      evaluateDynamicWordsTf(smoothedResults, now, handEntries.length, bio, {
        pauseWordDispatch: spellingSessionActive && handEntries.length === 1,
        wideArmMotion
      });

      if (handEntries.length === 1 && singleHandCtx && dynCandidate.streak === 0 && (activeTf.alphabet || activeTf.trajectory)) {
        const { primaryHand, rawMpSide, worldFor90, pts3d, curPostures } = singleHandCtx;
        if (activeTf.trajectory) {
          const normalObj = pts3d ? computePalmNormalUnit(pts3d) : { x: 0, y: 0, z: 1 };
          pushTrajectoryFrame(primaryHand, rawMpSide, aspect, [normalObj.x, normalObj.y, normalObj.z], now, worldFor90);
          if (COMPUTE_PROFILE.trajEvalStride <= 1 || (++trajEvalStrideCounter % COMPUTE_PROFILE.trajEvalStride === 0)) {
            evaluateTrajectoryGru(curPostures, now);
          }
        }
        if (activeTf.alphabet) {
          evaluateStaticAlphabetTf(pts3d, quickSteady, now, singleHandCtx, aspect);
        }
      }

      if (!(handEntries.length === 1 && spellingSessionActive)) {
        evaluateComplementaryLspGestures(handEntries, allWorldLandmarks, poseForFrame, bio, aspect, now, {
          spellingSessionActive,
          dynActive: dynCandidate.streak > 0 || isDynamicInferring
        });
      }
    }

    function runGeometricFallbackFlow(handEntries, allWorldLandmarks, allHandedness, poseForFrame, bio, aspect, now) {
      const handsForFrame = handEntries.map((entry) => entry.landmarks);
      const spatial = computeSpatialContext(handsForFrame[0], allWorldLandmarks[0] || null, poseForFrame, handsForFrame);
      const nonManual = analyzeNonManualExpressions(latestFaceBlendshapes, latestFaceLandmarks);

      pushMotionFrame(handsForFrame[0], allWorldLandmarks[0] || null, spatial, aspect, now);
      const trajectory = analyzeTrajectory3D(motionBuffer);

      const classifiedHands = handEntries.map((entry, idx) => {
        const worldPts = allWorldLandmarks[idx] || null;
        const handedEntry = allHandedness[idx] && allHandedness[idx][0];
        const score = handedEntry && typeof handedEntry.score === 'number' ? handedEntry.score : 0.9;
        const palm = computePalmOrientation3D(
          worldPts || entry.landmarks.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect })),
          entry.rawMpSide
        );
        const { id: staticId } = classifyHand(entry.landmarks, aspect, worldPts, {
          handedness: entry.rawMpSide,
          palmOrientation: palm
        });
        return { id: staticId, score, palm };
      });

      const resolved = resolveMultiHandGesture(classifiedHands, detection.id, { spatial, nonManual, trajectory });
      const primaryPalm = (classifiedHands[0] && classifiedHands[0].palm) || null;
      const palmOrientation = primaryPalm ? primaryPalm.orientation : 'frente';
      const palmChanged = prevPalmOrientation && prevPalmOrientation !== palmOrientation;
      const palmText = palmChanged
        ? `${PALM_LABEL[prevPalmOrientation] || prevPalmOrientation}→${PALM_LABEL[palmOrientation] || palmOrientation}`
        : PALM_LABEL[palmOrientation] || 'Frente';
      if (!prevPalmOrientation || trajectory.type === 'quieto') {
        prevPalmOrientation = palmOrientation;
      }

      const frameMeta = {
        level: visionEngine ? visionEngine.level : 2,
        palm: primaryPalm,
        palmText,
        spatial,
        nonManual,
        trajectory
      };

      if (voteBuffer.length >= VOTE_WINDOW) voteBuffer.shift();
      voteBuffer.push(resolved ? { id: resolved.id, score: resolved.score } : { id: null, score: 0 });
      const smoothed = majorityVoteGesture(voteBuffer);

      const fallbackGesture = smoothed.id && GESTURE_BY_ID[smoothed.id];
      updateHud(
        {
          framingText: bio.framingLabel,
          framingTone: bio.framingTone,
          activityText: fallbackGesture ? (fallbackGesture.kind === 'letter' ? 'Leyendo letra' : 'Escuchando seña') : 'En reposo',
          activityTone: fallbackGesture ? 'active' : 'idle',
          top2Text: fallbackGesture ? formatTop2Text(fallbackGesture.label, smoothed.score || 0.9) : 'Enfoque: esperando seña…'
        },
        now
      );

      latestDescriptorSnapshot = Object.freeze({
        level: frameMeta.level,
        source: 'geometric_fallback',
        gestureId: smoothed.id,
        palm: primaryPalm,
        spatial,
        nonManual,
        trajectory,
        confidence: smoothed.score,
        timestamp: now
      });

      const fastConfirm = resolved && resolved.id === 'palma' && trajectory.type === 'oscilacion_h';
      feedGesture(smoothed.id, smoothed.score, now, { fastConfirm, meta: frameMeta });
    }

    function handleResults(results, now = performance.now()) {
      if (!running || !results) return;
      clearCanvas();
      const rawLandmarks = Array.isArray(results.landmarks) ? results.landmarks : [];
      const allWorldLandmarks = Array.isArray(results.worldLandmarks) ? results.worldLandmarks : [];
      const allHandedness = Array.isArray(results.handedness) ? results.handedness : [];
      const aspect = canvas.width / canvas.height;
      const poseForFrame = smoothedPoseLandmarks || latestPoseLandmarks;
      const filtered = filterPrimarySignerHands(rawLandmarks, allWorldLandmarks, allHandedness, poseForFrame, aspect);
      const filteredLandmarks = filtered.landmarks;
      const filteredWorlds = filtered.worldLandmarks;
      const filteredHandedness = filtered.handedness;

      updateHandsCount(filteredLandmarks.length);

      if (filteredLandmarks.length === 0) {
        handleNoHandsFrame(poseForFrame, aspect, now);
        if (filtered.bystanderDetected) {
          updateHud({ framingText: 'Solo 1 persona al frente', framingTone: 'warn' }, now);
        }
        return;
      }

      lastHandSeenAt = now;
      handDropoutFrames = 0;
      if (handsDownSince !== null) {
        handsDownSince = null;
        if (sentenceTokens.length > 0) {
          sentNote.textContent = 'Mano detectada: continuando la oración.';
          sentNote.hidden = false;
        }
      }

      const handEntries = buildSmoothedHandEntries(
        filteredLandmarks,
        filteredHandedness,
        filteredWorlds,
        poseForFrame,
        now
      );
      const handsForFrame = handEntries.map((entry) => entry.landmarks);

      if (handsForFrame.length === 1) {
        const h0 = handsForFrame[0];
        const h0Aspect = h0.map((p) => ({ x: p.x * aspect, y: p.y }));
        const palm0 = Math.hypot(h0Aspect[9].x - h0Aspect[0].x, h0Aspect[9].y - h0Aspect[0].y) || 0.1;
        if (spellTrackBuffer.length >= 6) spellTrackBuffer.shift();
        spellTrackBuffer.push({ palmSize: palm0, landmarks: h0Aspect });
      }
      const quickSteady = isWristSteady(spellTrackBuffer, 5);
      const bio = analyzeBiomechanics(poseForFrame, handsForFrame, quickSteady, aspect);
      if (filtered.bystanderDetected) {
        bio.framingLabel = 'Solo 1 persona al frente';
        bio.framingTone = 'warn';
      }

      renderVisionOverlay(handEntries, poseForFrame, bio, aspect, now);

      const activeTf = tfModels || loadedTfModels;
      if (activeTf && (activeTf.dynamic || activeTf.alphabet || activeTf.trajectory)) {
        runNeuralVisionFlow(activeTf, handEntries, filteredWorlds, poseForFrame, quickSteady, bio, aspect, now);
        return;
      }

      runGeometricFallbackFlow(handEntries, filteredWorlds, filteredHandedness, poseForFrame, bio, aspect, now);
    }

    function feedGesture(id, score, now, { fastConfirm = false, meta = null, targetMs: minConfirmMs = null } = {}) {
      if (id && id === detection.id) {
        detection.lastSeen = now;
        detection.scoreSum += score;
        detection.scoreN += 1;
        if (meta) detection.meta = meta;
      } else if (detection.id && now - detection.lastSeen < GRACE_MS) {
        // Tolera micro-cortes sin reiniciar temporizador
      } else {
        detection.id = id;
        detection.since = now;
        detection.lastSeen = now;
        detection.confirmed = false;
        detection.scoreSum = id ? score : 0;
        detection.scoreN = id ? 1 : 0;
        detection.meta = meta;
      }

      if (!detection.id) {
        setProgress(0);
        if (progressLabel) progressLabel.textContent = DEFAULT_PROGRESS_LABEL;
        return;
      }

      const activeGesture = GESTURE_BY_ID[detection.id];
      if (progressLabel && activeGesture) {
        progressLabel.textContent = `Confirmando: ${activeGesture.label}…`;
      }

      let targetMs = Number.isFinite(minConfirmMs) && minConfirmMs > 0 ? minConfirmMs : CONFIRM_MS;
      if (fastConfirm) targetMs = CONFIRM_FAST_MS;
      else if (detection.id === 'indice') targetMs = CONFIRM_INDEX_MS;
      const progress = Math.min(1, (now - detection.since) / targetMs);
      setProgress(progress);

      if (progress >= 1 && !detection.confirmed) {
        detection.confirmed = true;
        const avg = detection.scoreN ? detection.scoreSum / detection.scoreN : 0.9;
        confirmGesture(detection.id, Math.round(avg * 100), 'camera', detection.meta);
      }
    }

    function formatLastDetectLine(gesture, confidencePct, source, meta) {
      if (!meta) {
        return `Última seña: ${gesture.label} · Confianza: ${confidencePct}%`;
      }
      const zoneText = (meta.spatial && ZONE_LABEL[meta.spatial.zone]) || 'Neutro';
      const exprCode = meta.nonManual ? meta.nonManual.expression : 'neutro';
      const exprTag = EXPRESSION_LABEL[exprCode] ? ` · Modo: ${EXPRESSION_LABEL[exprCode]}` : '';
      return `Última seña: ${gesture.label} · Palma: ${meta.palmText} · Zona: ${zoneText} · Confianza: ${confidencePct}%${exprTag}`;
    }

    function confirmGesture(id, confidencePct, source, meta = null) {
      const gesture = GESTURE_BY_ID[id];
      if (!gesture) return;
      lastConfirmed = gesture;

      if (meta && meta.nonManual && meta.nonManual.expression && meta.nonManual.expression !== 'neutro') {
        activeSentenceExpression = meta.nonManual.expression;
      }

      lastDetectEl.textContent = formatLastDetectLine(gesture, confidencePct, source, meta);

      const now = performance.now();
      const last = lastAddedAt[id];
      const canAdd = typeof last !== 'number' || now - last >= COOLDOWN_MS;
      if (canAdd) {
        lastAddedAt[id] = now;
        const isLetter = gesture.kind === 'letter';
        const isSpace = gesture.kind === 'space';
        invalidatePolishedSentence();
        sentenceTokens.push({
          id,
          kind: isSpace ? 'space' : (isLetter ? 'letter' : 'word'),
          text: isSpace ? ' ' : (isLetter ? gesture.letter : gesture.phrase)
        });
        renderSentence();
        sentNote.textContent = (isLetter || isSpace)
          ? 'Letra añadida. Sigue deletreando, pulsa “Espacio” o “Enviar y leer al funcionario”.'
          : 'Baja las manos ~3 s para enviar o pulsa “Enviar y leer al funcionario”.';
        sentNote.hidden = false;
        scheduleAutoPolish(isSpace ? 'space' : (isLetter ? 'spell' : 'word'));
      } else {
        renderSentence();
      }
    }

    /* ---------- Voz y envío al funcionario ---------- */
    function pickSpanishVoice() {
      const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
      const norm = (v) => String(v.lang || '').replace('_', '-').toLowerCase();
      return (
        voices.find((v) => norm(v) === 'es-pe') ||
        voices.find((v) => norm(v) === 'es-es') ||
        voices.find((v) => norm(v).startsWith('es')) ||
        null
      );
    }

    function speakText(text) {
      if (!text) return false;
      if (!('speechSynthesis' in window) || typeof window.SpeechSynthesisUtterance === 'undefined') {
        return false;
      }
      if (speechTimer) {
        clearTimeout(speechTimer);
        speechTimer = null;
      }
      const synth = window.speechSynthesis;
      synth.cancel();
      const utterance = new window.SpeechSynthesisUtterance(text);
      const voice = pickSpanishVoice();
      utterance.voice = voice;
      utterance.lang = voice ? voice.lang : 'es-PE';
      if (!voice && synth.getVoices && synth.getVoices().length) utterance.lang = 'es-ES';
      utterance.rate = 0.95;
      speechTimer = setTimeout(() => {
        speechTimer = null;
        synth.speak(utterance);
      }, 60);
      return true;
    }

    function cancelSpeech() {
      if (speechTimer) {
        clearTimeout(speechTimer);
        speechTimer = null;
      }
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    }

    function finalizeAndDispatchSentence(text, auto) {
      const bridge = window.SenaSegura;
      if (bridge && typeof bridge.appendChatMessage === 'function') {
        bridge.appendChatMessage(CHAT_SENDER, text, 'user');
      }
      const spoke = speakText(text);
      const prefix = auto ? 'Enviado automáticamente' : 'Enviado';
      sentNote.textContent = spoke
        ? `${prefix} al chat y leído al funcionario: “${text}”`
        : `${prefix} al chat: “${text}”. Tu navegador no admite síntesis de voz.`;
      sentNote.hidden = false;
    }

    async function sendSentence({ auto = false } = {}) {
      if (sentenceTokens.length === 0) return;
      const tokensSnapshot = sentenceTokens.slice();
      const baseText = composeSentence(tokensSnapshot, activeSentenceExpression);
      const currentSignature = getTokensSignature(tokensSnapshot);
      const alreadyPolished = Boolean(polishedSentenceText && polishedTokensSignature === currentSignature);
      const textBeforeSend = alreadyPolished ? polishedSentenceText : baseText;
      invalidatePolishedSentence();

      sentenceTokens = [];
      activeSentenceExpression = 'neutro';
      renderSentence();

      const hasPolishableContent = shouldPolishTokens(tokensSnapshot);
      const geminiApi = window.SenaSeguraGemini;
      const canUseGemini =
        !alreadyPolished &&
        hasPolishableContent &&
        geminiApi &&
        typeof geminiApi.isConfigured === 'function' &&
        geminiApi.isConfigured() &&
        typeof geminiApi.refineLspSentence === 'function';

      if (!canUseGemini) {
        finalizeAndDispatchSentence(textBeforeSend, auto);
        return;
      }

      const tokenAtSend = sessionToken;
      const ctxInfo = getBridgeContext();
      sentNote.textContent = 'Refinando oración LSP…';
      sentNote.hidden = false;

      try {
        const result = await geminiApi.refineLspSentence({
          tokens: tokensSnapshot,
          rawText: textBeforeSend,
          sector: ctxInfo.sector || '',
          procedure: ctxInfo.procedure || '',
          timeoutMs: 2200
        });
        if (tokenAtSend !== sessionToken) return;
        const finalText = result && result.text ? result.text : textBeforeSend;
        finalizeAndDispatchSentence(finalText, auto);
      } catch (_) {
        if (tokenAtSend !== sessionToken) return;
        finalizeAndDispatchSentence(textBeforeSend, auto);
      }
    }

    function insertSpace() {
      if (sentenceTokens.length === 0 || sentenceTokens[sentenceTokens.length - 1].kind === 'space') return;
      invalidatePolishedSentence();
      sentenceTokens.push({ id: `spell:${SPACE_TOKEN_LABEL}`, kind: 'space', text: ' ' });
      lastLetterConfirmedAt = performance.now();
      resetSpellCandidate();
      resetTrajectory();
      renderSentence();
      sentNote.textContent = 'Espacio insertado. Continúa deletreando la siguiente palabra.';
      sentNote.hidden = false;
      scheduleAutoPolish('space');
    }

    function undoLast() {
      if (sentenceTokens.length > 0) {
        invalidatePolishedSentence();
        const removed = sentenceTokens.pop();
        delete lastAddedAt[removed.id];
        renderSentence();
        sentNote.textContent = 'Última seña eliminada de la oración.';
        sentNote.hidden = false;
      } else {
        resetOutput();
      }
    }

    function clearAllOutput() {
      resetOutput();
      dynamicSeqBuffer.length = 0;
      spellTrackBuffer.length = 0;
      recentStaticHistory.length = 0;
      resetDynamicCandidate();
      resetSpellCandidate();
      resetTrajectory();
      sentNote.textContent = 'Texto borrado. Listo para una nueva seña o deletreo.';
      sentNote.hidden = false;
    }

    function releaseOnExit() {
      cancelAutoPolish();
      if (preloadHandle !== null) {
        if (preloadUsingIdle && typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(preloadHandle);
        } else {
          clearTimeout(preloadHandle);
        }
        preloadHandle = null;
      }
      stopCamera({ keepStatus: true });
      cancelSpeech();
      if (visionEngine) {
        [visionEngine.handLandmarker, visionEngine.poseLandmarker, visionEngine.faceLandmarker, visionEngine.hands].forEach(
          (instance) => {
            if (instance && typeof instance.close === 'function') {
              try {
                instance.close();
              } catch (_) {
                /* instancia ya liberada */
              }
            }
          }
        );
      }
      visionEngine = null;
      enginePromise = null;
      if (loadedTfModels) {
        [loadedTfModels.dynamic, loadedTfModels.alphabet, loadedTfModels.trajectory].forEach((entry) => {
          if (entry && entry.model && typeof entry.model.dispose === 'function') {
            try {
              entry.model.dispose();
            } catch (_) {
              /* grafo TF.js ya liberado */
            }
          }
        });
      }
      tfModels = null;
      loadedTfModels = null;
      tfModelsPromise = null;
      tfProgressCallback = null;
    }

    function bindVisionEvents() {
      btnStart.addEventListener('click', () => {
        if (mode === 'loading' || mode === 'live') {
          resetToIdle();
          btnStart.focus();
          return;
        }
        startCamera();
      });

      btnSpeak.addEventListener('click', () => sendSentence({ auto: false }));
      if (btnSpace) btnSpace.addEventListener('click', insertSpace);
      btnUndo.addEventListener('click', undoLast);
      if (btnClear) btnClear.addEventListener('click', clearAllOutput);

      if (btnAiToggle) {
        btnAiToggle.addEventListener('click', () => {
          const nextEnabled = !cameraAiEnabled;
          setCameraAiEnabled(nextEnabled, { focusChat: !nextEnabled });
        });
      }
      document.addEventListener('senasegura:setvisionai', (event) => {
        if (!event.detail || typeof event.detail.enabled !== 'boolean') return;
        setCameraAiEnabled(event.detail.enabled, { focusChat: Boolean(event.detail.focusChat) });
      });

      if (btnOverlay) {
        btnOverlay.addEventListener('click', () => {
          overlayEnabled = !overlayEnabled;
          btnOverlay.classList.toggle('is-active', overlayEnabled);
          btnOverlay.setAttribute('aria-pressed', String(overlayEnabled));
          if (!overlayEnabled) clearCanvas();
          syncHudVisibility();
        });
      }

      if (btnMirror && stage) {
        btnMirror.addEventListener('click', () => {
          mirrorEnabled = !mirrorEnabled;
          btnMirror.classList.toggle('is-active', mirrorEnabled);
          btnMirror.setAttribute('aria-pressed', String(mirrorEnabled));
          stage.classList.toggle('is-unmirrored', !mirrorEnabled);
        });
      }

      if (btnExpand) {
        btnExpand.addEventListener('click', () => {
          setVisionExpanded(!visionExpanded);
        });
      }

      setCameraAiEnabled(cameraAiEnabled);

      panel.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && mode !== 'idle') {
          e.preventDefault();
          resetToIdle();
          btnStart.focus();
        }
      });

      document.addEventListener('senasegura:channelchange', (e) => {
        if (!e.detail || e.detail.channel !== 'camara') {
          setVisionExpanded(false);
          resetToIdle();
        }
      });

      document.addEventListener('senasegura:purge', () => {
        setVisionExpanded(false);
        resetToIdle();
        cancelSpeech();
      });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden && (mode === 'loading' || mode === 'live')) {
          stopCamera();
          showNotice('La cámara se detuvo al salir de la pestaña. Pulsa “Activar Cámara” para reanudar.');
        }
      });

      window.addEventListener('beforeunload', releaseOnExit);
      window.addEventListener('pagehide', releaseOnExit);
    }

    function scheduleSilentPreload() {
      if (window.location.protocol === 'file:' || navigator.onLine === false) {
        if (cameraAiEnabled) setAiReadyState('fallback');
        return;
      }
      if (cameraAiEnabled) setAiReadyState('loading');
      const runPreload = () => {
        preloadHandle = null;
        if (window.location.protocol === 'file:' || navigator.onLine === false) {
          if (cameraAiEnabled) setAiReadyState('fallback');
          return;
        }
        loadTfModels()
          .then((models) => {
            if (!tfModels) tfModels = models;
            if (cameraAiEnabled) setAiReadyState('ready');
          })
          .catch(() => {
            if (cameraAiEnabled) setAiReadyState('fallback');
          });
        getVisionEngine({ silent: true }).catch(() => {});
      };
      if (typeof window.requestIdleCallback === 'function') {
        preloadUsingIdle = true;
        preloadHandle = window.requestIdleCallback(runPreload, { timeout: COMPUTE_PROFILE.preloadDelayMs + 900 });
      } else {
        preloadUsingIdle = false;
        preloadHandle = setTimeout(runPreload, COMPUTE_PROFILE.preloadDelayMs);
      }
    }

    bindVisionEvents();

    if ('speechSynthesis' in window && typeof window.speechSynthesis.getVoices === 'function') {
      window.speechSynthesis.getVoices();
    }

    resetOutput();
    setStatus('idle');
    scheduleSilentPreload();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
