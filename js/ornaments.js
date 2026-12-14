/**
 * 树上的挂饰：礼物盒 + 铃铛。
 *
 * 做法：每个挂饰是一个 Group（pivot），pivot 挂在树冠的某个“树枝点”上，
 * 下方用细线吊着礼物/铃铛。每帧只让 pivot 做很小的钟摆旋转，
 * 树整体自转由 mainGroup 负责，所以挂饰会跟着树一起转、又不脱离树枝。
 *
 * 散开（SCATTER）/聚焦（FOCUS）模式下挂饰缩到很小隐藏，
 * 回到 TREE 模式再淡回来 —— 否则树散了、挂饰还悬在空中会很怪。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, clock } from './scene.js';
import { STATE } from './config.js';

const GOLD = 0xd4af37;

let ornamentGroup = null;
const pivots = [];

/** 礼物盒：盒体 + 十字丝带 + 顶部蝴蝶结。 */
function makeGift(colors) {
    const group = new THREE.Group();
    const box = new THREE.Mesh(
        new THREE.BoxGeometry(0.62, 0.56, 0.62),
        new THREE.MeshStandardMaterial({
            color: colors.box,
            metalness: 0.25,
            roughness: 0.35,
            emissive: colors.box,
            emissiveIntensity: 0.08,
        })
    );
    group.add(box);

    const ribbonMat = new THREE.MeshStandardMaterial({
        color: colors.ribbon,
        metalness: 0.9,
        roughness: 0.2,
        emissive: colors.ribbon,
        emissiveIntensity: 0.25,
    });
    const bandA = new THREE.Mesh(new THREE.BoxGeometry(0.66, 0.6, 0.1), ribbonMat);
    const bandB = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.6, 0.66), ribbonMat);
    group.add(bandA, bandB);

    // 蝴蝶结：两片压扁的圆环
    const bowMat = ribbonMat;
    for (const s of [-1, 1]) {
        const loop = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.05, 8, 20), bowMat);
        loop.position.set(s * 0.14, 0.36, 0);
        loop.rotation.set(Math.PI / 2, 0, s * 0.5);
        loop.scale.set(1, 0.7, 1);
        group.add(loop);
    }
    const knot = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 12), bowMat);
    knot.position.y = 0.36;
    group.add(knot);

    return group;
}

/** 铃铛：车削出钟形 + 底沿 + 小铃舌。 */
function makeBell() {
    const profile = [];
    const steps = 14;
    for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        // 顶部窄、底部外扩，1.6 次幂让腰线更圆润
        const r = 0.045 + 0.26 * Math.pow(u, 1.55);
        profile.push(new THREE.Vector2(r, -u * 0.5));
    }
    const body = new THREE.Mesh(
        new THREE.LatheGeometry(profile, 32),
        new THREE.MeshStandardMaterial({
            color: GOLD,
            metalness: 1.0,
            roughness: 0.18,
            emissive: 0x6b4a00,
            emissiveIntensity: 0.5,
        })
    );
    const rim = new THREE.Mesh(
        new THREE.TorusGeometry(0.3, 0.028, 8, 32),
        new THREE.MeshStandardMaterial({ color: 0xe8c15a, metalness: 1, roughness: 0.2 })
    );
    rim.rotation.x = Math.PI / 2;
    rim.position.y = -0.5;
    const clapper = new THREE.Mesh(
        new THREE.SphereGeometry(0.06, 12, 12),
        new THREE.MeshStandardMaterial({ color: 0x8a6a1e, metalness: 1, roughness: 0.4 })
    );
    clapper.position.y = -0.53;

    const group = new THREE.Group();
    group.add(body, rim, clapper);
    return group;
}

/** 细吊线：从 pivot 原点垂到 y=-length。 */
function makeString(length) {
    const geo = new THREE.CylinderGeometry(0.008, 0.008, length, 6);
    const mat = new THREE.MeshStandardMaterial({
        color: 0xc9a227,
        metalness: 0.8,
        roughness: 0.35,
        transparent: true,
        opacity: 0.85,
    });
    const line = new THREE.Mesh(geo, mat);
    line.position.y = -length / 2;
    return line;
}

/** 在树冠表面取一个挂点（略高于挂饰，让线看起来是挂在枝上）。 */
function branchPoint(t, angle, out) {
    const h = CONFIG.particles.treeHeight;
    const rMax = Math.max(CONFIG.particles.treeRadius * (1.0 - t), 0.6);
    const r = rMax * 0.92;
    return out.set(Math.cos(angle) * r, t * h - h / 2, Math.sin(angle) * r);
}

export function createOrnaments() {
    ornamentGroup = new THREE.Group();
    mainGroup.add(ornamentGroup);

    const gifts = [
        { box: 0xb22234, ribbon: 0xf0c75e }, // 红盒金丝带
        { box: 0x1e5a3c, ribbon: 0xd4af37 }, // 绿盒金丝带
        { box: 0xd4af37, ribbon: 0x8c1c2b }, // 金盒红丝带
        { box: 0xf0e6d2, ribbon: 0xb22234 }, // 米白盒红丝带
        { box: 0x2b3a67, ribbon: 0xe8c15a }, // 深蓝盒金丝带
    ];

    const count = 11;
    const tmp = new THREE.Vector3();

    for (let i = 0; i < count; i++) {
        // 高度分层，避免全挤在一圈
        const t = 0.18 + ((i % 6) / 6) * 0.62 + Math.random() * 0.05;
        const angle = i * 2.399963 + Math.random() * 0.6; // 黄金角散开
        const isBell = i % 3 === 2;

        const pivot = new THREE.Group();
        const stringLen = 0.7 + Math.random() * 0.9;
        branchPoint(t, angle, tmp);

        // pivot 放在挂点；物品吊在线末端
        pivot.position.copy(tmp);
        pivot.add(makeString(stringLen));

        const item = isBell ? makeBell() : makeGift(gifts[i % gifts.length]);
        item.position.y = -stringLen;
        if (!isBell) item.rotation.y = Math.random() * Math.PI * 2;
        pivot.add(item);

        // 顶部一点点小挂钩
        const hook = new THREE.Mesh(
            new THREE.TorusGeometry(0.05, 0.012, 6, 16, Math.PI * 1.4),
            new THREE.MeshStandardMaterial({ color: 0xe8c15a, metalness: 1, roughness: 0.25 })
        );
        hook.position.y = -0.02;
        pivot.add(hook);

        ornamentGroup.add(pivot);
        pivots.push({
            pivot,
            phase: Math.random() * Math.PI * 2,
            swayX: 0.035 + Math.random() * 0.05,
            swayZ: 0.03 + Math.random() * 0.05,
            speed: 0.6 + Math.random() * 0.5,
            scale: 1.5 + Math.random() * 0.6,
        });
    }
}

/** 每帧：钟摆摆动 + 按当前形态淡入/淡出。 */
export function updateOrnaments() {
    if (!ornamentGroup) return;
    const time = clock.elapsedTime;
    const visible = STATE.mode === 'TREE';

    for (const o of pivots) {
        o.pivot.rotation.x = Math.sin(time * o.speed + o.phase) * o.swayX;
        o.pivot.rotation.z = Math.cos(time * o.speed * 0.8 + o.phase) * o.swayZ;

        const target = visible ? o.scale : 0.0001;
        const current = o.pivot.scale.x;
        const next = THREE.MathUtils.lerp(current, target, 0.12);
        o.pivot.scale.setScalar(next);
        o.pivot.visible = next > 0.01;
    }
}
