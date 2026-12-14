/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、模型/wasm 出错，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染与主线程。
 *
 * 2026-12 修订（解决"打开网页摄像头卡住"）：
 *  - GPU delegate 在某些显卡/驱动上会同步阻塞主线程（表现为画面冻住、预览不更新），
 *    现在先试 GPU（12s 超时），失败或超时自动回退 CPU delegate；
 *  - 识别循环从「每个 rAF 帧都跑」改为节流到约 15fps，并加了慢帧看门狗：
 *    连续慢帧自动降到 5fps，单帧超过 3s 直接停用手势而不是卡死页面；
 *  - 支持 ?nogesture=1 完全跳过摄像头（只想看树/鼠标操作时用）。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { particleSystem } from './particle.js';
import { setStatus, setDebug } from './ui.js';

// 依赖来源：优先国内镜像（快），失败再依次回退本地 vendor / 官方 CDN
const WASM_SOURCES = [
    'https://registry.npmmirror.com/@mediapipe/tasks-vision/0.10.3/files/wasm',
    new URL('../vendor/mediapipe/wasm', import.meta.url).href,
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm',
];
const MODEL_SOURCES = [
    'https://ghfast.top/https://raw.githubusercontent.com/kkki-arch/kkki/main/vendor/mediapipe/hand_landmarker.task',
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
    new URL('../vendor/mediapipe/hand_landmarker.task', import.meta.url).href,
];

const MODE_LABEL = {
    TREE: '握拳 · 聚成树',
    SCATTER: '张开 · 星云',
    FOCUS: '捏合 · 看照片',
};

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

// 识别节流：默认约 15fps，慢帧时降到 5fps
let minFrameMs = 66;
const SLOW_FRAME_MS = 900;
const HARD_FRAME_MS = 3000;
const SLOW_LIMIT = 3;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;
let slowFrames = 0;
let lastDetectAt = 0;
let stopped = false;
let previewFrames = 0;
let previewSig = 0;
let sigFrames = 0;
// 摄像头选择与故障切换
let videoInputs = [];
let activeStream = null;
let activeDeviceId = null;
let startWithDevice = null;
let switchAttempts = 0;
let predicting = false;

function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms);
        }),
    ]);
}

let modelBufferPromise = null;

function fetchModelBuffer() {
    if (modelBufferPromise) return modelBufferPromise;
    modelBufferPromise = (async () => {
        for (const url of MODEL_SOURCES) {
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 45000);
                const t0 = performance.now();
                const res = await fetch(url, { signal: ctrl.signal });
                clearTimeout(timer);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const buf = new Uint8Array(await res.arrayBuffer());
                if (buf.byteLength < 1000000) throw new Error('文件过小 ' + buf.byteLength);
                console.info(
                    `[tree] 手势模型已下载：${url}（${(buf.byteLength / 1048576).toFixed(1)}MB，` +
                        `${((performance.now() - t0) / 1000).toFixed(1)}s）`
                );
                return buf;
            } catch (err) {
                console.warn('[tree] 模型源失败：' + url, err);
            }
        }
        throw new Error('所有手势模型源都失败');
    })();
    return modelBufferPromise;
}

async function resolveVision() {
    let lastErr = null;
    for (const path of WASM_SOURCES) {
        try {
            const vision = await Promise.race([
                FilesetResolver.forVisionTasks(path),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('WASM 超时：' + path)), 30000)
                ),
            ]);
            console.info('[tree] WASM 已加载：' + path);
            return vision;
        } catch (err) {
            lastErr = err;
            console.warn('[tree] WASM 源失败：' + path, err);
        }
    }
    throw lastErr || new Error('WASM 加载失败');
}

