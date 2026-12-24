import assert from "node:assert/strict";
import {test} from "node:test";
import {MachineSession} from "jsbeeb/machine-session";
import {installBasic} from "jsbeeb/basic";
import {createEmulator, legacySnapshotInfo} from "../public/beebjit/emulator.mjs";
import Snapshot from "../src/snapshot.js";
import {BeebjitSession, basicProgram, Optimizations} from "../src/beebjit-session.mjs";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";

const source =
    "10 MODE 4:COLOUR 1:GCOL 0,1:MOVE 0,0:DRAW 1279,1023\n20 A%=42\n30 REPEAT UNTIL GET=65\n40 A%=A%+1\n50 REPEAT UNTIL FALSE";
const flags = [
    ["N", 128],
    ["V", 64],
    ["D", 8],
    ["I", 4],
    ["Z", 2],
    ["C", 1],
];
const options = {backend: "wasmjit", optimizations: Optimizations};
const create = config => createEmulator({...config, ...options});
const fromWasm = m => {
    const r = m.registers(),
        v = m.getVideoState();
    return {
        RAM: btoa(String.fromCharCode(...m.readMemory(0, 0x8000))),
        CPU6502: {
            PC: r.pc,
            A: r.a,
            X: r.x,
            Y: r.y,
            S: r.s,
            F: flags
                .filter(([, bit]) => r.p & bit)
                .map(([name]) => name)
                .join(""),
        },
        CRTC: [...v.crtc],
        ULAcontrol: v.ulaControl,
        ULApalette: Array.from(v.palette, c => (~c & 7) | (c & 8)),
    };
};
async function referenceSnapshot(gxr) {
    const m = new MachineSession("B", {extraRoms: gxr ? ["gxr.rom"] : []});
    await m.initialise();
    await m.runFor(1000000);
    installBasic(tokeniseBasicII(source), {
        readByte: m.memory.peek,
        writeByte: (a, b) => m.memory.write(a, [b]),
    });
    await m.type("RUN\n");
    await m.runFor(1000000);
    return new Snapshot().save(m).state;
}
function checkState(machine, state) {
    assert.deepEqual(
        machine.readMemory(0, 0x8000),
        Uint8Array.from(atob(state.RAM), c => c.charCodeAt(0)),
    );
    const r = machine.registers(),
        c = state.CPU6502;
    assert.deepEqual([r.pc, r.a, r.x, r.y, r.s], [c.PC, c.A, c.X, c.Y, c.S]);
    assert.equal(
        r.p & 0xcf,
        flags.reduce((p, [f, b]) => (c.F.includes(f) ? p | b : p), 0),
    );
    const v = machine.getVideoState();
    assert.deepEqual([...v.crtc.slice(0, 16)], state.CRTC.slice(0, 16));
    assert.equal(v.ulaControl, state.ULAcontrol);
    assert.deepEqual(
        [...v.palette],
        state.ULApalette.map(c => (~c & 7) | (c & 8)),
    );
    assert.equal(v.wrap, 0x2800);
    assert.equal(machine.peek(0x404), 42);
}
async function continueProgram(m) {
    m.keyDown("A");
    await m.runCycles(400000);
    m.keyUp("A");
    await m.runCycles(400000);
    assert.equal(m.peek(0x404), 43, "resumed GET instead of re-running source");
}
test("real Owlet snapshots restore RAM/CPU/display, ROM mappings and resume execution", async () => {
    for (const gxr of [false, true]) {
        const saved = await referenceSnapshot(gxr);
        const info = legacySnapshotInfo(saved);
        assert.equal(info.profile, gxr ? "B" : "B-no-GXR");
        assert.equal(info.romLayout, "legacy-owlet");
        for (const backend of ["interp", "wasmjit"]) {
            const m = await createEmulator({
                profile: info.profile,
                romLayout: info.romLayout,
                backend,
                optimizations: backend === "wasmjit" ? Optimizations : [],
            });
            try {
                assert.deepEqual(await m.restoreLegacySnapshot(saved, {start: false}), {
                    page: info.page,
                    partial: true,
                });
                checkState(m, saved);
                assert.equal(m.getVideoState().romsel, 15);
                await continueProgram(m);
            } finally {
                await m.dispose();
            }
        }
    }
});
test("native BeebJIT layouts, screen modes and rejection leave existing state untouched", async () => {
    for (const [profile, romLayout] of [
        ["B", "standard"],
        ["B", "legacy-native"],
        ["B-no-GXR", "standard"],
    ]) {
        const m = await create({profile, romLayout});
        try {
            await m.runBasic(basicProgram(tokeniseBasicII(source), profile), {start: false});
            await m.runCycles(800000);
            const saved = fromWasm(m),
                info = legacySnapshotInfo(saved);
            assert.equal(info.romLayout, romLayout);
            const before = {
                ram: m.readMemory(0, 0x8000),
                cycles: m.cycles,
                registers: m.registers(),
            };
            for (const bad of [
                {...saved, RAM: "bad"},
                {...saved, CPU6502: {...saved.CPU6502, PC: 65536}},
                {...saved, ULApalette: []},
                {...saved, CRTC: Array(16).fill(null)},
            ])
                await assert.rejects(
                    m.restoreLegacySnapshot(bad),
                    e => e.code === "INVALID_SNAPSHOT",
                );
            const abort = new AbortController();
            abort.abort();
            await assert.rejects(
                m.restoreLegacySnapshot(saved, {signal: abort.signal}),
                e => e.code === "ABORTED",
            );
            assert.deepEqual(
                {ram: m.readMemory(0, 0x8000), cycles: m.cycles, registers: m.registers()},
                before,
            );
            await m.restoreLegacySnapshot(saved, {start: false});
            checkState(m, saved);
            await continueProgram(m);
        } finally {
            await m.dispose();
        }
    }
});
test("Owlet restores legacy state, pause/resume retains layout, normal Run returns to standard layout", async () => {
    const saved = await referenceSnapshot(true),
        info = legacySnapshotInfo(saved);
    const s = new BeebjitSession(create);
    try {
        s.select("B", true);
        assert.equal(await s.restoreSnapshot(saved, info), true);
        await s.pause();
        const restored = s.machine;
        assert.equal(restored.romLayout, "legacy-owlet");
        assert.equal(s.basicPage, info.page);
        await s.start();
        await s.pause();
        assert.equal(s.machine, restored);
        await s.runProgram(tokeniseBasicII("10 A%=99\n20 REPEAT UNTIL FALSE"));
        await s.pause();
        assert.equal(s.machine.romLayout, "standard");
        assert.equal(restored.state, "disposed");
        await s.machine.runCycles(500000);
        assert.equal(s.machine.peek(0x404), 99);
    } finally {
        await s.dispose();
    }
});

test("legacy restore preserves screen data and display mode across all eight BBC modes", async () => {
    const m = await create({profile: "B-no-GXR"});
    try {
        for (let mode = 0; mode < 8; mode++) {
            await m.runBasic(
                basicProgram(
                    tokeniseBasicII(
                        `10 MODE ${mode}:PRINT "SNAPSHOT ${mode}"\n20 REPEAT UNTIL FALSE`,
                    ),
                    m.profile,
                ),
                {start: false},
            );
            await m.runCycles(500000);
            const before = m.captureScreen(),
                saved = fromWasm(m),
                video = m.getVideoState();
            await m.restoreLegacySnapshot(saved, {start: false});
            assert.deepEqual(m.captureScreen(), before);
            assert.deepEqual(m.getVideoState().crtc.slice(0, 16), video.crtc.slice(0, 16));
            assert.deepEqual(m.getVideoState().palette, video.palette);
            assert.equal(m.getVideoState().ulaControl, video.ulaControl);
        }
    } finally {
        await m.dispose();
    }
});