async function createLandmarker(delegate) {
    const [vision, modelBuffer] = await Promise.all([resolveVision(), fetchModelBuffer()]);
    return HandLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetBuffer: modelBuffer, delegate },
        runningMode: 'VIDEO',
        numHands: 1,
    });
}

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    if (new URLSearchParams(location.search).get('nogesture') === '1') {
        disableWebcamUI('已跳过摄像头（?nogesture=1） · 鼠标仍可操作');
        return false;
    }
    // 默认 GPU：官方站点就是 GPU，识别更快更准；CPU 只作为回退。
    // 想强制 CPU 可加 ?delegate=cpu。
    const preferCpu = new URLSearchParams(location.search).get('delegate') === 'cpu';
    const delegates = preferCpu
        ? [['CPU', 45000], ['GPU', 20000]]
        : [['GPU', 20000], ['CPU', 45000]];

    let lastError = null;
    for (const [delegate, timeoutMs] of delegates) {
        try {
            handLandmarker = await withTimeout(createLandmarker(delegate), timeoutMs, delegate);
            console.info('[tree] 手势模型已启用：' + delegate);
            break;
        } catch (err) {
            lastError = err;
            console.warn(`[tree] ${delegate} 初始化失败/超时，尝试下一个 delegate`, err);
            handLandmarker = null;
        }
    }

    if (!handLandmarker) {
        console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', lastError);
        disableWebcamUI('手势模型加载失败 · 鼠标仍可操作');
        return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        disableWebcamUI('此浏览器不支持摄像头 · 鼠标仍可操作');
        return false;
    }

    try {
        // 先拿一次权限：没有权限时设备标签是空的，无法挑选摄像头
        try {
            const probe = await navigator.mediaDevices.getUserMedia({ video: true });
            for (const t of probe.getTracks()) t.stop();
        } catch (err) {
            console.warn('[tree] 摄像头预授权失败', err);
        }
        videoInputs = await listCameras();
        console.info('[tree] 可用摄像头：', videoInputs.map((d) => d.label || d.deviceId));

        startWithDevice = async (deviceId) => {
            if (activeStream) {
                for (const t of activeStream.getTracks()) t.stop();
                activeStream = null;
            }
            const base = {
                width: { ideal: 480, max: 640 },
                height: { ideal: 360, max: 480 },
                frameRate: { ideal: 15, max: 30 },
            };
            const constraints = deviceId
                ? { video: { ...base, deviceId: { exact: deviceId } } }
                : { video: { ...base, facingMode: 'user' } };
            activeStream = await navigator.mediaDevices.getUserMedia(constraints);
            activeDeviceId = deviceId;
            video.srcObject = activeStream;
            video.muted = true;
            video.playsInline = true;
            await video.play().catch(() => {});
            const label = activeStream.getVideoTracks()[0]?.label || '默认摄像头';
            setStatus('摄像头已开启：' + label);
            console.info('[tree] 使用摄像头：' + label);
        };

        await startWithDevice(pickCamera());
        // 注意：startWithDevice 里已经 await 过 play()，loadeddata 可能早就触发过了，
        // 这时候再挂 once 监听器会永远等不到 —— 直接启动识别循环。
        startPredictLoop();
        // 预览改用 canvas 镜像：部分显卡/驱动下 <video> 自身不刷新（画面冻住），
        // 但解码帧还在；canvas 每帧 drawImage 可以绕开这种合成问题。
        startPreviewMirror(video);
        // 播放看门狗：无新帧时自动重协商/切换摄像头
        startPlaybackWatchdog(video);
        // 诊断：每 2 秒打印一次视频状态与预览绘制帧数（排查“预览冻住”用）
        setInterval(() => {
            if (stopped || !video) return;
            let q = null;
            try {
                q = video.getVideoPlaybackQuality?.() ?? null;
            } catch (err) {
                /* ignore */
            }
            console.info(
                `[tree] video ct=${video.currentTime.toFixed(2)} rs=${video.readyState}` +
                    ` paused=${video.paused} size=${video.videoWidth}x${video.videoHeight}` +
                    ` drawn=${previewFrames} sig=${previewSig}` +
                    (q ? ` vf=${q.totalVideoFrames} drop=${q.droppedVideoFrames}` : '')
            );
        }, 2000);
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI('摄像头不可用 · 鼠标仍可操作');
        return false;
    }
}

/** 列出所有视频输入设备。 */
async function listCameras() {
    try {
        const all = await navigator.mediaDevices.enumerateDevices();
        return all.filter((d) => d.kind === 'videoinput');
    } catch (err) {
        return [];
    }
}

/** 支持 ?camera=关键词 指定；否则优先非 IR 的物理摄像头（IR 摄像头认不出手）。 */
function pickCamera() {
    const pref = new URLSearchParams(location.search).get('camera');
    if (pref) {
        const hit = videoInputs.find((d) =>
            (d.label || '').toLowerCase().includes(pref.toLowerCase())
        );
        if (hit) {
            console.info('[tree] 按 ?camera= 选择：' + hit.label);
            return hit.deviceId;
        }
    }
    // 排除 Windows Hello 的 IR 摄像头：它输出红外图，MediaPipe 基本认不出手
    const rgb = videoInputs.filter(
        (d) => !/\bIR\b|infrared|hello|windows hello/i.test(d.label || '')
    );
    const preferred = rgb.find((d) => /integrated camera|usb camera|webcam/i.test(d.label || ''));
    if (preferred) {
        console.info('[tree] 选择 RGB 摄像头：' + preferred.label);
        return preferred.deviceId;
    }
    return null;
}

/** 用 canvas 镜像摄像头画面（每秒约 20 帧），避免 <video> 合成冻结。 */
function startPreviewMirror(source) {
    const wrapper = document.getElementById('webcam-wrapper');
    if (!wrapper) return;

    let canvas = wrapper.querySelector('canvas.gw-preview');
    if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.className = 'gw-preview';
        canvas.style.cssText =
            'position:absolute;inset:0;width:100%;height:100%;' +
            'object-fit:cover;transform:scaleX(-1);z-index:2;pointer-events:none;background:#000';
        wrapper.appendChild(canvas);
        // 注意：不要用 opacity:0 / visibility:hidden 隐藏 video。
        // Chromium 会把“不可见”的视频降级为不产帧，currentTime 照走但 drawImage
        // 一直拿到同一帧，表现就是预览冻住。让 video 留在画布下方正常解码，
        // canvas 覆盖在上面即可。
        source.style.position = 'absolute';
        source.style.inset = '0';
        source.style.zIndex = '1';
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let lastDraw = 0;

    const draw = (now) => {
        if (stopped) return;
        requestAnimationFrame(draw);
        if (now - lastDraw < 50) return; // ~20fps
        if (source.readyState < 2 || !source.videoWidth) return;
        lastDraw = now;
        if (canvas.width !== source.videoWidth || canvas.height !== source.videoHeight) {
            canvas.width = source.videoWidth;
            canvas.height = source.videoHeight;
        }
        try {
            ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
            previewFrames += 1;
            // 每 ~30 帧采样一次画布像素，用来判断预览内容是否真的在变
            if (++sigFrames % 30 === 0) {
                try {
                    const a = ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
                    const b = ctx.getImageData(canvas.width >> 2, canvas.height >> 2, 1, 1).data;
                    previewSig = a[0] + a[1] + a[2] + b[0] + b[1] + b[2];
                } catch (err) {
                    /* 跨域画布才会失败，摄像头不会 */
                }
            }
        } catch (err) {
            /* 跳帧即可 */
        }
    };
    requestAnimationFrame(draw);
}

/** 视频流被暂停、时间戳不再前进或不再产帧时自动恢复；先重协商，再换摄像头。 */
function startPlaybackWatchdog(source) {
    let lastCt = -1;
    let lastVf = -1;
    let ctStalls = 0;
    let vfStalls = 0;
    let busy = false;
    let lastActionAt = 0;
    let renegotiations = 0;

    const tryRenegotiate = async () => {
        const track = source.srcObject?.getVideoTracks?.()[0];
        if (!track || renegotiations >= 2) return false;
        renegotiations += 1;
        try {
            await track.applyConstraints({ frameRate: { ideal: 30 } });
            console.info('[tree] 无新帧，已 applyConstraints 30fps 触发重协商');
            return true;
        } catch (err) {
            console.warn('[tree] applyConstraints 失败', err);
            return false;
        }
    };

    const trySwitchCamera = async () => {
        if (!startWithDevice || videoInputs.length === 0) return false;
        if (switchAttempts >= videoInputs.length) {
            setStatus('摄像头采集被系统阻断（已尝试全部设备） · 鼠标仍可操作');
            return false;
        }
        switchAttempts += 1;
        const idx = videoInputs.findIndex((d) => d.deviceId === activeDeviceId);
        const next = videoInputs[(idx + 1) % videoInputs.length];
        if (!next) return false;
        console.warn('[tree] 切换摄像头 → ' + (next.label || next.deviceId));
        setStatus('当前摄像头无新帧，切换：' + (next.label || '下一个设备'));
        try {
            await startWithDevice(next.deviceId);
            return true;
        } catch (err) {
            console.warn('[tree] 切换摄像头失败', err);
            return false;
        }
    };

    setInterval(async () => {
        if (stopped || !source.srcObject) return;
        if (source.paused) {
            source.play().catch(() => {});
            console.info('[tree] 预览被暂停，已自动重播');
        }

        let vf = null;
        try {
            vf = source.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
        } catch (err) {
            /* ignore */
        }
        if (vf !== null) {
            vfStalls = vf === lastVf ? vfStalls + 1 : 0;
            lastVf = vf;
        }
        ctStalls = source.currentTime === lastCt ? ctStalls + 1 : 0;
        lastCt = source.currentTime;

        if (busy || vfStalls < 2) return;
        if (Date.now() - lastActionAt < 4000) return;
        lastActionAt = Date.now();
        busy = true;
        try {
            console.warn(
                `[tree] 摄像头没有新画面（vf=${vf} vfStalls=${vfStalls} ctStalls=${ctStalls}），尝试恢复`
            );
            if (await tryRenegotiate()) {
                await new Promise((resolve) => setTimeout(resolve, 1500));
                try {
                    vf = source.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
                } catch (err) {
                    /* ignore */
                }
                if (vf !== null && vf !== lastVf) {
                    vfStalls = 0;
                    setStatus('摄像头已恢复');
                    return;
                }
            }
            await trySwitchCamera();
            vfStalls = 0;
            ctStalls = 0;
            lastVf = -1;
        } finally {
            busy = false;
        }
    }, 1000);
}

function disableWebcamUI(message) {
    stopped = true;
    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    setStatus(message);
}

/** 启动一次识别循环（rAF 自链），重复调用不会叠加。 */
function startPredictLoop() {
    if (predicting) return;
    predicting = true;
    predictWebcam(performance.now());
}

function predictWebcam(now) {    if (stopped) return;
    // rAF 必须排在最前：一旦 detectForVideo 抛错，循环仍能继续排队
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || !video) return;
    if (document.hidden) return;
    if (video.readyState < 2 || video.currentTime === lastVideoTime) return;
    if (now - lastDetectAt < minFrameMs) return;

    lastDetectAt = now;
    lastVideoTime = video.currentTime;

    const startedAt = performance.now();
    try {
        processGestures(handLandmarker.detectForVideo(video, now));
    } catch (err) {
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
    const cost = performance.now() - startedAt;

    // 单帧太慢：先降频，再考虑停用，避免主线程被持续拖住
    if (cost > SLOW_FRAME_MS) {
        slowFrames += 1;
        if (cost > HARD_FRAME_MS) {
            console.warn(`[tree] 单帧识别耗时 ${cost.toFixed(0)}ms，已停用手势以免页面卡住`);
            disableWebcamUI('手势太慢，已自动关闭 · 鼠标仍可操作');
            return;
        }
        if (slowFrames >= SLOW_LIMIT && minFrameMs < 200) {
            minFrameMs = 200;
            setStatus('手势识别较慢，已自动降到约 5fps');
            console.info('[tree] 识别耗时偏高，节流到约 5fps');
        }
    } else {
        slowFrames = 0;
    }
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        setStatus('未检测到手');
        setDebug('—');
        return;
    }

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9]; // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过，而 MediaPipe 给的是原始坐标
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}`
    );

    const g = CONFIG.gestures;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (pinchRatio < g.pinchRatio) {
        if (STATE.mode !== 'FOCUS') {
            STATE.mode = 'FOCUS';
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            STATE.focusTarget = photos.length
                ? photos[Math.floor(Math.random() * photos.length)].mesh
                : null;
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
